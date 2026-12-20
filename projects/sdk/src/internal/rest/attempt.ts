/**
 * One REST attempt: Send a scheduled request through the HTTP transport, classify the response, decode it and record
 * cache effects, then release every resource the attempt acquired.
 * Invariant: An attempt registers its abort controller and message-cache guard only after caller-owned sources open,
 * always awaits response-body and transfer cleanup, and reports cleanup failures without replacing the operation result.
 * Cancellation or a lost response after dispatch cannot establish non-delivery or rollback.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import * as Cause from "effect/Cause"
import type * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import type * as Fiber from "effect/Fiber"
import * as Random from "effect/Random"
import * as Redacted from "effect/Redacted"
import { ClientClosedError } from "#sdk/errors"
import { apiErrorHint, rejectedWebhookToken, routeAction, type ApiErrorDetail } from "#sdk/api-errors"
import type { MessageCore } from "#sdk/messages"
import type { RateLimitReport } from "#sdk/rate-limit-coordinator"
import type { EncodedBody } from "../attachments.js"
import { attemptRecord, type AttemptRecord } from "../attempt-record.js"
import { auditHeader } from "../audit.js"
import type { CacheRequest } from "../cache.js"
import type { ChannelCacheGuard, ChannelCacheRequest } from "../channel-cache.js"
import { TransportError } from "../effect-failures.js"
import type { ResourceGuard, ResourceRequest } from "../guild-cache.js"
import type { InstanceEndpointContext } from "../instance.js"
import type { LogicalTimer } from "../logical-scheduler.js"
import { metrics } from "../metrics.js"
import { emitObservation, observing } from "../observer.js"
import type { LogInput } from "../logging.js"
import { fiberRejectionScope } from "../rejection-scope.js"
import { multipart } from "../multipart.js"
import { coordinatorRouteParameters, routeTemplate, type RateRoute } from "../rate-limits.js"
import { readBoundedText, ResponseJsonCleanupError } from "../response-json.js"
import {
    AttachmentTransferCleanupError,
    AttachmentTransferSource,
    AttachmentTransferVerificationCleanupError,
    completeCleanup,
} from "../transfer-source.js"
import type { UserCacheGuard } from "../user-cache.js"
import type { AdmissionRelease } from "./admission.js"
import { classifyResponse, RestFailure, type Outcome, type RateLimitDetails, type RateLimitPause } from "./classify.js"
import type { RestRuntime } from "./owner.js"

/** Whether the request only reads remote state, which makes its failures retryable and its closure a read */
export function isReadRequest(request: { readonly method: string; readonly read?: true }): boolean {
    return request.method === "GET" || request.read === true
}

/**
 * Whether transport failures and HTTP 500, 502, 503 and 504 answers may send the request again: A GET, or a POST that
 * only reads and is safe to repeat. A read POST without retryRead, such as a member search that may queue indexing,
 * retries only a confirmed rate limit, as writes do
 */
export function retriesAsRead(request: { readonly method: string; readonly retryRead?: true }): boolean {
    return request.method === "GET" || request.retryRead === true
}

/**
 * One REST request as the owner schedules it: Routing, cache coordination, upload handling and decoding.
 * The owner fills instance, sources and the cache guards before the first attempt
 */
