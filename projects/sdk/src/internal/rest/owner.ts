/**
 * One client's REST owner: Request validation per operation group, instance resolution, uploads, bounded read retries,
 * rate-limit waits and cache guards around each operation.
 * Invariant: Every operation registers its cache guards before discovery and queue or rate waits, releases upload
 * reservations and transfer sources however it ends, and no rate-limit learning crosses REST owners, credentials or
 * instance selections. Reads retry only under the bounded read policy, and mutations retry only after a confirmed
 * rate-limit rejection. Implements
 * [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import type { PollVotersQuery } from "#sdk/messages"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import type * as Redacted from "effect/Redacted"
import type * as Scope from "effect/Scope"
import type { RestRequest as DefaultRestRequest } from "#sdk/api/default/rest"
import { BotApplicationOperationError, type BotApplicationOperation } from "#sdk/application"
import { GiftOperationError, type GiftOperation } from "#sdk/gifts"
import {
    AttachmentRefreshError,
    type Attachment,
    type AttachmentDownloadFailure,
    type AttachmentDownloadOptions,
    type AttachmentRefreshFailure,
    type RefreshedAttachmentUrl,
} from "#sdk/attachments"
import type { MessageBuilder } from "#sdk/builders"
import { ChannelOperationError, type ChannelOperation } from "#sdk/channels"
import type { AuditedRequestOptions, RequestOptions } from "#sdk/client"
import { ClientClosedError } from "#sdk/errors"
import { GatewayOperationError } from "#sdk/gateway"
import { GuildOperationError, type GuildOperation } from "#sdk/guilds"
import type { InputValidationFailure } from "#sdk/input-validation"
import { MessageError, MessageOperationError, type MessageOperationFailure, type SendError } from "#sdk/message-errors"
import type { MessageSearchContext, MessageSearchPage, MessageSearchQuery } from "#sdk/message-search"
import type {
    EditMessageInput,
    ForwardMessageInput,
    Message,
    MessageCore,
    MessageHistoryQuery,
    MessageInput,
    MessageReference,
} from "#sdk/messages"
import type { MessagePinsPage, MessagePinsQuery } from "#sdk/pins"
import type { ReactionEmojiInput, ReactionUsersPage, ReactionUsersQuery } from "#sdk/reactions"
import { RestRequestError, type RestRequest, type RestRequestFailure, type RestResponse } from "#sdk/rest"
import { UserOperationError, type UserOperation } from "#sdk/users"
import { WebhookOperationError, type WebhookOperation } from "#sdk/webhooks"
import type { BotApplicationRequest } from "#sdk/internal/application"
import type { GiftRequest } from "#sdk/internal/gifts"
import type { ChannelRequest } from "#sdk/internal/channels"
import { inputId } from "#sdk/internal/decode/primitives"
import { suspendInput } from "#sdk/internal/defects"
import { mapFailureCause } from "#sdk/internal/effect-failures"
import type { GuildRequest } from "#sdk/internal/guilds"
import { snapshotReference } from "#sdk/internal/message"
import type { MessageDecoder } from "#sdk/internal/message-fields"
import type { UserCacheGuard } from "#sdk/internal/user-cache"
import type { UserRequest } from "#sdk/internal/users"
import type { WebhookRequest } from "#sdk/internal/webhooks"
import type { Request } from "./attempt.js"
import { operationFailure, restFailures, RestFailure } from "./classify.js"
import { closedBeforeSend } from "./closed.js"
import { downloadAttachment, openAttachmentStream, type AttachmentDownloadSource } from "./download.js"
import { executeRestRequest } from "./execute.js"
import {
    buildChannelMessageRequest,
    buildCrosspostSourceRequest,
    buildDeleteAttachmentRequest,
    buildDeleteManyRequest,
    buildDeleteMessageRequest,
    buildDeleteOwnMessagesRequest,
    buildEditMessageRequest,
    buildFetchMessageRequest,
    buildForwardRequest,
    buildHistoryRequest,
    buildMessageActionRequest,
    buildReplyRequest,
    buildSearchRequest,
    buildTypingRequest,
    mapSendFailure,
} from "./messages.js"
import {
    buildHasReactionQuery,
    buildPinRequest,
    buildPinsRequest,
    buildReactionRequest,
    buildReactionUsersRequest,
    buildPollVotersRequest,
} from "./reactions-pins.js"
import {
    buildApplicationRequest,
    buildCallerRestCall,
    buildCallerRestRequest,
    buildChannelRequest,
    buildGatewayBotRequest,
    buildGiftRequest,
    buildGuildRequest,
    buildRefreshAttachmentUrlsRequest,
    buildUserRequest,
    buildWebhookRequest,
} from "./resources.js"
import { operationOptionKeys, RestRuntime, type BuiltRequest, type RestOwnerOptions } from "./runtime.js"

export { RestRuntime, type RestOwnerOptions } from "./runtime.js"

/** Serialize a rewritten upload payload back to wire JSON sent to Fluxer */
function stringifyUploadPayload(payload: { attachments: Record<string, unknown>[] }): string {
    return JSON.stringify(payload)
}

