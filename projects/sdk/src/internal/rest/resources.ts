/**
 * Pure REST request builders for resource-family and caller-described operations: Attachment URL refresh, guild,
 * channel, user, application, gateway bot, webhook and raw request/call execution
 */
import type { RestRequest as DefaultRestRequest } from "#sdk/api/default/rest"
import type { BotApplicationOperation } from "#sdk/application"
import type { GiftOperation } from "#sdk/gifts"
import type { RefreshedAttachmentUrl } from "#sdk/attachments"
import type { RequestOptions } from "#sdk/client"
import type { GatewayBotInfo } from "#sdk/gateway"
import { InputValidationFailure } from "#sdk/input-validation"
import type { RestRequest, RestResponse } from "#sdk/rest"
import type { UserOperation } from "#sdk/users"
import type { WebhookOperation } from "#sdk/webhooks"
import type { BotApplicationRequest } from "#sdk/internal/application"
import type { GiftRequest } from "#sdk/internal/gifts"
import { attachmentRefresh } from "#sdk/internal/attachment-refresh"
import { auditSettings } from "#sdk/internal/audit"
import type { ChannelRequest } from "#sdk/internal/channels"
import { gatewayBot } from "#sdk/internal/gateway/bot"
import type { GuildRequest } from "#sdk/internal/guilds"
import type { UserCacheGuard } from "#sdk/internal/user-cache"
import type { UserRequest } from "#sdk/internal/users"
import type { WebhookRequest } from "#sdk/internal/webhooks"
import { inputFailure, type RestFailure } from "./classify.js"
import { encodeRestRequest, readRestResponse, routeRequest, type EncodedRestRequest } from "./request.js"
import { operationOptionKeys, readDecoded, responseFailure, type BuiltRequest } from "./runtime.js"

export function buildRefreshAttachmentUrlsRequest(
    urls: readonly string[],
): BuiltRequest<readonly RefreshedAttachmentUrl[]> | RestFailure {
    const input = attachmentRefresh(urls)
    if (input instanceof InputValidationFailure) return inputFailure(input.detail)
    return {
        request: {
            channel: "attachments",
            bucket: "attachments:refresh",
            cache: false,
            read: true,
            path: input.path,
            method: input.method,
            status: input.status,
            body: { json: input.json, files: [] },
            decode: async (response, _instance, signal) => {
                return readDecoded(response, signal, (value) => input.decode(value))
            },
        },
    }
}

export function buildGuildRequest<A>(
    build: () => GuildRequest<A> | InputValidationFailure,
    options?: RequestOptions,
): BuiltRequest<A> | RestFailure {
    const input = build()
    if (input instanceof InputValidationFailure) return inputFailure(input.detail)
    const audit = input.audited ? auditSettings(options) : undefined
    if (audit instanceof InputValidationFailure) return inputFailure(audit.detail)
    const auditReason = input.auditReason ?? audit?.auditReason
    const optionKeys = [
        "timeoutMs",
        "signal",
        ...(input.moderation || input.audited ? ["auditReason"] : []),
        ...(input.timeoutReason ? ["timeoutReason"] : []),
        ...(input.bucket === "instance:experiments" ? ["etag"] : []),
        ...(input.bucket === "user:guilds:leave" ? ["deleteMessages"] : []),
        ...(input.method === "DELETE" && ["guild:emojis", "guild:stickers"].includes(input.bucket) ? ["purge"] : []),
    ]
    return {
        request: {
            // The scheduler's major-resource key is the guild here, never a message-cache channel
            channel: input.guildId,
            bucket: input.bucket,
            cache: false,
            ...(input.cache === undefined ? {} : { resourceCache: input.cache }),
            ...(input.channelCache === undefined ? {} : { channelCache: input.channelCache }),
            ...(input.moderation === undefined ? {} : { moderation: input.moderation }),
            ...(auditReason === undefined ? {} : { auditReason }),
            ...(input.ifNoneMatch === undefined ? {} : { ifNoneMatch: input.ifNoneMatch }),
            ...(input.allowNotModified === undefined ? {} : { allowNotModified: input.allowNotModified }),
            ...(input.deleteAuthorId === undefined ? {} : { deleteAuthorId: input.deleteAuthorId }),
            ...(input.invalidateMessages === undefined ? {} : { invalidateMessages: input.invalidateMessages }),
            ...(input.features === undefined ? {} : { features: input.features }),
            ...(input.read === undefined ? {} : { read: input.read }),
            path: input.path,
            method: input.method,
            status: input.status,
            body: input.json === undefined ? undefined : { json: input.json, files: [] },
            decode: async (response, instance, signal) => {
                if (response.status === 304 && input.onNotModified) return input.onNotModified(response) as A
                if (input.status === 202 || input.status === 204) return undefined as A
                return readDecoded(response, signal, (value) => input.decode(value, instance, response))
            },
        },
        optionKeys,
    }
}

