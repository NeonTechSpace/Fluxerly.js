/**
 * Pure REST request builders for message operations: Sending, replying, forwarding, fetching, editing, deleting,
 * publishing, crosspost source lookup, typing, history, search, attachment deletion and bulk deletion
 */
import { randomUUID } from "node:crypto"
import type { MessageBuilder } from "#sdk/builders"
import type { AuditedRequestOptions, RequestOptions } from "#sdk/client"
import type { ClientClosedError } from "#sdk/errors"
import { InputValidationFailure } from "#sdk/input-validation"
import { MessageError, type SendError } from "#sdk/message-errors"
import type { MessageSearchContext, MessageSearchPage, MessageSearchQuery } from "#sdk/message-search"
import type {
    EditMessageInput,
    ForwardMessageInput,
    MessageCore,
    MessageHistoryQuery,
    MessageInput,
    MessageReference,
} from "#sdk/messages"
import type { EncodedBody } from "#sdk/internal/attachments"
import { auditSettings } from "#sdk/internal/audit"
import type { CacheRequest } from "#sdk/internal/cache"
import { inputId, inputIds, snapshotArray } from "#sdk/internal/decode/primitives"
import { failingFieldPath } from "#sdk/internal/decode/trace"
import {
    decodeCrosspostSource,
    encodeEdit,
    encodeForward,
    encodeHistory,
    encodeMessage,
    snapshotReference,
} from "#sdk/internal/message"
import type { MessageDecoder } from "#sdk/internal/message-fields"
import { decodeMessageSearchPage, encodeMessageSearch } from "#sdk/internal/message-search"
import { linkRejectionError } from "#sdk/internal/rejection-scope"
import { readResponseJson } from "#sdk/internal/response-json"
import { inputFailure, localInputFailure, RestFailure } from "./classify.js"
import { operationOptionKeys, readDecoded, responseFailure, type BuiltRequest, type RestRuntime } from "./runtime.js"

interface ReadMessageOptions<M extends MessageCore> {
    readonly response: Response
    readonly channel: string
    readonly id: string | undefined
    readonly signal: AbortSignal | undefined
    readonly decode: MessageDecoder<M>
}

async function readMessage<M extends MessageCore>(options: ReadMessageOptions<M>): Promise<M> {
    const decoded = await readDecoded(options.response, options.signal, options.decode)
    if (decoded.channelId !== options.channel) throw responseFailure(options.response, "channelMismatch")
    if (options.id !== undefined && decoded.id !== options.id) throw responseFailure(options.response, "idMismatch")
    return decoded
}

interface ReadHistoryOptions<M extends MessageCore> {
    readonly response: Response
    readonly channel: string
    readonly query: { readonly limit: number; readonly params: URLSearchParams }
    readonly signal: AbortSignal
    readonly decode: MessageDecoder<M>
}

async function readHistory<M extends MessageCore>(options: ReadHistoryOptions<M>) {
    const { response, channel, query, signal, decode } = options
    const body: unknown = await readResponseJson(response, undefined, signal)
    const invalid = (field: string) => responseFailure(response, field)
    if (!Array.isArray(body)) throw invalid("body")
    if (body.length > query.limit) throw invalid("tooMany")
    const messages: M[] = []
    // Fluxer ignores before and after for the page when around is present, so only a page without around is bounded
    const around = query.params.has("around")
    const before = around ? null : query.params.get("before")
    const after = around ? null : query.params.get("after")
    // With after set, Fluxer adds a thread's starter message, whose ID is the thread ID, whenever after is below it, even
    // when before is at or below it (fluxer_api/src/api/channel/services/message/ThreadMessageResponses.ts:170-176,
    // 214-220 at 0098958f), so the starter is not bounded by before then
    const starterUnbounded = after !== null && BigInt(after) < BigInt(channel)
    let previous: bigint | undefined
    for (const [index, item] of body.entries()) {
        const message = decode(item)
        if (!message) throw invalid(`${index}.${failingFieldPath(decode, item) ?? "message"}`)
        if (message.channelId !== channel) throw invalid("channelMismatch")
        const id = BigInt(message.id)
        if (
            (previous !== undefined && id >= previous) ||
            (before !== null && id >= BigInt(before) && !(starterUnbounded && message.id === channel)) ||
            (after !== null && id <= BigInt(after))
        )
            throw invalid("order")
        previous = id
        messages.push(message)
    }
    return Object.freeze(messages)
}

