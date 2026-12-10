import { Cause, Config, ConfigProvider, Context, Effect, Exit, Layer, Redacted } from "effect"
import { err, errAsync, ok, okAsync } from "neverthrow"
import { afterEach, describe, expect, expectTypeOf, test, vi } from "vitest"
import { ApplicationError, ConfigurationError, defineBot, guards, runBot } from "../../src/index.js"
import { defineBot as defineNativeBot, guards as nativeGuards, runBot as runNativeBot } from "../../src/effect.js"
import { createTestBot } from "../../src/testing.js"
import { createTestBot as createNativeTestBot } from "../../src/effect-testing.js"
import { Opcode as GatewayOpcode } from "../../src/internal/protocol/gateway.js"
import { startGatewayServer } from "../support/gateway-server.js"
import { hostedDiscoveryDocument, stubFetchWithHostedDiscovery } from "../support/hosted-discovery.js"

vi.mock("ws", (original) => import("../support/ws-redirect.js").then((ws) => ws.redirectWebSocket(original)))

afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

const token = "fixture-only-not-a-credential"

const messageWire = (content: string, id = "10") => ({
    id,
    channel_id: "20",
    guild_id: "40",
    type: 0,
    content,
    author: { id: "30", username: "fixture", bot: false },
})

async function gatewayWithReplies() {
    const identified = Promise.withResolvers<void>()
    const fixture = await startGatewayServer({
        autoReady: true,
        onCommand: (command) => {
            if (command.op === GatewayOpcode.identify) identified.resolve()
        },
    })
    const replies: string[] = []
    stubFetchWithHostedDiscovery(async (_url, init) => {
        const body = JSON.parse(String(init.body)) as { content?: string }
        if (typeof body.content === "string") replies.push(body.content)
        return Response.json({
            ...messageWire(body.content ?? "", String(900 + replies.length)),
            author: { id: "1", username: "bot", bot: true },
        })
    })
    return {
        identified: identified.promise,
        replies,
        dispatch: (event: string, data: unknown) => fixture.dispatch(event, data),
    }
}

