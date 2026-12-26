/**
 * REST attempt exchange loop: Admission acquisition, bounded read retries, confirmed 429 rate-limit waits, retry and
 * deadline logging, observations and metrics
 */
import * as Cause from "effect/Cause"
import type * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Random from "effect/Random"
import type * as Redacted from "effect/Redacted"
import { responseFieldText } from "#sdk/api-errors"
import { ClientClosedError } from "#sdk/errors"
import type { MessageCore } from "#sdk/messages"
import type { RateLimitAcquireRequest, RateLimitCoordinator, RateLimitGrant } from "#sdk/rate-limit-coordinator"
import type { LogicalTimer } from "#sdk/internal/logical-scheduler"
import { maskText } from "#sdk/internal/masking"
import { metrics } from "#sdk/internal/metrics"
import { emitObservation, observing } from "#sdk/internal/observer"
import { callerRouteTemplate, coordinatorRouteParameters, rateRoute, routeTemplate } from "#sdk/internal/rate-limits"
import type { ProactiveRateLimitWait } from "./admission.js"
import { retriesAsRead, runAttempt, type AttemptResult, type Request } from "./attempt.js"
import { RestFailure, type OperationProgress } from "./classify.js"
import { parseRateLimitGrant } from "./http-coordinator.js"
import { busyWarnIntervalMs, type RestRuntime } from "./runtime.js"

/** An attempt that a confirmed rate limit ended */
type RetryAttempt = Extract<AttemptResult<unknown>, { readonly kind: "retry" }>

/** Bounded retries for a GET after a transient failure */
const maximumReadRetries = 2
/** Minimum backoff before the first and later read retries, before jitter */
const firstReadRetryMs = 125
const laterReadRetryMs = 250
/** Rate-limit waits of at least this long are logged at Warn */
const longRateLimitWaitMs = 1_000

/**
 * How long a request keeps a coordinator grant that a newer local pause held back. Stays well below the time after
 * which the built-in coordinator server gives up on a report
 */
const keptGrantMs = 5_000

/** How one operation is scheduled through repeated attempts */
export interface ExchangeOptions<A> {
    readonly request: Request<A>
    readonly progress: OperationProgress
    readonly generation: number
    /** Logical deadline for the whole operation */
    readonly deadline: number
    /** Extra queued bytes charged while waiting, such as retained upload plans */
    readonly retainedBytes?: number
    /** Precomputed UTF-8 byte length of request.body.json, avoiding a second scan when unchanged */
    readonly bodyBytes?: number | undefined
}

/** Fluxer's code for the limit, recognized or not, so a crosspost limit differs from a route limit in the logs */
function rateLimitCode(response: RetryAttempt) {
    const code = response.apiError?.providerCode ?? response.providerCode
    return code === undefined ? {} : { apiError: code }
}

/** How a 429 record names the limit: A locked item, global only when Fluxer declared it, or unidentified when nothing named it */
function refusedText(response: RetryAttempt) {
    if (response.pause === "request") return "was refused because another change holds the same item"
    return `was rate-limited${
        response.global ? " globally" : response.pause === "client" ? " by a limit that did not identify itself" : ""
    }`
}

/** The public pause kind, which counts a request that waits alone for a locked item as the narrower of its two values */
function reportedPause(response: RetryAttempt) {
    return response.pause === "client" ? "client" : "bucket"
}

/** The client-wide pause an unidentified limit applies, which a global limit's text already implies, and the pace after it */
function pauseText(response: RetryAttempt, slowedTo: number | undefined) {
    if (response.pause !== "client" || response.global) return ""
    const after =
        slowedTo === undefined
            ? ""
            : `. After that, requests go on more slowly, at first at most ${slowedTo} a minute, and get faster over time`
    return `. Every API request of this client waits too, because the limit may be shared${after}`
}

/**
 * Consult the optional multi-host rate-limit coordinator bounded by budgetMs, failing open to { delayMs: 0 } on
 * timeout, error or invalid grant while aborting promptly on client shutdown or caller interruption
 */
