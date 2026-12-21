import { Cause, Context, Deferred, Effect, Exit, Fiber, Redacted, Scope } from "effect"
import { err } from "neverthrow"
import { describe, expect, onTestFinished, test, vi } from "vitest"
import {
    ApplicationError,
    ClientClosedError,
    ConfigurationError,
    defineBot as defineDefaultBot,
    SdkDefect,
    type BotCommandsOptions,
} from "../../src/index.js"
import { defineBot as defineNativeBot } from "../../src/effect.js"
import {
    createTestBot as createDefaultTestBot,
    createTestClient as createDefaultTestClient,
    UnhandledTestFailuresError,
    type TestRequest,
    type TestSayOptions,
    type WireMessage,
} from "../../src/testing.js"
import {
    createTestBot as createNativeTestBot,
    createTestClient as createNativeTestClient,
} from "../../src/effect-testing.js"
import { modes, type Mode } from "../support/both-apis.js"

/** The error a native Effect failed or died with, instead of the FiberFailure wrapper */
async function unwrap<A>(effect: Effect.Effect<A, unknown>): Promise<A> {
    const exit = await Effect.runPromiseExit(effect)
    if (Exit.isSuccess(exit)) return exit.value
    throw Cause.squash(exit.cause)
}

/** A test bot driven through either API style with promise-returning calls */
interface Driver {
    readonly fixtures: ReturnType<typeof createDefaultTestBot>["fixtures"]
    /** Answer message sends by echoing their content, returning a wait for the next answered send */
    replies(): { next(): Promise<TestRequest> }
    ready(): Promise<void>
    emit(type: string, payload: unknown): Promise<void>
    say(content: string, options?: TestSayOptions): Promise<readonly WireMessage[]>
    requests(): readonly TestRequest[]
    commands(): readonly { readonly op: number }[]
    shutdown(): Promise<void>
}

/**
 * Open a test bot written in the runBot style of one API: A messageCreate event handler replying to "hi", a ping
 * command and a setup callback recorded in calls. A failing setup fails with the given value
 */
async function open(mode: Mode, calls: string[], setupFailure?: unknown): Promise<Driver> {
    if (mode === "default") {
        const bot = createDefaultTestBot({
            // The bot's own settings are accepted and ignored, so its options object can be shared with runBot
            token: undefined,
            processSignals: true,
            events: { messageCreate: ({ message, reply }) => (message.content === "hi" ? reply("Hello") : undefined) },
            commands: { prefix: "!", commands: { ping: { execute: ({ reply }) => reply("Pong!") } } },
            setup: (client) => {
                calls.push(`setup ${client.state}`)
                return setupFailure === undefined ? undefined : err(setupFailure)
            },
        })
        onTestFinished(() => bot.shutdown())
        return {
            fixtures: bot.fixtures,
            replies: () => {
                const route = bot.rest.respond("POST /channels/:id/messages", (request) => ({
                    body: bot.fixtures.message({ content: (request.body as { content: string }).content }),
                }))
                return { next: () => route.next() }
            },
            ready: () => bot.ready(),
            emit: async (type, payload) => bot.emit(type, payload),
            say: (content, sayOptions) => bot.say(content, sayOptions),
            requests: () => bot.requests(),
            commands: () => bot.commands(),
            shutdown: () => bot.shutdown(),
        }
    }
    const scope = Scope.makeUnsafe()
    onTestFinished(() => unwrap(Scope.close(scope, Exit.void)))
    const bot = await unwrap(
        createNativeTestBot({
            token: undefined,
            processSignals: true,
            events: {
                messageCreate: ({ message, reply }) => (message.content === "hi" ? reply("Hello") : Effect.void),
            },
            commands: { prefix: "!", commands: { ping: { execute: ({ reply }) => reply("Pong!") } } },
            setup: (client) =>
                Effect.sync(() => calls.push(`setup ${client.state}`)).pipe(
                    Effect.andThen(setupFailure === undefined ? Effect.void : Effect.fail(setupFailure)),
                ),
        }).pipe(Scope.provide(scope)),
    )
    return {
        fixtures: bot.fixtures,
        replies: () => {
            const route = bot.rest.respond("POST /channels/:id/messages", (request) => ({
                body: bot.fixtures.message({ content: (request.body as { content: string }).content }),
            }))
            return { next: () => unwrap(route.next()) }
        },
        ready: () => unwrap(bot.ready()),
        emit: (type, payload) => unwrap(bot.emit(type, payload)),
        say: (content, sayOptions) => unwrap(bot.say(content, sayOptions)),
        requests: () => bot.requests(),
        commands: () => bot.commands(),
        shutdown: () => unwrap(bot.shutdown()),
    }
}

