import { Cause, Deferred, Effect, Exit, Fiber, Stream } from "effect"
import { TestClock } from "effect/testing"
import { expect, test, vi } from "vitest"
import { createTestBot, createTestClient, type TestBot, type TestClient } from "../../src/effect-testing.js"
import { ownedResources } from "../support/owned-resources.js"

test("interrupting an in-flight REST send via Fiber.interrupt aborts cleanly, releases handles and keeps later requests working", async () => {
    const resources = ownedResources()
    const releaseStalled = Promise.withResolvers<void>()
    try {
        await resources.run(() =>
            Effect.runPromise(
                Effect.scoped(
                    Effect.gen(function* () {
                        const test = yield* createTestClient({ heartbeatIntervalMs: 1_000 })
                        const inFlight = Promise.withResolvers<void>()
                        const stalled = test.rest.respond("POST /channels/:id/messages", async () => {
                            inFlight.resolve()
                            await releaseStalled.promise
                            return { body: test.fixtures.message({ content: "too-late" }) }
                        })

                        const fiber = yield* Effect.forkChild(
                            test.client.messages.send(test.fixtures.ids.channel, { content: "cancelled" }),
                        )
                        yield* Effect.promise(() => inFlight.promise)
                        expect(test.client.diagnostics().rest.activeRequests).toBe(1)

                        yield* Fiber.interrupt(fiber)
                        const exit = yield* Fiber.await(fiber)
                        expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
                        expect(test.client.diagnostics().rest.activeRequests).toBe(0)
                        expect(test.client.diagnostics().rest.queuedRequests).toBe(0)

                        stalled.remove()
                        test.rest.respond("POST /channels/:id/messages", {
                            body: test.fixtures.message({ content: "after-interrupt" }),
                        })
                        const followUp = yield* test.client.messages.send(test.fixtures.ids.channel, {
                            content: "after-interrupt",
                        })
                        expect(followUp.content).toBe("after-interrupt")
                        expect(test.failures()).toEqual([])
                    }),
                ),
            ),
        )
        await resources.released()
        expect(resources.remaining()).toEqual([])
    } finally {
        releaseStalled.resolve()
    }
})

test("timing out an in-flight REST fetch via Effect.timeout aborts cleanly and keeps subsequent fetches working", async () => {
    const releaseStalled = Promise.withResolvers<void>()
    try {
        const result = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const test = yield* createTestClient()
                    const channelId = test.fixtures.ids.channel
                    const messageId = test.fixtures.nextId()
                    const inFlight = Promise.withResolvers<void>()
                    const stalled = test.rest.respond("GET /channels/:id/messages/:messageId", async () => {
                        inFlight.resolve()
                        await releaseStalled.promise
                        return { body: test.fixtures.message({ id: messageId, content: "too-late" }) }
                    })

                    const fiber = yield* Effect.forkChild(
                        Effect.exit(test.client.messages.fetch({ channelId, id: messageId }).pipe(Effect.timeout(25))),
                    )
                    yield* Effect.promise(() => inFlight.promise)
                    expect(test.client.diagnostics().rest.activeRequests).toBe(1)
                    yield* Effect.yieldNow
                    yield* TestClock.adjust(25)
                    const exit = yield* Fiber.join(fiber)

                    expect(Exit.isFailure(exit)).toBe(true)
                    expect(
                        Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail"
                            ? Cause.isTimeoutError(exit.cause.reasons[0].error)
                            : false,
                    ).toBe(true)
                    expect(test.client.diagnostics().rest.activeRequests).toBe(0)
                    expect(test.client.diagnostics().rest.queuedRequests).toBe(0)

                    stalled.remove()
                    test.rest.respond("GET /channels/:id/messages/:messageId", {
                        body: test.fixtures.message({ id: messageId, content: "recovered" }),
                    })
                    const fetched = yield* test.client.messages.fetch({ channelId, id: messageId })
                    expect(test.failures()).toEqual([])
                    return fetched.content
                }),
            ).pipe(Effect.provide(TestClock.layer({ warningDelay: "10 seconds" }))),
        )
        expect(result).toBe("recovered")
    } finally {
        releaseStalled.resolve()
    }
})