function acquireFromCoordinator<M extends MessageCore>(
    runtime: RestRuntime<M>,
    coordinator: RateLimitCoordinator,
    acquireRequest: RateLimitAcquireRequest,
    budgetMs: number,
    context: Context.Context<never>,
): Effect.Effect<RateLimitGrant, ClientClosedError> {
    return Effect.callback<RateLimitGrant, ClientClosedError>((resume) => {
        if (runtime.closed) {
            resume(Effect.fail(new ClientClosedError()))
            return
        }
        const controller = new AbortController()
        runtime.controllers.add(controller)
        let settled = false
        let timedOut = false
        let timer: LogicalTimer | undefined
        const cleanup = () => {
            runtime.logical.clear(timer)
            timer = undefined
            runtime.controllers.delete(controller)
        }
        const finish = (effect: Effect.Effect<RateLimitGrant, ClientClosedError>) => {
            if (settled) return
            settled = true
            controller.signal.removeEventListener("abort", onAbort)
            cleanup()
            resume(effect)
        }
        const onAbort = () => {
            if (runtime.closed) finish(Effect.fail(new ClientClosedError()))
        }
        controller.signal.addEventListener("abort", onAbort, { once: true })
        const waitMs = Math.max(1, Math.ceil(budgetMs))
        timer = runtime.logical.set(
            () => {
                timedOut = true
                controller.abort()
                runtime.coordinatorUnavailable(
                    new Error(`The rate-limit coordinator did not answer within ${waitMs} ms`),
                    context,
                )
                finish(Effect.succeed({ delayMs: 0 }))
            },
            waitMs,
            "REST rate-limit coordinator acquire",
        )
        let pending: Promise<RateLimitGrant>
        try {
            pending = Promise.resolve(coordinator.acquire(acquireRequest, controller.signal))
        } catch (error) {
            if (runtime.closed) {
                finish(Effect.fail(new ClientClosedError()))
                return
            }
            runtime.coordinatorUnavailable(error, context)
            finish(Effect.succeed({ delayMs: 0 }))
            return
        }
        void pending.then(
            (raw) => {
                if (settled) return
                if (runtime.closed) {
                    finish(Effect.fail(new ClientClosedError()))
                    return
                }
                const grant = parseRateLimitGrant(raw)
                if (grant === undefined) {
                    runtime.coordinatorUnavailable(
                        new Error("The rate-limit coordinator returned an invalid grant"),
                        context,
                    )
                    finish(Effect.succeed({ delayMs: 0 }))
                    return
                }
                finish(Effect.succeed(grant))
            },
            (error) => {
                if (settled) return
                if (runtime.closed) {
                    finish(Effect.fail(new ClientClosedError()))
                    return
                }
                if (!timedOut) runtime.coordinatorUnavailable(error, context)
                finish(Effect.succeed({ delayMs: 0 }))
            },
        )
        return Effect.sync(() => {
            settled = true
            controller.signal.removeEventListener("abort", onAbort)
            cleanup()
            controller.abort()
        })
    })
}

type SlotOutcome<A> =
    | AttemptResult<A>
    | { readonly kind: "admitAgain" }
    | {
          readonly kind: "coordinatorWait"
          readonly delayMs: number
          readonly scope: "global" | "bucket" | undefined
      }