test.each(modes)("%s createTestBot runs runBot events, commands and setup against the test gateway", async (mode) => {
    const calls: string[] = []
    const bot = await open(mode, calls)
    const replies = bot.replies()
    await bot.ready()
    await bot.ready()
    // Setup runs once, before the client connects
    expect(calls).toEqual(["setup Disconnected"])

    await bot.emit("MESSAGE_CREATE", bot.fixtures.message({ content: "!ping" }))
    const command = await replies.next()
    await bot.emit("MESSAGE_CREATE", bot.fixtures.message({ content: "hi" }))
    const event = await replies.next()
    // Both replies answer the incoming message, as the runBot contexts do
    expect([command.body, event.body]).toEqual([
        expect.objectContaining({ content: "Pong!", message_reference: expect.anything() }),
        expect.objectContaining({ content: "Hello", message_reference: expect.anything() }),
    ])
})

test.each(modes)("%s say returns the messages the bot sent in response, or nothing", async (mode) => {
    const bot = await open(mode, [])
    await bot.ready()
    // No rest.respond fixture: The test transport answers each reply with an echoed message
    const [pong, ...rest] = await bot.say("!ping")
    expect(rest).toEqual([])
    expect(pong).toMatchObject({ content: "Pong!", channel_id: bot.fixtures.ids.channel, author: { bot: true } })
    const firstTurn = bot.requests()
    expect(await bot.say("hi")).toEqual([expect.objectContaining({ content: "Hello" })])
    expect(await bot.say("unrelated")).toEqual([])
    // The bot ignores bot-authored messages by default, and the overrides change the delivered message
    expect(await bot.say("hi", { message: { author: bot.fixtures.botUser() } })).toEqual([])
    expect(Object.isFrozen(firstTurn)).toBe(true)
    expect(firstTurn).toHaveLength(1)
    expect(bot.requests()).toHaveLength(2)
})

test.each(modes)("%s say delivers content as Fluxer normalizes typed text", async (mode) => {
    const bot = await open(mode, [])
    await bot.ready()
    // Fluxer removes form feed and U+202E and trims surrounding whitespace, so the exact "hi" match still replies
    expect(await bot.say(" \fhi\u202e\n")).toEqual([expect.objectContaining({ content: "Hello" })])
    expect(await bot.say("!ping ")).toEqual([expect.objectContaining({ content: "Pong!" })])
})

test.each(modes)("%s say reports what the bot sent even when a registered response answers", async (mode) => {
    const bot = await open(mode, [])
    const replies = bot.replies()
    await bot.ready()
    expect(await bot.say("!ping")).toEqual([expect.objectContaining({ content: "Pong!" })])
    expect((await replies.next()).body).toMatchObject({ content: "Pong!" })
})

