/**
 * Zero-dependency HTTP/JSON multi-host REST rate-limit coordinator server and client.
 * Invariant: The server reuses Fluxerly's bounded RateLimits state machine, caps every request body at maxBodyBytes
 * (default 8 KiB), verifies optional bearer tokens with crypto.timingSafeEqual, and validates every JSON field before
 * updating rate state. The HTTP client always bounds calls with AbortSignal.any and fails open to { delayMs: 0 } on
 * any network error, timeout, non-2xx response or malformed grant.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import { ConfigurationError } from "#sdk/errors"
import type {
    HttpRateLimitCoordinatorOptions,
    RateLimitAcquireRequest,
    RateLimitCoordinator,
    RateLimitCoordinatorServer,
    RateLimitCoordinatorServerOptions,
    RateLimitGrant,
    RateLimitReport,
} from "#sdk/rate-limit-coordinator"
import { record } from "../decode/primitives.js"
import { RateLimits, type RateBucketKey, type RateRoute, type RateRouteKey } from "../rate-limits.js"
import { readBoundedText, type BoundedTextResult } from "../response-json.js"
import { unsupportedKeyHint } from "../suggest.js"
import type { IncomingMessage, Server, ServerResponse } from "../transport/coordinator-server.js"
import { platformHttpTransport } from "../transport/http.js"

const defaultHost = "127.0.0.1"
const defaultPort = 0
const defaultMaxBodyBytes = 8_192
const minimumMaxBodyBytes = 256
const maximumMaxBodyBytes = 65_536
const defaultCoordinatorTimeoutMs = 250
const minimumCoordinatorTimeoutMs = 10
const maximumCoordinatorTimeoutMs = 30_000
const maxResponseBodyBytes = 8_192
const maxParametersCount = 16
const maxParameterLength = 128
const maximumReportedDelayMs = 86_400_000
const serverOptionKeys = ["host", "port", "authToken", "maxBodyBytes", "now"] as const
const clientOptionKeys = ["url", "authToken", "timeoutMs", "fetch"] as const

function validAuthToken(value: unknown): value is string {
    return typeof value === "string" && value.length > 0 && /^[\x21-\x7e]+$/.test(value)
}

function rejectUnknownOptions(options: Record<string, unknown>, supported: readonly string[], label: string): void {
    const unsupported = Reflect.ownKeys(options).find((key) => typeof key !== "string" || !supported.includes(key))
    if (unsupported !== undefined)
        throw new ConfigurationError(
            "rateLimitCoordinator",
            typeof unsupported === "string"
                ? `Unsupported ${label} option ${JSON.stringify(unsupported)}`
                : `${label.charAt(0).toUpperCase()}${label.slice(1)} options must not contain symbol keys`,
            { hint: unsupportedKeyHint(typeof unsupported === "string" ? unsupported : "", supported) },
        )
}

const unavailableListeners = new WeakMap<RateLimitCoordinator, Set<(error: unknown) => void>>()

/** Subscribe to fail-open unavailability notices emitted by a built-in HTTP coordinator */
export function onCoordinatorUnavailable(
    coordinator: RateLimitCoordinator,
    listener: (error: unknown) => void,
): () => void {
    const listeners = unavailableListeners.get(coordinator)
    if (!listeners) return () => {}
    listeners.add(listener)
    return () => {
        listeners.delete(listener)
    }
}

/** Share the unavailable-listener registry when restConfiguration binds and freezes a coordinator wrapper */
export function aliasCoordinatorUnavailable(source: RateLimitCoordinator, target: RateLimitCoordinator): void {
    const listeners = unavailableListeners.get(source)
    if (listeners) unavailableListeners.set(target, listeners)
}

function notifyUnavailable(coordinator: RateLimitCoordinator, error: unknown): void {
    const listeners = unavailableListeners.get(coordinator)
    if (!listeners) return
    for (const listener of listeners) {
        try {
            listener(error)
        } catch {
            // allow-silent: Diagnostic listeners never interfere with fail-open REST execution
        }
    }
}

interface CoordinatorCrypto {
    readonly createHash: typeof import("node:crypto").createHash
    readonly timingSafeEqual: typeof import("node:crypto").timingSafeEqual
}