/** Run attempts for one request until it succeeds, fails permanently, runs out of read retries or passes its deadline */
export function runExchange<M extends MessageCore, A>(
    runtime: RestRuntime<M>,
    token: Redacted.Redacted<string>,
    options: ExchangeOptions<A>,
): Effect.Effect<A, RestFailure | ClientClosedError> {
    const { request, progress, generation, deadline, retainedBytes = 0 } = options
    // A long pause can refuse every request on a route, so only the first refusal per route and minute is a Warn
    const deadlineLevel = (template: string, retryAfterMs: number): "warn" | "debug" => {
        if (retryAfterMs < longRateLimitWaitMs) return "debug"
        const now = runtime.logical.now()
        const last = runtime.deadlineWarnedAt.get(template)
        if (last !== undefined && now - last < busyWarnIntervalMs) return "debug"
        for (const [warned, at] of runtime.deadlineWarnedAt)
            if (now - at >= busyWarnIntervalMs) runtime.deadlineWarnedAt.delete(warned)
        runtime.deadlineWarnedAt.set(template, now)
        return "warn"
    }
    const template =
        request.template ??
        (request.callerDescribed
            ? callerRouteTemplate(request.path)
            : routeTemplate(request.put ? "/attachments/upload" : request.path, request.webhookId))
    const route = rateRoute(
        request.method,
        request.path,
        request.channel,
        request.bucket,
        request.webhookId,
        request.callerDescribed ? template : undefined,
    )
    const bytes = retainedBytes + (options.bodyBytes ?? Buffer.byteLength(request.body?.json ?? ""))
    return Effect.gen(function* () {
        const fiber = yield* Effect.withFiber((fiber) => Effect.succeed(fiber))
        const requestId = runtime.nextRequestId()
        let retries = 0
        let attempts = 0
        let until = 0
        let reportedWaitUntil = 0
        let attemptEnqueuedAt: number | undefined
        /** An unused grant with an ID. The coordinator counts it until a report, so asking again would spend a second one */
        let kept: { readonly grant: RateLimitGrant; readonly until: number } | undefined
        /** Log a failed attempt that the application should hear about whether or not the request retries */
        const logAttemptFailure = (error: unknown) => {
            // Admission fails a request whose learned wait leaves no time for an answer. That is the only rate-limit
            // failure without an HTTP status, and it is logged like a 429 whose wait passes the deadline
            if (
                error instanceof RestFailure &&
                error.reason === "rateLimit" &&
                error.status === null &&
                error.retryAfterMs !== null
            )
                runtime.logging?.log(
                    {
                        level: deadlineLevel(template, error.retryAfterMs),
                        category: "ratelimit",
                        code: "ratelimit.deadline",
                        message:
                            error.retryAfterMs > 0
                                ? `${request.method} ${template} is rate-limited for another ${error.retryAfterMs} ms, which leaves no time for an answer before its timeout, so it fails without waiting`
                                : `${request.method} ${template} waited for its rate limit until too little time was left for an answer before its timeout, so it fails without being sent`,
                        requestId,
                        route: template,
                        delayMs: error.retryAfterMs,
                        fields: { method: request.method },
                    },
                    fiber.context,
                )
            // An unusable success response usually means a Fluxer schema change or a wrong test fixture,
            // so it is logged once per route and field, mirroring gateway.dispatchRejected. A caller-described
            // route has no expected shape, so its failure is only returned to the caller
            if (error instanceof RestFailure && error.reason === "response" && !request.callerDescribed)
                runtime.logging?.log(
                    {
                        level: "warn",
                        category: "rest",
                        code: "rest.responseRejected",
                        message: `${request.method} ${template} returned an answer in an unexpected format${error.responseField === null ? "" : `: ${responseFieldText(error.responseField)}`}`,
                        requestId,
                        route: template,
                        ...(error.status === null ? {} : { status: error.status }),
                        fields: { method: request.method, field: error.responseField ?? undefined },
                    },
                    fiber.context,
                )
        }
        /** The failure of a rate-limited request that cannot wait and send again */
        const rateLimitFailure = (response: RetryAttempt, streamUsed = false) =>
            new RestFailure({
                streamUsed,
                reason: "rateLimit",
                outcome: progress.outcome,
                status: 429,
                retryAfterMs: response.retry,
                apiError: response.apiError,
                providerCode: response.providerCode ?? null,
            })
        /** Report a 429 whose wait passes the deadline. No wait happens, so this is not counted as a rate-limit wait */
        const logRateLimitDeadline = (response: RetryAttempt) =>
            runtime.logging?.log(
                {
                    level: response.retry >= longRateLimitWaitMs ? "warn" : "debug",
                    category: "ratelimit",
                    code: "ratelimit.deadline",
                    message: `${request.method} ${template} ${refusedText(response)} for ${response.retry} ms, which is past its timeout, so it fails without waiting${pauseText(response, runtime.admission.slowedTo())}`,
                    requestId,
                    route: template,
                    status: 429,
                    delayMs: response.retry,
                    attempt: attempts,
                    fields: {
                        method: request.method,
                        global: response.global,
                        pause: reportedPause(response),
                        ...response.details,
                        ...rateLimitCode(response),
                    },
                },
                fiber.context,
            )
        /** Report a 429 on a request whose Blob, File or stream body cannot be sent twice, so it fails without waiting */
        const logRateLimitNotResent = (response: RetryAttempt) =>
            runtime.logging?.log(
                {
                    level: "warn",
                    category: "ratelimit",
                    code: "ratelimit.notResent",
                    message: `${request.method} ${template} ${refusedText(response)} for ${response.retry} ms, and its upload body cannot be sent twice, so it fails without waiting${pauseText(response, runtime.admission.slowedTo())}`,
                    requestId,
                    route: template,
                    status: 429,
                    delayMs: response.retry,
                    attempt: attempts,
                    fields: {
                        method: request.method,
                        global: response.global,
                        pause: reportedPause(response),
                        ...response.details,
                        ...rateLimitCode(response),
                    },
                },
                fiber.context,
            )
        /** Count, observe and log a 429 that the request waits out before sending again */
        const reportRateLimitWait = (response: RetryAttempt) => {
            metrics.rateLimitWait(response.retry, fiber.context)
            emitObservation(runtime.logging, {
                type: "rateLimit",
                method: request.method,
                route: template,
                waitMs: response.retry,
                global: response.global,
                pause: reportedPause(response),
                ...response.details,
                // Log fields are masked by the logger, while observations go straight to the application
                ...(response.details.scope === undefined
                    ? {}
                    : { scope: maskText(response.details.scope, runtime.logging?.secrets) }),
                ...(response.details.bucket === undefined
                    ? {}
                    : { bucket: maskText(response.details.bucket, runtime.logging?.secrets) }),
            })
            runtime.logging?.drop(
                "rateLimitWaits",
                {
                    level: response.retry >= longRateLimitWaitMs ? "warn" : "debug",
                    category: "ratelimit",
                    code: "ratelimit.wait",
                    message: `${request.method} ${template} ${refusedText(response)}, so it waits ${response.retry} ms before retrying${pauseText(response, runtime.admission.slowedTo())}`,
                    requestId,
                    route: template,
                    status: 429,
                    delayMs: response.retry,
                    attempt: attempts,
                    fields: {
                        method: request.method,
                        global: response.global,
                        pause: reportedPause(response),
                        ...response.details,
                        ...rateLimitCode(response),
                    },
                },
                fiber.context,
            )
        }
        const acquireRequest: RateLimitAcquireRequest = {
            method: request.method,
            routeKey: route.key,
            routeTemplate: template,
            provisionalBucket: route.provisional,
            parameters: coordinatorRouteParameters(route.parameters),
        }
        while (true) {
            const retryCount = attempts++
            const enqueuedAt = (attemptEnqueuedAt ??= runtime.logical.now())
            const onRateLimitWait = observing(runtime.logging)
                ? (wait: ProactiveRateLimitWait) =>
                      emitObservation(runtime.logging, {
                          type: "rateLimit",
                          method: request.method,
                          route: template,
                          waitMs: wait.waitMs,
                          global: wait.global,
                          pause: wait.pause,
                          proactive: true,
                      })
                : undefined
            const attempt = yield* Effect.uninterruptibleMask((restore) =>
                Effect.exit(
                    restore(
                        runtime.admission.withSlot(
                            {
                                route: route.key,
                                group: `${request.method} ${template}`,
                                bytes,
                                until,
                                deadline,
                                // A signed storage PUT says nothing about Fluxer's API limit, so it never probes it
                                probe: request.put === undefined,
                                reportedWaitUntil,
                                onRateLimitWait,
                            },
                            (admission): Effect.Effect<SlotOutcome<A>, RestFailure | ClientClosedError> =>
                                Effect.gen(function* () {
                                    const now = runtime.logical.now()
                                    if (now >= deadline)
                                        return yield* Effect.fail(
                                            new RestFailure({ reason: "timeout", outcome: progress.outcome }),
                                        )
                                    let coordinatorRequestId: string | undefined
                                    const coordinator =
                                        request.put === undefined ? runtime.settings.rateLimitCoordinator : undefined
                                    if (coordinator !== undefined) {
                                        const usable = kept !== undefined && now < kept.until ? kept : undefined
                                        kept = undefined
                                        const grant =
                                            usable?.grant ??
                                            (yield* acquireFromCoordinator(
                                                runtime,
                                                coordinator,
                                                acquireRequest,
                                                Math.min(deadline - now, runtime.settings.coordinatorTimeoutMs ?? 250),
                                                fiber.context,
                                            ))
                                        const afterAcquire = runtime.logical.now()
                                        if (grant.delayMs > 0) {
                                            // Even if this caller's deadline refuses the wait, later requests still owe it
                                            if (grant.scope === "global") {
                                                runtime.admission.pauseGlobal(afterAcquire + grant.delayMs, true)
                                            } else {
                                                runtime.admission.rates.pauseRoute(
                                                    route,
                                                    afterAcquire + grant.delayMs,
                                                    afterAcquire,
                                                )
                                            }
                                            return {
                                                kind: "coordinatorWait",
                                                delayMs: grant.delayMs,
                                                scope: grant.scope,
                                            }
                                        }
                                        if (afterAcquire >= deadline)
                                            return yield* Effect.fail(
                                                new RestFailure({ reason: "timeout", outcome: progress.outcome }),
                                            )
                                        if (!runtime.admission.confirmGrant(route.key, admission, afterAcquire)) {
                                            if (grant.requestId !== undefined)
                                                kept = usable ?? { grant, until: afterAcquire + keptGrantMs }
                                            return { kind: "admitAgain" }
                                        }
                                        coordinatorRequestId = grant.requestId
                                    }
                                    const queuedMs = Math.max(0, Math.round(runtime.logical.now() - enqueuedAt))
                                    return yield* runAttempt({
                                        runtime,
                                        token,
                                        request,
                                        route,
                                        progress,
                                        generation,
                                        fiber,
                                        retryCount,
                                        requestId,
                                        coordinatorRequestId,
                                        admission,
                                        queuedMs,
                                    })
                                }),
                            {
                                mapAcquireFailure: (error) =>
                                    error instanceof RestFailure ? error.withOutcome(progress.outcome) : error,
                            },
                        ),
                    ),
                ).pipe(
                    Effect.flatMap((exit) =>
                        Exit.isFailure(exit) && (Cause.hasDies(exit.cause) || Cause.hasInterrupts(exit.cause))
                            ? Effect.failCause(exit.cause)
                            : Effect.succeed(exit),
                    ),
                ),
            )
            if (Exit.isFailure(attempt)) {
                const reason = attempt.cause.reasons.find((reason) => reason._tag === "Fail")
                if (reason?._tag !== "Fail") return yield* Effect.die(new Error("REST request failed without a cause"))
                const error = reason.error
                logAttemptFailure(error)
                if (
                    !retriesAsRead(request) ||
                    !(error instanceof RestFailure) ||
                    !error.retryableRead ||
                    retries === maximumReadRetries
                )
                    return yield* Effect.fail(error)
                const minimum = retries++ === 0 ? firstReadRetryMs : laterReadRetryMs
                const delay = Math.max(minimum * (1 + (yield* Random.next)), error.retryAfterMs ?? 0)
                // A retry that cannot start before the deadline would only end as a timeout, so the received failure is returned now
                if (runtime.logical.now() + Math.ceil(delay) >= deadline) return yield* Effect.fail(error)
                until = runtime.logical.now() + Math.ceil(delay)
                reportedWaitUntil = 0
                attemptEnqueuedAt = undefined
                runtime.logging?.drop(
                    "restRetries",
                    {
                        level: "debug",
                        category: "rest",
                        code: "rest.retry",
                        message: `Retrying ${request.method} ${template} after ${error.status === null ? `a ${error.reason} failure` : `HTTP ${error.status}`} in ${Math.ceil(delay)} ms`,
                        requestId,
                        route: template,
                        attempt: attempts + 1,
                        delayMs: Math.ceil(delay),
                        ...(error.status === null ? {} : { status: error.status }),
                        fields: { method: request.method, reason: error.reason },
                    },
                    fiber.context,
                )
                continue
            }
            const response = attempt.value
            if (response.kind === "success") return response.value
            if (response.kind === "admitAgain") {
                attempts--
                continue
            }
            if (response.kind === "coordinatorWait") {
                attempts--
                until = runtime.logical.now() + response.delayMs
                if (until >= deadline) {
                    const failure = new RestFailure({
                        reason: "rateLimit",
                        outcome: progress.outcome,
                        retryAfterMs: response.delayMs,
                    })
                    logAttemptFailure(failure)
                    return yield* Effect.fail(failure)
                }
                reportedWaitUntil = until
                emitObservation(runtime.logging, {
                    type: "rateLimit",
                    method: request.method,
                    route: template,
                    waitMs: response.delayMs,
                    global: response.scope === "global",
                    pause: response.scope === "global" ? "client" : "bucket",
                    proactive: true,
                })
                continue
            }
            if (
                (request.inlineAttachments || request.webhookId) &&
                request.sources?.some((source) => !source.replayable)
            ) {
                logRateLimitNotResent(response)
                // A Blob or File can be read again by a new call, while a stream this request read cannot. A stream
                // the rate limit arrived before is still whole
                const streamUsed = request.sources.some((source) => source.streamRead)
                return yield* Effect.fail(rateLimitFailure(response, streamUsed))
            }
            until = runtime.logical.now() + response.retry
            if (until >= deadline) {
                logRateLimitDeadline(response)
                return yield* Effect.fail(rateLimitFailure(response))
            }
            reportedWaitUntil = until
            attemptEnqueuedAt = undefined
            reportRateLimitWait(response)
        }
    })
}
