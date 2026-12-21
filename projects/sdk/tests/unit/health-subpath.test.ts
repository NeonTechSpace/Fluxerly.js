import { Server as HttpServer } from "node:http"
import { beforeAll, describe, expect, onTestFinished, test, vi } from "vitest"
import type { ClientDiagnostics, ConnectionState } from "../../src/client.js"
import { ConfigurationError } from "../../src/errors.js"
import { createHealthProbe, evaluateHealth, type HealthDiagnosticsSource } from "../../src/health.js"
import { TestHarness } from "../../src/internal/testing/harness.js"
import type { ShardState } from "../../src/sharding.js"
import { createTestClient } from "../../src/testing.js"
import { modes, setup } from "../support/both-apis.js"
import { fixtureHost } from "../support/loopback.js"
import { settle } from "../support/settle.js"

// Structural sources written before the event intake flag still report readiness from shard state
let baseline: ClientDiagnostics
beforeAll(async () => {
    const fixture = createTestClient()
    const snapshot = fixture.client.diagnostics()
    const { accepting: _, ...events } = snapshot.events
    baseline = { ...snapshot, events }
    await fixture.shutdown()
})

function makeDiagnostics(options: {
    readonly state: ConnectionState
    readonly shards?: readonly ShardState[]
    readonly dropped?: Partial<ClientDiagnostics["counters"]["eventsDropped"]>
}): ClientDiagnostics {
    return {
        ...baseline,
        state: options.state,
        shards: options.shards ?? [{ ...baseline.shards[0]!, state: options.state }],
        counters: {
            ...baseline.counters,
            eventsDropped: { ...baseline.counters.eventsDropped, ...options.dropped },
        },
    }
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

    test("createHealthProbe rejects NUL hosts before calling listen", async () => {
        const listen = vi.spyOn(HttpServer.prototype, "listen")
        onTestFinished(() => listen.mockRestore())
        await using probe = createHealthProbe({ diagnostics: () => baseline }, { host: "127.0.0.1\0bad" })
        await expect(probe.start()).rejects.toBeInstanceOf(TypeError)
        expect(listen).not.toHaveBeenCalled()
        expect(probe.address()).toBeNull()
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
        const received = Promise.withResolvers<void>()
        let requests = 0
        capturedServer!.on("request", () => {
            if (++requests === 4) received.resolve()
        })
        const pendingRequests = [
            fetch(`${baseUrl}/readyz`),
            fetch(`${baseUrl}/readyz`),
            fetch(`${baseUrl}/readyz`),
            fetch(`${baseUrl}/readyz`),
        ]
        await received.promise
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
        const started = Promise.withResolvers<void>()
        capturedServer!.once("request", () => started.resolve())
        const inflight = fetch(`${baseUrl}/readyz`).catch(() => undefined)
        await started.promise
        expect(checkCalls).toBe(2)

        const closeStart = Date.now()
        await probe.close()
        expect(Date.now() - closeStart).toBeLessThan(2_000)
        releaseSecondCheck()
        await inflight
    })

    test.each(modes)("%s drains stay live but refuse readiness even across pending checks", async (mode) => {
        const harness = new TestHarness({})
        onTestFinished(() => void harness.close())
        const client = await setup(mode, harness.clientOptions({}))
        await settle(client.connect())
        expect((await evaluateHealth(client)).ready).toBe(true)

        // Drive the real HTTP listener in memory so the shutdown boundary falls between known request turns
        let server: HttpServer
        const listen = vi.spyOn(HttpServer.prototype, "listen").mockImplementation(function (
            this: HttpServer,
            ...args: unknown[]
        ) {
            server = this
            vi.spyOn(this, "address").mockReturnValue({ address: "fixture", port: 80, family: "IPv4" })
            const bound = args.at(-1)
            if (typeof bound === "function") queueMicrotask(() => bound())
            return this
        })
        onTestFinished(() => {
            listen.mockRestore()
        })
        const get = (url: string) =>
            new Promise<{ status: number; body: unknown }>((resolve) => {
                server.emit(
                    "request",
                    { method: "GET", url, resume() {} },
                    {
                        statusCode: 0,
                        setHeader() {},
                        end(body: string) {
                            resolve({ status: this.statusCode, body: JSON.parse(body) })
                        },
                    },
                )
            })
        const check = Promise.withResolvers<boolean>()
        const checking = Promise.withResolvers<void>()
        const db = vi.fn(() => {
            checking.resolve()
            return check.promise
        })
        const probe = createHealthProbe(client, { checks: { db } })
        onTestFinished(() => probe.close())
        await probe.start()
        const gate = Promise.withResolvers<void>()
        const route = harness.http.respond("POST /channels/:id/messages", async () => {
            await gate.promise
            return { body: harness.fixtures.message() }
        })
        const sending = settle(client.messages.send(harness.fixtures.ids.channel, "before shutdown"))
        await route.next()
        const pendingReport = evaluateHealth(client, { db: () => check.promise })
        const pending = get("/readyz")
        await checking.promise
        const stopping = settle(client.shutdown({ drainMs: 10_000 }))
        try {
            const draining = { alive: true, ready: false, state: "Connected", connectedShards: 1 }
            expect(await evaluateHealth(client, { db })).toMatchObject({ ...draining, checks: {} })
            expect(await get("/readyz")).toMatchObject({ status: 503, body: { ...draining, checks: {} } })
            expect(await get("/livez")).toMatchObject({ status: 200, body: { alive: true } })
            expect(db).toHaveBeenCalledTimes(1)
            check.resolve(true)
            expect(await pendingReport).toMatchObject({ ...draining, checks: { db: { ok: true } } })
            expect(await pending).toMatchObject({ status: 503, body: { ...draining, checks: { db: { ok: true } } } })
        } finally {
            check.resolve(true)
            gate.resolve()
            await Promise.all([sending, stopping])
        }
        expect(await get("/livez")).toMatchObject({ status: 503, body: { alive: false } })
        expect(await get("/readyz")).toMatchObject({ status: 503, body: { ready: false } })
    })
})
