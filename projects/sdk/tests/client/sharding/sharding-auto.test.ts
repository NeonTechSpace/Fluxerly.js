import { afterEach, describe, expect, test, vi } from "vitest"
import { AuthenticationError, ConnectionError, RateLimitError, type Client } from "../../../src/index.js"
import type { Client as NativeClient } from "../../../src/effect.js"
import { Opcode } from "../../../src/internal/protocol/gateway.js"
import { gatewayBotAnswer } from "../../../src/internal/testing/discovery.js"
import { describeBothApis, setup, type Mode } from "../../support/both-apis.js"
import { sdkClock } from "../../support/client-clock.js"
import type { GatewayServerOptions } from "../../support/gateway-server.js"
import { instanceDocument, startInstance } from "../../support/instance.js"
import { captureLogs } from "../../support/log-capture.js"
import { sendJson, type RecordedRequest } from "../../support/rest-server.js"
import { expectErr, settle } from "../../support/settle.js"

vi.mock("ws", (original) => import("../../support/ws-redirect.js").then((ws) => ws.redirectWebSocket(original)))
afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

type AnyClient = Client | NativeClient

type Route = (request: RecordedRequest, response: import("node:http").ServerResponse) => void

/** Fluxer's GET /gateway/bot answer when it recommends this many shards */
function recommends(shards: number): Route {
    return (_request, response) => sendJson(response, { ...gatewayBotAnswer(0), shards })
}

async function start(
    mode: Mode,
    recommendation: Route,
    gateway: Omit<GatewayServerOptions, "server" | "redirect"> = {},
    discovery?: Route,
) {
    const fixture = await startInstance({
        routes: {
            "GET /v1/gateway/bot": recommendation,
            ...(discovery === undefined ? {} : { "GET /.well-known/fluxer": discovery }),
        },
        gateway: { ready: (identify) => (identify.d.shard ? { shard: identify.d.shard } : {}), ...gateway },
    })
    const logs = captureLogs()
    const client = (await setup(mode, {
        instance: { url: fixture.instance, allowInsecure: true },
        logging: logs.logging,
        sharding: "auto",
        connection: { startupTimeoutMs: 10_000 },
    })) as AnyClient
    return { ...fixture, client, logs }
}