function tokenDigest(cryptoModule: CoordinatorCrypto, value: string): Buffer {
    return cryptoModule.createHash("sha256").update(value, "utf8").digest()
}

function validBearerToken(
    cryptoModule: CoordinatorCrypto,
    header: string | undefined,
    expected: string,
    expectedDigest: Buffer,
): boolean {
    if (header === undefined || !header.startsWith("Bearer ")) return false
    const presented = header.slice("Bearer ".length)
    const presentedDigest = tokenDigest(cryptoModule, presented)
    const digestMatches = cryptoModule.timingSafeEqual(presentedDigest, expectedDigest)
    const lengthMatches = Buffer.byteLength(presented, "utf8") === Buffer.byteLength(expected, "utf8")
    return digestMatches && lengthMatches
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
    if (response.destroyed || response.writableEnded) return
    const body = JSON.stringify(payload)
    response.statusCode = status
    response.setHeader("Content-Type", "application/json; charset=utf-8")
    response.setHeader("Content-Length", String(Buffer.byteLength(body)))
    response.end(body)
}

type BodyReadResult =
    { readonly kind: "ok"; readonly value: unknown } | { readonly kind: "tooLarge" } | { readonly kind: "invalidJson" }

function readJsonBody(request: IncomingMessage, maxBytes: number): Promise<BodyReadResult> {
    const contentLength = request.headers["content-length"]
    if (contentLength !== undefined) {
        if (!/^\d+$/.test(contentLength) || Number(contentLength) > maxBytes) {
            request.pause()
            return Promise.resolve({ kind: "tooLarge" })
        }
    }
    if (request.destroyed && !request.complete) return Promise.resolve({ kind: "invalidJson" })
    return new Promise((resolve) => {
        const chunks: Buffer[] = []
        let total = 0
        let settled = false
        const finish = (result: BodyReadResult) => {
            if (settled) return
            settled = true
            request.off("data", onData)
            request.off("end", onEnd)
            request.off("error", onError)
            request.off("close", onClose)
            resolve(result)
        }
        const onData = (chunk: Buffer | string) => {
            if (settled) return
            const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk
            total += buffer.length
            if (total > maxBytes) {
                request.pause()
                finish({ kind: "tooLarge" })
                return
            }
            chunks.push(buffer)
        }
        const onEnd = () => {
            if (settled) return
            try {
                const text = Buffer.concat(chunks, total).toString("utf8")
                finish({ kind: "ok", value: JSON.parse(text) as unknown })
            } catch {
                // allow-silent: Malformed JSON is answered with HTTP 400 by the route handler
                finish({ kind: "invalidJson" })
            }
        }
        const onError = () => {
            // allow-silent: Aborted client bodies produce an invalid-JSON rejection without crashing the server
            finish({ kind: "invalidJson" })
        }
        const onClose = () => {
            if (!settled && !request.complete) finish({ kind: "invalidJson" })
        }
        request.on("data", onData)
        request.on("end", onEnd)
        request.on("error", onError)
        request.on("close", onClose)
    })
}

function validShortString(value: unknown, min: number, max: number): value is string {
    return typeof value === "string" && value.length >= min && value.length <= max
}

function validParameters(value: unknown): value is Readonly<Record<string, string>> {
    if (!record(value)) return false
    const entries = Object.entries(value)
    if (entries.length > maxParametersCount) return false
    for (const [key, item] of entries) {
        if (!validShortString(key, 1, maxParameterLength) || !validShortString(item, 0, maxParameterLength))
            return false
    }
    return true
}

const acquireKeys = new Set(["method", "routeKey", "routeTemplate", "provisionalBucket", "parameters"])
function validRequestId(value: unknown): value is string {
    return typeof value === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(value)
}

const reportKeys = new Set([
    "requestId",
    "method",
    "routeKey",
    "routeTemplate",
    "provisionalBucket",
    "parameters",
    "status",
    "bucket",
    "limit",
    "remaining",
    "resetAfterMs",
    "retryAfterMs",
    "global",
])

