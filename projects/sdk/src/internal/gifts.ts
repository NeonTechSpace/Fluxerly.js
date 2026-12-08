/**
 * Gift code reads: Validates gift codes and decodes Fluxer's gift metadata responses.
 * Invariant: Gift codes can grant entitlements, so they stay out of diagnostics and route templates, and results are
 * frozen without cache retention.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import {
    GiftDurationTypes,
    type GiftClaimGuild,
    type GiftClaimRules,
    type GiftCode,
    type GiftDurationType,
} from "#sdk/gifts"
import { inputValidationFailure, type InputValidationFailure } from "#sdk/input-validation"
import { identifier, nullableText, optionalNullableText, record } from "./decode/primitives.js"
import { decodeUser } from "./users.js"

/** Validated gift code read request. Shared REST owns admission, retries and cleanup */
export interface GiftRequest<A> {
    readonly path: string
    readonly method: "GET"
    readonly status: 200
    readonly decode: (value: unknown) => A | undefined
}

const durationValues = new Set<string>(Object.values(GiftDurationTypes))

const giftCodeValue = (value: unknown): value is string =>
    typeof value === "string" &&
    value.length > 0 &&
    value.isWellFormed() &&
    // oxlint-disable-next-line no-control-regex -- rejects control characters and URL delimiters in gift codes
    !/[\s\x00-\x1f\x7f/?#\\]/u.test(value) &&
    value !== "." &&
    value !== ".."

function decodeGiftClaimGuild(value: unknown): GiftClaimGuild | null | undefined {
    if (value === null) return null
    if (!record(value) || !identifier(value.id) || !nullableText(value.name) || !optionalNullableText(value.icon))
        return undefined
    return Object.freeze({
        id: value.id,
        name: value.name,
        icon: value.icon ?? null,
    })
}

function decodeGiftClaimRules(value: unknown): GiftClaimRules | undefined {
    if (!record(value) || typeof value.non_premium_only !== "boolean") return undefined
    const recipient = value.recipient === null ? null : decodeUser(value.recipient)
    if (recipient === undefined) return undefined
    const guild = decodeGiftClaimGuild(value.guild)
    if (guild === undefined) return undefined
    return Object.freeze({
        recipient,
        guild,
        nonPremiumOnly: value.non_premium_only,
    })
}

function decodeGiftCode(value: unknown): GiftCode | undefined {
    if (
        !record(value) ||
        typeof value.code !== "string" ||
        value.code.length === 0 ||
        typeof value.duration_type !== "string" ||
        !durationValues.has(value.duration_type) ||
        typeof value.duration_quantity !== "number" ||
        !Number.isSafeInteger(value.duration_quantity) ||
        value.duration_quantity < 1 ||
        typeof value.redeemed !== "boolean" ||
        typeof value.expired !== "boolean"
    )
        return undefined
    const createdBy = value.created_by === undefined || value.created_by === null ? null : decodeUser(value.created_by)
    if (createdBy === undefined) return undefined
    const rules = decodeGiftClaimRules(value.rules)
    if (rules === undefined) return undefined
    return Object.freeze({
        code: value.code,
        durationType: value.duration_type as GiftDurationType,
        durationQuantity: value.duration_quantity,
        redeemed: value.redeemed,
        createdBy,
        rules,
        expired: value.expired,
    })
}

/** Validate a gift code and construct a GET /gifts/{code} metadata read without caching */
export function giftFetch(rawCode: string): GiftRequest<GiftCode> | InputValidationFailure {
    if (!giftCodeValue(rawCode))
        return inputValidationFailure(
            "code",
            "format",
            "Gift codes must be non-empty strings without whitespace, control characters or URL delimiters",
        )
    return {
        path: `/gifts/${encodeURIComponent(rawCode)}`,
        method: "GET",
        status: 200,
        decode: decodeGiftCode,
    }
}
