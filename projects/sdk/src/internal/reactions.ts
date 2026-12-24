/**
 * Reaction operations, reaction user pages and reaction gateway projections.
 * Invariant: Reaction events never change cached message snapshots.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import {
    reactions,
    type ReactionEmoji,
    type ReactionEmojiInput,
    type ReactionTarget,
    type ReactionUser,
    type ReactionUsersPage,
} from "#sdk/reactions"
import { inputValidationFailure, unsupportedKeyFailure } from "#sdk/input-validation"
import { identifier, inputId, record } from "./decode/primitives.js"
import { rejectCheck } from "./decode/trace.js"
import { decodeDispatchMember } from "./guilds.js"
import { decodeMessageUser } from "./message.js"

export function encodeReactionUsersQuery(query: unknown, subject = "Reaction user") {
    const input = query === undefined ? {} : query
    if (!record(input)) return inputValidationFailure("query", "type", subject + " query must be an object")
    const unsupported = unsupportedKeyFailure(
        input,
        ["limit", "after"],
        "query",
        "the " + subject.toLowerCase() + " query",
    )
    if (unsupported) return unsupported
    const limitInput = input.limit
    const suppliedAfter = input.after
    const limit = limitInput === undefined ? 25 : limitInput
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100)
        return inputValidationFailure("query.limit", "range", subject + " limit must be an integer from 1 through 100")
    const after = suppliedAfter === undefined ? undefined : inputId(suppliedAfter)
    if (suppliedAfter !== undefined && after === undefined)
        return inputValidationFailure(
            "query.after",
            "format",
            subject + " cursor must be a decimal ID string, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    const params = new URLSearchParams({ limit: String(limit) })
    if (after !== undefined) params.set("after", after)
    return { limit, after, params }
}

export function decodeReactionUsersPage(
    value: unknown,
    query: { readonly limit: number; readonly after: string | undefined; readonly params: URLSearchParams },
): ReactionUsersPage | undefined {
    if (
        !record(value) ||
        !Array.isArray(value.items) ||
        value.items.length > query.limit ||
        typeof value.has_more !== "boolean"
    )
        return undefined
    const items: ReactionUser[] = []
    let previous = query.after === undefined ? undefined : BigInt(query.after)
    for (const item of value.items) {
        const user = decodeMessageUser(item)
        if (user === undefined || user === true) return undefined
        const id = BigInt(user.id)
        if (previous !== undefined && id <= previous) return rejectCheck("order")
        previous = id
        items.push(user)
    }
    if (value.has_more) {
        if (items.length === 0 || value.next_after !== items.at(-1)!.id) return undefined
    } else if (value.next_after !== null) return undefined
    return Object.freeze({
        items: Object.freeze(items),
        hasMore: value.has_more,
        nextAfter: value.next_after as string | null,
    })
}

const name = (value: unknown): value is string =>
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    value.isWellFormed() &&
    // oxlint-disable-next-line no-control-regex -- rejects control characters and spaces in emoji names
    !/[\x00-\x20\x7f]/.test(value)

/** Reaction emoji as requests send it: Unicode text that keeps any U+FE0F, or a custom emoji name and decimal ID */
export type ResolvedReactionEmoji = string | { readonly name: string; readonly id: string }

export function resolveReactionEmoji(value: ReactionEmojiInput): ResolvedReactionEmoji | undefined {
    const parsed = reactions.parse(value)
    if (parsed === undefined) return undefined
    return parsed.kind === "unicode" ? parsed.name : { name: parsed.name, id: parsed.id }
}

export function encodeReactionEmoji(value: ReactionEmojiInput): string | undefined {
    const parsed = reactions.parse(value)
    if (parsed === undefined) return undefined
    return encodeURIComponent(parsed.kind === "unicode" ? parsed.name : `${parsed.name}:${parsed.id}`)
}

/** True when a received reaction emoji matches a resolved selector (Unicode by text without U+FE0F, custom by ID) */
export function matchesResolvedEmoji(received: ReactionEmoji, target: ResolvedReactionEmoji): boolean {
    return typeof target === "string"
        ? received.id === undefined && reactions.normalizeUnicode(received.name) === reactions.normalizeUnicode(target)
        : received.id === target.id
}

/** True when collectors would match the same reactions for both emojis, so U+FE0F spellings count as the same emoji */
export function sameResolvedEmoji(left: ResolvedReactionEmoji, right: ResolvedReactionEmoji): boolean {
    return typeof left === "string"
        ? typeof right === "string" && reactions.normalizeUnicode(left) === reactions.normalizeUnicode(right)
        : typeof right !== "string" && left.id === right.id
}

function emoji(value: unknown): ReactionEmoji | undefined {
    if (!record(value) || !name(value.name)) return undefined
    if (value.id !== undefined && !identifier(value.id)) return undefined
    if (value.animated !== undefined && (typeof value.animated !== "boolean" || value.id === undefined))
        return undefined
    return Object.freeze({
        name: value.name,
        ...(value.id === undefined ? {} : { id: value.id as string }),
        ...(value.animated === undefined ? {} : { animated: value.animated as boolean }),
    })
}

export const reactionEvents = {
    MESSAGE_REACTION_ADD: "messageReactionAdd",
    MESSAGE_REACTION_ADD_MANY: "messageReactionAddMany",
    MESSAGE_REACTION_REMOVE: "messageReactionRemove",
    MESSAGE_REACTION_REMOVE_ALL: "messageReactionRemoveAll",
    MESSAGE_REACTION_REMOVE_EMOJI: "messageReactionRemoveEmoji",
} as const

export function decodeReaction(event: keyof typeof reactionEvents, value: unknown) {
    if (
        !record(value) ||
        !identifier(value.channel_id) ||
        !identifier(value.message_id) ||
        (value.guild_id !== undefined && !identifier(value.guild_id)) ||
        (value.session_id !== undefined && (typeof value.session_id !== "string" || value.session_id.length === 0))
    )
        return undefined
    const target: ReactionTarget = {
        id: value.message_id,
        channelId: value.channel_id,
        ...(value.guild_id === undefined ? {} : { guildId: value.guild_id as string }),
        ...(value.session_id === undefined ? {} : { sessionId: value.session_id }),
    }
    if (event === "MESSAGE_REACTION_REMOVE_ALL") return Object.freeze(target)
    if (event === "MESSAGE_REACTION_ADD_MANY") {
        if (!Array.isArray(value.reactions) || value.reactions.length === 0 || value.reactions.length > 512)
            return undefined
        const reactions = []
        for (const item of value.reactions) {
            if (!record(item) || !identifier(item.user_id)) return undefined
            const decoded = emoji(item.emoji)
            if (!decoded) return undefined
            const member =
                value.guild_id === undefined
                    ? undefined
                    : decodeDispatchMember("MESSAGE_REACTION_ADD", {
                          guild_id: value.guild_id,
                          user_id: item.user_id,
                          member: item.member,
                      })
            reactions.push(
                Object.freeze({
                    userId: item.user_id,
                    emoji: decoded,
                    ...(member === undefined ? {} : { member }),
                }),
            )
        }
        return Object.freeze({ ...target, reactions: Object.freeze(reactions) })
    }
    const decoded = emoji(value.emoji)
    if (!decoded) return undefined
    if (event === "MESSAGE_REACTION_REMOVE_EMOJI") return Object.freeze({ ...target, emoji: decoded })
    if (!identifier(value.user_id)) return undefined
    const member = decodeDispatchMember(event, value)
    return Object.freeze({
        ...target,
        emoji: decoded,
        userId: value.user_id,
        ...(member === undefined ? {} : { member }),
    })
}
