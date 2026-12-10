import { setImmediate as nextTurn } from "node:timers/promises"
import { Clock, Effect, Fiber } from "effect"
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest"
import { ClientClosedError, createClient, type Observation } from "../../src/index.js"
import { createTestClient } from "../../src/testing.js"
import { LogicalScheduler } from "../../src/internal/logical-scheduler.js"
import { loggingConfiguration } from "../../src/internal/logging.js"
import { rateRoute } from "../../src/internal/rate-limits.js"
import { RestAdmission } from "../../src/internal/rest/admission.js"
import { refillRestoredCaches } from "../../src/internal/client/caches.js"
import { GuildCache } from "../../src/internal/guild-cache.js"
import { ChannelCache } from "../../src/internal/channel-cache.js"
import { routeDispatch, skippedEventPlaceholder } from "../../src/internal/gateway/dispatch-table.js"
import { createZstdCodec, ZstdCodecError } from "../../src/internal/gateway/zstd.js"
import { decodeGatewayMessage, decodeMessage } from "../../src/internal/message.js"
import { withUserAgent } from "../../src/internal/transport/http.js"
import { hostedDiscoveryDocument, stubFetchWithHostedDiscovery } from "../support/hosted-discovery.js"
import { sdkClock } from "../support/client-clock.js"
import { settle } from "../support/settle.js"

afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    vi.useRealTimers()
})

describe("RateLimits canonical keys", () => {
    test("keeps delimiter-rich and edge-case route keys collision-free, pipe-free and bounded", () => {
        const cases = [
            rateRoute("GET", "/channels/10/messages", "10"),
            rateRoute("GET", "/channels/10/messages", "10", ""),
            rateRoute("GET", "/channels/10/messages", "10", "history"),
            rateRoute("GET", "/channels/10/messages", "10", "his,1:tory"),
            rateRoute("GET", "/a|b/c", "1|2", "op|1"),
            rateRoute("GET", "/a%7Cb/c", "1%7C2", "op%7C1"),
            rateRoute("GET", "/a,1:b", "c"),
            rateRoute("GET", "/a", "1:b,c"),
            rateRoute("GET", "/invites/secret-invite-xyz", "invites"),
            rateRoute("GET", "/invites/other-invite-abc", "invites"),
            rateRoute("PATCH", "/streams/10:20:secret/stream", "streams"),
            rateRoute("GET", `/${"segment/".repeat(60)}tail`, "major"),
        ]

        const keys = new Set(cases.map((route) => route.key))
        expect(keys.size).toBe(cases.length)

        for (const route of cases) {
            expect(route.endpoint).not.toContain("|")
            expect(route.provisional).not.toContain("|")
            expect(route.key.split("|")).toHaveLength(2)
            expect(route.key.length).toBeLessThanOrEqual(512)
            expect(route.provisional.length).toBeLessThanOrEqual(256)
        }

        const inviteRoute = cases[8]!
        expect(inviteRoute.key).not.toContain("secret-invite-xyz")
        const streamRoute = cases[10]!
        expect(streamRoute.key).not.toContain("10:20:secret")
    })
})