function parseAcquireRequest(value: unknown): RateLimitAcquireRequest | undefined {
    if (!record(value)) return undefined
    for (const key of Object.keys(value)) if (!acquireKeys.has(key)) return undefined
    if (
        !validShortString(value.method, 1, 16) ||
        !validShortString(value.routeKey, 1, 512) ||
        !validShortString(value.routeTemplate, 1, 512) ||
        !validShortString(value.provisionalBucket, 1, 256) ||
        !validParameters(value.parameters)
    )
        return undefined
    return {
        method: value.method,
        routeKey: value.routeKey,
        routeTemplate: value.routeTemplate,
        provisionalBucket: value.provisionalBucket,
        parameters: value.parameters,
    }
}

function validOptionalNonNegativeInt(value: unknown): boolean {
    return value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
}

function validOptionalDelayMs(value: unknown): boolean {
    return (
        value === undefined ||
        (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= maximumReportedDelayMs)
    )
}

function parseReportRequest(value: unknown): RateLimitReport | undefined {
    if (!record(value)) return undefined
    for (const key of Object.keys(value)) if (!reportKeys.has(key)) return undefined
    if (value.requestId !== undefined && !validRequestId(value.requestId)) return undefined
    if (
        !validShortString(value.method, 1, 16) ||
        !validShortString(value.routeKey, 1, 512) ||
        !validShortString(value.routeTemplate, 1, 512) ||
        !validShortString(value.provisionalBucket, 1, 256) ||
        !validParameters(value.parameters) ||
        typeof value.status !== "number" ||
        !Number.isSafeInteger(value.status) ||
        value.status < 100 ||
        value.status > 599
    )
        return undefined
    if (
        value.bucket !== undefined &&
        (!validShortString(value.bucket, 1, 128) || !/^[a-zA-Z0-9_-]{1,128}$/.test(value.bucket))
    )
        return undefined
    if (!validOptionalNonNegativeInt(value.limit)) return undefined
    if (!validOptionalNonNegativeInt(value.remaining)) return undefined
    if (!validOptionalDelayMs(value.resetAfterMs)) return undefined
    if (!validOptionalDelayMs(value.retryAfterMs)) return undefined
    if (value.global !== undefined && typeof value.global !== "boolean") return undefined
    return {
        method: value.method,
        routeKey: value.routeKey,
        routeTemplate: value.routeTemplate,
        provisionalBucket: value.provisionalBucket,
        parameters: value.parameters,
        status: value.status,
        ...(value.requestId === undefined ? {} : { requestId: value.requestId }),
        ...(value.bucket === undefined ? {} : { bucket: value.bucket }),
        ...(value.limit === undefined ? {} : { limit: value.limit as number }),
        ...(value.remaining === undefined ? {} : { remaining: value.remaining as number }),
        ...(value.resetAfterMs === undefined ? {} : { resetAfterMs: value.resetAfterMs as number }),
        ...(value.retryAfterMs === undefined ? {} : { retryAfterMs: value.retryAfterMs as number }),
        ...(value.global === undefined ? {} : { global: value.global }),
    }
}

function toRateRoute(
    request: Pick<RateLimitAcquireRequest, "routeKey" | "provisionalBucket" | "parameters">,
): RateRoute {
    const separator = request.routeKey.indexOf("|")
    const endpoint = (separator === -1 ? request.routeKey : request.routeKey.slice(0, separator)) as RateBucketKey
    return {
        key: request.routeKey as RateRouteKey,
        endpoint,
        provisional: request.provisionalBucket as RateBucketKey,
        parameters: request.parameters,
    }
}

/** Validate a coordinator grant returned by either the built-in HTTP client or a custom coordinator */
export function parseRateLimitGrant(value: unknown): RateLimitGrant | undefined {
    if (!record(value)) return undefined
    const delayMs = value.delayMs
    if (
        typeof delayMs !== "number" ||
        !Number.isSafeInteger(delayMs) ||
        delayMs < 0 ||
        delayMs > maximumReportedDelayMs
    )
        return undefined
    const scope = value.scope
    if (scope !== undefined && scope !== "global" && scope !== "bucket") return undefined
    const requestId = value.requestId
    if (requestId !== undefined && (delayMs !== 0 || !validRequestId(requestId))) return undefined
    return { delayMs, ...(scope === undefined ? {} : { scope }), ...(requestId === undefined ? {} : { requestId }) }
}

function formatHostForUrl(host: string): string {
    return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host
}