export function buildChannelRequest<A>(
    build: () => ChannelRequest<A> | InputValidationFailure,
    options?: RequestOptions,
): BuiltRequest<A> | RestFailure {
    const input = build()
    if (input instanceof InputValidationFailure) return inputFailure(input.detail)
    const audit = input.audited ? auditSettings(options) : undefined
    if (audit instanceof InputValidationFailure) return inputFailure(audit.detail)
    const optionKeys = [
        ...operationOptionKeys,
        ...(input.audited ? ["auditReason"] : []),
        ...(input.method === "DELETE" && input.bucket === "channel:delete" ? ["deleteMessages"] : []),
        ...(input.method === "DELETE" && input.bucket === "stage_instance:write" ? ["disconnectAll"] : []),
    ]
    const accepted = input.accepted
    return {
        request: {
            channel: input.majorId,
            bucket: input.bucket,
            cache: false,
            ...(input.cache === undefined ? {} : { channelCache: input.cache }),
            ...(audit?.auditReason === undefined ? {} : { auditReason: audit.auditReason }),
            ...(input.features === undefined ? {} : { features: input.features }),
            ...(input.read === undefined ? {} : { read: input.read }),
            ...(input.retryRead === undefined ? {} : { retryRead: input.retryRead }),
            ...(input.invalidateMessages === undefined ? {} : { invalidateMessages: input.invalidateMessages }),
            path: input.path,
            method: input.method,
            // A route that can also answer 202 has its status checked here instead
            ...(accepted === undefined ? { status: input.status } : {}),
            body: input.body ?? (input.json === undefined ? undefined : { json: input.json, files: [] }),
            // Presigned uploads rewrite top-level attachments, while a forum post nests them in its message
            ...(input.body?.files.length ? { inlineAttachments: true as const } : {}),
            decode: async (response, _instance, signal) => {
                if (input.status === 204) return undefined as A
                if (accepted !== undefined && response.status === 202)
                    return readDecoded(response, signal, (value) => accepted(value))
                if (response.status !== input.status) throw responseFailure(response, "status")
                return readDecoded(response, signal, (value) => input.decode(value))
            },
        },
        optionKeys,
    }
}

export function buildUserRequest<A>(
    operation: UserOperation,
    build: () => UserRequest<A> | InputValidationFailure,
    userGuard?: UserCacheGuard,
): BuiltRequest<A> | RestFailure {
    const input = build()
    if (input instanceof InputValidationFailure) return inputFailure(input.detail)
    return {
        request: {
            channel: input.majorId,
            bucket: `user:${operation}`,
            cache: false,
            ...(input.read === undefined ? {} : { read: input.read }),
            ...(input.clearMessages === undefined ? {} : { invalidateMessages: input.clearMessages }),
            ...(userGuard === undefined ? {} : { userGuard }),
            path: input.path,
            method: input.method,
            status: input.status,
            body: input.json === undefined ? undefined : { json: input.json, files: [] },
            decode: async (response, _instance, signal) => {
                if (input.status === 204) return undefined as A
                return readDecoded(response, signal, (value) => input.decode(value))
            },
        },
        ...(input.optionKeys === undefined ? {} : { optionKeys: input.optionKeys }),
    }
}

