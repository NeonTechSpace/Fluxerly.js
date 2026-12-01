import { Cause, Deferred, Effect, Exit, Fiber, Redacted, Scheduler, Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import { expect, test, vi } from "vitest"
import { ClientClosedError } from "../../src/index.js"
import { createTestBot, createTestClient, type TestBot, type TestClient } from "../../src/effect-testing.js"
import type { ClientOperationHost } from "../../src/internal/client/operations.js"
import { keepTypingOperation } from "../../src/internal/client/operations.js"
import { EventBus } from "../../src/internal/events.js"
import { EventSource } from "../../src/internal/events/source.js"
import { InstanceResolver, instanceConfiguration, type InstanceEndpointContext } from "../../src/internal/instance.js"
import { loggingConfiguration } from "../../src/internal/logging.js"
import { makeLogicalScheduler } from "../../src/internal/logical-scheduler.js"
import { OAuthOwner } from "../../src/internal/oauth.js"
import { RestAdmission } from "../../src/internal/rest/admission.js"
import { AttachmentDownloadSource, downloadAttachment, openAttachmentStream } from "../../src/internal/rest/download.js"
import { defaultRestConfiguration } from "../../src/internal/rest/options.js"
import { RestRuntime } from "../../src/internal/rest/runtime.js"
import { makeWebhookClient } from "../../src/internal/webhooks.js"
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

const testMediaInstance: InstanceEndpointContext = {
    apiPublic: "https://api.fluxer.test/v1",
    gateway: "wss://gateway.fluxer.test",
    media: "https://media.fluxer.test",
    staticCdn: "https://static.fluxer.test",
    webapp: "https://web.fluxer.test",
    invite: "https://invite.fluxer.test",
    presignedAttachmentUploads: false,
    proxyAttachmentsThroughApi: false,
    allowInsecure: false,
}

test("EventSource.next interrupted at every op boundary never leaks its reading guard", async () => {
    const source = new EventSource<string>(
        { maxPendingMessages: 8, maxPendingBytes: 1024, overflow: "stop", concurrency: 1, partition: undefined },
        () => undefined,
    )
    await Effect.runPromise(
        Effect.gen(function* () {
            for (let yields = 0; yields < 8; yields++) {
                const fiber = yield* Effect.forkChild(
                    source.next().pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)),
                )
                for (let step = 0; step < yields; step++) yield* Effect.yieldNow
                yield* Fiber.interrupt(fiber)
            }
            source.offer("after-interrupts", 16, { shardId: 0, sessionEpoch: 1, receipt: 1 })
            const next = yield* source.next()
            expect(next).toBe("after-interrupts")
            source.stop()
        }),
    )
})

test("REST sends with upload bytes interrupted at every op boundary never leak upload bytes or in-flight operations", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const test = yield* createTestClient()
                test.rest.respond("POST /channels/:id/messages", {
                    body: test.fixtures.message({ content: "ok" }),
                })
                const channelId = test.fixtures.ids.channel
                for (let yields = 0; yields < 12; yields++) {
                    const fiber = yield* Effect.forkChild(
                        test.client.messages
                            .send(channelId, {
                                content: "upload",
                                attachments: [{ filename: "note.txt", data: new Uint8Array(64) }],
                            })
                            .pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)),
                    )
                    for (let step = 0; step < yields; step++) yield* Effect.yieldNow
                    yield* Fiber.interrupt(fiber)
                }
                expect(test.client.diagnostics().uploads.reservedBytes).toBe(0)
                expect(test.client.diagnostics().rest.activeRequests).toBe(0)
                expect(test.client.diagnostics().rest.queuedRequests).toBe(0)
                const sent = yield* test.client.messages.send(channelId, { content: "after" })
                expect(sent.content).toBe("ok")
                yield* test.client.shutdown({ drainMs: 5_000 })
                expect(test.logs().map((record) => record.code)).not.toContain("lifecycle.drainTimedOut")
            }),
        ),
    )
})

