import { describe, expect, test } from "vitest"
import type { Client as DefaultClient, ClientOptions } from "../../src/index.js"
import type { Client as EffectClient } from "../../src/effect.js"
import type { CacheDiagnostic, CacheKind, ClientDiagnostics } from "../../src/client.js"
import { ConfigurationError } from "../../src/errors.js"
import {
    createMetricsObserver,
    type MetricAttributes,
    type MetricObservableResult,
    type OtelMeter,
} from "../../src/otel.js"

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

function makeDiagnostics(): ClientDiagnostics {
    const emptyCache: CacheDiagnostic = Object.freeze({
        configured: true,
        retainedEntries: 3,
        accountedBytes: 256,
        maxEntries: 100,
        maxBytes: 10_000,
        hits: 5,
        misses: 1,
        evictions: Object.freeze({ capacity: 0, expiry: 0 }),
    })
    const caches = Object.fromEntries(cacheKinds.map((kind) => [kind, emptyCache])) as Record<
        CacheKind,
        CacheDiagnostic
    >
    return Object.freeze({
        state: "Connected",
        gatewayLatencyMs: 35,
        shards: Object.freeze([
            { shardId: 0, state: "Connected" as const, gatewayLatencyMs: 35, recovery: null, sessionEpoch: 1 },
            { shardId: 1, state: "Connected" as const, gatewayLatencyMs: 28, recovery: null, sessionEpoch: 1 },
        ]),
        rest: Object.freeze({
            activeRequests: 2,
            activeCapacity: 8,
            queuedRequests: 1,
            queuedCapacity: 256,
            queuedJsonBytes: 512,
            queuedJsonByteCapacity: 67_108_864,
            rateLimitHold: null,
        }),
        uploads: Object.freeze({ reservedBytes: 0, byteCapacity: 104_857_600 }),
        gatewayRequests: Object.freeze({ activeRequests: 0, activeCapacity: 4 }),
        events: Object.freeze({
            subscriptions: 4,
            messageCollectors: 0,
            reactionCollectors: 0,
            activeHandlers: 2,
            queuedEvents: 3,
            queuedBytes: 1024,
        }),
        caches: Object.freeze(caches),
        counters: Object.freeze({
            handlerFailures: 1,
            hookFailures: 0,
            reportsDropped: 0,
            eventsDropped: Object.freeze({ overflow: 1, malformed: 2, collector: 0, closed: 0 }),
            eventsDroppedByEvent: Object.freeze({}),
            cacheChangesDropped: 0,
            protocolFailures: 0,
            unknownDispatches: 0,
            unknownOpcodes: 0,
            restRetries: 1,
            rateLimitWaits: 2,
            restBusy: 0,
            reconnects: 1,
            resumes: 1,
            sinkFailures: 0,
            cleanupFailures: 0,
            commandRejections: 0,
            unmatchedCommands: 0,
        }),
    })
}