/** Map a RestFailure from sending a message into its public MessageError */
export function mapSendFailure(error: RestFailure | ClientClosedError): SendError {
    return error instanceof RestFailure
        ? linkRejectionError(
              new MessageError({
                  reason: error.reason === "notFound" ? "rejected" : error.reason,
                  outcome: error.outcome,
                  status: error.status,
                  retryAfterMs: error.retryAfterMs,
                  apiError: error.apiError,
                  inputValidation: error.inputValidation,
                  providerCode: error.providerCode,
                  responseField: error.responseField,
                  ...(error.streamUsed ? { streamUsed: true } : {}),
                  ...(error.uploadSlotsBusy ? { uploadSlotsBusy: true } : {}),
                  // Keep the transport failure visible, as the other operation errors do
                  ...(error.cause === undefined ? {} : { cause: error.cause }),
              }),
              error,
          )
        : error
}

function buildSendRequest<M extends MessageCore>(
    runtime: RestRuntime<M>,
    decodeMessage: MessageDecoder<M>,
    params: {
        readonly channel: string
        readonly encode: () => EncodedBody | MessageError
        readonly directMessageUser?: string | undefined
    },
): BuiltRequest<M> | MessageError {
    const body = params.encode()
    if (body instanceof MessageError) return body
    const channel = params.channel
    const directMessageUser = params.directMessageUser
    return {
        request: {
            method: "POST",
            channel,
            body,
            path: `/channels/${channel}/messages`,
            ...(directMessageUser === undefined ? {} : { directMessageUser }),
            decodeDirectMessage: (response, channelId, signal) =>
                readMessage({ response, channel: channelId, id: undefined, signal, decode: decodeMessage }),
            observe: (message, guard) => runtime.cache!.complete(guard, [message]),
            decode: (response, _instance, signal) =>
                readMessage({ response, channel, id: undefined, signal, decode: decodeMessage }),
        },
    }
}

export function buildReplyRequest<M extends MessageCore>(
    runtime: RestRuntime<M>,
    decodeMessage: MessageDecoder<M>,
    target: MessageReference,
    input: MessageInput | MessageBuilder<true> | string,
): BuiltRequest<M> | MessageError {
    return buildSendRequest(runtime, decodeMessage, {
        channel: target.channelId,
        encode: () => encodeMessage(target.channelId, input, randomUUID().replaceAll("-", ""), target),
    })
}

export function buildChannelMessageRequest<M extends MessageCore>(
    runtime: RestRuntime<M>,
    decodeMessage: MessageDecoder<M>,
    params: {
        readonly channel: string
        readonly input: MessageInput | MessageBuilder<true> | string
        readonly directMessageUser?: string | undefined
    },
): BuiltRequest<M> | MessageError {
    return buildSendRequest(runtime, decodeMessage, {
        channel: params.channel,
        encode: () =>
            encodeMessage(
                params.channel,
                params.input,
                randomUUID().replaceAll("-", ""),
                undefined,
                params.directMessageUser !== undefined,
            ),
        directMessageUser: params.directMessageUser,
    })
}

export function buildForwardRequest<M extends MessageCore>(
    runtime: RestRuntime<M>,
    decodeMessage: MessageDecoder<M>,
    channel: string,
    input: ForwardMessageInput,
): BuiltRequest<M> | MessageError {
    return buildSendRequest(runtime, decodeMessage, {
        channel,
        encode: () => encodeForward(channel, input, randomUUID().replaceAll("-", "")),
    })
}

