import { setImmediate as turn } from "node:timers/promises"
import { Cause, Effect, Exit, Fiber, Scope } from "effect"
import { expect, onTestFinished, test } from "vitest"
import { MessageBuilder, type ConfirmResult } from "../../../src/index.js"
import {
    createTestBot as createDefaultTestBot,
    type Fixtures,
    type TestRequest,
    type TestRequestMatcher,
    type TestResponder,
    type TestResponse,
} from "../../../src/testing.js"
import { createTestBot as createNativeTestBot } from "../../../src/effect-testing.js"
import { modes, type Mode } from "../../support/both-apis.js"
import { sdkClock, type SdkClock } from "../../support/client-clock.js"

/** How one confirm call ended: Its result, its typed failure, or native interruption */
type Outcome = { readonly value: ConfirmResult } | { readonly error: { readonly _tag: string } } | "interrupted"

interface State {
    input: unknown
    options: Record<string, unknown> | undefined
    ended: (outcome: Outcome) => void
}

interface Driver {
    readonly fixtures: Fixtures
    respond(matcher: TestRequestMatcher, response: TestResponse | TestResponder): { next(): Promise<TestRequest> }
    emit(type: string, payload: unknown): Promise<void>
    requests(): readonly TestRequest[]
    failures(): readonly unknown[]
    disconnect(): Promise<void>
    shutdown(): Promise<void>
    confirm(
        channelId: string,
        input: unknown,
        options: Record<string, unknown>,
    ): { readonly outcome: Promise<Outcome>; stop(): void }
}

const native = <A>(exit: Exit.Exit<A, unknown>): Outcome => {
    if (Exit.isSuccess(exit)) return { value: exit.value as ConfirmResult }
    if (Cause.hasInterruptsOnly(exit.cause)) return "interrupted"
    const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail")
    if (failure?._tag !== "Fail") throw Cause.squash(exit.cause)
    return { error: failure.error as { _tag: string } }
}

async function unwrap<A>(effect: Effect.Effect<A, unknown>): Promise<A> {
    const exit = await Effect.runPromiseExit(effect)
    if (Exit.isSuccess(exit)) return exit.value
    throw Cause.squash(exit.cause)
}

async function open(mode: Mode, state: State, options: { readonly ready?: boolean } = {}): Promise<Driver> {
    const shouldConnect = options.ready ?? true
    if (mode === "default") {
        const bot = createDefaultTestBot({
            commands: {
                prefix: "!",
                commands: {
                    ask: {
                        execute: async ({ confirm }) => {
                            const result = await confirm(state.input as never, state.options as never)
                            state.ended(result.isOk() ? { value: result.value } : { error: result.error })
                        },
                    },
                },
            },
        })
        onTestFinished(() => bot.shutdown())
        if (shouldConnect) await bot.ready()
        return {
            fixtures: bot.fixtures,
            respond: (matcher, response) => bot.rest.respond(matcher, response),
            emit: async (type, payload) => bot.emit(type, payload),
            requests: () => bot.requests(),
            failures: () => bot.failures(),
            disconnect: async () => bot.disconnect(),
            shutdown: () => bot.shutdown(),
            confirm: (channelId, input, confirmOptions) => {
                const controller = new AbortController()
                const outcome = Promise.resolve(
                    bot.client.messages.confirm(
                        channelId,
                        input as never,
                        {
                            ...confirmOptions,
                            signal: controller.signal,
                        } as never,
                    ),
                ).then((result): Outcome => (result.isOk() ? { value: result.value } : { error: result.error }))
                return { outcome, stop: () => controller.abort() }
            },
        }
    }
    const scope = Scope.makeUnsafe()
    onTestFinished(() => unwrap(Scope.close(scope, Exit.void)))
    const bot = await unwrap(
        createNativeTestBot({
            commands: {
                prefix: "!",
                commands: {
                    ask: {
                        execute: ({ confirm }) =>
                            Effect.exit(confirm(state.input as never, state.options as never)).pipe(
                                Effect.map((exit) => state.ended(native(exit))),
                            ),
                    },
                },
            },
        }).pipe(Scope.provide(scope)),
    )
    if (shouldConnect) await unwrap(bot.ready())
    return {
        fixtures: bot.fixtures,
        respond: (matcher, response) => {
            const route = bot.rest.respond(matcher, response)
            return { next: () => unwrap(route.next()) }
        },
        emit: (type, payload) => unwrap(bot.emit(type, payload)),
        requests: () => bot.requests(),
        failures: () => bot.failures(),
        disconnect: () => unwrap(bot.disconnect()),
        shutdown: () => unwrap(Scope.close(scope, Exit.void)),
        confirm: (channelId, input, confirmOptions) => {
            const fiber = Effect.runFork(
                bot.client.messages.confirm(channelId, input as never, confirmOptions as never),
            )
            return {
                outcome: Effect.runPromise(Fiber.await(fiber)).then(native),
                stop: () => void Effect.runFork(Fiber.interrupt(fiber)),
            }
        },
    }
}

