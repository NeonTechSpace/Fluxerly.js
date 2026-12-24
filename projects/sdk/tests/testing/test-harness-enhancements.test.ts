import { describe, expect, test } from "vitest"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Ref from "effect/Ref"
import * as TestClock from "effect/testing/TestClock"
import { okAsync } from "neverthrow"
import { createClient as createDefaultClient, defineBot as defineDefaultBot } from "../../src/index.js"
import { createClient as createNativeClient, defineBot as defineNativeBot } from "../../src/effect.js"
import {
    createDryRunTransport,
    createFixtures,
    createTestBot as createDefaultTestBot,
    createTestClient as createDefaultTestClient,
    TestTimeoutError,
} from "../../src/testing.js"
import {
    createDryRunTransport as createEffectDryRunTransport,
    createTestClient as createNativeTestClient,
    runTestBot,
    TestTimeoutError as EffectTestTimeoutError,
    UnhandledTestFailuresError,
} from "../../src/effect-testing.js"
import { ClientClosedError } from "../../src/errors.js"
import { hostedDiscoveryDocument, hostedDiscoveryUrl } from "../../src/internal/testing/discovery.js"
import { TestHttp } from "../../src/internal/testing/http.js"

class GreetingService extends Context.Service<GreetingService, { readonly prefix: string }>()("test/GreetingService") {}

describe("createTestBot typed setup state wiring", () => {
    test("default createTestBot passes setup state to events, commands and teardown (plain and defineBot)", async () => {
        const tornDown: { readonly tag: string; readonly count: number }[] = []
        const bot = defineDefaultBot({
            setup: () => okAsync({ tag: "alpha", seen: [] as string[] }),
            events: {
                messageCreate: ({ message, state }) => {
                    state.seen.push(message.content)
                },
            },
            commands: {
                prefix: "!",
                commands: {
                    info: {
                        execute: ({ reply, state }) => reply(`${state.tag}:${state.seen.length}`),
                    },
                },
            },
            teardown: (_client, state) => {
                if (state) tornDown.push({ tag: state.tag, count: state.seen.length })
            },
        })

        const testBot = createDefaultTestBot(bot)
        await testBot.ready()
        const [reply] = await testBot.say("!info")
        expect(reply?.content).toMatch(/^alpha:[01]$/)
        await testBot.shutdown()
        expect(tornDown).toEqual([{ tag: "alpha", count: 1 }])
    })

    test("native Effect createTestBot passes setup state to events, commands and teardown", async () => {
        const tornDown: string[] = []
        const bot = defineNativeBot({
            setup: () => Effect.succeed({ label: "native-state", log: [] as string[] }),
            events: {
                messageCreate: ({ message, state }) =>
                    Effect.sync(() => {
                        state.log.push(message.content)
                    }),
            },
            commands: {
                prefix: "!",
                commands: {
                    label: {
                        execute: ({ reply, state }) => reply(state.label),
                    },
                },
            },
            teardown: (_client, state) =>
                Effect.sync(() => {
                    if (state) tornDown.push(`${state.label}:${state.log.join(",")}`)
                }),
        })

        const replies = await runTestBot(bot, (testBot) => testBot.say("!label"))
        expect(replies.map((m) => m.content)).toEqual(["native-state"])
        expect(tornDown).toEqual(["native-state:!label"])
    })
})

