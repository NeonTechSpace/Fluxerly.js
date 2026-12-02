/**
 * REST scheduling and transport option validation for one client.
 * Invariant: Validation reads caller options once, copies them and starts no network work. Every limit is an integer
 * within its documented bounds, replacement transports are functions, and every returned transport sends exactly one
 * User-Agent: The caller's value or the SDK default.
 * Implements [SDK contracts: Connection and recovery](/docs/SDK-CONTRACTS.md#connection-and-recovery)
 */
import { ConfigurationError } from "#sdk/errors"
import type { RateLimitCoordinator } from "#sdk/rate-limit-coordinator"
import type { WebSocketLike, WebSocketOptions } from "#sdk/rest"
import { maximumTimerMs } from "../clock.js"
import { record } from "../decode/primitives.js"
import { readCaller } from "../defects.js"
import { unsupportedKeyHint } from "../suggest.js"
import {
    defaultTransport,
    defaultUserAgent,
    platformHttpTransport,
    platformSocketFactory,
    userAgentMaxLength,
    validUserAgent,
    withSocketUserAgent,
    withUserAgent,
    type GatewaySocket,
    type HttpTransport,
    type Transport,
} from "../transport/index.js"
import { aliasCoordinatorUnavailable } from "./http-coordinator.js"

/** Validated REST scheduling limits and the default operation deadline */
export interface RestConfiguration {
    /** Concurrent Fluxer API requests, including signed upload parts, before scaling by the local shard count */
    readonly concurrency: number
    /** Whether the caller omitted concurrency, so it scales with the local shard count */
    readonly concurrencyScales: boolean
    /** Concurrent attachment downloads, in slots separate from API requests */
    readonly mediaConcurrency: number
    /** Requests that may wait for a slot or a rate-limit window */
    readonly maxQueued: number
    /** JSON request-body bytes waiting requests may hold together */
    readonly queuedJsonMaxBytes: number
    /** Deadline for an operation that omits timeoutMs */
    readonly defaultTimeoutMs: number
    /** Optional multi-host REST rate-limit coordinator */
    readonly rateLimitCoordinator?: RateLimitCoordinator | undefined
    /** Maximum time to wait for one rateLimitCoordinator call before failing open */
    readonly coordinatorTimeoutMs?: number | undefined
}

/** Default concurrent API requests for each local shard */
export const concurrencyPerShard = 4
/** Largest concurrency, and the ceiling of the scaled default */
export const maximumConcurrency = 64

export const defaultRestConfiguration: RestConfiguration = Object.freeze({
    concurrency: concurrencyPerShard,
    concurrencyScales: true,
    mediaConcurrency: 4,
    maxQueued: 256,
    queuedJsonMaxBytes: 67_108_864,
    defaultTimeoutMs: 30_000,
    rateLimitCoordinator: undefined,
    coordinatorTimeoutMs: 250,
})

/** Inclusive bounds and the ConfigurationError text for each numeric REST limit */
const restBounds = {
    concurrency: [1, maximumConcurrency, "The option rest.concurrency must be an integer from 1 through 64"],
    mediaConcurrency: [1, 64, "The option rest.mediaConcurrency must be an integer from 1 through 64"],
    maxQueued: [1, 65_536, "The option rest.maxQueued must be an integer from 1 through 65,536"],
    queuedJsonMaxBytes: [
        65_536,
        268_435_456,
        "The option rest.queuedJsonMaxBytes must be an integer from 65,536 through 268,435,456 bytes",
    ],
    defaultTimeoutMs: [
        1,
        maximumTimerMs,
        "The option rest.defaultTimeoutMs must be an integer from 1 through 2,147,483,647 ms",
    ],
    coordinatorTimeoutMs: [
        10,
        30_000,
        "The option rest.coordinatorTimeoutMs must be an integer from 10 through 30,000 ms",
    ],
} as const satisfies Record<
    Exclude<keyof RestConfiguration, "concurrencyScales" | "rateLimitCoordinator">,
    readonly [number, number, string]
>

/** Configuration fields this module reports. The public field union lists each of them */
type OptionField =
    "rest" | "transport" | "rateLimitCoordinator" | keyof typeof restBounds | "fetch" | "webSocket" | "userAgent"

const configurationError = (field: OptionField, message: string, hint?: string) =>
    new ConfigurationError(field, message, hint === undefined ? undefined : { hint })