test("managed EventBus subscriptions interrupted across op boundaries never leak running handler counts", async () => {
    await Effect.runPromise(
        Effect.gen(function* () {
            for (let yields = 0; yields < 12; yields++) {
                const bus = new EventBus()
                const scope = yield* Scope.make()
                const source = yield* bus
                    .on("typingStart", {
                        handler: () => Effect.never,
                        options: { concurrency: 4, partition: "channel" },
                        scope,
                    })
                    .pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1))
                for (let index = 0; index < 4; index++) {
                    bus.offer("typingStart", { channelId: String(index + 1), userId: "30", timestamp: index }, 16)
                }
                for (let step = 0; step < yields; step++) yield* Effect.yieldNow
                source.stop()
                yield* Scope.close(scope, Exit.void)
                yield* bus.shutdown()
                expect(bus.drainState()).toEqual({ running: 0, waiting: 0 })
            }
        }),
    )
})

test("AttachmentDownloadSource.next interrupted across op boundaries never leaks its reading guard", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const scope = yield* Effect.scope
                const logical = yield* makeLogicalScheduler(scope)
                for (let yields = 0; yields < 8; yields++) {
                    let released = 0
                    const gate = Promise.withResolvers<void>()
                    const source = new AttachmentDownloadSource({
                        controller: new AbortController(),
                        maxBytes: 1024,
                        deadline: logical.now() + 30_000,
                        logical,
                        release: () => {
                            released++
                        },
                        onClose: () => undefined,
                        onDefect: () => undefined,
                        onDefectObserved: () => undefined,
                        http: () => Promise.reject(new Error("unused")),
                    })
                    source.accept(
                        new Response(
                            new ReadableStream({
                                pull: async (streamController) => {
                                    await gate.promise
                                    streamController.enqueue(new Uint8Array([7]))
                                    streamController.close()
                                },
                                cancel: () => {
                                    gate.resolve()
                                },
                            }),
                            { status: 200 },
                        ),
                    )
                    const fiber = yield* Effect.forkChild(
                        source.next.pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)),
                    )
                    for (let step = 0; step < yields; step++) yield* Effect.yieldNow
                    yield* Fiber.interrupt(fiber)
                    gate.resolve()
                    const after = yield* Effect.exit(source.next)
                    expect(Exit.isSuccess(after)).toBe(true)
                    yield* source.closeEffect
                    expect(released).toBe(1)
                }
            }),
        ),
    )
})

