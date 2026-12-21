/// <reference lib="esnext.disposable" preserve="true" />
/**
 * Production liveness and readiness evaluation and a zero-dependency loopback HTTP health probe server backed by
 * `client.diagnostics()`.
 * Import from `@neontechspace/fluxerly/health` to expose `/livez` and `/readyz` probes with zero personal or secret data
 *
 * @packageDocumentation
 */
/* cspell:words livez readyz */
// Invariant: HTTP probes use `#sdk/internal/transport/coordinator-server` exclusively, bind `127.0.0.1` by default,
// and emit only bounded boolean, state and counter fields with zero tokens, IDs, payloads or raw error messages.
// Implements [SDK contracts: Logging and diagnostics](/docs/SDK-CONTRACTS.md)
import type { ClientDiagnostics, ConnectionState } from "#sdk/client"
import { ConfigurationError } from "#sdk/errors"
import { integerInRange, record } from "#sdk/internal/decode/primitives"
import {
    createServer,
    listenOptions,
    type IncomingMessage,
    type Server,
    type ServerResponse,
} from "#sdk/internal/transport/coordinator-server"

const defaultHost = "127.0.0.1"
const defaultPort = 0
const defaultLivePath = "/livez"
const defaultReadyPath = "/readyz"
const defaultCheckTimeoutMs = 5_000
const probeOptionKeys = new Set(["host", "port", "checks", "checkTimeoutMs", "livePath", "readyPath"])

/**
 * Minimal client interface accepted by {@link evaluateHealth} and {@link createHealthProbe}, satisfied by both
 * Fluxerly's default Client and Effect Client
 *
 * @category Logging and diagnostics
 */
export interface HealthDiagnosticsSource {
    /** Return a frozen local diagnostics snapshot without performing network requests */
    diagnostics(): ClientDiagnostics
}

/**
 * Outcome returned by a custom readiness check function
 *
 * @category Logging and diagnostics
 */
export type HealthCheckReturn =
    | boolean
    | {
          /** Whether the checked dependency is ready */
          readonly ok: boolean
      }

/**
 * Synchronous or asynchronous readiness check evaluated during {@link evaluateHealth} and `/readyz` probes
 *
 * @category Logging and diagnostics
 */
export type HealthCheck = () => HealthCheckReturn | PromiseLike<HealthCheckReturn>

/**
 * Map of named custom readiness checks evaluated alongside client diagnostics
 *
 * @category Logging and diagnostics
 */
export type HealthChecks = Readonly<Record<string, HealthCheck>>

/**
 * Frozen, PII-free result of one custom readiness check
 *
 * @category Logging and diagnostics
 */
export interface HealthCheckResult {
    /** Whether the check succeeded within its timeout */
    readonly ok: boolean
}

/**
 * Options for {@link evaluateHealth}
 *
 * @category Options
 */
export interface EvaluateHealthOptions {
    /** Maximum milliseconds to wait for each custom readiness check before marking it failed, 1 through 60,000, default 5,000 */
    readonly checkTimeoutMs?: number
}

/**
 * Frozen, PII-free health summary produced by {@link evaluateHealth}
 *
 * @category Logging and diagnostics
 */
export interface HealthReport {
    /** True while the client has not reached the Closed state */
    readonly alive: boolean
    /** True when event intake is open, the client and all local shards are Connected, at least one shard exists and every custom check passes */
    readonly ready: boolean
    /** Current aggregate client connection state */
    readonly state: ConnectionState
    /** Number of locally owned shards currently in the Connected state */
    readonly connectedShards: number
    /** Total number of locally owned shards reported by diagnostics */
    readonly totalShards: number
    /** Sum of dropped events across overflow, malformed, collector and closed counters */
    readonly droppedEvents: number
    /** Frozen outcomes by check name. Empty when event intake has already stopped and the checks were skipped */
    readonly checks: Readonly<Record<string, HealthCheckResult>>
}

/**
 * Options for {@link createHealthProbe}
 *
 * @category Options
 */
export interface HealthProbeOptions extends EvaluateHealthOptions {
    /** Bind host address for the HTTP health server, default 127.0.0.1 */
    readonly host?: string
    /** TCP port to bind, or 0 for an ephemeral OS-assigned port, default 0 */
    readonly port?: number
    /** Optional named readiness checks evaluated on `/readyz` requests */
    readonly checks?: HealthChecks
    /** HTTP path serving the liveness probe, must start with `/`, default `/livez` */
    readonly livePath?: string
    /** HTTP path serving the readiness probe, must start with `/`, default `/readyz` */
    readonly readyPath?: string
}