test.each(modes)("%s say rejects misuse and use before ready", async (mode) => {
    const bot = await open(mode, [])
    const failure = (run: () => Promise<unknown>) =>
        Promise.resolve()
            .then(run)
            .then(
                () => expect.fail("say should fail"),
                (error: unknown) => error,
            )
    expect(await failure(() => bot.say("!ping"))).toMatchObject({ _tag: "ConfigurationError" })
    await bot.ready()
    expect(await failure(() => bot.say(42 as never))).toMatchObject({ _tag: "ConfigurationError" })
    expect(await failure(() => bot.say("!ping", { timeoutMs: 0 }))).toMatchObject({ _tag: "ConfigurationError" })
    // A misspelled timeout key fails instead of leaving the wait without a deadline
    expect(await failure(() => bot.say("!ping", { timeOutMs: 20 } as never))).toMatchObject({
        _tag: "ConfigurationError",
        hint: expect.stringContaining('Did you mean "timeoutMs"?'),
    })
    expect(await failure(() => bot.say("!ping", { message: "x" as never }))).toMatchObject({
        _tag: "ConfigurationError",
    })
    // Rejected calls delivered nothing
    expect(bot.requests()).toEqual([])
    await bot.shutdown()
    expect(await failure(() => bot.say("!ping"))).toBeInstanceOf(ClientClosedError)
})

describe("a rejected reply", () => {
    const rejected = { status: 403, body: { code: "MISSING_PERMISSIONS", message: "fixture" } }
    const commands: BotCommandsOptions = {
        prefix: "!",
        commands: { ping: { execute: ({ reply }) => reply("Pong!") } },
    }

    test("appears only in requests, and fails the test through failures() without an onError hook", async () => {
        await using bot = createDefaultTestBot({ commands })
        await bot.ready()
        bot.rest.respond("POST /channels/:id/messages", rejected)
        expect(await bot.say("!ping")).toEqual([])
        expect(bot.requests()[0]).toMatchObject({
            body: { content: "Pong!" },
            responseStatus: 403,
            outcome: "rejected",
        })
        expect(bot.failures()).toEqual([expect.objectContaining({ code: "commands.failed" })])
    })

    test("remains visible in requests when an onError hook handles it", async () => {
        const reports: unknown[] = []
        await using bot = createDefaultTestBot({
            commands,
            onError: (report) => void reports.push(report),
        })
        await bot.ready()
        bot.rest.respond("POST /channels/:id/messages", rejected)
        expect(await bot.say("!ping")).toEqual([])
        expect(bot.requests()[0]?.outcome).toBe("rejected")
        await vi.waitFor(() => expect(reports).toHaveLength(1))
        expect(bot.failures()).toEqual([])
    })
})

test.each(modes)("%s a failed test bot setup rejects ready before connecting", async (mode) => {
    const failure = new Error("setup failed")
    const bot = await open(mode, [], failure)
    const rejected = await bot.ready().then(
        () => expect.fail("ready should reject"),
        (error: unknown) => error,
    )
    expect(rejected).toBeInstanceOf(ApplicationError)
    expect(rejected).toMatchObject({ source: "runBot setup", cause: failure })
    // No gateway command was sent, so the bot never identified
    expect(bot.commands()).toEqual([])
})

test.each(modes)("%s shutting down before the first ready prevents setup", async (mode) => {
    const calls: string[] = []
    const bot = await open(mode, calls)
    await bot.shutdown()
    await expect(bot.ready()).rejects.toBeInstanceOf(ClientClosedError)
    expect(calls).toEqual([])
    expect(bot.commands()).toEqual([])
})

test.each(["reason", "wrapped reason", "unrelated abort", "defect"])(
    "default shutdown preserves the source of a pending setup failure (%s)",
    async (mode) => {
        const started = Promise.withResolvers<void>()
        const failure = mode === "defect" ? new SdkDefect("shutdown") : new DOMException("Other abort", "AbortError")
        const calls: string[] = []
        await using bot = createDefaultTestBot({
            setup: async (client, { signal }) => {
                started.resolve()
                await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
                await client.waitForClose()
                calls.push(client.state)
                if (mode === "reason") signal.throwIfAborted()
                if (mode === "wrapped reason")
                    throw Object.assign(new Error("Aborted", { cause: signal.reason }), { name: "AbortError" })
                throw failure
            },
            teardown: () => void calls.push("teardown"),
        })
        const pending = bot.ready().catch((error: unknown) => error)
        await started.promise
        await bot.shutdown()
        expect(calls).toEqual(["Closed", "teardown"])
        if (mode === "defect") expect(await pending).toBe(failure)
        else if (mode === "unrelated abort")
            expect(await pending).toMatchObject({ _tag: "ApplicationError", cause: failure })
        else expect(await pending).toBeInstanceOf(ClientClosedError)
    },
)