export type Request<A> = {
    /** Last recorded attempt awaiting the operation's final outcome, only for the in-memory transport */
    recording?: AttemptRecord
    method: "POST" | "GET" | "PATCH" | "DELETE" | "PUT"
    /** Major resource for route grouping and message-cache ownership: A channel or guild ID, or a fixed label such as "application" */
    channel: string
    /** Path after /v1, including any query string. Empty for a signed upload PUT */
    path: string
    /** Log-safe route template, when the owner builds a stricter one than routeTemplate for a caller-supplied path */
    template?: string
    /** JSON text and attachment files. The owner snapshots byte files before any wait */
    body: EncodedBody | undefined
    /** Required success status. Another 2xx status is a response failure */
    status?: number
    /** Accept HTTP 304 Not Modified as a successful conditional read alongside status */
    allowNotModified?: true
    /** Conditional If-None-Match header value */
    ifNoneMatch?: string
    /** Decode an accepted response. A thrown RestFailure keeps its reason, other throws become response failures */
    decode: (response: Response, instance: InstanceEndpointContext, signal: AbortSignal) => Promise<A>
    /** Rate-limit group that separates routes sharing a major resource, such as "history" or "pins" */
    bucket?: string
    /** A false value skips message-cache coordination for requests that never read or change cached messages */
    cache?: false
    /** A POST that only reads, such as a search, so its failures count as reads like those of a GET */
    read?: true
    /** A read POST that is safe to send again, so its transient failures retry as a GET's do */
    retryRead?: true
    /** Explicit message mutation for methods such as POST that do not otherwise imply one to the cache guard */
    messageMutation?: true
    /** Message ID the request reads or changes, used by the message-cache guard and deletion */
    target?: string
    /** Record a successful value in the message cache under the attempt's guard */
    observe?: (value: A, guard: CacheRequest) => void
    /** Message IDs a bulk deletion removes from the message cache once dispatched */
    deleteIds?: readonly string[]
    /** Author whose cached messages are removed once the request is dispatched */
    deleteAuthorId?: string
    /** Clear the message cache when the request is sent and again after it completes, because it can delete any message */
    invalidateMessages?: true
    /** A moderation request invalidates its guarded resources once dispatched, not only when its outcome is unknown */
    moderation?: true
    /** X-Audit-Log-Reason header value */
    auditReason?: string
    /** X-Fluxer-Features capabilities required by one provider-gated route */
    features?: readonly string[]
    /** Guild-cache resources this request reads or changes, registered as a guard before any wait */
    resourceCache?: ResourceRequest
    /** The registered guild-cache guard, set by the owner */
    resourceGuard?: ResourceGuard
    /** Channel-cache resources this request reads or changes, registered as a guard before any wait */
    channelCache?: ChannelCacheRequest
    /** The registered channel-cache guard, set by the owner */
    channelGuard?: ChannelCacheGuard
    /** The registered user-cache guard, used to evict targeted entries on HTTP 404 */
    userGuard?: UserCacheGuard
    /** Webhook ID for token-authenticated webhook routes, which carry the token in the path instead of a header */
    webhookId?: string
    /** Recipient of a direct message. The owner opens the conversation first, then sends to its channel */
    directMessageUser?: string
    /** Decoder used once the direct-message channel is known */
    decodeDirectMessage?: (response: Response, channel: string, signal: AbortSignal) => Promise<A>
    /** A preparation step, such as opening a DM or planning uploads, that never marks the operation dispatched or rejected */
    preparation?: boolean
    /** The resolved instance, set by the owner before the first attempt */
    instance?: InstanceEndpointContext
    /** Transfer sources for the body's files, created by the owner */
    sources?: readonly AttachmentTransferSource[]
    /** Send files inline as multipart because presigned uploads are unavailable */
    inlineAttachments?: true
    /** A client.rest.request route, which has no expected response shape, so an unusable response is not logged */
    callerDescribed?: true
    /** Successful value for Fluxer's temporarily-disabled-feature rejection */
    featureDisabled?: () => A
    /** Signed upload of one part of a source to external storage, sent without SDK credentials */
    put?: {
        url: string
        source: AttachmentTransferSource
        offset: number
        size: number
        contentType?: string
    }
}

/** Everything one attempt needs from its operation */
export interface AttemptContext<A, M extends MessageCore = MessageCore> {
    readonly runtime: RestRuntime<M>
    readonly token: Redacted.Redacted<string>
    readonly request: Request<A>
    readonly route: RateRoute
    /** The operation's outcome, shared across its attempts and preparation steps */
    readonly progress: { outcome: Outcome }
    /** Message-cache generation at operation start, so a later gap stops this operation's cache writes */
    readonly generation: number
    /** Fiber whose context carries the caller's logger, tracing and metrics services */
    readonly fiber: Fiber.Fiber<unknown, unknown>
    /** Zero-based attempt number, reported in logs and spans */
    readonly retryCount: number
    /** Monotonic per-client request identifier correlating attempts, retries, rate limits and payloads */
    readonly requestId?: number | undefined
    /** Release function of this attempt's admission, which identifies it to the client's rate-limit recovery */
    readonly admission?: AdmissionRelease
    /** Milliseconds this attempt waited in admission or rate-limit queues before sending */
    readonly queuedMs?: number | undefined
}