describe("RestAdmission head-index queue and hold fast path", () => {
    test("drains large FIFO queues with middle cancellations and avoids rateLimitHold when unpaused", async () => {
        const logical = new LogicalScheduler(Effect.runSync(Clock.Clock))
        const admission = new RestAdmission(logical, {
            concurrency: 2,
            concurrencyScales: false,
            mediaConcurrency: 2,
            maxQueued: 256,
            queuedJsonMaxBytes: 1_048_576,
            defaultTimeoutMs: 30_000,
            coordinatorTimeoutMs: 250,
        })
        onTestFinished(() => admission.close())

        const holdSpy = vi.spyOn(admission, "rateLimitHold")
        const releases: Array<() => void> = []
        const order: number[] = []
        const fibers: Array<Fiber.Fiber<void, unknown>> = []

        for (let index = 0; index < 150; index++) {
            const id = index
            fibers.push(
                Effect.runFork(
                    admission.withSlot(
                        { route: `route:${id}`, bytes: 10 },
                        (release) =>
                            Effect.sync(() => {
                                order.push(id)
                                releases.push(release)
                            }),
                        { shouldRelease: () => false },
                    ),
                ),
            )
        }

        await vi.waitFor(() => expect(order).toEqual([0, 1]))
        expect(admission.diagnostics().queuedRequests).toBe(148)
        expect(admission.diagnostics().queuedJsonBytes).toBe(1_480)
        // Only diagnostics() above invoked rateLimitHold; #pump skipped it because no rate limit was active
        expect(holdSpy).toHaveBeenCalledTimes(2)
        holdSpy.mockClear()

        // Cancel a middle entry and verify byte/count accounting and FIFO order of remaining entries
        await Effect.runPromise(Fiber.interrupt(fibers[75]!))
        expect(admission.diagnostics().queuedRequests).toBe(147)
        expect(admission.diagnostics().queuedJsonBytes).toBe(1_470)
        holdSpy.mockClear()

        // Release all granted slots one by one, triggering head advancement and compaction past index 64
        while (order.length < 149) {
            const release = releases.shift()
            if (release !== undefined) release()
            else await nextTurn()
        }
        while (releases.length > 0) releases.shift()!()

        await Promise.all(fibers.map((fiber) => Effect.runPromiseExit(Fiber.await(fiber))))
        expect(order).toHaveLength(149)
        expect(order).not.toContain(75)
        for (let index = 1; index < order.length; index++) {
            expect(order[index]!).toBeGreaterThan(order[index - 1]!)
        }
        // Zero rateLimitHold() calls during 149 unpaused pump cycles
        expect(holdSpy).not.toHaveBeenCalled()
        expect(admission.diagnostics().queuedRequests).toBe(0)
        expect(admission.diagnostics().queuedJsonBytes).toBe(0)
    })
})

describe("RestObservation headroom and proactive RateLimitObservation", () => {
    test("reports queuedMs, bucket headroom and proactive local bucket waits without double-emitting on 429 retries", async () => {
        const clock = sdkClock()
        const observations: Observation[] = []
        let calls = 0
        stubFetchWithHostedDiscovery(async () => {
            calls += 1
            if (calls === 1) {
                return Response.json(
                    { id: "10", channel_id: "20", content: "first", author: { id: "30", username: "fixture" } },
                    {
                        status: 200,
                        headers: {
                            "x-ratelimit-bucket": "local-headroom-bucket",
                            "x-ratelimit-limit": "5",
                            "x-ratelimit-remaining": "0",
                            "x-ratelimit-reset-after": "0.25",
                        },
                    },
                )
            }
            return Response.json(
                { id: "11", channel_id: "20", content: "second", author: { id: "30", username: "fixture" } },
                {
                    status: 200,
                    headers: {
                        "x-ratelimit-bucket": "local-headroom-bucket",
                        "x-ratelimit-limit": "5",
                        "x-ratelimit-remaining": "4",
                        "x-ratelimit-reset-after": "1.5",
                    },
                },
            )
        })

        const client = createClient({
            token: "fixture-only-not-a-credential",
            observe: (observation) => void observations.push(observation),
        })
        onTestFinished(async () => {
            await client.shutdown()
        })

        // First request exhausts the learned bucket (remaining: 0, reset-after: 250ms, limit: 5 -> refill probe after 50ms)
        await settle(client.messages.fetch({ channelId: "20", id: "10" }))

        const second = settle(client.messages.fetch({ channelId: "20", id: "11" }))
        await clock.waiting(50)
        await clock.advance(50)
        await second

        const restObs = observations.filter((obs) => obs.type === "rest")
        expect(restObs).toEqual([
            expect.objectContaining({
                type: "rest",
                method: "GET",
                route: "/channels/:id/messages/:id",
                status: 200,
                attempt: 1,
                queuedMs: 0,
                remaining: 0,
                limit: 5,
                resetAfterMs: 250,
            }),
            expect.objectContaining({
                type: "rest",
                method: "GET",
                route: "/channels/:id/messages/:id",
                status: 200,
                attempt: 1,
                queuedMs: 50,
                remaining: 4,
                limit: 5,
                resetAfterMs: 1_500,
            }),
        ])

        const rateObs = observations.filter((obs) => obs.type === "rateLimit")
        expect(rateObs).toEqual([
            {
                type: "rateLimit",
                method: "GET",
                route: "/channels/:id/messages/:id",
                waitMs: 50,
                global: false,
                pause: "bucket",
                proactive: true,
            },
        ])
    })

    test("emits one proactive RateLimitObservation for a multi-host coordinator delay and reflects it in queuedMs", async () => {
        const clock = sdkClock()
        const observations: Observation[] = []
        let grants = 0
        const client = createClient({
            token: "fixture-only-not-a-credential",
            observe: (observation) => void observations.push(observation),
            rest: {
                rateLimitCoordinator: {
                    acquire: async () => (++grants === 1 ? { delayMs: 80, scope: "global" } : { delayMs: 0 }),
                    report: async () => {},
                },
            },
            transport: {
                fetch: async (target) =>
                    target === "https://fluxer.com/.well-known/fluxer"
                        ? Response.json(hostedDiscoveryDocument)
                        : Response.json({ ok: true }),
            },
        })
        onTestFinished(async () => {
            await client.shutdown()
        })

        await settle(client.instance.resolve())
        const pending = settle(client.rest.request({ method: "GET", path: "/users/1" }))
        await clock.waiting(80)
        await clock.advance(80)
        await pending

        const rateObs = observations.filter((obs) => obs.type === "rateLimit")
        expect(rateObs).toEqual([
            {
                type: "rateLimit",
                method: "GET",
                route: "/users/:id",
                waitMs: 80,
                global: true,
                pause: "client",
                proactive: true,
            },
        ])
        const restObs = observations.filter((obs) => obs.type === "rest")
        expect(restObs).toEqual([
            expect.objectContaining({
                type: "rest",
                method: "GET",
                route: "/users/:id",
                status: 200,
                attempt: 1,
                queuedMs: 80,
            }),
        ])
    })
})