describe("typed setup state on default defineBot and runBot", () => {
    test("passes setup state to events, keyed commands, router hooks and teardown, and unwraps Ok/ResultAsync", async () => {
        const fixture = await gatewayWithReplies()
        const abort = new AbortController()
        const seen: string[] = []
        const allDone = Promise.withResolvers<void>()

        const bot = defineBot({
            setup: async () => okAsync({ tag: "alpha", count: 0, allow: new Set(["30"]) }),
            events: {
                messageCreate: {
                    handler: ({ message, state }) => {
                        expectTypeOf(state).toEqualTypeOf<{ tag: string; count: number; allow: Set<string> }>()
                        state.count += 1
                        seen.push(`event:${state.tag}:${state.count}:${message.content}`)
                    },
                },
                typingStart: ({ state }) => {
                    seen.push(`typing:${state.tag}`)
                },
            },
            commands: {
                prefix: "!",
                use: [
                    async ({ state }, next) => {
                        seen.push(`use:${state.tag}`)
                        await next()
                    },
                ],
                onReject: ({ state }, rejection) => {
                    seen.push(`onReject:${state.tag}:${rejection._tag}`)
                },
                onUnmatched: ({ state }, unmatched) => {
                    seen.push(`onUnmatched:${state.tag}:${unmatched._tag}`)
                    allDone.resolve()
                },
                commands: {
                    ping: {
                        guard: guards.guildOnly(),
                        arguments: { word: { type: "text" } },
                        afterParse: ({ message, values, state }) => {
                            expectTypeOf(message.guildId).toEqualTypeOf<string>()
                            seen.push(`afterParse:${state.tag}:${values.word}`)
                            return state.allow.has(message.author.id)
                        },
                        cooldown: {
                            durationMs: 10_000,
                            key: ({ message, state }) => `${state.tag}:${message.guildId}`,
                        },
                        execute: ({ reply, values, state, message }) => {
                            expectTypeOf(message.guildId).toEqualTypeOf<string>()
                            expectTypeOf(values.word).toEqualTypeOf<string>()
                            seen.push(`execute:${state.tag}:${values.word}`)
                            return reply(`${state.tag}:${values.word}`)
                        },
                    },
                    denied: {
                        guard: ({ message, state }) =>
                            state.allow.has(message.author.id) ? { deny: `blocked:${state.tag}` } : false,
                        execute: () => undefined,
                    },
                },
            },
            teardown: (_client, state) => {
                expectTypeOf(state).toEqualTypeOf<{ tag: string; count: number; allow: Set<string> } | undefined>()
                seen.push(`teardown:${state?.tag}:${state?.count}`)
            },
        })

        const running = runBot({ token, signal: abort.signal, processSignals: false, reportFailure: false, ...bot })
        await fixture.identified
        fixture.dispatch("TYPING_START", { channel_id: "20", user_id: "30", timestamp: 1 })
        fixture.dispatch("MESSAGE_CREATE", messageWire("!ping hello", "10"))
        fixture.dispatch("MESSAGE_CREATE", messageWire("!denied", "11"))
        fixture.dispatch("MESSAGE_CREATE", messageWire("!unknown", "12"))
        await allDone.promise
        // Wait for the ping reply to settle before stopping
        await vi.waitFor(() => expect(fixture.replies).toContain("alpha:hello"))

        abort.abort()
        const result = await running
        expect(result.isOk()).toBe(true)
        expect(seen).toContain("typing:alpha")
        expect(seen).toContain("event:alpha:1:!ping hello")
        expect(seen).toContain("use:alpha")
        expect(seen).toContain("afterParse:alpha:hello")
        expect(seen).toContain("execute:alpha:hello")
        expect(seen).toContain("onReject:alpha:CommandGuardRejected")
        expect(seen).toContain("onUnmatched:alpha:CommandUnknownName")
        expect(seen.at(-1)).toBe("teardown:alpha:3")
    })

    test("unwraps sync Result, preserves falsy non-undefined state, and passes undefined to teardown on setup failure", async () => {
        // Case 1: sync ok(0) preserves 0 as state
        {
            const fixture = await gatewayWithReplies()
            const abort = new AbortController()
            let observedInEvent: number | undefined
            let observedInTeardown: number | undefined
            const handled = Promise.withResolvers<void>()

            const running = runBot({
                token,
                signal: abort.signal,
                processSignals: false,
                reportFailure: false,
                setup: () => ok(0),
                events: {
                    messageCreate: ({ state }) => {
                        observedInEvent = state
                        handled.resolve()
                    },
                },
                teardown: (_client, state) => {
                    observedInTeardown = state
                },
            })
            await fixture.identified
            fixture.dispatch("MESSAGE_CREATE", messageWire("hi"))
            await handled.promise
            abort.abort()
            expect((await running).isOk()).toBe(true)
            expect(observedInEvent).toBe(0)
            expect(observedInTeardown).toBe(0)
        }

        // Case 2: errAsync fails setup and passes undefined to teardown
        {
            const cause = new Error("setup failed")
            let teardownArgs = -1
            let teardownState: unknown = "sentinel"
            const result = await runBot({
                token,
                processSignals: false,
                reportFailure: false,
                setup: () => errAsync<number, Error>(cause),
                teardown: (...args) => {
                    teardownArgs = args.length
                    teardownState = args[1]
                },
            })
            expect(result.isErr()).toBe(true)
            if (result.isErr()) {
                expect(result.error).toBeInstanceOf(ApplicationError)
                expect((result.error as ApplicationError).source).toBe("runBot setup")
                expect((result.error as ApplicationError).cause).toBe(cause)
            }
            expect(teardownArgs).toBe(1)
            expect(teardownState).toBeUndefined()
        }

        // Case 3: sync err fails setup too
        {
            const result = await runBot({
                token,
                processSignals: false,
                reportFailure: false,
                setup: () => err("bad-config"),
            })
            expect(result.isErr()).toBe(true)
            if (result.isErr()) {
                expect(result.error).toBeInstanceOf(ApplicationError)
                expect((result.error as ApplicationError).cause).toBe("bad-config")
            }
        }
    })

    test("delivers setup state through router-builder callback and createTestBot runtime", async () => {
        const seen: string[] = []
        await using testBot = createTestBot({
            setup: () => ({ role: "ops" }),
            commands: {
                prefix: "!",
                commands: (router) =>
                    router
                        .registerGroup({
                            name: "admin",
                            guard: (ctx) => {
                                seen.push(`groupGuard:${ctx.state.role}`)
                                return true
                            },
                        })
                        .register(
                            {
                                name: "check",
                                execute: (ctx) => {
                                    const role = ctx.state.role
                                    return ctx.reply(`role:${role}`)
                                },
                            },
                            { group: ["admin"] },
                        ),
            },
        })
        await testBot.ready()
        const replies = await testBot.say("!admin check")
        expect(seen).toEqual(["groupGuard:ops"])
        expect(replies.map((m) => m.content)).toEqual(["role:ops"])
    })
})

