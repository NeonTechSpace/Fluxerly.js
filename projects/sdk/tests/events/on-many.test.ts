import { Deferred, Effect, Exit, Scope } from "effect"
import { describe, expect, onTestFinished, test, vi } from "vitest"
import { ConfigurationError, type FailureReport } from "../../src/index.js"
import type { FailureReport as NativeFailureReport } from "../../src/effect.js"
import { createTestClient } from "../../src/testing.js"
import { createTestClient as createNativeTestClient } from "../../src/effect-testing.js"

function gates() {
    const pending = new Map<string, PromiseWithResolvers<void>>()
    const gate = (key: string) => {
        let entry = pending.get(key)
        if (!entry) pending.set(key, (entry = Promise.withResolvers<void>()))
        return entry
    }
    return { wait: (key: string) => gate(key).promise, release: (key: string) => gate(key).resolve() }
}

function reactionWire(
    ids: { readonly guild: string; readonly channel: string; readonly user: string },
    overrides: {
        readonly userId?: string
        readonly channelId?: string
        readonly emoji?: string
        readonly messageId?: string
    } = {},
) {
    return {
        guild_id: ids.guild,
        channel_id: overrides.channelId ?? ids.channel,
        message_id: overrides.messageId ?? "100",
        user_id: overrides.userId ?? ids.user,
        emoji: { name: overrides.emoji ?? "✅" },
    }
}

