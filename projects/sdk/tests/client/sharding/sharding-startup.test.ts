import { EventEmitter } from "node:events"
import { setImmediate as turn } from "node:timers/promises"
import { afterEach, expect, test, vi } from "vitest"
import type { Client, ClientOptions, WebSocketLike } from "../../../src/index.js"
import type { Client as NativeClient } from "../../../src/effect.js"
import type { SessionSnapshot } from "../../../src/sharding.js"
import { CloseCode, Opcode } from "../../../src/internal/protocol/gateway.js"
import { describeBothApis, setup, type Mode } from "../../support/both-apis.js"
import { sdkClock, type SdkClock } from "../../support/client-clock.js"
import { hostedDiscoveryDocument } from "../../support/hosted-discovery.js"
import { captureLogs } from "../../support/log-capture.js"
import { settle } from "../../support/settle.js"

afterEach(() => vi.restoreAllMocks())

/** How long Fluxer keeps a socket open that sends neither Identify nor Resume, one heartbeat interval */
const unauthenticatedMs = 41_250
/** SDK time between two looks at the simulated sockets */
const stepMs = 250

interface Frame {
    readonly op: number
    readonly d: {
        readonly shard?: readonly [number, number]
        readonly session_id?: string
        readonly seq?: number
    }
}

/** One client socket. The gateway below decides when it answers, so nothing here has a timer */
class SimulatedSocket extends EventEmitter implements WebSocketLike {
    readyState = 1
    greeted = false
    /** SDK time of its Identify or Resume */
    authenticatedAt: number | undefined
    op: number | undefined
    shardId: number | undefined
    constructor(
        readonly openedAt: number,
        private readonly receive: (socket: SimulatedSocket, frame: Frame) => void,
    ) {
        super()
    }
    send(data: string, callback: (error?: Error) => void) {
        queueMicrotask(() => callback())
        this.receive(this, JSON.parse(data) as Frame)
    }
    deliver(frame: unknown) {
        queueMicrotask(() => {
            if (this.readyState === 1) this.emit("message", Buffer.from(JSON.stringify(frame)), false)
        })
    }
    end(code: number) {
        if (this.readyState !== 1) return
        this.readyState = 3
        queueMicrotask(() => this.emit("close", code))
    }
    close(code: number) {
        this.end(code)
    }
    terminate() {
        this.end(CloseCode.abnormal)
    }
}

/**
 * An in-memory gateway on SDK time with Fluxer's close rule: A socket gets HELLO after helloMs, and is closed with 4003
 * when it sends neither Identify nor Resume in time. The answer option can replace READY and RESUMED
 */
function simulatedGateway(
    clock: SdkClock,
    options: {
        readonly helloMs?: number
        /** Whether the socket with this number, counted from 0, ever gets HELLO */
        readonly greets?: (index: number) => boolean
        /** Answer a Resume, true for RESUMED or false for INVALID_SESSION */
        readonly resumes?: () => boolean
    } = {},
) {
    const { helloMs = 500, greets = () => true, resumes = () => true } = options
    const sockets: SimulatedSocket[] = []
    /** Sockets the gateway closed because they stayed unauthenticated */
    const expired: SimulatedSocket[] = []
    const receive = (socket: SimulatedSocket, { op, d }: Frame) => {
        if (op === Opcode.heartbeat) return socket.deliver({ op: Opcode.heartbeatAck })
        if (op !== Opcode.identify && op !== Opcode.resume) return
        socket.authenticatedAt = clock.now()
        socket.op = op
        if (op === Opcode.identify) {
            socket.shardId = d.shard?.[0] ?? 0
            socket.deliver({
                op: Opcode.dispatch,
                s: 1,
                t: "READY",
                d: { session_id: `session-${sockets.indexOf(socket)}`, ...(d.shard ? { shard: d.shard } : {}) },
            })
        } else if (resumes()) socket.deliver({ op: Opcode.dispatch, s: d.seq, t: "RESUMED", d: {} })
        else socket.deliver({ op: Opcode.invalidSession, d: false })
    }
    const tick = () => {
        for (const [index, socket] of sockets.entries()) {
            if (socket.readyState !== 1) continue
            const age = clock.now() - socket.openedAt
            if (!socket.greeted && age >= helloMs && greets(index)) {
                socket.greeted = true
                socket.deliver({ op: Opcode.hello, d: { heartbeat_interval: unauthenticatedMs } })
            }
            if (socket.authenticatedAt === undefined && age >= unauthenticatedMs) {
                expired.push(socket)
                socket.end(CloseCode.notAuthenticated)
            }
        }
    }
    return {
        sockets,
        expired,
        open: () => sockets.filter((socket) => socket.readyState === 1),
        with: (op: number) => sockets.filter((socket) => socket.op === op),
        transport: {
            fetch: async () => Response.json(hostedDiscoveryDocument),
            webSocket: () => {
                const socket = new SimulatedSocket(clock.now(), receive)
                sockets.push(socket)
                return socket
            },
        },
        /** Move SDK time in steps until the condition holds, failing once limitMs of SDK time passed */
        async until(condition: () => boolean, limitMs: number) {
            const start = clock.now()
            for (let index = 0; index < 5; index++) await turn()
            while (!condition()) {
                if (clock.now() - start >= limitMs) throw new Error(`Not reached within ${limitMs} ms of SDK time`)
                await clock.advance(stepMs)
                tick()
                await turn()
            }
        },
    }
}

