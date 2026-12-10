import { Server as HttpServer } from "node:http"
import { describe, expect, onTestFinished, test, vi } from "vitest"
import type { Client as DefaultClient } from "../../src/index.js"
import type { Client as EffectClient } from "../../src/effect.js"
import type { CacheDiagnostic, CacheKind, ClientDiagnostics, ConnectionState } from "../../src/client.js"
import { ConfigurationError } from "../../src/errors.js"
import { createHealthProbe, evaluateHealth, type HealthDiagnosticsSource } from "../../src/health.js"
import type { ShardState } from "../../src/sharding.js"
import { fixtureHost } from "../support/loopback.js"

const emptyCache: CacheDiagnostic = Object.freeze({
    configured: false,
    retainedEntries: 0,
    accountedBytes: 0,
    maxEntries: null,
    maxBytes: null,
    hits: 0,
    misses: 0,
    evictions: Object.freeze({ capacity: 0, expiry: 0 }),
})

const cacheKinds: readonly CacheKind[] = [
    "messages",
    "guilds",
    "members",
    "roles",
    "channels",
    "users",
    "directMessages",
    "emojis",
    "stickers",
    "voiceStates",
]

function makeDiagnostics(options: {
    readonly state: ConnectionState
    readonly shards?: readonly ShardState[]
    readonly dropped?: {
        readonly overflow?: number
        readonly malformed?: number
        readonly collector?: number
        readonly closed?: number
    }
}): ClientDiagnostics {
    const caches = Object.fromEntries(cacheKinds.map((kind) => [kind, emptyCache])) as Record<
        CacheKind,
        CacheDiagnostic
    >
    const shards = options.shards ?? [
        Object.freeze({
            shardId: 0,
            state: options.state,
            gatewayLatencyMs: options.state === "Connected" ? 42 : null,
            recovery: null,
            sessionEpoch: 1,
        }),
    ]
    return Object.freeze({
        state: options.state,
        gatewayLatencyMs: options.state === "Connected" ? 42 : null,
        shards: Object.freeze(shards),
        rest: Object.freeze({
            activeRequests: 1,
            activeCapacity: 8,
            queuedRequests: 0,
            queuedCapacity: 256,
            queuedJsonBytes: 0,
            queuedJsonByteCapacity: 67_108_864,
            rateLimitHold: null,
        }),
        uploads: Object.freeze({ reservedBytes: 0, byteCapacity: 104_857_600 }),
        gatewayRequests: Object.freeze({ activeRequests: 0, activeCapacity: 4 }),
        events: Object.freeze({
            subscriptions: 2,
            messageCollectors: 0,
            reactionCollectors: 0,
            activeHandlers: 0,
            queuedEvents: 0,
            queuedBytes: 0,
        }),
        caches: Object.freeze(caches),
        counters: Object.freeze({
            handlerFailures: 0,
            hookFailures: 0,
            reportsDropped: 0,
            eventsDropped: Object.freeze({
                overflow: options.dropped?.overflow ?? 0,
                malformed: options.dropped?.malformed ?? 0,
                collector: options.dropped?.collector ?? 0,
                closed: options.dropped?.closed ?? 0,
            }),
            eventsDroppedByEvent: Object.freeze({}),
            cacheChangesDropped: 0,
            protocolFailures: 0,
            unknownDispatches: 0,
            unknownOpcodes: 0,
            restRetries: 0,
            rateLimitWaits: 0,
            restBusy: 0,
            reconnects: 0,
            resumes: 0,
            sinkFailures: 0,
            cleanupFailures: 0,
            commandRejections: 0,
            unmatchedCommands: 0,
        }),
    })
}