describe("default API client.onMany", () => {
    test("orders interleaved events per partition key strictly while independent keys run concurrently", async () => {
        const test = createTestClient()
        onTestFinished(() => test.shutdown())
        const { wait, release } = gates()
        const started: string[] = []
        const finished: string[] = []

        const subscription = test.client.onMany(
            ["messageReactionAdd", "messageReactionRemove"],
            async ({ event, payload }) => {
                const tag = `${event}:${payload.userId}`
                started.push(tag)
                await wait(tag)
                finished.push(tag)
            },
            { partition: ({ payload }) => payload.userId },
        )
        expect(test.client.diagnostics().events.subscriptions).toBe(1)

        await test.ready()
        test.emit("MESSAGE_REACTION_ADD", reactionWire(test.fixtures.ids, { userId: "10" }))
        test.emit("MESSAGE_REACTION_REMOVE", reactionWire(test.fixtures.ids, { userId: "10" }))
        test.emit("MESSAGE_REACTION_ADD", reactionWire(test.fixtures.ids, { userId: "20" }))

        // User 20 starts alongside user 10's add, while user 10's remove waits strictly behind user 10's add
        await vi.waitFor(() => expect(started).toEqual(["messageReactionAdd:10", "messageReactionAdd:20"]))
        release("messageReactionAdd:20")
        await vi.waitFor(() => expect(finished).toEqual(["messageReactionAdd:20"]))
        expect(started).toEqual(["messageReactionAdd:10", "messageReactionAdd:20"])

        release("messageReactionAdd:10")
        await vi.waitFor(() =>
            expect(started).toEqual(["messageReactionAdd:10", "messageReactionAdd:20", "messageReactionRemove:10"]),
        )
        release("messageReactionRemove:10")
        await vi.waitFor(() =>
            expect(finished).toEqual(["messageReactionAdd:20", "messageReactionAdd:10", "messageReactionRemove:10"]),
        )

        // Closing the single subscription unregisters every listed event atomically
        subscription.close()
        await subscription.waitForClose()
        expect(test.client.diagnostics().events.subscriptions).toBe(0)
        test.emit("MESSAGE_REACTION_ADD", reactionWire(test.fixtures.ids, { userId: "30" }))
        test.emit("MESSAGE_REACTION_REMOVE", reactionWire(test.fixtures.ids, { userId: "30" }))
        await test.idle()
        expect(started).toHaveLength(3)
    })

    test("built-in channel partition orders across distinct event types", async () => {
        const test = createTestClient()
        onTestFinished(() => test.shutdown())
        const { wait, release } = gates()
        const started: string[] = []

        test.client.onMany(
            ["messageCreate", "messageReactionAdd"],
            async ({ event, payload }) => {
                const tag = `${event}:${payload.channelId}`
                started.push(tag)
                await wait(tag)
            },
            { partition: "channel" },
        )

        await test.ready()
        test.emit("MESSAGE_CREATE", test.fixtures.message({ channel_id: "101", content: "hi" }))
        test.emit("MESSAGE_REACTION_ADD", reactionWire(test.fixtures.ids, { channelId: "101" }))
        test.emit("MESSAGE_REACTION_ADD", reactionWire(test.fixtures.ids, { channelId: "202" }))

        await vi.waitFor(() => expect(started).toEqual(["messageCreate:101", "messageReactionAdd:202"]))
        release("messageCreate:101")
        await vi.waitFor(() =>
            expect(started).toEqual(["messageCreate:101", "messageReactionAdd:202", "messageReactionAdd:101"]),
        )
        release("messageReactionAdd:101")
        release("messageReactionAdd:202")
        await test.idle()
    })

    test("unpartitioned onMany defaults to concurrency 1 without messageCreate and concurrency 8 with messageCreate", async () => {
        const serial = createTestClient()
        onTestFinished(() => serial.shutdown())
        const serialGates = gates()
        const serialStarted: string[] = []
        serial.client.onMany(["messageReactionAdd", "messageReactionRemove"], async ({ event }) => {
            serialStarted.push(event)
            await serialGates.wait(event)
        })
        await serial.ready()
        serial.emit("MESSAGE_REACTION_ADD", reactionWire(serial.fixtures.ids))
        serial.emit("MESSAGE_REACTION_REMOVE", reactionWire(serial.fixtures.ids))
        await vi.waitFor(() => expect(serialStarted).toEqual(["messageReactionAdd"]))
        await new Promise((done) => setImmediate(done))
        expect(serialStarted).toEqual(["messageReactionAdd"])
        serialGates.release("messageReactionAdd")
        await vi.waitFor(() => expect(serialStarted).toEqual(["messageReactionAdd", "messageReactionRemove"]))
        serialGates.release("messageReactionRemove")
        await serial.idle()

        const concurrent = createTestClient()
        onTestFinished(() => concurrent.shutdown())
        const concurrentGates = gates()
        const concurrentStarted: string[] = []
        concurrent.client.onMany(["messageCreate", "messageReactionAdd"], async ({ event }) => {
            concurrentStarted.push(event)
            await concurrentGates.wait(event)
        })
        await concurrent.ready()
        concurrent.emit("MESSAGE_CREATE", concurrent.fixtures.message({ content: "hello" }))
        concurrent.emit("MESSAGE_REACTION_ADD", reactionWire(concurrent.fixtures.ids))
        await vi.waitFor(() => expect(concurrentStarted).toEqual(["messageCreate", "messageReactionAdd"]))
        concurrentGates.release("messageCreate")
        concurrentGates.release("messageReactionAdd")
        await concurrent.idle()
    })

    test("gateway.ignoredEvents auto subscribes to every event listed in onMany", async () => {
        const test = createTestClient({ gateway: { ignoredEvents: "auto" } })
        onTestFinished(() => test.shutdown())
        const seen: string[] = []
        test.client.onMany(["messageReactionAdd", "messageReactionRemove"], ({ event }) => {
            seen.push(event)
        })
        await test.ready()

        test.emit("MESSAGE_REACTION_ADD", reactionWire(test.fixtures.ids))
        test.emit("MESSAGE_REACTION_REMOVE", reactionWire(test.fixtures.ids))
        await test.idle()
        expect(seen).toEqual(["messageReactionAdd", "messageReactionRemove"])

        // Unlisted events stay suppressed by automatic gateway filtering
        expect(() => test.emit("TYPING_START", { channel_id: "20", user_id: "30", timestamp: 1 })).toThrow(
            ConfigurationError,
        )
    })

    test("middleware receives each arriving event's exact name and payload", async () => {
        const test = createTestClient()
        onTestFinished(() => test.shutdown())
        const observed: { event: string; userId: string }[] = []
        const handled: string[] = []

        test.client.use(async (invocation, next) => {
            const payload = invocation.payload as { readonly userId: string }
            observed.push({ event: invocation.event, userId: payload.userId })
            if (payload.userId !== "1000") await next()
        })
        test.client.onMany(["messageReactionAdd", "messageReactionRemove"], ({ event, payload }) => {
            handled.push(`${event}:${payload.userId}`)
        })
        await test.ready()

        test.emit("MESSAGE_REACTION_ADD", reactionWire(test.fixtures.ids, { userId: "11" }))
        test.emit("MESSAGE_REACTION_REMOVE", reactionWire(test.fixtures.ids, { userId: "1000" }))
        test.emit("MESSAGE_REACTION_REMOVE", reactionWire(test.fixtures.ids, { userId: "12" }))
        await test.idle()

        expect(observed).toEqual([
            { event: "messageReactionAdd", userId: "11" },
            { event: "messageReactionRemove", userId: "1000" },
            { event: "messageReactionRemove", userId: "12" },
        ])
        expect(handled).toEqual(["messageReactionAdd:11", "messageReactionRemove:12"])
    })

    test("reports handler errors, partition errors, partitionReady failures and per-event drops with exact event names", async () => {
        const test = createTestClient()
        onTestFinished(() => test.shutdown())
        const reports: FailureReport[] = []
        const handlerFailure = new Error("remove failed")
        const partitionFailure = new Error("bad key")
        const readyFailure = new Error("ready failed")

        test.client.onMany(
            ["messageReactionAdd", "messageReactionRemove"],
            ({ event, payload }) => {
                if (event === "messageReactionRemove" && payload.userId === "2001") throw handlerFailure
            },
            {
                partition: ({ payload }) => {
                    if (payload.userId === "2002") throw partitionFailure
                    return payload.userId
                },
                partitionReady: (key) => {
                    if (key === "2003") throw readyFailure
                },
                onError: (report) => void reports.push(report),
            },
        )
        await test.ready()

        test.emit("MESSAGE_REACTION_REMOVE", reactionWire(test.fixtures.ids, { userId: "2001" }))
        test.emit("MESSAGE_REACTION_REMOVE", reactionWire(test.fixtures.ids, { userId: "2002" }))
        test.emit("MESSAGE_REACTION_ADD", reactionWire(test.fixtures.ids, { userId: "2003" }))
        test.emit("MESSAGE_REACTION_REMOVE", reactionWire(test.fixtures.ids, { userId: "2003" }))
        await test.idle()

        expect(reports).toHaveLength(4)
        expect(reports).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ kind: "handler", event: "messageReactionRemove", error: handlerFailure }),
                expect.objectContaining({ kind: "handler", event: "messageReactionRemove", error: partitionFailure }),
                expect.objectContaining({ kind: "handler", event: "messageReactionAdd", error: readyFailure }),
                expect.objectContaining({ kind: "handler", event: "messageReactionRemove", error: readyFailure }),
            ]),
        )

        // Per-event overflow accounting records drops under the exact dropped event name
        const overflowClient = createTestClient()
        onTestFinished(() => overflowClient.shutdown())
        const hold = gates()
        const overflowStarted: string[] = []
        overflowClient.client.onMany(
            ["messageReactionAdd", "messageReactionRemove"],
            async ({ payload }) => {
                overflowStarted.push(payload.userId)
                await hold.wait(payload.userId)
            },
            { maxPendingMessages: 1, overflow: "dropNewest" },
        )
        await overflowClient.ready()
        overflowClient.emit("MESSAGE_REACTION_ADD", reactionWire(overflowClient.fixtures.ids, { userId: "1" }))
        await vi.waitFor(() => expect(overflowStarted).toEqual(["1"]))
        overflowClient.emit("MESSAGE_REACTION_ADD", reactionWire(overflowClient.fixtures.ids, { userId: "2" }))
        overflowClient.emit("MESSAGE_REACTION_REMOVE", reactionWire(overflowClient.fixtures.ids, { userId: "3" }))
        hold.release("1")
        hold.release("2")
        hold.release("3")
        await overflowClient.idle()
        expect(overflowClient.counters().eventsDroppedByEvent.messageReactionRemove).toBe(1)
        expect(overflowClient.counters().eventsDroppedByEvent.messageReactionAdd ?? 0).toBe(0)
    })

    test("validates events, duplicates, handler and options, and returns closed subscription after shutdown", async () => {
        const test = createTestClient()
        onTestFinished(() => test.shutdown())

        expect(() => test.client.onMany([] as never, () => undefined)).toThrow(
            expect.objectContaining({ _tag: "ConfigurationError", field: "event" }),
        )
        expect(() => test.client.onMany("messageReactionAdd" as never, () => undefined)).toThrow(
            expect.objectContaining({ _tag: "ConfigurationError", field: "event" }),
        )
        const sparse = new Array(1)
        expect(() => test.client.onMany(sparse as never, () => undefined)).toThrow(
            expect.objectContaining({ _tag: "ConfigurationError", field: "event" }),
        )
        expect(() => test.client.onMany(["messageReactionAdd", "messageReactionAdd"], () => undefined)).toThrow(
            expect.objectContaining({ _tag: "ConfigurationError", field: "event" }),
        )
        expect(() => test.client.onMany(["messageReactionAdd", "ready" as never], () => undefined)).toThrow(
            expect.objectContaining({ _tag: "ConfigurationError", field: "event" }),
        )
        expect(() => test.client.onMany(["messageReactionAdd", "messageReactionAd" as never], () => undefined)).toThrow(
            expect.objectContaining({ _tag: "ConfigurationError", field: "event" }),
        )
        expect(() => test.client.onMany(["messageReactionAdd"], null as never)).toThrow(
            expect.objectContaining({ _tag: "ConfigurationError", field: "handler" }),
        )
        expect(() =>
            test.client.onMany(["messageReactionAdd"], () => undefined, { partition: "user" as never }),
        ).toThrow(expect.objectContaining({ _tag: "ConfigurationError", field: "partition" }))
        expect(() =>
            test.client.onMany(["messageReactionAdd"], () => undefined, { partitionReady: () => undefined }),
        ).toThrow(expect.objectContaining({ _tag: "ConfigurationError", field: "partitionReady" }))

        await test.shutdown()
        const afterShutdown = test.client.onMany(["messageReactionAdd", "messageReactionRemove"], () => undefined)
        expect((await afterShutdown.waitForClose()).isOk()).toBe(true)
        expect(test.logs().some((entry) => entry.code === "events.registeredAfterShutdown")).toBe(true)
    })
})