const newState = (): State => ({ input: "Proceed?", options: undefined, ended: () => undefined })

function nextOutcome(state: State) {
    let settled: Outcome | undefined
    const promise = new Promise<Outcome>((resolve) => {
        state.ended = (outcome) => {
            settled = outcome
            resolve(outcome)
        }
    })
    return { promise, settled: () => settled }
}

const everyone = () => true
const forbidden: TestResponse = { status: 403, body: { code: "MISSING_PERMISSIONS", message: "Forbidden" } }

function confirmServer(driver: Driver, messageId = "900") {
    const { channel, guild } = driver.fixtures.ids
    const botUser = driver.fixtures.botUser()
    const sends = driver.respond(`POST /channels/${channel}/messages`, (request) => ({
        body: driver.fixtures.message({
            id: messageId,
            channel_id: channel,
            guild_id: guild,
            author: botUser,
            content: ((request.body as { content?: string } | undefined)?.content ?? "") || "",
        }),
    }))
    const reactions = driver.respond(
        ({ method, path }) =>
            (method === "PUT" || method === "DELETE") && path.includes(`/messages/${messageId}/reactions/`),
        { status: 204 },
    )
    const react = (emoji: { readonly name: string; readonly id?: string }, userId = "30") =>
        driver.emit("MESSAGE_REACTION_ADD", {
            channel_id: channel,
            message_id: messageId,
            guild_id: guild,
            user_id: userId,
            emoji,
        })
    return { id: messageId, channel, guild, botId: botUser.id, sends, reactions, react }
}

function answerReactions(driver: Driver, messageId: string, respond: TestResponder) {
    return driver.respond(
        ({ method, path }) =>
            (method === "PUT" || method === "DELETE") && path.includes(`/messages/${messageId}/reactions/`),
        respond,
    )
}

function reactionRequests(driver: Driver, messageId: string): string[] {
    const marker = `/messages/${messageId}/reactions/`
    return driver
        .requests()
        .filter((request) => request.path.includes(marker))
        .map(
            (request) =>
                `${request.method} ${request.path.split(marker)[1]!.split("/").map(decodeURIComponent).join(" ")}`,
        )
}

async function requestsSettled(clock: SdkClock) {
    await turn()
    await clock.advance(0)
    await turn()
}

test.each(modes)(
    "%s confirm approves or cancels on first allowed reaction, ignores others and removes both bot reactions",
    async (mode) => {
        const clock = sdkClock()
        const driver = await open(mode, newState())
        const server = confirmServer(driver, "901")

        const approved = driver.confirm(server.channel, "Delete draft?", { users: ["30"] })
        expect((await server.sends.next()).body).toMatchObject({ content: "Delete draft?" })
        await server.reactions.next()
        await server.reactions.next()
        await requestsSettled(clock)

        // Bot's own reactions, other users and unrelated emoji are ignored
        await server.react({ name: "✅" }, server.botId)
        await server.react({ name: "✅" }, "31")
        await server.react({ name: "🔥" }, "30")
        await server.react({ name: "✅" }, "30")

        const approvedOutcome = await approved.outcome
        expect(approvedOutcome).toMatchObject({
            value: {
                confirmed: true,
                reason: "confirmed",
                userId: "30",
                message: { id: "901", channelId: server.channel },
            },
        })
        expect(Object.isFrozen((approvedOutcome as { value: ConfirmResult }).value)).toBe(true)
        expect(reactionRequests(driver, "901")).toEqual(["PUT ✅ @me", "PUT ❌ @me", "DELETE ✅ @me", "DELETE ❌ @me"])

        // Cancel path with a MessageBuilder prompt and function predicate users
        const cancelServer = confirmServer(driver, "902")
        const cancelled = driver.confirm(cancelServer.channel, new MessageBuilder().content("Confirm reset?"), {
            users: everyone,
        })
        expect((await cancelServer.sends.next()).body).toMatchObject({ content: "Confirm reset?" })
        await cancelServer.reactions.next()
        await cancelServer.reactions.next()
        await requestsSettled(clock)

        await cancelServer.react({ name: "❌" }, "44")
        expect(await cancelled.outcome).toMatchObject({
            value: {
                confirmed: false,
                reason: "cancelled",
                userId: "44",
                message: { id: "902", channelId: cancelServer.channel },
            },
        })
        expect(reactionRequests(driver, "902")).toEqual(["PUT ✅ @me", "PUT ❌ @me", "DELETE ✅ @me", "DELETE ❌ @me"])
    },
)

