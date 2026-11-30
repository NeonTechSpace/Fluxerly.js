/**
 * REST attempt exchange loop: Admission acquisition, bounded read retries, confirmed 429 rate-limit waits, retry and
 * deadline logging, observations and metrics
 */
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Random from "effect/Random"
import type * as Redacted from "effect/Redacted"
import { responseFieldText } from "#sdk/api-errors"
import type { ClientClosedError } from "#sdk/errors"
import type { MessageCore } from "#sdk/messages"
import { mapFailureCause } from "#sdk/internal/effect-failures"
import { maskText } from "#sdk/internal/masking"
import { metrics } from "#sdk/internal/metrics"
import { emitObservation } from "#sdk/internal/observer"
import { rateRoute, routeTemplate } from "#sdk/internal/rate-limits"
import { retriesAsRead, runAttempt, type AttemptResult, type Request } from "./attempt.js"
import { restFailures, RestFailure, type Outcome } from "./classify.js"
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

/** How one operation is scheduled through repeated attempts */
export interface ExchangeOptions<A> {
    readonly request: Request<A>
    readonly progress: { outcome: Outcome }
    readonly generation: number
    /** Logical deadline for the whole operation */
    readonly deadline: number
    /** Extra queued bytes charged while waiting, such as retained upload plans */
    readonly retainedBytes?: number
}

/** Fluxer's code for the limit, recognized or not, so a crosspost limit differs from a route limit in the logs */
function rateLimitCode(response: RetryAttempt) {
    const code = response.apiError?.providerCode ?? response.providerCode
    return code === undefined ? {} : { apiError: code }
}

/** How a 429 record names the limit: Global only when Fluxer declared it, or unidentified when nothing named it */
function limitText(response: RetryAttempt) {
    return response.global ? " globally" : response.pause === "client" ? " by a limit that did not identify itself" : ""
}

/** The client-wide pause an unidentified limit applies, which a global limit's text already implies */
function pauseText(response: RetryAttempt) {
    return response.pause === "client" && !response.global
        ? ". Every API request of this client waits too, because the limit may be shared"
        : ""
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
    const route = rateRoute(request.method, request.path, request.channel, request.bucket, request.webhookId)
    const template =
        request.template ?? routeTemplate(request.put ? "/attachments/upload" : request.path, request.webhookId)
    const bytes = retainedBytes + Buffer.byteLength(request.body?.json ?? "")
    return Effect.gen(function* () {
        const fiber = yield* Effect.withFiber((fiber) => Effect.succeed(fiber))
        let retries = 0
        let attempts = 0
        let until = 0
        /** Log a failed attempt that the application should hear about whether or not the request retries */
        const logAttemptFailure = (error: unknown) => {
            // Admission fails a request whose learned wait outlasts its deadline. That is the only rate-limit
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
                        message: `${request.method} ${template} is rate-limited for another ${error.retryAfterMs} ms, which is past its timeout, so it fails without waiting`,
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
                    message: `${request.method} ${template} was rate-limited${limitText(response)} for ${response.retry} ms, which is past its timeout, so it fails without waiting${pauseText(response)}`,
                    route: template,
                    status: 429,
                    delayMs: response.retry,
                    attempt: attempts,
                    fields: {
                        method: request.method,
                        global: response.global,
                        pause: response.pause,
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
                    message: `${request.method} ${template} was rate-limited${limitText(response)} for ${response.retry} ms, and its upload body cannot be sent twice, so it fails without waiting${pauseText(response)}`,
                    route: template,
                    status: 429,
                    delayMs: response.retry,
                    attempt: attempts,
                    fields: {
                        method: request.method,
                        global: response.global,
                        pause: response.pause,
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
                pause: response.pause,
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
                    message: `${request.method} ${template} was rate-limited${limitText(response)}, so it waits ${response.retry} ms before retrying${pauseText(response)}`,
                    route: template,
                    status: 429,
                    delayMs: response.retry,
                    attempt: attempts,
                    fields: {
                        method: request.method,
                        global: response.global,
                        pause: response.pause,
                        ...response.details,
                        ...rateLimitCode(response),
                    },
                },
                fiber.context,
            )
        }
        while (true) {
            const retryCount = attempts++
            const attempt = yield* Effect.uninterruptibleMask((restore) =>
                Effect.exit(
                    restore(
                        Effect.acquireUseRelease(
                            Effect.interruptible(
                                runtime.admission.acquire({
                                    route: route.key,
                                    group: `${request.method} ${template}`,
                                    bytes,
                                    until,
                                    deadline,
                                    // A signed storage PUT says nothing about Fluxer's API limit, so it never probes it
                                    probe: request.put === undefined,
                                }),
                            ).pipe(
                                mapFailureCause(restFailures, (error) =>
                                    error instanceof RestFailure ? error.withOutcome(progress.outcome) : error,
                                ),
                            ),
                            (admission) =>
                                runtime.logical.now() >= deadline
                                    ? Effect.fail(new RestFailure({ reason: "timeout", outcome: progress.outcome }))
                                    : runAttempt({
                                          runtime,
                                          token,
                                          request,
                                          route,
                                          progress,
                                          generation,
                                          fiber,
                                          retryCount,
                                          admission,
                                      }),
                            (release) => Effect.sync(release),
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
                runtime.logging?.drop(
                    "restRetries",
                    {
                        level: "debug",
                        category: "rest",
                        code: "rest.retry",
                        message: `Retrying ${request.method} ${template} after ${error.status === null ? `a ${error.reason} failure` : `HTTP ${error.status}`} in ${Math.ceil(delay)} ms`,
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
            reportRateLimitWait(response)
        }
    })
}
