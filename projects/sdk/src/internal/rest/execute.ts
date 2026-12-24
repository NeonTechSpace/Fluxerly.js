/**
 * Single REST operation execution lifecycle: Surrogate and option validation, upload byte reservation, cache guard
 * registration, instance discovery, direct-message and upload preparation, attempt exchange, deadline and cleanup
 */
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import type * as Redacted from "effect/Redacted"
import type { RequestOptions } from "#sdk/client"
import { ClientClosedError } from "#sdk/errors"
import { InputValidationFailure } from "#sdk/input-validation"
import type { MessageCore } from "#sdk/messages"
import type { RestOperationObservation } from "#sdk/observer"
import type { CacheRequest } from "#sdk/internal/cache"
import type { ChannelCacheGuard } from "#sdk/internal/channel-cache"
import { inputDefect } from "#sdk/internal/defects"
import { mapFailureCause, withDeadline } from "#sdk/internal/effect-failures"
import type { ResourceGuard } from "#sdk/internal/guild-cache"
import { emitObservation, observing } from "#sdk/internal/observer"
import { routeTemplate } from "#sdk/internal/rate-limits"
import { validateRequestOptions, type ValidatedRequestOptions } from "#sdk/internal/request-options"
import { AttachmentTransferSource, completeCleanup } from "#sdk/internal/transfer-source"
import { isReadRequest, type Request } from "./attempt.js"
import {
    discoveryFailures,
    inputFailure,
    instanceFailure,
    localInputFailure,
    restFailures,
    RestFailure,
    type OperationProgress,
    type Outcome,
} from "./classify.js"
import { closedBeforeSend } from "./closed.js"
import { runExchange } from "./exchange.js"
import { oversizedFailure, type RestRuntime } from "./runtime.js"
import { openDirectMessageChannel, prepareUploads } from "./uploads.js"

// JSON.stringify writes a lone surrogate as an escape and a valid pair as its own characters, so in the JSON the SDK
// encodes, such an escape after an even run of backslashes is a lone surrogate
const loneSurrogateEscape = /(?<!\\)(?:\\\\)*\\ud[89a-f][0-9a-f]{2}/

type PreparedExecution =
    | { readonly ok: true; readonly timeout: number; readonly bytes: number; readonly uploadBytes: number }
    | { readonly ok: false; readonly failure: RestFailure | ClientClosedError }
    | { readonly ok: false; readonly defect: ReturnType<typeof inputDefect> }

function reserveExecution<M extends MessageCore, A>(params: {
    readonly runtime: RestRuntime<M>
    readonly uploadMaxBytes: number
    readonly request: Request<A>
    readonly options: RequestOptions | undefined
    readonly optionKeys: readonly string[]
}): PreparedExecution {
    const { runtime, uploadMaxBytes, request, options, optionKeys } = params
    if (runtime.closed) return { ok: false, failure: closedBeforeSend() }
    // Fluxer answers a lone surrogate with a 503 page and stores nothing, which would look like an outage
    if (!request.callerDescribed && request.body && loneSurrogateEscape.test(request.body.json))
        return {
            ok: false,
            failure: localInputFailure(
                "input",
                "format",
                "Text must not contain a lone surrogate, half of a character such as an emoji. Clean it with text.truncate, text.split or toWellFormed()",
            ),
        }
    let validated: ValidatedRequestOptions | InputValidationFailure
    try {
        validated = validateRequestOptions(options, {
            keys: optionKeys,
            defaultTimeoutMs: runtime.settings.defaultTimeoutMs,
        })
    } catch (error) {
        return { ok: false, defect: inputDefect(error) }
    }
    if (validated instanceof InputValidationFailure) return { ok: false, failure: inputFailure(validated.detail) }
    const timeout = validated.timeoutMs!
    const bytes = Buffer.byteLength(request.body?.json ?? "")
    const uploadBytes = request.body?.files.reduce((sum, file) => sum + file.size, 0) ?? 0
    const oversized = oversizedFailure(bytes, uploadBytes, {
        queuedJsonMaxBytes: runtime.settings.queuedJsonMaxBytes,
        uploadMaxBytes,
        uploadOption: runtime.uploadMaxBytesOption,
    })
    if (oversized) return { ok: false, failure: oversized }
    if (uploadBytes > uploadMaxBytes - runtime.uploadBytes) {
        runtime.busy("uploads")
        return { ok: false, failure: new RestFailure({ reason: "busy", outcome: "notDispatched" }) }
    }
    // Check JSON/count admission before allocating binary snapshots, then reserve before any wait
    if (!runtime.admission.hasRoom(bytes)) {
        runtime.busy("queue")
        return { ok: false, failure: new RestFailure({ reason: "busy", outcome: "notDispatched" }) }
    }
    runtime.uploadBytes += uploadBytes
    try {
        if (request.body) {
            request.body.files = request.body.files.map((file) => ({
                ...file,
                source:
                    file.source.kind === "bytes"
                        ? { kind: "bytes" as const, data: new Uint8Array(file.source.data) }
                        : file.source,
            }))
            request.sources = request.body.files.map((file) => new AttachmentTransferSource(file))
        }
    } catch {
        // allow-silent: An unreadable caller source becomes the typed input failure returned below
        runtime.uploadBytes -= uploadBytes
        return {
            ok: false,
            failure: localInputFailure(
                "attachments[].data",
                "type",
                "Attachment byte data must stay readable until the operation has copied it",
            ),
        }
    }
    return { ok: true, timeout, bytes, uploadBytes }
}

