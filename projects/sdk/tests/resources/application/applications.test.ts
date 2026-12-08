import { Cause, Effect, Exit } from "effect"
import { afterEach, expect, test, vi } from "vitest"
import type { BotApplication, PublicApplication } from "../../../src/application.js"
import { modes, setup as setupClient, type Mode } from "../../support/both-apis.js"
import { waitUntil } from "../../support/clock.js"
import { stubFetchWithHostedDiscovery } from "../../support/hosted-discovery.js"
import { settle, typedResult } from "../../support/settle.js"

afterEach(() => vi.unstubAllGlobals())

const ownerWire = (id = "1750000000000000001", extra: Record<string, unknown> = {}) => ({
    id,
    username: "owner",
    discriminator: "0001",
    global_name: null,
    avatar: null,
    avatar_color: null,
    flags: 0,
    ...extra,
})

const wire = (extra: Record<string, unknown> = {}) => ({
    id: "1750000000000000000",
    name: "Fixture bot",
    icon: null,
    description: null,
    bot_public: true,
    bot_require_code_grant: false,
    verify_key: "compatibility-placeholder",
    owner: ownerWire(),
    ...extra,
})

async function setup(mode: Mode) {
    const client = await setupClient(mode, { token: "fixture" })
    return {
        client,
        fetchApplication: async (options?: {
            timeoutMs?: number
            signal?: AbortSignal
            [key: string]: unknown
        }): Promise<BotApplication> => {
            if (mode === "default") return settle(client.application.fetch(options))
            const { signal, ...request } = options ?? {}
            const result = await Effect.runPromise(
                typedResult(client.application.fetch(request as never) as Effect.Effect<unknown, unknown>),
                signal ? { signal } : undefined,
            )
            if (result._tag === "Failure") throw result.failure
            return result.success as BotApplication
        },
        fetchPublic: async (
            applicationId: string,
            options?: { timeoutMs?: number; signal?: AbortSignal; [key: string]: unknown },
        ): Promise<PublicApplication> => {
            if (mode === "default") return settle(client.application.fetchPublic(applicationId, options))
            const { signal, ...request } = options ?? {}
            const result = await Effect.runPromise(
                typedResult(
                    client.application.fetchPublic(applicationId, request as never) as Effect.Effect<unknown, unknown>,
                ),
                signal ? { signal } : undefined,
            )
            if (result._tag === "Failure") throw result.failure
            return result.success as PublicApplication
        },
    }
}

test.each(modes)("%s projects a frozen current-bot application allowlist without cache hydration", async (mode) => {
    const calls: { path: string; method: string; authorization: string | null }[] = []
    stubFetchWithHostedDiscovery(async (url: string, init: RequestInit) => {
        calls.push({
            path: new URL(url).pathname,
            method: init.method ?? "GET",
            authorization: new Headers(init.headers).get("authorization"),
        })
        return Response.json(
            wire({
                icon: "bot-avatar",
                description: "Public bot profile",
                owner: ownerWire("1750000000000000002", { email: "owner-private@example.test" }),
                redirect_uris: ["https://callback.example.test/oauth"],
                verify_key: "compatibility-placeholder",
                bot: {
                    id: "1750000000000000000",
                    username: "fixturebot",
                    discriminator: "0001",
                    avatar: "bot-avatar",
                    banner: null,
                    bio: "Bot biography",
                    token: "bot-secret",
                    mfa_enabled: true,
                    authenticator_types: [0],
                    flags: 0,
                },
            }),
        )
    })
    const api = await setup(mode)

    const application = await api.fetchApplication()
    expect(application).toEqual({
        id: "1750000000000000000",
        name: "Fixture bot",
        icon: "bot-avatar",
        description: "Public bot profile",
        botPublic: true,
        botRequireCodeGrant: false,
        verifyKey: "compatibility-placeholder",
        owner: {
            id: "1750000000000000002",
            username: "owner",
            discriminator: "0001",
            displayName: null,
            avatar: null,
            avatarColor: null,
            isBot: false,
            isSystem: false,
            flags: 0,
        },
        ownerId: "1750000000000000002",
        bot: {
            id: "1750000000000000000",
            username: "fixturebot",
            discriminator: "0001",
            avatar: "bot-avatar",
            banner: null,
            bio: "Bot biography",
            mfaEnabled: true,
            authenticatorTypes: [0],
            flags: 0,
        },
        redirectUris: ["https://callback.example.test/oauth"],
    })
    expect(
        Object.isFrozen(application) &&
            Object.isFrozen(application.owner) &&
            Object.isFrozen(application.bot) &&
            Object.isFrozen(application.redirectUris),
    ).toBe(true)
    expect(Object.hasOwn(api.client.application, "get")).toBe(false)
    expect(calls).toEqual([
        {
            path: "/api/v1/oauth2/applications/@me",
            method: "GET",
            authorization: "Bot fixture",
        },
    ])
    expect(JSON.stringify(application)).not.toContain("private")
    expect(JSON.stringify(application)).not.toContain("secret")
})