test("RestAdmission.withSlot never leaks slots or probe ownership on interruption across every op boundary", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const scope = yield* Effect.scope
                const logical = yield* makeLogicalScheduler(scope)
                const admission = new RestAdmission(logical, {
                    ...defaultRestConfiguration,
                    concurrency: 1,
                    concurrencyScales: false,
                    mediaConcurrency: 1,
                })

                // 1. Queued request whose slot is handed off by #pump right as its fiber is interrupted across op boundaries
                for (const media of [false, true] as const) {
                    for (let yields = 0; yields < 8; yields++) {
                        const holder = yield* admission.acquire({
                            route: media ? "media:download" : "GET /channels/:id/messages",
                            bytes: 0,
                            rateLimited: !media,
                            media,
                        })
                        const waiter = yield* Effect.forkChild(
                            admission
                                .withSlot(
                                    {
                                        route: media ? "media:download" : "GET /channels/:id/messages",
                                        bytes: 0,
                                        rateLimited: !media,
                                        media,
                                    },
                                    () => Effect.never,
                                )
                                .pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)),
                        )
                        yield* Effect.promise(() =>
                            vi.waitFor(() => expect(admission.diagnostics().queuedRequests).toBe(1)),
                        )
                        holder()
                        for (let step = 0; step < yields; step++) yield* Effect.yieldNow
                        yield* Fiber.interrupt(waiter)
                        expect(admission.diagnostics().activeRequests).toBe(0)
                        expect(admission.diagnostics().queuedRequests).toBe(0)
                    }
                }

                // 2. Immediate sync-granted request interrupted across op boundaries
                for (let yields = 0; yields < 12; yields++) {
                    const fiber = yield* Effect.forkChild(
                        admission
                            .withSlot(
                                { route: "GET /channels/:id/messages", bytes: 0, rateLimited: true },
                                () => Effect.never,
                            )
                            .pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)),
                    )
                    for (let step = 0; step < yields; step++) yield* Effect.yieldNow
                    yield* Fiber.interrupt(fiber)
                    expect(admission.diagnostics().activeRequests).toBe(0)
                    expect(admission.diagnostics().queuedRequests).toBe(0)
                }

                // 3. Unidentified-limit probe interrupted on handoff passes probe back to needed across op boundaries
                for (let yields = 0; yields < 8; yields++) {
                    const holder = yield* admission.acquire({ route: "GET /probe", bytes: 0, rateLimited: true })
                    admission.pauseClient(logical.now(), 0)
                    const probeWaiter = yield* Effect.forkChild(
                        admission
                            .withSlot({ route: "GET /probe", bytes: 0, rateLimited: true }, () => Effect.never)
                            .pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)),
                    )
                    yield* Effect.promise(() =>
                        vi.waitFor(() => expect(admission.diagnostics().queuedRequests).toBe(1)),
                    )
                    holder()
                    for (let step = 0; step < yields; step++) yield* Effect.yieldNow
                    yield* Fiber.interrupt(probeWaiter)
                    expect(admission.diagnostics().activeRequests).toBe(0)
                    expect(admission.probeState.kind).toBe("needed")
                    // Reset probe state back to none before the next iteration
                    const resetProbe = yield* admission.acquire({ route: "GET /probe", bytes: 0, rateLimited: true })
                    admission.responded(resetProbe)
                    resetProbe()
                }

                // A fresh acquire still obtains the single slot immediately
                const finalRelease = yield* admission.acquire({ route: "GET /probe", bytes: 0, rateLimited: true })
                expect(admission.diagnostics().activeRequests).toBe(1)
                finalRelease()
                expect(admission.diagnostics().activeRequests).toBe(0)
            }),
        ),
    )
})