describe("Effect-native responders for rest.respond, rest.respondOnce and gateway.onCommand", () => {
    test("supports Effect-returning handlers using provided Effect services and Ref", async () => {
        const result = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const calls = yield* Ref.make(0)
                    const test = yield* createNativeTestClient()
                    test.rest.respond("GET /users/@me", () =>
                        Effect.gen(function* () {
                            const service = yield* GreetingService
                            const count = yield* Ref.updateAndGet(calls, (n) => n + 1)
                            return {
                                status: 200,
                                body: test.fixtures.botUser({ username: `${service.prefix}-${count}` }),
                            }
                        }),
                    )
                    test.rest.respondOnce("POST /channels/:id/messages", (request) =>
                        Effect.gen(function* () {
                            const service = yield* GreetingService
                            const body = request.body as { content?: string }
                            return {
                                status: 200,
                                body: test.fixtures.message({ content: `${service.prefix}:${body.content}` }),
                            }
                        }),
                    )
                    test.gateway.onCommand(15, (command, controls) =>
                        Effect.gen(function* () {
                            yield* Ref.update(calls, (n) => n + 10)
                            const data = command.d as { guild_ids?: readonly string[]; nonce?: string }
                            controls.emit("GUILD_COUNTS_UPDATE", {
                                counts: (data.guild_ids ?? []).map((guild_id) => ({
                                    guild_id,
                                    member_count: 42,
                                    online_count: 7,
                                })),
                                ...(data.nonce ? { nonce: data.nonce } : {}),
                            })
                        }),
                    )
                    yield* test.ready()
                    const me = yield* test.client.users.fetchSelf()
                    const sent = yield* test.client.messages.send(test.fixtures.ids.channel, "hello")
                    const counts = yield* test.client.guilds.fetchCounts([test.fixtures.ids.guild])
                    const totalCalls = yield* Ref.get(calls)
                    return { username: me.username, content: sent.content, counts: counts.counts, totalCalls }
                }),
            ).pipe(Effect.provide(Layer.succeed(GreetingService, { prefix: "svc" }))),
        )
        expect(result.username).toBe("svc-1")
        expect(result.content).toBe("svc:hello")
        expect(result.counts[0]?.memberCount).toBe(42)
        expect(result.totalCalls).toBe(11)
    })
})

describe("rest.hold request gate", () => {
    test.each(["release", "reject"] as const)(
        "shutdown rejects an unmatched request after early %s",
        async (answer) => {
            await using test = createDefaultTestClient()
            const gate = test.rest.hold("GET /users/@me")
            gate[answer]()
            await test.shutdown()
            // A completed shutdown must already have settled the request, without waiting for a test timeout
            await expect(Promise.race([gate.request, "still pending"])).rejects.toBeInstanceOf(ClientClosedError)
        },
    )

    test("an early rejection reaches the next matching request without a responder failure", async () => {
        await using test = createDefaultTestClient()
        await test.ready()
        const gate = test.rest.hold("POST /channels/:id/messages")
        gate.reject(new Error("simulated disconnect"))
        const result = await test.client.messages.send(test.fixtures.ids.channel, "rejected")
        expect(result.isErr()).toBe(true)
        expect(await gate.request).toMatchObject({ method: "POST", body: { content: "rejected" } })
        expect(test.failures()).toEqual([])
        expect((await test.client.messages.send(test.fixtures.ids.channel, "next")).isOk()).toBe(true)
    })

    test("transport shutdown rejects an unanswered hold without losing the intercepted request", async () => {
        // No client AbortSignal here, so cancellation cannot hide a missing shutdown rejection
        const fixtures = createFixtures()
        const records: unknown[] = []
        const http = new TestHttp((record) => records.push(record), { fixtures, author: fixtures.botUser() })
        const gate = http.hold("GET /users/@me")
        const pending = http.fetch(`${hostedDiscoveryDocument.endpoints.api_public}/v1/users/@me`, {})
        const captured = await gate.request
        http.close()
        await expect(pending).rejects.toBeInstanceOf(ClientClosedError)
        expect(await gate.request).toBe(captured)
        expect(records).toEqual([])
    })

    test("default rest.hold suspends, releases, rejects and cleans up on shutdown", async () => {
        await using test = createDefaultTestClient()
        await test.ready()

        const gate = test.rest.hold("POST /channels/:id/messages")
        const pending = test.client.messages.send(test.fixtures.ids.channel, "held")
        const intercepted = await gate.request
        expect(intercepted.method).toBe("POST")
        expect((intercepted.body as { content?: string }).content).toBe("held")

        gate.remove() // After a match, removal must leave the pending response intact
        gate.release({
            status: 200,
            body: test.fixtures.message({ id: "777", content: "released" }),
        })
        const sent = await pending
        expect(sent.isOk() && sent.value.id).toBe("777")

        const rejectGate = test.rest.hold("DELETE /channels/:id/messages/:msg")
        const failing = test.client.messages.delete({ channelId: test.fixtures.ids.channel, id: "777" })
        await rejectGate.request
        rejectGate.reject(new Error("simulated disconnect"))
        const failed = await failing
        expect(failed.isErr()).toBe(true)
        // Intentional hold.reject must not log testing.responderFailed or pollute failures()
        expect(test.failures()).toEqual([])
        expect(test.logs().filter((record) => record.code === "testing.responderFailed")).toEqual([])

        // Shutdown rejects an unmatched hold cleanly with ClientClosedError
        const unmatched = test.rest.hold("GET /users/@me")
        await test.shutdown()
        await expect(unmatched.request).rejects.toBeInstanceOf(ClientClosedError)
    })

    test("Effect rest.hold suspends and releases inside Effect fibers", async () => {
        const messageId = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const test = yield* createNativeTestClient()
                    yield* test.ready()
                    const gate = test.rest.hold("POST /channels/:id/messages")
                    const sendFiber = yield* Effect.forkScoped(
                        test.client.messages.send(test.fixtures.ids.channel, "gated"),
                    )
                    const req = yield* gate.request
                    expect((req.body as { content?: string }).content).toBe("gated")
                    gate.release({
                        status: 200,
                        body: test.fixtures.message({ id: "888", content: "gated" }),
                    })
                    const sent = yield* Fiber.join(sendFiber)
                    return sent.id
                }),
            ),
        )
        expect(messageId).toBe("888")
    })
})