test.each(modes)("%s validates current-app fields and ignores excluded response fields", async (mode) => {
    const api = await setup(mode)
    let response: unknown = wire()
    stubFetchWithHostedDiscovery(async () => Response.json(response))

    await expect(api.fetchApplication()).resolves.toMatchObject({ icon: null, description: null })
    for (const malformed of [
        wire({ id: "bad" }),
        wire({ name: 42 }),
        wire({ icon: undefined }),
        wire({ description: undefined }),
        wire({ bot_public: "yes" }),
        wire({ bot_require_code_grant: null }),
        wire({ verify_key: null }),
        wire({ owner: undefined }),
        wire({ owner: null }),
        wire({ owner: { username: "owner" } }),
        wire({ owner: { id: "owner" } }),
        wire({ owner: ownerWire("1750000000000000001", { username: 4 }) }),
        wire({ redirect_uris: "not-an-array" }),
        wire({ bot: { id: "bad" } }),
    ]) {
        response = malformed
        await expect(api.fetchApplication()).rejects.toMatchObject({
            _tag: "BotApplicationOperationError",
            operation: "application.fetch",
            reason: "response",
            outcome: "unknown",
        })
    }
    response = wire({
        extra_field: "ignored",
        owner: ownerWire("1750000000000000001", { email: "private-owner@example.test" }),
    })
    const decoded = await api.fetchApplication()
    expect(decoded).toMatchObject({
        id: "1750000000000000000",
        ownerId: "1750000000000000001",
    })
    expect(JSON.stringify(decoded)).not.toContain("private-owner@example.test")
    expect(JSON.stringify(decoded)).not.toContain("ignored")
})

// Transient read retries are the shared policy covered in client/read-retries.test.ts
test.each(modes)("%s rejects app reads without exposing private provider bodies", async (mode) => {
    const api = await setup(mode)
    stubFetchWithHostedDiscovery(async () => Response.json({ message: "bot-secret response" }, { status: 403 }))
    let failure: unknown
    try {
        await api.fetchApplication()
    } catch (error) {
        failure = error
    }
    expect(failure).toMatchObject({
        _tag: "BotApplicationOperationError",
        operation: "application.fetch",
        reason: "rejected",
        outcome: "rejected",
        status: 403,
    })
    expect(JSON.stringify(failure)).not.toContain("bot-secret")
})

test.each(modes)("%s rejects invalid options before dispatch and waits for request cancellation", async (mode) => {
    const api = await setup(mode)
    const fetch = vi.fn()
    stubFetchWithHostedDiscovery(fetch)
    await expect(api.fetchApplication({ timeoutMs: 0 })).rejects.toMatchObject({
        _tag: "BotApplicationOperationError",
        reason: "input",
        outcome: "notDispatched",
    })
    await expect(api.fetchApplication({ unknown: true } as never)).rejects.toMatchObject({
        _tag: "BotApplicationOperationError",
        reason: "input",
        outcome: "notDispatched",
    })
    expect(fetch).not.toHaveBeenCalled()

    let started = false
    stubFetchWithHostedDiscovery(
        (_url: string, init: RequestInit) =>
            new Promise<Response>((_resolve, reject) => {
                started = true
                init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
            }),
    )
    const controller = new AbortController()
    if (mode === "default") {
        const pending = api.fetchApplication({ signal: controller.signal })
        await waitUntil(() => started, { message: "The request did not start" })
        controller.abort()
        await expect(pending).rejects.toMatchObject({ _tag: "CancelledError" })
    } else {
        const pending = Effect.runPromiseExit(api.client.application.fetch() as Effect.Effect<unknown, unknown>, {
            signal: controller.signal,
        })
        await waitUntil(() => started, { message: "The request did not start" })
        controller.abort()
        const exit = await pending
        expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
    }
})

const publicWire = (extra: Record<string, unknown> = {}) => ({
    id: "1750000000000000010",
    name: "Public app",
    icon: "app-icon",
    description: "Public summary",
    redirect_uris: ["https://app.example.test/callback"],
    scopes: ["identify", "bot"],
    bot_public: true,
    bot: {
        id: "1750000000000000011",
        username: "publicbot",
        discriminator: "0001",
        avatar: "bot-avatar",
        banner: null,
        bio: "Bot bio",
        flags: 16,
    },
    ...extra,
})

