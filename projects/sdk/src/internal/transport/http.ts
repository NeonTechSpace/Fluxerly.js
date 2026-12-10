/**
 * HTTP transport seam: The one fetch-shaped function that REST, instance discovery, OAuth and attachment transfers call.
 * Invariant: The platform implementation looks up the global fetch on every request, so no module captures a transport
 * at import time. Callers always pass their own redirect policy and abort signal, and every transport an SDK owner uses
 * adds exactly one User-Agent header, replacing any caller-built value.
 * Implements [SDK contracts: Connection and recovery](/docs/SDK-CONTRACTS.md#connection-and-recovery)
 */
import { defaultUserAgent } from "./user-agent.js"

/** Fetch-shaped HTTP transport. It must honor init.signal and init.redirect like the platform fetch */
export type HttpTransport = (url: string, init: RequestInit) => Promise<Response>

/** Platform fetch, resolved at call time */
export const platformHttpTransport: HttpTransport = (url, init) => globalThis.fetch(url, init)

/** Case-insensitive check for the User-Agent header name without lowercasing non-matching header names */
function isUserAgentKey(name: string): boolean {
    if (name.length !== 10) return false
    const first = name.charCodeAt(0)
    return (first === 85 || first === 117) && name.toLowerCase() === "user-agent"
}

/** Build one plain header record with User-Agent set, using a fast path for undefined and plain SDK header records */
function headersWithUserAgent(headers: RequestInit["headers"], agent: string): Record<string, string> {
    if (headers === undefined) return { "User-Agent": agent }
    const result: Record<string, string> = {}
    if (headers instanceof Headers) {
        headers.forEach((value, name) => {
            if (!isUserAgentKey(name)) result[name] = value
        })
    } else if (Array.isArray(headers)) {
        new Headers(headers).forEach((value, name) => {
            if (!isUserAgentKey(name)) result[name] = value
        })
    } else {
        for (const name in headers) {
            if (!Object.hasOwn(headers, name) || isUserAgentKey(name)) continue
            result[name] = headers[name]!
        }
    }
    result["User-Agent"] = agent
    return result
}

/**
 * Send every request through a transport with the given User-Agent. A synchronous throw from the wrapped transport
 * becomes a rejected promise, so callers see one failure path for replaced implementations
 */
export function withUserAgent(http: HttpTransport, userAgent: () => string): HttpTransport {
    return (url, init) => {
        try {
            return Promise.resolve(http(url, { ...init, headers: headersWithUserAgent(init.headers, userAgent()) }))
        } catch (error) {
            return Promise.reject(error)
        }
    }
}

/** Platform fetch with the SDK's default User-Agent, used by every owner created without a caller transport */
export const defaultHttpTransport: HttpTransport = withUserAgent(platformHttpTransport, defaultUserAgent)
