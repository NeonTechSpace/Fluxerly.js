import { Effect, Exit, Scope } from "effect"
import { afterEach, expect, onTestFinished, test, vi } from "vitest"
import { ConnectionError, ShardConnectionError, type Client, type ShardingOptions } from "../../../src/index.js"
import { createTestClient as createDefaultTestClient, type TestClientOptions } from "../../../src/testing.js"
import { createTestClient as createNativeTestClient } from "../../../src/effect-testing.js"
import { Opcode } from "../../../src/internal/protocol/gateway.js"
import { gatewayBotAnswer } from "../../../src/internal/testing/discovery.js"
import { describeBothApis, setup, type Mode } from "../../support/both-apis.js"
import { sdkClock } from "../../support/client-clock.js"
import { startGatewayServer } from "../../support/gateway-server.js"
import { stubFetchWithHostedDiscovery } from "../../support/hosted-discovery.js"
import { captureLogs } from "../../support/log-capture.js"
import { settle } from "../../support/settle.js"

vi.mock("ws", (original) => import("../../support/ws-redirect.js").then((ws) => ws.redirectWebSocket(original)))
afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

/** A community ID that Fluxer routes to shard 0 under one shard and to shard 1 under any more */
const movingGuildId = String(1n << 22n)

/**
 * One in-memory test client in either API style, whose Fluxer recommends one shard until the test chooses another number
 */
async function open(mode: Mode, options: TestClientOptions) {
    let shards = 1
    const recommend = (count: number) => {
        shards = count
    }
    const respond = () => ({ body: { ...gatewayBotAnswer(0), shards } })
    if (mode === "default") {
        const test = createDefaultTestClient(options)
        onTestFinished(() => test.shutdown())
        test.rest.respond("GET /gateway/bot", respond)
        return {
            test,
            client: test.client,
            recommend,
            ready: () => test.ready(),
            emit: (type: string, payload: unknown) => test.emit(type, payload),
            disconnect: async (shardId: number, code: number) => test.disconnect({ shardId, code }),
            closed: async () => {
                const closed = await test.client.waitForClose()
                return closed.isErr() ? closed.error : undefined
            },
            shutdown: async () => {
                await test.client.shutdown()
            },
        }
    }
    const scope = Scope.makeUnsafe()
    onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)))
    const test = await Effect.runPromise(createNativeTestClient(options as never).pipe(Scope.provide(scope)))
    test.rest.respond("GET /gateway/bot", respond)
    return {
        test,
        client: test.client,
        recommend,
        ready: () => Effect.runPromise(test.ready()),
        emit: (type: string, payload: unknown) => Effect.runSync(test.emit(type, payload)),
        disconnect: (shardId: number, code: number) => Effect.runPromise(test.disconnect({ shardId, code })),
        closed: () => Effect.runPromise(Effect.flip(test.client.waitForClose())).catch(() => undefined),
        shutdown: () => Effect.runPromise(test.client.shutdown()),
    }
}

type Driver = Awaited<ReturnType<typeof open>>

/** Wait until the client runs every shard of a totalShards plan, all connected */
async function connectedWith(driver: Driver, totalShards: number) {
    await vi.waitFor(
        () => {
            expect(driver.client.state).toBe("Connected")
            expect(driver.client.shards.map((shard) => [shard.shardId, shard.state])).toEqual(
                Array.from({ length: totalShards }, (_, shardId) => [shardId, "Connected"]),
            )
        },
        { interval: 5 },
    )
}

const logsWithCode = (driver: Driver, code: string) => driver.test.logs().filter((record) => record.code === code)

// An identify coordinator replaces the SDK's one-second spacing between shards, which keeps these tests fast
const coordinated: ShardingOptions = { totalShards: "auto", identify: { permit: async () => {} } }