describe("waitForHandled", () => {
    test("default waitForHandled waits until async event handlers finish, supports filter and times out cleanly", async () => {
        await using test = createDefaultTestClient()
        let finished = false
        test.client.on("messageCreate", async (message) => {
            if (message.content === "trigger") {
                await new Promise((resolve) => setTimeout(resolve, 25))
                finished = true
            }
        })
        await test.ready()

        const handled = test.waitForHandled("messageCreate", {
            filter: (message) => message.content === "trigger",
            timeoutMs: 1_000,
        })
        test.emit("MESSAGE_CREATE", test.fixtures.message({ content: "ignored" }))
        test.emit("MESSAGE_CREATE", test.fixtures.message({ content: "trigger" }))
        const matched = await handled
        expect(matched.content).toBe("trigger")
        expect(finished).toBe(true)

        await expect(test.waitForHandled("messageCreate", { timeoutMs: 20 })).rejects.toMatchObject({
            name: "TestTimeoutError",
            wait: "waitForHandled",
        })
        expect(await test.waitForHandled("messageCreate", { timeoutMs: 20 }).catch((error) => error)).toBeInstanceOf(
            TestTimeoutError,
        )
    })

    test("Effect waitForHandled waits for handler completion and bounds timeout on real timers under TestClock", async () => {
        const outcome = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const done = yield* Ref.make(false)
                    const test = yield* createNativeTestClient()
                    yield* test.client.on("messageCreate", (message) =>
                        message.content === "go"
                            ? Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 20))).pipe(
                                  Effect.andThen(Ref.set(done, true)),
                              )
                            : Effect.void,
                    )
                    yield* test.ready()
                    const waiter = yield* Effect.forkScoped(
                        test.waitForHandled("messageCreate", {
                            filter: (message) => message.content === "go",
                            timeoutMs: 1_000,
                        }),
                    )
                    yield* Effect.yieldNow
                    yield* test.emit("MESSAGE_CREATE", test.fixtures.message({ content: "go" }))
                    const msg = yield* Fiber.join(waiter)
                    const completed = yield* Ref.get(done)

                    // Only the executed wait spends its deadline. Leave the other one registered
                    // through the timeout, then finish the delivery before starting its clock
                    const unstarted = test.waitForHandled("messageCreate", { timeoutMs: 20 })
                    const timedOut = yield* Effect.exit(test.waitForHandled("messageCreate", { timeoutMs: 20 }))
                    yield* test.emit("MESSAGE_CREATE", test.fixtures.message({ content: "later" }))
                    yield* test.idle()
                    expect((yield* unstarted).content).toBe("later")
                    return { content: msg.content, completed, timedOut }
                }),
            ).pipe(Effect.provide(TestClock.layer())),
        )
        expect(outcome.content).toBe("go")
        expect(outcome.completed).toBe(true)
        expect(Exit.isFailure(outcome.timedOut)).toBe(true)
        if (Exit.isFailure(outcome.timedOut)) {
            const fail = outcome.timedOut.cause.reasons.find((reason) => reason._tag === "Fail")
            expect(fail?._tag === "Fail" && fail.error).toBeInstanceOf(EffectTestTimeoutError)
            expect(fail?._tag === "Fail" && (fail.error as EffectTestTimeoutError).wait).toBe("waitForHandled")
        }
    })

    test("Effect waitForHandled registers eagerly without forkScoped or yieldNow, supports re-execution and releases unused waiters cleanly", async () => {
        const result = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const seen: string[] = []
                    const test = yield* createNativeTestClient()
                    yield* test.client.on("messageCreate", (message) =>
                        Effect.yieldNow.pipe(
                            Effect.andThen(
                                Effect.sync(() => {
                                    seen.push(message.content)
                                }),
                            ),
                        ),
                    )
                    yield* test.ready()

                    // Deliver the matching event before the first execution to prove eager registration
                    const wait = test.waitForHandled("messageCreate", {
                        filter: (message) => message.content.startsWith("hit:"),
                        timeoutMs: 1_000,
                    })
                    yield* test.emit("MESSAGE_CREATE", test.fixtures.message({ content: "miss" }))
                    yield* test.emit("MESSAGE_CREATE", test.fixtures.message({ content: "hit:1" }))
                    yield* test.idle()
                    const first = yield* wait
                    const seenAfterFirst = [...seen]

                    // Re-executing the same wait Effect subscribes fresh for a subsequent event
                    const secondFiber = yield* Effect.forkScoped(wait)
                    yield* Effect.yieldNow
                    yield* test.emit("MESSAGE_CREATE", test.fixtures.message({ content: "hit:2" }))
                    const second = yield* Fiber.join(secondFiber)

                    // Pattern 2: forkScoped without Effect.yieldNow still captures the emitted event
                    const forkedFiber = yield* Effect.forkScoped(
                        test.waitForHandled("messageCreate", {
                            filter: (message) => message.content === "hit:3",
                            timeoutMs: 1_000,
                        }),
                    )
                    yield* test.emit("MESSAGE_CREATE", test.fixtures.message({ content: "hit:3" }))
                    const third = yield* Fiber.join(forkedFiber)

                    // Unused waiter never executed is cleaned up automatically on scope close with zero leak
                    void test.waitForHandled("messageCreate", { timeoutMs: 50 })

                    return {
                        first: first.content,
                        seenAfterFirst,
                        second: second.content,
                        third: third.content,
                        failures: test.failures(),
                    }
                }),
            ),
        )
        expect(result.first).toBe("hit:1")
        expect(result.seenAfterFirst).toContain("hit:1")
        expect(result.second).toBe("hit:2")
        expect(result.third).toBe("hit:3")
        expect(result.failures).toEqual([])
    })
})