test("downloadAttachment and openAttachmentStream never leak media slots on interruption or start after runtime.closed", async () => {
    const token = Redacted.make("fixture-token")
    const attachment = {
        id: "1",
        filename: "file.bin",
        size: 4,
        flags: 0,
        url: "https://media.fluxer.test/attachments/1/file.bin",
    }
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const scope = yield* Effect.scope
                const logical = yield* makeLogicalScheduler(scope)
                let fetches = 0
                const runtime = new RestRuntime({
                    uploadMaxBytes: 1024,
                    resolveInstance: () => Effect.succeed(testMediaInstance),
                    decodeMessage: () => undefined,
                    logical,
                    settings: { ...defaultRestConfiguration, mediaConcurrency: 1 },
                    http: async () => {
                        fetches++
                        return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 })
                    },
                })
                runtime.instance = testMediaInstance

                // 1. Interruption right as a queued media slot is granted
                for (const kind of ["buffered", "stream"] as const) {
                    for (let yields = 0; yields < 8; yields++) {
                        const holdSlot = yield* runtime.admission.acquire({
                            route: "media:download",
                            bytes: 0,
                            rateLimited: false,
                            media: true,
                        })
                        const work =
                            kind === "buffered"
                                ? downloadAttachment(runtime, token, attachment, { maxBytes: 1024 }).pipe(Effect.asVoid)
                                : openAttachmentStream(runtime, token, attachment, { maxBytes: 1024 }).pipe(
                                      Effect.flatMap((source) => source.closeEffect),
                                  )
                        const fiber = yield* Effect.forkChild(
                            work.pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)),
                        )
                        yield* Effect.promise(() =>
                            vi.waitFor(() => expect(runtime.admission.diagnostics().queuedRequests).toBe(1)),
                        )
                        holdSlot()
                        for (let step = 0; step < yields; step++) yield* Effect.yieldNow
                        yield* Fiber.interrupt(fiber)
                        expect(runtime.admission.diagnostics().activeRequests).toBe(0)
                        expect(runtime.admission.diagnostics().queuedRequests).toBe(0)
                        expect(runtime.operations.size).toBe(0)
                        expect(runtime.controllers.size).toBe(0)
                    }
                }

                // Follow-up download still succeeds with the recovered single media slot
                const bytes = yield* downloadAttachment(runtime, token, attachment, { maxBytes: 1024 })
                expect([...bytes]).toEqual([1, 2, 3, 4])

                // 2. Closing runtime right as a queued media slot is granted fails with ClientClosedError without starting HTTP
                for (const kind of ["buffered", "stream"] as const) {
                    const closingRuntime = new RestRuntime({
                        uploadMaxBytes: 1024,
                        resolveInstance: () => Effect.succeed(testMediaInstance),
                        decodeMessage: () => undefined,
                        logical,
                        settings: { ...defaultRestConfiguration, mediaConcurrency: 1 },
                        http: async () => {
                            fetches++
                            return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 })
                        },
                    })
                    closingRuntime.instance = testMediaInstance
                    const beforeFetches = fetches
                    const holdSlot = yield* closingRuntime.admission.acquire({
                        route: "media:download",
                        bytes: 0,
                        rateLimited: false,
                        media: true,
                    })
                    const fiber = yield* Effect.forkChild(
                        kind === "buffered"
                            ? downloadAttachment(closingRuntime, token, attachment, { maxBytes: 1024 })
                            : openAttachmentStream(closingRuntime, token, attachment, { maxBytes: 1024 }),
                    )
                    yield* Effect.promise(() =>
                        vi.waitFor(() => expect(closingRuntime.admission.diagnostics().queuedRequests).toBe(1)),
                    )
                    // Simulate runtime.stop() flipping runtime.closed right before the slot grant resumes the download
                    closingRuntime.closed = true
                    holdSlot()
                    const exit = yield* Fiber.await(fiber)
                    expect(Exit.isFailure(exit)).toBe(true)
                    if (Exit.isFailure(exit)) {
                        const fail = exit.cause.reasons.find((reason) => reason._tag === "Fail")
                        expect(fail?._tag).toBe("Fail")
                        if (fail?._tag === "Fail") expect(fail.error).toBeInstanceOf(ClientClosedError)
                    }
                    expect(fetches).toBe(beforeFetches)
                    expect(closingRuntime.admission.diagnostics().activeRequests).toBe(0)
                    expect(closingRuntime.operations.size).toBe(0)
                    expect(closingRuntime.controllers.size).toBe(0)
                }
            }),
        ),
    )
})

const testDiscoveryDocument = {
    api_code_version: 7,
    endpoints: {
        api_public: "https://api.fluxer.test/v1",
        gateway: "wss://gateway.fluxer.test",
        media: "https://media.fluxer.test",
        static_cdn: "https://static.fluxer.test",
        webapp: "https://web.fluxer.test",
        invite: "https://invite.fluxer.test",
    },
    features: { presigned_attachment_uploads: false },
}

