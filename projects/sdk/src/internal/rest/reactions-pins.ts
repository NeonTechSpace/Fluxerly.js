/**
 * Pure REST request builders for message reaction and pin operations
 */
import type { AuditedRequestOptions } from "#sdk/client"
import { InputValidationFailure } from "#sdk/input-validation"
import type { PollVotersQuery, MessageUser, MessageCore, MessageReference } from "#sdk/messages"
import type { MessagePinsPage, MessagePinsQuery } from "#sdk/pins"
import type { ReactionEmojiInput, ReactionRequestOptions, ReactionUsersPage, ReactionUsersQuery } from "#sdk/reactions"
import { auditSettings } from "#sdk/internal/audit"
import { inputId, record } from "#sdk/internal/decode/primitives"
import { decodeMessageUser, snapshotReference } from "#sdk/internal/message"
import type { MessageDecoder } from "#sdk/internal/message-fields"
import { decodePinsPage, encodePinsQuery } from "#sdk/internal/pins"
import { decodeReactionUsersPage, encodeReactionEmoji, encodeReactionUsersQuery } from "#sdk/internal/reactions"
import { inputFailure, localInputFailure, type RestFailure } from "./classify.js"
import { operationOptionKeys, readDecoded, type BuiltRequest } from "./runtime.js"

export function buildReactionUsersRequest(
    target: MessageReference,
    emoji: ReactionEmojiInput,
    query?: ReactionUsersQuery,
): BuiltRequest<ReactionUsersPage> | RestFailure {
    const encoded = encodeReactionEmoji(emoji)
    const page = encodeReactionUsersQuery(query)
    const ref = snapshotReference(target)
    if (ref === undefined)
        return localInputFailure("target", "format", "Message targets require decimal id and channelId strings")
    if (encoded === undefined)
        return localInputFailure(
            "emoji",
            "format",
            "Reaction emoji must be Unicode text or a custom emoji with a decimal ID",
        )
    if (page instanceof InputValidationFailure) return inputFailure(page.detail)
    return {
        request: {
            method: "GET",
            channel: ref.channelId,
            bucket: "reaction",
            path: `/channels/${ref.channelId}/messages/${ref.id}/reactions/${encoded}/users?${page.params}`,
            body: undefined,
            status: 200,
            decode: async (response, _instance, signal) => {
                return readDecoded(response, signal, (value) => decodeReactionUsersPage(value, page))
            },
        },
    }
}