/** One client's transient REST scheduler, without shared-token coordination or durable delivery */
export class RestOwner<M extends MessageCore = Message> {
    readonly #runtime: RestRuntime<M>
    readonly #uploadMaxBytes: number
    readonly #decodeMessage: MessageDecoder<M>

    constructor(options: RestOwnerOptions<M>) {
        this.#runtime = new RestRuntime(options)
        this.#uploadMaxBytes = options.uploadMaxBytes
        this.#decodeMessage = options.decodeMessage
    }

    /** The client's default operation deadline in milliseconds, from rest.defaultTimeoutMs */
    get defaultTimeoutMs(): number {
        return this.#runtime.settings.defaultTimeoutMs
    }

    /** Size the default API request slots for the client's local shard count */
    scaleConcurrency(localShards: number) {
        this.#runtime.admission.scaleConcurrency(localShards)
    }

    /** Apply a global pause another process learned, lasting waitMs from now, without sharing it again */
    pauseGlobal(waitMs: number) {
        this.#runtime.admission.pauseGlobal(this.#runtime.logical.now() + waitMs, true)
    }

    /** Completion signals of the operations and downloads running now, queued ones included, for a draining shutdown */
    inFlight(): readonly Deferred.Deferred<void>[] {
        return [...this.#runtime.operations]
    }

    diagnostics() {
        return {
            ...this.#runtime.admission.diagnostics(),
            reservedUploadBytes: this.#runtime.uploadBytes,
            uploadByteCapacity: this.#uploadMaxBytes,
        }
    }

    refreshAttachmentUrls(
        token: Redacted.Redacted<string>,
        urls: readonly string[],
        options?: RequestOptions,
    ): Effect.Effect<readonly RefreshedAttachmentUrl[], AttachmentRefreshFailure> {
        return this.#executeBuilt(token, () => buildRefreshAttachmentUrlsRequest(urls), options).pipe(
            mapFailureCause(restFailures, (error) =>
                operationFailure(error, AttachmentRefreshError, "attachments.refreshUrls"),
            ),
        )
    }