test("InstanceResolver recovers from pre-start interruption, closed scopes and shutdown while stopping", async () => {
    const config = instanceConfiguration({ url: "https://fluxer.test" })
    if ("_tag" in config) throw config

    // 1. Pre-start and op-boundary interruption never leaves #active stuck with stopping: true
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const scope = yield* Effect.scope
                const resolver = new InstanceResolver(config, scope, {
                    http: async () => Response.json(testDiscoveryDocument),
                })
                for (let yields = 0; yields < 12; yields++) {
                    const fiber = yield* Effect.forkChild(
                        resolver.resolve().pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)),
                    )
                    for (let step = 0; step < yields; step++) yield* Effect.yieldNow
                    yield* Fiber.interrupt(fiber)
                }
                const resolved = yield* resolver.resolve()
                expect(resolved.apiPublic).toBe("https://api.fluxer.test/v1")
                yield* resolver.shutdown()
            }),
        ),
    )

    // 2. Calling resolve() on a closed scope fails immediately with ClientClosedError without calling http
    await Effect.runPromise(
        Effect.gen(function* () {
            const closedScope = yield* Scope.make()
            yield* Scope.close(closedScope, Exit.void)
            let calls = 0
            const resolver = new InstanceResolver(config, closedScope, {
                http: async () => {
                    calls++
                    return Response.json(testDiscoveryDocument)
                },
            })
            const exit = yield* Effect.exit(resolver.resolve())
            expect(Exit.isFailure(exit)).toBe(true)
            if (Exit.isFailure(exit)) {
                const fail = exit.cause.reasons.find((reason) => reason._tag === "Fail")
                expect(fail?._tag === "Fail" && fail.error).toBeInstanceOf(ClientClosedError)
            }
            expect(calls).toBe(0)
        }),
    )

    // 3. Shutdown completes task.finished so a waiter queued behind a stopping discovery wakes up with ClientClosedError
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const scope = yield* Effect.scope
                const entered = Promise.withResolvers<void>()
                const releaseAbort = Promise.withResolvers<void>()
                const resolver = new InstanceResolver(config, scope, {
                    http: (_url, init) =>
                        new Promise<Response>((_resolve, reject) => {
                            entered.resolve()
                            init.signal!.addEventListener(
                                "abort",
                                () => {
                                    void releaseAbort.promise.then(() => reject(init.signal!.reason))
                                },
                                { once: true },
                            )
                        }),
                })
                const waiter1 = yield* Effect.forkChild(resolver.resolve())
                yield* Effect.promise(() => entered.promise)
                const interrupting = yield* Effect.forkChild(Fiber.interrupt(waiter1))
                yield* Effect.yieldNow
                const waiter2 = yield* Effect.forkChild(Effect.exit(resolver.resolve()))
                yield* Effect.yieldNow
                const shuttingDown = yield* Effect.forkChild(resolver.shutdown())
                releaseAbort.resolve()
                yield* Fiber.join(interrupting)
                yield* Fiber.join(shuttingDown)
                const exit2 = yield* Fiber.join(waiter2)
                expect(Exit.isFailure(exit2)).toBe(true)
                if (Exit.isFailure(exit2)) {
                    const fail = exit2.cause.reasons.find((reason) => reason._tag === "Fail")
                    expect(fail?._tag === "Fail" && fail.error).toBeInstanceOf(ClientClosedError)
                }
            }),
        ),
    )
})

test("client.connect interrupted before its worker starts resets to Disconnected so a later connect succeeds", async () => {
    const releaseGatewayBot = Promise.withResolvers<void>()
    try {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const test = yield* createTestClient()
                    const held = test.rest.respond("GET /gateway/bot", async () => {
                        await releaseGatewayBot.promise
                        return { body: { url: "wss://gateway.fluxer.com", shards: 1 } }
                    })

                    for (let yields = 0; yields < 12; yields++) {
                        const fiber = yield* Effect.forkChild(
                            test.client.connect().pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)),
                        )
                        for (let step = 0; step < yields; step++) yield* Effect.yieldNow
                        yield* Fiber.interrupt(fiber)
                        expect(test.client.state).toBe("Disconnected")
                    }

                    held.remove()
                    yield* test.client.connect()
                    expect(test.client.state).toBe("Connected")
                    expect(test.failures()).toEqual([])
                }),
            ),
        )
    } finally {
        releaseGatewayBot.resolve()
    }
})

