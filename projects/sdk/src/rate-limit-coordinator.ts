/// <reference lib="esnext.disposable" preserve="true" />
/**
 * Multi-host REST rate-limit coordination contracts and zero-dependency HTTP/JSON coordinator server and client.
 * Invariant: Coordinator calls stay fail-open so a dead or slow sidecar never blocks Fluxer API delivery, and the
 * built-in HTTP server bounds request bodies, validates every JSON field and verifies optional bearer tokens in
 * constant time.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
export { createHttpRateLimitCoordinator, createRateLimitCoordinatorServer } from "./internal/rest/http-coordinator.js"

/**
 * Request metadata sent to a {@link RateLimitCoordinator} before dispatching a Fluxer API request
 *
 * @category Options
 */
export interface RateLimitAcquireRequest {
    /** HTTP method of the outgoing Fluxer request */
    readonly method: string
    /** Opaque route key pairing the normalized endpoint identity with its provisional bucket */
    readonly routeKey: string
    /** Log-safe route template without resource IDs, tokens or query strings */
    readonly routeTemplate: string
    /** Provisional bucket key shared by requests before Fluxer returns a server bucket header */
    readonly provisionalBucket: string
    /** Major resource parameters extracted from the request path, such as channel_id or guild_id */
    readonly parameters: Readonly<Record<string, string>>
}

/**
 * Admission decision returned by {@link RateLimitCoordinator.acquire}
 *
 * @category Options
 */
export interface RateLimitGrant {
    /**
     * Optional ID on an immediate grant, echoed in the response report. Use 1 to 64 ASCII letters, digits, underscores or hyphens.
     * The built-in server returns one with every immediate grant. A custom coordinator that does the same can match each report
     * to its grant and tell which requests are still in flight, so it can add back the requests Fluxer refilled.
     * When a newer local rate limit holds the granted request back, the client keeps a grant with an ID for up to 5 seconds
     * and sends the request with it. Without an ID the client asks again, and the first grant gets no report
     */
    readonly requestId?: string
    /** Required wait in milliseconds before dispatching, or 0 when the request may proceed now */
    readonly delayMs: number
    /** Whether a positive delay comes from a global rate limit or a route bucket */
    readonly scope?: "global" | "bucket"
}

/**
 * Observed response metadata reported to {@link RateLimitCoordinator.report} after Fluxer answers
 *
 * @category Options
 */
export interface RateLimitReport {
    /**
     * The matching grant's request ID when supplied. It is missing when the coordinator gave no ID or did not answer in time.
     * This value never goes to Fluxer
     */
    readonly requestId?: string
    /** HTTP method of the completed Fluxer request */
    readonly method: string
    /** Opaque route key pairing the normalized endpoint identity with its provisional bucket */
    readonly routeKey: string
    /** Log-safe route template without resource IDs, tokens or query strings */
    readonly routeTemplate: string
    /** Provisional bucket key shared by requests before Fluxer returns a server bucket header */
    readonly provisionalBucket: string
    /** Major resource parameters extracted from the request path, such as channel_id or guild_id */
    readonly parameters: Readonly<Record<string, string>>
    /** HTTP status returned by Fluxer */
    readonly status: number
    /** Fluxer x-ratelimit-bucket header when present */
    readonly bucket?: string
    /** Fluxer x-ratelimit-limit header when present */
    readonly limit?: number
    /** Fluxer x-ratelimit-remaining header when present */
    readonly remaining?: number
    /** Fluxer x-ratelimit-reset-after duration in milliseconds when present */
    readonly resetAfterMs?: number
    /** Confirmed 429 retry wait in milliseconds when present */
    readonly retryAfterMs?: number
    /** Whether Fluxer marked the 429 response as a global rate limit */
    readonly global?: boolean
}

/**
 * Coordinates Fluxer REST rate-limit pacing across separate processes or hosts sharing one bot token.
 * Creation binds and freezes both methods so later caller mutation has no effect. Failures and timeouts fail open
 * and log ratelimit.coordinatorUnavailable at Warn at most once a minute
 *
 * @category Options
 */
export interface RateLimitCoordinator {
    /**
     * Ask whether the outgoing request may proceed now or must wait for a shared bucket or global pause.
     * Abort promptly when signal aborts
     */
    acquire(request: RateLimitAcquireRequest, signal: AbortSignal): Promise<RateLimitGrant>
    /**
     * Report observed Fluxer rate-limit headers and 429 waits after a response arrives.
     * A granted request without a response, such as a cancelled or lost one, gets no report, though Fluxer may have counted it.
     * Reports can arrive in another order than their responses, and never delay the request. Shutdown aborts outstanding reports and waits up to the coordinator timeout for cleanup
     */
    report(observation: RateLimitReport, signal?: AbortSignal): Promise<void>
}

/**
 * Options for {@link createRateLimitCoordinatorServer}
 *
 * @category Options
 */
export interface RateLimitCoordinatorServerOptions {
    /** Bind address for the HTTP server, default 127.0.0.1 */
    readonly host?: string
    /** TCP port to bind, or 0 for an ephemeral OS-assigned port, default 0 */
    readonly port?: number
    /** Optional bearer token verified with crypto.timingSafeEqual on Authorization headers */
    readonly authToken?: string
    /** Maximum accepted JSON request body size in bytes, from 256 through 65,536, default 8,192 */
    readonly maxBodyBytes?: number
    /** Clock function returning epoch milliseconds, defaulting to Date.now */
    readonly now?: () => number
}

/**
 * Running or stopped HTTP/JSON multi-host REST rate-limit coordinator server returned by
 * {@link createRateLimitCoordinatorServer}
 *
 * @category Options
 */
export interface RateLimitCoordinatorServer {
    /** Bound base URL such as http://127.0.0.1:41234 while listening, otherwise null */
    readonly url: string | null
    /** Bound TCP host and port while listening, otherwise null */
    address(): {
        /** Bound host address */
        readonly host: string
        /** Bound TCP port number */
        readonly port: number
    } | null
    /** Bind the HTTP server and resolve with its base URL */
    start(): Promise<string>
    /** Stop accepting requests, close active connections and clear retained bucket state */
    close(): Promise<void>
    /** Async disposable alias for close */
    [Symbol.asyncDispose](): Promise<void>
}

/**
 * Options for {@link createHttpRateLimitCoordinator}
 *
 * @category Options
 */
export interface HttpRateLimitCoordinatorOptions {
    /** Base http: or https: URL of the running coordinator server */
    readonly url: string | URL
    /** Optional bearer token matching the server's authToken */
    readonly authToken?: string
    /** Per-call HTTP timeout in milliseconds, from 10 through 30,000, default 250 */
    readonly timeoutMs?: number
    /** Fetch-compatible HTTP function, defaulting to globalThis.fetch */
    readonly fetch?: (url: string, init: RequestInit) => Promise<Response>
}