export function buildApplicationRequest<A>(
    operation: BotApplicationOperation,
    build: () => BotApplicationRequest<A> | InputValidationFailure,
): BuiltRequest<A> | RestFailure {
    const input = build()
    if (input instanceof InputValidationFailure) return inputFailure(input.detail)
    return {
        request: {
            channel: "application",
            bucket: operation,
            cache: false,
            read: true,
            path: input.path,
            method: input.method,
            status: input.status,
            body: undefined,
            decode: async (response, _instance, signal) => {
                return readDecoded(response, signal, (value) => input.decode(value))
            },
        },
    }
}

export function buildGiftRequest<A>(
    operation: GiftOperation,
    build: () => GiftRequest<A> | InputValidationFailure,
): BuiltRequest<A> | RestFailure {
    const input = build()
    if (input instanceof InputValidationFailure) return inputFailure(input.detail)
    return {
        request: {
            channel: "gifts",
            bucket: operation,
            cache: false,
            read: true,
            path: input.path,
            method: input.method,
            status: input.status,
            body: undefined,
            decode: async (response, _instance, signal) => {
                return readDecoded(response, signal, (value) => input.decode(value))
            },
        },
    }
}

export function buildGatewayBotRequest(): BuiltRequest<GatewayBotInfo> {
    const input = gatewayBot()
    return {
        request: {
            channel: "gateway",
            bucket: "gateway:bot",
            cache: false,
            read: true,
            path: input.path,
            method: input.method,
            status: input.status,
            body: undefined,
            decode: async (response, _instance, signal) => {
                return readDecoded(response, signal, (value) => input.decode(value))
            },
        },
    }
}

export function buildWebhookRequest<A>(
    operation: WebhookOperation,
    build: () => WebhookRequest<A> | InputValidationFailure,
): BuiltRequest<A> | RestFailure {
    const input = build()
    if (input instanceof InputValidationFailure) return inputFailure(input.detail)
    const optionKeys =
        input.method !== "GET" && !input.tokenAuth
            ? [...operationOptionKeys, "auditReason"]
            : input.threadOption
              ? [...operationOptionKeys, "threadId"]
              : input.waitOption
                ? [...operationOptionKeys, "wait"]
                : operationOptionKeys
    return {
        request: {
            channel: input.majorId,
            bucket: `webhook:${input.tokenAuth ? "token" : operation}`,
            cache: false,
            ...(input.tokenAuth ? { webhookId: input.majorId } : {}),
            ...(input.auditReason === undefined ? {} : { auditReason: input.auditReason }),
            path: input.path,
            method: input.method,
            status: input.status,
            body: input.body,
            decode: async (response, _instance, signal) => {
                if (input.status === 204) return undefined as A
                return readDecoded(response, signal, (value) => input.decode(value))
            },
        },
        optionKeys,
    }
}

function buildEncodedCallerRequest<T>(
    encode: () => EncodedRestRequest | InputValidationFailure,
): BuiltRequest<RestResponse<T>> | RestFailure {
    const encoded = encode()
    if (encoded instanceof InputValidationFailure) return inputFailure(encoded.detail)
    return {
        request: {
            method: encoded.method,
            channel: encoded.major,
            // Requests to one caller route share provisional rate-limit state until Fluxer names its bucket
            bucket: `rest:${encoded.method} ${encoded.template}`,
            cache: false,
            callerDescribed: true,
            path: encoded.path,
            template: encoded.template,
            body: encoded.body,
            ...(encoded.body?.files.length ? { inlineAttachments: true as const } : {}),
            ...(encoded.auditReason === undefined ? {} : { auditReason: encoded.auditReason }),
            decode: (response, _instance, signal) => readRestResponse<T>(response, signal),
        },
        options: encoded.timeoutMs === undefined ? undefined : { timeoutMs: encoded.timeoutMs },
    }
}

export function buildCallerRestRequest<T>(
    input: RestRequest | DefaultRestRequest,
): BuiltRequest<RestResponse<T>> | RestFailure {
    return buildEncodedCallerRequest<T>(() => encodeRestRequest(input))
}

export function buildCallerRestCall<T>(route: unknown, input: unknown): BuiltRequest<RestResponse<T>> | RestFailure {
    return buildEncodedCallerRequest<T>(() => {
        const request = routeRequest(route, input)
        return request instanceof InputValidationFailure ? request : encodeRestRequest(request)
    })
}
