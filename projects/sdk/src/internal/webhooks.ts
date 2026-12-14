/**
 * Webhook operations and the standalone webhook client owner.
 * Invariant: Token-authenticated routes carry the webhook token only in the request path, never in logs or errors, and a
 * webhook-only client still resolves its own instance. Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Redacted from "effect/Redacted"
import * as Scope from "effect/Scope"
import { ConfigurationError } from "#sdk/errors"
import type { MessageBuilder } from "#sdk/builders"
import { auditSettings } from "#sdk/internal/audit"
import { closedBeforeSend } from "#sdk/internal/rest/closed"
import { MessageError } from "#sdk/message-errors"
import type { Message, MessageReference } from "#sdk/messages"
import {
    parseWebhookUrl,
    WebhookType,
    type CreatedWebhook,
    type IncomingWebhook,
    type Webhook,
    type WebhookSourceGuild,
    type WebhookSourceChannel,
    type WebhookCreate,
    type WebhookEdit,
    type WebhookMessageInput,
    type WebhookMessageEdit,
    type WebhookTokenEdit,
    type WebhookOperation,
    type WebhookMessageOperationOptions,
    type WebhookSendOptions,
    type WebhookClientOptions,
    type WebhookClientUrlOptions,
    type WebhookCredentials,
} from "#sdk/webhooks"
import type { Observer } from "#sdk/observer"
import { decodeMessage, encodeForward, encodeMessage, encodeEdit, messageObject, snapshotReference } from "./message.js"
import { unsupportedKeyHint } from "./suggest.js"
import {
    count as nonNegativeInt32,
    fieldsOnce,
    identifier,
    inputId,
    inputIds,
    base64Image,
    base64ImageExplanation,
    clearsImage,
    record,
} from "./decode/primitives.js"
import { rejectCheck } from "./decode/trace.js"
import { readCaller, suspendInput } from "./defects.js"
import type { EncodedBody } from "./attachments.js"
import { RestOwner } from "./rest.js"
import { loggingConfiguration, type ClientLogger } from "./logging.js"
import { setObserver } from "./observer.js"
import { InstanceResolver, type InstanceConfiguration, instanceConfiguration } from "./instance.js"
import { InputValidationFailure, inputValidationFailure, unsupportedKeyFailure } from "#sdk/input-validation"
import { fluxerHttpUrl, normalizeText, normalizedText, withInstanceUrlRule } from "./field-text.js"
import { decodeUser } from "./users.js"
import { type LogicalScheduler, makeLogicalScheduler } from "./logical-scheduler.js"
import { omitOwnedWorker } from "#sdk/internal/client/ownership"
import { omitRejectionScope } from "./rejection-scope.js"
import { defaultHttpTransport, platformHttpTransport, withUserAgent, type HttpTransport } from "./transport/http.js"
import { defaultUserAgent, userAgentMaxLength, validUserAgent } from "./transport/user-agent.js"
import type { RequestOptions, AuditedRequestOptions } from "#sdk/client"

export type WebhookRequest<A> = {
    majorId: string
    method: "GET" | "POST" | "PATCH" | "DELETE"
    path: string
    status: number
    body?: EncodedBody
    tokenAuth?: true
    auditReason?: string
    /** The operation's options may carry threadId, which the builder already folded into the path */
    threadOption?: true
    /** The operation's options may carry wait, which the builder already folded into the path */
    waitOption?: true
    decode: (value: unknown) => A | undefined
}
type WebhookValidationResult<A> = WebhookRequest<A> | InputValidationFailure

const validToken = (value: unknown): value is string =>
    typeof value === "string" && /^[A-Za-z0-9_-]{1,512}$/.test(value)
// A token-authenticated route reads the token path segment as createStringType(), so the token to send holds 1 through
// 256 characters. The pattern leaves nothing for normalization to remove. Received tokens keep the wider bound above
// (fluxer_common/js/fluxer-schema/src/domains/common/CommonParamSchemas.ts:92-94, applied by
// fluxer_api/src/api/webhook/WebhookController.ts:324-603)
const tokenToSend = (value: unknown): value is string => validToken(value) && value.length <= 256
const name = (value: unknown): value is string => normalizedText(value, 1, 80)

function decodeSourceGuild(value: unknown): WebhookSourceGuild | undefined {
    if (
        !record(value) ||
        !identifier(value.id) ||
        typeof value.name !== "string" ||
        (value.icon != null && typeof value.icon !== "string")
    )
        return undefined
    return Object.freeze({
        id: value.id,
        name: value.name,
        ...(value.icon === undefined ? {} : { icon: value.icon as string | null }),
    })
}

function decodeSourceChannel(value: unknown): WebhookSourceChannel | undefined {
    if (!record(value) || !identifier(value.id) || typeof value.name !== "string") return undefined
    return Object.freeze({ id: value.id, name: value.name })
}

