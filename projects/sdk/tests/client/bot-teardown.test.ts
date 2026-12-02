import { Cause, Config, ConfigProvider, Context, Deferred, Effect, Exit, Layer, Scope } from "effect"
import { err } from "neverthrow"
import { afterEach, describe, expect, test, vi } from "vitest"
import { ApplicationError, ConfigurationError, defineBot, runBot, SdkDefect } from "../../src/index.js"
import { defineBot as defineNativeBot, FluxerClient, runBot as runNativeBot } from "../../src/effect.js"
import { Opcode as GatewayOpcode } from "../../src/internal/protocol/gateway.js"
import { startGatewayServer } from "../support/gateway-server.js"
import { hostedDiscoveryDocument } from "../support/hosted-discovery.js"

vi.mock("ws", (original) => import("../support/ws-redirect.js").then((ws) => ws.redirectWebSocket(original)))

afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

const token = "fixture-only-not-a-credential"

const messageWire = {
    id: "10",
    channel_id: "20",
    content: "hello",
    author: { id: "30", username: "fixture", bot: false },
}

async function gateway() {
    const identified = Promise.withResolvers<void>()
    const fixture = await startGatewayServer({
        autoReady: true,
        onCommand: (command) => {
            if (command.op === GatewayOpcode.identify) identified.resolve()
        },
    })
    vi.stubGlobal(
        "fetch",
        vi.fn(async () => Response.json(hostedDiscoveryDocument)),
    )
    return {
        identified: identified.promise,
        dispatch: (event: string, data: unknown) => fixture.dispatch(event, data),
    }
}