function closeHttpServer(target: Server): Promise<void> {
    return new Promise<void>((resolve) => {
        target.closeAllConnections?.()
        try {
            target.close(() => resolve())
        } catch {
            // allow-silent: Closing a server that failed before listening resolves cleanly
            resolve()
        }
    })
}

/**
 * Create a zero-dependency HTTP/JSON multi-host REST rate-limit coordinator server backed by RateLimits
 *
 * @category Sharding and supervision
 */
export function createRateLimitCoordinatorServer(
    options: RateLimitCoordinatorServerOptions = {},
): RateLimitCoordinatorServer {
    if (!record(options))
        throw new ConfigurationError("rateLimitCoordinator", "Rate-limit coordinator server options must be an object")
    rejectUnknownOptions(options, serverOptionKeys, "rate-limit coordinator server")
    const host = options.host ?? defaultHost
    if (typeof host !== "string" || host.trim().length === 0)
        throw new ConfigurationError("rateLimitCoordinator", "The coordinator server host must be a non-empty string")
    const port = options.port ?? defaultPort
    if (typeof port !== "number" || !Number.isSafeInteger(port) || port < 0 || port > 65_535)
        throw new ConfigurationError(
            "rateLimitCoordinator",
            "The coordinator server port must be an integer from 0 through 65,535",
        )
    const authToken = options.authToken
    if (authToken !== undefined && !validAuthToken(authToken))
        throw new ConfigurationError(
            "rateLimitCoordinator",
            "The coordinator server authToken must be a non-empty printable ASCII string without whitespace or control characters",
        )
    const maxBodyBytes = options.maxBodyBytes ?? defaultMaxBodyBytes
    if (
        typeof maxBodyBytes !== "number" ||
        !Number.isSafeInteger(maxBodyBytes) ||
        maxBodyBytes < minimumMaxBodyBytes ||
        maxBodyBytes > maximumMaxBodyBytes
    )
        throw new ConfigurationError(
            "rateLimitCoordinator",
            `The coordinator server maxBodyBytes must be an integer from ${minimumMaxBodyBytes} through ${maximumMaxBodyBytes}`,
        )
    const getNow = options.now ?? Date.now
    if (typeof getNow !== "function")
        throw new ConfigurationError("rateLimitCoordinator", "The coordinator server now option must be a function")

    let expectedDigest: Buffer | undefined
    let cryptoModule: CoordinatorCrypto | undefined
    const rates = new RateLimits()
    let globalUntil = 0
    let server: Server | undefined
    let boundAddress: { readonly host: string; readonly port: number } | null = null
    let boundUrl: string | null = null
    let closed = false
    let startPromise: Promise<string> | undefined
    let closePromise: Promise<void> | undefined

    const isAuthorized = (header: string | undefined): boolean =>
        authToken === undefined ||
        (cryptoModule !== undefined &&
            expectedDigest !== undefined &&
            validBearerToken(cryptoModule, header, authToken, expectedDigest))

    const handleRequest = async (request: IncomingMessage, response: ServerResponse) => {
        const method = request.method ?? ""
        const pathname = (request.url ?? "/").split("?")[0]
        if (method === "GET" && pathname === "/health") {
            const inspected = rates.inspect()
            const globalPauseMs = Math.max(0, Math.ceil(globalUntil - getNow()))
            sendJson(response, 200, { ok: true, buckets: inspected.buckets, globalPauseMs })
            return
        }
        if (method === "POST" && (pathname === "/v1/acquire" || pathname === "/v1/report")) {
            if (!isAuthorized(request.headers.authorization)) {
                request.resume()
                sendJson(response, 401, { error: "unauthorized" })
                return
            }
            const body = await readJsonBody(request, maxBodyBytes)
            if (body.kind === "tooLarge") {
                response.setHeader("Connection", "close")
                sendJson(response, 413, { error: "payload_too_large" })
                response.once("finish", () => {
                    if (!request.complete && !request.destroyed) request.destroy()
                })
                return
            }
            if (body.kind === "invalidJson") {
                sendJson(response, 400, { error: "invalid_json" })
                return
            }
            const now = getNow()
            if (pathname === "/v1/acquire") {
                const parsed = parseAcquireRequest(body.value)
                if (!parsed) {
                    sendJson(response, 400, { error: "invalid_request" })
                    return
                }
                const route = toRateRoute(parsed)
                const globalDelay = Math.max(0, Math.ceil(globalUntil - now))
                const routeUntil = rates.wait(route, now)
                const routeDelay = routeUntil > now ? Math.ceil(routeUntil - now) : 0
                if (globalDelay > 0 && globalDelay >= routeDelay) {
                    sendJson(response, 200, { delayMs: globalDelay, scope: "global" })
                    return
                }
                if (routeDelay > 0) {
                    sendJson(response, 200, { delayMs: routeDelay, scope: "bucket" })
                    return
                }
                const requestId = rates.reserveRemote(route, now)
                sendJson(response, 200, { delayMs: 0, requestId })
                return
            }
            const parsed = parseReportRequest(body.value)
            if (!parsed) {
                sendJson(response, 400, { error: "invalid_request" })
                return
            }
            const route = toRateRoute(parsed)
            const attempt = rates.begin(route, parsed.requestId)
            const headers = new Headers()
            if (parsed.bucket !== undefined) headers.set("x-ratelimit-bucket", parsed.bucket)
            if (parsed.limit !== undefined) headers.set("x-ratelimit-limit", String(parsed.limit))
            if (parsed.remaining !== undefined) headers.set("x-ratelimit-remaining", String(parsed.remaining))
            if (parsed.resetAfterMs !== undefined && parsed.resetAfterMs > 0)
                headers.set("x-ratelimit-reset-after", String(parsed.resetAfterMs / 1_000))
            // Use a lightweight Response-compatible view for RateLimits.observe without allocating body streams
            const target = rates.observe(attempt, { headers } as Response, now)
            if (parsed.global === true && parsed.retryAfterMs !== undefined && parsed.retryAfterMs > 0) {
                globalUntil = Math.max(globalUntil, now + Math.ceil(parsed.retryAfterMs))
            } else if (parsed.status === 429 && parsed.retryAfterMs !== undefined && parsed.retryAfterMs > 0) {
                rates.pause(target, now + Math.ceil(parsed.retryAfterMs), now, attempt.sequence)
            }
            response.statusCode = 204
            response.end()
            return
        }
        request.resume()
        sendJson(response, 404, { error: "not_found" })
    }

    const instance: RateLimitCoordinatorServer = {
        get url(): string | null {
            return boundUrl
        },
        address() {
            return boundAddress
        },
        start(): Promise<string> {
            if (closed) return Promise.reject(new Error("The rate-limit coordinator server has already closed"))
            if (boundUrl !== null) return Promise.resolve(boundUrl)
            if (startPromise !== undefined) return startPromise
            let settled = false
            let pending: Promise<string> | undefined
            pending = (async (): Promise<string> => {
                // Load Node HTTP server and crypto modules lazily so Fetch-only clients never pull node:http or node:crypto
                const [serverTransport, nodeCrypto] = await Promise.all([
                    import("../transport/coordinator-server.js"),
                    authToken === undefined ? Promise.resolve(undefined) : import("node:crypto"),
                ])
                if (closed) {
                    settled = true
                    if (startPromise === pending) startPromise = undefined
                    throw new Error("The rate-limit coordinator server closed while starting")
                }
                if (authToken !== undefined && nodeCrypto !== undefined) {
                    cryptoModule = nodeCrypto
                    expectedDigest = tokenDigest(nodeCrypto, authToken)
                }
                return await new Promise<string>((resolve, reject) => {
                    const httpServer = serverTransport.createServer((req, res) => {
                        void handleRequest(req, res).catch(() => {
                            // allow-silent: Unexpected per-request faults answer 500 without crashing the sidecar process
                            if (!res.headersSent) sendJson(res, 500, { error: "internal_error" })
                            else res.end()
                        })
                    })
                    const ignoreRuntimeError = () => {
                        // allow-silent: Post-listen socket and accept errors must not crash the process with an uncaught error event
                    }
                    const failStart = (error: unknown) => {
                        settled = true
                        httpServer.off("error", failStart)
                        httpServer.on("error", ignoreRuntimeError)
                        if (startPromise === pending) startPromise = undefined
                        reject(error)
                    }
                    httpServer.once("error", failStart)
                    try {
                        httpServer.listen(serverTransport.listenOptions(host, port), () => {
                            httpServer.off("error", failStart)
                            httpServer.on("error", ignoreRuntimeError)
                            if (closed) {
                                settled = true
                                if (startPromise === pending) startPromise = undefined
                                void closeHttpServer(httpServer).then(() => {
                                    reject(new Error("The rate-limit coordinator server closed while starting"))
                                })
                                return
                            }
                            const info = httpServer.address()
                            if (info === null || typeof info === "string") {
                                settled = true
                                if (startPromise === pending) startPromise = undefined
                                void closeHttpServer(httpServer).then(() => {
                                    reject(new Error("The rate-limit coordinator server did not bind to a TCP address"))
                                })
                                return
                            }
                            server = httpServer
                            boundAddress = Object.freeze({ host: info.address, port: info.port })
                            boundUrl = `http://${formatHostForUrl(info.address)}:${info.port}`
                            settled = true
                            if (startPromise === pending) startPromise = undefined
                            resolve(boundUrl)
                        })
                    } catch (error) {
                        failStart(error)
                    }
                })
            })()
            if (!settled) startPromise = pending
            return pending
        },
        close(): Promise<void> {
            if (closePromise !== undefined) return closePromise
            closed = true
            boundAddress = null
            boundUrl = null
            rates.clear()
            globalUntil = 0
            const active = server
            server = undefined
            const pendingStart = startPromise
            closePromise = (async () => {
                if (pendingStart !== undefined) {
                    await pendingStart.catch(() => {
                        // allow-silent: Startup failure or close-during-start is reported to start() callers
                    })
                }
                const remaining = active ?? server
                server = undefined
                if (remaining !== undefined) await closeHttpServer(remaining)
            })()
            return closePromise
        },
        [Symbol.asyncDispose](): Promise<void> {
            return instance.close()
        },
    }
    return instance
}

