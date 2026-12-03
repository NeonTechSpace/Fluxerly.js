import { Cause, Effect, Exit, Scope } from "effect"
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest"
import { type EventContext, type EventMap, type EventName, type GatewayErrorData } from "../../src/index.js"
import {
    createTestBot as createDefaultTestBot,
    createTestClient as createDefaultTestClient,
    type TestBot as DefaultTestBot,
    type TestClient as DefaultTestClient,
    type TestClientOptions,
} from "../../src/testing.js"
import {
    createTestBot as createNativeTestBot,
    createTestClient as createNativeTestClient,
    type TestBot as NativeTestBot,
    type TestClient as NativeTestClient,
} from "../../src/effect-testing.js"
import * as zstdModule from "../../src/internal/gateway/zstd.js"
import { CloseCode, Opcode } from "../../src/internal/protocol/gateway.js"
import { TestGatewayTransport } from "../../src/internal/testing/gateway.js"
import { createFixtures } from "../../src/internal/testing/fixtures.js"
import { SocketState } from "../../src/internal/transport/index.js"
import { modes, type Mode } from "../support/both-apis.js"
import { settle } from "../support/settle.js"

afterEach(() => {
    vi.restoreAllMocks()
})

/** Unwrap an Effect failure or defect without the FiberFailure wrapper */
async function unwrap<A>(effect: Effect.Effect<A, unknown>): Promise<A> {
    const exit = await Effect.runPromiseExit(effect)
    if (Exit.isSuccess(exit)) return exit.value
    throw Cause.squash(exit.cause)
}

interface ClientDriver {
    readonly test: DefaultTestClient | NativeTestClient
    ready(): Promise<void>
    emit(type: string, payload: unknown, options?: { readonly shardId?: number }): Promise<void>
    emitGatewayError(payload: GatewayErrorData, options?: { readonly shardId?: number }): Promise<void>
    idle(): Promise<void>
    disconnect(options?: {
        readonly shardId?: number
        readonly code?: number
        readonly endSession?: boolean
    }): Promise<void>
    on<K extends EventName>(event: K, handler: (value: EventMap[K], context: EventContext) => void): Promise<void>
    sendCommand(op: number, d: unknown): Promise<void>
    nextCommand(
        route:
            | ReturnType<DefaultTestClient["gateway"]["onCommand"]>
            | ReturnType<NativeTestClient["gateway"]["onCommand"]>,
    ): Promise<{
        readonly shardId: number | null
        readonly op: number
        readonly d: unknown
    }>
    shutdown(): Promise<void>
}

async function openClient(mode: Mode, options: TestClientOptions = {}): Promise<ClientDriver> {
    const merged: TestClientOptions = {
        ...options,
        gateway: { compress: "zstd-stream", ...options.gateway },
    }
    if (mode === "default") {
        const testClient = createDefaultTestClient(merged)
        onTestFinished(() => testClient.shutdown())
        return {
            test: testClient,
            ready: () => testClient.ready(),
            emit: async (type, payload, emitOptions) => testClient.emit(type, payload, emitOptions),
            emitGatewayError: async (payload, emitOptions) => testClient.emitGatewayError(payload, emitOptions),
            idle: () => testClient.idle(),
            disconnect: async (disconnectOptions) => testClient.disconnect(disconnectOptions),
            on: async (event, handler) =>
                void testClient.client.on(event, (value, _signal, context) => handler(value as never, context)),
            sendCommand: async (op, d) => {
                await settle(testClient.client.gateway.send(0, op, d))
            },
            nextCommand: (route) => (route as ReturnType<DefaultTestClient["gateway"]["onCommand"]>).next(),
            shutdown: () => testClient.shutdown(),
        }
    }
    const scope = Scope.makeUnsafe()
    onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)))
    const testClient = await unwrap(createNativeTestClient(merged as never).pipe(Scope.provide(scope)))
    return {
        test: testClient,
        ready: () => unwrap(testClient.ready()),
        emit: (type, payload, emitOptions) => unwrap(testClient.emit(type, payload, emitOptions)),
        emitGatewayError: (payload, emitOptions) => unwrap(testClient.emitGatewayError(payload, emitOptions)),
        idle: () => unwrap(testClient.idle()),
        disconnect: (disconnectOptions) => unwrap(testClient.disconnect(disconnectOptions)),
        on: async (event, handler) => {
            await unwrap(
                testClient.client
                    .on(event, (value, context) => Effect.sync(() => handler(value as never, context)))
                    .pipe(Scope.provide(scope)),
            )
        },
        sendCommand: async (op, d) => {
            await settle(testClient.client.gateway.send(0, op, d))
        },
        nextCommand: (route) => unwrap((route as ReturnType<NativeTestClient["gateway"]["onCommand"]>).next()),
        shutdown: () => unwrap(testClient.shutdown()),
    }
}