    openDownload(
        token: Redacted.Redacted<string>,
        attachment: Attachment,
        options?: AttachmentDownloadOptions,
        scope?: Scope.Scope,
    ): Effect.Effect<AttachmentDownloadSource, AttachmentDownloadFailure> {
        return openAttachmentStream(this.#runtime, token, attachment, options, scope)
    }

    download(
        token: Redacted.Redacted<string>,
        attachment: Attachment,
        options?: AttachmentDownloadOptions,
    ): Effect.Effect<Uint8Array, AttachmentDownloadFailure> {
        return downloadAttachment(this.#runtime, token, attachment, options)
    }

    reply(
        token: Redacted.Redacted<string>,
        rawTarget: MessageReference,
        input: MessageInput | MessageBuilder<true> | string,
        options?: RequestOptions,
    ) {
        // A target that is not valid stays as given, so the encoder refuses it with the reply failure
        const target = snapshotReference(rawTarget) ?? rawTarget
        return this.#send(token, () => buildReplyRequest(this.#runtime, this.#decodeMessage, target, input), options)
    }

    send(
        token: Redacted.Redacted<string>,
        rawChannel: string,
        input: MessageInput | MessageBuilder<true> | string,
        options?: RequestOptions,
        directMessageUser?: string,
    ): Effect.Effect<M, SendError> {
        // An ID that is not valid stays as given, so the encoder refuses it with the channel failure
        const channel = inputId(rawChannel) ?? rawChannel
        return this.#send(
            token,
            () => buildChannelMessageRequest(this.#runtime, this.#decodeMessage, { channel, input, directMessageUser }),
            options,
        )
    }

    forward(
        token: Redacted.Redacted<string>,
        rawChannel: string,
        input: ForwardMessageInput,
        options?: RequestOptions,
    ) {
        const channel = inputId(rawChannel) ?? rawChannel
        return this.#send(token, () => buildForwardRequest(this.#runtime, this.#decodeMessage, channel, input), options)
    }

    #send(
        token: Redacted.Redacted<string>,
        build: () => BuiltRequest<M> | MessageError,
        options?: RequestOptions,
    ): Effect.Effect<M, SendError> {
        return suspendInput((): Effect.Effect<M, SendError> => {
            if (this.#runtime.closed) return Effect.fail(closedBeforeSend())
            const built = build()
            if (built instanceof MessageError) return Effect.fail(built)
            return this.#execute(token, built.request, options).pipe(mapFailureCause(restFailures, mapSendFailure))
        })
    }

    fetch(token: Redacted.Redacted<string>, target: MessageReference, options?: RequestOptions) {
        return this.#messageOp(
            token,
            "fetch",
            () => buildFetchMessageRequest(this.#runtime, this.#decodeMessage, target),
            options,
        )
    }

    publish(token: Redacted.Redacted<string>, target: MessageReference, options?: RequestOptions) {
        return this.#messageOp(
            token,
            "publish",
            () => buildMessageActionRequest("publish", this.#runtime, this.#decodeMessage, target),
            options,
        )
    }

    fetchCrosspostSource(token: Redacted.Redacted<string>, target: MessageReference, options?: RequestOptions) {
        return this.#messageOp(token, "fetchCrosspostSource", () => buildCrosspostSourceRequest(target), options)
    }

    typing(
        token: Redacted.Redacted<string>,
        rawChannel: string,
        options?: RequestOptions,
    ): Effect.Effect<void, MessageOperationFailure> {
        return this.#messageOp(token, "typing", () => buildTypingRequest(rawChannel), options)
    }

    fetchHistory(
        token: Redacted.Redacted<string>,
        rawChannel: string,
        query?: MessageHistoryQuery,
        options?: RequestOptions,
    ): Effect.Effect<readonly M[], MessageOperationFailure> {
        return this.#messageOp(
            token,
            "fetchHistory",
            () => buildHistoryRequest(this.#runtime, this.#decodeMessage, rawChannel, query),
            options,
        )
    }

    search(
        token: Redacted.Redacted<string>,
        context: MessageSearchContext,
        query?: MessageSearchQuery,
        options?: RequestOptions,
    ): Effect.Effect<MessageSearchPage<M>, MessageOperationFailure> {
        return this.#messageOp(token, "search", () => buildSearchRequest(this.#decodeMessage, context, query), options)
    }

    edit(
        token: Redacted.Redacted<string>,
        target: MessageReference,
        input: EditMessageInput | string,
        options?: RequestOptions,
    ) {
        return this.#messageOp(
            token,
            "edit",
            () => buildEditMessageRequest(this.#runtime, this.#decodeMessage, target, input),
            options,
        )
    }

    delete(token: Redacted.Redacted<string>, target: MessageReference, options?: AuditedRequestOptions) {
        return this.#messageOp(token, "delete", () => buildDeleteMessageRequest(target, options), options)
    }

    deleteAttachment(
        token: Redacted.Redacted<string>,
        target: MessageReference,
        rawAttachmentId: string,
        options?: RequestOptions,
    ): Effect.Effect<void, MessageOperationFailure> {
        return this.#messageOp(
            token,
            "deleteAttachment",
            () => buildDeleteAttachmentRequest(target, rawAttachmentId),
            options,
        )
    }

    deleteMany(
        token: Redacted.Redacted<string>,
        rawChannelId: string,
        ids: readonly string[],
        options?: AuditedRequestOptions,
    ): Effect.Effect<void, MessageOperationFailure> {
        return this.#messageOp(token, "deleteMany", () => buildDeleteManyRequest(rawChannelId, ids, options), options)
    }

    deleteOwnMessages(
        token: Redacted.Redacted<string>,
        rawChannelId: string,
        options?: RequestOptions,
    ): Effect.Effect<void, MessageOperationFailure> {
        return this.#messageOp(token, "deleteOwnMessages", () => buildDeleteOwnMessagesRequest(rawChannelId), options)
    }

    fetchPollVoters(
        token: Redacted.Redacted<string>,
        target: MessageReference,
        answerId: number,
        query?: PollVotersQuery,
        options?: RequestOptions,
    ) {
        return this.#messageOp(token, "fetchPollVoters", () => buildPollVotersRequest(target, answerId, query), options)
    }
    endPoll(token: Redacted.Redacted<string>, target: MessageReference, options?: RequestOptions) {
        return this.#messageOp(
            token,
            "endPoll",
            () => buildMessageActionRequest("endPoll", this.#runtime, this.#decodeMessage, target),
            options,
        )
    }
    fetchReactionUsers(
        token: Redacted.Redacted<string>,
        target: MessageReference,
        emoji: ReactionEmojiInput,
        query?: ReactionUsersQuery,
        options?: RequestOptions,
    ): Effect.Effect<ReactionUsersPage, MessageOperationFailure> {
        return this.#messageOp(
            token,
            "fetchReactionUsers",
            () => buildReactionUsersRequest(target, emoji, query),
            options,
        )
    }

