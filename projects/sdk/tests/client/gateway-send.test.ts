import { Clock, Effect, Exit, Fiber, Redacted } from "effect"
import { TestClock } from "effect/testing"
import { afterEach, describe, expect, test, vi } from "vitest"
import { ClientClosedError, GatewaySendError, type Client } from "../../src/index.js"
import type { Client as NativeClient } from "../../src/effect.js"
import { nowMs } from "../../src/internal/clock.js"
import { commandPacer, gatewayCommands } from "../../src/internal/gateway/commands.js"
import { Opcode } from "../../src/internal/protocol/gateway.js"
import { describeBothApis, setup } from "../support/both-apis.js"
import { runWithTestClock } from "../support/clock.js"
import { startGatewayServer } from "../support/gateway-server.js"
import { stubFetchWithHostedDiscovery } from "../support/hosted-discovery.js"
import { captureLogs } from "../support/log-capture.js"
import { expectErr, settle } from "../support/settle.js"

vi.mock("ws", (original) => import("../support/ws-redirect.js").then((ws) => ws.redirectWebSocket(original)))
afterEach(() => vi.unstubAllGlobals())

type AnyClient = Client | NativeClient

function send(client: AnyClient, shardId: number, op: number, d: unknown) {
    return (client as Client).gateway.send(shardId, op, d)
}

async function connected(mode: "default" | "native", options: Parameters<typeof setup>[1] = {}) {
    const server = await startGatewayServer()
    stubFetchWithHostedDiscovery(async () => Response.json({}))
    const client = (await setup(mode, options)) as AnyClient
    await settle((client as Client).connect())
    return { server, client }
}

describeBothApis("gateway.send", (mode) => {
    test("hands the exact frame to the connection and logs it at Debug", async () => {
        const logs = captureLogs()
        const { server, client } = await connected(mode, { logging: { ...logs.logging, level: "debug" } })
        const data = { guild_ids: ["40"], nonce: "counts-1" }
        const sending = settle(send(client, 0, Opcode.requestGuildCounts, data))
        // The operation copies the data when it starts, so later changes cannot alter the frame
        data.nonce = "changed"
        await sending
        await vi.waitFor(() =>
            expect(server.commandsWithOp(Opcode.requestGuildCounts).map((command) => command.d)).toEqual([
                { guild_ids: ["40"], nonce: "counts-1" },
            ]),
        )
        expect(logs.withCode("gateway.commandSent")).toEqual([
            expect.objectContaining({ level: "debug", shardId: 0, fields: { opcode: Opcode.requestGuildCounts } }),
        ])
    })

    test("rejects session-control and server-only opcodes as reserved without sending", async () => {
        const { server, client } = await connected(mode)
        const before = server.commands.length
        for (const op of [
            Opcode.heartbeat,
            Opcode.identify,
            Opcode.resume,
            Opcode.dispatch,
            Opcode.reconnect,
            Opcode.invalidSession,
            Opcode.hello,
            Opcode.heartbeatAck,
            // Gateway Error, server to client only (fluxer_gateway/src/utils/constants.erl:47)
            12,
            // Voice Server Ping, reserved, and Fluxer closes a client that sends it
            5,
        ]) {
            const error = await expectErr(send(client, 0, op, null))
            expect(error).toBeInstanceOf(GatewaySendError)
            expect(error).toMatchObject({ reason: "reserved", shardId: 0, opcode: op, code: "gateway.send.reserved" })
        }
        expect(server.commands.slice(before).filter((command) => command.op !== Opcode.heartbeat)).toEqual([])
    })

    test.each([
        { name: "a fractional shard ID", shardId: 0.5, op: 15, d: null, path: "shardId" },
        { name: "a negative opcode", shardId: 0, op: -1, d: null, path: "op" },
        { name: "undefined data", shardId: 0, op: 15, d: undefined, path: "d" },
        { name: "data JSON cannot encode", shardId: 0, op: 15, d: { count: 1n }, path: "d" },
        { name: "a frame above 16,384 bytes", shardId: 0, op: 15, d: "x".repeat(16_369), path: "d" },
    ])("rejects $name as input", async ({ shardId, op, d, path }) => {
        const { client } = await connected(mode)
        const error = await expectErr(send(client, shardId, op, d))
        expect(error).toMatchObject({ reason: "input", inputValidation: expect.objectContaining({ path }) })
        expect(Object.isFrozen((error as GatewaySendError).details)).toBe(true)
    })

    test("accepts a frame of exactly 16,384 bytes", async () => {
        const { server, client } = await connected(mode)
        const overhead = Buffer.byteLength(JSON.stringify({ op: 15, d: "" }))
        await settle(send(client, 0, 15, "x".repeat(16_384 - overhead)))
        await vi.waitFor(() => expect(server.commandsWithOp(15)).toHaveLength(1))
    })

    test("rejects shards this client does not own, and shards that are not connected", async () => {
        stubFetchWithHostedDiscovery(async () => Response.json({}))
        const client = (await setup(mode, { sharding: { totalShards: 2, shardIds: [1] } })) as AnyClient
        expect(await expectErr(send(client, 0, 15, null))).toMatchObject({ reason: "notOwned", shardId: 0 })
        expect(await expectErr(send(client, 1, 15, null))).toMatchObject({ reason: "notReady", shardId: 1 })
    })

    test("fails with ClientClosedError after shutdown", async () => {
        const { client } = await connected(mode)
        await settle((client as Client).shutdown())
        expect(await expectErr(send(client, 0, 15, null))).toBeInstanceOf(ClientClosedError)
    })

    test("fails queued gateway commands with ClientClosedError when shutdown closes the client", async () => {
        const { server, client } = await connected(mode)
        // Fill the shard pacer's 500-command rolling window so later concurrent sends wait in the pacer queue
        const burst = Array.from({ length: 500 }, (_, index) => settle(send(client, 0, 15, index)))
        await Promise.all(burst)
        await vi.waitFor(() => expect(server.commandsWithOp(15)).toHaveLength(500))
        const queued = [
            expectErr(send(client, 0, 15, "queued-1")),
            expectErr(send(client, 0, 15, "queued-2")),
            expectErr(send(client, 0, 15, "queued-3")),
        ]
        // Let the queued submissions enter the pacer before shutdown closes the shard
        await Promise.resolve()
        await settle((client as Client).shutdown())
        const errors = await Promise.all(queued)
        for (const error of errors) expect(error).toBeInstanceOf(ClientClosedError)
    })
})