describe("runTestBot helper", () => {
    test("runs scoped Effect bot with layer, world override, ready toggle and unwraps failures", async () => {
        const bot = defineNativeBot({
            commands: {
                prefix: "!",
                commands: {
                    greet: {
                        execute: ({ reply }) =>
                            Effect.gen(function* () {
                                const svc = yield* GreetingService
                                yield* reply(`${svc.prefix} world`)
                            }),
                    },
                    boom: {
                        execute: () => Effect.fail(new Error("command exploded")),
                    },
                },
            },
        })

        const reply = await runTestBot(
            bot,
            (testBot) =>
                Effect.gen(function* () {
                    const [msg] = yield* testBot.say("!greet", { persona: "moderator" })
                    return msg?.content
                }),
            {
                layer: Layer.succeed(GreetingService, { prefix: "Hello" }),
                world: true,
            },
        )
        expect(reply).toBe("Hello world")

        // ready: false lets the test inspect state before connecting
        const stateBeforeReady = await runTestBot(bot, (testBot) => Effect.succeed(testBot.client.state), {
            layer: Layer.succeed(GreetingService, { prefix: "Hi" }),
            ready: false,
        })
        expect(stateBeforeReady).toBe("Disconnected")

        // Unhandled command failures reject the Promise with UnhandledTestFailuresError on scope close
        await expect(
            runTestBot(bot, (testBot) => testBot.say("!boom"), {
                layer: Layer.succeed(GreetingService, { prefix: "Hi" }),
            }),
        ).rejects.toBeInstanceOf(UnhandledTestFailuresError)
    })
})