function decodeWebhook(value: unknown): Webhook | undefined {
    if (
        !record(value) ||
        !identifier(value.id) ||
        !identifier(value.guild_id) ||
        !identifier(value.channel_id) ||
        !nonNegativeInt32(value.type) ||
        typeof value.name !== "string" ||
        (value.avatar != null && typeof value.avatar !== "string")
    )
        return undefined
    // Each source is read once and checked right after it is decoded, so failingFieldPath names the nested field that
    // failed rather than the source it re-read
    const rawSourceGuild = value.source_guild
    const sourceGuild = rawSourceGuild === undefined ? undefined : decodeSourceGuild(rawSourceGuild)
    if (rawSourceGuild !== undefined && sourceGuild === undefined) return undefined
    const rawSourceChannel = value.source_channel
    const sourceChannel = rawSourceChannel === undefined ? undefined : decodeSourceChannel(rawSourceChannel)
    if (rawSourceChannel !== undefined && sourceChannel === undefined) return undefined
    const creator = value.user === undefined ? undefined : decodeUser(value.user)
    const base = {
        id: value.id,
        guildId: value.guild_id,
        channelId: value.channel_id,
        name: value.name,
        avatar: value.avatar ?? null,
        ...(creator === undefined ? {} : { creator }),
    }
    if (value.type === WebhookType.Incoming) return Object.freeze({ ...base, type: WebhookType.Incoming })
    const sources = {
        ...(sourceGuild === undefined ? {} : { sourceGuild }),
        ...(sourceChannel === undefined ? {} : { sourceChannel }),
    }
    return value.type === WebhookType.ChannelFollower
        ? Object.freeze({ ...base, type: WebhookType.ChannelFollower, ...sources })
        : Object.freeze({ ...base, type: "unknown", rawType: value.type, ...sources })
}

function credentials(id: string, token: string): WebhookCredentials {
    return Object.freeze({ id, revealToken: () => token })
}