    fetchHasReaction(
        token: Redacted.Redacted<string>,
        target: MessageReference,
        emoji: ReactionEmojiInput,
        rawUserId: string,
        options?: RequestOptions,
    ): Effect.Effect<boolean, MessageOperationFailure> {
        return suspendInput((): Effect.Effect<boolean, RestFailure | ClientClosedError> => {
            const prepared = buildHasReactionQuery(rawUserId)
            if (prepared instanceof RestFailure) return Effect.fail(prepared)
            return this.#executeBuilt(
                token,
                () => buildReactionUsersRequest(target, emoji, prepared.query),
                options,
            ).pipe(Effect.map((page) => page.items[0]?.id === prepared.userId))
        }).pipe(
            mapFailureCause(restFailures, (error) =>
                operationFailure(error, MessageOperationError, "fetchHasReaction"),
            ),
        )
    }

    fetchPins(
        token: Redacted.Redacted<string>,
        rawChannel: string,
        query?: MessagePinsQuery,
        options?: RequestOptions,
    ): Effect.Effect<MessagePinsPage<M>, MessageOperationFailure> {
        return this.#messageOp(
            token,
            "fetchPins",
            () => buildPinsRequest(this.#decodeMessage, rawChannel, query),
            options,
        )
    }

    pin(
        token: Redacted.Redacted<string>,
        operation: "pin" | "unpin",
        target: MessageReference,
        options?: AuditedRequestOptions,
    ): Effect.Effect<void, MessageOperationFailure> {
        return this.#messageOp(token, operation, () => buildPinRequest(operation, target, options), options)
    }

    reaction(
        token: Redacted.Redacted<string>,
        operation: "addReaction" | "removeReaction" | "removeUserReaction" | "clearReaction" | "clearReactions",
        target: MessageReference,
        emoji: ReactionEmojiInput | undefined,
        options?: RequestOptions,
        rawUserId?: string,
    ): Effect.Effect<void, MessageOperationFailure> {
        return this.#messageOp(
            token,
            operation,
            () => buildReactionRequest(operation, target, emoji, rawUserId, options),
            options,
        )
    }

    guild<A>(
        token: Redacted.Redacted<string>,
        operation: GuildOperation,
        build: () => GuildRequest<A> | InputValidationFailure,
        options?: RequestOptions,
    ) {
        return this.#executeBuilt(token, () => buildGuildRequest(build, options), options).pipe(
            mapFailureCause(restFailures, (error) => operationFailure(error, GuildOperationError, operation)),
        )
    }

    channel<A>(
        token: Redacted.Redacted<string>,
        operation: ChannelOperation,
        build: () => ChannelRequest<A> | InputValidationFailure,
        options?: RequestOptions,
    ) {
        return this.#executeBuilt(token, () => buildChannelRequest(build, options), options).pipe(
            mapFailureCause(restFailures, (error) => operationFailure(error, ChannelOperationError, operation)),
        )
    }

    user<A>(
        token: Redacted.Redacted<string>,
        operation: UserOperation,
        build: () => UserRequest<A> | InputValidationFailure,
        options?: RequestOptions,
        userGuard?: UserCacheGuard,
    ) {
        return this.#executeBuilt(token, () => buildUserRequest(operation, build, userGuard), options).pipe(
            mapFailureCause(restFailures, (error) => operationFailure(error, UserOperationError, operation)),
        )
    }

    application<A>(
        token: Redacted.Redacted<string>,
        operation: BotApplicationOperation,
        build: () => BotApplicationRequest<A> | InputValidationFailure,
        options?: RequestOptions,
    ) {
        return this.#executeBuilt(token, () => buildApplicationRequest(operation, build), options).pipe(
            mapFailureCause(restFailures, (error) => operationFailure(error, BotApplicationOperationError, operation)),
        )
    }

    gift<A>(
        token: Redacted.Redacted<string>,
        operation: GiftOperation,
        build: () => GiftRequest<A> | InputValidationFailure,
        options?: RequestOptions,
    ) {
        return this.#executeBuilt(token, () => buildGiftRequest(operation, build), options).pipe(
            mapFailureCause(restFailures, (error) => operationFailure(error, GiftOperationError, operation)),
        )
    }

    gatewayBot(token: Redacted.Redacted<string>, options?: RequestOptions) {
        return this.#executeBuilt(token, () => buildGatewayBotRequest(), options).pipe(
            mapFailureCause(restFailures, (error) =>
                operationFailure(error, GatewayOperationError, "gateway.fetchBot"),
            ),
        )
    }

    webhook<A>(
        token: Redacted.Redacted<string>,
        operation: WebhookOperation,
        build: () => WebhookRequest<A> | InputValidationFailure,
        options?: AuditedRequestOptions,
    ) {
        return this.#executeBuilt(token, () => buildWebhookRequest(operation, build), options).pipe(
            mapFailureCause(restFailures, (error) => operationFailure(error, WebhookOperationError, operation)),
        )
    }

    /**
     * Send one caller-described request through the same discovery, admission, rate-limit learning, 429 waits,
     * deadline, logging and retry rules as wrapped operations, without message or resource cache coordination.
     * Files are always sent inline as multipart, never through presigned uploads, because the route is unknown
     */
    request<T>(
        token: Redacted.Redacted<string>,
        input: RestRequest | DefaultRestRequest,
    ): Effect.Effect<RestResponse<T>, RestRequestFailure> {
        return this.#executeBuilt(token, () => buildCallerRestRequest<T>(input)).pipe(
            mapFailureCause(restFailures, (error) => operationFailure(error, RestRequestError, "rest.request")),
        )
    }

    /**
     * Send one request for a route of Fluxer's API description, which client.rest.call types. The route and its path
     * parameters become a caller-described request, which then follows every rule of request
     */
    call<T>(
        token: Redacted.Redacted<string>,
        route: unknown,
        input: unknown,
    ): Effect.Effect<RestResponse<T>, RestRequestFailure> {
        return this.#executeBuilt(token, () => buildCallerRestCall<T>(route, input)).pipe(
            mapFailureCause(restFailures, (error) => operationFailure(error, RestRequestError, "rest.request")),
        )
    }

    /** Close admission and abort every request and download without waiting */
    stop() {
        const runtime = this.#runtime
        runtime.closed = true
        runtime.instance = undefined
        runtime.detachCoordinator()
        runtime.admission.close()
        for (const source of runtime.downloads) source.fail(new ClientClosedError())
        for (const controller of runtime.controllers) controller.abort()
    }

    /** Stop, then wait for every running operation and surface unobserved stream cleanup failures */
    shutdown(): Effect.Effect<void> {
        return Effect.suspend(() => {
            this.stop()
            const runtime = this.#runtime
            const operations = Effect.forEach([...runtime.operations], (operation) => Deferred.await(operation), {
                discard: true,
                concurrency: "unbounded",
            })
            // Reports do not delay requests. Give an aborted coordinator bounded time to release resources
            const settled =
                runtime.reports.size === 0
                    ? operations
                    : Effect.all(
                          [
                              operations,
                              Effect.promise(() => Promise.allSettled(runtime.reports)).pipe(
                                  Effect.interruptible,
                                  Effect.timeoutOption(runtime.settings.coordinatorTimeoutMs ?? 250),
                                  Effect.ensuring(Effect.sync(() => runtime.reports.clear())),
                              ),
                          ],
                          { discard: true, concurrency: "unbounded" },
                      )
            return settled.pipe(
                Effect.andThen(
                    Effect.suspend(() => {
                        const defects = runtime.unobservedDownloadDefects.take()
                        return defects ? Effect.failCause(defects) : Effect.void
                    }),
                ),
            )
        })
    }

    #messageOp<A>(
        token: Redacted.Redacted<string>,
        operation: ConstructorParameters<typeof MessageOperationError>[0]["operation"],
        build: () => BuiltRequest<A> | RestFailure,
        options?: RequestOptions,
    ): Effect.Effect<A, MessageOperationFailure> {
        return this.#executeBuilt(token, build, options).pipe(
            mapFailureCause(restFailures, (error) => operationFailure(error, MessageOperationError, operation)),
        )
    }

    #executeBuilt<A>(
        token: Redacted.Redacted<string>,
        build: () => BuiltRequest<A> | RestFailure,
        options?: RequestOptions,
    ): Effect.Effect<A, RestFailure | ClientClosedError> {
        return suspendInput((): Effect.Effect<A, RestFailure | ClientClosedError> => {
            if (this.#runtime.closed) return Effect.fail(closedBeforeSend())
            const built = build()
            if (built instanceof RestFailure) return Effect.fail(built)
            return this.#execute(token, built.request, built.options ?? options, built.optionKeys)
        })
    }

    /**
     * Validate the options and deadline, reserve upload bytes, register cache guards and run the operation to completion.
     * The options may contain only optionKeys, which each operation family lists beside its own validation
     */
    #execute<A>(
        token: Redacted.Redacted<string>,
        request: Request<A>,
        options?: RequestOptions,
        optionKeys: readonly string[] = operationOptionKeys,
    ): Effect.Effect<A, RestFailure | ClientClosedError> {
        return executeRestRequest({
            runtime: this.#runtime,
            uploadMaxBytes: this.#uploadMaxBytes,
            token,
            request,
            options,
            optionKeys,
            stringifyPayload: stringifyUploadPayload,
        })
    }
}