test.each(modes)("%s confirm times out with null userId and removes both bot reactions", async (mode) => {
    const clock = sdkClock()
    const driver = await open(mode, newState())
    const server = confirmServer(driver, "903")

    const pending = driver.confirm(server.channel, { content: "Continue?" }, { users: ["30"], timeoutMs: 250 })
    await server.sends.next()
    await server.reactions.next()
    await server.reactions.next()
    await requestsSettled(clock)

    await clock.advance(250)
    expect(await pending.outcome).toMatchObject({
        value: {
            confirmed: false,
            reason: "timeout",
            userId: null,
            message: { id: "903" },
        },
    })
    expect(reactionRequests(driver, "903")).toEqual(["PUT ✅ @me", "PUT ❌ @me", "DELETE ✅ @me", "DELETE ❌ @me"])
})

test.each(modes)(
    "%s confirm supports custom Unicode and custom-ID emoji, matching renamed custom emoji by ID",
    async (mode) => {
        const clock = sdkClock()
        const driver = await open(mode, newState())
        const server = confirmServer(driver, "904")

        const pending = driver.confirm(server.channel, "Ship release?", {
            users: ["30"],
            approveEmoji: "<:yes:701>",
            cancelEmoji: "🚫",
        })
        await server.sends.next()
        await server.reactions.next()
        await server.reactions.next()
        await requestsSettled(clock)

        // Custom emoji match by ID even when Fluxer reports a new name
        await server.react({ name: "yes_renamed", id: "701" }, "30")
        expect(await pending.outcome).toMatchObject({
            value: { confirmed: true, reason: "confirmed", userId: "30" },
        })
        expect(reactionRequests(driver, "904")).toEqual([
            "PUT yes:701 @me",
            "PUT 🚫 @me",
            "DELETE yes:701 @me",
            "DELETE 🚫 @me",
        ])
    },
)

test.each(modes)("%s confirm adds the given emoji spelling and accepts either one from a user", async (mode) => {
    const clock = sdkClock()
    const driver = await open(mode, newState())
    const server = confirmServer(driver, "905")
    const pending = driver.confirm(server.channel, "Keep it?", {
        users: ["30"],
        approveEmoji: "\u2764\ufe0f",
        cancelEmoji: "\u2716\ufe0f",
    })
    await server.sends.next()
    await server.reactions.next()
    await server.reactions.next()
    await requestsSettled(clock)
    await server.react({ name: "\u2764" }, "30")
    expect(await pending.outcome).toMatchObject({ value: { confirmed: true, userId: "30" } })
    // Fails on the old code: The bot added and removed the spellings without U+FE0F
    expect(reactionRequests(driver, "905")).toEqual([
        "PUT \u2764\ufe0f @me",
        "PUT \u2716\ufe0f @me",
        "DELETE \u2764\ufe0f @me",
        "DELETE \u2716\ufe0f @me",
    ])
})