test("OAuthOwner.#exchange interrupted at every op boundary never deadlocks release or shutdown", async () => {
    const config = instanceConfiguration({ url: "https://fluxer.test" })
    if ("_tag" in config) throw config
    const logging = loggingConfiguration(undefined, true)
    if ("_tag" in logging) throw logging

    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const scope = yield* Effect.scope
                const owner = new OAuthOwner("1", "secret", config, scope, logging, async (url) => {
                    if (url.endsWith("/.well-known/fluxer")) return Response.json(testDiscoveryDocument)
                    return Response.json({
                        id: "10",
                        username: "fixture",
                        discriminator: "0001",
                        global_name: null,
                        avatar: null,
                        avatar_color: null,
                        bot: false,
                        system: false,
                    })
                })

                // Warm discovery once so the loop exercises #exchange directly across every op boundary
                const initial = yield* owner.fetchIdentity("access-token")
                expect(initial.id).toBe("10")

                for (let yields = 0; yields < 24; yields++) {
                    const fiber = yield* Effect.forkChild(
                        owner.fetchIdentity("access-token").pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)),
                    )
                    for (let step = 0; step < yields; step++) yield* Effect.yieldNow
                    yield* Fiber.interrupt(fiber)
                }

                const followUp = yield* owner.fetchIdentity("access-token")
                expect(followUp.id).toBe("10")
                yield* owner.shutdown()
            }),
        ),
    )
})

test("nativeAttachmentStream and scoped openAttachmentStream never leak media slots or streams on interruption", async () => {
    const token = Redacted.make("fixture-token")
    const attachment = {
        id: "1",
        filename: "file.bin",
        size: 4,
        flags: 0,
        url: "https://media.fluxer.test/attachments/1/file.bin",
    }

    // 1. Direct scoped openAttachmentStream interrupted across every op boundary (immediate and queued)
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const scope = yield* Effect.scope
                const logical = yield* makeLogicalScheduler(scope)
                const runtime = new RestRuntime({
                    uploadMaxBytes: 1024,
                    resolveInstance: () => Effect.succeed(testMediaInstance),
                    decodeMessage: () => undefined,
                    logical,
                    settings: { ...defaultRestConfiguration, mediaConcurrency: 1 },
                    http: async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }),
                })
                runtime.instance = testMediaInstance

                for (let yields = 0; yields < 20; yields++) {
                    const fiber = yield* Effect.forkChild(
                        Effect.scoped(
                            Effect.gen(function* () {
                                const streamScope = yield* Effect.scope
                                const source = yield* openAttachmentStream(
                                    runtime,
                                    token,
                                    attachment,
                                    { maxBytes: 1024 },
                                    streamScope,
                                )
                                return yield* source.next
                            }),
                        ).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)),
                    )
                    for (let step = 0; step < yields; step++) yield* Effect.yieldNow
                    yield* Fiber.interrupt(fiber)
                    expect(runtime.admission.diagnostics().activeRequests).toBe(0)
                    expect(runtime.admission.diagnostics().queuedRequests).toBe(0)
                    expect(runtime.operations.size).toBe(0)
                    expect(runtime.downloads.size).toBe(0)
                    expect(runtime.controllers.size).toBe(0)
                }
            }),
        ),
    )

    // 2. Public client.attachments.stream interrupted across every op boundary never leaks slots or stalls drain
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const test = yield* createTestClient()
                const mediaAttachment = {
                    id: "1",
                    filename: "file.bin",
                    size: 4,
                    flags: 0,
                    url: "https://fluxerusercontent.com/attachments/1/file.bin",
                }
                test.rest.respond(
                    (request) => request.url === mediaAttachment.url,
                    () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }),
                )

                for (let yields = 0; yields < 24; yields++) {
                    const fiber = yield* Effect.forkChild(
                        test.client.attachments
                            .stream(mediaAttachment, { maxBytes: 1024 })
                            .pipe(Stream.runDrain, Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)),
                    )
                    for (let step = 0; step < yields; step++) yield* Effect.yieldNow
                    yield* Fiber.interrupt(fiber)
                    expect(test.client.diagnostics().rest.activeRequests).toBe(0)
                    expect(test.client.diagnostics().rest.queuedRequests).toBe(0)
                }

                const chunks = yield* test.client.attachments
                    .stream(mediaAttachment, { maxBytes: 1024 })
                    .pipe(Stream.runCollect)
                expect([...chunks].flatMap((chunk) => [...chunk])).toEqual([1, 2, 3, 4])
                yield* test.client.shutdown({ drainMs: 5_000 })
                expect(test.logs().map((record) => record.code)).not.toContain("lifecycle.drainTimedOut")
            }),
        ),
    )
})