function buildManageMessageRequest<A>(
    operation: "fetch" | "edit" | "delete" | "endPoll" | "publish" | "fetchCrosspostSource",
    target: MessageReference,
    params: {
        readonly input: EditMessageInput | string | undefined
        readonly options: RequestOptions | undefined
        readonly decode: (response: Response, ref: MessageReference, signal: AbortSignal) => Promise<A>
        readonly observe?: (value: A, guard: CacheRequest) => void
    },
): BuiltRequest<A> | RestFailure {
    const ref = snapshotReference(target)
    if (ref === undefined)
        return localInputFailure("target", "format", "Message targets require decimal id and channelId strings")
    const body = operation === "edit" ? encodeEdit(params.input) : undefined
    if (body instanceof InputValidationFailure) return inputFailure(body.detail)
    const audit = operation === "delete" ? auditSettings(params.options) : undefined
    if (audit instanceof InputValidationFailure) return inputFailure(audit.detail)
    return {
        request: {
            method:
                operation === "fetch" || operation === "fetchCrosspostSource"
                    ? "GET"
                    : operation === "publish" || operation === "endPoll"
                      ? "POST"
                      : operation === "edit"
                        ? "PATCH"
                        : "DELETE",
            channel: ref.channelId,
            target: ref.id,
            ...(operation === "publish" || operation === "endPoll"
                ? {
                      bucket: operation === "publish" ? "channel:message:crosspost" : "channel:poll_expire",
                      messageMutation: true as const,
                  }
                : operation === "fetchCrosspostSource"
                  ? { bucket: "channel:message:crosspost_source", cache: false as const }
                  : {}),
            path:
                operation === "endPoll"
                    ? `/channels/${ref.channelId}/polls/${ref.id}/expire`
                    : `/channels/${ref.channelId}/messages/${ref.id}${
                          operation === "publish"
                              ? "/crosspost"
                              : operation === "fetchCrosspostSource"
                                ? "/crosspost-source"
                                : ""
                      }`,
            body,
            status: operation === "delete" ? 204 : 200,
            ...(audit?.auditReason === undefined ? {} : { auditReason: audit.auditReason }),
            decode: (response, _instance, signal) => params.decode(response, ref, signal),
            ...(params.observe === undefined ? {} : { observe: params.observe }),
        },
        optionKeys: operation === "delete" ? [...operationOptionKeys, "auditReason"] : operationOptionKeys,
    }
}

export function buildFetchMessageRequest<M extends MessageCore>(
    runtime: RestRuntime<M>,
    decodeMessage: MessageDecoder<M>,
    target: MessageReference,
): BuiltRequest<M> | RestFailure {
    return buildManageMessageRequest("fetch", target, {
        input: undefined,
        options: undefined,
        decode: (response, ref, signal) =>
            readMessage({ response, channel: ref.channelId, id: ref.id, signal, decode: decodeMessage }),
        observe: (message, guard) => runtime.cache!.complete(guard, [message]),
    })
}

export function buildMessageActionRequest<M extends MessageCore>(
    operation: "publish" | "endPoll",
    runtime: RestRuntime<M>,
    decodeMessage: MessageDecoder<M>,
    target: MessageReference,
): BuiltRequest<M> | RestFailure {
    return buildManageMessageRequest(operation, target, {
        input: undefined,
        options: undefined,
        decode: (response, ref, signal) =>
            readMessage({ response, channel: ref.channelId, id: ref.id, signal, decode: decodeMessage }),
        observe: (message, guard) => runtime.cache!.complete(guard, [message]),
    })
}

export function buildCrosspostSourceRequest(target: MessageReference) {
    return buildManageMessageRequest("fetchCrosspostSource", target, {
        input: undefined,
        options: undefined,
        decode: (response, _ref, signal) => readDecoded(response, signal, decodeCrosspostSource),
    })
}

export function buildEditMessageRequest<M extends MessageCore>(
    runtime: RestRuntime<M>,
    decodeMessage: MessageDecoder<M>,
    target: MessageReference,
    input: EditMessageInput | string,
): BuiltRequest<M> | RestFailure {
    return buildManageMessageRequest("edit", target, {
        input,
        options: undefined,
        decode: (response, ref, signal) =>
            readMessage({ response, channel: ref.channelId, id: ref.id, signal, decode: decodeMessage }),
        observe: (message, guard) => runtime.cache!.complete(guard, [message]),
    })
}

export function buildDeleteMessageRequest(
    target: MessageReference,
    options?: AuditedRequestOptions,
): BuiltRequest<void> | RestFailure {
    return buildManageMessageRequest("delete", target, {
        input: undefined,
        options,
        decode: async () => {},
    })
}

export function buildTypingRequest(rawChannel: string): BuiltRequest<void> | RestFailure {
    const channel = inputId(rawChannel)
    if (channel === undefined)
        return localInputFailure(
            "channelId",
            "format",
            "Channel IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    return {
        request: {
            method: "POST",
            channel,
            bucket: "typing",
            cache: false,
            path: `/channels/${channel}/typing`,
            body: undefined,
            status: 204,
            decode: async () => {},
        },
    }
}