/** Validate a reactor user ID and compute the 1-item exclusive cursor query that tests whether that user reacted */
export function buildHasReactionQuery(
    rawUserId: string,
): { readonly userId: string; readonly query: ReactionUsersQuery } | RestFailure {
    const userId = inputId(rawUserId)
    if (userId === undefined)
        return localInputFailure(
            "userId",
            "format",
            "User IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    // Reactors are listed by ascending ID after an exclusive cursor, so the first one after the ID below
    // this user's is this user exactly when this user reacted
    const below = BigInt(userId) - 1n
    const query: ReactionUsersQuery = below > 0n ? { limit: 1, after: below.toString() } : { limit: 1 }
    return { userId, query }
}

export function buildReactionRequest(
    operation: "addReaction" | "removeReaction" | "removeUserReaction" | "clearReaction" | "clearReactions",
    target: MessageReference,
    emoji: ReactionEmojiInput | undefined,
    rawUserId?: string,
    options?: ReactionRequestOptions,
): BuiltRequest<void> | RestFailure {
    const encoded = operation === "clearReactions" ? "" : encodeReactionEmoji(emoji as ReactionEmojiInput)
    const ref = snapshotReference(target)
    if (ref === undefined)
        return localInputFailure("target", "format", "Message targets require decimal id and channelId strings")
    if (encoded === undefined)
        return localInputFailure(
            "emoji",
            "format",
            "Reaction emoji must be Unicode text or a custom emoji with a decimal ID",
        )
    const userId = inputId(rawUserId)
    if (operation === "removeUserReaction" && userId === undefined)
        return localInputFailure(
            "userId",
            "format",
            "User IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    const supportsSession =
        operation === "addReaction" || operation === "removeReaction" || operation === "removeUserReaction"
    let sessionId: string | undefined
    if (supportsSession && options !== undefined) {
        if (!record(options)) return localInputFailure("options", "type", "Reaction options must be an object")
        const rawSessionId = options.sessionId
        if (rawSessionId !== undefined) {
            if (
                typeof rawSessionId !== "string" ||
                rawSessionId.length < 1 ||
                rawSessionId.length > 64 ||
                // oxlint-disable-next-line no-control-regex -- rejects control characters in session IDs
                /[\x00-\x1f\x7f]/.test(rawSessionId)
            )
                return localInputFailure(
                    "options.sessionId",
                    "format",
                    "Reaction sessionId must be a string of 1 through 64 characters without control characters",
                )
            sessionId = rawSessionId
        }
    }
    const suffix =
        operation === "clearReactions"
            ? ""
            : operation === "clearReaction"
              ? `/${encoded}`
              : `/${encoded}/${operation === "removeUserReaction" ? userId : "@me"}`
    return {
        request: {
            method: operation === "addReaction" ? "PUT" : "DELETE",
            channel: ref.channelId,
            bucket: "reaction",
            path: `/channels/${ref.channelId}/messages/${ref.id}/reactions${suffix}${sessionId === undefined ? "" : `?session_id=${encodeURIComponent(sessionId)}`}`,
            body: undefined,
            status: 204,
            decode: async () => {},
        },
        ...(supportsSession ? { optionKeys: [...operationOptionKeys, "sessionId"] } : {}),
    }
}

export function buildPinsRequest<M extends MessageCore>(
    decodeMessage: MessageDecoder<M>,
    rawChannel: string,
    query?: MessagePinsQuery,
): BuiltRequest<MessagePinsPage<M>> | RestFailure {
    // An ID that is not valid stays as given, so the encoder refuses it with the channel failure
    const channel = inputId(rawChannel) ?? rawChannel
    const page = encodePinsQuery(channel, query)
    if (page instanceof InputValidationFailure) return inputFailure(page.detail)
    return {
        request: {
            method: "GET",
            channel,
            bucket: "pins",
            path: `/channels/${channel}/messages/pins?${page.params}`,
            body: undefined,
            status: 200,
            decode: async (response, _instance, signal) => {
                return readDecoded(response, signal, (value) => decodePinsPage(value, channel, page, decodeMessage))
            },
        },
    }
}

export function buildPinRequest(
    operation: "pin" | "unpin",
    target: MessageReference,
    options?: AuditedRequestOptions,
): BuiltRequest<void> | RestFailure {
    const ref = snapshotReference(target)
    if (ref === undefined)
        return localInputFailure("target", "format", "Message targets require decimal id and channelId strings")
    const audit = auditSettings(options)
    if (audit instanceof InputValidationFailure) return inputFailure(audit.detail)
    return {
        request: {
            method: operation === "pin" ? "PUT" : "DELETE",
            ...(audit.auditReason === undefined ? {} : { auditReason: audit.auditReason }),
            channel: ref.channelId,
            target: ref.id,
            bucket: "pins",
            path: `/channels/${ref.channelId}/pins/${ref.id}`,
            body: undefined,
            status: 204,
            decode: async () => {},
        },
        optionKeys: [...operationOptionKeys, "auditReason"],
    }
}

export function buildPollVotersRequest(
    target: MessageReference,
    answerId: number,
    query?: PollVotersQuery,
): BuiltRequest<readonly MessageUser[]> | RestFailure {
    const ref = snapshotReference(target)
    if (!ref) return localInputFailure("target", "format", "Message targets require decimal id and channelId strings")
    if (!Number.isInteger(answerId) || answerId < 1 || answerId > 2147483647)
        return localInputFailure("answerId", "range", "Poll answer IDs must be positive signed 32-bit integers")
    const page = encodeReactionUsersQuery(query, "Poll voter")
    if (page instanceof InputValidationFailure) return inputFailure(page.detail)
    return {
        request: {
            method: "GET",
            channel: ref.channelId,
            bucket: "channel:poll_voters",
            path: `/channels/${ref.channelId}/polls/${ref.id}/answers/${answerId}?${page.params}`,
            body: undefined,
            status: 200,
            decode: async (response, _instance, signal) =>
                readDecoded(response, signal, (value) => {
                    if (!record(value) || !Array.isArray(value.users) || value.users.length > page.limit)
                        return undefined
                    const voters: MessageUser[] = []
                    for (const entry of value.users) {
                        const user = decodeMessageUser(entry)
                        if (!user || user === true) return undefined
                        voters.push(user)
                    }
                    return Object.freeze(voters)
                }),
        },
    }
}