test("keepTypingOperation never leaks host.typing entries when tasks finish before the refresh fiber starts", async () => {
    const logging = loggingConfiguration(undefined, true)
    if ("_tag" in logging) throw logging
    const typing = new Map<symbol, Fiber.Fiber<never, never>>()
    const host = {
        logging,
        typingClosed: Deferred.makeUnsafe<void>(),
        typing,
    } as unknown as ClientOperationHost<never>
    const sendTyping = () => Effect.void

    await Effect.runPromise(
        Effect.gen(function* () {
            // 1. Synchronous succeeding tasks
            for (let index = 0; index < 20; index++) {
                const result = yield* keepTypingOperation(host, sendTyping, "20", Effect.succeed(index))
                expect(result).toBe(index)
                expect(typing.size).toBe(0)
            }

            // 2. Synchronous failing task
            const failed = yield* Effect.exit(keepTypingOperation(host, sendTyping, "20", Effect.fail("task-failed")))
            expect(Exit.isFailure(failed)).toBe(true)
            expect(typing.size).toBe(0)

            // 3. Interrupted task across op boundaries
            for (let yields = 0; yields < 8; yields++) {
                const fiber = yield* Effect.forkChild(
                    keepTypingOperation(host, sendTyping, "20", Effect.never).pipe(
                        Effect.provideService(Scheduler.MaxOpsBeforeYield, 1),
                    ),
                )
                for (let step = 0; step < yields; step++) yield* Effect.yieldNow
                yield* Fiber.interrupt(fiber)
                expect(typing.size).toBe(0)
            }
        }),
    )
})