function settings(value: unknown, create: boolean, move: boolean) {
    if (!record(value)) return inputValidationFailure("input", "type", "Webhook input must be an object")
    const unsupported = unsupportedKeyFailure(
        value,
        ["name", "avatar", ...(move ? ["channelId"] : [])],
        "input",
        "the webhook input",
    )
    if (unsupported) return unsupported
    const displayName = value.name
    if ((create || displayName !== undefined) && !name(displayName))
        return inputValidationFailure(
            "name",
            "length",
            "Webhook name must contain 1 through 80 UTF-16 code units after Fluxer's normalization",
        )
    const avatar = value.avatar
    if (avatar !== undefined && !clearsImage(avatar) && !base64Image(avatar))
        return inputValidationFailure("avatar", "format", base64ImageExplanation("Webhook avatar", avatar))
    const rawChannelId = value.channelId
    const channelId = rawChannelId === undefined ? undefined : inputId(rawChannelId)
    if (rawChannelId !== undefined && channelId === undefined)
        return inputValidationFailure(
            "channelId",
            "format",
            "Channel IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    if (!create && displayName === undefined && avatar === undefined && channelId === undefined)
        return inputValidationFailure("input", "required", "Webhook edit must contain a change")
    return {
        json: JSON.stringify({
            ...(displayName === undefined ? {} : { name: displayName }),
            ...(avatar === undefined ? {} : { avatar }),
            ...(channelId === undefined ? {} : { channel_id: channelId }),
        }),
        files: [],
    }
}

export function webhookCreate(
    rawChannelId: string,
    input: WebhookCreate,
    options?: AuditedRequestOptions,
): WebhookValidationResult<CreatedWebhook> {
    const body = settings(input, true, false),
        extra = auditSettings(options)
    const channelId = inputId(rawChannelId)
    if (channelId === undefined)
        return inputValidationFailure(
            "channelId",
            "format",
            "Channel IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    if (body instanceof InputValidationFailure) return body
    if (extra instanceof InputValidationFailure) return extra
    return {
        majorId: channelId,
        method: "POST",
        path: `/channels/${channelId}/webhooks`,
        status: 200,
        body,
        ...extra,
        decode: (value) => {
            const webhook = decodeWebhook(value)
            if (
                !webhook ||
                webhook.type !== WebhookType.Incoming ||
                webhook.channelId !== channelId ||
                !record(value) ||
                !validToken(value.token)
            )
                return undefined
            return Object.freeze({ webhook, credentials: credentials(webhook.id, value.token) })
        },
    }
}

export function webhookFetch(rawId: string): WebhookValidationResult<Webhook> {
    const id = inputId(rawId)
    if (id === undefined)
        return inputValidationFailure(
            "webhookId",
            "format",
            "Webhook IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    return {
        majorId: id,
        method: "GET",
        path: `/webhooks/${id}`,
        status: 200,
        decode: (value) => {
            const webhook = decodeWebhook(value)
            return webhook === undefined || webhook.id === id ? webhook : rejectCheck("targetMismatch")
        },
    }
}

export function webhookFetchCredentials(rawId: string): WebhookValidationResult<CreatedWebhook> {
    const id = inputId(rawId)
    if (id === undefined)
        return inputValidationFailure(
            "webhookId",
            "format",
            "Webhook IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    return {
        majorId: id,
        method: "GET",
        path: `/webhooks/${id}`,
        status: 200,
        decode: (value) => {
            const webhook = decodeWebhook(value)
            if (webhook === undefined) return undefined
            if (webhook.id !== id) return rejectCheck("targetMismatch")
            if (webhook.type !== WebhookType.Incoming) return rejectCheck("notIncoming")
            if (!record(value) || !validToken(value.token)) return rejectCheck("missingToken")
            return Object.freeze({ webhook, credentials: credentials(webhook.id, value.token) })
        },
    }
}

export function webhookList(rawId: string, kind: "channels" | "guilds"): WebhookValidationResult<readonly Webhook[]> {
    const id = inputId(rawId)
    if (id === undefined)
        return inputValidationFailure(
            kind === "channels" ? "channelId" : "guildId",
            "format",
            kind === "channels"
                ? "Channel IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly"
                : "Guild IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    return {
        majorId: id,
        method: "GET",
        path: `/${kind}/${id}/webhooks`,
        status: 200,
        decode: (value) => {
            if (!Array.isArray(value)) return undefined
            const items: Webhook[] = [],
                ids = new Set<string>()
            for (const item of value) {
                const webhook = decodeWebhook(item)
                if (
                    !webhook ||
                    ids.has(webhook.id) ||
                    (kind === "channels" ? webhook.channelId : webhook.guildId) !== id
                )
                    return undefined
                ids.add(webhook.id)
                items.push(webhook)
            }
            return Object.freeze(items)
        },
    }
}

export function webhookEdit(
    id: string,
    input: WebhookEdit,
    options?: AuditedRequestOptions,
): WebhookValidationResult<Webhook> {
    const base = webhookFetch(id),
        body = settings(input, false, true),
        extra = auditSettings(options)
    if (base instanceof InputValidationFailure) return base
    if (body instanceof InputValidationFailure) return body
    if (extra instanceof InputValidationFailure) return extra
    return { ...base, ...extra, method: "PATCH", body }
}

export function webhookDelete(id: string, options?: AuditedRequestOptions): WebhookValidationResult<void> {
    const base = webhookFetch(id),
        extra = auditSettings(options)
    if (base instanceof InputValidationFailure) return base
    if (extra instanceof InputValidationFailure) return extra
    return { ...base, ...extra, method: "DELETE", status: 204, decode: () => undefined }
}

export function webhookTokenFetch(rawId: string): WebhookValidationResult<IncomingWebhook> {
    const id = inputId(rawId)
    if (id === undefined)
        return inputValidationFailure(
            "webhookId",
            "format",
            "Webhook IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    return {
        majorId: id,
        tokenAuth: true,
        method: "GET",
        path: "",
        status: 200,
        decode: (value) => {
            const webhook = decodeWebhook(value)
            return webhook?.id === id && webhook.type === WebhookType.Incoming ? webhook : undefined
        },
    }
}

export function webhookTokenEdit(id: string, input: WebhookTokenEdit): WebhookValidationResult<IncomingWebhook> {
    const base = webhookTokenFetch(id),
        body = settings(input, false, false)
    if (base instanceof InputValidationFailure) return base
    if (body instanceof InputValidationFailure) return body
    return { ...base, method: "PATCH", body }
}

export function webhookTokenDelete(id: string): WebhookValidationResult<void> {
    const base = webhookTokenFetch(id)
    return base instanceof InputValidationFailure
        ? base
        : { ...base, method: "DELETE", status: 204, decode: () => undefined }
}

/**
 * The reply target of a webhook messageReference whose type was already read as reply, snapshotted from one read of
 * its target so the validated target is the one sent. Undefined when the reference has other fields or a bad target
 */
function webhookReplyTarget(
    messageReference: unknown,
    reference: (key: string) => unknown,
): MessageReference | undefined {
    return Object.keys(messageReference as object).every((key) => ["type", "target"].includes(key))
        ? snapshotReference(reference("target"))
        : undefined
}

/** Read the thread_id option of a message fetch, edit or delete. Options that are not an object fail later in the REST owner */
function optionThreadId(options: unknown): string | undefined | InputValidationFailure {
    if (!record(options)) return undefined
    const threadId = options.threadId
    if (threadId === undefined) return undefined
    const trimmed = inputId(threadId)
    if (trimmed !== undefined) return trimmed
    return inputValidationFailure(
        "options.threadId",
        "format",
        "Thread IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
    )
}

function decodeWebhookMessage(webhookId: string, expectedMessageId?: string) {
    return (value: unknown): Message | undefined => {
        const message = decodeMessage(value)
        if (
            !message ||
            !record(value) ||
            value.webhook_id !== webhookId ||
            (expectedMessageId !== undefined && message.id !== expectedMessageId)
        )
            return undefined
        return message
    }
}

/** Build the base POST request for sending a webhook message. The thread ID, when given, must already be trimmed */
function sendMessageRequest(rawId: string, threadId?: string, wait = true): WebhookValidationResult<Message | void> {
    const id = inputId(rawId)
    if (id === undefined)
        return inputValidationFailure(
            "webhookId",
            "format",
            "Webhook IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    const waitQuery = `wait=${wait ? "true" : "false"}`
    return {
        majorId: id,
        tokenAuth: true,
        waitOption: true,
        method: "POST",
        path: threadId === undefined ? `?${waitQuery}` : `?${waitQuery}&thread_id=${threadId}`,
        status: wait ? 200 : 204,
        decode: wait ? decodeWebhookMessage(id) : () => undefined,
    }
}

/** Build the base GET request for an existing webhook message. The thread ID, when given, must already be trimmed */
function existingMessageRequest(
    rawId: string,
    rawMessageId: string,
    threadId?: string,
): WebhookValidationResult<Message> {
    const id = inputId(rawId)
    if (id === undefined)
        return inputValidationFailure(
            "webhookId",
            "format",
            "Webhook IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    const messageId = inputId(rawMessageId)
    if (messageId === undefined)
        return inputValidationFailure(
            "messageId",
            "format",
            "Message IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    return {
        majorId: id,
        tokenAuth: true,
        method: "GET",
        path: threadId === undefined ? `/messages/${messageId}` : `/messages/${messageId}?thread_id=${threadId}`,
        status: 200,
        decode: decodeWebhookMessage(id, messageId),
    }
}

// Fluxer's URLType strips U+000C and U+202E, trims, then allows 1 to 2,048 UTF-16 code units
// (fluxer_common/js/fluxer-schema/src/primitives/UrlValidators.ts:28-31, WebhookRequestSchemas.ts:114-116)
/** Fluxer reads a webhook avatar URL as URLType, so the SDK applies the same normalized checks as for embed URLs
 * (fluxer_common/js/fluxer-schema/src/domains/webhook/WebhookRequestSchemas.ts:114-116)
 */
function avatarUrlFailure(avatarUrl: unknown): InputValidationFailure | undefined {
    if (fluxerHttpUrl(avatarUrl)) return undefined
    return inputValidationFailure(
        "avatarUrl",
        "format",
        "Webhook avatarUrl must be null, empty or an http:// or https:// URL without a user name or password, whose host is an IP address or a domain name, with a top-level domain on hosted Fluxer, of 1 through 2,048 UTF-16 code units after Fluxer's normalization",
    )
}

/**
 * The wire fields of the body keys a webhook forward carries, or undefined when one of them holds something. Fluxer
 * refuses a forward whose content is nonempty after its normalization or whose embed, attachment or sticker list is
 * nonempty, so absent, null or blank content, empty lists and null stickers pass, and the SDK sends them as given
 * (fluxer_api/src/api/channel/services/message/MessageSendService.ts:310, 395-413,
 * fluxer_common/js/fluxer-schema/src/domains/message/MessageRequestSchemas.ts:335 and SchemaPrimitives.ts:188-190)
 */
function forwardBody(message: Record<string, unknown>): Record<string, unknown> | undefined {
    const body: Record<string, unknown> = {}
    if (message.poll != null) return undefined
    const content = message.content
    if (content !== undefined) {
        if (content !== null && (typeof content !== "string" || normalizeText(content) !== "")) return undefined
        body.content = content
    }
    for (const [key, wire] of [
        ["embeds", "embeds"],
        ["attachments", "attachments"],
        ["stickerIds", "sticker_ids"],
    ] as const) {
        const value = message[key]
        if (value === undefined) continue
        // Fluxer's webhook schema also takes null stickers (WebhookRequestSchemas.ts:104 at 0098958f)
        if (value === null && key === "stickerIds") {
            body[wire] = null
            continue
        }
        if (!Array.isArray(value) || value.length !== 0) return undefined
        body[wire] = []
    }
    return body
}

/** Encode a forward send, which keeps only the message's nonce, flags, allowed mentions and empty body fields beside
 * its source
 */
function encodeWebhookForward(
    message: Record<string, unknown>,
    source: unknown,
    body: Record<string, unknown>,
): EncodedBody | InputValidationFailure {
    const forward = encodeForward("0", source, "")
    // The placeholder embed only satisfies the body rule and is not sent. It carries no content, because Fluxer reads
    // no mention settings on a forward, so everyone with listed users or roles passes, as it does there
    // (fluxer_api/src/api/channel/services/message/MessageSendService.ts:1083-1085 at 0098958f)
    const options = encodeMessage(
        "0",
        {
            embeds: [{ title: "_" }],
            nonce: message.nonce,
            flags: message.flags,
            allowedMentions: message.allowedMentions,
            ...(message.tts === undefined ? {} : { tts: message.tts }),
        },
        "",
        undefined,
        false,
        false,
    )
    if (forward instanceof MessageError) return new InputValidationFailure(forward.inputValidation!)
    if (options instanceof MessageError) return new InputValidationFailure(options.inputValidation!)
    const payload = JSON.parse(options.json)
    const forwardPayload = JSON.parse(forward.json)
    if (message.nonce !== undefined && forwardPayload.nonce !== "")
        return inputValidationFailure(
            "nonce",
            "relationship",
            "Webhook forwards accept a nonce on the message or its forward source, not both",
        )
    return {
        files: [],
        json: JSON.stringify({
            ...body,
            ...(message.flags === undefined ? {} : { flags: payload.flags }),
            ...(message.tts === undefined ? {} : { tts: payload.tts }),
            allowed_mentions: payload.allowed_mentions,
            ...forwardPayload,
            nonce: message.nonce === undefined ? forwardPayload.nonce : payload.nonce,
        }),
    }
}

/** Encode the message of a webhook send: A plain message, a reply or a forward */
function encodeWebhookBody(
    message: Record<string, unknown>,
    messageReference: unknown,
): EncodedBody | MessageError | InputValidationFailure {
    const reference = record(messageReference) ? fieldsOnce(messageReference) : undefined
    const referenceType = reference?.("type")
    const replyTarget =
        reference !== undefined && referenceType === "reply"
            ? webhookReplyTarget(messageReference, reference)
            : undefined
    // The SDK always sends webhook files as multipart, and Fluxer's WebhookMultipartMessageRequest reads attachment
    // waveforms of at most 256 characters (fluxer_common/js/fluxer-schema/src/domains/webhook/WebhookRequestSchemas.ts:69-87), so a webhook voice note has the shorter limit
    if (messageReference === undefined) return encodeMessage("0", message, "", undefined, false, "webhook")
    if (replyTarget !== undefined)
        return encodeMessage(
            replyTarget.channelId,
            { ...message, messageReference: replyTarget },
            "",
            undefined,
            false,
            "webhook",
        )
    const forward =
        reference !== undefined &&
        referenceType === "forward" &&
        Object.keys(messageReference as object).every((key) => ["type", "source"].includes(key))
            ? forwardBody(message)
            : undefined
    if (forward !== undefined) return encodeWebhookForward(message, reference!("source"), forward)
    return inputValidationFailure(
        "messageReference",
        "relationship",
        "Webhook messageReference must be a valid reply, or a forward with only type and source whose poll is absent or null, whose content is absent, null or blank, whose embeds and attachments are absent or empty and whose stickerIds are absent, empty or null",
    )
}

/** The fields of a webhook send that describe the message itself, encoded as a message send encodes them */
const webhookMessageKeys = [
    "content",
    "nonce",
    "embeds",
    "attachments",
    "stickerIds",
    "poll",
    "allowedMentions",
    "flags",
    "tts",
]

export function webhookSend(
    id: string,
    value: WebhookMessageInput | MessageBuilder<true> | string,
    options?: WebhookSendOptions,
): WebhookValidationResult<Message | void> {
    if (options !== undefined && !record(options))
        return inputValidationFailure("options", "type", "Webhook send options must be an object")
    const waitOption = options?.wait
    if (waitOption !== undefined && typeof waitOption !== "boolean")
        return inputValidationFailure("options.wait", "type", "Webhook send wait option must be a boolean")
    const wait = waitOption !== false
    const input = messageObject(value)
    if (!record(input))
        return inputValidationFailure("input", "type", "Webhook message input must be a string or an object")
    const unsupported = unsupportedKeyFailure(
        input,
        [...webhookMessageKeys, "messageReference", "username", "avatarUrl", "threadId", "threadName", "appliedTagIds"],
        "input",
        "the webhook message input",
    )
    if (unsupported) return unsupported
    // Read every field through one reader, as messages.send does, so getter-backed and non-enumerable fields that
    // passed the key check are not lost by an object rest copy
    const field = fieldsOnce(input)
    const message: Record<string, unknown> = {}
    for (const key of webhookMessageKeys) if (key in input) message[key] = field(key)
    const username = field("username")
    const avatarUrl = field("avatarUrl")
    const messageReference = field("messageReference")
    const rawThreadId = field("threadId")
    const threadName = field("threadName")
    const appliedTagIds = field("appliedTagIds")
    const threadId = rawThreadId === undefined ? undefined : inputId(rawThreadId)
    if (rawThreadId !== undefined && threadId === undefined)
        return inputValidationFailure(
            "threadId",
            "format",
            "Webhook threadId must be a decimal string, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    const base = sendMessageRequest(id, threadId, wait)
    if (base instanceof InputValidationFailure) return base
    if (threadName !== undefined && !normalizedText(threadName, 1, 100))
        return inputValidationFailure(
            "threadName",
            "length",
            "Webhook threadName must contain 1 through 100 UTF-16 code units after Fluxer's normalization",
        )
    const tagIds = appliedTagIds === undefined ? undefined : inputIds(appliedTagIds, 5)
    if (appliedTagIds !== undefined && tagIds === undefined)
        return inputValidationFailure(
            "appliedTagIds",
            "format",
            "Webhook appliedTagIds must be an array of at most 5 decimal tag IDs",
        )
    if (appliedTagIds !== undefined && threadName === undefined)
        return inputValidationFailure(
            "appliedTagIds",
            "relationship",
            "Webhook appliedTagIds applies to a new post, so it needs threadName",
        )
    if (threadName !== undefined && threadId !== undefined)
        return inputValidationFailure(
            "threadName",
            "relationship",
            "Webhook threadName starts a new post and threadId targets an existing thread, so a message sets only one",
        )
    if (threadName !== undefined && messageReference !== undefined)
        return inputValidationFailure(
            "threadName",
            "relationship",
            "A new post has no earlier message to refer to, so a message with a messageReference cannot set threadName",
        )
    // Fluxer accepts null and an empty string for both, which keep the webhook's own name and avatar
    // (fluxer_common/js/fluxer-schema/src/domains/webhook/WebhookRequestSchemas.ts:111-116,
    // fluxer_api/src/api/webhook/WebhookService.ts:458, 473-475 and MessageSendService.ts:1186-1187 at 75781bf9)
    if (username !== undefined && username !== null && username !== "" && !name(username))
        return inputValidationFailure(
            "username",
            "length",
            "Webhook username must be null, empty or contain 1 through 80 UTF-16 code units after Fluxer's normalization",
        )
    if (avatarUrl !== undefined && avatarUrl !== null && avatarUrl !== "") {
        const invalidAvatar = avatarUrlFailure(avatarUrl)
        if (invalidAvatar) return invalidAvatar
    }
    const body = encodeWebhookBody(message, messageReference)
    if (body instanceof InputValidationFailure) return body
    if (body instanceof MessageError) return new InputValidationFailure(body.inputValidation!)
    const payload = JSON.parse(body.json)
    if (payload.nonce === "") delete payload.nonce
    body.json = JSON.stringify({
        ...payload,
        ...(username === undefined ? {} : { username }),
        ...(avatarUrl === undefined ? {} : { avatar_url: avatarUrl }),
        ...(threadName === undefined ? {} : { thread_name: threadName }),
        ...(tagIds === undefined ? {} : { applied_tags: tagIds }),
    })
    return { ...base, body }
}

/** A request on one message of this webhook, in the thread named by the options when they name one */
function threadMessageRequest(
    id: string,
    messageId: string,
    options?: WebhookMessageOperationOptions,
): WebhookValidationResult<Message> {
    const threadId = optionThreadId(options)
    if (threadId instanceof InputValidationFailure) return threadId
    const found = existingMessageRequest(id, messageId, threadId)
    return found instanceof InputValidationFailure ? found : { ...found, threadOption: true }
}

export function webhookMessageFetch(
    id: string,
    messageId: string,
    options?: WebhookMessageOperationOptions,
): WebhookValidationResult<Message> {
    return threadMessageRequest(id, messageId, options)
}

export function webhookMessageEdit(
    id: string,
    messageId: string,
    value: WebhookMessageEdit | string,
    options?: WebhookMessageOperationOptions,
): WebhookValidationResult<Message> {
    const base = threadMessageRequest(id, messageId, options)
    if (base instanceof InputValidationFailure) return base
    const input = messageObject(value)
    if (!record(input))
        return inputValidationFailure("input", "type", "Webhook message edit must be a string or an object")
    const unsupported = unsupportedKeyFailure(
        input,
        ["content", "embeds", "allowedMentions", "flags"],
        "input",
        "the webhook message edit",
    )
    if (unsupported) return unsupported
    // Fluxer reads this route's body through Validator('json'), which treats empty embed text as absent
    // (fluxer_api/src/api/webhook/WebhookController.ts:462 at 0098958f)
    const body = encodeEdit(input, true)
    return body instanceof InputValidationFailure ? body : { ...base, method: "PATCH", body }
}

export function webhookMessageDelete(
    id: string,
    messageId: string,
    options?: WebhookMessageOperationOptions,
): WebhookValidationResult<void> {
    const base = threadMessageRequest(id, messageId, options)
    return base instanceof InputValidationFailure
        ? base
        : { ...base, method: "DELETE", status: 204, decode: () => undefined }
}

/** Token-only lifetime with its own bounded scheduler and no gateway, token store or observation cache */
class WebhookOwner {
    #token: Redacted.Redacted<string> | undefined
    #shutdown: Deferred.Deferred<void> | undefined
    readonly rest: RestOwner
    /** Token-only clients still own an independent immutable instance result and discovery worker */
    readonly instance: InstanceResolver
    readonly #scope: Scope.Closeable
    readonly logging: ClientLogger
    constructor(
        readonly id: string,
        token: string,
        settings: {
            readonly maxBytes: number
            readonly instance: InstanceConfiguration
            readonly logging: ClientLogger
            readonly http: HttpTransport
        },
        scope: Scope.Closeable,
        logical: LogicalScheduler,
    ) {
        this.#token = Redacted.make(token)
        this.#scope = scope
        this.logging = settings.logging
        this.instance = new InstanceResolver(settings.instance, scope, { http: settings.http })
        this.rest = new RestOwner<Message>({
            uploadMaxBytes: settings.maxBytes,
            uploadMaxBytesOption: "uploadMaxBytes",
            resolveInstance: () => this.instance.resolve(),
            decodeMessage,
            logical,
            logging: settings.logging,
            http: settings.http,
        })
    }
    run<A>(
        operation: WebhookOperation,
        build: () => WebhookRequest<A> | InputValidationFailure,
        options?: RequestOptions,
    ) {
        return withInstanceUrlRule(
            Effect.suspend(() =>
                this.#token
                    ? this.rest.webhook(this.#token, operation, build, options)
                    : Effect.fail(closedBeforeSend()),
            ),
            this.instance.hosted,
        )
    }
    shutdown() {
        return Effect.uninterruptible(
            Effect.suspend(() => {
                if (this.#shutdown !== undefined) return Deferred.await(this.#shutdown)
                const done = Deferred.makeUnsafe<void>()
                this.#shutdown = done
                const token = this.#token
                this.#token = undefined
                return Effect.all([Effect.exit(this.instance.shutdown()), Effect.exit(this.rest.shutdown())], {
                    concurrency: "unbounded",
                }).pipe(
                    Effect.flatMap((exits) => {
                        const reasons = exits.flatMap((exit) => (Exit.isFailure(exit) ? exit.cause.reasons : []))
                        return reasons.length ? Effect.failCause(Cause.fromReasons<never>(reasons)) : Effect.void
                    }),
                    Effect.ensuring(Scope.close(this.#scope, Exit.void)),
                    Effect.ensuring(
                        Effect.withFiber((fiber) =>
                            Effect.sync(() => {
                                if (token) Redacted.wipeUnsafe(token)
                                this.logging.flush(fiber.context)
                            }),
                        ),
                    ),
                    Effect.onExit((exit) => Deferred.done(done, exit)),
                )
            }),
        )
    }
}

/** Validate HTTP-only transport settings for a webhook client, rejecting webSocket cleanly */
function webhookTransportConfiguration(value: unknown): HttpTransport | ConfigurationError {
    if (value === undefined) return defaultHttpTransport
    if (!record(value)) return new ConfigurationError("transport", "The option transport must be an object")
    const transportKeys = ["fetch", "userAgent"] as const
    const read = readCaller(
        ():
            | { readonly unsupported: string }
            | { readonly unsupported?: undefined; readonly fetch: unknown; readonly userAgent: unknown } => {
            const unsupported = Object.keys(value).find((key) => !(transportKeys as readonly string[]).includes(key))
            if (unsupported !== undefined) return { unsupported }
            const { fetch, userAgent } = value
            return { fetch, userAgent }
        },
    )
    if (read.unsupported !== undefined)
        return new ConfigurationError(
            "transport",
            `Unsupported webhook transport option ${JSON.stringify(read.unsupported)}`,
            {
                hint:
                    read.unsupported === "webSocket"
                        ? "Webhook clients use HTTP only and do not open gateway WebSockets. Supported options are fetch and userAgent"
                        : unsupportedKeyHint(read.unsupported, transportKeys),
            },
        )
    const { fetch, userAgent } = read
    if (fetch !== undefined && typeof fetch !== "function")
        return new ConfigurationError("fetch", "The option transport.fetch must be a function")
    if (userAgent !== undefined && !validUserAgent(userAgent))
        return new ConfigurationError(
            "userAgent",
            `The option transport.userAgent must contain 1 through ${userAgentMaxLength} printable ASCII characters without leading or trailing spaces`,
        )
    const agent = userAgent === undefined ? defaultUserAgent : () => userAgent
    const http = fetch === undefined ? platformHttpTransport : (fetch as HttpTransport)
    return withUserAgent(http, agent)
}

const hostedWebhookOrigins: ReadonlySet<string> = new Set([
    "https://fluxer.com",
    "https://api.fluxer.com",
    "https://fluxer.app",
    "https://api.fluxer.app",
])

/** Merge a parsed webhook URL with optional createWebhookClient.fromUrl settings */
function webhookUrlClientOptions(
    rawUrl: string | URL | Redacted.Redacted<string>,
    options: WebhookClientUrlOptions | undefined,
    native = false,
): WebhookClientOptions {
    const unwrapped = native && Redacted.isRedacted(rawUrl) ? Redacted.value(rawUrl) : rawUrl
    let copied: Record<string, unknown> | undefined
    if (options !== undefined) {
        if (!record(options)) throw new ConfigurationError("configuration", "Webhook client options must be an object")
        for (const forbidden of ["id", "token", "revealToken"] as const)
            if (Object.hasOwn(options, forbidden))
                throw new ConfigurationError(
                    "configuration",
                    `Webhook client fromUrl options must not set ${JSON.stringify(forbidden)}, because the URL provides credentials`,
                )
        copied = { ...options }
    }
    const parsed = parseWebhookUrl(unwrapped as string | URL)
    const suppliedInstance =
        copied !== undefined && Object.hasOwn(copied, "instance") ? copied.instance : options?.instance
    let resolvedInstance: WebhookClientUrlOptions["instance"] = parsed.instance
    if (suppliedInstance !== undefined) {
        const validated = instanceConfiguration(suppliedInstance)
        if (validated instanceof ConfigurationError) throw validated
        if (parsed.instance !== undefined) {
            if (validated.bootstrap !== parsed.instance.url)
                throw new ConfigurationError(
                    "instance",
                    "Webhook client fromUrl options.instance conflicts with the self-hosted webhook URL origin",
                )
        } else if (!hostedWebhookOrigins.has(validated.bootstrap)) {
            throw new ConfigurationError(
                "instance",
                "Webhook client fromUrl options.instance conflicts with the hosted webhook URL origin",
            )
        }
        resolvedInstance = validated.allowInsecure
            ? { url: validated.bootstrap, allowInsecure: true }
            : { url: validated.bootstrap }
    }
    return {
        ...copied,
        id: parsed.id,
        token: parsed.token,
        ...(resolvedInstance === undefined ? {} : { instance: resolvedInstance }),
    }
}

/**
 * Parse a webhook URL and merge optional settings inside the application-input defect boundary, then create the owner
 */
export function makeWebhookClientFromUrl(
    rawUrl: string | URL | Redacted.Redacted<string>,
    options: WebhookClientUrlOptions | undefined,
    native = false,
): Effect.Effect<WebhookOwner, ConfigurationError> {
    return suspendInput(() => {
        try {
            return Effect.succeed(webhookUrlClientOptions(rawUrl, options, native))
        } catch (error) {
            if (error instanceof ConfigurationError) return Effect.fail(error)
            throw error
        }
    }).pipe(Effect.flatMap((resolved) => makeWebhookClient(resolved, native)))
}

/**
 * Validate webhook client options, reading each field once, then create the owner. Reading the options, including
 * calling revealToken, is marked as application input, while creating the owner is SDK work
 */
export function makeWebhookClient(
    options: WebhookClientOptions | { readonly id: string; readonly token: string | Redacted.Redacted<string> },
    native = false,
): Effect.Effect<WebhookOwner, ConfigurationError> {
    return suspendInput(() => {
        const webhookClientKeys = [
            "id",
            "token",
            "revealToken",
            "uploadMaxBytes",
            "instance",
            "logging",
            "transport",
            "observe",
        ] as const
        if (!record(options))
            return Effect.fail(
                new ConfigurationError(
                    "configuration",
                    "Webhook client options must be an object with id and token or revealToken",
                    { hint: `Supported options are ${webhookClientKeys.join(", ")}` },
                ),
            )
        const unsupported = Object.keys(options).find((key) => !(webhookClientKeys as readonly string[]).includes(key))
        if (unsupported !== undefined)
            return Effect.fail(
                new ConfigurationError(
                    "configuration",
                    `Unsupported webhook client option ${JSON.stringify(unsupported)}`,
                    { hint: unsupportedKeyHint(unsupported, webhookClientKeys) },
                ),
            )
        const id = inputId(options.id)
        if (id === undefined)
            return Effect.fail(
                new ConfigurationError(
                    "configuration",
                    "The webhook client option id must be a decimal webhook ID string",
                ),
            )
        const value: Record<string, unknown> = options
        const rawToken = value.token
        const reveal = value.revealToken
        if (rawToken !== undefined && reveal !== undefined)
            return Effect.fail(
                new ConfigurationError(
                    "token",
                    "Webhook client options must supply either token or revealToken, not both",
                ),
            )
        const unwrappedToken = native && Redacted.isRedacted(rawToken) ? Redacted.value(rawToken) : rawToken
        const token =
            unwrappedToken !== undefined
                ? unwrappedToken
                : typeof reveal === "function"
                  ? reveal.call(value)
                  : undefined
        if (!tokenToSend(token))
            return Effect.fail(
                new ConfigurationError(
                    "token",
                    "The webhook token must be 1 through 256 letters, digits, underscores, or hyphens, supplied as token or returned by revealToken",
                ),
            )
        const uploadMaxBytes = value.uploadMaxBytes
        const maxBytes = uploadMaxBytes === undefined ? 104_857_600 : uploadMaxBytes
        if (typeof maxBytes !== "number" || !Number.isSafeInteger(maxBytes) || maxBytes <= 0)
            return Effect.fail(
                new ConfigurationError(
                    "uploads",
                    "The webhook client option uploadMaxBytes must be a positive safe integer number of bytes",
                ),
            )
        const instance = instanceConfiguration(value.instance)
        if (instance instanceof ConfigurationError) return Effect.fail(instance)
        const logging = loggingConfiguration(value.logging, native)
        if (logging instanceof ConfigurationError) return Effect.fail(logging)
        const observer = value.observe
        if (observer !== undefined && typeof observer !== "function")
            return Effect.fail(new ConfigurationError("observe", 'The option "observe" must be a function'))
        const http = webhookTransportConfiguration(value.transport)
        if (http instanceof ConfigurationError) return Effect.fail(http)
        logging.addSecret(token)
        if (observer !== undefined) setObserver(logging, observer as Observer)
        return Effect.succeed({ id, token, maxBytes, instance, logging, http })
    }).pipe(
        Effect.flatMap(({ id, token, ...settings }) =>
            Effect.withFiber((fiber) => {
                // Native records outside an operation use the creating fiber's logger and annotations
                if (native) settings.logging.context = omitRejectionScope(omitOwnedWorker(fiber.context))
                const scope = Scope.makeUnsafe()
                return makeLogicalScheduler(scope).pipe(
                    Effect.map((logical) => new WebhookOwner(id, token, settings, scope, logical)),
                )
            }),
        ),
    )
}
