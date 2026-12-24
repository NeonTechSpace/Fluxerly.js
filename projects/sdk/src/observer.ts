import type { OperationOutcome } from "./errors.js"
import type { EventName } from "./events.js"

/**
 * One finished REST request attempt. A retried request reports each attempt separately.
 * The status precedes body decoding. Use {@link RestOperationObservation} for the final result
 *
 * @category Logging and diagnostics
 */
export interface RestObservation {
    /** Discriminator for a finished REST request attempt */
    readonly type: "rest"
    /** HTTP method, such as GET or POST */
    readonly method: string
    /** Route template with IDs replaced by placeholders, such as /channels/:id/messages */
    readonly route: string
    /** HTTP status of the response, or null when no response arrived, such as after a network failure or timeout */
    readonly status: number | null
    /** Milliseconds from sending the request until its response headers arrived or it failed */
    readonly durationMs: number
    /** One-based attempt number. Values above 1 are automatic retries of the same request */
    readonly attempt: number
    /** Milliseconds spent waiting in the REST admission and rate-limit queue before sending, when queued through the REST scheduler */
    readonly queuedMs?: number
    /** The X-RateLimit-Remaining header from the response, when present and valid */
    readonly remaining?: number
    /** The X-RateLimit-Limit header from the response, when present and valid */
    readonly limit?: number
    /** The X-RateLimit-Reset-After header from the response in milliseconds, when present and valid */
    readonly resetAfterMs?: number
}

/**
 * One REST operation after preparation, automatic retries, response decoding and cleanup. Shared reads count once.
 * Calls that fail before the SDK builds a request and cache hits produce no operation observation
 *
 * @category Logging and diagnostics
 */
export interface RestOperationObservation {
    /** Discriminator for the final result of a REST operation */
    readonly type: "restOperation"
    /** HTTP method of the main request, excluding preparation such as an attachment upload */
    readonly method: string
    /** Route template with IDs replaced by placeholders. Caller-described REST paths share /:custom */
    readonly route: string
    /**
     * Success means the SDK accepted and decoded the result. A failure reports the request's {@link OperationOutcome},
     * except that interruption or client shutdown reports cancelled and an expired deadline reports timeout.
     * An unexpected defect reports unknown. A write that ended as unknown, cancelled or timeout may have taken effect
     */
    readonly outcome: "success" | OperationOutcome | "cancelled" | "timeout"
}

/**
 * A REST request that waits before sending or retrying because of a rate limit, either proactively from a learned
 * local bucket, client pause or multi-host coordinator grant, or reactively after Fluxer answered with HTTP 429.
 * For reactive HTTP 429 waits, the optional header and body members repeat what that response sent, so the limiter
 * that answered can be identified. Each is absent when the wait was proactive or when the response did not send it or
 * sent it in another form.
 * The scope and bucket headers must be at most 64 letters, digits, underscores, periods, colons or hyphens, a count
 * header at most 15 digits, and a seconds header at most 32 characters of digits with one optional decimal point.
 * The body members must be a finite non-negative number for retry_after and a boolean for global.
 * Credentials in scope and bucket are masked as in log records
 *
 * @category Logging and diagnostics
 */
export interface RateLimitObservation {
    /** Discriminator for a rate-limit wait */
    readonly type: "rateLimit"
    /** HTTP method of the waiting request */
    readonly method: string
    /** Route template of the waiting request, with IDs replaced by placeholders */
    readonly route: string
    /** Milliseconds the request waits before its retry */
    readonly waitMs: number
    /**
     * Whether Fluxer declared the limit global, which pauses every API route of this client and is shared with the
     * other children of a supervisor. It is true when the body's global member is true, the X-RateLimit-Global header
     * is true or the X-RateLimit-Scope header is global
     */
    readonly global: boolean
    /**
     * What the SDK paused for the wait. client pauses every API request of this client, for a global limit or for a
     * 429 that did not identify its limiter, such as one from a proxy in front of the API: No X-RateLimit-Bucket
     * header, no X-RateLimit-Scope header and no JSON body with a boolean global member. bucket pauses at most the
     * request's rate-limit bucket: The whole bucket for a limit Fluxer identified as a route limit, or only the request
     * itself when Fluxer answered RESOURCE_LOCKED because another change holds the same item, such as one message
     */
    readonly pause: "client" | "bucket"
    /** The X-RateLimit-Scope header, such as user, shared or global */
    readonly scope?: string
    /** The X-RateLimit-Bucket header, an opaque identifier of the route's rate-limit bucket */
    readonly bucket?: string
    /** The X-RateLimit-Limit header, the number of requests the route allowance admits at once */
    readonly limit?: number
    /** The X-RateLimit-Remaining header, the number of requests the route allowance still admits */
    readonly remaining?: number
    /** The X-RateLimit-Reset-After header, seconds until the whole route allowance is available again */
    readonly resetAfterSeconds?: number
    /** The Retry-After header in seconds. An HTTP date in this header is not reported */
    readonly retryAfterHeaderSeconds?: number
    /** The body's retry_after member, seconds until Fluxer admits another request */
    readonly retryAfterSeconds?: number
    /** The body's global member, unlike global, which combines it with the headers */
    readonly bodyGlobal?: boolean
    /** Whether the SDK paused the request proactively before sending, because of a learned local limit or rate-limit coordinator grant, rather than after an HTTP 429 response */
    readonly proactive?: boolean
}