/** Validate the rest client option */
export function restConfiguration(value: unknown): RestConfiguration | ConfigurationError {
    if (value === undefined) return defaultRestConfiguration
    if (!record(value)) return configurationError("rest", "The option rest must be an object")
    const keys = [...Object.keys(restBounds), "rateLimitCoordinator"]
    const unsupported = Object.keys(value).find((key) => !keys.includes(key))
    if (unsupported !== undefined)
        return configurationError(
            "rest",
            `Unsupported rest option ${JSON.stringify(unsupported)}`,
            unsupportedKeyHint(unsupported, keys),
        )
    const result: Record<string, unknown> = { ...defaultRestConfiguration }
    for (const [field, [minimum, maximum, message]] of Object.entries(restBounds) as [
        keyof typeof restBounds,
        (typeof restBounds)[keyof typeof restBounds],
    ][]) {
        const setting = value[field]
        if (setting === undefined) continue
        if (typeof setting !== "number" || !Number.isSafeInteger(setting) || setting < minimum || setting > maximum)
            return configurationError(field, message)
        result[field] = setting
    }
    const rawCoordinator = value.rateLimitCoordinator
    if (rawCoordinator !== undefined) {
        if (
            !record(rawCoordinator) ||
            typeof rawCoordinator.acquire !== "function" ||
            typeof rawCoordinator.report !== "function"
        ) {
            return configurationError(
                "rateLimitCoordinator",
                'The option "rest.rateLimitCoordinator" must be an object with acquire and report functions',
                "Pass createHttpRateLimitCoordinator(options) or an object with acquire and report functions",
            )
        }
        const bound: RateLimitCoordinator = Object.freeze({
            acquire: (rawCoordinator.acquire as RateLimitCoordinator["acquire"]).bind(rawCoordinator),
            report: (rawCoordinator.report as RateLimitCoordinator["report"]).bind(rawCoordinator),
        })
        aliasCoordinatorUnavailable(rawCoordinator as unknown as RateLimitCoordinator, bound)
        result.rateLimitCoordinator = bound
    }
    // An explicit concurrency is used as given, whatever the shard count
    if (value.concurrency !== undefined) result.concurrencyScales = false
    return Object.freeze(result as unknown as RestConfiguration)
}

/**
 * Validate the transport client option, then wrap the implementations. Only reading the caller settings is marked as
 * application input, so the caller must run this under a defect boundary
 */
export function transportConfiguration(value: unknown): Transport | ConfigurationError {
    if (value === undefined) return defaultTransport
    if (!record(value)) return configurationError("transport", "The option transport must be an object")
    const transportKeys = ["fetch", "webSocket", "userAgent"] as const
    const read = readCaller(
        ():
            | { readonly unsupported: string }
            | {
                  readonly unsupported?: undefined
                  readonly fetch: unknown
                  readonly webSocket: unknown
                  readonly userAgent: unknown
              } => {
            const unsupported = Object.keys(value).find((key) => !(transportKeys as readonly string[]).includes(key))
            if (unsupported !== undefined) return { unsupported }
            const { fetch, webSocket, userAgent } = value
            return { fetch, webSocket, userAgent }
        },
    )
    if (read.unsupported !== undefined)
        return configurationError(
            "transport",
            `Unsupported transport option ${JSON.stringify(read.unsupported)}`,
            unsupportedKeyHint(read.unsupported, transportKeys),
        )
    const { fetch, webSocket, userAgent } = read
    if (fetch !== undefined && typeof fetch !== "function")
        return configurationError("fetch", "The option transport.fetch must be a function")
    if (webSocket !== undefined && typeof webSocket !== "function")
        return configurationError("webSocket", "The option transport.webSocket must be a function")
    if (userAgent !== undefined && !validUserAgent(userAgent))
        return configurationError(
            "userAgent",
            `The option transport.userAgent must contain 1 through ${userAgentMaxLength} printable ASCII characters without leading or trailing spaces`,
        )
    const agent = userAgent === undefined ? defaultUserAgent : () => userAgent
    const http = fetch === undefined ? platformHttpTransport : (fetch as HttpTransport)
    // WebSocketLike and GatewaySocket describe the same ws subset
    const sockets =
        webSocket === undefined
            ? platformSocketFactory
            : (webSocket as (url: string, options: WebSocketOptions) => WebSocketLike & GatewaySocket)
    return Object.freeze({ http: withUserAgent(http, agent), sockets: withSocketUserAgent(sockets, agent) })
}