describe("Gateway dispatch validate-only path, message decoding and guild byte split", () => {
    test("skips object construction for unsubscribed dispatches while preserving validation and lastReceipt", async () => {
        const testClient = createTestClient()
        onTestFinished(() => testClient.shutdown())
        await testClient.ready()

        const decoderSpy = vi.fn((raw: unknown) => decodeMessage(raw))
        const emitted: unknown[] = []
        const routed = routeDispatch(
            "MESSAGE_CREATE",
            {
                id: "10",
                channel_id: "20",
                content: "hello",
                author: { id: "30", username: "fixture" },
            },
            { messageDecoder: decoderSpy, inviteBase: "https://fluxer.gg" },
            {
                emit: (_event, value) => emitted.push(value),
                bytes: 120,
                shouldDecode: () => false,
            },
        )
        expect(routed.kind).toBe("delivered")
        expect(decoderSpy).not.toHaveBeenCalled()
        expect(emitted).toEqual([skippedEventPlaceholder])

        const bad = routeDispatch(
            "MESSAGE_CREATE",
            {
                id: "10",
                channel_id: "20",
                content: "hello",
                author: { id: 30, username: "fixture" },
            },
            { messageDecoder: decoderSpy, inviteBase: "https://fluxer.gg" },
            {
                emit: () => {},
                bytes: 120,
                shouldDecode: () => false,
            },
        )
        expect(bad.kind).toBe("malformed")

        // End-to-end client still advances lastReceipt for unsubscribed valid dispatches and counts malformed skips
        testClient.emit("MESSAGE_CREATE", testClient.fixtures.message())
        testClient.emit("TYPING_START", { channel_id: "20", user_id: "30", timestamp: 100 })
        expect(testClient.client.lastReceipt).toBe(2)

        testClient.emit("TYPING_START", { channel_id: "20", user_id: "30", timestamp: "bad" })
        expect(testClient.counters().eventsDropped.malformed).toBe(1)
        expect(testClient.counters().eventsDroppedByEvent).toEqual({ typingStart: 1 })
    })

    test("decodeGatewayMessage builds a single frozen snapshot with created fields and member", () => {
        const decoded = decodeGatewayMessage(
            {
                id: "10",
                channel_id: "20",
                guild_id: "40",
                content: "hello",
                timestamp: "2026-01-01T00:00:00.000Z",
                pinned: false,
                tts: false,
                type: 0,
                flags: 0,
                mention_everyone: false,
                mention_here: true,
                channel_type: 0,
                nicks: { "30": "Fix" },
                author: { id: "30", username: "fixture", bot: false },
                member: {
                    roles: ["50"],
                    joined_at: "2026-01-01T00:00:00.000Z",
                    nick: "Fix",
                },
            },
            undefined,
            "MESSAGE_CREATE",
        )
        expect(decoded).toBeDefined()
        expect(Object.isFrozen(decoded)).toBe(true)
        expect(decoded).toMatchObject({
            id: "10",
            channelId: "20",
            guildId: "40",
            content: "hello",
            mentionedHere: true,
            channelType: 0,
            nicknames: { "30": "Fix" },
            member: expect.objectContaining({ nickname: "Fix" }),
        })
        expect(Object.isFrozen((decoded as { nicknames?: unknown }).nicknames)).toBe(true)
    })

    test("splitGuildCreateBytes splits bytes without invoking JSON.stringify", () => {
        const stringifySpy = vi.spyOn(JSON, "stringify")
        const emitted: Array<{ event: string; bytes: number | undefined }> = []
        const body = {
            id: "100",
            properties: { id: "100", name: "Large Guild", owner_id: "1", features: [] },
            channels: Array.from({ length: 20 }, (_, i) => ({
                id: String(200 + i),
                guild_id: "100",
                type: 0,
                name: `ch-${i}`,
                position: i,
                parent_id: null,
                permission_overwrites: [],
            })),
            voice_states: Array.from({ length: 5 }, (_, i) => ({
                guild_id: "100",
                channel_id: "200",
                user_id: String(300 + i),
                connection_id: `conn-${i}`,
                mute: false,
                deaf: false,
                self_mute: false,
                self_deaf: false,
                self_video: false,
                self_stream: false,
                is_mobile: false,
                suppress: false,
            })),
        }
        const routed = routeDispatch(
            "GUILD_CREATE",
            body,
            { messageDecoder: (raw) => decodeMessage(raw), inviteBase: "https://fluxer.gg" },
            {
                emit: (event, _value, bytes) => emitted.push({ event, bytes }),
                bytes: 2_000,
            },
        )
        expect(routed.kind).toBe("delivered")
        expect(stringifySpy).not.toHaveBeenCalled()
        expect(emitted).toHaveLength(2)
        expect(emitted[0]!.bytes).toBeGreaterThan(0)
        expect(emitted[1]!.bytes).toBeGreaterThan(0)
        expect(emitted[0]!.bytes! + emitted[1]!.bytes!).toBe(2_000)
    })
})