test.each(modes)(
    "%s confirm cleans up on cancellation, addReaction failure, removal failure and filter failure",
    async (mode) => {
        const clock = sdkClock()
        const driver = await open(mode, newState())

        // Cancellation stops listening, removes both reactions and settles as CancelledError / interrupted
        const cancelledServer = confirmServer(driver, "910")
        const cancelled = driver.confirm(cancelledServer.channel, "Wait?", { users: everyone })
        await cancelledServer.sends.next()
        await cancelledServer.reactions.next()
        await cancelledServer.reactions.next()
        await requestsSettled(clock)
        cancelled.stop()
        const cancelOutcome = await cancelled.outcome
        if (mode === "default") expect(cancelOutcome).toMatchObject({ error: { _tag: "CancelledError" } })
        else expect(cancelOutcome).toBe("interrupted")
        expect(reactionRequests(driver, "910")).toEqual(["PUT ✅ @me", "PUT ❌ @me", "DELETE ✅ @me", "DELETE ❌ @me"])

        // Rejected addReaction ends with that error and still removes both bot reactions
        const addFailServer = confirmServer(driver, "911")
        answerReactions(driver, "911", (request) => (request.method === "PUT" ? forbidden : { status: 204 }))
        const addFail = await driver.confirm(addFailServer.channel, "Proceed?", { users: everyone }).outcome
        expect(addFail).toEqual({ error: expect.objectContaining({ _tag: "MessageOperationError", status: 403 }) })
        expect(reactionRequests(driver, "911")).toEqual(["PUT ✅ @me", "DELETE ✅ @me", "DELETE ❌ @me"])
        await requestsSettled(clock)

        // Removal failure after normal end returns the removal error and still attempts both removals
        const removeFailServer = confirmServer(driver, "912")
        const removeAnswers = answerReactions(driver, "912", (request) =>
            request.method === "DELETE" ? forbidden : { status: 204 },
        )
        const removeFail = driver.confirm(removeFailServer.channel, "Proceed?", { users: everyone, timeoutMs: 100 })
        await removeAnswers.next()
        await removeAnswers.next()
        await requestsSettled(clock)
        await clock.advance(100)
        expect(await removeFail.outcome).toEqual({
            error: expect.objectContaining({ _tag: "MessageOperationError", status: 403 }),
        })
        expect(reactionRequests(driver, "912")).toEqual(["PUT ✅ @me", "PUT ❌ @me", "DELETE ✅ @me", "DELETE ❌ @me"])

        // Filter error wins over a subsequent removal failure and reports the filter failure
        const filterFailServer = confirmServer(driver, "913")
        const filterAnswers = answerReactions(driver, "913", (request) =>
            request.method === "DELETE" ? forbidden : { status: 204 },
        )
        const filterFail = driver.confirm(filterFailServer.channel, "Proceed?", {
            users: () => {
                throw new Error("filter boom")
            },
        })
        await filterAnswers.next()
        await filterAnswers.next()
        await requestsSettled(clock)
        await filterFailServer.react({ name: "✅" }, "30")
        expect(await filterFail.outcome).toEqual({
            error: expect.objectContaining({ _tag: "CollectorError", reason: "filter" }),
        })
        expect(reactionRequests(driver, "913")).toEqual(["PUT ✅ @me", "PUT ❌ @me", "DELETE ✅ @me", "DELETE ❌ @me"])
        expect(driver.failures()).toHaveLength(1)
    },
)

test.each(modes)(
    "%s confirm stops stalled reaction setup when timeout or an allowed reaction ends collection",
    async (mode) => {
        const clock = sdkClock()
        const driver = await open(mode, newState())

        // Timeout interrupts a stalled PUT addReaction at timeoutMs instead of waiting on setup
        const timeoutServer = confirmServer(driver, "914")
        const timeoutReactions = answerReactions(driver, "914", (request) =>
            request.method === "PUT" ? new Promise(() => undefined) : { status: 204 },
        )
        const timedOut = driver.confirm(timeoutServer.channel, "Wait?", { users: ["30"], timeoutMs: 30 })
        await timeoutServer.sends.next()
        await timeoutReactions.next()
        await requestsSettled(clock)

        await clock.advance(30)
        expect(await timedOut.outcome).toMatchObject({
            value: { confirmed: false, reason: "timeout", userId: null, message: { id: "914" } },
        })
        expect(reactionRequests(driver, "914")).toEqual(["PUT ✅ @me", "DELETE ✅ @me", "DELETE ❌ @me"])

        // An allowed reaction interrupts a stalled second PUT addReaction immediately
        const fastServer = confirmServer(driver, "915")
        let putCount = 0
        const fastReactions = answerReactions(driver, "915", (request) => {
            if (request.method === "PUT") {
                putCount++
                return putCount === 1 ? { status: 204 } : new Promise(() => undefined)
            }
            return { status: 204 }
        })
        const fastConfirm = driver.confirm(fastServer.channel, "Fast?", { users: ["30"], timeoutMs: 5_000 })
        await fastServer.sends.next()
        await fastReactions.next()
        await fastReactions.next()
        await requestsSettled(clock)

        await fastServer.react({ name: "✅" }, "30")
        expect(await fastConfirm.outcome).toMatchObject({
            value: { confirmed: true, reason: "confirmed", userId: "30", message: { id: "915" } },
        })
        expect(reactionRequests(driver, "915")).toEqual(["PUT ✅ @me", "PUT ❌ @me", "DELETE ✅ @me", "DELETE ❌ @me"])
    },
)