/** A decoded value, or a confirmed rate limit that the operation waits out before sending again */
export type AttemptResult<A> =
    | { readonly kind: "success"; readonly value: A }
    | {
          readonly kind: "retry"
          readonly retry: number
          readonly global: boolean
          readonly pause: RateLimitPause
          readonly bucket: string
          readonly apiError: ApiErrorDetail | null
          readonly providerCode: string | undefined
          readonly details: RateLimitDetails
      }

/** Parse a payload for unsafe debugging, keeping text that is not JSON */
function parsedPayload(text: string): unknown {
    try {
        return JSON.parse(text) as unknown
    } catch {
        // allow-silent: Non-JSON bodies are logged as their text instead
        return text
    }
}

/** Bytes of a response body that unsafe payload logging reads before cancelling its copy */
const payloadReadLimit = 65_536

/** Read at most payloadReadLimit bytes from a copy of the response, then cancel the copy so the rest is never held */
async function payloadText(response: Response): Promise<{ readonly text: string; readonly truncated: boolean }> {
    const read = await readBoundedText(response.clone(), {
        maxBytes: payloadReadLimit,
        fatal: false,
        truncate: true,
        ignoreCleanupErrors: true,
    })
    return read.kind === "ok" ? { text: read.text, truncated: read.truncated } : { text: "", truncated: false }
}

/** Resources one attempt holds until its release step */
interface AttemptState {
    readonly controller: AbortController
    settled: Promise<void>
    response: Response | undefined
    readonly guard: CacheRequest | undefined
    success: boolean
    readonly upload: ReturnType<typeof multipart> | ReturnType<AttachmentTransferSource["open"]> | undefined
    readonly putUpload: ReturnType<AttachmentTransferSource["open"]> | undefined
    readonly multipartHeaders: Record<string, string> | undefined
    readonly cleanupDefects: unknown[]
    /** Milliseconds from sending the request until its response headers or failure, set when that step ends */
    requestMs?: number | undefined
}

function requestUrl(context: Pick<AttemptContext<unknown>, "request" | "token">): string {
    const { request, token } = context
    return (
        request.put?.url ??
        `${request.instance!.apiPublic}/v1${request.webhookId ? `/webhooks/${request.webhookId}/${encodeURIComponent(Redacted.value(token))}` : ""}${request.path}`
    )
}

function requestHeaders(
    context: Pick<AttemptContext<unknown>, "request" | "token">,
    state: AttemptState,
): Record<string, string> {
    const { request, token } = context
    if (request.put)
        return {
            "Content-Length": String(request.put.size),
            ...(request.put.contentType ? { "Content-Type": request.put.contentType } : {}),
        }
    return {
        ...(request.webhookId ? {} : { Authorization: `Bot ${Redacted.value(token)}` }),
        ...(request.auditReason === undefined ? {} : { "X-Audit-Log-Reason": auditHeader(request.auditReason) }),
        ...(request.ifNoneMatch === undefined ? {} : { "If-None-Match": request.ifNoneMatch }),
        ...(request.features === undefined ? {} : { "X-Fluxer-Features": request.features.join(",") }),
        ...(state.multipartHeaders
            ? state.multipartHeaders
            : request.body === undefined
              ? {}
              : { "Content-Type": "application/json" }),
    }
}

/** Parse a non-negative integer rate-limit response header */
function parseHeaderInt(response: Response, name: string): number | undefined {
    const text = response.headers.get(name)?.trim()
    if (text === undefined || !/^\d{1,15}$/.test(text)) return undefined
    const parsed = Number(text)
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined
}

/** Parse a non-negative seconds rate-limit response header into milliseconds */
function parseHeaderSecondsMs(response: Response, name: string): number | undefined {
    const text = response.headers.get(name)?.trim()
    if (text === undefined || !/^(?=.{1,32}$)\d+(?:\.\d+)?$/.test(text)) return undefined
    const parsed = Number(text) * 1_000
    return Number.isFinite(parsed) && parsed >= 0 ? Math.ceil(parsed) : undefined
}