export function buildHistoryRequest<M extends MessageCore>(
    runtime: RestRuntime<M>,
    decodeMessage: MessageDecoder<M>,
    rawChannel: string,
    query?: MessageHistoryQuery,
): BuiltRequest<readonly M[]> | RestFailure {
    // An ID that is not valid stays as given, so the encoder refuses it with the channel failure
    const channel = inputId(rawChannel) ?? rawChannel
    const encoded = encodeHistory(channel, query)
    if (encoded instanceof InputValidationFailure) return inputFailure(encoded.detail)
    return {
        request: {
            method: "GET",
            channel,
            bucket: "history",
            path: `/channels/${channel}/messages?${encoded.params}`,
            body: undefined,
            status: 200,
            decode: (response, _instance, signal) =>
                readHistory({ response, channel, query: encoded, signal, decode: decodeMessage }),
            observe: (messages, guard) => runtime.cache!.complete(guard, messages),
        },
    }
}

export function buildSearchRequest<M extends MessageCore>(
    decodeMessage: MessageDecoder<M>,
    context: MessageSearchContext,
    query?: MessageSearchQuery,
): BuiltRequest<MessageSearchPage<M>> | RestFailure {
    const encoded = encodeMessageSearch(context, query)
    if (encoded instanceof InputValidationFailure) return inputFailure(encoded.detail)
    return {
        request: {
            method: "POST",
            channel: encoded.context.channelId ?? encoded.context.guildId!,
            bucket: "search",
            cache: false,
            read: true,
            path: "/search/messages",
            body: { json: encoded.json, files: [] },
            status: 200,
            decode: async (response, _instance, signal) => {
                return readDecoded(response, signal, (value) => decodeMessageSearchPage(value, decodeMessage))
            },
        },
    }
}

export function buildDeleteAttachmentRequest(
    target: MessageReference,
    rawAttachmentId: string,
): BuiltRequest<void> | RestFailure {
    const ref = snapshotReference(target)
    if (ref === undefined)
        return localInputFailure("target", "format", "Message targets require decimal id and channelId strings")
    const attachmentId = inputId(rawAttachmentId)
    if (attachmentId === undefined)
        return localInputFailure(
            "attachmentId",
            "format",
            "Attachment IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    return {
        request: {
            method: "DELETE",
            channel: ref.channelId,
            target: ref.id,
            path: `/channels/${ref.channelId}/messages/${ref.id}/attachments/${attachmentId}`,
            body: undefined,
            status: 204,
            decode: async () => {},
        },
    }
}

export function buildDeleteManyRequest(
    rawChannelId: string,
    ids: readonly string[],
    options?: AuditedRequestOptions,
): BuiltRequest<void> | RestFailure {
    const channelId = inputId(rawChannelId)
    if (channelId === undefined)
        return localInputFailure(
            "channelId",
            "format",
            "Channel IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    if (!Array.isArray(ids)) return localInputFailure("messageIds", "type", "Message IDs must be an array")
    // Copy the caller array once and validate the copy, so the validated IDs are the ones sent
    const items = snapshotArray(ids, 100)
    if (items === undefined || items.length < 1)
        return localInputFailure("messageIds", "length", "Bulk deletion requires 1 through 100 message IDs")
    const snapshot = inputIds(items, 100)
    if (snapshot === undefined)
        return localInputFailure(
            "messageIds[]",
            "format",
            "Message IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    if (new Set(snapshot).size !== snapshot.length)
        return localInputFailure("messageIds", "unique", "Message IDs must be unique")
    const audit = auditSettings(options)
    if (audit instanceof InputValidationFailure) return inputFailure(audit.detail)
    return {
        request: {
            method: "POST",
            channel: channelId,
            bucket: "bulk-delete",
            ...(audit.auditReason === undefined ? {} : { auditReason: audit.auditReason }),
            cache: false,
            deleteIds: snapshot as readonly string[],
            path: `/channels/${channelId}/messages/bulk-delete`,
            body: { json: JSON.stringify({ message_ids: snapshot }), files: [] },
            status: 204,
            decode: async () => {},
        },
        optionKeys: [...operationOptionKeys, "auditReason"],
    }
}

export function buildDeleteOwnMessagesRequest(rawChannelId: string): BuiltRequest<void> | RestFailure {
    const channelId = inputId(rawChannelId)
    if (channelId === undefined)
        return localInputFailure(
            "channelId",
            "format",
            "Channel IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    return {
        request: {
            method: "POST",
            channel: channelId,
            bucket: "bulk-delete-mine",
            cache: false,
            invalidateMessages: true,
            path: `/channels/${channelId}/messages/bulk-delete-mine`,
            body: undefined,
            status: 202,
            decode: async () => {},
        },
    }
}