describe("runBot post-drain teardown", () => {
    test("rejects non-function teardown before creating a client in both APIs", async () => {
        expect(() => runBot({ token, teardown: "nope" as never })).toThrow(
            expect.objectContaining({ _tag: "ConfigurationError", field: "teardown" }),
        )
        expect(() => runBot({ token, ...defineBot({ teardown: 123 as never }) })).toThrow(
            expect.objectContaining({ _tag: "ConfigurationError", field: "teardown" }),
        )

        const exit = await Effect.runPromiseExit(runNativeBot({ token, teardown: "nope" as never }))
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
            const defect = exit.cause.reasons.find((r) => r._tag === "Die")
            expect(defect?._tag === "Die" ? defect.defect : undefined).toMatchObject({
                _tag: "ConfigurationError",
                field: "teardown",
            })
        }
        const definedExit = await Effect.runPromiseExit(
            runNativeBot({ token, ...defineNativeBot({ teardown: {} as never }) }),
        )
        expect(Exit.isFailure(definedExit)).toBe(true)
        if (Exit.isFailure(definedExit)) {
            expect(Cause.squash(definedExit.cause)).toMatchObject({
                _tag: "ConfigurationError",
                field: "teardown",
            })
        }
    })

    test("default runBot runs teardown after drained shutdown finishes", async () => {
        const fixture = await gateway()
        const abort = new AbortController()
        const entered = Promise.withResolvers<void>()
        const releaseHandler = Promise.withResolvers<void>()
        const order: string[] = []
        let stateInTeardown: string | undefined

        const running = runBot({
            token,
            signal: abort.signal,
            processSignals: false,
            drainMs: 5_000,
            events: {
                messageCreate: async () => {
                    order.push("handlerStart")
                    entered.resolve()
                    await releaseHandler.promise
                    order.push("handlerFinish")
                },
            },
            teardown: async (client) => {
                stateInTeardown = client.state
                order.push("teardown")
            },
        })

        await fixture.identified
        fixture.dispatch("MESSAGE_CREATE", messageWire)
        await entered.promise

        abort.abort()
        // Wait a tick to ensure drain has started and teardown has NOT run yet while handler is active
        await new Promise((resolve) => setTimeout(resolve, 25))
        expect(order).toEqual(["handlerStart"])

        releaseHandler.resolve()
        const result = await running
        expect(result.isOk()).toBe(true)
        expect(stateInTeardown).toBe("Closed")
        expect(order).toEqual(["handlerStart", "handlerFinish", "teardown"])
    })

    test("default runBot runs teardown on setup and run failures, wraps teardown errors and preserves earlier fatal failures", async () => {
        // Case 1: Teardown runs on normal stop and wraps returned Err / throw as ApplicationError("runBot teardown", cause)
        {
            const fixture = await gateway()
            const abort = new AbortController()
            const teardownCause = new Error("pool close failed")
            const running = runBot({
                token,
                signal: abort.signal,
                processSignals: false,
                reportFailure: false,
                teardown: () => err(teardownCause),
            })
            await fixture.identified
            abort.abort()
            const result = await running
            expect(result.isErr()).toBe(true)
            if (result.isErr()) {
                expect(result.error).toBeInstanceOf(ApplicationError)
                expect((result.error as ApplicationError).source).toBe("runBot teardown")
                expect((result.error as ApplicationError).cause).toBe(teardownCause)
            }
        }

        // Case 2: Thrown SdkDefect from teardown stays an SdkDefect rejection
        {
            const fixture = await gateway()
            const abort = new AbortController()
            const defect = new SdkDefect("shutdown", [{ kind: "Defect", defect: new Error("boom"), origin: "sdk" }])
            const running = runBot({
                token,
                signal: abort.signal,
                processSignals: false,
                reportFailure: false,
                teardown: () => {
                    throw defect
                },
            })
            await fixture.identified
            abort.abort()
            await expect(running).rejects.toMatchObject({
                name: "SdkDefect",
                operation: "runBot",
                reasons: [{ kind: "Defect", defect }],
            })
        }

        // Case 3: Setup fails AND teardown also fails -> teardown runs after shutdown, setup failure is NOT swallowed
        {
            const setupCause = new Error("setup failed")
            const teardownCause = new Error("teardown also failed")
            let teardownRan = false
            let teardownState: string | undefined
            const result = await runBot({
                token,
                processSignals: false,
                reportFailure: false,
                setup: () => {
                    throw setupCause
                },
                teardown: (client) => {
                    teardownRan = true
                    teardownState = client.state
                    throw teardownCause
                },
            })
            expect(teardownRan).toBe(true)
            expect(teardownState).toBe("Closed")
            expect(result.isErr()).toBe(true)
            if (result.isErr()) {
                expect(result.error).toBeInstanceOf(ApplicationError)
                expect((result.error as ApplicationError).source).toBe("runBot setup")
                expect((result.error as ApplicationError).cause).toBe(setupCause)
            }
        }

        // Case 4: Client.run fails (discovery 401) -> teardown still runs and does not swallow ConnectionError
        {
            vi.stubGlobal(
                "fetch",
                vi.fn(async () => new Response("nope", { status: 401 })),
            )
            let teardownRan = false
            const result = await runBot({
                token,
                processSignals: false,
                reportFailure: false,
                connection: { maxStartupAttempts: 1 },
                teardown: () => {
                    teardownRan = true
                },
            })
            expect(teardownRan).toBe(true)
            expect(result.isErr()).toBe(true)
            if (result.isErr()) expect(result.error._tag).toBe("ConnectionError")
        }

        // Case 5: Validation failure before client creation does NOT call teardown
        {
            let teardownRan = false
            const result = await runBot({
                token: "   ",
                processSignals: false,
                reportFailure: false,
                teardown: () => {
                    teardownRan = true
                },
            })
            expect(result.isErr()).toBe(true)
            if (result.isErr()) expect(result.error).toBeInstanceOf(ConfigurationError)
            expect(teardownRan).toBe(false)
        }
    })

    test("effect runBot runs teardown after drained shutdown, injects TeardownServices and preserves earlier failures", async () => {
        class PoolTag extends Context.Service<PoolTag, { readonly close: (state: string) => void }>()("PoolTag") {}

        // Case 1: Normal drained stop with TeardownServices
        {
            const fixture = await gateway()
            const abort = new AbortController()
            const entered = Deferred.makeUnsafe<void>()
            const release = Deferred.makeUnsafe<void>()
            const order: string[] = []
            const bot = defineNativeBot({
                drainMs: 5_000,
                events: {
                    messageCreate: () =>
                        Effect.gen(function* () {
                            order.push("handlerStart")
                            yield* Deferred.succeed(entered, undefined)
                            yield* Deferred.await(release)
                            order.push("handlerFinish")
                        }),
                },
                teardown: (client) =>
                    Effect.gen(function* () {
                        const pool = yield* PoolTag
                        pool.close(client.state)
                    }),
            })
            const program = runNativeBot({ token, signal: abort.signal, processSignals: false, ...bot }).pipe(
                Effect.provideService(PoolTag, {
                    close: (state) => {
                        order.push(`teardown:${state}`)
                    },
                }),
            )
            const running = Effect.runPromiseExit(program)
            await fixture.identified
            fixture.dispatch("MESSAGE_CREATE", messageWire)
            await Effect.runPromise(Deferred.await(entered))
            abort.abort()
            await new Promise((resolve) => setTimeout(resolve, 25))
            expect(order).toEqual(["handlerStart"])
            await Effect.runPromise(Deferred.succeed(release, undefined))
            expect(Exit.isSuccess(await running)).toBe(true)
            expect(order).toEqual(["handlerStart", "handlerFinish", "teardown:Closed"])
        }

        // Case 2: Both setup and teardown fail -> Effect Cause retains BOTH in order
        {
            const setupError = { _tag: "SetupBoom" as const }
            const teardownError = { _tag: "TeardownBoom" as const }
            const exit = await Effect.runPromiseExit(
                runNativeBot({
                    token,
                    processSignals: false,
                    reportFailure: false,
                    setup: () => Effect.fail(setupError),
                    teardown: () => Effect.fail(teardownError),
                }),
            )
            expect(Exit.isFailure(exit)).toBe(true)
            if (Exit.isFailure(exit)) {
                const failures = exit.cause.reasons.flatMap((r) => (r._tag === "Fail" ? [r.error] : []))
                expect(failures).toHaveLength(2)
                expect(failures[0]).toMatchObject({
                    _tag: "ApplicationError",
                    source: "runBot setup",
                    cause: setupError,
                })
                expect(failures[1]).toMatchObject({
                    _tag: "ApplicationError",
                    source: "runBot teardown",
                    cause: teardownError,
                })
            }
        }

        // Case 3: Effect teardown runs inside its own Scope so Effect.addFinalizer and acquireRelease work and close before runBot exits
        {
            const fixture = await gateway()
            const abort = new AbortController()
            const order: string[] = []
            const bot = defineNativeBot({
                teardown: (client) =>
                    Effect.gen(function* () {
                        const pool = yield* PoolTag
                        yield* Effect.acquireRelease(
                            Effect.sync(() => {
                                order.push("acquire")
                                return "handle"
                            }),
                            (handle) =>
                                Effect.sync(() => {
                                    order.push(`release:${handle}`)
                                }),
                        )
                        yield* Effect.addFinalizer(() =>
                            Effect.sync(() => {
                                order.push("finalizer")
                            }),
                        )
                        pool.close(client.state)
                        order.push("teardownEnd")
                    }),
            })
            const program: Effect.Effect<void, unknown, never> = runNativeBot({
                token,
                signal: abort.signal,
                processSignals: false,
                ...bot,
            }).pipe(
                Effect.provideService(PoolTag, {
                    close: (state) => {
                        order.push(`teardown:${state}`)
                    },
                }),
            )
            const running = Effect.runPromiseExit(program)
            await fixture.identified
            abort.abort()
            expect(Exit.isSuccess(await running)).toBe(true)
            expect(order).toEqual(["acquire", "teardown:Closed", "teardownEnd", "finalizer", "release:handle"])
        }

        // Case 4: Scoped teardown finalizers still run when teardown itself fails
        {
            const fixture = await gateway()
            const abort = new AbortController()
            const order: string[] = []
            const teardownError = { _tag: "ScopedTeardownBoom" as const }
            const running = Effect.runPromiseExit(
                runNativeBot({
                    token,
                    signal: abort.signal,
                    processSignals: false,
                    reportFailure: false,
                    teardown: () =>
                        Effect.gen(function* () {
                            yield* Effect.addFinalizer(() =>
                                Effect.sync(() => {
                                    order.push("finalizer")
                                }),
                            )
                            order.push("beforeFail")
                            return yield* Effect.fail(teardownError)
                        }),
                }),
            )
            await fixture.identified
            abort.abort()
            const exit = await running
            expect(Exit.isFailure(exit)).toBe(true)
            expect(order).toEqual(["beforeFail", "finalizer"])
            if (Exit.isFailure(exit)) {
                expect(Cause.squash(exit.cause)).toMatchObject({
                    _tag: "ApplicationError",
                    source: "runBot teardown",
                    cause: teardownError,
                })
            }
        }
    })
})