test.each(["shutdown", "scope close"])(
    "effect %s interrupts and finishes setup cleanup before teardown",
    async (stop) => {
        const calls: string[] = []
        const scope = Scope.makeUnsafe()
        onTestFinished(() => unwrap(Scope.close(scope, Exit.void)))
        const started = Deferred.makeUnsafe<void>()
        const release = Deferred.makeUnsafe<void>()
        const bot = await unwrap(
            createNativeTestBot({
                setup: (client) =>
                    Effect.gen(function* () {
                        yield* Deferred.succeed(started, undefined)
                        yield* Deferred.await(release)
                        calls.push("setup completed")
                    }).pipe(
                        Effect.ensuring(
                            client
                                .waitForClose()
                                .pipe(
                                    Effect.orDie,
                                    Effect.andThen(Effect.sync(() => void calls.push("setup cleaned up"))),
                                ),
                        ),
                    ),
                teardown: () => Effect.sync(() => void calls.push("teardown")),
            }).pipe(Scope.provide(scope)),
        )
        const pending = Effect.runFork(bot.ready())
        try {
            await unwrap(Deferred.await(started))
            await unwrap(stop === "shutdown" ? bot.shutdown() : Scope.close(scope, Exit.void))
            expect(calls).toEqual(["setup cleaned up", "teardown"])
        } finally {
            await unwrap(Deferred.succeed(release, undefined))
            await unwrap(Fiber.await(pending))
        }
        await expect(unwrap(Fiber.join(pending))).rejects.toBeInstanceOf(ClientClosedError)
        await expect(unwrap(bot.ready())).rejects.toBeInstanceOf(ClientClosedError)
        expect(calls).toEqual(["setup cleaned up", "teardown"])
    },
)

test.each(modes)("%s createTestBot rejects misuse like runBot before registering anything", async (mode) => {
    const events = { messageCreated: () => undefined } as never
    const misuse =
        mode === "default"
            ? await Promise.resolve()
                  .then(() => createDefaultTestBot({ events }))
                  .catch((error: unknown) => error)
            : await unwrap(Effect.scoped(createNativeTestBot({ events }))).catch((error: unknown) => error)
    expect(misuse).toMatchObject({ _tag: "ConfigurationError" })
    // The suggestion names the event the bot meant, as runBot's check does
    expect(String((misuse as Error).message) + String((misuse as { hint?: string }).hint)).toContain("messageCreate")
})

test.each(modes)(
    "%s test clients suggest the key a misspelled option meant, among the keys they accept",
    async (mode) => {
        const misuse = async (create: "bot" | "client", options: object) =>
            mode === "default"
                ? await Promise.resolve()
                      .then(() => (create === "bot" ? createDefaultTestBot(options) : createDefaultTestClient(options)))
                      .catch((error: unknown) => error)
                : await unwrap(
                      Effect.scoped<unknown, unknown, Scope.Scope>(
                          create === "bot" ? createNativeTestBot(options) : createNativeTestClient(options),
                      ),
                  ).catch((error: unknown) => error)
        const bot = await misuse("bot", { comands: {} })
        expect(bot).toMatchObject({
            _tag: "ConfigurationError",
            hint: expect.stringContaining('Did you mean "commands"?'),
        })
        const client = await misuse("client", { heartbeatIntervalMS: 5 })
        expect(client).toMatchObject({ hint: expect.stringContaining('Did you mean "heartbeatIntervalMs"?') })
        // The list offers only keys a test client accepts, never the transport and instance it owns
        for (const error of [bot, client])
            expect((error as { hint: string }).hint).not.toMatch(/\b(transport|instance)\b/)
        expect((client as { hint: string }).hint).not.toContain("commands")
    },
)

