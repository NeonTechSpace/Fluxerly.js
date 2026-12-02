import { EventEmitter } from "node:events"
import { Cause, Config, ConfigProvider, Deferred, Effect, Exit, Fiber, Layer, Redacted } from "effect"
import { afterEach, expect, test, vi } from "vitest"
import { ConfigurationError, type LogRecord } from "../../src/index.js"
import type { Client } from "../../src/effect.js"
import * as nativeClientModule from "../../src/api/effect/client.js"
import { FluxerClient } from "../../src/api/effect/service.js"
import { Opcode } from "../../src/internal/protocol/gateway.js"
import type { WebSocketLike } from "../../src/rest.js"
import { hostedDiscoveryDocument, stubFetchWithHostedDiscovery } from "../support/hosted-discovery.js"

afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

const token = "fixture-only-not-a-credential"
const selfWire = {
    id: "30",
    username: "fixture",
    discriminator: "0001",
    global_name: null,
    avatar: null,
    avatar_color: null,
    flags: 0,
    bot: true,
}

/** Answer every HTTP request with the bot user, recording the Authorization header of each */
function recordAuthorization() {
    const authorization: (string | null)[] = []
    const fetch = stubFetchWithHostedDiscovery(async (_url, init) => {
        authorization.push(new Headers(init.headers).get("Authorization"))
        return Response.json(selfWire)
    })
    return { authorization, fetch }
}

/** Run one program against a layer with an environment-shaped ConfigProvider */
function runWith<A, E>(
    program: Effect.Effect<A, E, FluxerClient>,
    layer: Layer.Layer<FluxerClient, unknown>,
    env: Record<string, string> = {},
) {
    return Effect.runPromiseExit(
        program.pipe(
            Effect.provide(layer),
            Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord(env)),
        ),
    )
}

test("layer creates one unconnected client for the program and shuts it down when the layer scope closes", async () => {
    const { fetch } = recordAuthorization()
    let observed: Client | undefined
    const exit = await runWith(
        Effect.gen(function* () {
            observed = yield* FluxerClient
            // The same service value is returned for every read within one provide
            expect(yield* FluxerClient).toBe(observed)
            expect(observed.state).toBe("Disconnected")
        }),
        FluxerClient.layer({ token }),
    )
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(fetch).not.toHaveBeenCalled()
    expect(observed!.state).toBe("Closed")
})

test("layerConfig reads a Redacted token and other settings from Config and never logs the token", async () => {
    const { authorization } = recordAuthorization()
    const records: LogRecord[] = []
    const secret = "fixture-config-token-not-a-credential"
    const exit = await runWith(
        FluxerClient.use((client) => client.users.fetchSelf()),
        FluxerClient.layerConfig({
            token: Config.Redacted("FLUXER_BOT_TOKEN"),
            logging: Config.succeed({ sink: (record: LogRecord) => void records.push(record), debug: true }),
        }),
        { FLUXER_BOT_TOKEN: secret },
    )
    expect(Exit.isSuccess(exit) && exit.value.id).toBe("30")
    expect(authorization).toEqual([`Bot ${secret}`])
    expect(records.length).toBeGreaterThan(0)
    expect(JSON.stringify(records)).not.toContain(secret)
})

test("layerConfig accepts plain and Redacted token values without a ConfigProvider entry", async () => {
    const { authorization } = recordAuthorization()
    for (const value of [token, Redacted.make(token)]) {
        const exit = await runWith(
            FluxerClient.use((client) => client.users.fetchSelf()),
            FluxerClient.layerConfig({ token: value }),
        )
        expect(Exit.isSuccess(exit)).toBe(true)
    }
    expect(authorization).toEqual([`Bot ${token}`, `Bot ${token}`])
})

test("a missing Config token fails the layer with ConfigError before any client exists", async () => {
    const create = vi.spyOn(nativeClientModule, "createClient")
    const program = vi.fn(() => Effect.void)
    const exit = await runWith(
        FluxerClient.use(program),
        FluxerClient.layerConfig({ token: Config.Redacted("FLUXER_BOT_TOKEN") }),
    )
    expect(Exit.isFailure(exit)).toBe(true)
    const failure = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined
    expect(failure).toMatchObject({ _tag: "ConfigError" })
    expect(create).not.toHaveBeenCalled()
    expect(program).not.toHaveBeenCalled()
})

test("a blank token or invalid setting is misuse, and both layers die with ConfigurationError", async () => {
    const program = vi.fn(() => Effect.void)
    for (const layer of [
        FluxerClient.layerConfig({ token: Config.Redacted("FLUXER_BOT_TOKEN") }),
        FluxerClient.layer({ token: "   " }),
        FluxerClient.layer({ token, logging: { format: "xml" } as never }),
    ]) {
        const exit = await runWith(FluxerClient.use(program), layer, { FLUXER_BOT_TOKEN: "  " })
        expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true)
        expect(Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined).toBeInstanceOf(ConfigurationError)
    }
    expect(program).not.toHaveBeenCalled()
})