describe("otel subpath", () => {
    test("createMetricsObserver aggregates all SDK Observation types into snapshots and Prometheus exposition text", () => {
        const metrics = createMetricsObserver({
            prefix: "bot_sdk",
            latencyBucketsMs: [10, 50, 200],
            diagnostics: () => makeDiagnostics(),
        })

        metrics.observe({
            type: "rest",
            method: "POST",
            route: "/channels/:id/messages",
            status: 200,
            durationMs: 42,
            attempt: 1,
            queuedMs: 5,
        })
        metrics.observe({
            type: "rest",
            method: "POST",
            route: "/channels/:id/messages",
            status: 503,
            durationMs: 180,
            attempt: 2,
        })
        metrics.observe({ type: "restOperation", method: "POST", route: "/channels/:id/messages", outcome: "unknown" })
        metrics.observe({
            type: "rest",
            method: "GET",
            route: "/guilds/:id",
            status: null,
            durationMs: 12,
            attempt: 1,
        })
        metrics.observe({
            type: "rateLimit",
            method: "POST",
            route: "/channels/:id/messages",
            waitMs: 120,
            global: false,
            pause: "bucket",
            proactive: true,
        })
        metrics.observe({
            type: "rateLimit",
            method: "POST",
            route: "/channels/:id/messages",
            waitMs: 500,
            global: true,
            pause: "client",
            proactive: false,
        })
        metrics.observe({ type: "reconnect", shardId: 0 })
        metrics.observe({ type: "resume", shardId: 0, outageMs: 150 })
        metrics.observe({ type: "newSession", shardId: 1, outageMs: 700 })
        metrics.observe({
            type: "handler",
            event: "messageCreate",
            command: "ping",
            subscriptionId: "messageCreate#1",
            shardId: 0,
            durationMs: 8,
            outcome: "success",
        })
        metrics.observe({
            type: "handler",
            event: "messageCreate",
            command: "ban",
            subscriptionId: "messageCreate#1",
            shardId: 0,
            durationMs: 65,
            outcome: "failure",
            errorName: "GuildOperationError",
        })

        const snap = metrics.snapshot()
        expect(Object.isFrozen(snap)).toBe(true)
        expect(() => JSON.stringify(snap)).not.toThrow()

        expect(snap.rest.requests).toEqual([
            { labels: { method: "GET", route: "/guilds/:id", status: "error" }, value: 1 },
            { labels: { method: "POST", route: "/channels/:id/messages", status: "200" }, value: 1 },
            { labels: { method: "POST", route: "/channels/:id/messages", status: "503" }, value: 1 },
        ])
        expect(snap.rest.retries).toEqual([{ labels: { method: "POST", route: "/channels/:id/messages" }, value: 1 }])
        expect(snap.rest.operations).toEqual([
            { labels: { method: "POST", route: "/channels/:id/messages", outcome: "unknown" }, value: 1 },
        ])

        const postDuration = snap.rest.durationMs.find((series) => series.labels.method === "POST")
        expect(postDuration).toEqual({
            labels: { method: "POST", route: "/channels/:id/messages" },
            count: 2,
            sum: 222,
            min: 42,
            max: 180,
            buckets: [
                { le: 10, count: 0 },
                { le: 50, count: 1 },
                { le: 200, count: 2 },
            ],
        })

        expect(snap.rateLimits.proactive).toBe(1)
        expect(snap.rateLimits.reactive).toBe(1)
        expect(snap.gateway.reconnects).toBe(1)
        expect(snap.gateway.resumes).toBe(1)
        expect(snap.gateway.reconnectsByShard).toEqual({ "0": 1 })
        expect(snap.gateway.resumesByShard).toEqual({ "0": 1 })
        expect(snap.gateway.outageMs.count).toBe(2)
        expect(snap.gateway.outageMs.sum).toBe(850)

        expect(snap.diagnostics).toEqual({
            connectedShards: 2,
            totalShards: 2,
            gatewayLatencyMs: 35,
            restActiveRequests: 2,
            restQueuedRequests: 1,
            eventsQueued: 3,
            eventsActiveHandlers: 2,
            droppedEvents: 3,
            cacheRetainedEntries: 30,
            cacheAccountedBytes: 2_560,
        })

        const prometheus = metrics.toPrometheus()
        expect(prometheus).toContain("# TYPE bot_sdk_rest_requests_total counter")
        expect(prometheus).toContain(
            'bot_sdk_rest_requests_total{method="POST",route="/channels/:id/messages",status="200"} 1',
        )
        expect(prometheus).toContain(
            'bot_sdk_rest_operations_total{method="POST",outcome="unknown",route="/channels/:id/messages"} 1',
        )
        expect(prometheus).toContain("bot_sdk_gateway_outage_ms_sum 850")
        expect(prometheus).toContain(
            'bot_sdk_rest_duration_ms_bucket{le="50",method="POST",route="/channels/:id/messages"} 1',
        )
        expect(prometheus).toContain(
            'bot_sdk_rest_duration_ms_bucket{le="+Inf",method="POST",route="/channels/:id/messages"} 2',
        )
        expect(prometheus).toContain(
            'bot_sdk_rate_limit_waits_total{global="false",method="POST",mode="proactive",pause="bucket",route="/channels/:id/messages"} 1',
        )
        expect(prometheus).toContain("bot_sdk_gateway_shards_connected 2")
        expect(prometheus).toContain("bot_sdk_events_dropped_total 3")
    })

    test("bindMeter forwards observations and observable gauges to a duck-typed OpenTelemetry Meter and unbinds cleanly", () => {
        const counterEvents: { readonly name: string; readonly value: number; readonly attrs?: MetricAttributes }[] = []
        const histogramEvents: { readonly name: string; readonly value: number; readonly attrs?: MetricAttributes }[] =
            []
        const gaugeCallbacks = new Map<string, Set<(result: MetricObservableResult) => void>>()

        const meter: OtelMeter = {
            createCounter(name) {
                return {
                    add(value, attrs) {
                        counterEvents.push({ name, value, ...(attrs === undefined ? {} : { attrs }) })
                    },
                }
            },
            createHistogram(name) {
                return {
                    record(value, attrs) {
                        histogramEvents.push({ name, value, ...(attrs === undefined ? {} : { attrs }) })
                    },
                }
            },
            createObservableGauge(name) {
                const set = new Set<(result: MetricObservableResult) => void>()
                gaugeCallbacks.set(name, set)
                return {
                    addCallback(cb) {
                        set.add(cb)
                    },
                    removeCallback(cb) {
                        set.delete(cb)
                    },
                }
            },
        }

        const metrics = createMetricsObserver({ diagnostics: () => makeDiagnostics(), maxSeries: 1 })
        const binding = metrics.bindMeter(meter)

        metrics.observe({
            type: "rest",
            method: "GET",
            route: "/users/@me",
            status: 200,
            durationMs: 15,
            attempt: 1,
        })
        metrics.observe({ type: "restOperation", method: "GET", route: "/users/@me", outcome: "success" })
        metrics.observe({ type: "resume", shardId: 0 })
        metrics.observe({ type: "newSession", shardId: 1, outageMs: 800 })
        metrics.observe({ type: "resume", shardId: 2, outageMs: 120 })
        metrics.observe({
            type: "rateLimit",
            method: "GET",
            route: "/users/@me",
            waitMs: 50,
            global: false,
            pause: "bucket",
            proactive: true,
        })

        expect(counterEvents).toContainEqual({
            name: "fluxerly_rest_requests_total",
            value: 1,
            attrs: { method: "GET", route: "/users/@me", status: "200" },
        })
        expect(counterEvents).toContainEqual({
            name: "fluxerly_rest_operations_total",
            value: 1,
            attrs: { method: "GET", route: "/users/@me", outcome: "success" },
        })
        expect(histogramEvents.filter((item) => item.name === "fluxerly_gateway_outage_ms")).toEqual([
            { name: "fluxerly_gateway_outage_ms", value: 800, attrs: { shard_id: 1 } },
            { name: "fluxerly_gateway_outage_ms", value: 120, attrs: { shard_id: "__other__" } },
        ])
        expect(counterEvents).toContainEqual({
            name: "fluxerly_rate_limit_waits_total",
            value: 1,
            attrs: { method: "GET", route: "/users/@me", mode: "proactive", pause: "bucket", global: false },
        })
        expect(histogramEvents).toContainEqual({
            name: "fluxerly_rest_duration_ms",
            value: 15,
            attrs: { method: "GET", route: "/users/@me", status: "200" },
        })

        // Trigger observable gauge scrape
        const observedGauges = new Map<string, number>()
        for (const [name, callbacks] of gaugeCallbacks) {
            for (const cb of callbacks) {
                cb({
                    observe(value) {
                        observedGauges.set(name, value)
                    },
                })
            }
        }
        expect(observedGauges.get("fluxerly_gateway_shards_connected")).toBe(2)
        expect(observedGauges.get("fluxerly_events_active_handlers")).toBe(2)
        expect(observedGauges.get("fluxerly_events_dropped_total")).toBe(3)
        expect(observedGauges.get("fluxerly_cache_retained_entries")).toBe(30)
        expect(observedGauges.get("fluxerly_cache_accounted_bytes")).toBe(2_560)

        // Unbind stops further forwarding and removes all gauge callbacks
        binding.unbind()
        const countBefore = counterEvents.length
        metrics.observe({ type: "reconnect", shardId: 0 })
        expect(counterEvents.length).toBe(countBefore)
        for (const callbacks of gaugeCallbacks.values()) {
            expect(callbacks.size).toBe(0)
        }
    })

    test("maxSeries guards cardinality, reset clears counters and attachDiagnostics attaches a diagnostics source", () => {
        const metrics = createMetricsObserver({ maxSeries: 2 })
        const diagnostics = makeDiagnostics()
        const source = { diagnostics: () => diagnostics }
        metrics.attachDiagnostics(source)

        metrics.observe({ type: "rest", method: "GET", route: "/r1", status: 200, durationMs: 5, attempt: 1 })
        metrics.observe({ type: "rest", method: "GET", route: "/r2", status: 200, durationMs: 5, attempt: 1 })
        metrics.observe({ type: "rest", method: "GET", route: "/r3", status: 200, durationMs: 5, attempt: 1 })
        metrics.observe({ type: "rest", method: "GET", route: "/r4", status: 200, durationMs: 5, attempt: 1 })
        for (const route of ["/r1", "/r2", "/r3", "/r4"])
            metrics.observe({ type: "restOperation", method: "GET", route, outcome: "success" })

        const snap = metrics.snapshot()
        expect(snap.rest.requests).toHaveLength(3)
        expect(snap.rest.requests.find((s) => s.labels.route === "__other__")?.value).toBe(2)
        expect(snap.rest.operations.find((s) => s.labels.route === "__other__")?.value).toBe(2)
        expect(snap.diagnostics?.totalShards).toBe(2)
        expect(snap.diagnostics?.connectedShards).toBe(2)

        metrics.reset()
        expect(metrics.snapshot().rest.requests).toEqual([])
        expect(metrics.snapshot().rest.operations).toEqual([])

        expect(() => createMetricsObserver({ prefix: "123-bad" })).toThrow(ConfigurationError)
        expect(() => createMetricsObserver({ latencyBucketsMs: [100, 50] })).toThrow(ConfigurationError)
    })

    test("observe isolates throwing bound meters, unbinding guards gauges without removeCallback and scrapes memoize diagnostics per tick", async () => {
        let diagReads = 0
        const healthyCounterEvents: { readonly name: string; readonly attrs?: MetricAttributes }[] = []
        const retainedGaugeCallbacks: ((result: MetricObservableResult) => void)[] = []

        const throwingMeter: OtelMeter = {
            createCounter() {
                return {
                    add() {
                        throw new Error("meter add exploded")
                    },
                }
            },
            createHistogram() {
                return {
                    record() {
                        throw new Error("meter record exploded")
                    },
                }
            },
            createObservableGauge() {
                return {
                    // Intentionally omits removeCallback to verify unbound guard stops callbacks
                    addCallback(cb) {
                        retainedGaugeCallbacks.push(cb)
                    },
                }
            },
        }
        const healthyMeter: OtelMeter = {
            createCounter(name) {
                return {
                    add(_value, attrs) {
                        healthyCounterEvents.push({ name, ...(attrs === undefined ? {} : { attrs }) })
                    },
                }
            },
            createHistogram() {
                return { record() {} }
            },
        }

        const metrics = createMetricsObserver({
            diagnostics: () => {
                diagReads++
                return makeDiagnostics()
            },
        })
        const throwingBinding = metrics.bindMeter(throwingMeter)
        metrics.bindMeter(healthyMeter)

        // observe() must NEVER throw even when a bound meter throws on every observation type
        expect(() => {
            metrics.observe({
                type: "rest",
                method: "GET",
                route: "/a",
                status: 200,
                durationMs: 5,
                attempt: 2,
                queuedMs: 1,
            })
            metrics.observe({
                type: "rateLimit",
                method: "GET",
                route: "/a",
                waitMs: 10,
                global: false,
                pause: "bucket",
                proactive: true,
            })
            metrics.observe({ type: "reconnect", shardId: 0 })
            metrics.observe({ type: "resume", shardId: 0, outageMs: 50 })
            metrics.observe({
                type: "handler",
                event: "messageCreate",
                subscriptionId: "s1",
                shardId: 0,
                durationMs: 3,
                outcome: "success",
            })
        }).not.toThrow()
        expect(healthyCounterEvents.length).toBeGreaterThanOrEqual(5)

        // Full 10-gauge scrape invokes diagnostics() only ONCE within the scrape tick
        expect(retainedGaugeCallbacks).toHaveLength(10)
        const scrapedValues: number[] = []
        for (const cb of retainedGaugeCallbacks) {
            cb({
                observe(value) {
                    scrapedValues.push(value)
                },
            })
        }
        expect(diagReads).toBe(1)
        expect(scrapedValues).toHaveLength(10)

        // Next scrape tick refreshes diagnostics once more
        await Promise.resolve()
        for (const cb of retainedGaugeCallbacks) {
            cb({ observe() {} })
        }
        expect(diagReads).toBe(2)

        // After unbind(), callbacks retained by meters without removeCallback emit nothing
        throwingBinding.unbind()
        const beforeUnboundScrapes = scrapedValues.length
        for (const cb of retainedGaugeCallbacks) {
            cb({
                observe(value) {
                    scrapedValues.push(value)
                },
            })
        }
        expect(scrapedValues.length).toBe(beforeUnboundScrapes)
        expect(diagReads).toBe(2)
    })

    test("maxSeries guards shard maps, boundMeter labels and signature-keyed overflow buckets, and escapes CR in Prometheus output", () => {
        const forwardedCounters: { readonly name: string; readonly attrs?: MetricAttributes }[] = []
        const meter: OtelMeter = {
            createCounter(name) {
                return {
                    add(_value, attrs) {
                        forwardedCounters.push({ name, ...(attrs === undefined ? {} : { attrs }) })
                    },
                }
            },
            createHistogram() {
                return { record() {} }
            },
        }

        const metrics = createMetricsObserver({ maxSeries: 2 })
        metrics.bindMeter(meter)

        // Shard maps and forwarded bound-meter shard_id obey maxSeries
        for (const shardId of [0, 1, 2, 3]) {
            metrics.observe({ type: "reconnect", shardId })
            metrics.observe({ type: "resume", shardId, outageMs: 10 })
        }
        const shardSnap = metrics.snapshot()
        expect(shardSnap.gateway.reconnectsByShard).toEqual({ "0": 1, "1": 1, __other__: 2 })
        expect(shardSnap.gateway.resumesByShard).toEqual({ "0": 1, "1": 1, __other__: 2 })
        const reconnectAttrs = forwardedCounters
            .filter((e) => e.name === "fluxerly_gateway_reconnects_total")
            .map((e) => e.attrs?.shard_id)
        expect(reconnectAttrs).toEqual([0, 1, "__other__", "__other__"])

        // REST bound-meter attributes obey maxSeries too
        metrics.observe({ type: "rest", method: "GET", route: "/r1", status: 200, durationMs: 1, attempt: 1 })
        metrics.observe({ type: "rest", method: "GET", route: "/r2", status: 200, durationMs: 1, attempt: 1 })
        metrics.observe({ type: "rest", method: "GET", route: "/r3", status: 200, durationMs: 1, attempt: 1 })
        const restRoutes = forwardedCounters
            .filter((e) => e.name === "fluxerly_rest_requests_total")
            .map((e) => e.attrs?.route)
        expect(restRoutes).toEqual(["/r1", "/r2", "__other__"])

        // Overflow buckets are keyed by label-key signature so 2-label and 3-label handler series never mix
        metrics.observe({
            type: "handler",
            event: "messageCreate",
            subscriptionId: "s1",
            shardId: 0,
            durationMs: 1,
            outcome: "success",
        })
        metrics.observe({
            type: "handler",
            event: "messageUpdate",
            subscriptionId: "s1",
            shardId: 0,
            durationMs: 1,
            outcome: "success",
        })
        metrics.observe({
            type: "handler",
            event: "messageDelete",
            subscriptionId: "s1",
            shardId: 0,
            durationMs: 1,
            outcome: "success",
        })
        metrics.observe({
            type: "handler",
            event: "messageCreate",
            command: "ping",
            subscriptionId: "s1",
            shardId: 0,
            durationMs: 2,
            outcome: "success",
        })
        const handlerSnap = metrics.snapshot().handlers.invocations
        expect(handlerSnap).toContainEqual({
            labels: { event: "__other__", outcome: "__other__" },
            value: 1,
        })
        expect(handlerSnap).toContainEqual({
            labels: { command: "__other__", event: "__other__", outcome: "__other__" },
            value: 1,
        })

        // Carriage return in labels is escaped in Prometheus exposition text
        const crMetrics = createMetricsObserver()
        crMetrics.observe({
            type: "handler",
            event: "messageCreate",
            command: "bad\r\ninjected",
            subscriptionId: "s1",
            shardId: 0,
            durationMs: 1,
            outcome: "success",
        })
        const prom = crMetrics.toPrometheus()
        expect(prom).not.toContain("\r")
        expect(prom).toContain('command="bad\\r\\ninjected"')
    })

    test("otel scrape refresh clears stale cache before calling diagnostics, scopes memoization per binding and isolates bind/unbind faults", async () => {
        // 1. Throwing refresh clears cachedScrapeDiag before readDiagnostics so sibling gauges never receive stale values
        let readCount = 0
        let shouldThrowDiag = false
        let shardTotal = 2
        const meterAGauges = new Map<string, (result: MetricObservableResult) => void>()
        const meterBGauges = new Map<string, (result: MetricObservableResult) => void>()

        const makeGaugeMeter = (target: Map<string, (result: MetricObservableResult) => void>): OtelMeter => ({
            createCounter: () => ({ add() {} }),
            createHistogram: () => ({ record() {} }),
            createObservableGauge: (name) => ({
                addCallback(cb) {
                    target.set(name, cb)
                },
                removeCallback() {
                    target.delete(name)
                },
            }),
        })

        const metrics = createMetricsObserver({
            diagnostics: () => {
                readCount++
                if (shouldThrowDiag) throw new Error("diagnostics unavailable")
                return {
                    ...makeDiagnostics(),
                    shards: Object.freeze(
                        Array.from({ length: shardTotal }, (_, shardId) => ({
                            shardId,
                            state: "Connected" as const,
                            gatewayLatencyMs: 25,
                            recovery: null,
                            sessionEpoch: 1,
                        })),
                    ),
                }
            },
        })
        const bindingA = metrics.bindMeter(makeGaugeMeter(meterAGauges))
        const bindingB = metrics.bindMeter(makeGaugeMeter(meterBGauges))

        const observedA: number[] = []
        const observedB: number[] = []

        // First scrape of gauge 1 on meter A populates meter A's cache (shardTotal = 2)
        meterAGauges.get("fluxerly_gateway_shards_connected")!({ observe: (v) => observedA.push(v) })
        expect(observedA).toEqual([2])
        expect(readCount).toBe(1)

        // Meter B has its own independent scrape memoization
        shardTotal = 4
        meterBGauges.get("fluxerly_gateway_shards_connected")!({ observe: (v) => observedB.push(v) })
        expect(observedB).toEqual([4])
        expect(readCount).toBe(2)

        // Second scrape of gauge 1 on meter A in the SAME tick triggers refresh; throwing must invalidate cache for gauge 2!
        shouldThrowDiag = true
        meterAGauges.get("fluxerly_gateway_shards_connected")!({ observe: (v) => observedA.push(v) })
        meterAGauges.get("fluxerly_gateway_shards_total")!({ observe: (v) => observedA.push(v) })
        expect(observedA).toEqual([2])
        expect(readCount).toBe(4)

        // Recovery on next gauge read observes fresh data
        shouldThrowDiag = false
        shardTotal = 6
        meterAGauges.get("fluxerly_gateway_shards_total")!({ observe: (v) => observedA.push(v) })
        expect(observedA).toEqual([2, 6])
        expect(readCount).toBe(5)

        // attachDiagnostics invalidates scrape caches across all active bindings
        metrics.attachDiagnostics(() => ({
            ...makeDiagnostics(),
            rest: { ...makeDiagnostics().rest, activeRequests: 9 },
        }))
        const activeAfterAttach: number[] = []
        meterBGauges.get("fluxerly_rest_active_requests")!({ observe: (v) => activeAfterAttach.push(v) })
        expect(activeAfterAttach).toEqual([9])

        bindingA.unbind()
        bindingB.unbind()

        // 2. Partial bindMeter failure cleans up already-registered removers and marks retained callbacks inert
        const registeredGaugeNames: string[] = []
        const removedGaugeNames: string[] = []
        const retainedNoRemoverCallbacks: ((result: MetricObservableResult) => void)[] = []
        let createdCounters = 0
        const partialFailMeter: OtelMeter = {
            createCounter() {
                createdCounters++
                if (createdCounters === 2) throw new Error("counter init failed")
                return { add() {} }
            },
            createHistogram: () => ({ record() {} }),
            createObservableGauge(name) {
                registeredGaugeNames.push(name)
                if (registeredGaugeNames.length === 1) {
                    return {
                        addCallback(cb) {
                            retainedNoRemoverCallbacks.push(cb)
                        },
                    }
                }
                return {
                    addCallback() {},
                    removeCallback() {
                        removedGaugeNames.push(name)
                        if (removedGaugeNames.length === 1) throw new Error("first remover exploded")
                    },
                }
            },
        }

        expect(() => metrics.bindMeter(partialFailMeter)).toThrow("counter init failed")
        // Every removable gauge callback was invoked despite the first remover throwing
        expect(removedGaugeNames).toHaveLength(9)
        // Retained callback without removeCallback was marked unbound and emits nothing
        const ghostValues: number[] = []
        for (const cb of retainedNoRemoverCallbacks) cb({ observe: (v) => ghostValues.push(v) })
        expect(ghostValues).toEqual([])

        // 3. Normal unbind() isolates throwing removeCallback so all remaining removers still execute
        const unbindRemovals: string[] = []
        const throwingUnbindMeter: OtelMeter = {
            createCounter: () => ({ add() {} }),
            createHistogram: () => ({ record() {} }),
            createObservableGauge(name) {
                return {
                    addCallback() {},
                    removeCallback() {
                        unbindRemovals.push(name)
                        if (unbindRemovals.length === 2) throw new Error("removeCallback fault")
                    },
                }
            },
        }
        const throwingUnbindBinding = metrics.bindMeter(throwingUnbindMeter)
        expect(() => throwingUnbindBinding.unbind()).not.toThrow()
        expect(unbindRemovals).toHaveLength(10)
    })

    test("default and Effect SDK Client types satisfy otel metrics observer without casts", () => {
        const metrics = createMetricsObserver()
        const observeOption: NonNullable<ClientOptions["observe"]> = metrics.observe
        const checkDefault = (client: DefaultClient) => {
            metrics.attachDiagnostics(client)
            return createMetricsObserver({ client })
        }
        const checkEffect = (client: EffectClient) => {
            metrics.attachDiagnostics(client)
            return createMetricsObserver({ client })
        }
        expect(typeof observeOption).toBe("function")
        expect(typeof checkDefault).toBe("function")
        expect(typeof checkEffect).toBe("function")
    })
})