test.each(modes)("%s runBot handlers skip bot-authored messages unless ignoreBots is false", async (mode) => {
    for (const ignoreBots of [undefined, false] as const) {
        const seen: string[] = []
        const settings = ignoreBots === undefined ? {} : { ignoreBots }
        let driver: {
            readonly fixtures: ReturnType<typeof createDefaultTestBot>["fixtures"]
            emit(type: string, payload: unknown): Promise<void>
            idle(): Promise<void>
        }
        if (mode === "default") {
            const bot = createDefaultTestBot({
                ...settings,
                events: {
                    messageCreate: ({ message }) => void seen.push(`create ${message.content}`),
                    messageUpdate: ({ event }) => void seen.push(`update ${event.content}`),
                },
            })
            onTestFinished(() => bot.shutdown())
            await bot.ready()
            driver = { fixtures: bot.fixtures, emit: async (type, payload) => bot.emit(type, payload), idle: bot.idle }
        } else {
            const scope = Scope.makeUnsafe()
            onTestFinished(() => unwrap(Scope.close(scope, Exit.void)))
            const bot = await unwrap(
                createNativeTestBot({
                    ...settings,
                    events: {
                        messageCreate: ({ message }) => Effect.sync(() => seen.push(`create ${message.content}`)),
                        messageUpdate: ({ event }) => Effect.sync(() => seen.push(`update ${event.content}`)),
                    },
                }).pipe(Scope.provide(scope)),
            )
            await unwrap(bot.ready())
            driver = {
                fixtures: bot.fixtures,
                emit: (type, payload) => unwrap(bot.emit(type, payload)),
                idle: () => unwrap(bot.idle()),
            }
        }
        const { fixtures } = driver
        const otherBot = fixtures.user({ id: fixtures.nextId(), username: "other-bot", bot: true })
        for (const type of ["MESSAGE_CREATE", "MESSAGE_UPDATE"]) {
            // The bot's own message, another bot's message and a person's message
            await driver.emit(
                type,
                fixtures.message({ id: fixtures.nextId(), content: "own", author: fixtures.botUser() }),
            )
            await driver.emit(type, fixtures.message({ id: fixtures.nextId(), content: "other bot", author: otherBot }))
            await driver.emit(type, fixtures.message({ id: fixtures.nextId(), content: "person" }))
        }
        await driver.idle()
        const expected =
            ignoreBots === false
                ? ["create other bot", "create own", "create person", "update other bot", "update own", "update person"]
                : ["create person", "update person"]
        expect(seen.toSorted()).toEqual(expected)
    }
})

test.each(modes)(
    "%s runBot commands follow the runBot ignoreBots setting unless the router sets its own",
    async (mode) => {
        const cases = [
            { bot: undefined, router: undefined, expected: ["person"] },
            { bot: false, router: undefined, expected: ["other-bot", "person"] },
            { bot: false, router: true, expected: ["person"] },
            { bot: undefined, router: false, expected: ["other-bot", "person"] },
        ] as const
        for (const { bot: botSetting, router, expected } of cases) {
            const seen: string[] = []
            const settings = botSetting === undefined ? {} : { ignoreBots: botSetting }
            const routerSettings = router === undefined ? {} : { ignoreBots: router }
            let driver: {
                readonly fixtures: ReturnType<typeof createDefaultTestBot>["fixtures"]
                emit(type: string, payload: unknown): Promise<void>
                idle(): Promise<void>
            }
            if (mode === "default") {
                const bot = createDefaultTestBot({
                    ...settings,
                    commands: {
                        prefix: "!",
                        ...routerSettings,
                        commands: { who: { execute: ({ message }) => void seen.push(message.author.username) } },
                    },
                })
                onTestFinished(() => bot.shutdown())
                await bot.ready()
                driver = {
                    fixtures: bot.fixtures,
                    emit: async (type, payload) => bot.emit(type, payload),
                    idle: bot.idle,
                }
            } else {
                const scope = Scope.makeUnsafe()
                onTestFinished(() => unwrap(Scope.close(scope, Exit.void)))
                const bot = await unwrap(
                    createNativeTestBot({
                        ...settings,
                        commands: {
                            prefix: "!",
                            ...routerSettings,
                            commands: {
                                who: {
                                    execute: ({ message }) => Effect.sync(() => seen.push(message.author.username)),
                                },
                            },
                        },
                    }).pipe(Scope.provide(scope)),
                )
                await unwrap(bot.ready())
                driver = {
                    fixtures: bot.fixtures,
                    emit: (type, payload) => unwrap(bot.emit(type, payload)),
                    idle: () => unwrap(bot.idle()),
                }
            }
            const { fixtures } = driver
            const otherBot = fixtures.user({ id: fixtures.nextId(), username: "other-bot", bot: true })
            const person = fixtures.user({ id: fixtures.nextId(), username: "person" })
            for (const author of [otherBot, person])
                await driver.emit(
                    "MESSAGE_CREATE",
                    fixtures.message({ id: fixtures.nextId(), content: "!who", author }),
                )
            await driver.idle()
            expect(seen.toSorted()).toEqual(expected)
        }
    },
)