/** Report observed rate-limit headers and 429 waits fire-and-forget under the client's coordinator timeout */
function reportToCoordinator<M extends MessageCore>(
    runtime: RestRuntime<M>,
    request: Pick<Request<unknown>, "method">,
    route: RateRoute,
    template: string,
    response: Response,
    context: Context.Context<never>,
    retry?: { readonly retryAfterMs: number; readonly global: boolean },
): void {
    const coordinator = runtime.settings.rateLimitCoordinator
    if (coordinator === undefined || runtime.closed) return
    const rawBucket = response.headers.get("x-ratelimit-bucket")?.trim()
    const bucket = rawBucket !== undefined && /^[a-zA-Z0-9_-]{1,128}$/.test(rawBucket) ? rawBucket : undefined
    const limit = parseHeaderInt(response, "x-ratelimit-limit")
    const remaining = parseHeaderInt(response, "x-ratelimit-remaining")
    const resetAfterMs = parseHeaderSecondsMs(response, "x-ratelimit-reset-after")
    const observation: RateLimitReport = {
        method: request.method,
        routeKey: route.key,
        routeTemplate: template,
        provisionalBucket: route.provisional,
        parameters: coordinatorRouteParameters(route.parameters),
        status: response.status,
        ...(bucket === undefined ? {} : { bucket }),
        ...(limit === undefined ? {} : { limit }),
        ...(remaining === undefined ? {} : { remaining }),
        ...(resetAfterMs === undefined ? {} : { resetAfterMs }),
        ...(retry === undefined ? {} : { retryAfterMs: retry.retryAfterMs, global: retry.global }),
    }
    const controller = new AbortController()
    runtime.controllers.add(controller)
    let finished = false
    let timedOut = false
    let timer: LogicalTimer | undefined
    const cleanup = () => {
        if (finished) return
        finished = true
        runtime.logical.clear(timer)
        timer = undefined
        runtime.controllers.delete(controller)
    }
    controller.signal.addEventListener("abort", cleanup, { once: true })
    const timeoutMs = runtime.settings.coordinatorTimeoutMs ?? 250
    timer = runtime.logical.set(
        () => {
            timedOut = true
            controller.abort()
            runtime.coordinatorUnavailable(
                new Error(`The rate-limit coordinator report did not finish within ${timeoutMs} ms`),
                context,
            )
        },
        timeoutMs,
        "REST rate-limit coordinator report",
    )
    try {
        void Promise.resolve(coordinator.report(observation, controller.signal)).then(
            () => {
                controller.signal.removeEventListener("abort", cleanup)
                cleanup()
            },
            (error) => {
                controller.signal.removeEventListener("abort", cleanup)
                cleanup()
                if (!timedOut && !runtime.closed) runtime.coordinatorUnavailable(error, context)
            },
        )
    } catch (error) {
        controller.signal.removeEventListener("abort", cleanup)
        cleanup()
        if (!runtime.closed) runtime.coordinatorUnavailable(error, context)
    }
}