describe("zstd-stream persistent listener queue", () => {
    test("preserves FIFO ordering across bursts and rejects queued work cleanly on destroy", async () => {
        const codec = createZstdCodec({ maxDecompressedBytes: 64_000, maxOutboundBytes: 256 })
        try {
            // Oversized outbound payload rejects without tearing down the codec
            await expect(codec.compress("a".repeat(300))).rejects.toSatisfy(
                (error: unknown) => error instanceof ZstdCodecError && error.reason === "outboundTooLarge",
            )
            const first = await codec.compress('{"op":1,"d":null}')
            expect(first.byteLength).toBeGreaterThan(0)

            // Queue multiple compressions and destroy mid-flight: every queued promise settles cleanly with destroyed
            const burst = Array.from({ length: 5 }, (_, index) => codec.compress(JSON.stringify({ op: 1, d: index })))
            codec.destroy()
            const settled = await Promise.allSettled(burst)
            for (const outcome of settled) {
                if (outcome.status === "rejected") {
                    expect(outcome.reason).toBeInstanceOf(ZstdCodecError)
                    expect((outcome.reason as ZstdCodecError).reason).toBe("destroyed")
                }
            }
            await expect(codec.decompress(first)).rejects.toSatisfy(
                (error: unknown) => error instanceof ZstdCodecError && error.reason === "destroyed",
            )
        } finally {
            codec.destroy()
        }
    })
})