function trackZstdCodecs() {
    const originalCreate = zstdModule.createZstdCodec
    let created = 0
    let destroyed = 0
    vi.spyOn(zstdModule, "createZstdCodec").mockImplementation((options) => {
        created++
        const codec = originalCreate(options)
        let closed = false
        return {
            decompress: codec.decompress,
            compress: codec.compress,
            destroy: () => {
                if (!closed) {
                    closed = true
                    destroyed++
                }
                codec.destroy()
            },
        }
    })
    return {
        get created() {
            return created
        },
        get destroyed() {
            return destroyed
        },
    }
}

describe.each(modes)("%s test client with zstd-stream", (mode) => {
    test("connects, delivers compressed dispatches and gateway errors in FIFO order, and settles idle deterministically", async () => {
        const codecs = trackZstdCodecs()
        const driver = await openClient(mode)
        const received: string[] = []
        const gatewayErrors: unknown[] = []
        await driver.on("messageCreate", (message) => {
            received.push(message.content)
        })
        await driver.on("gatewayError", (event) => {
            gatewayErrors.push(event.d)
        })
        await driver.ready()
        expect(codecs.created).toBe(2)
        expect(codecs.destroyed).toBe(0)

        // Include a payload larger than the 16 KiB client outbound cap to confirm the server side uses the gateway ceiling
        const largeText = "z".repeat(24_000)
        await driver.emit("MESSAGE_CREATE", driver.test.fixtures.message({ content: "first" }))
        await driver.emit("MESSAGE_CREATE", driver.test.fixtures.message({ content: "second" }))
        await driver.emit("MESSAGE_CREATE", driver.test.fixtures.message({ content: largeText }))
        await driver.emitGatewayError({ code: "VOICE_CHANNEL_FULL", message: "Voice channel is full" })
        await driver.idle()

        expect(received).toEqual(["first", "second", largeText])
        expect(gatewayErrors).toEqual([{ code: "VOICE_CHANNEL_FULL", message: "Voice channel is full" }])
        expect(driver.test.failures()).toEqual([])

        await driver.shutdown()
        expect(codecs.destroyed).toBe(codecs.created)
        expect(driver.test.logs().filter((record) => record.code === "testing.socketsLeftOpen")).toEqual([])
    })

    test("round-trips gateway.send through gateway.onCommand and settles command-emitted dispatches on idle", async () => {
        const driver = await openClient(mode)
        const voiceUpdates: (string | undefined)[] = []
        await driver.on("voiceStateUpdate", (state) => {
            voiceUpdates.push(state.sessionId)
        })
        await driver.ready()

        const route = driver.test.gateway.onCommand(Opcode.voiceStateUpdate, (command, controls) => {
            const body = command.d as { guild_id: string; channel_id: string }
            controls.emit("VOICE_STATE_UPDATE", {
                guild_id: body.guild_id,
                channel_id: body.channel_id,
                user_id: driver.test.fixtures.ids.bot,
                connection_id: "conn-zstd-1",
                session_id: "voice-zstd-1",
                deaf: false,
                mute: false,
                self_deaf: false,
                self_mute: false,
                is_mobile: false,
                suppress: false,
            })
        })

        const payload = {
            guild_id: driver.test.fixtures.ids.guild,
            channel_id: driver.test.fixtures.ids.channel,
            self_mute: false,
            self_deaf: false,
        }
        await driver.sendCommand(Opcode.voiceStateUpdate, payload)
        // Settling idle directly without awaiting route.next() confirms idle waits through zstd decompression,
        // command handler emission, server compression, client decompression and event delivery
        await driver.idle()
        const command = await driver.nextCommand(route)

        expect(command).toMatchObject({ shardId: 0, op: Opcode.voiceStateUpdate, d: payload })
        expect(driver.test.commands().filter((entry) => entry.op === Opcode.voiceStateUpdate)).toHaveLength(1)
        expect(voiceUpdates).toEqual(["voice-zstd-1"])
        expect(driver.test.failures()).toEqual([])
    })

    test("destroys old streams and opens fresh zstd streams on disconnect Resume and fresh-session reconnect", async () => {
        const codecs = trackZstdCodecs()
        const driver = await openClient(mode, {
            connection: { recovery: { minDelayMs: 100, maxDelayMs: 100 } },
        })
        const received: string[] = []
        await driver.on("messageCreate", (message) => {
            received.push(message.content)
        })
        await driver.ready()
        expect(codecs.created).toBe(2)
        expect(codecs.destroyed).toBe(0)

        // Resumable disconnect: Old streams close immediately and Resume uses a fresh bidirectional zstd pair
        await driver.disconnect()
        await vi.waitFor(() => {
            expect(driver.test.counters().resumes).toBe(1)
            expect(driver.test.client.state).toBe("Connected")
        })
        expect(codecs.created).toBe(4)
        expect(codecs.destroyed).toBe(2)

        const resumedRoute = driver.test.gateway.onCommand(Opcode.voiceStateUpdate)
        await driver.emit("MESSAGE_CREATE", driver.test.fixtures.message({ content: "after-resume" }))
        await driver.sendCommand(Opcode.voiceStateUpdate, {
            guild_id: driver.test.fixtures.ids.guild,
            channel_id: null,
            self_mute: false,
            self_deaf: false,
        })
        const resumedCommand = await driver.nextCommand(resumedRoute)
        await driver.idle()
        expect(resumedCommand.op).toBe(Opcode.voiceStateUpdate)

        // Session-ending disconnect: INVALID_SESSION arrives compressed and Identify runs on a brand new zstd pair
        await driver.disconnect({ endSession: true })
        await vi.waitFor(() => {
            expect(driver.test.commands().filter((entry) => entry.op === Opcode.identify)).toHaveLength(2)
            expect(driver.test.client.state).toBe("Connected")
        })
        expect(codecs.destroyed).toBe(codecs.created - 2)

        await driver.emit("MESSAGE_CREATE", driver.test.fixtures.message({ content: "after-reidentify" }))
        await driver.idle()
        expect(received).toEqual(["after-resume", "after-reidentify"])

        await driver.shutdown()
        expect(codecs.destroyed).toBe(codecs.created)
        expect(driver.test.failures()).toEqual([])
        expect(driver.test.logs().filter((record) => record.code === "testing.socketsLeftOpen")).toEqual([])
    })
})