/**
 * Bound TCP address returned by {@link HealthProbe.address}
 *
 * @category Logging and diagnostics
 */
export interface HealthProbeAddress {
    /** Bound host address */
    readonly host: string
    /** Bound TCP port number */
    readonly port: number
}

/**
 * Zero-dependency HTTP liveness and readiness probe server returned by {@link createHealthProbe}
 *
 * @category Logging and diagnostics
 */
export interface HealthProbe extends AsyncDisposable {
    /** Base URL such as `http://127.0.0.1:41234` while listening, otherwise null */
    readonly url: string | null
    /** Bound host and port while listening, otherwise null */
    address(): HealthProbeAddress | null
    /** Bind the HTTP server and resolve with its base URL */
    start(): Promise<string>
    /** Stop accepting probe requests and close active connections */
    close(): Promise<void>
    /** Async disposable alias for close */
    [Symbol.asyncDispose](): Promise<void>
}

function isPlainObject(value: unknown): boolean {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

function validateChecks(checks: HealthChecks | undefined): readonly (readonly [string, HealthCheck])[] {
    if (checks === undefined) return []
    if (!isPlainObject(checks))
        throw new ConfigurationError("configuration", "Health checks must be an object mapping names to functions")
    const entries: (readonly [string, HealthCheck])[] = []
    for (const [name, fn] of Object.entries(checks)) {
        if (name.trim().length === 0)
            throw new ConfigurationError("name", "Health check names must be non-empty strings")
        if (typeof fn !== "function")
            throw new ConfigurationError("handler", `Health check "${name}" must be a function`)
        entries.push([name, fn])
    }
    return entries
}

async function runSingleCheck(fn: HealthCheck, timeoutMs: number, signal?: AbortSignal): Promise<HealthCheckResult> {
    if (signal?.aborted) return Object.freeze({ ok: false })
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    const checkPromise = Promise.resolve()
        .then(() => fn())
        .then(
            (value) => ({ settled: true as const, value }),
            () => {
                // allow-silent: Failing custom readiness checks report ok: false without leaking error text or secrets
                return { settled: false as const }
            },
        )
    try {
        const outcome = await Promise.race([
            checkPromise,
            new Promise<"__timeout__">((resolve) => {
                timer = setTimeout(() => resolve("__timeout__"), timeoutMs)
                timer.unref?.()
                if (signal !== undefined) {
                    onAbort = () => resolve("__timeout__")
                    signal.addEventListener("abort", onAbort, { once: true })
                }
            }),
        ])
        if (outcome === "__timeout__" || !outcome.settled) return Object.freeze({ ok: false })
        if (typeof outcome.value === "boolean") return Object.freeze({ ok: outcome.value })
        if (record(outcome.value) && typeof outcome.value.ok === "boolean")
            return Object.freeze({ ok: outcome.value.ok })
        return Object.freeze({ ok: false })
    } finally {
        if (timer !== undefined) clearTimeout(timer)
        if (signal !== undefined && onAbort !== undefined) signal.removeEventListener("abort", onAbort)
    }
}

function totalDroppedEvents(diagnostics: ClientDiagnostics): number {
    const dropped = diagnostics.counters.eventsDropped
    return dropped.overflow + dropped.malformed + dropped.collector + dropped.closed
}

async function runChecks(
    checkEntries: readonly (readonly [string, HealthCheck])[],
    checkTimeoutMs: number,
    signal?: AbortSignal,
): Promise<HealthReport["checks"]> {
    const settled = await Promise.all(
        checkEntries.map(async ([name, fn]) => [name, await runSingleCheck(fn, checkTimeoutMs, signal)] as const),
    )
    return Object.freeze(Object.fromEntries(settled))
}

function healthReport(diag: ClientDiagnostics, checks: HealthReport["checks"] = Object.freeze({})): HealthReport {
    const state = diag.state
    const alive = state !== "Closed"
    const totalShards = diag.shards.length
    let connectedShards = 0
    for (const shard of diag.shards) {
        if (shard.state === "Connected") connectedShards++
    }
    const droppedEvents = totalDroppedEvents(diag)

    const ready =
        diag.events.accepting !== false &&
        state === "Connected" &&
        totalShards > 0 &&
        connectedShards === totalShards &&
        Object.values(checks).every((check) => check.ok)

    return Object.freeze({
        alive,
        ready,
        state,
        connectedShards,
        totalShards,
        droppedEvents,
        checks,
    })
}

async function evaluateHealthInternal(
    client: HealthDiagnosticsSource,
    check?: () => Promise<HealthReport["checks"]>,
): Promise<HealthReport> {
    const initial = client.diagnostics()
    if (!check || initial.events.accepting === false) return healthReport(initial)
    const checks = await check()
    // A drain, disconnect or closure can begin while a dependency check is pending
    return healthReport(client.diagnostics(), checks)
}

/**
 * Evaluate client liveness and readiness from `client.diagnostics()` and optional custom readiness checks.
 * A draining client is alive but unready even while Connected. Checks are skipped when event intake has stopped.
 * When checks run, diagnostics are read again after they settle so the report reflects the latest client state.
 * Never throws on check failures and returns a frozen PII-free {@link HealthReport}
 *
 * @category Logging and diagnostics
 */
export async function evaluateHealth(
    client: HealthDiagnosticsSource,
    checks?: HealthChecks,
    options?: EvaluateHealthOptions,
): Promise<HealthReport> {
    if (!isPlainObject(client) || typeof client.diagnostics !== "function")
        throw new ConfigurationError("configuration", "Health evaluation requires a client with a diagnostics() method")
    if (options !== undefined && !isPlainObject(options))
        throw new ConfigurationError("configuration", "Health evaluation options must be an object")
    const checkTimeoutMs = options?.checkTimeoutMs ?? defaultCheckTimeoutMs
    if (!integerInRange(checkTimeoutMs, 1, 60_000))
        throw new ConfigurationError("timeoutMs", "The checkTimeoutMs option must be an integer from 1 through 60,000")
    const checkEntries = validateChecks(checks)
    return evaluateHealthInternal(
        client,
        checkEntries.length ? () => runChecks(checkEntries, checkTimeoutMs) : undefined,
    )
}

function formatHostForUrl(host: string): string {
    return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host
}

function closeHttpServer(server: Server): Promise<void> {
    return new Promise((resolve) => {
        try {
            server.close(() => resolve())
            if (typeof server.closeAllConnections === "function") server.closeAllConnections()
        } catch {
            // allow-silent: Closing a server that never listened resolves cleanly
            resolve()
        }
    })
}

function sendJsonResponse(
    response: ServerResponse,
    status: number,
    payload: HealthReport | Omit<HealthReport, "ready" | "checks"> | { readonly error: string },
    headOnly: boolean,
): void {
    if (response.destroyed || response.writableEnded) return
    const body = JSON.stringify(payload)
    response.statusCode = status
    response.setHeader("Content-Type", "application/json; charset=utf-8")
    response.setHeader("Cache-Control", "no-store")
    response.setHeader("Content-Length", String(Buffer.byteLength(body)))
    if (headOnly) response.end()
    else response.end(body)
}

function validateProbePath(value: string, label: string): string {
    if (
        typeof value !== "string" ||
        !value.startsWith("/") ||
        value.includes("?") ||
        value.includes("#") ||
        /\s/.test(value)
    )
        throw new ConfigurationError("configuration", `${label} must be a single path starting with "/"`)
    return value
}

/**
 * Create a zero-dependency HTTP liveness and readiness probe server backed by `#sdk/internal/transport/coordinator-server`.
 * Binds `127.0.0.1` by default, serves `/livez` (HTTP 200 while alive, 503 if Closed) and `/readyz` (HTTP 200 when
 * Connected with open event intake, at least one local shard, all shards connected and custom checks passing, 503
 * otherwise). During a drain, new readiness requests return 503 without waiting on checks already in progress.
 * Concurrent requests share only the checks and read fresh diagnostics on completion.
 * Responses never include tokens, raw error messages or payloads
 *
 * @category Logging and diagnostics
 */
export function createHealthProbe(client: HealthDiagnosticsSource, options: HealthProbeOptions = {}): HealthProbe {
    if (!isPlainObject(client) || typeof client.diagnostics !== "function")
        throw new ConfigurationError("configuration", "Health probe requires a client with a diagnostics() method")
    if (!isPlainObject(options)) throw new ConfigurationError("configuration", "Health probe options must be an object")
    for (const key of Object.keys(options)) {
        if (!probeOptionKeys.has(key))
            throw new ConfigurationError("configuration", `Unsupported health probe option ${JSON.stringify(key)}`)
    }
    const host = options.host ?? defaultHost
    if (typeof host !== "string" || host.trim().length === 0)
        throw new ConfigurationError("configuration", "Health probe host must be a non-empty string")
    const port = options.port ?? defaultPort
    if (!integerInRange(port, 0, 65_535))
        throw new ConfigurationError("configuration", "Health probe port must be an integer from 0 through 65,535")
    const checkTimeoutMs = options.checkTimeoutMs ?? defaultCheckTimeoutMs
    if (!integerInRange(checkTimeoutMs, 1, 60_000))
        throw new ConfigurationError("timeoutMs", "The checkTimeoutMs option must be an integer from 1 through 60,000")
    const livePath = validateProbePath(options.livePath ?? defaultLivePath, "Health probe livePath")
    const readyPath = validateProbePath(options.readyPath ?? defaultReadyPath, "Health probe readyPath")
    if (livePath === readyPath)
        throw new ConfigurationError("configuration", "Health probe livePath and readyPath must be distinct")
    const validatedChecks = validateChecks(options.checks)

    let server: Server | undefined
    let boundAddress: HealthProbeAddress | null = null
    let boundUrl: string | null = null
    let closed = false
    let startPromise: Promise<string> | undefined
    let closePromise: Promise<void> | undefined
    let inFlightReady: Promise<HealthReport["checks"]> | undefined
    const closeController = new AbortController()

    const evaluateReadySingleFlight = (): Promise<HealthReport["checks"]> => {
        if (inFlightReady !== undefined) return inFlightReady
        const current = runChecks(validatedChecks, checkTimeoutMs, closeController.signal).finally(() => {
            if (inFlightReady === current) inFlightReady = undefined
        })
        inFlightReady = current
        return current
    }

    const handleRequest = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
        request.resume()
        const method = request.method ?? ""
        const headOnly = method === "HEAD"
        if (method !== "GET" && !headOnly) {
            response.setHeader("Allow", "GET, HEAD")
            response.setHeader("Connection", "close")
            sendJsonResponse(response, 405, { error: "method_not_allowed" }, false)
            return
        }
        const pathname = (request.url ?? "/").split("?")[0]
        if (pathname === livePath) {
            const report = healthReport(client.diagnostics())
            sendJsonResponse(
                response,
                report.alive ? 200 : 503,
                {
                    alive: report.alive,
                    state: report.state,
                    connectedShards: report.connectedShards,
                    totalShards: report.totalShards,
                    droppedEvents: report.droppedEvents,
                },
                headOnly,
            )
            return
        }
        if (pathname === readyPath) {
            const report = await evaluateHealthInternal(
                client,
                validatedChecks.length ? evaluateReadySingleFlight : undefined,
            )
            sendJsonResponse(response, report.ready ? 200 : 503, report, headOnly)
            return
        }
        sendJsonResponse(response, 404, { error: "not_found" }, headOnly)
    }

    const onServerRuntimeError = () => {
        // Persistent error listener prevents unhandled EventEmitter errors from crashing the host process
    }

    const probe: HealthProbe = {
        get url(): string | null {
            return boundUrl
        },
        address(): HealthProbeAddress | null {
            return boundAddress
        },
        start(): Promise<string> {
            if (closed) return Promise.reject(new Error("The health probe server has already closed"))
            if (boundUrl !== null) return Promise.resolve(boundUrl)
            if (startPromise !== undefined) return startPromise
            let settled = false
            let pending: Promise<string> | undefined
            pending = new Promise<string>((resolve, reject) => {
                const httpServer = createServer((req, res) => {
                    void handleRequest(req, res).catch(() => {
                        // allow-silent: Unexpected probe faults answer 503 without exposing internal errors
                        if (!res.headersSent)
                            sendJsonResponse(res, 503, { error: "unavailable" }, req.method === "HEAD")
                        else res.end()
                    })
                })
                const failStart = (error: unknown) => {
                    settled = true
                    httpServer.off("error", failStart)
                    if (startPromise === pending) startPromise = undefined
                    reject(error)
                }
                httpServer.once("error", failStart)
                try {
                    httpServer.listen(listenOptions(host, port), () => {
                        httpServer.off("error", failStart)
                        httpServer.on("error", onServerRuntimeError)
                        if (closed) {
                            settled = true
                            if (startPromise === pending) startPromise = undefined
                            void closeHttpServer(httpServer).then(() => {
                                reject(new Error("The health probe server closed while starting"))
                            })
                            return
                        }
                        const info = httpServer.address()
                        if (info === null || typeof info === "string") {
                            settled = true
                            if (startPromise === pending) startPromise = undefined
                            void closeHttpServer(httpServer).then(() => {
                                reject(new Error("The health probe server did not bind to a TCP address"))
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
            if (!settled) startPromise = pending
            return pending
        },
        close(): Promise<void> {
            if (closePromise !== undefined) return closePromise
            closed = true
            closeController.abort()
            boundAddress = null
            boundUrl = null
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
            return probe.close()
        },
    }
    return probe
}