function finishExecution<M extends MessageCore, A>(params: {
    readonly runtime: RestRuntime<M>
    readonly request: Request<A>
    readonly progress: { readonly outcome: Outcome }
    readonly deletionGuard: CacheRequest | undefined
    readonly resourceGuard: ResourceGuard | undefined
    readonly channelGuard: ChannelCacheGuard | undefined
    readonly uploadBytes: number
    readonly operation: Deferred.Deferred<void>
}) {
    const { runtime, request, progress, deletionGuard, resourceGuard, channelGuard, uploadBytes, operation } = params
    if (request.deleteIds && progress.outcome !== "notDispatched")
        runtime.cache?.deleteMany(request.channel, request.deleteIds)
    if (deletionGuard) runtime.cache!.end(deletionGuard)
    if (resourceGuard)
        runtime.resources!.end(
            resourceGuard,
            request.moderation ? progress.outcome !== "notDispatched" : progress.outcome === "unknown",
        )
    if (request.deleteAuthorId && progress.outcome !== "notDispatched")
        runtime.cache?.deleteAuthor(request.deleteAuthorId)
    // A read begun after deletion dispatch can still observe pre-deletion data, so clear again at completion
    if (request.invalidateMessages && progress.outcome !== "notDispatched") runtime.cache?.gap()
    // A rejected multi-entry reorder can have applied earlier entries before its failure
    if (channelGuard) runtime.channels!.end(channelGuard, progress.outcome !== "notDispatched")
    if (
        request.channelCache?.mutation &&
        request.method === "DELETE" &&
        request.bucket === "channel:delete" &&
        progress.outcome === "unknown"
    )
        runtime.cache?.deleteChannel(request.channel)
    if (request.body) request.body.files.length = 0
    runtime.uploadBytes -= uploadBytes
    runtime.operations.delete(operation)
    Deferred.doneUnsafe(operation, Effect.void)
}

export interface ExecuteRestRequestOptions<M extends MessageCore, A> {
    readonly runtime: RestRuntime<M>
    readonly uploadMaxBytes: number
    readonly token: Redacted.Redacted<string>
    readonly request: Request<A>
    readonly options: RequestOptions | undefined
    readonly optionKeys: readonly string[]
    readonly stringifyPayload: (payload: { attachments: Record<string, unknown>[] }) => string
}

/** Only the outer exit sees the deadline failure instead of the interruption it sent to the active attempt */
function operationOutcome(
    exit: Exit.Exit<unknown, RestFailure | ClientClosedError>,
): RestOperationObservation["outcome"] {
    if (Exit.isSuccess(exit)) return "success"
    if (Cause.hasInterrupts(exit.cause)) return "cancelled"
    const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error
    if (failure instanceof ClientClosedError) return "cancelled"
    if (failure === undefined) return "unknown"
    return failure.reason === "timeout" ? "timeout" : failure.outcome
}

/**
 * Validate the options and deadline, reserve upload bytes, register cache guards and run one REST request through
 * discovery, preparation, exchange and guaranteed cleanup
 */