test.each(modes)("%s fetches frozen public application metadata and strips tokens and current_user", async (mode) => {
    const calls: { path: string; method: string; authorization: string | null }[] = []
    let response: unknown = publicWire({
        bot: {
            id: "1750000000000000011",
            username: "publicbot",
            discriminator: "0001",
            bio: "Bot bio",
            token: "secret-bot-token",
            flags: 16,
        },
        current_user: { id: "1750000000000000099", username: "private-viewer", discriminator: "0001" },
    })
    stubFetchWithHostedDiscovery(async (url: string, init: RequestInit) => {
        calls.push({
            path: new URL(url).pathname,
            method: init.method ?? "GET",
            authorization: new Headers(init.headers).get("authorization"),
        })
        return Response.json(response)
    })
    const api = await setup(mode)

    const withBot = await api.fetchPublic(" 1750000000000000010 ")
    expect(withBot).toEqual({
        id: "1750000000000000010",
        name: "Public app",
        icon: "app-icon",
        description: "Public summary",
        redirectUris: ["https://app.example.test/callback"],
        scopes: ["identify", "bot"],
        botPublic: true,
        bot: {
            id: "1750000000000000011",
            username: "publicbot",
            discriminator: "0001",
            avatar: null,
            banner: null,
            bio: "Bot bio",
            flags: 16,
        },
    })
    expect(Object.isFrozen(withBot)).toBe(true)
    expect(Object.isFrozen(withBot.redirectUris)).toBe(true)
    expect(Object.isFrozen(withBot.scopes)).toBe(true)
    expect(Object.isFrozen(withBot.bot)).toBe(true)
    expect(JSON.stringify(withBot)).not.toContain("secret-bot-token")
    expect(JSON.stringify(withBot)).not.toContain("private-viewer")

    response = publicWire({ bot: null, icon: null, description: null })
    const withoutBot = await api.fetchPublic("1750000000000000010")
    expect(withoutBot.bot).toBeNull()
    expect(calls).toEqual([
        { path: "/api/v1/oauth2/applications/1750000000000000010/public", method: "GET", authorization: "Bot fixture" },
        { path: "/api/v1/oauth2/applications/1750000000000000010/public", method: "GET", authorization: "Bot fixture" },
    ])
})

test.each(modes)(
    "%s validates applicationId locally and rejects malformed public application payloads",
    async (mode) => {
        const api = await setup(mode)
        const fetch = vi.fn()
        stubFetchWithHostedDiscovery(fetch)

        for (const badId of ["", "abc", "0123", 123 as unknown as string, "9223372036854775808"]) {
            await expect(api.fetchPublic(badId)).rejects.toMatchObject({
                _tag: "BotApplicationOperationError",
                operation: "application.fetchPublic",
                reason: "input",
                outcome: "notDispatched",
                inputValidation: expect.objectContaining({ path: "applicationId" }),
            })
        }
        expect(fetch).not.toHaveBeenCalled()

        let response: unknown = publicWire()
        stubFetchWithHostedDiscovery(async () => Response.json(response))
        for (const malformed of [
            publicWire({ id: "1750000000000000099" }),
            publicWire({ redirect_uris: [123] }),
            publicWire({ scopes: "identify" }),
            publicWire({ bot_public: "true" }),
            publicWire({ bot: undefined }),
            publicWire({ bot: { ...publicWire().bot, flags: -1 } }),
            publicWire({ bot: { ...publicWire().bot, avatar: 42 } }),
        ]) {
            response = malformed
            await expect(api.fetchPublic("1750000000000000010")).rejects.toMatchObject({
                _tag: "BotApplicationOperationError",
                operation: "application.fetchPublic",
                reason: "response",
                outcome: "unknown",
            })
        }
    },
)

test.each(modes)(
    "%s classifies public application HTTP errors, retries 503, cancels and fails when closed",
    async (mode) => {
        const api = await setup(mode)
        stubFetchWithHostedDiscovery(async () => Response.json({ message: "missing" }, { status: 404 }))
        await expect(api.fetchPublic("1750000000000000010")).rejects.toMatchObject({
            _tag: "BotApplicationOperationError",
            operation: "application.fetchPublic",
            reason: "notFound",
            outcome: "rejected",
            status: 404,
        })

        stubFetchWithHostedDiscovery(async () => Response.json({ message: "forbidden" }, { status: 403 }))
        await expect(api.fetchPublic("1750000000000000010")).rejects.toMatchObject({
            _tag: "BotApplicationOperationError",
            operation: "application.fetchPublic",
            reason: "rejected",
            outcome: "rejected",
            status: 403,
        })

        let attempts = 0
        stubFetchWithHostedDiscovery(async () => {
            attempts += 1
            return attempts === 1 ? new Response("temporary", { status: 503 }) : Response.json(publicWire())
        })
        await expect(api.fetchPublic("1750000000000000010")).resolves.toMatchObject({ id: "1750000000000000010" })
        expect(attempts).toBe(2)

        let started = false
        stubFetchWithHostedDiscovery(
            (_url: string, init: RequestInit) =>
                new Promise<Response>((_resolve, reject) => {
                    started = true
                    init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
                }),
        )
        const controller = new AbortController()
        if (mode === "default") {
            const pending = api.fetchPublic("1750000000000000010", { signal: controller.signal })
            await waitUntil(() => started, { message: "The request did not start" })
            controller.abort()
            await expect(pending).rejects.toMatchObject({ _tag: "CancelledError" })
        } else {
            const pending = Effect.runPromiseExit(
                api.client.application.fetchPublic("1750000000000000010") as Effect.Effect<unknown, unknown>,
                { signal: controller.signal },
            )
            await waitUntil(() => started, { message: "The request did not start" })
            controller.abort()
            const exit = await pending
            expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
        }

        await settle(api.client.shutdown())
        await expect(api.fetchPublic("1750000000000000010")).rejects.toMatchObject({
            _tag: "ClientClosedError",
        })
    },
)