describe("FluxerClient.layer shutdownDrainMs", () => {
    test("rejects invalid shutdownDrainMs values with ConfigurationError", async () => {
        for (const bad of [-1, 1.5, "fast", 2_147_483_648]) {
            const exit = await Effect.runPromiseExit(
                FluxerClient.use(() => Effect.void).pipe(
                    Effect.provide(FluxerClient.layer({ token, shutdownDrainMs: bad as never })),
                ),
            )
            expect(Exit.isFailure(exit)).toBe(true)
            if (Exit.isFailure(exit)) {
                const defect = Cause.squash(exit.cause)
                expect(defect).toBeInstanceOf(ConfigurationError)
                expect((defect as ConfigurationError).message).toContain("shutdownDrainMs")
            }
        }
    })

    test("drains an in-flight handler before layer Scope closes when shutdownDrainMs is configured", async () => {
        const fixture = await gateway()
        const entered = Deferred.makeUnsafe<void>()
        const release = Deferred.makeUnsafe<void>()
        const events: string[] = []
        let observedState: string | undefined

        const layer = FluxerClient.layerConfig({
            token: Config.succeed(token),
            shutdownDrainMs: Config.succeed(5_000),
        })

        const layerScope = Scope.makeUnsafe()
        const handlerScope = Scope.makeUnsafe()
        const context = await Effect.runPromise(
            Layer.buildWithScope(layer, layerScope).pipe(
                Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord({})),
            ),
        )
        const client = Context.get(context, FluxerClient)
        await Effect.runPromise(
            client
                .on("messageCreate", () =>
                    Effect.gen(function* () {
                        events.push("start")
                        yield* Deferred.succeed(entered, undefined)
                        yield* Deferred.await(release)
                        events.push("finish")
                    }),
                )
                .pipe(Scope.provide(handlerScope)),
        )
        await Effect.runPromise(client.connect())
        await fixture.identified
        fixture.dispatch("MESSAGE_CREATE", messageWire)
        await Effect.runPromise(Deferred.await(entered))

        // Start closing the layer Scope: shutdownDrainMs waits for the in-flight handler before finishing
        const closing = Effect.runPromise(Scope.close(layerScope, Exit.void)).then(() => {
            observedState = client.state
            events.push("scopeClosed")
        })
        await new Promise((resolve) => setTimeout(resolve, 25))
        expect(events).toEqual(["start"])

        await Effect.runPromise(Deferred.succeed(release, undefined))
        await closing
        await Effect.runPromise(Scope.close(handlerScope, Exit.void))
        expect(events).toEqual(["start", "finish", "scopeClosed"])
        expect(observedState).toBe("Closed")
    })
})