describe("typed setup state, Config token and layer on Effect runBot", () => {
    class Greeting extends Context.Service<Greeting, { readonly prefix: string }>()("SetupTestGreeting") {}

    test("passes setup state to Effect events, commands and teardown across defineBot spread", async () => {
        const fixture = await gatewayWithReplies()
        const abort = new AbortController()
        const seen: string[] = []
        const done = Promise.withResolvers<void>()

        const bot = defineNativeBot({
            setup: () =>
                Effect.gen(function* () {
                    const greeting = yield* Greeting
                    return { greeting: greeting.prefix, seenCount: 0 }
                }),
            events: {
                messageCreate: ({ state }) =>
                    Effect.sync(() => {
                        state.seenCount += 1
                        seen.push(`event:${state.greeting}:${state.seenCount}`)
                    }),
            },
            commands: {
                prefix: "!",
                use: [
                    ({ state }, next) =>
                        Effect.sync(() => {
                            seen.push(`use:${state.greeting}`)
                        }).pipe(Effect.andThen(next)),
                ],
                commands: {
                    hi: {
                        guard: nativeGuards.guildOnly(),
                        arguments: { who: { type: "text" } },
                        execute: ({ reply, values, state, message }) => {
                            expectTypeOf(message.guildId).toEqualTypeOf<string>()
                            seen.push(`cmd:${state.greeting}:${values.who}`)
                            return reply(`${state.greeting}, ${values.who}!`).pipe(
                                Effect.tap(() => Effect.sync(() => done.resolve())),
                            )
                        },
                    },
                },
            },
            teardown: (_client, state) =>
                Effect.sync(() => {
                    seen.push(`teardown:${state?.greeting}:${state?.seenCount}`)
                }),
        })

        const program = runNativeBot({
            token: Config.Redacted("FLUXER_BOT_TOKEN"),
            layer: Layer.mergeAll(
                Layer.succeed(Greeting, { prefix: "Hello" }),
                Layer.succeed(ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord({ FLUXER_BOT_TOKEN: token })),
            ),
            signal: abort.signal,
            processSignals: false,
            reportFailure: false,
            ...bot,
        })

        // All required services (Greeting, ConfigProvider) were satisfied by layer
        const running = Effect.runPromiseExit(program)
        await fixture.identified
        fixture.dispatch("MESSAGE_CREATE", messageWire("!hi Ada"))
        await done.promise
        abort.abort()

        const exit = await running
        expect(Exit.isSuccess(exit)).toBe(true)
        expect(fixture.replies).toEqual(["Hello, Ada!"])
        expect(seen).toContain("event:Hello:1")
        expect(seen).toContain("use:Hello")
        expect(seen).toContain("cmd:Hello:Ada")
        expect(seen.at(-1)).toBe("teardown:Hello:1")
    })

    test("Effect runBot Config token fails with ConfigError when missing, ConfigurationError when blank, and respects option validation", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => Response.json(hostedDiscoveryDocument)),
        )

        // Missing env var -> ConfigError
        {
            const exit = await Effect.runPromiseExit(
                runNativeBot({
                    token: Config.Redacted("MISSING_BOT_TOKEN"),
                    processSignals: false,
                    reportFailure: false,
                }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord({}))),
            )
            expect(Exit.isFailure(exit)).toBe(true)
            if (Exit.isFailure(exit)) {
                const failure = exit.cause.reasons.find((r) => r._tag === "Fail")
                expect(failure?._tag === "Fail" ? failure.error : undefined).toBeInstanceOf(Config.ConfigError)
            }
        }

        // Blank token from Config -> ConfigurationError with field token
        {
            const exit = await Effect.runPromiseExit(
                runNativeBot({
                    token: Config.String("BLANK_BOT_TOKEN"),
                    processSignals: false,
                    reportFailure: false,
                }).pipe(
                    Effect.provideService(
                        ConfigProvider.ConfigProvider,
                        ConfigProvider.fromEnvRecord({ BLANK_BOT_TOKEN: "   " }),
                    ),
                ),
            )
            expect(Exit.isFailure(exit)).toBe(true)
            if (Exit.isFailure(exit)) {
                const failure = exit.cause.reasons.find((r) => r._tag === "Fail")
                expect(failure?._tag === "Fail" ? failure.error : undefined).toMatchObject({
                    _tag: "ConfigurationError",
                    field: "token",
                })
            }
        }

        // Invalid non-token option still dies with ConfigurationError before reading Config
        {
            const exit = await Effect.runPromiseExit(
                runNativeBot({
                    token: Config.Redacted("MISSING_BOT_TOKEN"),
                    drainMs: -1,
                    processSignals: false,
                    reportFailure: false,
                }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord({}))),
            )
            expect(Exit.isFailure(exit)).toBe(true)
            if (Exit.isFailure(exit)) {
                expect(Cause.squash(exit.cause)).toBeInstanceOf(ConfigurationError)
            }
        }

        // Non-Layer value passed to layer dies with ConfigurationError
        {
            const exit = await Effect.runPromiseExit(
                runNativeBot({
                    token: Redacted.make(token),
                    layer: "not-a-layer" as never,
                    processSignals: false,
                    reportFailure: false,
                }),
            )
            expect(Exit.isFailure(exit)).toBe(true)
            if (Exit.isFailure(exit)) {
                expect(Cause.squash(exit.cause)).toMatchObject({
                    _tag: "ConfigurationError",
                    field: "configuration",
                })
            }
        }
    })

    test("Effect runBot releases layer finalizers after teardown and surfaces layer build failures", async () => {
        // Case 1: layer finalizer runs AFTER teardown
        {
            const fixture = await gatewayWithReplies()
            const abort = new AbortController()
            const order: string[] = []
            const scopedLayer = Layer.effect(
                Greeting,
                Effect.acquireRelease(
                    Effect.sync(() => {
                        order.push("layerAcquire")
                        return { prefix: "Yo" }
                    }),
                    () =>
                        Effect.sync(() => {
                            order.push("layerRelease")
                        }),
                ),
            )
            const running = Effect.runPromiseExit(
                runNativeBot({
                    token,
                    layer: scopedLayer,
                    signal: abort.signal,
                    processSignals: false,
                    reportFailure: false,
                    setup: () =>
                        Effect.gen(function* () {
                            const g = yield* Greeting
                            order.push(`setup:${g.prefix}`)
                            return { ok: true }
                        }),
                    teardown: (_client, state) =>
                        Effect.gen(function* () {
                            const g = yield* Greeting
                            order.push(`teardown:${g.prefix}:${String(state?.ok)}`)
                        }),
                }),
            )
            await fixture.identified
            abort.abort()
            expect(Exit.isSuccess(await running)).toBe(true)
            expect(order).toEqual(["layerAcquire", "setup:Yo", "teardown:Yo:true", "layerRelease"])
        }

        // Case 2: failing layer fails runBot with the layer's error
        {
            const layerError = { _tag: "LayerInitError" as const }
            const failingLayer = Layer.effect(Greeting, Effect.fail(layerError))
            const exit = await Effect.runPromiseExit(
                runNativeBot({
                    token,
                    layer: failingLayer,
                    processSignals: false,
                    reportFailure: false,
                    setup: () => Effect.andThen(Greeting, Effect.void),
                }),
            )
            expect(Exit.isFailure(exit)).toBe(true)
            if (Exit.isFailure(exit)) {
                const failure = exit.cause.reasons.find((r) => r._tag === "Fail")
                expect(failure?._tag === "Fail" ? failure.error : undefined).toBe(layerError)
            }
        }
    })

    test("Effect createTestBot runtime delivers setup state to handlers and router-builder commands", async () => {
        const replies = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const testBot = yield* createNativeTestBot({
                        setup: () => Effect.succeed({ prefix: "Hey" }),
                        commands: {
                            prefix: "!",
                            commands: (router) =>
                                router.register({
                                    name: "wave",
                                    execute: (ctx) => ctx.reply(`${ctx.state.prefix}!`),
                                }),
                        },
                    })
                    yield* testBot.ready()
                    return yield* testBot.say("!wave")
                }),
            ),
        )
        expect(replies.map((m) => m.content)).toEqual(["Hey!"])
    })
})