/** Send one request, classify and decode its response and apply cache effects */
export function runAttempt<A, M extends MessageCore>(
    context: AttemptContext<A, M>,
): Effect.Effect<AttemptResult<A>, RestFailure | ClientClosedError> {
    const { runtime, request, route, progress, generation, fiber, retryCount, requestId, queuedMs } = context
    const rateAttempt = runtime.admission.rates.begin(route)
    const template =
        request.template ?? routeTemplate(request.put ? "/attachments/upload" : request.path, request.webhookId)
    const failure = (error: unknown, state?: { cleanupDefects: unknown[] }): RestFailure | ClientClosedError => {
        if (error instanceof AttachmentTransferCleanupError) throw error
        if (error instanceof AttachmentTransferVerificationCleanupError) {
            state?.cleanupDefects.push(error.cleanup)
            return new RestFailure({ reason: "network", outcome: progress.outcome })
        }
        if (error instanceof ResponseJsonCleanupError) {
            state?.cleanupDefects.push(error.cause)
            return new RestFailure({ reason: "response", outcome: progress.outcome, status: error.status })
        }
        return runtime.closed
            ? new ClientClosedError()
            : error instanceof RestFailure || error instanceof ClientClosedError
              ? error
              : // A connection lost while the response body arrives is a network failure that an eligible read may retry
                error instanceof TransportError
                ? new RestFailure({ reason: "network", outcome: progress.outcome, retryableRead: true, cause: error })
                : new RestFailure({ reason: "network", outcome: progress.outcome })
    }
    const send = (state: AttemptState) =>
        Effect.suspend(() => {
            const startedAt = runtime.logical.now()
            return Effect.tryPromise({
                try: () => {
                    if (runtime.closed) throw new ClientClosedError()
                    if (!request.preparation) {
                        progress.outcome = "unknown"
                        if (request.invalidateMessages) runtime.cache?.gap()
                    }
                    if (request.body && !request.put && runtime.logging?.unsafePayloads("rest")) {
                        runtime.logging.payload(
                            "rest",
                            "rest.payloadSent",
                            `${request.method} ${template} request body`,
                            parsedPayload(request.body.json),
                            { ...(requestId === undefined ? {} : { requestId }), route: template },
                        )
                    }
                    const work = runtime
                        .http(requestUrl(context as Pick<AttemptContext<unknown>, "request" | "token">), {
                            method: request.method,
                            redirect: "error",
                            signal: state.controller.signal,
                            headers: requestHeaders(
                                context as Pick<AttemptContext<unknown>, "request" | "token">,
                                state,
                            ),
                            ...(state.upload
                                ? { body: state.upload.body }
                                : request.body
                                  ? { body: request.body.json }
                                  : {}),
                            ...(state.upload === undefined ? {} : { duplex: "half" }),
                        } as RequestInit)
                        .then((response) => {
                            state.response = response
                            return response
                        })
                        .catch((error) => {
                            if (
                                error instanceof AttachmentTransferCleanupError ||
                                error instanceof AttachmentTransferVerificationCleanupError
                            )
                                throw error
                            throw new RestFailure({
                                reason: "network",
                                outcome: progress.outcome,
                                retryableRead: true,
                                cause: new TransportError(error),
                            })
                        })
                    // allow-silent: The work promise itself is returned and its rejection observed by the caller, so this only records settlement
                    state.settled = work.then(
                        () => undefined,
                        () => undefined,
                    )
                    return work
                },
                catch: (error) => failure(error, state),
            }).pipe(
                Effect.onExit(() =>
                    Effect.sync(() => {
                        const durationMs = Math.round(runtime.logical.now() - startedAt)
                        state.requestMs = durationMs
                        metrics.rest(template, state.response?.status ?? null, durationMs, fiber.context)
                        if (!observing(runtime.logging)) return
                        const response = state.response
                        const headroom = response !== undefined && request.put === undefined
                        const remaining = headroom ? parseHeaderInt(response, "x-ratelimit-remaining") : undefined
                        const limit = headroom ? parseHeaderInt(response, "x-ratelimit-limit") : undefined
                        const resetAfterMs = headroom
                            ? parseHeaderSecondsMs(response, "x-ratelimit-reset-after")
                            : undefined
                        emitObservation(runtime.logging, {
                            type: "rest",
                            method: request.method,
                            route: template,
                            status: response?.status ?? null,
                            durationMs,
                            attempt: retryCount + 1,
                            ...(queuedMs === undefined ? {} : { queuedMs }),
                            ...(remaining === undefined ? {} : { remaining }),
                            ...(limit === undefined ? {} : { limit }),
                            ...(resetAfterMs === undefined ? {} : { resetAfterMs }),
                        })
                    }),
                ),
                Effect.withSpan("fluxerly.rest.request", {
                    attributes: {
                        "http.request.method": request.method,
                        "fluxerly.route": template,
                        "fluxerly.attempt": retryCount + 1,
                    },
                }),
            )
        })
    /** The guild or channel a request targets, for rejection records. IDs are safe to log, unlike other path segments */
    const rejectionTarget = () => {
        const match = /^\/(channels|guilds)\/(\d{1,20})(?:[/?]|$)/.exec(request.path)
        if (match === null) return { text: "", fields: {} }
        const channel = match[1] === "channels"
        return {
            text: ` for ${channel ? "channel" : "community"} ${match[2]}`,
            // A handler failure that claims the record copies this ID, so the failure still names its target
            fields: channel ? { channelId: match[2] } : { guildId: match[2] },
        }
    }
    /** The record of a rejected token or permission */
    const rejectedRecord = (rejection: RestFailure, status: number, apiError: string | undefined): LogInput => {
        const target = rejectionTarget()
        // Token-authenticated webhook routes send the webhook token, not the bot token
        const hint = apiErrorHint(
            rejection.apiError,
            status,
            request.webhookId === undefined ? "bot" : "webhook",
            routeAction(template, request.method),
        )
        return {
            level: "warn",
            category: "rest",
            code: "rest.rejected",
            message: `${request.method} ${template} was rejected${target.text}: ${
                rejection.apiError?.explanation ??
                (apiError === undefined
                    ? "Fluxer refused the request"
                    : `Fluxer returned ${apiError}, a code this SDK version does not describe yet`)
            } (${rejection.apiError === null || apiError === undefined ? "" : `${apiError}, `}HTTP ${status})`,
            ...(requestId === undefined ? {} : { requestId }),
            route: template,
            status,
            hint,
            fields: {
                method: request.method,
                apiError,
                ...target.fields,
                hint,
            },
        }
    }
    /** The REST failure an attempt ended with, if it ended with one */
    const restFailureOf = (exit: Exit.Exit<unknown, unknown>) => {
        const failed = Exit.isFailure(exit) ? exit.cause.reasons.find((reason) => reason._tag === "Fail") : undefined
        return failed?._tag === "Fail" && failed.error instanceof RestFailure ? failed.error : undefined
    }
    /**
     * The sanitized Fluxer code, recognized or not, so even Debug output names the rejection. A 429 that is
     * waited out succeeds with a retry result, which carries the code of the limit Fluxer applied
     */
    const apiErrorOf = (rejection: RestFailure | undefined, exit: Exit.Exit<unknown, unknown>) => {
        const retry =
            Exit.isSuccess(exit) && (exit.value as { kind?: unknown } | undefined)?.kind === "retry"
                ? (exit.value as { apiError?: { providerCode?: string }; providerCode?: string })
                : undefined
        const retried = retry?.apiError?.providerCode ?? retry?.providerCode
        return rejection?.apiError?.providerCode ?? rejection?.providerCode ?? retried ?? undefined
    }
    /**
     * Whether a failure is a rejected token or permission. A webhook token request refused with UNKNOWN_WEBHOOK has a
     * rejected token too. Signed upload destinations are external storage and never report Fluxer permissions
     */
    const isRejection = (rejection: RestFailure, status: number) =>
        (status === 401 ||
            status === 403 ||
            (status === 404 && request.webhookId !== undefined && rejectedWebhookToken(rejection.apiError))) &&
        request.put === undefined
    /** What became of a request, for its Debug record */
    const outcomeText = (status: number | null, exit: Exit.Exit<unknown, unknown>) =>
        status !== null
            ? `returned ${status}`
            : Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)
              ? "was cancelled"
              : "failed before a response"
    /** Log one attempt after its response was classified. The duration covers the request until response headers */
    const logRequest = (state: AttemptState, exit: Exit.Exit<unknown, unknown>) =>
        Effect.sync(() => {
            const durationMs = state.requestMs ?? 0
            const status = state.response?.status ?? null
            const rejection = restFailureOf(exit)
            const recording = attemptRecord(state.controller.signal)
            if (recording) {
                // Retries and preparation requests have their own results. Only the last attempt should inherit
                // the operation's final status after deadline handling and resource cleanup
                if (request.recording && !request.recording.outcome) request.recording.outcome = "unknown"
                if (status === 429 || (request.preparation && status !== null && status >= 400 && status < 500))
                    recording.outcome = "rejected"
                else if (request.preparation) recording.outcome = Exit.isSuccess(exit) ? "success" : "unknown"
                request.recording = recording
            }
            const apiError = apiErrorOf(rejection, exit)
            // A rejected token or permission persists until someone changes the configuration, so it is logged
            // even when the application handles the Result, and logging.dedupe limits repeats. Inside a handler the
            // record waits in the invocation's rejection scope, so a handler failure that reports it is logged only once
            if (
                runtime.logging !== undefined &&
                rejection !== undefined &&
                status !== null &&
                isRejection(rejection, status)
            ) {
                const rejected = rejectedRecord(rejection, status, apiError)
                if (!fiberRejectionScope(fiber.context)?.hold(runtime.logging, rejected, fiber.context, rejection))
                    runtime.logging.log(rejected, fiber.context)
            }
            if (!runtime.logging?.enabled("debug", "rest")) return
            runtime.logging.log(
                {
                    level: "debug",
                    category: "rest",
                    code: "rest.request",
                    message: `${request.method} ${template} ${outcomeText(status, exit)} in ${durationMs} ms`,
                    ...(requestId === undefined ? {} : { requestId }),
                    route: template,
                    ...(status === null ? {} : { status }),
                    durationMs,
                    attempt: retryCount + 1,
                    fields: { method: request.method, apiError },
                },
                fiber.context,
            )
        })
    // The jitter of a grown client pause comes from the Effect Random service, so test services can fix it. Only a 429
    // draws a value. Observe rate-limit headers synchronously before yielding to Random.next so bucket pauses record at
    // the earliest possible tick
    const receive = (state: AttemptState, response: Response) =>
        Effect.suspend(() => {
            const bucket = request.put
                ? route.key
                : runtime.admission.rates.observe(rateAttempt, response, runtime.logical.now())
            return Effect.flatMap(response.status === 429 ? Random.next : Effect.succeed(0), (jitter) =>
                Effect.tryPromise({
                    try: () => {
                        const work = (async (): Promise<AttemptResult<A>> => {
                            let classified: Awaited<ReturnType<typeof classifyResponse>>
                            try {
                                classified = await classifyResponse(response, {
                                    method: request.method,
                                    retriesAsRead: retriesAsRead(request),
                                    upload: request.put !== undefined,
                                    multipart: state.putUpload === undefined && state.upload !== undefined,
                                    preparation: request.preparation === true,
                                    hasFeatureFallback: request.featureDisabled !== undefined,
                                    allowNotModified: request.allowNotModified === true,
                                    progress,
                                    signal: state.controller.signal,
                                    cleanupDefects: state.cleanupDefects,
                                    now: () => runtime.logical.now(),
                                    pauseGlobal: (until) => runtime.admission.pauseGlobal(until),
                                    pauseClient: (until) =>
                                        runtime.admission.pauseClient(until, jitter, context.admission),
                                    responded: () => runtime.admission.responded(context.admission),
                                    pauseBucket: (until) =>
                                        runtime.admission.rates.pause(
                                            bucket,
                                            until,
                                            runtime.logical.now(),
                                            rateAttempt.sequence,
                                        ),
                                    notFound: () => {
                                        if (state.guard) runtime.cache!.missing(state.guard)
                                        if (request.resourceGuard) runtime.resources!.missing(request.resourceGuard)
                                        if (request.channelGuard) runtime.channels!.missing(request.channelGuard)
                                        if (request.userGuard) runtime.users?.missing(request.userGuard)
                                    },
                                })
                            } catch (error) {
                                if (request.put === undefined) {
                                    reportToCoordinator(runtime, request, route, template, response, fiber.context)
                                }
                                throw error
                            }
                            if (request.put === undefined) {
                                reportToCoordinator(
                                    runtime,
                                    request,
                                    route,
                                    template,
                                    response,
                                    fiber.context,
                                    classified.kind === "retry"
                                        ? { retryAfterMs: classified.retry, global: classified.global }
                                        : undefined,
                                )
                            }
                            if (classified.kind === "retry") return { ...classified, bucket }
                            if (classified.kind === "featureDisabled")
                                return { kind: "success", value: request.featureDisabled!() }
                            if (
                                request.status !== undefined &&
                                response.status !== request.status &&
                                !(request.allowNotModified === true && response.status === 304)
                            )
                                throw new RestFailure({
                                    reason: "response",
                                    outcome: progress.outcome,
                                    status: response.status,
                                    responseField: "status",
                                })
                            if (runtime.logging?.unsafePayloads("rest")) {
                                // Unsafe debugging reads a copy, so decoding keeps its own bounded stream
                                void payloadText(response).then(
                                    ({ text, truncated }) =>
                                        runtime.logging?.payload(
                                            "rest",
                                            "rest.payloadReceived",
                                            `${request.method} ${template} response body${truncated ? `, first ${payloadReadLimit} bytes` : ""}`,
                                            truncated ? text : parsedPayload(text),
                                            {
                                                ...(requestId === undefined ? {} : { requestId }),
                                                route: template,
                                                status: response.status,
                                                fields: { truncated },
                                            },
                                        ),
                                    // allow-silent: A failed read of the logging copy leaves decoding to report the body
                                    () => undefined,
                                )
                            }
                            const value = await request.decode(response, request.instance!, state.controller.signal)
                            return { kind: "success", value }
                        })()
                        // allow-silent: The work promise itself is returned and its rejection observed by the caller, so this only records settlement
                        state.settled = work.then(
                            () => undefined,
                            () => undefined,
                        )
                        return work
                    },
                    catch: (error) => failure(error, state),
                }),
            )
        })
    return Effect.acquireUseRelease(
        Effect.sync((): AttemptState => {
            // Opening a caller-owned source can throw before it is consumed. Do that
            // before registering client-owned controller or cache state, whose release
            // only runs after successful acquisition
            const putUpload = request.put ? request.put.source.open(request.put.offset, request.put.size) : undefined
            const upload =
                putUpload ??
                ((request.webhookId || request.inlineAttachments) && request.body?.files.length
                    ? multipart(request.body, request.sources ?? [])
                    : undefined)
            const multipartHeaders =
                upload && "contentType" in upload && "size" in upload
                    ? { "Content-Type": String(upload.contentType), "Content-Length": String(upload.size) }
                    : undefined
            const controller = new AbortController()
            runtime.controllers.add(controller)
            const guard =
                request.cache === false ||
                request.preparation ||
                request.bucket === "reaction" ||
                (request.bucket === "pins" && request.method === "GET")
                    ? undefined
                    : runtime.cache?.begin(
                          request.channel,
                          request.target,
                          request.messageMutation === true ||
                              request.method === "PATCH" ||
                              request.method === "DELETE" ||
                              request.bucket === "pins",
                          generation,
                      )
            return {
                controller,
                settled: Promise.resolve(),
                response: undefined,
                guard,
                success: false,
                upload,
                putUpload,
                multipartHeaders,
                cleanupDefects: [],
            }
        }),
        (state) =>
            send(state).pipe(
                Effect.flatMap((response) => receive(state, response)),
                Effect.onExit((exit) => logRequest(state, exit)),
                Effect.flatMap((result) =>
                    result.kind === "success" && state.putUpload
                        ? Effect.tryPromise({
                              try: () => state.putUpload!.verify(),
                              catch: (error) => failure(error, state),
                          }).pipe(
                              Effect.flatMap(() => Effect.promise(() => state.putUpload!.finish())),
                              Effect.as(result),
                          )
                        : Effect.succeed(result),
                ),
                Effect.map((result) => {
                    if (result.kind === "success") {
                        state.success = true
                        if (request.resourceGuard) runtime.resources!.complete(request.resourceGuard, result.value)
                        if (request.channelGuard) runtime.channels!.complete(request.channelGuard, result.value)
                        if (state.guard) {
                            if (request.method === "DELETE" || request.bucket === "pins")
                                runtime.cache!.delete({ id: request.target!, channelId: request.channel }, state.guard)
                            else request.observe?.(result.value, state.guard)
                        }
                    }
                    return result
                }),
            ),
        (state) =>
            Effect.uninterruptible(
                Effect.promise(async () => {
                    let cancelled = false
                    await completeCleanup([
                        async () => {
                            if (state.response && !state.response.bodyUsed) {
                                await state.response.body?.cancel()
                                cancelled = true
                            }
                        },
                        () => state.controller.abort(),
                        () => state.upload?.stop(),
                        () => state.settled,
                        async () => {
                            const response = state.response
                            if (!cancelled && response && !response.bodyUsed) {
                                try {
                                    await response.body?.cancel()
                                } catch (error) {
                                    if (!state.controller.signal.aborted || error !== state.controller.signal.reason)
                                        throw error
                                }
                            }
                        },
                        () => {
                            if (state.cleanupDefects.length === 1) throw state.cleanupDefects[0]
                            if (state.cleanupDefects.length > 1)
                                throw new AggregateError(state.cleanupDefects, "REST response cleanup failed")
                        },
                    ])
                }).pipe(
                    Effect.ensuring(
                        Effect.sync(() => {
                            runtime.controllers.delete(state.controller)
                            if (state.guard) {
                                if (!state.success && progress.outcome === "unknown" && state.guard.mutation)
                                    runtime.cache!.delete(
                                        { id: request.target!, channelId: request.channel },
                                        state.guard,
                                    )
                                runtime.cache!.end(state.guard)
                            }
                        }),
                    ),
                ),
            ),
    )
}
