import { EventEmitter } from "node:events"
import * as zlib from "node:zlib"
import { Effect, Exit, Redacted, Scope } from "effect"
import { afterEach, expect, onTestFinished, test, vi } from "vitest"
import type { Client, ClientOptions } from "../../src/index.js"
import type { Client as NativeClient } from "../../src/effect.js"
import { runGatewaySession, type Session } from "../../src/internal/gateway.js"
import { decodeMessage } from "../../src/internal/message.js"
import { CloseCode, Opcode } from "../../src/internal/protocol/gateway.js"
import { SocketState, type GatewaySocket } from "../../src/internal/transport/index.js"
import { describeBothApis, setup, type Mode } from "../support/both-apis.js"
import { outcome, sdkClock } from "../support/client-clock.js"
import { startGatewayServer, type GatewayServerOptions } from "../support/gateway-server.js"
import { stubFetchWithHostedDiscovery } from "../support/hosted-discovery.js"
import { captureLogs, counters } from "../support/log-capture.js"
import { settle } from "../support/settle.js"
import { wsTarget } from "../support/ws-redirect.js"

vi.mock("ws", (original) => import("../support/ws-redirect.js").then((ws) => ws.redirectWebSocket(original)))
afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

type AnyClient = Client | NativeClient

const typing = (timestamp: number) => ({ channel_id: "20", user_id: "30", timestamp })

/** Start a client against a scripted gateway and record what its raw and typing handlers receive */
async function start(mode: Mode, gateway: GatewayServerOptions = {}, connection?: ClientOptions["connection"]) {
    const server = await startGatewayServer(gateway)
    stubFetchWithHostedDiscovery(async () => Response.json({}))
    const logs = captureLogs()
    const client = (await setup(mode, { logging: logs.logging, ...(connection ? { connection } : {}) })) as AnyClient
    // Raw dispatches as "TYPE sequence", and typing events by timestamp
    const raw: string[] = []
    const typed: number[] = []
    if (mode === "default") {
        const created = client as Client
        created.on("raw", (event) => void raw.push(`${event.t} ${event.s}`))
        created.on("typingStart", (event) => void typed.push(event.timestamp))
    } else {
        const created = client as NativeClient
        const scope = Scope.makeUnsafe()
        onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)))
        await Effect.runPromise(
            created
                .on("raw", (event) => Effect.sync(() => void raw.push(`${event.t} ${event.s}`)))
                .pipe(Scope.provide(scope)),
        )
        await Effect.runPromise(
            created
                .on("typingStart", (event) => Effect.sync(() => void typed.push(event.timestamp)))
                .pipe(Scope.provide(scope)),
        )
    }
    return { server, client, logs, raw, typed }
}

/** Hand frames to the newest SDK socket in one synchronous turn, as ws does for frames read from one chunk */
function deliver(...frames: unknown[]) {
    const socket = wsTarget.sockets.at(-1)!
    for (const frame of frames) socket.emit("message", Buffer.from(JSON.stringify(frame)), false)
}