test.each(modes)("%s createTestBot rejects an ignoreBots value other than a boolean as misuse", async (mode) => {
    const options = { ignoreBots: "no" } as never
    const misuse =
        mode === "default"
            ? await Promise.resolve()
                  .then(() => createDefaultTestBot(options))
                  .catch((error: unknown) => error)
            : await unwrap(Effect.scoped(createNativeTestBot(options))).catch((error: unknown) => error)
    expect(misuse).toMatchObject({ _tag: "ConfigurationError", message: expect.stringContaining("ignoreBots") })
})

test("default createTestBot setup receives a signal that aborts when the test bot starts shutting down", async () => {
    let setupSignal: AbortSignal | undefined
    const statesAtAbort: string[] = []
    const bot = createDefaultTestBot({
        setup: (client, { signal }) => {
            setupSignal = signal
            signal.addEventListener("abort", () => statesAtAbort.push(client.state))
        },
    })
    onTestFinished(() => bot.shutdown())
    await bot.ready()
    expect(setupSignal?.aborted).toBe(false)
    await bot.shutdown()
    expect(setupSignal?.aborted).toBe(true)
    // The signal aborts before the client stops, so setup work can end with the bot
    expect(statesAtAbort).toEqual(["Connected"])
})

describe("createTestBot teardown and Effect Redacted token support", () => {
    test.each(modes)("%s createTestBot rejects non-function teardown with ConfigurationError", async (mode) => {
        const failure =
            mode === "default"
                ? await Promise.resolve()
                      .then(() => createDefaultTestBot({ teardown: "nope" as never }))
                      .catch((error: unknown) => error)
                : await unwrap(Effect.scoped(createNativeTestBot({ teardown: 123 as never }))).catch(
                      (error: unknown) => error,
                  )
        expect(failure).toBeInstanceOf(ConfigurationError)
        expect(failure).toMatchObject({ _tag: "ConfigurationError", field: "teardown" })
    })

    test("default createTestBot accepts defineBot({ teardown }), runs teardown once after shutdown and preserves failures", async () => {
        const states: string[] = []
        const defined = defineDefaultBot({
            commands: { prefix: "!", commands: { ping: { execute: ({ reply }) => reply("Pong!") } } },
            teardown: (client) => {
                states.push(client.state)
            },
        })
        const bot = createDefaultTestBot(defined)
        await bot.ready()
        expect((await bot.say("!ping")).map((message) => message.content)).toEqual(["Pong!"])
        await bot.shutdown()
        // Calling shutdown a second time does not re-run teardown
        await bot.shutdown()
        expect(states).toEqual(["Closed"])

        // Teardown returning Err wraps as ApplicationError("runBot teardown", cause) and reports once
        const cause = new Error("pool close failed")
        const failing = createDefaultTestBot({ teardown: () => err(cause) })
        await expect(failing.shutdown()).rejects.toMatchObject({
            _tag: "ApplicationError",
            source: "runBot teardown",
            cause,
        })
        await expect(failing.shutdown()).resolves.toBeUndefined()

        // Thrown SdkDefect stays an SdkDefect
        const defect = new SdkDefect("shutdown", [{ kind: "Defect", defect: new Error("boom"), origin: "sdk" }])
        const defecting = createDefaultTestBot({
            teardown: () => {
                throw defect
            },
        })
        await expect(defecting.shutdown()).rejects.toBe(defect)

        // Unhandled handler failure is not hidden by teardown, and teardown still runs
        let teardownRan = false
        const withFailure = createDefaultTestBot({
            commands: {
                prefix: "!",
                commands: {
                    fail: {
                        execute: () => {
                            throw new Error("handler boom")
                        },
                    },
                },
            },
            teardown: () => {
                teardownRan = true
                throw new Error("secondary teardown error")
            },
        })
        await withFailure.ready()
        await withFailure.say("!fail")
        await expect(withFailure.shutdown()).rejects.toBeInstanceOf(UnhandledTestFailuresError)
        expect(teardownRan).toBe(true)
        await expect(withFailure.shutdown()).resolves.toBeUndefined()

        // Invalid options do not run teardown
        let invalidTeardownRan = false
        expect(() =>
            createDefaultTestBot({
                events: { unknownEvent: () => undefined } as never,
                teardown: () => {
                    invalidTeardownRan = true
                },
            }),
        ).toThrow(ConfigurationError)
        expect(invalidTeardownRan).toBe(false)
    })

    test("effect createTestBot supports defineBot({ teardown }), TeardownServices, Redacted tokens and Scope/shutdown lifecycle", async () => {
        class PoolTag extends Context.Service<PoolTag, { readonly close: (state: string) => void }>()("TestPoolTag") {}

        const closed: string[] = []
        const defined = defineNativeBot({
            commands: { prefix: "!", commands: { ping: { execute: ({ reply }) => reply("Pong!") } } },
            teardown: (client) =>
                Effect.gen(function* () {
                    const pool = yield* PoolTag
                    pool.close(client.state)
                }),
        })

        // Runs teardown once on Scope close with TeardownServices and accepts Redacted<string> token
        const replies = await unwrap(
            Effect.scoped(
                Effect.gen(function* () {
                    const bot = yield* createNativeTestBot({
                        ...defined,
                        token: Redacted.make("redacted-test-token-value"),
                    })
                    yield* bot.ready()
                    return yield* bot.say("!ping")
                }),
            ).pipe(
                Effect.provideService(PoolTag, {
                    close: (state) => closed.push(state),
                }),
            ),
        )
        expect(replies.map((message) => message.content)).toEqual(["Pong!"])
        expect(closed).toEqual(["Closed"])

        // Explicit shutdown runs teardown once, reports ApplicationError and Scope close does not re-run or re-fail
        let calls = 0
        const teardownCause = { _tag: "PoolCloseError" as const }
        const shutdownExit = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const bot = yield* createNativeTestBot({
                        teardown: () =>
                            Effect.sync(() => {
                                calls += 1
                            }).pipe(Effect.andThen(Effect.fail(teardownCause))),
                    })
                    return yield* Effect.exit(bot.shutdown())
                }),
            ),
        )
        expect(calls).toBe(1)
        expect(Exit.isFailure(shutdownExit)).toBe(true)
        if (Exit.isFailure(shutdownExit)) {
            expect(Cause.squash(shutdownExit.cause)).toMatchObject({
                _tag: "ApplicationError",
                source: "runBot teardown",
                cause: teardownCause,
            })
        }

        // Teardown returning a non-Effect dies with ConfigurationError
        const nonEffectExit = await Effect.runPromiseExit(
            Effect.scoped(
                Effect.gen(function* () {
                    yield* createNativeTestBot({ teardown: (() => "not-an-effect") as never })
                }),
            ),
        )
        expect(Exit.isFailure(nonEffectExit)).toBe(true)
        if (Exit.isFailure(nonEffectExit)) {
            expect(Cause.squash(nonEffectExit.cause)).toMatchObject({
                _tag: "ConfigurationError",
                field: "teardown",
            })
        }

        // createTestClient also accepts Redacted<string> token cleanly
        await unwrap(
            Effect.scoped(
                Effect.gen(function* () {
                    const client = yield* createNativeTestClient({ token: Redacted.make("redacted-client-token") })
                    yield* client.ready()
                }),
            ),
        )
    })

    test("effect createTestBot runs teardown inside its own Scope on both explicit shutdown and Scope exit", async () => {
        class PoolTag extends Context.Service<PoolTag, { readonly record: (step: string) => void }>()(
            "ScopedTeardownPool",
        ) {}

        // Explicit bot.shutdown(): teardown acquireRelease and addFinalizer close BEFORE bot.shutdown() finishes
        const explicitSteps: string[] = []
        await unwrap(
            Effect.scoped(
                Effect.gen(function* () {
                    const bot = yield* createNativeTestBot({
                        teardown: (client) =>
                            Effect.gen(function* () {
                                const pool = yield* PoolTag
                                yield* Effect.acquireRelease(
                                    Effect.sync(() => {
                                        explicitSteps.push("acquire")
                                        return "handle"
                                    }),
                                    (handle) => Effect.sync(() => explicitSteps.push(`release:${handle}`)),
                                )
                                yield* Effect.addFinalizer(() => Effect.sync(() => explicitSteps.push("finalizer")))
                                pool.record(`body:${client.state}`)
                            }),
                    })
                    yield* bot.ready()
                    yield* bot.shutdown()
                    explicitSteps.push("afterShutdown")
                }),
            ).pipe(Effect.provideService(PoolTag, { record: (step) => explicitSteps.push(step) })),
        )
        expect(explicitSteps).toEqual(["acquire", "body:Closed", "finalizer", "release:handle", "afterShutdown"])

        // Implicit Effect.scoped exit: teardown gets a fresh Scope (outer Scope omitted) and closes before exit completes
        const implicitSteps: string[] = []
        await unwrap(
            Effect.scoped(
                Effect.gen(function* () {
                    const bot = yield* createNativeTestBot({
                        teardown: (client) =>
                            Effect.gen(function* () {
                                const pool = yield* PoolTag
                                yield* Effect.acquireRelease(
                                    Effect.sync(() => {
                                        implicitSteps.push("acquire")
                                        return "handle"
                                    }),
                                    (handle) => Effect.sync(() => implicitSteps.push(`release:${handle}`)),
                                )
                                yield* Effect.addFinalizer(() => Effect.sync(() => implicitSteps.push("finalizer")))
                                pool.record(`body:${client.state}`)
                            }),
                    })
                    yield* bot.ready()
                    implicitSteps.push("leavingScope")
                }),
            ).pipe(Effect.provideService(PoolTag, { record: (step) => implicitSteps.push(step) })),
        )
        expect(implicitSteps).toEqual(["leavingScope", "acquire", "body:Closed", "finalizer", "release:handle"])

        // Failing teardown still runs its own Scope finalizers before returning ApplicationError
        const failedSteps: string[] = []
        const cause = { _tag: "ScopedTestTeardownError" as const }
        const failedExit = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const bot = yield* createNativeTestBot({
                        teardown: () =>
                            Effect.gen(function* () {
                                yield* Effect.addFinalizer(() => Effect.sync(() => failedSteps.push("finalizer")))
                                failedSteps.push("beforeFail")
                                return yield* Effect.fail(cause)
                            }),
                    })
                    return yield* Effect.exit(bot.shutdown())
                }),
            ),
        )
        expect(failedSteps).toEqual(["beforeFail", "finalizer"])
        expect(Exit.isFailure(failedExit)).toBe(true)
        if (Exit.isFailure(failedExit)) {
            expect(Cause.squash(failedExit.cause)).toMatchObject({
                _tag: "ApplicationError",
                source: "runBot teardown",
                cause,
            })
        }
    })
})