test("concurrent and repeated shutdown on InstanceResolver, OAuthOwner and WebhookOwner wait for cleanup and preserve cleanup defects", async () => {
    const config = instanceConfiguration({ url: "https://fluxer.test" })
    if ("_tag" in config) throw config
    const logging = loggingConfiguration(undefined, true)
    if ("_tag" in logging) throw logging

    const makeDefectingDiscovery = (defect: Error) => {
        const reading = Promise.withResolvers<void>()
        const cancelStarted = Promise.withResolvers<void>()
        const releaseCancel = Promise.withResolvers<void>()
        const http = async () =>
            new Response(
                new ReadableStream({
                    pull: async () => {
                        reading.resolve()
                        await new Promise<void>(() => undefined)
                    },
                    cancel: async () => {
                        cancelStarted.resolve()
                        await releaseCancel.promise
                        throw defect
                    },
                }),
                { status: 200 },
            )
        return { http, reading, cancelStarted, releaseCancel }
    }

    const expectDieDefect = (exit: Exit.Exit<void, never>, defect: Error) => {
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
            expect(Cause.hasDies(exit.cause)).toBe(true)
            const die = exit.cause.reasons.find((reason) => reason._tag === "Die")
            expect(die?._tag === "Die" && die.defect).toBe(defect)
        }
    }

    // 1. InstanceResolver
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const scope = yield* Effect.scope
                const defect = new Error("instance-discovery-cleanup-defect")
                const fixture = makeDefectingDiscovery(defect)
                const resolver = new InstanceResolver(config, scope, { http: fixture.http })
                const resolving = yield* Effect.forkChild(Effect.exit(resolver.resolve()))
                yield* Effect.promise(() => fixture.reading.promise)

                let firstDone = false
                let secondDone = false
                const first = yield* Effect.forkChild(
                    Effect.exit(resolver.shutdown()).pipe(Effect.tap(() => Effect.sync(() => (firstDone = true)))),
                )
                const second = yield* Effect.forkChild(
                    Effect.exit(resolver.shutdown()).pipe(Effect.tap(() => Effect.sync(() => (secondDone = true)))),
                )
                yield* Effect.promise(() => fixture.cancelStarted.promise)
                for (let step = 0; step < 5; step++) yield* Effect.yieldNow
                expect(firstDone).toBe(false)
                expect(secondDone).toBe(false)

                fixture.releaseCancel.resolve()
                const [exit1, exit2] = yield* Effect.all([Fiber.join(first), Fiber.join(second)])
                const late = yield* Effect.exit(resolver.shutdown())
                yield* Fiber.join(resolving)
                for (const exit of [exit1, exit2, late]) expectDieDefect(exit, defect)
            }),
        ),
    )

    // 2. OAuthOwner
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const scope = yield* Effect.scope
                const defect = new Error("oauth-discovery-cleanup-defect")
                const fixture = makeDefectingDiscovery(defect)
                const owner = new OAuthOwner("1", "secret", config, scope, logging, fixture.http)
                const pending = yield* Effect.forkChild(Effect.exit(owner.fetchIdentity("access-token")))
                yield* Effect.promise(() => fixture.reading.promise)

                let firstDone = false
                let secondDone = false
                const first = yield* Effect.forkChild(
                    Effect.exit(owner.shutdown()).pipe(Effect.tap(() => Effect.sync(() => (firstDone = true)))),
                )
                const second = yield* Effect.forkChild(
                    Effect.exit(owner.shutdown()).pipe(Effect.tap(() => Effect.sync(() => (secondDone = true)))),
                )
                yield* Effect.promise(() => fixture.cancelStarted.promise)
                for (let step = 0; step < 5; step++) yield* Effect.yieldNow
                expect(firstDone).toBe(false)
                expect(secondDone).toBe(false)

                fixture.releaseCancel.resolve()
                const [exit1, exit2] = yield* Effect.all([Fiber.join(first), Fiber.join(second)])
                const late = yield* Effect.exit(owner.shutdown())
                yield* Fiber.join(pending)
                for (const exit of [exit1, exit2, late]) expectDieDefect(exit, defect)
            }),
        ),
    )

    // 3. WebhookOwner
    const defect = new Error("webhook-discovery-cleanup-defect")
    const fixture = makeDefectingDiscovery(defect)
    vi.stubGlobal("fetch", fixture.http)
    try {
        await Effect.runPromise(
            Effect.gen(function* () {
                const owner = yield* makeWebhookClient(
                    { id: "100", token: "webhook-token", instance: { url: "https://fluxer.test" } },
                    true,
                )
                const pending = yield* Effect.forkChild(Effect.exit(owner.instance.resolve()))
                yield* Effect.promise(() => fixture.reading.promise)

                let firstDone = false
                let secondDone = false
                const first = yield* Effect.forkChild(
                    Effect.exit(owner.shutdown()).pipe(Effect.tap(() => Effect.sync(() => (firstDone = true)))),
                )
                const second = yield* Effect.forkChild(
                    Effect.exit(owner.shutdown()).pipe(Effect.tap(() => Effect.sync(() => (secondDone = true)))),
                )
                yield* Effect.promise(() => fixture.cancelStarted.promise)
                for (let step = 0; step < 5; step++) yield* Effect.yieldNow
                expect(firstDone).toBe(false)
                expect(secondDone).toBe(false)

                fixture.releaseCancel.resolve()
                const [exit1, exit2] = yield* Effect.all([Fiber.join(first), Fiber.join(second)])
                const late = yield* Effect.exit(owner.shutdown())
                yield* Fiber.join(pending)
                for (const exit of [exit1, exit2, late]) expectDieDefect(exit, defect)
            }),
        )
    } finally {
        vi.unstubAllGlobals()
    }
})