describe.each(modes)("%s test bot with zstd-stream", (mode) => {
    test("runs commands and event replies deterministically via say and emit + idle", async () => {
        const codecs = trackZstdCodecs()
        const events = {
            messageCreate:
                mode === "default"
                    ? ({ message, reply }: { message: { content: string }; reply: (text: string) => unknown }) =>
                          message.content === "ping" ? reply("hello-zstd") : undefined
                    : ({
                          message,
                          reply,
                      }: {
                          message: { content: string }
                          reply: (text: string) => Effect.Effect<unknown, unknown>
                      }) => (message.content === "ping" ? reply("hello-zstd") : Effect.void),
        }
        const commands = {
            prefix: "!",
            commands: {
                echo: {
                    execute:
                        mode === "default"
                            ? ({ reply }: { reply: (text: string) => unknown }) => reply("echoed")
                            : ({ reply }: { reply: (text: string) => Effect.Effect<unknown, unknown> }) =>
                                  reply("echoed"),
                },
            },
        }
        let bot: DefaultTestBot | NativeTestBot
        if (mode === "default") {
            const defaultBot = createDefaultTestBot({
                gateway: { compress: "zstd-stream" },
                events: events as never,
                commands: commands as never,
            })
            onTestFinished(() => defaultBot.shutdown())
            bot = defaultBot
            await defaultBot.ready()
            expect(await defaultBot.say("!echo")).toEqual([expect.objectContaining({ content: "echoed" })])
            defaultBot.emit("MESSAGE_CREATE", defaultBot.fixtures.message({ content: "ping" }))
            await defaultBot.idle()
            expect(defaultBot.requests()).toHaveLength(2)
            expect(defaultBot.failures()).toEqual([])
            await defaultBot.shutdown()
        } else {
            const scope = Scope.makeUnsafe()
            onTestFinished(() => unwrap(Scope.close(scope, Exit.void)))
            const nativeBot = await unwrap(
                createNativeTestBot({
                    gateway: { compress: "zstd-stream" },
                    events: events as never,
                    commands: commands as never,
                } as never).pipe(Scope.provide(scope)),
            )
            bot = nativeBot
            await unwrap(nativeBot.ready())
            expect(await unwrap(nativeBot.say("!echo"))).toEqual([expect.objectContaining({ content: "echoed" })])
            await unwrap(nativeBot.emit("MESSAGE_CREATE", nativeBot.fixtures.message({ content: "ping" })))
            await unwrap(nativeBot.idle())
            expect(nativeBot.requests()).toHaveLength(2)
            expect(nativeBot.failures()).toEqual([])
            await unwrap(nativeBot.shutdown())
        }
        expect(bot.logs().filter((record) => record.code === "testing.socketsLeftOpen")).toEqual([])
        expect(codecs.created).toBe(2)
        expect(codecs.destroyed).toBe(2)
    })
})