type Gateway = ReturnType<typeof simulatedGateway>

async function start(mode: Mode, gateway: Gateway, options: Omit<ClientOptions, "token" | "transport">) {
    const logs = captureLogs()
    const client = (await setup(mode, { logging: logs.logging, ...options, transport: gateway.transport })) as
        Client | NativeClient
    return { client: client as Client, logs }
}

/** Start connecting and record the outcome, so a test can move time while it is pending */
function connect(client: Client) {
    const result: { done: boolean; error?: unknown } = { done: false }
    void settle(client.connect()).then(
        () => (result.done = true),
        (error: unknown) => {
            result.done = true
            result.error = error
        },
    )
    return result
}

/** Connect the client and return the SDK time it took */
async function connected(client: Client, gateway: Gateway, limitMs: number) {
    const connecting = connect(client)
    await gateway.until(() => connecting.done, limitMs)
    if (connecting.error !== undefined) throw connecting.error
}

/** The shortest time between two of the given sockets' Identify commands */
function closestIdentifies(sockets: readonly SimulatedSocket[]) {
    const times = sockets.map((socket) => socket.authenticatedAt!).toSorted((left, right) => left - right)
    return Math.min(...times.slice(1).map((time, index) => time - times[index]!))
}

/** An identify coordinator whose permits the test grants one at a time */
function heldPermits() {
    const requests: { readonly shardId: number; readonly signal: AbortSignal; readonly grant: () => void }[] = []
    return {
        requests,
        identify: {
            permit: (shardId: number, _totalShards: number, signal: AbortSignal) =>
                new Promise<void>((grant) => requests.push({ shardId, signal, grant })),
        },
    }
}

const allConnected = (client: Client) => () => client.state === "Connected"