describe("replay deterministic gateway tapes", () => {
    test("default replay advances ManualClock across delayMs and atMs and skips ignored events when requested", async () => {
        await using test = createDefaultTestClient({ clock: "manual" })
        const timeline: string[] = []
        test.client.on("messageCreate", (message) => {
            timeline.push(`msg:${message.content}`)
        })
        test.client.schedule(
            () => {
                timeline.push("tick")
            },
            { delayMs: 5_000 },
        )
        await test.ready()

        await test.replay(
            [
                { event: "MESSAGE_CREATE", payload: test.fixtures.message({ content: "first" }) },
                {
                    type: "TYPING_START",
                    payload: { channel_id: test.fixtures.ids.channel, user_id: test.fixtures.ids.user, timestamp: 1 },
                },
                { t: "MESSAGE_CREATE", d: test.fixtures.message({ content: "second" }), delayMs: 6_000 },
                { event: "MESSAGE_CREATE", payload: test.fixtures.message({ content: "third" }), atMs: 10_000 },
            ],
            { skipIgnored: true },
        )
        expect(timeline).toEqual(["msg:first", "tick", "msg:second", "msg:third"])
        expect(test.failures()).toEqual([])
    })

    test("Effect replay advances TestClock deterministically across intervalMs", async () => {
        const timeline = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const events: string[] = []
                    const test = yield* createNativeTestClient()
                    yield* test.client.on("messageCreate", (message) =>
                        Effect.sync(() => {
                            events.push(message.content)
                        }),
                    )
                    yield* test.client.schedule(
                        Effect.sync(() => {
                            events.push("scheduled")
                        }),
                        { delayMs: 2_500 },
                    )
                    yield* test.ready()
                    yield* test.replay(
                        [
                            { event: "MESSAGE_CREATE", payload: test.fixtures.message({ content: "a" }) },
                            { event: "MESSAGE_CREATE", payload: test.fixtures.message({ content: "b" }) },
                        ],
                        { intervalMs: 3_000 },
                    )
                    return events
                }),
            ).pipe(Effect.provide(TestClock.layer())),
        )
        expect(timeline).toEqual(["a", "scheduled", "b"])
    })
})