test("default test bot with manual clock and zstd-stream reconnects cleanly through advance", async () => {
    const codecs = trackZstdCodecs()
    const bot = createDefaultTestBot({
        clock: "manual",
        gateway: { compress: "zstd-stream" },
        connection: { recovery: { minDelayMs: 500, maxDelayMs: 500 } },
        commands: { prefix: "!", commands: { ping: { execute: ({ reply }) => reply("pong") } } },
    })
    onTestFinished(() => bot.shutdown())
    await bot.ready()
    expect(await bot.say("!ping")).toEqual([expect.objectContaining({ content: "pong" })])

    bot.disconnect()
    await bot.advance(500)
    expect(bot.counters().resumes).toBe(1)
    expect(bot.client.state).toBe("Connected")
    expect(await bot.say("!ping")).toEqual([expect.objectContaining({ content: "pong" })])

    await bot.shutdown()
    expect(codecs.created).toBe(4)
    expect(codecs.destroyed).toBe(4)
})

describe("TestGatewayTransport zstd-stream socket protocol checks", () => {
    const socketOptions = {
        perMessageDeflate: false as const,
        followRedirects: false as const,
        maxPayload: 1024 * 1024,
        headers: {},
    }

    function closedCode(socket: ReturnType<TestGatewayTransport["webSocket"]>): Promise<number> {
        return new Promise((resolve) => {
            socket.on("close", (code) => resolve(code))
        })
    }

    test("closes with decodeError when a client sends text or corrupt binary frames on a zstd-stream socket", async () => {
        const fixtures = createFixtures()
        const transport = new TestGatewayTransport({ user: fixtures.botUser(), heartbeatIntervalMs: 41_250 })
        onTestFinished(() => void transport.close())

        const textSocket = transport.webSocket(
            "wss://gateway.fluxer.app/?v=1&encoding=json&compress=zstd-stream&stream=1",
            socketOptions,
        )
        const textClosed = closedCode(textSocket)
        textSocket.send(JSON.stringify({ op: Opcode.heartbeat, d: null }), () => {})
        expect(await textClosed).toBe(CloseCode.decodeError)

        const corruptSocket = transport.webSocket(
            "wss://gateway.fluxer.app/?v=1&encoding=json&compress=zstd-stream&stream=1",
            socketOptions,
        )
        const corruptClosed = closedCode(corruptSocket)
        corruptSocket.send(new Uint8Array([0xde, 0xad, 0xbe, 0xef]), () => {})
        expect(await corruptClosed).toBe(CloseCode.decodeError)

        const plainSocket = transport.webSocket("wss://gateway.fluxer.app/?v=1&encoding=json", socketOptions)
        const plainClosed = closedCode(plainSocket)
        plainSocket.send(new Uint8Array([0x7b, 0x7d]), () => {})
        expect(await plainClosed).toBe(CloseCode.decodeError)
        expect(transport.inFlight).toBe(0)
    })

    test("destroys in-flight zstd streams on close without unhandled rejections and leaves no work in flight", async () => {
        const codecs = trackZstdCodecs()
        const fixtures = createFixtures()
        const transport = new TestGatewayTransport({ user: fixtures.botUser(), heartbeatIntervalMs: 41_250 })
        onTestFinished(() => void transport.close())

        const socket = transport.webSocket(
            "wss://gateway.fluxer.app/?v=1&encoding=json&compress=zstd-stream&stream=1",
            socketOptions,
        )
        const closed = closedCode(socket)
        const receivedAfterClose: unknown[] = []
        socket.on("message", (data) => {
            if (socket.readyState !== SocketState.open) receivedAfterClose.push(data)
        })
        socket.send(new Uint8Array([0x28, 0xb5, 0x2f, 0xfd]), () => {})
        socket.close(CloseCode.normal)
        expect(await closed).toBe(CloseCode.normal)
        await vi.waitFor(() => expect(transport.inFlight).toBe(0))
        expect(receivedAfterClose).toEqual([])
        expect(codecs.created).toBe(1)
        expect(codecs.destroyed).toBe(1)

        // Requests after transport close allocate no zstd codec and close with abnormal code
        transport.close()
        const late = transport.webSocket(
            "wss://gateway.fluxer.app/?v=1&encoding=json&compress=zstd-stream&stream=1",
            socketOptions,
        )
        expect(await closedCode(late)).toBe(CloseCode.abnormal)
        expect(codecs.created).toBe(1)
    })

    test("handles unparseable gateway URLs safely without throwing or negotiating zstd", async () => {
        const codecs = trackZstdCodecs()
        const fixtures = createFixtures()
        const transport = new TestGatewayTransport({ user: fixtures.botUser(), heartbeatIntervalMs: 41_250 })
        onTestFinished(() => void transport.close())

        const socket = transport.webSocket(":::not-a-url", socketOptions)
        const firstMessage = await new Promise<{ readonly binary: boolean }>((resolve) => {
            socket.on("message", (_data, binary) => resolve({ binary }))
        })
        expect(firstMessage.binary).toBe(false)
        expect(codecs.created).toBe(0)
        socket.close(CloseCode.normal)
    })
})