test("interrupting an in-flight waitFor unsubscribes its listener so later events do not invoke dead filters", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const test = yield* createTestClient()
                const control: string[] = []
                const waiterSeen: string[] = []
                yield* test.client.on("messageCreate", (message) =>
                    Effect.sync(() => {
                        control.push(message.content)
                    }),
                )
                yield* test.ready()

                const waiter = yield* Effect.forkChild(
                    test.client.waitFor("messageCreate", {
                        timeoutMs: 30_000,
                        filter: (message) => {
                            waiterSeen.push(message.content)
                            return false
                        },
                    }),
                )
                yield* Effect.promise(() =>
                    vi.waitFor(() => expect(test.client.diagnostics().events.subscriptions).toBe(2)),
                )

                yield* test.emit(
                    "MESSAGE_CREATE",
                    test.fixtures.message({ id: test.fixtures.nextId(), content: "probe" }),
                )
                yield* test.idle()
                expect(waiterSeen).toEqual(["probe"])
                expect(control).toEqual(["probe"])

                yield* Fiber.interrupt(waiter)
                const exit = yield* Fiber.await(waiter)
                expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
                expect(test.client.diagnostics().events.subscriptions).toBe(1)

                yield* test.emit(
                    "MESSAGE_CREATE",
                    test.fixtures.message({ id: test.fixtures.nextId(), content: "after-interrupt" }),
                )
                yield* test.idle()
                expect(control).toEqual(["probe", "after-interrupt"])
                expect(waiterSeen).toEqual(["probe"])
                expect(test.failures()).toEqual([])
            }),
        ),
    )
})

test("interrupting a scoped message collector unsubscribes it cleanly without invoking dead callbacks", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const test = yield* createTestClient()
                yield* test.ready()

                const filtered: string[] = []
                const handled: string[] = []
                const firstHandled = yield* Deferred.make<void>()

                const collectorFiber = yield* Effect.forkChild(
                    Effect.scoped(
                        Effect.gen(function* () {
                            const collector = yield* test.client.messages.collect(test.fixtures.ids.channel, {
                                maxMessages: 5,
                                timeoutMs: 30_000,
                                filter: (message) => {
                                    filtered.push(message.content)
                                    return true
                                },
                                onMessage: (message) =>
                                    Effect.sync(() => {
                                        handled.push(message.content)
                                    }).pipe(Effect.andThen(Deferred.succeed(firstHandled, undefined))),
                            })
                            return yield* collector.result()
                        }),
                    ),
                )
                yield* Effect.promise(() =>
                    vi.waitFor(() => expect(test.client.diagnostics().events.messageCollectors).toBe(1)),
                )

                yield* test.emit(
                    "MESSAGE_CREATE",
                    test.fixtures.message({ id: test.fixtures.nextId(), content: "first" }),
                )
                yield* Deferred.await(firstHandled)
                expect(filtered).toEqual(["first"])
                expect(handled).toEqual(["first"])

                yield* Fiber.interrupt(collectorFiber)
                const exit = yield* Fiber.await(collectorFiber)
                expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
                expect(test.client.diagnostics().events.messageCollectors).toBe(0)

                yield* test.emit(
                    "MESSAGE_CREATE",
                    test.fixtures.message({ id: test.fixtures.nextId(), content: "second" }),
                )
                yield* test.idle()
                expect(filtered).toEqual(["first"])
                expect(handled).toEqual(["first"])
                expect(test.failures()).toEqual([])
            }),
        ),
    )
})