export function executeRestRequest<M extends MessageCore, A>(
    params: ExecuteRestRequestOptions<M, A>,
): Effect.Effect<A, RestFailure | ClientClosedError> {
    const { runtime, uploadMaxBytes, token, options, optionKeys, stringifyPayload } = params
    let request = params.request
    return Effect.uninterruptibleMask((restore): Effect.Effect<A, RestFailure | ClientClosedError> => {
        const prepared = reserveExecution({ runtime, uploadMaxBytes, request, options, optionKeys })
        if (!prepared.ok)
            return "defect" in prepared ? Effect.failCause(prepared.defect) : Effect.fail(prepared.failure)
        const { timeout, bytes, uploadBytes } = prepared
        const deadline = runtime.logical.now() + timeout
        const generation = runtime.cache?.generation ?? 0
        const progress: OperationProgress = { outcome: "notDispatched" }
        const deletionGuard = request.deleteIds && runtime.cache?.begin(request.channel, undefined, true, generation)
        // Register before discovery and queue/rate waits so events, writes and gaps invalidate the whole operation
        const resourceGuard = request.resourceCache && runtime.resources?.begin(request.resourceCache)
        if (resourceGuard) request = { ...request, resourceGuard }
        const channelGuard = request.channelCache && runtime.channels?.begin(request.channelCache)
        if (channelGuard) request = { ...request, channelGuard }
        const operation = Deferred.makeUnsafe<void>()
        runtime.operations.add(operation)
        return restore(
            Effect.gen(function* () {
                const resolved = runtime.instance
                const instance =
                    resolved ??
                    (yield* runtime.admission
                        .withSlot(
                            // Discovery is not an API request, so a global pause, such as one another child learned,
                            // cannot hold it past the operation's deadline
                            { route: "discovery", bytes, rateLimited: false },
                            () => runtime.resolveInstance(),
                        )
                        .pipe(mapFailureCause(discoveryFailures, instanceFailure)))
                if (!resolved) runtime.instance = instance
                request = { ...request, instance }
                if (request.directMessageUser !== undefined) {
                    const channel = yield* openDirectMessageChannel({
                        runtime,
                        token,
                        recipientId: request.directMessageUser,
                        instance,
                        generation,
                        deadline,
                        retainedBytes: bytes,
                    })
                    request = {
                        ...request,
                        channel: channel.id,
                        path: `/channels/${channel.id}/messages`,
                        decode: (response, _instance, signal) =>
                            request.decodeDirectMessage!(response, channel.id, signal),
                    }
                }
                let bodyBytes: number | undefined = bytes
                if (request.body?.files.length && !request.webhookId && !request.inlineAttachments) {
                    const uploadMode = yield* prepareUploads({
                        runtime,
                        token,
                        body: request.body,
                        sources: request.sources ?? [],
                        channel: request.channel,
                        instance,
                        progress,
                        generation,
                        deadline,
                        stringifyPayload,
                    })
                    // prepareUploads rewrites request.body.json, so exchange recomputes the new length
                    bodyBytes = undefined
                    if (uploadMode === "inline") request = { ...request, inlineAttachments: true }
                }
                return yield* runExchange(runtime, token, { request, progress, generation, deadline, bodyBytes })
            }).pipe(
                // Admission and the attempt close without knowing how far the request got, so the progress decides:
                // Queued is notDispatched, waiting out a 429 is rejected and in flight is unknown
                mapFailureCause(restFailures, (error) =>
                    error instanceof ClientClosedError && error.outcome === undefined
                        ? new ClientClosedError({ outcome: progress.outcome, read: isReadRequest(request) })
                        : error,
                ),
                withDeadline(timeout, () => new RestFailure({ reason: "timeout", outcome: progress.outcome })),
                Effect.provideService(Clock.Clock, runtime.logical.clock),
            ),
        ).pipe(
            Effect.ensuring(
                Effect.promise(() =>
                    completeCleanup((request.sources ?? []).map((source) => () => source.close())),
                ).pipe(
                    Effect.ensuring(
                        Effect.sync(() =>
                            finishExecution({
                                runtime,
                                request,
                                progress,
                                deletionGuard,
                                resourceGuard,
                                channelGuard,
                                uploadBytes,
                                operation,
                            }),
                        ),
                    ),
                ),
            ),
        )
    }).pipe(
        // A read that failed after dispatch cannot have changed remote state, so its unknown outcome stays retryable.
        // A rate limit or Fluxer's busy upload slots answer after the operation read a caller's stream, inline or
        // through a presigned upload, cannot be repeated with that stream. Mark both in place: The failure's Cause, including any cleanup defects beside
        // it, stays unchanged
        Effect.onExit((exit) =>
            Effect.sync(() => {
                if (request.recording) request.recording.outcome ??= operationOutcome(exit)
                if (observing(runtime.logging))
                    emitObservation(runtime.logging, {
                        type: "restOperation",
                        method: request.method,
                        // Arbitrary caller paths can carry names that look like static route segments
                        route: request.callerDescribed ? "/:custom" : routeTemplate(request.path, request.webhookId),
                        outcome: operationOutcome(exit),
                    })
                if (Exit.isSuccess(exit)) return
                const read = isReadRequest(request)
                const streamRead = request.sources?.some((source) => source.streamRead) === true
                for (const reason of exit.cause.reasons)
                    if (reason._tag === "Fail" && reason.error instanceof RestFailure) {
                        if (read) reason.error.read = true
                        if (streamRead && (reason.error.reason === "rateLimit" || reason.error.uploadSlotsBusy))
                            reason.error.streamUsed = true
                    }
            }),
        ),
    )
}