describeBothApis("automatic sharding", (mode) => {
    test("starts the shards Fluxer recommends and owns every one", async () => {
        const clock = sdkClock()
        const { rest, gateway, client, logs } = await start(mode, recommends(2))
        expect(client.shards).toEqual([])
        const connecting = settle((client as Client).connect())
        // The SDK starts the second shard's session one second after the first
        await clock.waiting(1_000)
        await clock.advance(1_000)
        await connecting
        expect(client.shards.map((shard) => [shard.shardId, shard.state])).toEqual([
            [0, "Connected"],
            [1, "Connected"],
        ])
        expect(
            gateway
                .commandsWithOp(Opcode.identify)
                .map((command) => command.d.shard as number[])
                .sort(),
        ).toEqual([
            [0, 2],
            [1, 2],
        ])
        // One read, whatever the number of communities
        expect(rest.requestsTo("GET /v1/gateway/bot")).toHaveLength(1)
        expect(logs.withCode("lifecycle.automaticSharding")).toEqual([
            expect.objectContaining({ fields: { recommendedShards: 2, totalShards: 2 } }),
        ])
    })

    test("uses one unsharded connection when Fluxer recommends one shard", async () => {
        const { gateway, client } = await start(mode, recommends(1))
        await settle((client as Client).connect())
        expect(client.shards.map((shard) => shard.shardId)).toEqual([0])
        expect(gateway.commandsWithOp(Opcode.identify)[0]!.d).not.toHaveProperty("shard")
    })

    test("gives the shards their full startup deadline after a slow read of the shard count", async () => {
        const clock = sdkClock()
        const { gateway, client } = await start(
            mode,
            // The read uses 9 of its 10 seconds
            (request, response) => void clock.advance(9_000).then(() => recommends(1)(request, response)),
            { autoReady: false },
        )
        const connecting = settle((client as Client).connect())
        await vi.waitFor(() => expect(gateway.commandsWithOp(Opcode.identify)).toHaveLength(1), { interval: 5 })
        // 11 seconds after connect began, the shard is still within its own 10 seconds
        await clock.advance(2_000)
        gateway.send({ op: Opcode.dispatch, s: 1, t: "READY", d: { session_id: "fixture-session" } })
        await connecting
        expect(client.state).toBe("Connected")
    })

    test("fails startup without a gateway connection when Fluxer rejects the token", async () => {
        const { gateway, client } = await start(mode, (_request, response) =>
            sendJson(response, { code: "UNAUTHORIZED", message: "Unauthorized" }, 401),
        )
        expect(await expectErr((client as Client).connect())).toBeInstanceOf(AuthenticationError)
        expect(client.state).toBe("Disconnected")
        expect(client.shards).toEqual([])
        expect(gateway.sockets).toEqual([])
    })

    test("fails startup without a gateway connection when the answer names no usable shard count", async () => {
        const { gateway, client } = await start(mode, recommends(0))
        const failure = await expectErr((client as Client).connect())
        expect(failure).toBeInstanceOf(ConnectionError)
        expect(failure).toMatchObject({ phase: "discovery", reason: "protocol" })
        expect(client.shards).toEqual([])
        expect(gateway.sockets).toEqual([])
    })

    describe("when instance discovery is rate-limited", () => {
        /** Refuse the first discovery with a 429 that asks for this many seconds, then serve the document */
        function discoveryRefusedOnce(seconds: number) {
            const discovery = { requests: 0, route: undefined as unknown as Route }
            discovery.route = (request, response) => {
                discovery.requests += 1
                if (discovery.requests === 1)
                    return void response
                        .writeHead(429, { "content-type": "application/json", "retry-after": String(seconds) })
                        .end(JSON.stringify({ code: "RATE_LIMITED", message: "Rate limited", retry_after: seconds }))
                sendJson(response, instanceDocument(`http://${request.headers.host}`))
            }
            return discovery
        }

        test("waits out a short Retry-After within the startup deadline, then reads the shard count", async () => {
            const clock = sdkClock()
            const discovery = discoveryRefusedOnce(1)
            const { client } = await start(mode, recommends(1), {}, discovery.route)
            const connecting = settle((client as Client).connect())
            await clock.waiting(1_000)
            expect(discovery.requests).toBe(1)
            await clock.advance(1_000)
            await connecting
            expect(discovery.requests).toBe(2)
            expect(client.state).toBe("Connected")
        })

        test("fails at once with the wait when it does not fit the remaining startup deadline", async () => {
            sdkClock()
            const discovery = discoveryRefusedOnce(30)
            const { gateway, client } = await start(mode, recommends(1), {}, discovery.route)
            const failure = await expectErr((client as Client).connect())
            expect(failure).toBeInstanceOf(RateLimitError)
            expect(failure).toMatchObject({ source: "http", retryAfterMs: 30_000 })
            expect(discovery.requests).toBe(1)
            expect(gateway.sockets).toEqual([])
        })

        test("stops waiting when the client shuts down", async () => {
            const clock = sdkClock()
            const discovery = discoveryRefusedOnce(5)
            const { gateway, client } = await start(mode, recommends(1), {}, discovery.route)
            const connecting = settle((client as Client).connect()).then(
                () => undefined,
                (error: unknown) => error,
            )
            await clock.waiting(5_000)
            await settle((client as Client).shutdown())
            expect(await connecting).toBeDefined()
            expect(clock.pending.size).toBe(0)
            expect(discovery.requests).toBe(1)
            expect(gateway.sockets).toEqual([])
        })
    })
})