describeBothApis("new sessions of many shards", (mode) => {
    test("130 shards start one second apart without a socket that Fluxer closes for its missing Identify", async () => {
        const clock = sdkClock()
        const gateway = simulatedGateway(clock)
        const { client, logs } = await start(mode, gateway, { sharding: { totalShards: 130 } })
        await connected(client, gateway, 135_000)
        expect(gateway.expired).toEqual([])
        // One socket per shard, so no shard needed a second attempt
        expect(gateway.sockets).toHaveLength(130)
        expect(closestIdentifies(gateway.sockets)).toBeGreaterThanOrEqual(1_000)
        const waits = gateway.sockets.map((socket) => socket.authenticatedAt! - socket.openedAt)
        expect(Math.max(...waits)).toBeLessThanOrEqual(5_000)
        expect(logs.withCode("lifecycle.retry")).toEqual([])
    })

    test("40 shards that lose their sessions together each reconnect with their first attempt", async () => {
        const clock = sdkClock()
        const gateway = simulatedGateway(clock)
        const { client, logs } = await start(mode, gateway, { sharding: { totalShards: 40 } })
        await connected(client, gateway, 45_000)
        for (const socket of gateway.open()) socket.deliver({ op: Opcode.invalidSession, d: false })
        await gateway.until(() => client.state === "Recovering", 1_000)
        await gateway.until(allConnected(client), 45_000)
        const replacements = gateway.sockets.slice(40)
        expect(replacements).toHaveLength(40)
        expect(gateway.expired).toEqual([])
        expect(closestIdentifies(replacements)).toBeGreaterThanOrEqual(1_000)
        // A timed-out attempt would log another retry
        expect(logs.withCode("lifecycle.connectionLost")).toHaveLength(40)
        expect(logs.withCode("lifecycle.retry")).toEqual([])
    })

    test("waiting for a turn uses none of a short recovery attempt limit", async () => {
        const clock = sdkClock()
        const gateway = simulatedGateway(clock)
        const { client, logs } = await start(mode, gateway, {
            sharding: { totalShards: 12 },
            connection: { recovery: { attemptTimeoutMs: 1_000 } },
        })
        await connected(client, gateway, 20_000)
        for (const socket of gateway.open()) socket.deliver({ op: Opcode.invalidSession, d: false })
        await gateway.until(() => client.state === "Recovering", 1_000)
        await gateway.until(allConnected(client), 20_000)
        expect(gateway.sockets).toHaveLength(24)
        expect(logs.withCode("lifecycle.retry")).toEqual([])
    })

    test("a shard that waits for its turn is Recovering without an attempt or a scheduled retry", async () => {
        const clock = sdkClock()
        const gateway = simulatedGateway(clock)
        const { client } = await start(mode, gateway, { sharding: { totalShards: 20 } })
        await connected(client, gateway, 25_000)
        for (const socket of gateway.open()) socket.deliver({ op: Opcode.invalidSession, d: false })
        await gateway.until(() => gateway.sockets.length > 20, 2_000)
        const attempting = client.shards.filter((shard) => shard.recovery !== null)
        // An open socket and a running attempt belong together, and every other shard still waits
        expect(attempting).toHaveLength(gateway.open().length)
        expect(attempting.length).toBeLessThan(20)
        expect(new Set(client.shards.map((shard) => shard.state))).toEqual(new Set(["Recovering"]))
        expect(client.diagnostics().counters.reconnects).toBe(attempting.length)
    })

    test("resuming shards open their sockets at once, and only refused ones wait for a turn", async () => {
        const clock = sdkClock()
        vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000)
        const gateway = simulatedGateway(clock, { resumes: () => false })
        const snapshot = (shardId: number): SessionSnapshot => ({
            sessionId: `saved-${shardId}`,
            sequence: 7,
            resumeUrl: "wss://gateway.fluxer.com/?v=1&encoding=json",
            savedAt: 1_700_000_000_000,
            totalShards: 12,
        })
        const { client } = await start(mode, gateway, {
            sharding: { totalShards: 12, sessions: { load: async (id) => snapshot(id), save: async () => {} } },
        })
        await connected(client, gateway, 30_000)
        const resumed = gateway.with(Opcode.resume)
        expect(resumed.map((socket) => socket.openedAt)).toEqual(Array(12).fill(0))
        const identified = gateway.with(Opcode.identify)
        expect(identified).toHaveLength(12)
        expect(closestIdentifies(identified)).toBeGreaterThanOrEqual(1_000)
        expect(gateway.expired).toEqual([])
    })

    test("a socket that never answers does not hold up the other shards' sessions", async () => {
        const clock = sdkClock()
        const gateway = simulatedGateway(clock, { greets: (index) => index !== 0 })
        const { client } = await start(mode, gateway, { sharding: { totalShards: 12 } })
        connect(client)
        await gateway.until(() => gateway.with(Opcode.identify).length === 11, 15_000)
        expect(client.shards.filter((shard) => shard.state === "Connected")).toHaveLength(11)
    })

    test.each([12, 20])("five sockets that never answer do not end the startup of %i shards", async (totalShards) => {
        const clock = sdkClock()
        const gateway = simulatedGateway(clock, { greets: (index) => index >= 5 })
        const { client } = await start(mode, gateway, { sharding: { totalShards } })
        const connecting = connect(client)
        // The other shards need five seconds for the first places and one second each
        await gateway.until(() => gateway.with(Opcode.identify).length === totalShards - 5, totalShards * 1_000 + 2_000)
        await gateway.until(() => connecting.done, 60_000)
        expect(connecting.error).toBeUndefined()
        expect(closestIdentifies(gateway.with(Opcode.identify))).toBeGreaterThanOrEqual(1_000)
        expect(gateway.expired.length).toBeLessThanOrEqual(5)
    })

    test("many connections that hang during recovery slow the other shards down only a little", async () => {
        const clock = sdkClock()
        let recovering = false
        const gateway = simulatedGateway(clock, { greets: (index) => !recovering || index % 4 !== 0 })
        const { client } = await start(mode, gateway, { sharding: { totalShards: 40 } })
        await connected(client, gateway, 45_000)
        recovering = true
        for (const socket of gateway.open()) socket.deliver({ op: Opcode.invalidSession, d: false })
        await gateway.until(() => client.state === "Recovering", 1_000)
        await gateway.until(() => client.shards.filter((shard) => shard.state === "Connected").length >= 30, 45_000)
    })

    test("a permit granted after the first startup deadline still has the time that the first Identify added", async () => {
        const clock = sdkClock()
        const gateway = simulatedGateway(clock)
        const { requests, identify } = heldPermits()
        const { client, logs } = await start(mode, gateway, {
            sharding: { totalShards: 2, identify },
        })
        const connecting = connect(client)
        await gateway.until(() => requests.length === 1, 1_000)
        requests[0]!.grant()
        await gateway.until(() => requests.length === 2, 1_000)
        const until = clock.now() + 40_000
        await gateway.until(() => clock.now() >= until, 41_000)
        requests[1]!.grant()
        await gateway.until(() => connecting.done, 5_000)
        expect(connecting.error).toBeUndefined()
        expect(requests).toHaveLength(2)
        expect(gateway.sockets).toHaveLength(2)
        expect(logs.withCode("lifecycle.retry")).toEqual([])
    })

    test("a permit that never settles counts as failed after two minutes, so recovery asks again", async () => {
        const clock = sdkClock()
        const gateway = simulatedGateway(clock)
        const { requests, identify } = heldPermits()
        const { client, logs } = await start(mode, gateway, { sharding: { totalShards: 1, identify } })
        const connecting = connect(client)
        await gateway.until(() => requests.length === 1, 1_000)
        requests[0]!.grant()
        await gateway.until(() => connecting.done, 5_000)
        gateway.open()[0]!.deliver({ op: Opcode.invalidSession, d: false })
        await gateway.until(() => requests.length === 2, 2_000)
        await gateway.until(() => requests.length === 3, 125_000)
        expect(requests[1]!.signal.aborted).toBe(true)
        expect(logs.withCode("lifecycle.identifyPermitFailed")).toHaveLength(1)
        requests[2]!.grant()
        await gateway.until(allConnected(client), 5_000)
    })

    test("a socket that fails before Identify gives its turn to the next shard and gets another one", async () => {
        const clock = sdkClock()
        const gateway = simulatedGateway(clock, { greets: (index) => index >= 5 })
        const { client } = await start(mode, gateway, { sharding: { totalShards: 12 } })
        const connecting = connect(client)
        await gateway.until(() => gateway.sockets.length === 5, 1_000)
        for (const socket of gateway.open()) socket.end(CloseCode.abnormal)
        await gateway.until(() => connecting.done, 20_000)
        expect(connecting.error).toBeUndefined()
        expect(gateway.with(Opcode.identify)).toHaveLength(12)
        expect(closestIdentifies(gateway.with(Opcode.identify))).toBeGreaterThanOrEqual(1_000)
    })

    test("a permit that outlasts Fluxer's patience and the attempt limit still starts the session", async () => {
        const clock = sdkClock()
        const gateway = simulatedGateway(clock)
        const { requests, identify } = heldPermits()
        const { client, logs } = await start(mode, gateway, { sharding: { totalShards: 2, identify } })
        const connecting = connect(client)
        for (let shard = 1; shard <= 2; shard++) {
            await gateway.until(() => requests.length === shard, 1_000)
            requests[shard - 1]!.grant()
        }
        await gateway.until(() => connecting.done, 5_000)
        expect(connecting.error).toBeUndefined()
        gateway.open()[0]!.deliver({ op: Opcode.invalidSession, d: false })
        await gateway.until(() => requests.length === 3, 2_000)
        const until = clock.now() + 90_000
        await gateway.until(() => clock.now() >= until, 90_000)
        // No socket opens before the permit, and the same request is still the one that counts
        expect(gateway.sockets).toHaveLength(2)
        expect(requests).toHaveLength(3)
        expect(requests[2]!.signal.aborted).toBe(false)
        requests[2]!.grant()
        await gateway.until(allConnected(client), 5_000)
        expect(gateway.sockets).toHaveLength(3)
        expect(logs.withCode("lifecycle.retry")).toEqual([])
    })

    test("the startup deadline ends a wait for a permit that never comes", async () => {
        const clock = sdkClock()
        const gateway = simulatedGateway(clock)
        const { requests, identify } = heldPermits()
        const { client } = await start(mode, gateway, {
            sharding: { totalShards: 2, identify },
            connection: { startupTimeoutMs: 5_000 },
        })
        const connecting = connect(client)
        await gateway.until(() => connecting.done, 6_000)
        expect(connecting.error).toMatchObject({ _tag: "ConnectionTimeoutError", timeoutMs: 5_000 })
        expect(clock.now()).toBe(5_000)
        expect(requests.map((request) => request.signal.aborted)).toEqual([true])
        expect(gateway.sockets).toEqual([])
    })

    test("shutdown ends every wait for a turn without opening another socket", async () => {
        const clock = sdkClock()
        const gateway = simulatedGateway(clock)
        const { client } = await start(mode, gateway, { sharding: { totalShards: 30 } })
        const connecting = connect(client)
        await gateway.until(() => gateway.with(Opcode.identify).length === 3, 5_000)
        const opened = gateway.sockets.length
        await settle(client.shutdown())
        await gateway.until(() => connecting.done, 1_000)
        expect(connecting.error).toBeDefined()
        expect(gateway.sockets).toHaveLength(opened)
        expect(gateway.open()).toEqual([])
        expect(clock.pending.size).toBe(0)
    })
})