test("FluxerClient.layer and layerConfig apply shutdownDrainMs when paired with client.run()", async () => {
    const fakeGatewaySocket = (): WebSocketLike => {
        const emitter = new EventEmitter()
        const socket: WebSocketLike & { readyState: number } = {
            readyState: 0,
            send(data, callback) {
                callback()
                const text = typeof data === "string" ? data : new TextDecoder().decode(data)
                const frame = JSON.parse(text) as { op: number }
                if (frame.op === Opcode.identify) {
                    queueMicrotask(() => {
                        emitter.emit(
                            "message",
                            JSON.stringify({
                                op: Opcode.dispatch,
                                s: 1,
                                t: "READY",
                                d: {
                                    session_id: "layer-drain-session",
                                    user: { id: "1", username: "bot", discriminator: "0001" },
                                    guilds: [],
                                },
                            }),
                            false,
                        )
                        queueMicrotask(() => {
                            emitter.emit(
                                "message",
                                JSON.stringify({
                                    op: Opcode.dispatch,
                                    s: 2,
                                    t: "MESSAGE_CREATE",
                                    d: {
                                        id: "500",
                                        channel_id: "20",
                                        guild_id: "40",
                                        type: 0,
                                        content: "drain-me",
                                        timestamp: "2026-09-08T12:00:00.000Z",
                                        author: { id: "30", username: "user", discriminator: "0001" },
                                    },
                                }),
                                false,
                            )
                        })
                    })
                }
            },
            close(code) {
                socket.readyState = 3
                queueMicrotask(() => emitter.emit("close", code))
            },
            terminate() {
                socket.readyState = 3
                queueMicrotask(() => emitter.emit("close", 1006))
            },
            on: ((event: string, listener: (...args: unknown[]) => void) => {
                emitter.on(event, listener)
                return socket
            }) as WebSocketLike["on"],
            once: ((event: string, listener: (...args: unknown[]) => void) => {
                emitter.once(event, listener)
                return socket
            }) as WebSocketLike["once"],
            off: ((event: string, listener: (...args: unknown[]) => void) => {
                emitter.off(event, listener)
                return socket
            }) as WebSocketLike["off"],
        }
        queueMicrotask(() => {
            socket.readyState = 1
            emitter.emit("message", JSON.stringify({ op: Opcode.hello, d: { heartbeat_interval: 45_000 } }), false)
        })
        return socket
    }

    for (const mode of ["layer", "layerConfig"] as const) {
        const entered = Deferred.makeUnsafe<void>()
        const release = Deferred.makeUnsafe<void>()
        let handlerFinished = false
        let handlerInterrupted = false
        let observedClient: Client | undefined

        const transport = {
            fetch: async () => Response.json(hostedDiscoveryDocument),
            webSocket: () => fakeGatewaySocket(),
        }
        const layer =
            mode === "layer"
                ? FluxerClient.layer({
                      token,
                      logging: { sink: () => {} },
                      shutdownDrainMs: 2_000,
                      transport,
                  })
                : FluxerClient.layerConfig({
                      token: Config.succeed(token),
                      logging: { sink: () => {} },
                      shutdownDrainMs: Config.succeed(2_000),
                      transport,
                  })

        const program = Effect.gen(function* () {
            const client = yield* FluxerClient
            observedClient = client
            yield* client.on("messageCreate", () =>
                Effect.gen(function* () {
                    yield* Deferred.succeed(entered, undefined)
                    yield* Deferred.await(release)
                    handlerFinished = true
                }).pipe(
                    Effect.onInterrupt(() =>
                        Effect.sync(() => {
                            handlerInterrupted = true
                        }),
                    ),
                ),
            )
            yield* client.run()
        })

        await Effect.runPromise(
            Effect.gen(function* () {
                const mainFiber = yield* Effect.forkChild(program.pipe(Effect.scoped, Effect.provide(layer)))
                yield* Deferred.await(entered)

                // Interrupt the program running client.run(): shutdownDrainMs must let the in-flight handler finish
                const interrupting = yield* Effect.forkChild(Fiber.interrupt(mainFiber))
                yield* Effect.sleep(30)
                expect(handlerInterrupted).toBe(false)
                expect(handlerFinished).toBe(false)

                yield* Deferred.succeed(release, undefined)
                yield* Fiber.join(interrupting)
            }),
        )

        expect(handlerFinished).toBe(true)
        expect(handlerInterrupted).toBe(false)
        expect(observedClient?.state).toBe("Closed")
    }
})