describeBothApis("gateway session", (mode) => {
    test("rejects a dispatch whose sequence goes backwards before delivery and starts a new session", async () => {
        const clock = sdkClock()
        const { server, client, logs, raw, typed } = await start(mode)
        await settle(client.connect())
        deliver({ op: Opcode.dispatch, s: 10, t: "TYPING_START", d: typing(1) })
        await vi.waitFor(() => expect(typed).toEqual([1]))
        deliver({ op: Opcode.dispatch, s: 9, t: "TYPING_START", d: typing(2) })
        expect(counters(client).protocolFailures).toBe(1)
        await clock.waiting(500)
        expect(client.state).toBe("Recovering")
        expect(logs.withCode("lifecycle.connectionLost")).toEqual([
            expect.objectContaining({ fields: expect.objectContaining({ reason: "protocol", next: "identify" }) }),
        ])
        await clock.advance(500)
        await vi.waitFor(() => expect(client.state).toBe("Connected"))
        // The stale session is not resumed, so the gateway cannot replay from the sequence that went backwards
        expect(server.commandsWithOp(Opcode.resume)).toEqual([])
        expect(server.commandsWithOp(Opcode.identify)).toHaveLength(2)
        server.dispatch("TYPING_START", typing(3))
        // Handlers receive events in order, so the complete lists show the stale dispatch never reached them
        await vi.waitFor(() => expect(typed).toEqual([1, 3]))
        await vi.waitFor(() => expect(raw).toEqual(["READY 1", "TYPING_START 10", "READY 2", "TYPING_START 3"]))
    })

    test("fails startup without delivery when the gateway answers Identify with RESUMED", async () => {
        let answerWithReady = false
        const { server, client, raw } = await start(
            mode,
            {
                autoReady: () => answerWithReady,
                onCommand: (command, socket) => {
                    if (command.op === Opcode.identify && !answerWithReady)
                        socket.send(JSON.stringify({ op: Opcode.dispatch, s: 1, t: "RESUMED", d: {} }))
                },
            },
            { maxStartupAttempts: 1 },
        )
        expect(await outcome(client.connect())).toMatchObject({
            error: { _tag: "ConnectionError", reason: "protocol", details: { dispatch: "RESUMED" } },
        })
        expect(client.state).toBe("Disconnected")
        expect(server.sockets).toHaveLength(1)
        // A later session's events arrive alone, so the rejected RESUMED never reached handlers
        answerWithReady = true
        await settle(client.connect())
        server.dispatch("TYPING_START", typing(2))
        await vi.waitFor(() => expect(raw).toEqual(["READY 1", "TYPING_START 2"]))
    })

    test("fails startup without delivery when a dispatch arrives before READY", async () => {
        let answerWithReady = false
        const { server, client, raw, typed } = await start(
            mode,
            { autoReady: () => answerWithReady },
            { maxStartupAttempts: 1 },
        )
        const connecting = outcome(client.connect())
        await vi.waitFor(() => expect(server.commandsWithOp(Opcode.identify)).toHaveLength(1))
        // READY follows in the same turn, so a rejected handshake must not complete afterwards
        deliver(
            { op: Opcode.dispatch, s: 1, t: "TYPING_START", d: typing(1) },
            { op: Opcode.dispatch, s: 2, t: "READY", d: { session_id: "fixture-session" } },
        )
        expect(await connecting).toMatchObject({
            error: { _tag: "ConnectionError", reason: "protocol", details: { dispatch: "TYPING_START" } },
        })
        expect(client.state).toBe("Disconnected")
        expect(server.sockets).toHaveLength(1)
        // A later session's events arrive alone, so neither frame of the rejected handshake reached handlers
        answerWithReady = true
        await settle(client.connect())
        server.dispatch("TYPING_START", typing(2))
        await vi.waitFor(() => expect(typed).toEqual([2]))
        await vi.waitFor(() => expect(raw).toEqual(["READY 1", "TYPING_START 2"]))
    })

    test("rejects a duplicate RESUMED without delivery and starts a new session", async () => {
        const clock = sdkClock()
        const { server, client, logs, raw } = await start(mode)
        await settle(client.connect())
        server.closeCurrent(4000)
        await clock.waiting(500)
        await clock.advance(500)
        await vi.waitFor(() => expect(client.state).toBe("Connected"))
        expect(server.commandsWithOp(Opcode.resume)).toHaveLength(1)
        server.deliverNow("RESUMED", {})
        expect(counters(client).protocolFailures).toBe(1)
        await clock.waiting(1_000)
        expect(client.state).toBe("Recovering")
        expect(logs.withCode("lifecycle.connectionLost").at(-1)).toMatchObject({
            fields: { reason: "protocol", next: "identify" },
        })
        await clock.advance(1_000)
        await vi.waitFor(() => expect(client.state).toBe("Connected"))
        expect(server.commandsWithOp(Opcode.resume)).toHaveLength(1)
        expect(server.commandsWithOp(Opcode.identify)).toHaveLength(2)
        await vi.waitFor(() => expect(raw).toEqual(["READY 1", "RESUMED 2", "READY 4"]))
    })

    test("logs the gateway's close reason as one cleaned line", async () => {
        const clock = sdkClock()
        const { server, client, logs } = await start(mode)
        await settle(client.connect())
        server.closeCurrent(4008, "Identify\nrate \u202elimited")
        await clock.waiting(500)
        const lost = logs.withCode("lifecycle.connectionLost").at(-1)
        expect(lost?.message).toContain("(Fluxer's reason: Identify rate limited)")
        await clock.advance(500)
        await vi.waitFor(() => expect(client.state).toBe("Connected"))
    })

    test.each([true, false])(
        "a server-requested heartbeat has its own ACK deadline (acknowledged: %s)",
        async (ack) => {
            const clock = sdkClock()
            const { server, client } = await start(mode, { heartbeatIntervalMs: 1_000, heartbeatAck: false })
            await settle(client.connect())
            await clock.waiting(1_000)
            await clock.advance(10)
            deliver({ op: Opcode.heartbeat })
            await vi.waitFor(() => expect(server.commandsWithOp(Opcode.heartbeat)).toHaveLength(1))
            await clock.advance(990)
            await clock.advance(9)
            expect(client.state).toBe("Connected")
            if (ack) deliver({ op: Opcode.heartbeatAck })
            await clock.advance(1)
            if (!ack) {
                expect(client.state).toBe("Recovering")
                return
            }
            expect(client.state).toBe("Connected")
            expect(client.gatewayLatencyMs).toBe(999)
            // Checking the ACK deadline must not shift the next regular heartbeat from t=2000
            await clock.waiting(990)
            await clock.advance(990)
            await vi.waitFor(() => expect(server.commandsWithOp(Opcode.heartbeat)).toHaveLength(2))
        },
    )

    test("keeps heartbeating across acknowledged cycles without starting recovery", async () => {
        const clock = sdkClock()
        const { server, client, logs } = await start(mode, { heartbeatIntervalMs: 1_000, heartbeatAck: false })
        await settle(client.connect())
        // Each acknowledgement takes a different logical round trip, so the latency shows that it was processed
        let roundTrip = 0
        for (let cycle = 1; cycle <= 4; cycle++) {
            await clock.waiting(1_000)
            await clock.advance(1_000 - roundTrip)
            expect(client.state).toBe("Connected")
            await vi.waitFor(() => expect(server.commandsWithOp(Opcode.heartbeat)).toHaveLength(cycle))
            roundTrip = cycle * 10
            await clock.advance(roundTrip)
            server.send({ op: Opcode.heartbeatAck })
            await vi.waitFor(() => expect(client.gatewayLatencyMs).toBe(roundTrip))
        }
        // The next interval sends another heartbeat rather than ending the session
        await clock.advance(1_000 - roundTrip)
        await vi.waitFor(() => expect(server.commandsWithOp(Opcode.heartbeat)).toHaveLength(5))
        expect(client.state).toBe("Connected")
        expect(server.sockets).toHaveLength(1)
        expect(logs.withCode("lifecycle.connectionLost")).toEqual([])
    })

    test("retries close 4003 before READY or RESUMED, preserves Resume state, and fails permanently afterwards", async () => {
        const clock = sdkClock()
        const server = await startGatewayServer()
        stubFetchWithHostedDiscovery(async () => Response.json({}))
        let attempts = 0
        let releasePermit: (() => void) | undefined
        const client = (await setup(mode, {
            sharding: {
                totalShards: 1,
                identify: {
                    permit: (_shardId, _totalShards, signal) => {
                        attempts++
                        if (attempts > 1) return Promise.resolve()
                        return new Promise<void>((resolve, reject) => {
                            releasePermit = resolve
                            signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
                        })
                    },
                },
            },
        })) as AnyClient
        const connecting = settle(client.connect())
        await vi.waitFor(() => expect(server.sockets).toHaveLength(1))
        await vi.waitFor(() => expect(attempts).toBe(1))
        expect(server.commandsWithOp(Opcode.identify)).toEqual([])
        // Fluxer closes an unauthenticated socket with 4003 after one heartbeat interval without Identify
        server.closeCurrent(4003, "Not authenticated")
        await clock.waiting(500)
        await clock.advance(500)
        await connecting
        expect(client.state).toBe("Connected")
        expect(server.sockets).toHaveLength(2)
        expect(server.commandsWithOp(Opcode.identify)).toHaveLength(1)
        releasePermit?.()

        // A late Identify crossing Fluxer's timeout close before READY also retries instead of failing permanently
        let identifyCloses = 0
        const raceServer = await startGatewayServer({
            autoReady: () => identifyCloses > 0,
            onCommand: (command, socket) => {
                if (command.op === Opcode.identify && identifyCloses === 0) {
                    identifyCloses++
                    socket.close(4003, "Not authenticated")
                }
            },
        })
        const racing = (await setup(mode)) as AnyClient
        const racingConnect = settle(racing.connect())
        await clock.waiting(500)
        await clock.advance(500)
        await racingConnect
        expect(racing.state).toBe("Connected")
        expect(raceServer.sockets).toHaveLength(2)
        expect(raceServer.commandsWithOp(Opcode.identify)).toHaveLength(2)

        // During recovery, a 4003 crossing Resume before RESUMED retries while preserving the session for Resume
        let resumeCloses = 0
        const resumeServer = await startGatewayServer({
            autoReady: (command) => command.op !== Opcode.resume || resumeCloses > 0,
            onCommand: (command, socket) => {
                if (command.op === Opcode.resume && resumeCloses === 0) {
                    resumeCloses++
                    socket.close(4003, "Not authenticated")
                }
            },
        })
        const resuming = (await setup(mode)) as AnyClient
        await settle(resuming.connect())
        resumeServer.closeCurrent(4000)
        await clock.waiting(500)
        await clock.advance(500)
        await clock.waiting(1_000)
        await clock.advance(1_000)
        await vi.waitFor(() => expect(resuming.state).toBe("Connected"))
        expect(resumeServer.commandsWithOp(Opcode.identify)).toHaveLength(1)
        expect(resumeServer.commandsWithOp(Opcode.resume)).toHaveLength(2)

        // When retries are exhausted on pre-READY 4003, the surfaced ConnectionError carries the closed-4003 hint
        await startGatewayServer({
            autoReady: false,
            onCommand: (command, socket) => {
                if (command.op === Opcode.identify) socket.close(4003, "Not authenticated")
            },
        })
        const exhausted = (await setup(mode, { connection: { maxStartupAttempts: 1 } })) as AnyClient
        expect(await outcome(exhausted.connect())).toMatchObject({
            error: {
                _tag: "ConnectionError",
                reason: "closed",
                status: 4003,
                hint: expect.stringContaining("before Identify or Resume arrived in time"),
            },
        })

        // Once READY has completed, 4003 remains a permanent protocol failure
        const postReadyServer = await startGatewayServer()
        const established = (await setup(mode)) as AnyClient
        await settle(established.connect())
        const closing = outcome(established.waitForClose())
        postReadyServer.closeCurrent(4003, "Not authenticated")
        expect(await closing).toMatchObject({
            error: { _tag: "ConnectionError", reason: "protocol", status: 4003 },
        })
        expect(postReadyServer.sockets).toHaveLength(1)
    })

    test("reports field s for non-integer or negative dispatch sequence numbers", async () => {
        for (const sequence of [-1, 1.5]) {
            const { client } = await start(
                mode,
                {
                    autoReady: false,
                    onCommand: (command, socket) => {
                        if (command.op === Opcode.identify)
                            socket.send(
                                JSON.stringify({
                                    op: Opcode.dispatch,
                                    s: sequence,
                                    t: "READY",
                                    d: { session_id: "fixture-session" },
                                }),
                            )
                    },
                },
                { maxStartupAttempts: 1 },
            )
            expect(await outcome(client.connect())).toMatchObject({
                error: {
                    _tag: "ConnectionError",
                    reason: "protocol",
                    details: { opcode: Opcode.dispatch, field: "s" },
                },
            })
        }
    })

    test("ignores queued post-failure frames after INVALID_SESSION or RECONNECT so sequence and events are never mutated", async () => {
        const clock = sdkClock()
        const { server, client, raw, typed } = await start(mode)
        await settle(client.connect())
        await vi.waitFor(() => expect(raw).toEqual(["READY 1"]))

        // Deliver RECONNECT immediately followed in the same turn by a dispatch frame that must be ignored
        deliver({ op: Opcode.reconnect }, { op: Opcode.dispatch, s: 99, t: "TYPING_START", d: typing(99) })

        await clock.waiting(500)
        await clock.advance(500)
        await vi.waitFor(() => expect(client.state).toBe("Connected"))
        // Resume must use sequence 1 (NOT 99 from the post-RECONNECT frame) and TYPING_START must never be emitted
        const resume = server.commandsWithOp(Opcode.resume).at(-1) as { d?: { seq?: number } } | undefined
        expect(resume?.d?.seq).toBe(1)
        expect(typed).toEqual([])
        expect(raw.some((entry) => entry.startsWith("TYPING_START"))).toBe(false)
    })

    test("yields RateLimitError with retryAfterMs on sequence-less pre-READY RATE_LIMITED (opcode 2) + close 4008", async () => {
        for (const envelope of [
            { op: Opcode.dispatch, t: "RATE_LIMITED", d: { opcode: 2, retry_after: 12.345, meta: {} } },
            { op: Opcode.dispatch, s: null, t: "RATE_LIMITED", d: { opcode: 2, retry_after: 12.345, meta: {} } },
        ]) {
            const { client, logs, raw } = await start(
                mode,
                {
                    autoReady: false,
                    onCommand: (command, socket) => {
                        if (command.op !== Opcode.identify) return
                        socket.send(JSON.stringify(envelope))
                        socket.close(4008, "Session starts rate limited, retry after 13s")
                    },
                },
                { maxStartupAttempts: 1 },
            )
            expect(await outcome(client.connect())).toMatchObject({
                error: {
                    _tag: "RateLimitError",
                    source: "gateway",
                    retryAfterMs: 12_345,
                },
            })
            expect(counters(client).protocolFailures).toBe(0)
            expect(raw).toEqual(["RATE_LIMITED null"])
            expect(logs.withCode("lifecycle.connectionEnded").at(-1)).toMatchObject({
                closeCode: 4008,
                fields: { reason: "closed", classification: "RateLimitError" },
            })
        }

        // A non-fatal drop immediately after pre-READY RATE_LIMITED (opcode 2) still preserves retryAfterMs
        const { client: dropped } = await start(
            mode,
            {
                autoReady: false,
                onCommand: (command, socket) => {
                    if (command.op !== Opcode.identify) return
                    socket.send(
                        JSON.stringify({
                            op: Opcode.dispatch,
                            t: "RATE_LIMITED",
                            d: { opcode: 2, retry_after: 7.5, meta: {} },
                        }),
                    )
                    socket.close(1000)
                },
            },
            { maxStartupAttempts: 1 },
        )
        expect(await outcome(dropped.connect())).toMatchObject({
            error: {
                _tag: "RateLimitError",
                source: "gateway",
                retryAfterMs: 7_500,
            },
        })
        expect(counters(dropped).protocolFailures).toBe(0)
    })

    test("waits at least retry_after and survives four consecutive Identify RATE_LIMITED + 4008 hits in recovery", async () => {
        const clock = sdkClock()
        const waitsSeconds = [12.5, 8.2, 10, 9.5]
        let limitedHits = 0
        let firstReadySent = false
        const { server, client, logs, raw } = await start(mode, {
            autoReady: (command) => {
                if (command.op !== Opcode.identify) return true
                if (!firstReadySent) {
                    firstReadySent = true
                    return true
                }
                return limitedHits >= waitsSeconds.length
            },
            onCommand: (command, socket) => {
                if (command.op !== Opcode.identify || !firstReadySent) return
                // Initial connect uses autoReady above; only recovery Identify attempts hit the start limit
                if (server.commandsWithOp(Opcode.identify).length === 1) return
                if (limitedHits < waitsSeconds.length) {
                    const seconds = waitsSeconds[limitedHits]!
                    limitedHits += 1
                    socket.send(
                        JSON.stringify({
                            op: Opcode.dispatch,
                            t: "RATE_LIMITED",
                            d: { opcode: 2, retry_after: seconds, meta: {} },
                        }),
                    )
                    socket.close(4008, `Session starts rate limited, retry after ${Math.ceil(seconds)}s`)
                }
            },
        })

        await settle(client.connect())
        expect(client.state).toBe("Connected")
        expect(server.commandsWithOp(Opcode.identify)).toHaveLength(1)

        // Force a fresh Identify during recovery via INVALID_SESSION
        server.send({ op: Opcode.invalidSession, d: false })
        await clock.waiting(500)
        await clock.advance(500)

        for (let index = 0; index < waitsSeconds.length; index++) {
            const expectedIdentifies = index + 2
            await vi.waitFor(() => expect(server.commandsWithOp(Opcode.identify)).toHaveLength(expectedIdentifies))
            const retryAfterMs = Math.ceil(waitsSeconds[index]! * 1_000)
            // Recovery backoff ceilings under 0.5 jitter are 1000, 2000, 4000, 8000 ms, all below retryAfterMs
            await clock.waiting(retryAfterMs)
            expect(client.state).toBe("Recovering")
            expect(counters(client).protocolFailures).toBe(0)
            await clock.advance(retryAfterMs - 1)
            expect(server.commandsWithOp(Opcode.identify)).toHaveLength(expectedIdentifies)
            await clock.advance(1)
        }

        // Fifth recovery Identify succeeds without tripping protocolFailureLimit (3)
        await vi.waitFor(() => expect(client.state).toBe("Connected"))
        expect(server.commandsWithOp(Opcode.identify)).toHaveLength(waitsSeconds.length + 2)
        expect(counters(client).protocolFailures).toBe(0)
        expect(logs.withCode("lifecycle.connectionEnded")).toEqual([])
        // Pre-READY opcode-2 RATE_LIMITED dispatches surface on raw with sequence null
        expect(raw.filter((entry) => entry === "RATE_LIMITED null")).toHaveLength(waitsSeconds.length)
    })

    test("fails startup with RateLimitError immediately when Identify retry_after exceeds remaining startup budget", async () => {
        const clock = sdkClock()
        const { server, client } = await start(
            mode,
            {
                autoReady: false,
                onCommand: (command, socket) => {
                    if (command.op !== Opcode.identify) return
                    socket.send(
                        JSON.stringify({
                            op: Opcode.dispatch,
                            t: "RATE_LIMITED",
                            d: { opcode: 2, retry_after: 40, meta: {} },
                        }),
                    )
                    socket.close(4008, "Session starts rate limited, retry after 40s")
                },
            },
            { startupTimeoutMs: 30_000, maxStartupAttempts: 3 },
        )
        expect(await outcome(client.connect())).toMatchObject({
            error: { _tag: "RateLimitError", source: "gateway", retryAfterMs: 40_000 },
        })
        expect(server.commandsWithOp(Opcode.identify)).toHaveLength(1)
        expect(clock.pending.size).toBe(0)
    })

    test("still rejects sequence-less non-RATE_LIMITED dispatches, invalid pre-READY RATE_LIMITED and post-READY sequence-less RATE_LIMITED as protocol failures", async () => {
        // 1. Sequence-less MESSAGE_CREATE before READY is rejected at field s
        const { client: missingSeqPreReady } = await start(
            mode,
            {
                autoReady: false,
                onCommand: (command, socket) => {
                    if (command.op === Opcode.identify)
                        socket.send(
                            JSON.stringify({
                                op: Opcode.dispatch,
                                t: "MESSAGE_CREATE",
                                d: { id: "1", channel_id: "2", content: "hi" },
                            }),
                        )
                },
            },
            { maxStartupAttempts: 1 },
        )
        expect(await outcome(missingSeqPreReady.connect())).toMatchObject({
            error: {
                _tag: "ConnectionError",
                phase: "gateway",
                reason: "protocol",
                details: { opcode: Opcode.dispatch, field: "s" },
            },
        })

        // 2. Pre-READY RATE_LIMITED with opcode 8 (not Identify) is rejected as protocol failure
        const { client: wrongOpcode } = await start(
            mode,
            {
                autoReady: false,
                onCommand: (command, socket) => {
                    if (command.op === Opcode.identify)
                        socket.send(
                            JSON.stringify({
                                op: Opcode.dispatch,
                                t: "RATE_LIMITED",
                                d: { opcode: 8, retry_after: 2, meta: { guild_id: "1" } },
                            }),
                        )
                },
            },
            { maxStartupAttempts: 1 },
        )
        expect(await outcome(wrongOpcode.connect())).toMatchObject({
            error: {
                _tag: "ConnectionError",
                phase: "gateway",
                reason: "protocol",
                details: { opcode: Opcode.dispatch, dispatch: "RATE_LIMITED", field: "d.opcode" },
            },
        })

        // 3. Pre-READY RATE_LIMITED with invalid retry_after is rejected at d.retry_after
        const { client: badRetryAfter } = await start(
            mode,
            {
                autoReady: false,
                onCommand: (command, socket) => {
                    if (command.op === Opcode.identify)
                        socket.send(
                            JSON.stringify({
                                op: Opcode.dispatch,
                                t: "RATE_LIMITED",
                                d: { opcode: 2, retry_after: -5, meta: {} },
                            }),
                        )
                },
            },
            { maxStartupAttempts: 1 },
        )
        expect(await outcome(badRetryAfter.connect())).toMatchObject({
            error: {
                _tag: "ConnectionError",
                phase: "gateway",
                reason: "protocol",
                details: { opcode: Opcode.dispatch, dispatch: "RATE_LIMITED", field: "d.retry_after" },
            },
        })

        // 4. Post-READY sequence-less MESSAGE_CREATE and sequence-less RATE_LIMITED are both rejected as protocol failures
        for (const frame of [
            { op: Opcode.dispatch, t: "MESSAGE_CREATE", d: { id: "1", channel_id: "2", content: "hi" } },
            { op: Opcode.dispatch, t: "RATE_LIMITED", d: { opcode: 2, retry_after: 5, meta: {} } },
        ]) {
            const clock = sdkClock()
            const { client: established, logs } = await start(mode)
            await settle(established.connect())
            deliver(frame)
            expect(counters(established).protocolFailures).toBe(1)
            await clock.waiting(500)
            expect(logs.withCode("lifecycle.connectionLost").at(-1)).toMatchObject({
                fields: { reason: "protocol", next: "identify" },
            })
            await settle(established.shutdown())
            vi.restoreAllMocks()
        }
    })
})