describe("createDryRunTransport", () => {
    test("forwards GET/HEAD to base transport and intercepts all writes into writes() on both default and Effect clients", async () => {
        const forwarded: { readonly method: string; readonly url: string }[] = []
        const botUser = createDefaultTestClient().fixtures.botUser({ username: "dry-bot" })
        const baseFetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
            const method = (init.method ?? "GET").toUpperCase()
            forwarded.push({ method, url })
            if (url === hostedDiscoveryUrl) return Response.json(hostedDiscoveryDocument)
            if (url.endsWith("/users/@me")) return Response.json(botUser)
            return Response.json({ code: "NOT_FOUND", message: "not found" }, { status: 404 })
        }

        const observed: string[] = []
        const dryRun = createDryRunTransport(
            { fetch: baseFetch },
            {
                author: botUser,
                onWrite: (req) => observed.push(`${req.method} ${req.path}`),
            },
        )
        // Strict transport key compatibility: passing dryRun directly works without throwing ConfigurationError
        const client = createDefaultClient({ token: "secret-token-value", transport: dryRun })
        try {
            const me = await client.users.fetchSelf()
            expect(me.isOk() && me.value.username).toBe("dry-bot")

            const sent = await client.messages.send("100000000000000001", "never sent live")
            expect(sent.isOk() && sent.value.content).toBe("never sent live")

            const deleted = await client.messages.delete({
                channelId: "100000000000000001",
                id: "100000000000000002",
            })
            expect(deleted.isOk()).toBe(true)

            // Zero write methods ever reached baseFetch
            expect(forwarded.every((entry) => entry.method === "GET" || entry.method === "HEAD")).toBe(true)
            expect(observed).toEqual([
                "POST /channels/100000000000000001/messages",
                "DELETE /channels/100000000000000001/messages/100000000000000002",
            ])
            expect(dryRun.writes()).toHaveLength(2)
            expect(dryRun.writes()[0]?.headers).not.toHaveProperty("authorization")

            dryRun.clearWrites()
            expect(dryRun.writes()).toEqual([])
        } finally {
            await client.shutdown()
        }

        // Works with Effect client too via re-export
        const effectDryRun = createEffectDryRunTransport({ fetch: baseFetch })
        const effectSent = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const native = yield* createNativeClient({ token: "secret-token", transport: effectDryRun })
                    return yield* native.messages.send("100000000000000001", "effect dry run")
                }),
            ),
        )
        expect(effectSent.content).toBe("effect dry run")
        expect(effectDryRun.writes()).toHaveLength(1)
    })

    test("raw message colors stay in recorded writes and become numbers in synthetic replies", async () => {
        const transport = createDryRunTransport({ fetch: async () => Response.json(hostedDiscoveryDocument) })
        const client = createDefaultClient({ token: "secret-token", transport })
        const params = { channel_id: "100" }
        const send = (color: string) =>
            client.rest.call("POST /channels/{channel_id}/messages", { params, body: { embeds: [{ color }] } })
        try {
            const rejected = await send("12abc")
            expect(rejected.isErr() && rejected.error).toMatchObject({ status: 400 })
            const sent = await send(" +00042 ")
            expect(sent.isOk() && sent.value.body.embeds?.[0]?.color).toBe(42)
            expect(transport.writes()[1]?.body).toMatchObject({ embeds: [{ color: " +00042 " }] })
        } finally {
            await client.shutdown()
        }
    })
})

describe("zstd-stream compatibility under Effect TestClock", () => {
    test("handles gateway compress zstd-stream under TestClock without heartbeat timeout or threadpool deadlock", async () => {
        const result = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const test = yield* createNativeTestClient({
                        gateway: { compress: "zstd-stream" },
                        heartbeatIntervalMs: 40_000,
                    })
                    yield* test.ready()
                    yield* TestClock.adjust("100 seconds")
                    yield* test.idle()
                    return {
                        resumes: test.counters().resumes,
                        opcodes: test.commands().map((command) => command.op),
                        failures: test.failures(),
                    }
                }),
            ).pipe(Effect.provide(TestClock.layer())),
        )
        expect(result.resumes).toBe(0)
        expect(result.opcodes).toEqual([2, 1, 1])
        expect(result.failures).toEqual([])
    })
})
