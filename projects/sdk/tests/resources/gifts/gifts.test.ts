import { Effect, Exit, Scope } from "effect"
import { expect, onTestFinished, test } from "vitest"
import {
    errors,
    GiftDurationTypes,
    GiftOperationError,
    type GiftCode,
    type GiftDurationType,
} from "../../../src/index.js"
import { errors as nativeErrors } from "../../../src/effect.js"
import { createTestClient as createDefaultTestClient } from "../../../src/testing.js"
import { createTestClient as createNativeTestClient } from "../../../src/effect-testing.js"
import { modes, type Mode } from "../../support/both-apis.js"
import { expectErr, settle } from "../../support/settle.js"

async function open(mode: Mode) {
    if (mode === "default") {
        const test = createDefaultTestClient()
        onTestFinished(() => test.shutdown())
        return test
    }
    const scope = Scope.makeUnsafe()
    onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)))
    return Effect.runPromise(createNativeTestClient().pipe(Scope.provide(scope)))
}

const userWire = (id = "30") => ({
    id,
    username: "gifter",
    discriminator: "0001",
    global_name: "Gifter",
    avatar: "avatar-hash",
    avatar_color: 42,
    flags: 0,
    bot: false,
    system: false,
})

const giftWire = (extra: Record<string, unknown> = {}) => ({
    code: "GIFT-2026-CODE",
    duration_type: GiftDurationTypes.Months,
    duration_quantity: 3,
    redeemed: false,
    created_by: userWire("30"),
    rules: {
        recipient: userWire("31"),
        guild: { id: "20", name: "Community", icon: "guild-icon" },
        non_premium_only: true,
    },
    expired: false,
    ...extra,
})

test.each(modes)("%s fetches gift code metadata with claim rules without caching", async (mode) => {
    const api = await open(mode)
    const route = api.rest.respond("GET /gifts/GIFT-2026-CODE", {
        body: giftWire({ extra_private: "should-not-leak" }),
    })

    const first: GiftCode = await settle(api.client.gifts.fetch("GIFT-2026-CODE"))
    const second: GiftCode = await settle(api.client.gifts.fetch("GIFT-2026-CODE"))

    expect(route.requests()).toHaveLength(2)
    expect(first).toEqual({
        code: "GIFT-2026-CODE",
        durationType: "months",
        durationQuantity: 3,
        redeemed: false,
        createdBy: {
            id: "30",
            username: "gifter",
            discriminator: "0001",
            displayName: "Gifter",
            avatar: "avatar-hash",
            avatarColor: 42,
            isBot: false,
            isSystem: false,
            flags: 0,
        },
        rules: {
            recipient: {
                id: "31",
                username: "gifter",
                discriminator: "0001",
                displayName: "Gifter",
                avatar: "avatar-hash",
                avatarColor: 42,
                isBot: false,
                isSystem: false,
                flags: 0,
            },
            guild: { id: "20", name: "Community", icon: "guild-icon" },
            nonPremiumOnly: true,
        },
        expired: false,
    })
    expect(second).toEqual(first)
    expect(Object.isFrozen(first)).toBe(true)
    expect(Object.isFrozen(first.createdBy)).toBe(true)
    expect(Object.isFrozen(first.rules)).toBe(true)
    expect(Object.isFrozen(first.rules.recipient)).toBe(true)
    expect(Object.isFrozen(first.rules.guild)).toBe(true)
    expect(JSON.stringify(first)).not.toContain("should-not-leak")
})

test.each(modes)("%s accepts all GiftDurationTypes and nullable optional gift metadata", async (mode) => {
    const api = await open(mode)
    const durations: readonly GiftDurationType[] = [
        GiftDurationTypes.Days,
        GiftDurationTypes.Weeks,
        GiftDurationTypes.Months,
        GiftDurationTypes.Years,
    ]
    for (const durationType of durations) {
        const code = `CODE_${durationType}`
        const route = api.rest.respond(`GET /gifts/${code}`, {
            body: giftWire({
                code,
                duration_type: durationType,
                duration_quantity: 1,
                redeemed: true,
                created_by: null,
                rules: { recipient: null, guild: null, non_premium_only: false },
                expired: true,
            }),
        })
        const result = await settle(api.client.gifts.fetch(code))
        expect(result).toMatchObject({
            code,
            durationType,
            durationQuantity: 1,
            redeemed: true,
            createdBy: null,
            rules: { recipient: null, guild: null, nonPremiumOnly: false },
            expired: true,
        })
        route.remove()
    }
})

test.each(modes)("%s rejects invalid gift codes locally without dispatching", async (mode) => {
    const api = await open(mode)
    const route = api.rest.respond("GET /gifts/:code", { body: giftWire() })

    for (const badCode of ["", "   ", "bad/code", "bad\\code", "bad?code", "bad#code", "bad code", ".", ".."]) {
        const failure = await expectErr(api.client.gifts.fetch(badCode))
        expect(failure).toBeInstanceOf(GiftOperationError)
        expect(failure).toMatchObject({
            _tag: "GiftOperationError",
            operation: "gifts.fetch",
            reason: "input",
            outcome: "notDispatched",
            inputValidation: { path: "code" },
        })
    }
    const nonString = await expectErr(api.client.gifts.fetch(123 as never))
    expect(nonString).toMatchObject({ _tag: "GiftOperationError", reason: "input", outcome: "notDispatched" })
    expect(route.requests()).toHaveLength(0)
})

test.each(modes)("%s maps HTTP 404 UNKNOWN_GIFT_CODE and rejects malformed gift responses", async (mode) => {
    const api = await open(mode)
    const missing = api.rest.respond("GET /gifts/MISSING123", {
        status: 404,
        body: { code: "UNKNOWN_GIFT_CODE", message: "Unknown gift code" },
    })

    const notFound = await expectErr(api.client.gifts.fetch("MISSING123"))
    expect(notFound).toBeInstanceOf(GiftOperationError)
    expect(notFound).toMatchObject({
        _tag: "GiftOperationError",
        operation: "gifts.fetch",
        reason: "notFound",
        outcome: "rejected",
        status: 404,
        apiError: { providerCode: "UNKNOWN_GIFT_CODE", code: "unknownResource" },
    })
    expect(errors.apiCode(notFound)).toBe("unknownResource")
    expect(nativeErrors.apiCode(notFound)).toBe("unknownResource")
    expect(errors.isNotFound(notFound)).toBe(true)
    missing.remove()

    for (const badBody of [
        giftWire({ duration_type: "centuries" }),
        giftWire({ duration_quantity: 0 }),
        giftWire({ redeemed: "no" }),
        giftWire({ rules: null }),
        giftWire({ rules: { recipient: null, guild: { id: "bad", name: "x", icon: null }, non_premium_only: false } }),
    ]) {
        const malformed = api.rest.respond("GET /gifts/BADRESP", { body: badBody })
        const error = await expectErr(api.client.gifts.fetch("BADRESP"))
        expect(error).toMatchObject({
            _tag: "GiftOperationError",
            operation: "gifts.fetch",
            reason: "response",
            outcome: "unknown",
        })
        malformed.remove()
    }
})