describe("Effect API client.onMany", () => {
    test("orders interleaved events per partition key, runs independent keys concurrently and unregisters on Scope close", async () => {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const test = yield* createNativeTestClient({ gateway: { ignoredEvents: "auto" } })
                    const add10 = yield* Deferred.make<void>()
                    const remove10 = yield* Deferred.make<void>()
                    const add20 = yield* Deferred.make<void>()
                    const started: string[] = []
                    const finished: string[] = []
                    const gatesByTag = new Map<string, Deferred.Deferred<void>>([
                        ["messageReactionAdd:10", add10],
                        ["messageReactionRemove:10", remove10],
                        ["messageReactionAdd:20", add20],
                    ])

                    const subScope = yield* Scope.make()
                    const subscription = yield* test.client
                        .onMany(
                            ["messageReactionAdd", "messageReactionRemove"],
                            ({ event, payload }) =>
                                Effect.gen(function* () {
                                    const tag = `${event}:${payload.userId}`
                                    started.push(tag)
                                    const gate = gatesByTag.get(tag)
                                    if (gate) yield* Deferred.await(gate)
                                    finished.push(tag)
                                }),
                            { partition: ({ payload }) => payload.userId },
                        )
                        .pipe(Scope.provide(subScope))
                    expect(test.client.diagnostics().events.subscriptions).toBe(1)

                    yield* test.ready()
                    yield* test.emit("MESSAGE_REACTION_ADD", reactionWire(test.fixtures.ids, { userId: "10" }))
                    yield* test.emit("MESSAGE_REACTION_REMOVE", reactionWire(test.fixtures.ids, { userId: "10" }))
                    yield* test.emit("MESSAGE_REACTION_ADD", reactionWire(test.fixtures.ids, { userId: "20" }))

                    yield* Effect.promise(() =>
                        vi.waitFor(() => expect(started).toEqual(["messageReactionAdd:10", "messageReactionAdd:20"])),
                    )
                    yield* Deferred.succeed(add20, undefined)
                    yield* Effect.promise(() => vi.waitFor(() => expect(finished).toEqual(["messageReactionAdd:20"])))
                    expect(started).toEqual(["messageReactionAdd:10", "messageReactionAdd:20"])

                    yield* Deferred.succeed(add10, undefined)
                    yield* Effect.promise(() =>
                        vi.waitFor(() =>
                            expect(started).toEqual([
                                "messageReactionAdd:10",
                                "messageReactionAdd:20",
                                "messageReactionRemove:10",
                            ]),
                        ),
                    )
                    yield* Deferred.succeed(remove10, undefined)
                    yield* Effect.promise(() =>
                        vi.waitFor(() =>
                            expect(finished).toEqual([
                                "messageReactionAdd:20",
                                "messageReactionAdd:10",
                                "messageReactionRemove:10",
                            ]),
                        ),
                    )

                    // Scope close unregisters both events atomically
                    yield* Scope.close(subScope, Exit.void)
                    yield* subscription.waitForClose()
                    expect(test.client.diagnostics().events.subscriptions).toBe(0)

                    yield* test.emit("MESSAGE_REACTION_ADD", reactionWire(test.fixtures.ids, { userId: "30" }))
                    yield* test.emit("MESSAGE_REACTION_REMOVE", reactionWire(test.fixtures.ids, { userId: "30" }))
                    yield* test.idle()
                    expect(started).toHaveLength(3)
                }),
            ),
        )
    })

    test("propagates middleware, exact event error attribution and dies with ConfigurationError on misuse", async () => {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const test = yield* createNativeTestClient()
                    const observed: string[] = []
                    const reports: NativeFailureReport[] = []
                    const boom = new Error("effect failure")

                    // Misuse dies with ConfigurationError
                    const emptyExit = yield* Effect.exit(test.client.onMany([] as never, () => Effect.void))
                    expect(Exit.isFailure(emptyExit)).toBe(true)
                    const duplicateExit = yield* Effect.exit(
                        test.client.onMany(["messageReactionAdd", "messageReactionAdd"], () => Effect.void),
                    )
                    expect(Exit.isFailure(duplicateExit)).toBe(true)

                    yield* test.client.use((invocation, next) =>
                        Effect.sync(() => void observed.push(invocation.event)).pipe(Effect.andThen(next)),
                    )
                    yield* test.client.onMany(
                        ["messageReactionAdd", "messageReactionRemove"],
                        ({ event }) => (event === "messageReactionRemove" ? Effect.fail(boom) : Effect.void),
                        { onError: (report) => Effect.sync(() => void reports.push(report)) },
                    )
                    yield* test.ready()
                    yield* test.emit("MESSAGE_REACTION_ADD", reactionWire(test.fixtures.ids))
                    yield* test.emit("MESSAGE_REACTION_REMOVE", reactionWire(test.fixtures.ids))
                    yield* test.idle()

                    expect(observed).toEqual(["messageReactionAdd", "messageReactionRemove"])
                    expect(reports).toHaveLength(1)
                    expect(reports[0]?.event).toBe("messageReactionRemove")
                }),
            ),
        )
    })
})