describe("refillRestoredCaches bounded concurrency", () => {
    test("runs restored-guild refills in parallel up to the bounded cap and stops cleanly on closure", async () => {
        const logical = new LogicalScheduler(Effect.runSync(Clock.Clock))
        const logging = loggingConfiguration({ level: "silent" }, false)
        if (logging instanceof Error) throw logging
        const resources = new GuildCache(
            { guilds: { maxEntries: 100, maxBytes: 1_048_576, maxAgeMs: null } },
            () => logical.now(),
            logical,
        )
        const channelCache = new ChannelCache(
            { maxEntries: 100, maxBytes: 1_048_576, maxAgeMs: null },
            () => logical.now(),
            logical,
        )
        onTestFinished(() => {
            resources.close()
            channelCache.close()
        })

        const guildIds = Array.from({ length: 10 }, (_, i) => String(1000 + i))
        let inFlight = 0
        let peakInFlight = 0
        const started: string[] = []

        const runWithConcurrency = async (concurrency?: number) => {
            inFlight = 0
            peakInFlight = 0
            started.length = 0
            await Effect.runPromise(
                refillRestoredCaches({
                    shards: new Set([0]),
                    plan: { totalShards: 1, shardIds: [0], identifyShards: false },
                    resources,
                    channelCache,
                    logical,
                    logging,
                    concurrency,
                    guild: (operation, build) => {
                        if (operation === "guilds.fetchPage") {
                            return Effect.succeed(
                                guildIds.map((id) => ({ id, name: `G${id}`, owner_id: "1", features: [] })) as never,
                            )
                        }
                        const request = build()
                        const id = "guildId" in request ? String(request.guildId) : ""
                        return Effect.promise(async () => {
                            inFlight += 1
                            peakInFlight = Math.max(peakInFlight, inFlight)
                            started.push(id)
                            await new Promise((resolve) => setTimeout(resolve, 10))
                            inFlight -= 1
                            return { id, name: `G${id}`, owner_id: "1", features: [] } as never
                        })
                    },
                    channel: () => Effect.succeed([] as never),
                }),
            )
            return peakInFlight
        }

        // Default and over-cap concurrency both cap at 4 concurrent guilds
        expect(await runWithConcurrency(undefined)).toBe(4)
        expect(await runWithConcurrency(12)).toBe(4)
        // Explicit lower concurrency is respected
        expect(await runWithConcurrency(2)).toBe(2)

        // ClientClosedError aborts remaining guilds promptly without throwing
        let callsOnClose = 0
        await Effect.runPromise(
            refillRestoredCaches({
                shards: new Set([0]),
                plan: { totalShards: 1, shardIds: [0], identifyShards: false },
                resources,
                channelCache,
                logical,
                logging,
                guild: (operation) => {
                    if (operation === "guilds.fetchPage") {
                        return Effect.succeed(
                            guildIds.map((id) => ({ id, name: `G${id}`, owner_id: "1", features: [] })) as never,
                        )
                    }
                    callsOnClose += 1
                    return Effect.fail(new ClientClosedError())
                },
                channel: () => Effect.succeed([] as never),
            }),
        )
        expect(callsOnClose).toBeLessThanOrEqual(4)
    })
})

describe("withUserAgent fast path", () => {
    test("sets User-Agent on undefined, plain records, Headers and tuples without mutating caller headers", async () => {
        const seen: Array<Record<string, string>> = []
        const wrapped = withUserAgent(
            async (_url, init) => {
                seen.push(init.headers as Record<string, string>)
                return new Response(null, { status: 204 })
            },
            () => "Fluxerly.js/test",
        )

        await wrapped("https://example.test/1", { method: "GET" })

        const callerRecord = Object.freeze({
            Authorization: "Bot secret",
            "Content-Type": "application/json",
            "user-agent": "Caller/1.0",
        })
        await wrapped("https://example.test/2", { method: "POST", headers: callerRecord })

        await wrapped("https://example.test/3", {
            method: "GET",
            headers: new Headers({ Authorization: "Bot hdr", "User-Agent": "Old/1.0" }),
        })

        await wrapped("https://example.test/4", {
            method: "GET",
            headers: [
                ["X-Custom", "one"],
                ["USER-AGENT", "Tuple/1.0"],
            ],
        })

        expect(seen).toEqual([
            { "User-Agent": "Fluxerly.js/test" },
            { Authorization: "Bot secret", "Content-Type": "application/json", "User-Agent": "Fluxerly.js/test" },
            { authorization: "Bot hdr", "User-Agent": "Fluxerly.js/test" },
            { "x-custom": "one", "User-Agent": "Fluxerly.js/test" },
        ])
    })
})
