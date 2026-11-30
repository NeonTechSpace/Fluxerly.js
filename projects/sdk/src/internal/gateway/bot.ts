/**
 * Bot gateway information request: Reads GET /gateway/bot and projects Fluxer's GatewayBotResponse.
 * Invariant: The operation is a fresh bot-token read with no cache retention, and rejects non-WebSocket URLs or
 * out-of-range shard and session-start counts rather than forwarding malformed gateway metadata.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import type { GatewayBotInfo, GatewaySessionStartLimit } from "#sdk/gateway"
import { integerInRange, nonNegativeInteger, record } from "../decode/primitives.js"

/** Validated bot-gateway read request. Shared REST owns admission, retries and cleanup */
export interface GatewayBotRequest<A> {
    readonly path: "/gateway/bot"
    readonly method: "GET"
    readonly status: 200
    readonly decode: (value: unknown) => A | undefined
}

/** Whether a provider gateway URL is a parseable ws or wss URL without embedded credentials */
function gatewayWebSocketUrl(value: unknown): value is string {
    if (typeof value !== "string" || value.length === 0) return false
    try {
        const parsed = new URL(value)
        return (parsed.protocol === "wss:" || parsed.protocol === "ws:") && !parsed.username && !parsed.password
    } catch {
        // allow-silent: An unparsable URL makes the gateway response invalid
        return false
    }
}

function decodeSessionStartLimit(value: unknown): GatewaySessionStartLimit | undefined {
    if (
        !record(value) ||
        !nonNegativeInteger(value.total) ||
        !nonNegativeInteger(value.remaining) ||
        !nonNegativeInteger(value.reset_after) ||
        !integerInRange(value.max_concurrency, 1, Number.MAX_SAFE_INTEGER)
    )
        return undefined
    return Object.freeze({
        total: value.total,
        remaining: value.remaining,
        resetAfterMs: value.reset_after,
        maxConcurrency: value.max_concurrency,
    })
}

function decodeGatewayBot(value: unknown): GatewayBotInfo | undefined {
    if (!record(value) || !gatewayWebSocketUrl(value.url) || !integerInRange(value.shards, 1, Number.MAX_SAFE_INTEGER))
        return undefined
    const sessionStartLimit = decodeSessionStartLimit(value.session_start_limit)
    if (!sessionStartLimit) return undefined
    return Object.freeze({
        url: value.url,
        shards: value.shards,
        sessionStartLimit,
    })
}

/** Fetch live gateway URL, recommended shard count and session start limit values without caching */
export function gatewayBot(): GatewayBotRequest<GatewayBotInfo> {
    return {
        path: "/gateway/bot",
        method: "GET",
        status: 200,
        decode: decodeGatewayBot,
    }
}