test.each(modes)(
    "%s confirm rejects invalid options and disconnected or closed clients before sending any prompt",
    async (mode) => {
        const driver = await open(mode, newState())
        const { channel } = driver.fixtures.ids
        const invalid: [string, Record<string, unknown>, string][] = [
            ["missing users", {}, "users"],
            ["non-array users string", { users: "30" }, "users"],
            ["non-decimal user ID", { users: ["abc"] }, "users"],
            ["unsupported option", { users: everyone, idleMs: 100 }, "confirmOptions"],
            ["zero timeout", { users: everyone, timeoutMs: 0 }, "timeoutMs"],
            ["overflow timeout", { users: everyone, timeoutMs: 2_147_483_648 }, "timeoutMs"],
            ["invalid approveEmoji", { users: everyone, approveEmoji: ":bad:" }, "approveEmoji"],
            ["null approveEmoji", { users: everyone, approveEmoji: null }, "approveEmoji"],
            ["invalid cancelEmoji", { users: everyone, cancelEmoji: "" }, "cancelEmoji"],
            ["null cancelEmoji", { users: everyone, cancelEmoji: null }, "cancelEmoji"],
            ["identical Unicode emojis", { users: everyone, approveEmoji: "👍", cancelEmoji: " 👍 " }, "cancelEmoji"],
            [
                "one emoji in two spellings",
                { users: everyone, approveEmoji: "\u2764\ufe0f", cancelEmoji: "\u2764" },
                "cancelEmoji",
            ],
            [
                "identical custom emoji IDs with different names",
                { users: everyone, approveEmoji: "<:a:555>", cancelEmoji: { name: "b", id: "555" } },
                "cancelEmoji",
            ],
        ]
        for (const [label, options, field] of invalid)
            expect(await driver.confirm(channel, "Prompt", options).outcome, label).toEqual({
                error: expect.objectContaining({ _tag: "ConfigurationError", field }),
            })
        expect(driver.requests()).toEqual([])

        // Disconnected client fails before sending any prompt
        const disconnected = await open(mode, newState(), { ready: false })
        expect(await disconnected.confirm(channel, "Prompt", { users: everyone }).outcome).toEqual({
            error: expect.objectContaining({ _tag: "CollectorError", reason: "notConnected" }),
        })
        expect(disconnected.requests()).toEqual([])

        // Closed client fails with ClientClosedError before sending any prompt
        await driver.shutdown()
        expect(await driver.confirm(channel, "Prompt", { users: everyone }).outcome).toEqual({
            error: expect.objectContaining({ _tag: "ClientClosedError" }),
        })
    },
)

test.each(modes)("%s command context confirm defaults users to the command author", async (mode) => {
    const clock = sdkClock()
    const state = newState()
    const driver = await open(mode, state)
    const server = confirmServer(driver, "920")
    const outcome = nextOutcome(state)

    await driver.emit(
        "MESSAGE_CREATE",
        driver.fixtures.message({
            id: "800",
            channel_id: server.channel,
            guild_id: server.guild,
            content: "!ask",
            author: driver.fixtures.user({ id: "30" }),
        }),
    )
    expect((await server.sends.next()).body).toMatchObject({ content: "Proceed?" })
    await server.reactions.next()
    await server.reactions.next()
    await requestsSettled(clock)

    // Another user cannot confirm the author's prompt
    await server.react({ name: "✅" }, "31")
    await requestsSettled(clock)
    expect(outcome.settled()).toBeUndefined()

    // Author confirms and both bot reactions are cleaned up
    await server.react({ name: "✅" }, "30")
    expect(await outcome.promise).toMatchObject({
        value: { confirmed: true, reason: "confirmed", userId: "30", message: { id: "920" } },
    })
    expect(reactionRequests(driver, "920")).toEqual(["PUT ✅ @me", "PUT ❌ @me", "DELETE ✅ @me", "DELETE ❌ @me"])
})