describe("outbound command pacing", () => {
    const window = 1_000
    function pacerFixture(clock: Clock.Clock, budget = 2) {
        const sent: [number, unknown][] = []
        let open = true
        const pacer = commandPacer({
            send: (op, d) => {
                if (!open) return false
                sent.push([op, d])
                return true
            },
            now: () => nowMs(clock),
            logger: undefined,
            shardId: 0,
            budget,
            windowMs: window,
        })
        return { sent, pacer, disconnect: () => (open = false) }
    }

    test("keeps paced commands inside the rolling budget in submission order while control is never delayed", () =>
        runWithTestClock(
            Effect.gen(function* () {
                const clock = yield* Clock.Clock
                const { sent, pacer } = pacerFixture(clock)
                const commands = gatewayCommands(
                    (op, d) => {
                        sent.push([op, d])
                        return true
                    },
                    pacer.send,
                    {
                        token: Redacted.make("fixture-only-not-a-credential"),
                        session: { id: "session", sequence: 5 },
                        resuming: true,
                        shard: undefined,
                    },
                )
                yield* Effect.forkChild(pacer.run)
                commands.guildCounts(["1"], "a")
                yield* TestClock.adjust(400)
                commands.guildCounts(["2"], "b")
                commands.guildCounts(["3"], "c")
                const submitted = yield* Effect.forkChild(pacer.submit(20, { value: 1 }))
                commands.authenticate()
                yield* Effect.yieldNow
                expect(sent.map(([op]) => op)).toEqual([15, 15, Opcode.resume])
                // The first window slot frees 1,000 ms after the first send, the second 400 ms later
                yield* TestClock.adjust(599)
                expect(sent).toHaveLength(3)
                yield* TestClock.adjust(1)
                expect(sent.map(([, d]) => d)).toEqual([
                    { guild_ids: ["1"], nonce: "a" },
                    { guild_ids: ["2"], nonce: "b" },
                    expect.objectContaining({ session_id: "session", seq: 5 }),
                    { guild_ids: ["3"], nonce: "c" },
                ])
                yield* TestClock.adjust(400)
                expect(sent.at(-1)).toEqual([20, { value: 1 }])
                expect(Exit.isSuccess(yield* Fiber.await(submitted))).toBe(true)
            }),
        ))

    test("fails a submission as closed once the pacer closed", () =>
        runWithTestClock(
            Effect.gen(function* () {
                const clock = yield* Clock.Clock
                const { pacer } = pacerFixture(clock, 1)
                pacer.close()
                expect(yield* Effect.flip(pacer.submit(20, "late"))).toBe("closed")
            }),
        ))

    test("paces at the documented 500 commands per window, leaving 100 of Fluxer's 600 for control", () =>
        runWithTestClock(
            Effect.gen(function* () {
                const clock = yield* Clock.Clock
                const sent: unknown[] = []
                // The production defaults: No budget or window override
                const pacer = commandPacer({
                    send: (_op, d) => {
                        sent.push(d)
                        return true
                    },
                    now: () => nowMs(clock),
                    logger: undefined,
                    shardId: 0,
                })
                yield* Effect.forkChild(pacer.run)
                for (let index = 0; index <= 500; index++) pacer.send(15, index)
                yield* Effect.yieldNow
                expect(sent).toHaveLength(500)
                yield* TestClock.adjust(59_999)
                expect(sent).toHaveLength(500)
                yield* TestClock.adjust(1)
                expect(sent).toHaveLength(501)
                expect(sent.at(-1)).toBe(500)
                pacer.close()
            }),
        ))
})