async function readBoundedResponseText(
    response: Response,
    maxBytes: number,
    signal?: AbortSignal,
): Promise<BoundedTextResult> {
    const contentLength = response.headers.get("content-length")
    if (contentLength !== null && (!/^\d+$/.test(contentLength) || Number(contentLength) > maxBytes)) {
        await response.body?.cancel().catch(() => {
            // allow-silent: Oversized coordinator response is discarded and fails open
        })
        return { kind: "tooLarge" }
    }
    return readBoundedText(response, {
        maxBytes,
        signal,
        fatal: true,
        ignoreCleanupErrors: true,
    })
}

/**
 * Create a fail-open HTTP/JSON RateLimitCoordinator client targeting a RateLimitCoordinatorServer
 *
 * @category Sharding and supervision
 */
export function createHttpRateLimitCoordinator(options: HttpRateLimitCoordinatorOptions): RateLimitCoordinator {
    if (!record(options))
        throw new ConfigurationError("rateLimitCoordinator", "HTTP rate-limit coordinator options must be an object")
    rejectUnknownOptions(options, clientOptionKeys, "HTTP rate-limit coordinator")
    const rawUrlInput = options.url
    if (typeof rawUrlInput !== "string" && !(rawUrlInput instanceof URL))
        throw new ConfigurationError(
            "rateLimitCoordinator",
            "The HTTP rate-limit coordinator url must be a valid http: or https: URL",
        )
    const rawUrl = rawUrlInput instanceof URL ? rawUrlInput.href : rawUrlInput
    let parsedUrl: URL
    try {
        parsedUrl = new URL(rawUrl)
    } catch {
        // allow-silent: Invalid URL is reported via ConfigurationError without quoting the rejected input
        throw new ConfigurationError(
            "rateLimitCoordinator",
            "The HTTP rate-limit coordinator url must be a valid http: or https: URL",
        )
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:")
        throw new ConfigurationError(
            "rateLimitCoordinator",
            "The HTTP rate-limit coordinator url must use the http: or https: scheme",
        )
    if (parsedUrl.username !== "" || parsedUrl.password !== "")
        throw new ConfigurationError(
            "rateLimitCoordinator",
            "The HTTP rate-limit coordinator url must not contain credentials",
        )
    if (parsedUrl.search !== "" || parsedUrl.hash !== "" || rawUrl.includes("?") || rawUrl.includes("#"))
        throw new ConfigurationError(
            "rateLimitCoordinator",
            "The HTTP rate-limit coordinator url must not contain a query string or fragment",
        )
    const authToken = options.authToken
    if (authToken !== undefined && !validAuthToken(authToken))
        throw new ConfigurationError(
            "rateLimitCoordinator",
            "The HTTP rate-limit coordinator authToken must be a non-empty printable ASCII string without whitespace or control characters",
        )
    const timeoutMs = options.timeoutMs ?? defaultCoordinatorTimeoutMs
    if (
        typeof timeoutMs !== "number" ||
        !Number.isSafeInteger(timeoutMs) ||
        timeoutMs < minimumCoordinatorTimeoutMs ||
        timeoutMs > maximumCoordinatorTimeoutMs
    )
        throw new ConfigurationError(
            "coordinatorTimeoutMs",
            `The HTTP rate-limit coordinator timeoutMs must be an integer from ${minimumCoordinatorTimeoutMs} through ${maximumCoordinatorTimeoutMs} ms`,
        )
    const httpFetch = options.fetch ?? platformHttpTransport
    if (typeof httpFetch !== "function")
        throw new ConfigurationError("rateLimitCoordinator", "The HTTP rate-limit coordinator fetch must be a function")

    const baseUrl = parsedUrl.href.replace(/\/+$/, "")
    const baseHeaders: Record<string, string> = {
        "Content-Type": "application/json",
        ...(authToken === undefined ? {} : { Authorization: `Bearer ${authToken}` }),
    }

    const coordinator: RateLimitCoordinator = Object.freeze({
        async acquire(request: RateLimitAcquireRequest, signal: AbortSignal): Promise<RateLimitGrant> {
            if (signal.aborted) return { delayMs: 0 }
            const combined = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
            try {
                const response = await httpFetch(`${baseUrl}/v1/acquire`, {
                    method: "POST",
                    headers: baseHeaders,
                    body: JSON.stringify(request),
                    redirect: "error",
                    signal: combined,
                })
                if (!response.ok) {
                    await response.body?.cancel().catch(() => {
                        // allow-silent: Non-2xx coordinator responses fail open below
                    })
                    notifyUnavailable(coordinator, new Error(`Rate-limit coordinator returned HTTP ${response.status}`))
                    return { delayMs: 0 }
                }
                const read = await readBoundedResponseText(response, maxResponseBodyBytes, combined)
                if (read.kind !== "ok") {
                    if (read.kind === "aborted") {
                        if (!signal.aborted)
                            notifyUnavailable(coordinator, new Error("Rate-limit coordinator response body timed out"))
                        return { delayMs: 0 }
                    }
                    const reason =
                        read.kind === "tooLarge"
                            ? "Rate-limit coordinator response exceeded size cap"
                            : read.kind === "missing"
                              ? "Rate-limit coordinator returned an empty response body"
                              : read.kind === "invalidUtf8"
                                ? "Rate-limit coordinator returned invalid UTF-8"
                                : "Rate-limit coordinator response body timed out"
                    notifyUnavailable(coordinator, new Error(reason))
                    return { delayMs: 0 }
                }
                const grant = parseRateLimitGrant(JSON.parse(read.text) as unknown)
                if (grant === undefined) {
                    notifyUnavailable(coordinator, new Error("Rate-limit coordinator returned an invalid grant"))
                    return { delayMs: 0 }
                }
                return grant
            } catch (error) {
                if (!signal.aborted) notifyUnavailable(coordinator, error)
                return { delayMs: 0 }
            }
        },
        async report(observation: RateLimitReport, signal?: AbortSignal): Promise<void> {
            if (signal?.aborted) return
            const timeoutSignal = AbortSignal.timeout(timeoutMs)
            const combined = signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal])
            try {
                const response = await httpFetch(`${baseUrl}/v1/report`, {
                    method: "POST",
                    headers: baseHeaders,
                    body: JSON.stringify(observation),
                    redirect: "error",
                    signal: combined,
                })
                await response.body?.cancel().catch(() => {
                    // allow-silent: Report response body is discarded after completion
                })
                if (!response.ok) {
                    notifyUnavailable(coordinator, new Error(`Rate-limit coordinator returned HTTP ${response.status}`))
                }
            } catch (error) {
                if (!signal?.aborted) notifyUnavailable(coordinator, error)
            }
        },
    })
    unavailableListeners.set(coordinator, new Set())
    return coordinator
}