test("interrupting an in-flight paginated stream aborts the active page fetch and leaves REST slots free", async () => {
    const releaseSecondPage = Promise.withResolvers<void>()
    try {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const test = yield* createTestClient()
                    const channelId = test.fixtures.ids.channel
                    const secondPageStarted = Promise.withResolvers<void>()
                    let pageCalls = 0
                    const pages = test.rest.respond("GET /channels/:id/messages", async () => {
                        pageCalls++
                        if (pageCalls === 1) {
                            return {
                                body: [
                                    test.fixtures.message({ id: "300", content: "newest" }),
                                    test.fixtures.message({ id: "200", content: "older" }),
                                ],
                            }
                        }
                        secondPageStarted.resolve()
                        await releaseSecondPage.promise
                        return { body: [test.fixtures.message({ id: "100", content: "never-delivered" })] }
                    })

                    const seen: string[] = []
                    const streamFiber = yield* Effect.forkChild(
                        test.client.messages.iterateHistory(channelId, { maxItems: 10, pageSize: 2 }).pipe(
                            Stream.runForEach((message) =>
                                Effect.sync(() => {
                                    seen.push(message.id)
                                }),
                            ),
                        ),
                    )
                    yield* Effect.promise(() => secondPageStarted.promise)
                    expect(seen).toEqual(["300", "200"])
                    expect(test.client.diagnostics().rest.activeRequests).toBe(1)

                    yield* Fiber.interrupt(streamFiber)
                    const exit = yield* Fiber.await(streamFiber)
                    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
                    expect(test.client.diagnostics().rest.activeRequests).toBe(0)
                    expect(test.client.diagnostics().rest.queuedRequests).toBe(0)
                    expect(pageCalls).toBe(2)

                    pages.remove()
                    test.rest.respond("GET /channels/:id/messages", {
                        body: [test.fixtures.message({ id: "400", content: "fresh" })],
                    })
                    const history = yield* test.client.messages.fetchHistory(channelId, { limit: 1 })
                    expect(history.map((message) => message.id)).toEqual(["400"])
                    expect(seen).toEqual(["300", "200"])
                    expect(test.failures()).toEqual([])
                }),
            ),
        )
    } finally {
        releaseSecondPage.resolve()
    }
})

test("interrupting a running scoped test bot tears down its gateway session and handles cleanly", async () => {
    const resources = ownedResources()
    let captured: TestBot | undefined
    await resources.run(() =>
        Effect.runPromise(
            Effect.gen(function* () {
                const ready = yield* Deferred.make<void>()
                const botFiber = yield* Effect.forkChild(
                    Effect.scoped(
                        Effect.gen(function* () {
                            const bot = yield* createTestBot({
                                heartbeatIntervalMs: 1_000,
                                commands: {
                                    prefix: "!",
                                    commands: { ping: { execute: ({ reply }) => reply("Pong!") } },
                                },
                            })
                            captured = bot
                            yield* bot.ready()
                            const replies = yield* bot.say("!ping")
                            expect(replies.map((message) => message.content)).toEqual(["Pong!"])
                            yield* Deferred.succeed(ready, undefined)
                            return yield* Effect.never
                        }),
                    ),
                )
                yield* Deferred.await(ready)
                expect(captured?.client.state).toBe("Connected")

                yield* Fiber.interrupt(botFiber)
                const exit = yield* Fiber.await(botFiber)
                expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
                expect(captured?.client.state).toBe("Closed")
                expect(captured?.logs().map((record) => record.code)).not.toContain("testing.socketsLeftOpen")
                expect(captured?.failures()).toEqual([])
            }),
        ),
    )
    await resources.released()
    expect(resources.remaining()).toEqual([])
})

