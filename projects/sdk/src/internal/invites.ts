/**
 * Invite operations and invite gateway projections.
 * Invariant: Invite codes grant access, so they stay out of diagnostics and are masked in log records.
 * Implements [SDK contracts: Logging](/docs/SDK-CONTRACTS.md#logging)
 */
import type { Invite, InviteCreate, InviteMetadata } from "#sdk/invites"
import type { InviteDeleteEvent } from "#sdk/events"
import type { GuildRequest } from "./guilds.js"
import { identifier, inputId, nonNegativeInteger as integer, record } from "./decode/primitives.js"
import { rejectCheck } from "./decode/trace.js"
import { auditSettings } from "./moderation.js"
import { InputValidationFailure, inputValidationFailure, unsupportedKeyFailure } from "#sdk/input-validation"
import { timestamp } from "./decode/timestamp.js"
import { normalizeText } from "./field-text.js"
import { decodeUser } from "./users.js"
import type { AuditedRequestOptions } from "#sdk/client"

const hostedInvite = "https://fluxer.gg"

const codeValue = (value: unknown): value is string =>
    typeof value === "string" &&
    value.length > 0 &&
    value.isWellFormed() &&
    // oxlint-disable-next-line no-control-regex -- rejects control characters in invite codes
    !/[\s\x00-\x1f\x7f/?#\\]/u.test(value) &&
    value !== "." &&
    value !== ".."

// oxlint-disable-next-line complexity -- a flat decoder, one check and one field mapping per invite field
function decode(value: unknown, inviteBase = hostedInvite): Invite | undefined {
    if (
        !record(value) ||
        !codeValue(value.code) ||
        (value.type !== 0 && value.type !== 1) ||
        !record(value.channel) ||
        !identifier(value.channel.id) ||
        !integer(value.channel.type) ||
        (value.channel.name !== undefined && value.channel.name !== null && typeof value.channel.name !== "string") ||
        !integer(value.member_count) ||
        typeof value.temporary !== "boolean" ||
        (value.expires_at !== undefined && value.expires_at !== null && !timestamp(value.expires_at)) ||
        (value.inviter !== undefined &&
            value.inviter !== null &&
            (!record(value.inviter) || !identifier(value.inviter.id)))
    )
        return undefined
    if (
        value.type === 0 &&
        (!record(value.guild) ||
            !identifier(value.guild.id) ||
            typeof value.guild.name !== "string" ||
            (value.guild.icon !== undefined && value.guild.icon !== null && typeof value.guild.icon !== "string") ||
            (value.guild.features !== undefined &&
                !(
                    Array.isArray(value.guild.features) &&
                    value.guild.features.every((item) => typeof item === "string")
                )) ||
            (value.guild.badge_ids !== undefined &&
                !(Array.isArray(value.guild.badge_ids) && value.guild.badge_ids.every(identifier))) ||
            !integer(value.presence_count))
    )
        return undefined
    const guild = value.guild as Record<string, unknown> | undefined
    const inviter = record(value.inviter) ? decodeUser(value.inviter) : undefined
    return Object.freeze({
        code: value.code,
        url: `${inviteBase}/${encodeURIComponent(value.code)}`,
        type: value.type === 0 ? "guild" : "group",
        channel: Object.freeze({
            id: value.channel.id,
            type: value.channel.type,
            ...(value.channel.name === undefined ? {} : { name: value.channel.name as string | null }),
        }),
        ...(value.type === 0
            ? {
                  guild: Object.freeze({
                      id: guild!.id as string,
                      name: guild!.name as string,
                      ...(guild!.icon === undefined ? {} : { icon: guild!.icon as string | null }),
                      ...(guild!.features === undefined
                          ? {}
                          : { features: Object.freeze([...(guild!.features as string[])]) }),
                      ...(guild!.badge_ids === undefined
                          ? {}
                          : { badgeIds: Object.freeze([...(guild!.badge_ids as string[])]) }),
                  }),
                  presenceCount: value.presence_count as number,
              }
            : {}),
        ...(value.inviter === undefined
            ? {}
            : { inviterId: value.inviter === null ? null : (value.inviter as { id: string }).id }),
        ...(inviter === undefined ? {} : { inviter }),
        memberCount: value.member_count,
        ...(value.expires_at === undefined ? {} : { expiresAt: value.expires_at as string | null }),
        temporary: value.temporary,
    })
}

function metadata(value: unknown, inviteBase = hostedInvite): InviteMetadata | undefined {
    const base = decode(value, inviteBase)
    if (
        !base ||
        !record(value) ||
        !timestamp(value.created_at) ||
        !integer(value.uses) ||
        !integer(value.max_uses) ||
        (base.type === "guild" && !integer(value.max_age))
    )
        return undefined
    return Object.freeze({
        ...base,
        createdAt: value.created_at,
        uses: value.uses,
        maxUses: value.max_uses,
        ...(base.type === "guild" ? { maxAgeSeconds: value.max_age as number } : {}),
    })
}

/** Decode the complete metadata emitted by INVITE_CREATE without retaining it */
export function decodeInviteMetadata(value: unknown, inviteBase = hostedInvite): InviteMetadata | undefined {
    return metadata(value, inviteBase)
}

/** Decode INVITE_DELETE's intentionally smaller terminal identity without retaining it */
export function decodeInviteDelete(value: unknown): InviteDeleteEvent | undefined {
    if (
        !record(value) ||
        !codeValue(value.code) ||
        (value.channel_id !== undefined && !identifier(value.channel_id)) ||
        (value.guild_id !== undefined && !identifier(value.guild_id))
    )
        return undefined
    return Object.freeze({
        code: value.code,
        ...(value.channel_id === undefined ? {} : { channelId: value.channel_id }),
        ...(value.guild_id === undefined ? {} : { guildId: value.guild_id }),
    })
}

export function inviteFetch(code: string, inviteBase = hostedInvite): GuildRequest<Invite> | InputValidationFailure {
    // Fluxer reads the code path segment as createStringType(), which removes U+000C and U+202E and trims the code before
    // its value must hold 1 through 256 UTF-16 code units (fluxer_common/js/fluxer-schema/src/domains/common/CommonParamSchemas.ts:42-44
    // and fluxer_common/js/fluxer-schema/src/primitives/SchemaPrimitives.ts:15-22 and 179-186, applied by
    // fluxer_api/src/api/invite/InviteController.ts:24, 47 and 76). The SDK checks and sends that normalized code, and
    // compares the stored code Fluxer returns with it (fluxer_api/src/api/invite/InviteRequestService.ts:64-65). The
    // check is input-only, since received codes keep their wider decoding
    const normalized = typeof code === "string" ? normalizeText(code) : code
    if (!codeValue(normalized) || normalized.length > 256)
        return inputValidationFailure(
            "code",
            "format",
            "Invite code must be well-formed text of 1 through 256 UTF-16 code units after Fluxer's normalization, without inner whitespace, control characters or URL path/query/fragment separators, and cannot be . or ..",
        )
    return {
        guildId: "invites",
        bucket: "invites:code",
        path: `/invites/${encodeURIComponent(normalized)}`,
        method: "GET",
        status: 200,
        // Fluxer can resolve a vanity code using a lowercase fallback
        decode: (value, instance) => {
            const item = decode(value, instance?.invite ?? inviteBase)
            return item === undefined || item.code === normalized || item.code === normalized.toLowerCase()
                ? item
                : rejectCheck("targetMismatch")
        },
    }
}

export function inviteList(
    kind: "guilds" | "channels",
    rawId: string,
    inviteBase = hostedInvite,
): GuildRequest<readonly InviteMetadata[]> | InputValidationFailure {
    const id = inputId(rawId)
    if (id === undefined)
        return inputValidationFailure(
            kind === "guilds" ? "guildId" : "channelId",
            "format",
            kind === "guilds"
                ? "Guild IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly"
                : "Channel IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    return {
        guildId: id,
        bucket: `${kind}:invites`,
        path: `/${kind}/${id}/invites`,
        method: "GET",
        status: 200,
        decode: (value, instance) => {
            if (!Array.isArray(value)) return undefined
            const result: InviteMetadata[] = []
            const codes = new Set<string>()
            for (const entry of value) {
                const item = metadata(entry, instance?.invite ?? inviteBase)
                if (
                    !item ||
                    codes.has(item.code) ||
                    (kind === "guilds" ? item.guild?.id !== id : item.channel.id !== id)
                )
                    return undefined
                codes.add(item.code)
                result.push(item)
            }
            return Object.freeze(result)
        },
    }
}

export function inviteCreate(
    channelId: string,
    input?: InviteCreate,
    options?: AuditedRequestOptions,
    inviteBase = hostedInvite,
): GuildRequest<InviteMetadata> | InputValidationFailure {
    const value = input === undefined ? {} : input
    const base = inviteList("channels", channelId, inviteBase)
    const audit = auditSettings(options)
    if (base instanceof InputValidationFailure) return base
    if (audit instanceof InputValidationFailure) return audit
    if (!record(value)) return inputValidationFailure("input", "type", "Invite input must be an object")
    const unsupported = unsupportedKeyFailure(
        value,
        ["maxAgeSeconds", "maxUses", "unique", "temporary"],
        "input",
        "the invite input",
    )
    if (unsupported) return unsupported
    const maxAgeSeconds = value.maxAgeSeconds === undefined ? 86_400 : value.maxAgeSeconds
    const maxUses = value.maxUses === undefined ? 0 : value.maxUses
    const unique = value.unique === undefined ? true : value.unique
    const temporary = value.temporary === undefined ? false : value.temporary
    if (!integer(maxAgeSeconds, 604_800))
        return inputValidationFailure(
            "maxAgeSeconds",
            "range",
            "Invite maximum age must be an integer from 0 through 604,800 seconds",
        )
    if (!integer(maxUses, 100))
        return inputValidationFailure("maxUses", "range", "Invite maximum uses must be an integer from 0 through 100")
    if (typeof unique !== "boolean")
        return inputValidationFailure("unique", "type", "Invite option unique must be a boolean")
    if (typeof temporary !== "boolean")
        return inputValidationFailure("temporary", "type", "Invite option temporary must be a boolean")
    return {
        ...base,
        ...audit,
        method: "POST",
        json: JSON.stringify({ max_age: maxAgeSeconds, max_uses: maxUses, unique, temporary }),
        decode: (value, instance) => {
            const item = metadata(value, instance?.invite ?? inviteBase)
            // The list request holds the trimmed channel ID under its major ID
            return item === undefined || item.channel.id === base.guildId ? item : rejectCheck("targetMismatch")
        },
    }
}

export function inviteDelete(
    code: string,
    options?: AuditedRequestOptions,
    inviteBase = hostedInvite,
): GuildRequest<void> | InputValidationFailure {
    const base = inviteFetch(code, inviteBase)
    const audit = auditSettings(options)
    if (base instanceof InputValidationFailure) return base
    if (audit instanceof InputValidationFailure) return audit
    return { ...base, ...audit, method: "DELETE", status: 204, decode: () => undefined }
}