/**
 * A shard begins a reconnection attempt after its established connection was lost
 *
 * @category Logging and diagnostics
 */
export interface ReconnectObservation {
    /** Discriminator for a reconnection attempt */
    readonly type: "reconnect"
    /** Local shard that reconnects */
    readonly shardId: number
}

/**
 * A shard resumed its session, and Fluxer replayed the missed dispatches it keeps for replay
 *
 * @category Logging and diagnostics
 */
export interface ResumeObservation {
    /** Discriminator for a resumed session */
    readonly type: "resume"
    /** Local shard that resumed */
    readonly shardId: number
    /** Milliseconds the shard was offline, when it was connected before in this process */
    readonly outageMs?: number
}

/**
 * A previously connected shard recovered by starting a new session. Initial connections and resumes are excluded
 *
 * @category Logging and diagnostics
 */
export interface NewSessionObservation {
    /** Discriminator for recovery with a new session */
    readonly type: "newSession"
    /** Local shard that established the new session */
    readonly shardId: number
    /** Milliseconds from the lost connection through all recovery attempts until the new session became ready */
    readonly outageMs: number
}

/**
 * One finished event handler or prefix command router invocation, including event and command middleware.
 * A router emits one observation for every handled message, even when it matches no command
 *
 * @category Logging and diagnostics
 */
export interface HandlerObservation {
    /** Discriminator for a finished handler invocation */
    readonly type: "handler"
    /** Event the handler received, such as messageCreate */
    readonly event: EventName
    /** Canonical prefix command name when the router matched one, including denied or middleware-stopped commands. Absent when no command matched */
    readonly command?: string
    /** Identifier of the subscription that ran the handler, such as messageCreate#3 */
    readonly subscriptionId: string
    /** Local shard that received the event */
    readonly shardId: number
    /** Milliseconds from the start of the invocation until it finished */
    readonly durationMs: number
    /**
     * How the invocation ended. The value success means it finished without a reported failure, including a command
     * denial or no command match. The value failure means a handler, command or middleware failure was reported to
     * onError or the log, even when middleware recovered from it. The value cancelled means interruption stopped the
     * invocation, such as shutdown or closing the subscription, and takes precedence over an earlier reported failure
     */
    readonly outcome: "success" | "failure" | "cancelled"
    /** Name of the failure's error, such as TypeError, for a failed invocation */
    readonly errorName?: string
    /** Stable code of the failure's error, when it has one */
    readonly errorCode?: string
}

/**
 * One structured measurement passed to the observe client option. Use the type field to tell them apart
 *
 * @category Logging and diagnostics
 */
export type Observation =
    | RestObservation
    | RestOperationObservation
    | RateLimitObservation
    | ReconnectObservation
    | ResumeObservation
    | NewSessionObservation
    | HandlerObservation

/**
 * Receive measurements of REST attempts and final outcomes, rate-limit waits, reconnect attempts, session recovery and
 * handler durations to export as metrics or traces to any monitoring system.
 * Each observation is a frozen object with plain values. Route templates replace IDs with placeholders, and observations
 * never contain tokens, payloads or message content.
 * The SDK calls the observer synchronously when the measured work finishes, so keep it short and move slow work, such as
 * network export, elsewhere. Return values are ignored and promises are not awaited. A thrown error or rejected promise
 * is counted in diagnostics().counters.sinkFailures and reported once on standard error, without changing SDK work
 *
 * @category Logging and diagnostics
 */
export type Observer = (observation: Observation) => void