test.each(["close", "error", "error then close"])("zstd-stream drains RATE_LIMITED before %s", async (ending) => {
    const encoder = zlib.createZstdCompress({ params: { [zlib.constants.ZSTD_c_windowLog]: 14 } })
    const decoder = zlib.createZstdDecompress({ params: { [zlib.constants.ZSTD_d_windowLogMax]: 14 } })
    onTestFinished(() => {
        encoder.destroy()
        decoder.destroy()
    })
    const compressFrame = (text: string) =>
        new Promise<Buffer>((resolve, reject) => {
            const chunks: Buffer[] = []
            const onData = (chunk: Buffer) => chunks.push(chunk)
            encoder.on("data", onData)
            encoder.once("error", reject)
            encoder.write(Buffer.from(text, "utf8"))
            encoder.flush(zlib.constants.ZSTD_e_flush, () => {
                encoder.off("data", onData)
                encoder.off("error", reject)
                resolve(Buffer.concat(chunks))
            })
        })
    const decompressFrame = (wire: Uint8Array) =>
        new Promise<string>((resolve, reject) => {
            const chunks: Buffer[] = []
            const onData = (chunk: Buffer) => chunks.push(chunk)
            decoder.on("data", onData)
            decoder.once("error", reject)
            decoder.write(wire)
            decoder.flush(() => {
                decoder.off("data", onData)
                decoder.off("error", reject)
                resolve(Buffer.concat(chunks).toString("utf8"))
            })
        })

    class MockZstdSocket extends EventEmitter implements GatewaySocket {
        readyState: number = SocketState.open
        send(data: string | Uint8Array, callback: (error?: Error) => void): void {
            callback()
            void (async () => {
                const parsed = JSON.parse(typeof data === "string" ? data : await decompressFrame(data)) as {
                    op: number
                }
                if (parsed.op !== Opcode.identify) return
                const hint = await compressFrame(
                    JSON.stringify({
                        op: Opcode.dispatch,
                        t: "RATE_LIMITED",
                        d: { opcode: 2, retry_after: 9.25, meta: {} },
                    }),
                )
                // The socket can fail on the same turn as a compressed notice, before the decoder runs
                this.emit("message", hint, true)
                if (ending !== "close") {
                    this.emit("error", Object.assign(new Error("Connection reset"), { code: "ECONNRESET" }))
                    if (ending === "error then close") this.close(CloseCode.abnormal)
                    return
                }
                this.readyState = SocketState.closed
                this.emit("close", CloseCode.rateLimited, "Session starts rate limited, retry after 10s")
            })()
        }
        close(code: number): void {
            if (this.readyState === SocketState.closed) return
            this.readyState = SocketState.closed
            this.emit("close", code)
        }
        terminate(): void {
            this.close(CloseCode.abnormal)
        }
    }

    const session: Session = { id: undefined, sequence: null }
    const exit = await Effect.runPromiseExit(
        runGatewaySession({
            messageDecoder: (raw) => decodeMessage(raw),
            url: "wss://gateway.fluxer.app/?v=1&encoding=json&compress=zstd-stream",
            token: Redacted.make("fixture-only"),
            session,
            timeoutMs: 5_000,
            compress: "zstd-stream",
            onReady: () => {},
            onLatency: () => {},
            onRecovering: () => {},
            onDispatch: () => {},
            sockets: () => {
                const socket = new MockZstdSocket()
                void compressFrame(JSON.stringify({ op: Opcode.hello, d: { heartbeat_interval: 60_000 } })).then(
                    (hello) => socket.emit("message", hello, true),
                )
                return socket
            },
        }),
    )
    expect(Exit.isFailure(exit)).toBe(true)
    const failure = Exit.isFailure(exit)
        ? exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error
        : undefined
    expect(failure).toMatchObject({
        retry: true,
        resetSession: false,
        ...(ending === "close"
            ? {
                  end: "closed",
                  closeCode: CloseCode.rateLimited,
                  closeReason: "Session starts rate limited, retry after 10s",
              }
            : { end: "network" }),
        failure: { _tag: "RateLimitError", source: "gateway", retryAfterMs: 9_250 },
    })
})