describeBothApis("automatic resharding", (mode) => {
    test("moves every shard to the newly recommended plan after a 4011 closure and keeps running", async () => {
        const clock = sdkClock()
        const driver = await open(mode, { sharding: "auto", cache: { guilds: true } })
        await driver.ready()
        expect(driver.client.shards.map((shard) => [shard.shardId, shard.sessionEpoch])).toEqual([[0, 1]])
        driver.emit("GUILD_CREATE", driver.test.fixtures.guildCreate({ guild: { id: movingGuildId } }))
        expect(driver.client.diagnostics().caches.guilds.retainedEntries).toBe(1)
        expect(driver.client.shardIdForGuild(movingGuildId)).toBe(0)

        driver.recommend(4)
        await driver.disconnect(0, 4011)
        // Without an identify coordinator, the SDK starts the new plan's shard sessions one second apart
        for (let started = 1; started < 4; started++) {
            await clock.waiting(1_000)
            await clock.advance(1_000)
        }
        await connectedWith(driver, 4)

        expect(logsWithCode(driver, "lifecycle.resharded")).toEqual([
            expect.objectContaining({
                level: "warn",
                shardId: 0,
                fields: { recommendedShards: 4, previousTotalShards: 1, totalShards: 4 },
            }),
        ])
        expect(logsWithCode(driver, "lifecycle.connectionEnded")).toEqual([])
        const identifies = driver.test.commands().filter((command) => command.op === 2)
        expect(identifies.slice(1).map((command) => (command.d as { shard?: unknown }).shard)).toEqual([
            [0, 4],
            [1, 4],
            [2, 4],
            [3, 4],
        ])
        // Each shard of the new plan starts a new session, numbered after every earlier one, so none repeats a value
        expect(driver.client.shards.map((shard) => shard.sessionEpoch).toSorted()).toEqual([2, 3, 4, 5])
        // Guild-scoped entries from the old sessions are released, and routing follows the new total
        expect(driver.client.diagnostics().caches.guilds.retainedEntries).toBe(0)
        expect(driver.client.shardIdForGuild(movingGuildId)).toBe(1)
        driver.emit("GUILD_CREATE", driver.test.fixtures.guildCreate({ guild: { id: movingGuildId } }))
        expect(driver.client.diagnostics().caches.guilds.retainedEntries).toBe(1)
    })

    test("moves to 2.5 times the old total when Fluxer recommends no more shards, without offering saved sessions again", async () => {
        const load = vi.fn(async () => undefined)
        const driver = await open(mode, {
            sharding: { ...coordinated, sessions: { load, save: async () => {} } },
        })
        await driver.ready()
        await driver.disconnect(0, 4011)
        await connectedWith(driver, 3)
        expect(logsWithCode(driver, "lifecycle.resharded")[0]).toMatchObject({
            fields: { recommendedShards: 1, previousTotalShards: 1, totalShards: 3 },
        })
        // A saved snapshot belongs to the plan it was saved under, so only the first plan loads one
        expect(load.mock.calls).toEqual([[0]])
    })

    test("ends the client like an explicit plan after three moves within an hour", async () => {
        const driver = await open(mode, { sharding: coordinated })
        await driver.ready()
        for (const totalShards of [3, 8, 20]) {
            await driver.disconnect(0, 4011)
            await connectedWith(driver, totalShards)
        }
        const closed = driver.closed()
        await driver.disconnect(3, 4011)
        const failure = await closed
        expect(failure).toBeInstanceOf(ShardConnectionError)
        expect((failure as ShardConnectionError).failure).toMatchObject({ status: 4011 })
        expect(logsWithCode(driver, "lifecycle.resharded")).toHaveLength(3)
        expect(logsWithCode(driver, "lifecycle.connectionEnded")).toEqual([
            expect.objectContaining({
                shardId: 3,
                message: expect.stringContaining("it already moved to a larger plan 3 times within an hour"),
            }),
        ])
    })

    test("shardIdForGuild answers only for local shards and rejects an invalid ID", async () => {
        const driver = await open(mode, { sharding: { totalShards: 4, shardIds: [1] } })
        expect(driver.client.shardIdForGuild(String(5n << 22n))).toBe(1)
        expect(driver.client.shardIdForGuild(String(6n << 22n))).toBeUndefined()
        expect(() => driver.client.shardIdForGuild("not-an-id")).toThrow(
            expect.objectContaining({ _tag: "ConfigurationError", field: "guildId" }),
        )
        const automatic = await open(mode, { sharding: "auto" })
        // The plan is unknown until the first connect reads the recommended shard count
        expect(automatic.client.shardIdForGuild("1")).toBeUndefined()
    })

    test("moves a client without sharding settings to automatic sharding when Fluxer refuses its session with 4011", async () => {
        const clock = sdkClock()
        // Fluxer checks a bot's community count when a session starts, so this gateway refuses the unsharded Identify
        const server = await startGatewayServer({
            autoReady: (command) => command.d.shard !== undefined,
            ready: (identify) => ({ shard: identify.d.shard }),
            onCommand: (command, socket) => {
                if (command.op === Opcode.identify && command.d.shard === undefined) socket.close(4011)
            },
        })
        const requests: string[] = []
        // Fluxer recommends no more than the one shard it refused, so the move goes to three
        stubFetchWithHostedDiscovery(async (url) => {
            requests.push(new URL(url).pathname)
            return Response.json(gatewayBotAnswer(0))
        })
        const logs = captureLogs()
        const client = await setup(mode, { logging: logs.logging })
        const connecting = settle((client as Client).connect())
        // The SDK starts the new plan's shard sessions one second apart. A failed connect ends the wait at once
        for (let started = 1; started < 3; started++) {
            await Promise.race([clock.waiting(1_000), connecting])
            await clock.advance(1_000)
        }
        await connecting

        expect(client.shards.map((shard) => [shard.shardId, shard.state])).toEqual([
            [0, "Connected"],
            [1, "Connected"],
            [2, "Connected"],
        ])
        // The new plan's handshakes may finish in either order
        const [refused, ...sharded] = server.commandsWithOp(Opcode.identify).map((command) => command.d.shard)
        expect(refused).toBeUndefined()
        expect(sharded.toSorted()).toEqual([
            [0, 3],
            [1, 3],
            [2, 3],
        ])
        expect(requests).toEqual(["/api/v1/gateway/bot"])
        expect(logs.withCode("lifecycle.resharded")).toEqual([
            expect.objectContaining({
                level: "warn",
                shardId: 0,
                fields: { recommendedShards: 1, previousTotalShards: 1, totalShards: 3 },
            }),
        ])
        expect(logs.withCode("lifecycle.connectionEnded")).toEqual([])
    })

    test("ends the client with the failure when reading the shard count again after a 4011 closure fails", async () => {
        // Catches: A failed recount left waitForClose pending, or the client kept running the old plan or started a new one
        const driver = await open(mode, { sharding: coordinated })
        await driver.ready()
        driver.test.rest.respond("GET /gateway/bot", {
            status: 401,
            body: { code: 0, message: "401: Unauthorized" },
        })
        const closed = driver.closed()
        await driver.disconnect(0, 4011)
        expect(await closed).toMatchObject({ _tag: "AuthenticationError" })
        expect(driver.client.state).toBe("Closed")
        // Only the first plan's shard ever identified
        expect(driver.test.commands().filter((command) => command.op === Opcode.identify)).toHaveLength(1)
        expect(logsWithCode(driver, "lifecycle.resharded")).toEqual([])
        expect(driver.client.diagnostics().rest.activeRequests).toBe(0)
    })

    test("shutdown during the read after a 4011 closure ends the move and closes normally", async () => {
        // Catches: Shutdown waited for the recount, kept its request running, or started the larger plan afterwards
        const driver = await open(mode, { sharding: coordinated })
        await driver.ready()
        const entered = Promise.withResolvers<void>()
        // The second read never gets an answer, so only shutdown can end it
        driver.test.rest.respond("GET /gateway/bot", () => {
            entered.resolve()
            return new Promise<never>(() => {})
        })
        const closed = driver.closed()
        await driver.disconnect(0, 4011)
        await entered.promise
        await driver.shutdown()
        expect(await closed).toBeUndefined()
        expect(driver.client.state).toBe("Closed")
        expect(driver.test.commands().filter((command) => command.op === Opcode.identify)).toHaveLength(1)
        expect(logsWithCode(driver, "lifecycle.resharded")).toEqual([])
        expect(driver.client.diagnostics().rest.activeRequests).toBe(0)
    })

    test("keeps failing clearly with an explicit total", async () => {
        const driver = await open(mode, { sharding: { totalShards: 1 } })
        await driver.ready()
        const closed = driver.closed()
        await driver.disconnect(0, 4011)
        const failure = await closed
        expect(failure).toBeInstanceOf(ConnectionError)
        expect(failure).toMatchObject({ status: 4011 })
        expect(driver.test.requests()).toEqual([])
        expect(logsWithCode(driver, "lifecycle.resharded")).toEqual([])
        expect(logsWithCode(driver, "lifecycle.connectionEnded")).toHaveLength(1)
    })
})