describe("health subpath", () => {
    test("evaluateHealth computes liveness, readiness, shard counts, dropped events and custom checks without leaking secrets", async () => {
        const connectedClient: HealthDiagnosticsSource = {
            diagnostics: () =>
                makeDiagnostics({
                    state: "Connected",
                    shards: [
                        { shardId: 0, state: "Connected", gatewayLatencyMs: 25, recovery: null, sessionEpoch: 1 },
                        { shardId: 1, state: "Connected", gatewayLatencyMs: 30, recovery: null, sessionEpoch: 1 },
                    ],
                    dropped: { overflow: 2, malformed: 1, collector: 3, closed: 4 },
                }),
        }

        const okReport = await evaluateHealth(connectedClient, {
            database: async () => true,
            cache: () => ({ ok: true }),
        })
        expect(okReport).toEqual({
            alive: true,
            ready: true,
            state: "Connected",
            connectedShards: 2,
            totalShards: 2,
            droppedEvents: 10,
            checks: { database: { ok: true }, cache: { ok: true } },
        })
        expect(Object.isFrozen(okReport)).toBe(true)

        // Failing check carrying a sensitive secret string marks ok: false without leaking the error text
        const failedCheckReport = await evaluateHealth(connectedClient, {
            database: async () => {
                throw new Error("postgres://user:super-secret-password@db.internal/prod")
            },
        })
        expect(failedCheckReport.alive).toBe(true)
        expect(failedCheckReport.ready).toBe(false)
        expect(failedCheckReport.checks).toEqual({ database: { ok: false } })
        expect(JSON.stringify(failedCheckReport)).not.toContain("super-secret-password")

        // Closed client is neither alive nor ready
        const closedClient: HealthDiagnosticsSource = {
            diagnostics: () => makeDiagnostics({ state: "Closed" }),
        }
        const closedReport = await evaluateHealth(closedClient)
        expect(closedReport.alive).toBe(false)
        expect(closedReport.ready).toBe(false)

        // Partial shard connectivity is alive but not ready
        const recoveringClient: HealthDiagnosticsSource = {
            diagnostics: () =>
                makeDiagnostics({
                    state: "Recovering",
                    shards: [
                        { shardId: 0, state: "Connected", gatewayLatencyMs: 20, recovery: null, sessionEpoch: 1 },
                        { shardId: 1, state: "Recovering", gatewayLatencyMs: null, recovery: null, sessionEpoch: 1 },
                    ],
                }),
        }
        const recoveringReport = await evaluateHealth(recoveringClient)
        expect(recoveringReport.alive).toBe(true)
        expect(recoveringReport.ready).toBe(false)
        expect(recoveringReport.connectedShards).toBe(1)
        expect(recoveringReport.totalShards).toBe(2)
    })

    test("createHealthProbe serves /livez and /readyz with zero PII leakage and clean disposal", async () => {
        let currentState: ConnectionState = "Connecting"
        let dependencyHealthy = true
        const client: HealthDiagnosticsSource = {
            diagnostics: () => makeDiagnostics({ state: currentState }),
        }

        const host = await fixtureHost()
        const probe = createHealthProbe(client, {
            host,
            port: 0,
            checks: {
                db: async () => {
                    if (!dependencyHealthy) throw new Error("Bot secret-token-canary leaked in db error")
                    return true
                },
            },
        })
        onTestFinished(async () => {
            await probe.close()
        })

        expect(probe.address()).toBeNull()
        expect(probe.url).toBeNull()

        const baseUrl = await probe.start()
        const bound = probe.address()
        expect(bound).not.toBeNull()
        expect(bound?.host).toBe(host)
        expect(bound?.port).toBeGreaterThan(0)
        expect(probe.url).toBe(baseUrl)

        // Connecting: /livez is 200, /readyz is 503
        const liveConnecting = await fetch(`${baseUrl}/livez`)
        expect(liveConnecting.status).toBe(200)
        expect(await liveConnecting.json()).toMatchObject({ alive: true, state: "Connecting" })

        const readyConnecting = await fetch(`${baseUrl}/readyz`)
        expect(readyConnecting.status).toBe(503)
        expect(await readyConnecting.json()).toMatchObject({ alive: true, ready: false, state: "Connecting" })

        // Connected + check passes: /readyz is 200
        currentState = "Connected"
        const readyOk = await fetch(`${baseUrl}/readyz`)
        expect(readyOk.status).toBe(200)
        expect(await readyOk.json()).toMatchObject({
            alive: true,
            ready: true,
            state: "Connected",
            checks: { db: { ok: true } },
        })

        // Custom check throws secret text: /readyz is 503 with ZERO secret text in body
        dependencyHealthy = false
        const readyCheckFail = await fetch(`${baseUrl}/readyz`)
        expect(readyCheckFail.status).toBe(503)
        const failText = await readyCheckFail.text()
        expect(failText).not.toContain("secret-token-canary")
        expect(JSON.parse(failText)).toMatchObject({
            alive: true,
            ready: false,
            checks: { db: { ok: false } },
        })

        // Closed state: both /livez and /readyz return 503
        currentState = "Closed"
        const liveClosed = await fetch(`${baseUrl}/livez`)
        expect(liveClosed.status).toBe(503)
        expect(await liveClosed.json()).toMatchObject({ alive: false, state: "Closed" })

        // HEAD, 404 and 405 handling
        const headLive = await fetch(`${baseUrl}/livez`, { method: "HEAD" })
        expect(headLive.status).toBe(503)
        expect(await headLive.text()).toBe("")

        const notFound = await fetch(`${baseUrl}/unknown`)
        expect(notFound.status).toBe(404)

        const methodNotAllowed = await fetch(`${baseUrl}/livez`, { method: "POST" })
        expect(methodNotAllowed.status).toBe(405)
        expect(methodNotAllowed.headers.get("allow")).toBe("GET, HEAD")
        expect(methodNotAllowed.headers.get("connection")?.toLowerCase()).toBe("close")

        await probe.close()
        expect(probe.address()).toBeNull()
        expect(probe.url).toBeNull()
    })

    test("createHealthProbe validates options synchronously", () => {
        const client: HealthDiagnosticsSource = {
            diagnostics: () => makeDiagnostics({ state: "Connected" }),
        }
        expect(() => createHealthProbe(client, { port: 70_000 })).toThrow(ConfigurationError)
        expect(() => createHealthProbe(client, { livePath: "livez" })).toThrow(ConfigurationError)
        expect(() => createHealthProbe(client, { livePath: "/same", readyPath: "/same" })).toThrow(ConfigurationError)
    })

    test("evaluateHealth requires at least one shard for readiness and avoids __proto__ prototype mutation", async () => {
        const zeroShardClient: HealthDiagnosticsSource = {
            diagnostics: () => makeDiagnostics({ state: "Connected", shards: [] }),
        }
        const zeroReport = await evaluateHealth(zeroShardClient)
        expect(zeroReport.alive).toBe(true)
        expect(zeroReport.ready).toBe(false)
        expect(zeroReport.totalShards).toBe(0)

        const connectedClient: HealthDiagnosticsSource = {
            diagnostics: () => makeDiagnostics({ state: "Connected" }),
        }
        const protoChecks: Record<string, () => boolean> = {}
        Object.defineProperty(protoChecks, "__proto__", {
            value: () => true,
            enumerable: true,
            configurable: true,
        })
        const protoReport = await evaluateHealth(connectedClient, protoChecks)
        expect(protoReport.ready).toBe(true)
        expect(Object.getPrototypeOf(protoReport.checks)).toBe(Object.prototype)
        expect(Object.hasOwn(protoReport.checks, "__proto__")).toBe(true)
    })

    test("createHealthProbe attaches a persistent post-bind error listener, coalesces concurrent /readyz checks and aborts pending timers on close", async () => {
        const client: HealthDiagnosticsSource = {
            diagnostics: () => makeDiagnostics({ state: "Connected" }),
        }

        let capturedServer: HttpServer | undefined
        const originalListen = HttpServer.prototype.listen
        const listenSpy = vi.spyOn(HttpServer.prototype, "listen").mockImplementation(function (
            this: HttpServer,
            ...args: Parameters<HttpServer["listen"]>
        ) {
            capturedServer = this
            return originalListen.apply(this, args)
        })
        onTestFinished(() => {
            listenSpy.mockRestore()
        })

        let checkCalls = 0
        let releaseCheck!: () => void
        let checkGate = new Promise<void>((resolve) => {
            releaseCheck = resolve
        })

        const host = await fixtureHost()
        const probe = createHealthProbe(client, {
            host,
            port: 0,
            checkTimeoutMs: 30_000,
            checks: {
                db: async () => {
                    checkCalls++
                    await checkGate
                    return true
                },
            },
        })
        onTestFinished(async () => {
            releaseCheck()
            await probe.close()
        })

        const baseUrl = await probe.start()
        expect(capturedServer).toBeDefined()
        // Emitting a runtime server error after start must NOT throw an unhandled error event
        expect(() => capturedServer!.emit("error", new Error("EMFILE"))).not.toThrow()

        // Concurrent /readyz requests single-flight coalesce onto one check evaluation
        const pendingRequests = [
            fetch(`${baseUrl}/readyz`),
            fetch(`${baseUrl}/readyz`),
            fetch(`${baseUrl}/readyz`),
            fetch(`${baseUrl}/readyz`),
        ]
        await new Promise((resolve) => setTimeout(resolve, 25))
        expect(checkCalls).toBe(1)
        releaseCheck()
        const responses = await Promise.all(pendingRequests)
        for (const res of responses) {
            expect(res.status).toBe(200)
            expect(await res.json()).toMatchObject({ ready: true, checks: { db: { ok: true } } })
        }

        // After settling, a new /readyz runs a fresh evaluation, and probe.close() aborts its pending timer promptly
        let releaseSecondCheck!: () => void
        checkGate = new Promise<void>((resolve) => {
            releaseSecondCheck = resolve
        })
        const inflight = fetch(`${baseUrl}/readyz`).catch(() => undefined)
        await new Promise((resolve) => setTimeout(resolve, 25))
        expect(checkCalls).toBe(2)

        const closeStart = Date.now()
        await probe.close()
        expect(Date.now() - closeStart).toBeLessThan(2_000)
        releaseSecondCheck()
        await inflight
    })

    test("default and Effect SDK Client types satisfy health probe interfaces without casts", () => {
        const checkDefault = (client: DefaultClient) => ({
            eval: evaluateHealth(client),
            probe: createHealthProbe(client),
        })
        const checkEffect = (client: EffectClient) => ({
            eval: evaluateHealth(client),
            probe: createHealthProbe(client),
        })
        expect(typeof checkDefault).toBe("function")
        expect(typeof checkEffect).toBe("function")
    })
})