test("interrupting a running scoped test client executing client.run shuts down cleanly", async () => {
    const resources = ownedResources()
    let captured: TestClient | undefined
    await resources.run(() =>
        Effect.runPromise(
            Effect.gen(function* () {
                const connected = yield* Deferred.make<void>()
                const clientFiber = yield* Effect.forkChild(
                    Effect.scoped(
                        Effect.gen(function* () {
                            const test = yield* createTestClient({ heartbeatIntervalMs: 1_000 })
                            captured = test
                            const watcher = yield* Effect.forkScoped(
                                test.client.observeState().pipe(
                                    Stream.filter((state) => state === "Connected"),
                                    Stream.take(1),
                                    Stream.runDrain,
                                    Effect.andThen(Deferred.succeed(connected, undefined)),
                                ),
                            )
                            yield* Effect.yieldNow
                            yield* test.client.run()
                            yield* Fiber.join(watcher)
                        }),
                    ),
                )
                yield* Deferred.await(connected)
                expect(captured?.client.state).toBe("Connected")

                yield* Fiber.interrupt(clientFiber)
                const exit = yield* Fiber.await(clientFiber)
                expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
                expect(captured?.client.state).toBe("Closed")
                expect(captured?.logs().map((record) => record.code)).not.toContain("testing.socketsLeftOpen")
                expect(captured?.failures()).toEqual([])
            }),
        ),
    )
    await resources.released()
    expect(resources.remaining()).toEqual([])
})

test("Effect.race interrupts the losing REST operation and losing event wait cleanly", async () => {
    const releaseLoser = Promise.withResolvers<void>()
    try {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const test = yield* createTestClient()
                    const channelId = test.fixtures.ids.channel
                    const messageId = test.fixtures.nextId()

                    // 1. Race a slow pending send against a fetch that resolves once the slow send is in flight
                    const slowStarted = Promise.withResolvers<void>()
                    const slowSend = test.rest.respond("POST /channels/:id/messages", async () => {
                        slowStarted.resolve()
                        await releaseLoser.promise
                        return { body: test.fixtures.message({ content: "loser" }) }
                    })
                    test.rest.respond("GET /channels/:id/messages/:messageId", async () => {
                        await slowStarted.promise
                        return { body: test.fixtures.message({ id: messageId, content: "winner" }) }
                    })

                    const winner = yield* Effect.race(
                        test.client.messages.send(channelId, { content: "loser" }),
                        test.client.messages.fetch({ channelId, id: messageId }),
                    )
                    expect(winner.content).toBe("winner")
                    expect(test.client.diagnostics().rest.activeRequests).toBe(0)
                    expect(test.client.diagnostics().rest.queuedRequests).toBe(0)
                    slowSend.remove()

                    // 2. Race two event waits so the losing waiter unsubscribes cleanly
                    yield* test.ready()
                    const loserFilterCalls: string[] = []
                    const raced = yield* Effect.forkChild(
                        Effect.race(
                            test.client.waitFor("messageCreate", {
                                timeoutMs: 30_000,
                                filter: (message) => {
                                    loserFilterCalls.push(message.content)
                                    return true
                                },
                            }),
                            test.client.waitFor("typingStart", { timeoutMs: 30_000 }),
                        ),
                    )
                    yield* Effect.promise(() =>
                        vi.waitFor(() => expect(test.client.diagnostics().events.subscriptions).toBe(2)),
                    )

                    yield* test.emit("TYPING_START", {
                        channel_id: channelId,
                        user_id: test.fixtures.ids.user,
                        timestamp: 1_767_225_600,
                    })
                    const eventWinner = yield* Fiber.join(raced)
                    expect(eventWinner).toMatchObject({ channelId, userId: test.fixtures.ids.user })
                    expect(test.client.diagnostics().events.subscriptions).toBe(0)

                    yield* test.emit(
                        "MESSAGE_CREATE",
                        test.fixtures.message({ id: test.fixtures.nextId(), content: "after-race" }),
                    )
                    yield* test.idle()
                    expect(loserFilterCalls).toEqual([])
                    expect(test.failures()).toEqual([])
                }),
            ),
        )
    } finally {
        releaseLoser.resolve()
    }
})
