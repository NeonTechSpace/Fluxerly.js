import { setImmediate as turn } from "node:timers/promises"
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Logger, References, Scope } from "effect"
import { err } from "neverthrow"
import { afterEach, expect, onTestFinished, test, vi } from "vitest"
import {
    commands as defaultCommands,
    type Client,
    type FailureReport,
    type LogRecord,
    type TypingStart,
} from "../../src/index.js"
import type { EventContext, EventInvocation } from "../../src/events.js"
import {
    commands as nativeCommands,
    createClient as createNativeClient,
    type Client as NativeClient,
    type FailureReport as NativeFailureReport,
} from "../../src/effect.js"
import { createTestClient as createDefaultTestClient } from "../../src/testing.js"
import { createTestClient as createNativeTestClient } from "../../src/effect-testing.js"
import type { ClientOwner } from "../../src/internal/client.js"
import { currentOwnedWorker, type OwnedWorker } from "../../src/internal/client/ownership.js"
import { clientServices } from "../../src/internal/client-registry.js"
import { makeOAuthOwner } from "../../src/internal/oauth.js"
import {
    currentCallbackRun,
    currentRejectionScope,
    fiberRejectionScope,
    inRejectionScope,
    RejectionScope,
    withoutRejectionScope,
} from "../../src/internal/rejection-scope.js"
import { createSupervisor } from "../../src/internal/supervisor.js"
import { makeWebhookClient } from "../../src/internal/webhooks.js"
import { platformSocketFactory } from "../../src/internal/transport/index.js"
import { describeBothApis, setup, type FixtureClientOptions, type Mode } from "../support/both-apis.js"
import type { ReceivedCommand } from "../support/gateway-server.js"
import { sdkClock } from "../support/client-clock.js"
import { startHostedLoopback, startInstance } from "../support/instance.js"
import { counters } from "../support/log-capture.js"

vi.mock("ws", (original) => import("../support/ws-redirect.js").then((ws) => ws.redirectWebSocket(original)))
afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

type AnyClient = Client | NativeClient

const typing = (channelId: string): TypingStart => Object.freeze({ channelId, userId: "30", timestamp: 1 })
const typingWire = (channelId: string) => ({ channel_id: channelId, user_id: "30", timestamp: 1 })

/** Offer one decoded event as if the given shard received it during the given session, in a frame of the given size */
function offer(client: AnyClient, channelId: string, bytes = 10, shardId = 0, sessionEpoch = 0) {
    const owner = clientServices(client) as unknown as ClientOwner
    owner.events.offer("typingStart", typing(channelId), bytes, shardId, sessionEpoch)
}

/** Register a typingStart handler in either API style, recording its payload and context */
async function handle(
    mode: Mode,
    client: AnyClient,
    record: (event: TypingStart, context: EventContext) => void,
    fail?: unknown,
) {
    if (mode === "default")
        return (client as Client).on("typingStart", (event, _signal, context) => {
            record(event, context)
            if (fail !== undefined) throw fail
        })
    const scope = Scope.makeUnsafe()
    onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)))
    return Effect.runPromise(
        (client as NativeClient)
            .on("typingStart", (event, context) =>
                Effect.suspend(() => {
                    record(event, context)
                    return fail === undefined ? Effect.void : Effect.fail(fail)
                }),
            )
            .pipe(Scope.provide(scope)),
    )
}

/** Register middleware built from before and after steps around next, in either API style */
async function use(
    mode: Mode,
    client: AnyClient,
    steps: {
        readonly before?: (invocation: EventInvocation) => void
        readonly after?: (invocation: EventInvocation) => void
        readonly skip?: (invocation: EventInvocation) => boolean
        readonly fail?: unknown
    },
): Promise<{ close(): Promise<void> }> {
    if (mode === "default") {
        const registration = (client as Client).use(async (invocation, next) => {
            steps.before?.(invocation)
            if (!steps.skip?.(invocation)) await next()
            steps.after?.(invocation)
            if (steps.fail !== undefined) throw steps.fail
        })
        return { close: async () => registration.close() }
    }
    const scope = Scope.makeUnsafe()
    onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)))
    const registration = await Effect.runPromise(
        (client as NativeClient)
            .use((invocation, next) =>
                Effect.gen(function* () {
                    steps.before?.(invocation)
                    if (!steps.skip?.(invocation)) yield* next
                    steps.after?.(invocation)
                    if (steps.fail !== undefined) return yield* Effect.fail(steps.fail)
                }),
            )
            .pipe(Scope.provide(scope)),
    )
    return { close: () => Effect.runPromise(registration.close()) }
}

async function reportingClient(mode: Mode) {
    const reports: (FailureReport | NativeFailureReport)[] = []
    const onError =
        mode === "default"
            ? (report: FailureReport) => void reports.push(report)
            : (report: NativeFailureReport) => Effect.sync(() => void reports.push(report))
    const client = await setup(mode, { onError } as FixtureClientOptions)
    return { client, reports }
}

describeBothApis("handler context", (mode) => {
    test("carries the receiving shard and the byte length of each received frame", async () => {
        const clock = sdkClock()
        const { gateway } = await startHostedLoopback({
            gateway: { ready: (identify: ReceivedCommand) => ({ shard: identify.d.shard }) },
        })
        const client = await setup(mode, { sharding: { totalShards: 2 } })
        const received: [string, EventContext][] = []
        await handle(mode, client, (event, context) => void received.push([event.channelId, context]))
        const connecting =
            mode === "default"
                ? (client as Client).connect().then((result) => expect(result.isOk()).toBe(true))
                : Effect.runPromise((client as NativeClient).connect())
        // The SDK starts the second shard's session one second after the first
        await clock.waiting(1_000)
        await clock.advance(1_000)
        await connecting

        const socketOf = (shardId: number) => {
            const identify = gateway.commands.find((command) => command.op === 2 && command.d.shard[0] === shardId)!
            return gateway.sockets[identify.connection]!
        }
        // Sequence numbers above READY's keep each session moving forward
        const frames = [
            { shardId: 1, frame: { op: 0, s: 50, t: "TYPING_START", d: typingWire("21") } },
            { shardId: 0, frame: { op: 0, s: 51, t: "TYPING_START", d: { ...typingWire("20"), guild_id: "4" } } },
        ]
        for (const { shardId, frame } of frames) gateway.send(frame, socketOf(shardId))
        await vi.waitFor(() => expect(received).toHaveLength(2))
        const byChannel = new Map(received)
        // Each shard's first session takes the next client-wide epoch
        const sessionEpochs = new Map(client.shards.map((shard) => [shard.shardId, shard.sessionEpoch]))
        expect([...sessionEpochs.values()].toSorted()).toEqual([1, 2])
        for (const { shardId, frame } of frames) {
            const context = byChannel.get(frame.d.channel_id)!
            expect(context).toEqual({
                shardId,
                sessionEpoch: sessionEpochs.get(shardId),
                receipt: expect.any(Number),
                receivedBytes: Buffer.byteLength(JSON.stringify(frame)),
            })
            expect(Object.isFrozen(context)).toBe(true)
        }
        // One client-wide count numbers the events of both shards from 1
        expect([...byChannel.values()].map((context) => context.receipt).toSorted()).toEqual([1, 2])
    })

    test("numbers events from 1 across shards in receive order, with the same number for every handler of an event", async () => {
        const client = await setup(mode)
        const first: [string, EventContext][] = []
        const second: [string, EventContext][] = []
        await handle(mode, client, (event, context) => void first.push([event.channelId, context]))
        await handle(mode, client, (event, context) => void second.push([event.channelId, context]))
        offer(client, "20", 10, 0)
        offer(client, "21", 10, 1)
        offer(client, "22", 10, 0)
        await vi.waitFor(() => expect(first.length + second.length).toBe(6))
        const receipts = (seen: [string, EventContext][]) =>
            Object.fromEntries(seen.map(([channelId, context]) => [channelId, context.receipt]))
        expect(receipts(first)).toEqual({ "20": 1, "21": 2, "22": 3 })
        expect(receipts(second)).toEqual(receipts(first))
        expect(Object.isFrozen(first[0]![1])).toBe(true)
    })

    test("keeps the number an event was given while it waits behind a slower handler", async () => {
        const client = await setup(mode)
        const gate = Promise.withResolvers<void>()
        const order: [string, number][] = []
        // Only the first event waits, so the later event finishes first although it arrived second
        if (mode === "default")
            (client as Client).on(
                "typingStart",
                async (event, _signal, context) => {
                    if (event.channelId === "20") await gate.promise
                    order.push([event.channelId, context.receipt])
                },
                { concurrency: 2 },
            )
        else {
            const scope = Scope.makeUnsafe()
            onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)))
            await Effect.runPromise(
                (client as NativeClient)
                    .on(
                        "typingStart",
                        (event, context) =>
                            Effect.gen(function* () {
                                if (event.channelId === "20") yield* Effect.promise(() => gate.promise)
                                order.push([event.channelId, context.receipt])
                            }),
                        { concurrency: 2 },
                    )
                    .pipe(Scope.provide(scope)),
            )
        }
        offer(client, "20")
        offer(client, "21")
        await vi.waitFor(() => expect(order).toEqual([["21", 2]]))
        gate.resolve()
        await vi.waitFor(() =>
            expect(order).toEqual([
                ["21", 2],
                ["20", 1],
            ]),
        )
    })
})

describeBothApis("event middleware", (mode) => {
    test("runs around handlers in registration order, including handlers registered earlier", async () => {
        const client = await setup(mode)
        const order: string[] = []
        const invocations: EventInvocation[] = []
        const subscription = await handle(mode, client, (event, context) =>
            order.push(`handler ${event.channelId} shard ${context.shardId}`),
        )
        await use(mode, client, {
            before: (invocation) => {
                invocations.push(invocation)
                order.push("outer before")
            },
            after: () => order.push("outer after"),
        })
        await use(mode, client, { before: () => order.push("inner before"), after: () => order.push("inner after") })
        offer(client, "20", 64, 3, 7)
        await vi.waitFor(() => expect(order).toHaveLength(5))
        expect(order).toEqual(["outer before", "inner before", "handler 20 shard 3", "inner after", "outer after"])
        expect(invocations).toEqual([
            {
                event: "typingStart",
                payload: typing("20"),
                context: { shardId: 3, sessionEpoch: 7, receipt: 1, receivedBytes: 64 },
                subscriptionId: subscription.id,
            },
        ])
        expect(Object.isFrozen(invocations[0])).toBe(true)
    })

    test("skips the handler when next is not called and stops applying after close", async () => {
        const client = await setup(mode)
        const handled: string[] = []
        await handle(mode, client, (event) => void handled.push(event.channelId))
        const registration = await use(mode, client, {
            skip: (invocation) => invocation.event === "typingStart" && invocation.payload.channelId === "20",
        })
        offer(client, "20")
        offer(client, "21")
        await vi.waitFor(() => expect(handled).toEqual(["21"]))
        await registration.close()
        offer(client, "20")
        await vi.waitFor(() => expect(handled).toEqual(["21", "20"]))
    })

    test("reports middleware and handler failures like handler failures, without letting middleware hide them", async () => {
        const { client, reports } = await reportingClient(mode)
        const handlerError = new Error("handler broke")
        const middlewareError = new Error("middleware broke")
        const after: string[] = []
        const subscription = await handle(mode, client, () => undefined, handlerError)
        await use(mode, client, { after: () => after.push("ran after a failed handler"), fail: middlewareError })
        offer(client, "20")
        await vi.waitFor(() => expect(reports).toHaveLength(2))
        expect(after).toEqual(["ran after a failed handler"])
        expect(reports.map((report) => [report.kind, report.error, report.event, report.subscriptionId])).toEqual([
            ["handler", handlerError, "typingStart", subscription.id],
            ["handler", middlewareError, "typingStart", subscription.id],
        ])
        expect(counters(client).handlerFailures).toBe(2)
    })
})

test("default middleware that returns an Err result or calls next after finishing is reported", async () => {
    const { client, reports } = await reportingClient("default")
    const defaultClient = client as Client
    const handled: string[] = []
    await handle("default", client, (event) => void handled.push(event.channelId))
    const returned = new Error("middleware returned Err")
    let late: (() => Promise<void>) | undefined
    defaultClient.use((invocation, next) => {
        if (invocation.event === "typingStart" && invocation.payload.channelId === "21") {
            late = next
            return undefined
        }
        return next().then(() => err(returned))
    })
    offer(client, "20")
    offer(client, "21")
    await vi.waitFor(() => expect(reports).toHaveLength(1))
    expect(reports[0]).toMatchObject({ kind: "handler", error: returned })
    await late!()
    await vi.waitFor(() => expect(reports).toHaveLength(2))
    expect(reports[1]!.error).toMatchObject({ _tag: "ConfigurationError" })
    expect(handled).toEqual(["20"])
})

test("default middleware receives the handler's cancellation signal", async () => {
    const client = (await setup("default")) as Client
    const signals: AbortSignal[] = []
    const subscription = client.on("typingStart", () => new Promise(() => undefined))
    client.use((_invocation, next, signal) => {
        signals.push(signal)
        return next()
    })
    offer(client, "20")
    await vi.waitFor(() => expect(signals).toHaveLength(1))
    expect(signals[0]!.aborted).toBe(false)
    subscription.close()
    expect((await subscription.waitForClose()).isOk()).toBe(true)
    expect(signals[0]!.aborted).toBe(true)
})

test("native middleware runs with its registration services while next keeps the handler's services", async () => {
    class Label extends Context.Service<Label, string>()("fixture/Label") {}
    const client = (await setup("native")) as NativeClient
    const seen: string[] = []
    const scope = Scope.makeUnsafe()
    onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)))
    await Effect.runPromise(
        client
            .on("typingStart", () =>
                Effect.gen(function* () {
                    seen.push(`handler ${yield* Label}`)
                }),
            )
            .pipe(Effect.provide(Layer.succeed(Label, "handler services")), Scope.provide(scope)),
    )
    await Effect.runPromise(
        client
            .use((_invocation, next) =>
                Effect.gen(function* () {
                    seen.push(`middleware ${yield* Label}`)
                    yield* next
                }),
            )
            .pipe(Effect.provide(Layer.succeed(Label, "middleware services")), Scope.provide(scope)),
    )
    offer(client, "20")
    await vi.waitFor(() => expect(seen).toHaveLength(2))
    expect(seen).toEqual(["middleware middleware services", "handler handler services"])
})

test("default middleware starting next without awaiting cancels downstream handlers and awaits cleanup on close and shutdown", async () => {
    // 1. Default handler cancelled via subscription.close(), and repeated next() observes the same run once
    const client = (await setup("default")) as Client
    const middlewareSignals: AbortSignal[] = []
    const handlerSignals: AbortSignal[] = []
    const handlerStarted = Promise.withResolvers<void>()
    let handlerRuns = 0
    const subscription = client.on("typingStart", (_event, signal) => {
        handlerRuns++
        handlerSignals.push(signal)
        handlerStarted.resolve()
        return new Promise<void>(() => undefined)
    })
    let sameNextPromise = false
    client.use((_invocation, next, signal) => {
        middlewareSignals.push(signal)
        const first = next()
        const second = next()
        sameNextPromise = first === second
        // Intentionally do not await next()
        return undefined
    })
    offer(client, "20")
    await handlerStarted.promise
    expect(sameNextPromise).toBe(true)
    expect(handlerRuns).toBe(1)
    expect(middlewareSignals[0]!.aborted).toBe(false)
    expect(handlerSignals[0]!.aborted).toBe(false)
    subscription.close()
    expect((await subscription.waitForClose()).isOk()).toBe(true)
    expect(middlewareSignals[0]!.aborted).toBe(true)
    expect(handlerSignals[0]!.aborted).toBe(true)
    expect(handlerRuns).toBe(1)

    // 2. Unawaited next() awaits async downstream Effect cleanup before waitForClose() settles
    const cleanupClient = (await setup("default")) as Client
    const cleanupOwner = clientServices(cleanupClient) as unknown as ClientOwner
    const cleanupScope = Scope.makeUnsafe()
    onTestFinished(() => Effect.runPromise(Scope.close(cleanupScope, Exit.void)))
    const entered = Promise.withResolvers<void>()
    const cleanupStarted = Promise.withResolvers<void>()
    const releaseCleanup = Promise.withResolvers<void>()
    let cleanupFinished = false
    const source = await Effect.runPromise(
        cleanupOwner.events.on("typingStart", {
            handler: () =>
                Effect.suspend(() => {
                    entered.resolve()
                    return Effect.never
                }).pipe(
                    Effect.onInterrupt(() =>
                        Effect.promise(async () => {
                            cleanupStarted.resolve()
                            await releaseCleanup.promise
                            cleanupFinished = true
                        }),
                    ),
                ),
            scope: cleanupScope,
        }),
    )
    cleanupClient.use((_invocation, next) => {
        void next()
        return undefined
    })
    offer(cleanupClient, "21")
    await entered.promise
    let closeSettled = false
    source.stop()
    const waiting = Effect.runPromise(Deferred.await(source.closed)).then(() => {
        closeSettled = true
    })
    await cleanupStarted.promise
    for (let index = 0; index < 3; index++) await turn()
    expect(cleanupFinished).toBe(false)
    expect(closeSettled).toBe(false)
    releaseCleanup.resolve()
    await waiting
    expect(cleanupFinished).toBe(true)
    expect(closeSettled).toBe(true)

    // 3. Unawaited next() also cancels downstream work and awaits cleanup on client.shutdown()
    const shutdownClient = (await setup("default")) as Client
    const shutdownOwner = clientServices(shutdownClient) as unknown as ClientOwner
    const shutdownScope = Scope.makeUnsafe()
    onTestFinished(() => Effect.runPromise(Scope.close(shutdownScope, Exit.void)))
    const shutdownStarted = Promise.withResolvers<void>()
    const shutdownCleanupStarted = Promise.withResolvers<void>()
    const releaseShutdownCleanup = Promise.withResolvers<void>()
    let shutdownCleanupFinished = false
    await Effect.runPromise(
        shutdownOwner.events.on("typingStart", {
            handler: () =>
                Effect.suspend(() => {
                    shutdownStarted.resolve()
                    return Effect.never
                }).pipe(
                    Effect.onInterrupt(() =>
                        Effect.promise(async () => {
                            shutdownCleanupStarted.resolve()
                            await releaseShutdownCleanup.promise
                            shutdownCleanupFinished = true
                        }),
                    ),
                ),
            scope: shutdownScope,
        }),
    )
    shutdownClient.use((_invocation, next) => {
        void next()
        return undefined
    })
    offer(shutdownClient, "22")
    await shutdownStarted.promise
    let shutdownSettled = false
    const shuttingDown = Promise.resolve(shutdownClient.shutdown()).then(() => {
        shutdownSettled = true
    })
    await shutdownCleanupStarted.promise
    for (let index = 0; index < 3; index++) await turn()
    expect(shutdownCleanupFinished).toBe(false)
    expect(shutdownSettled).toBe(false)
    releaseShutdownCleanup.resolve()
    await shuttingDown
    expect(shutdownCleanupFinished).toBe(true)
    expect(shutdownSettled).toBe(true)
})

test("default middleware throwing before next finishes cancels downstream work on close and reports errors on normal completion", async () => {
    // 1. Synchronous throw after void next() still cancels downstream handler on close
    const closeClient = (await setup("default")) as Client
    const handlerStarted = Promise.withResolvers<void>()
    let middlewareSignal: AbortSignal | undefined
    let handlerSignal: AbortSignal | undefined
    const subscription = closeClient.on("typingStart", (_event, signal) => {
        handlerSignal = signal
        handlerStarted.resolve()
        return new Promise<void>(() => undefined)
    })
    closeClient.use((_invocation, next, signal) => {
        middlewareSignal = signal
        void next()
        throw new Error("sync middleware throw before next settled")
    })
    offer(closeClient, "20")
    await handlerStarted.promise
    expect(middlewareSignal!.aborted).toBe(false)
    expect(handlerSignal!.aborted).toBe(false)
    subscription.close()
    expect((await subscription.waitForClose()).isOk()).toBe(true)
    expect(middlewareSignal!.aborted).toBe(true)
    expect(handlerSignal!.aborted).toBe(true)

    // 2. Async rejection after void next() holds the slot until downstream finishes, then reports the middleware error
    const { client, reports } = await reportingClient("default")
    const defaultClient = client as Client
    const releaseHandler = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    let handlerFinished = false
    const middlewareError = new Error("async middleware rejection before next settled")
    defaultClient.on("typingStart", async () => {
        entered.resolve()
        await releaseHandler.promise
        handlerFinished = true
    })
    defaultClient.use(async (_invocation, next) => {
        void next()
        await turn()
        throw middlewareError
    })
    offer(defaultClient, "21")
    await entered.promise
    for (let index = 0; index < 3; index++) await turn()
    expect(handlerFinished).toBe(false)
    expect(reports).toEqual([])
    releaseHandler.resolve()
    await vi.waitFor(() => expect(reports).toHaveLength(1))
    expect(handlerFinished).toBe(true)
    expect(reports[0]).toMatchObject({ kind: "handler", error: middlewareError })
})

test.each(["awaited", "unawaited"] as const)(
    "default middleware (%s next) forwards downstream cleanup defects into subscription cleanup reporting",
    async (mode) => {
        const client = (await setup("default")) as Client
        const owner = clientServices(client) as unknown as ClientOwner
        const scope = Scope.makeUnsafe()
        onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)))
        const cleanupError = new Error(`downstream cleanup defect (${mode})`)
        const started = Promise.withResolvers<void>()
        const source = await Effect.runPromise(
            owner.events.on("typingStart", {
                handler: () =>
                    Effect.suspend(() => {
                        started.resolve()
                        return Effect.never
                    }).pipe(Effect.onInterrupt(() => Effect.die(cleanupError))),
                scope,
            }),
        )
        client.use((_invocation, next) => {
            if (mode === "awaited") return next()
            void next()
            return undefined
        })
        offer(client, "20")
        await started.promise
        source.stop()
        const exit = await Effect.runPromiseExit(Deferred.await(source.closed))
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
            expect(Cause.hasDies(exit.cause)).toBe(true)
            const defect = exit.cause.reasons.find((reason) => reason._tag === "Die")
            expect(defect?._tag).toBe("Die")
            if (defect?._tag === "Die") expect(defect.defect).toBe(cleanupError)
        }
    },
)

test("native middleware registered inside a handler preserves registration services without overwriting the live owned worker or rejection scope", async () => {
    class RegistrationTag extends Context.Service<RegistrationTag, string>()("test/RegistrationMiddlewareTag") {}
    const client = (await setup("native")) as NativeClient
    const registrationScope = Scope.makeUnsafe()
    const subScope = Scope.makeUnsafe()
    onTestFinished(() => Effect.runPromise(Scope.close(registrationScope, Exit.void)))
    onTestFinished(() => Effect.runPromise(Scope.close(subScope, Exit.void)))

    let firstWorker: OwnedWorker | undefined
    let firstRejection: RejectionScope | undefined
    let middlewareWorker: OwnedWorker | undefined
    let middlewareRejection: RejectionScope | undefined
    let middlewareTag: string | undefined
    let secondWorker: OwnedWorker | undefined
    let secondRejection: RejectionScope | undefined
    const registered = Deferred.makeUnsafe<void>()
    const secondDone = Deferred.makeUnsafe<void>()
    const shutdownEntered = Deferred.makeUnsafe<void>()

    await Effect.runPromise(
        client
            .on("typingStart", (event) =>
                Effect.withFiber((fiber) =>
                    Effect.gen(function* () {
                        if (event.channelId === "1") {
                            firstWorker = currentOwnedWorker(fiber.context)
                            firstRejection = fiberRejectionScope(fiber.context)
                            yield* client
                                .use((invocation, next) =>
                                    Effect.withFiber((mwFiber) =>
                                        Effect.gen(function* () {
                                            if (invocation.event !== "typingStart") return yield* next
                                            if (invocation.payload.channelId === "2") {
                                                middlewareWorker = currentOwnedWorker(mwFiber.context)
                                                middlewareRejection = fiberRejectionScope(mwFiber.context)
                                                middlewareTag = yield* RegistrationTag
                                                yield* next
                                                return
                                            }
                                            if (invocation.payload.channelId === "3") {
                                                Deferred.doneUnsafe(shutdownEntered, Effect.void)
                                                return yield* client.shutdown()
                                            }
                                            yield* next
                                        }),
                                    ),
                                )
                                .pipe(
                                    Scope.provide(registrationScope),
                                    Effect.provideService(RegistrationTag, "from-registration"),
                                )
                            Deferred.doneUnsafe(registered, Effect.void)
                            return
                        }
                        if (event.channelId === "2") {
                            secondWorker = currentOwnedWorker(fiber.context)
                            secondRejection = fiberRejectionScope(fiber.context)
                            Deferred.doneUnsafe(secondDone, Effect.void)
                        }
                    }),
                ),
            )
            .pipe(Scope.provide(subScope)),
    )

    offer(client, "1")
    await Effect.runPromise(Deferred.await(registered))
    expect(firstWorker).toBeDefined()
    expect(firstRejection).toBeDefined()

    offer(client, "2")
    await Effect.runPromise(Deferred.await(secondDone))
    expect(secondWorker).toBeDefined()
    expect(secondRejection).toBeDefined()
    expect(secondWorker).not.toBe(firstWorker)
    expect(secondRejection).not.toBe(firstRejection)
    expect(middlewareTag).toBe("from-registration")
    expect(middlewareWorker).toBe(secondWorker)
    expect(middlewareRejection).toBe(secondRejection)

    // Self-shutdown from middleware registered inside an earlier handler still uses the live invocation's owned worker
    offer(client, "3")
    await Effect.runPromise(Deferred.await(shutdownEntered))
    await vi.waitFor(() => expect(client.state).toBe("Closed"))
})

test("callbacks registered from inside a live native handler drop the registering handler's RejectionScope and emit 403 rest.rejected immediately", async () => {
    const forbidden = () => ({ status: 403, body: { code: "MISSING_PERMISSIONS", message: "Missing Permissions" } })
    const records: LogRecord[] = []
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const registrationScope = yield* Scope.make()
                const test = yield* createNativeTestClient({
                    gateway: { ignoredEvents: [] },
                    logging: { dedupe: false, sink: (record) => void records.push(record) },
                })
                test.rest.respond("POST /channels/:id/messages", forbidden)

                const channelId = test.fixtures.ids.channel
                const registerChannelId = test.fixtures.nextId()
                const subTargetChannelId = test.fixtures.nextId()
                const targetMessageId = test.fixtures.nextId()
                const registered = yield* Deferred.make<void>()
                const releaseOuter = yield* Deferred.make<void>()
                const taskDone = yield* Deferred.make<void>()
                const readyDone = yield* Deferred.make<void>()
                const subErrorDone = yield* Deferred.make<void>()
                const routerErrorDone = yield* Deferred.make<void>()
                const msgCollectorDone = yield* Deferred.make<void>()
                const reactCollectorDone = yield* Deferred.make<void>()

                let outerWorker: OwnedWorker | undefined
                let outerRejection: RejectionScope | undefined
                const observed = new Map<
                    string,
                    { readonly worker: OwnedWorker | undefined; readonly rejection: RejectionScope | undefined }
                >()

                const triggerForbidden = (label: string, done: Deferred.Deferred<void>) =>
                    Effect.withFiber((fiber) =>
                        Effect.gen(function* () {
                            observed.set(label, {
                                worker: currentOwnedWorker(fiber.context),
                                rejection: fiberRejectionScope(fiber.context),
                            })
                            yield* Effect.exit(test.client.messages.send(channelId, { content: label }))
                            yield* Deferred.succeed(done, undefined)
                        }),
                    )

                yield* test.client.on("typingStart", (event) =>
                    Effect.withFiber((fiber) =>
                        Effect.gen(function* () {
                            if (event.channelId !== registerChannelId) return
                            outerWorker = currentOwnedWorker(fiber.context)
                            outerRejection = fiberRejectionScope(fiber.context)

                            yield* test.client.schedule(triggerForbidden("schedule", taskDone), { delayMs: 0 })

                            yield* test.client
                                .on(
                                    "typingStart",
                                    (inner) =>
                                        inner.channelId === subTargetChannelId
                                            ? Effect.fail(new Error("sub-failure"))
                                            : Effect.void,
                                    {
                                        partition: (inner) => inner.channelId,
                                        partitionReady: (key) =>
                                            key === subTargetChannelId
                                                ? triggerForbidden("partitionReady", readyDone)
                                                : Effect.void,
                                        onError: () => triggerForbidden("subscriptionOnError", subErrorDone),
                                    },
                                )
                                .pipe(Scope.provide(registrationScope))

                            const router = nativeCommands
                                .create({ prefix: "!" })
                                .register({ name: "boom", execute: () => Effect.fail(new Error("cmd-failure")) })
                            yield* router
                                .attach(test.client, {
                                    onError: () => triggerForbidden("routerOnError", routerErrorDone),
                                })
                                .pipe(Scope.provide(registrationScope))

                            yield* test.client.messages
                                .collect(channelId, {
                                    maxMessages: 1,
                                    filter: (message) => message.content === "collect-msg",
                                    onMessage: () => triggerForbidden("messageCollector", msgCollectorDone),
                                })
                                .pipe(Scope.provide(registrationScope))

                            yield* test.client.messages
                                .collectReactions(
                                    { id: targetMessageId, channelId },
                                    {
                                        maxReactions: 1,
                                        onReaction: () => triggerForbidden("reactionCollector", reactCollectorDone),
                                    },
                                )
                                .pipe(Scope.provide(registrationScope))

                            yield* Deferred.succeed(registered, undefined)
                            // Keep the registering handler and its RejectionScope open while every registered callback runs
                            yield* Deferred.await(releaseOuter)
                        }),
                    ),
                )

                yield* test.ready()
                yield* test.emit("TYPING_START", typingWire(registerChannelId))
                yield* Deferred.await(registered)
                expect(outerWorker).toBeDefined()
                expect(outerRejection).toBeDefined()

                // Trigger every registered callback while the registering handler is still active
                yield* test.emit("TYPING_START", typingWire(subTargetChannelId))
                yield* test.emit(
                    "MESSAGE_CREATE",
                    test.fixtures.message({ id: test.fixtures.nextId(), channel_id: channelId, content: "!boom" }),
                )
                yield* test.emit(
                    "MESSAGE_CREATE",
                    test.fixtures.message({
                        id: test.fixtures.nextId(),
                        channel_id: channelId,
                        content: "collect-msg",
                    }),
                )
                yield* test.emit("MESSAGE_REACTION_ADD", {
                    channel_id: channelId,
                    message_id: targetMessageId,
                    user_id: test.fixtures.ids.user,
                    emoji: { name: "👍" },
                })

                yield* Effect.all([
                    Deferred.await(taskDone),
                    Deferred.await(readyDone),
                    Deferred.await(subErrorDone),
                    Deferred.await(routerErrorDone),
                    Deferred.await(msgCollectorDone),
                    Deferred.await(reactCollectorDone),
                ])

                // Every 403 rest.rejected Warn must already be emitted while the registering handler is still open
                const rejectedBeforeOuterEnds = records.filter((record) => record.code === "rest.rejected")
                expect(rejectedBeforeOuterEnds).toHaveLength(6)

                for (const label of [
                    "schedule",
                    "partitionReady",
                    "subscriptionOnError",
                    "routerOnError",
                    "messageCollector",
                    "reactionCollector",
                ]) {
                    const entry = observed.get(label)
                    expect(entry, label).toBeDefined()
                    expect(entry!.rejection, `${label} must not inherit RejectionScope`).toBeUndefined()
                    expect(entry!.worker, `${label} must not inherit registering OwnedWorker`).not.toBe(outerWorker)
                }

                yield* Deferred.succeed(releaseOuter, undefined)
                yield* Scope.close(registrationScope, Exit.void)
                expect(test.failures()).toEqual([])
            }),
        ),
    )
})

test("native clients, schedulers, connect workers, discovery, supervisors and self-shutdown started inside a handler drop RejectionScope and OwnedWorker", async () => {
    const { instance, gateway } = await startInstance()
    const observed = new Map<
        string,
        { readonly worker: OwnedWorker | undefined; readonly rejection: RejectionScope | undefined }
    >()
    const recordFiber = (label: string, fiber: Fiber.Fiber<unknown, unknown> | undefined) => {
        if (!fiber) return
        observed.set(label, {
            worker: currentOwnedWorker(fiber.context),
            rejection: fiberRejectionScope(fiber.context),
        })
    }
    const effectLogger = Logger.make((entry) => {
        const annotations = entry.fiber.getRef(References.CurrentLogAnnotations)
        const code = annotations["fluxerly.code"]
        if (code === "lifecycle.shutdown" || code === "lifecycle.shutdownComplete")
            recordFiber(String(code), entry.fiber)
    })

    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const outerScope = yield* Scope.make()
                const innerScope = yield* Scope.make()
                const outer = yield* createNativeClient({
                    token: "outer-handler-client-token",
                    instance: { url: instance, allowInsecure: true },
                    logging: { dedupe: false },
                }).pipe(Scope.provide(outerScope))

                const channelId = "400"
                const innerDone = yield* Deferred.make<void>()
                const innerHookDone = yield* Deferred.make<void>()
                const innerTimerDone = yield* Deferred.make<void>()
                const discoverySeen = yield* Deferred.make<void>()
                const countSeen = yield* Deferred.make<void>()
                const releaseOuter = yield* Deferred.make<void>()
                let outerWorker: OwnedWorker | undefined
                let outerRejection: RejectionScope | undefined
                let innerClient!: NativeClient

                yield* outer
                    .on("typingStart", (event) =>
                        Effect.withFiber((fiber) =>
                            Effect.gen(function* () {
                                if (event.channelId !== channelId) return
                                outerWorker = currentOwnedWorker(fiber.context)
                                outerRejection = fiberRejectionScope(fiber.context)

                                // 1. Client created inside a handler strips RejectionScope and OwnedWorker from setup, scheduler, discovery and connect worker
                                innerClient = yield* createNativeClient({
                                    token: "inner-handler-client-token",
                                    instance: { url: instance, allowInsecure: true },
                                    logging: { dedupe: false },
                                    onError: () =>
                                        Effect.withFiber((hookFiber) =>
                                            Effect.sync(() => {
                                                recordFiber("innerOnError", hookFiber)
                                                Deferred.doneUnsafe(innerHookDone, Effect.void)
                                            }),
                                        ),
                                    transport: {
                                        fetch: (url, init) => {
                                            if (url.endsWith("/.well-known/fluxer")) {
                                                recordFiber("discovery", Fiber.getCurrent())
                                                Deferred.doneUnsafe(discoverySeen, Effect.void)
                                            }
                                            return fetch(url, init)
                                        },
                                        webSocket: (url, options) => {
                                            recordFiber("connectWorker", Fiber.getCurrent())
                                            return platformSocketFactory(url, options)
                                        },
                                    },
                                }).pipe(Scope.provide(innerScope))

                                const innerOwner = clientServices(innerClient) as unknown as ClientOwner
                                observed.set("innerLoggingContext", {
                                    worker: innerOwner.logging.context
                                        ? currentOwnedWorker(innerOwner.logging.context)
                                        : undefined,
                                    rejection: innerOwner.logging.context
                                        ? fiberRejectionScope(innerOwner.logging.context)
                                        : undefined,
                                })

                                // Trigger LogicalScheduler timer callback on the inner client
                                innerOwner.logical.set(
                                    () => {
                                        recordFiber("logicalScheduler", Fiber.getCurrent())
                                        Deferred.doneUnsafe(innerTimerDone, Effect.void)
                                    },
                                    0,
                                    "test",
                                )

                                // Trigger client-level onError hook on the inner client
                                innerOwner.failures.report({ kind: "observer", error: new Error("inner fault") })

                                // Trigger shared InstanceResolver discovery and connect worker from inside the handler
                                yield* innerClient.connect()

                                // 2. Native supervisor created and auto-counted inside a handler strips RejectionScope and OwnedWorker
                                const sup = yield* createSupervisor(
                                    {
                                        entry: "/tmp/unused-supervisor-entry.js",
                                        totalShards: "auto",
                                        processes: 1,
                                        token: "supervisor-handler-client-token",
                                        instance: { url: instance, allowInsecure: true },
                                        transport: {
                                            fetch: (url, init) => {
                                                if (url.includes("/users/@me/guilds")) {
                                                    recordFiber("supervisorCount", Fiber.getCurrent())
                                                    Deferred.doneUnsafe(countSeen, Effect.void)
                                                    return new Promise<Response>((_resolve, reject) => {
                                                        init.signal?.addEventListener("abort", () =>
                                                            reject(init.signal?.reason ?? new Error("aborted")),
                                                        )
                                                    })
                                                }
                                                return fetch(url, init)
                                            },
                                        },
                                    },
                                    true,
                                )
                                const supStart = yield* Effect.forkChild(Effect.exit(sup.start()))
                                yield* Deferred.await(countSeen)
                                yield* sup.shutdown()
                                yield* Fiber.await(supStart)

                                yield* Deferred.succeed(innerDone, undefined)
                                yield* Deferred.await(releaseOuter)
                                // 3. Self-shutdown forked from inside the handler also drops RejectionScope and OwnedWorker
                                return yield* outer.shutdown()
                            }),
                        ),
                    )
                    .pipe(Scope.provide(outerScope))

                yield* outer.connect()
                offer(outer, channelId)
                yield* Effect.all([
                    Deferred.await(innerDone),
                    Deferred.await(innerHookDone),
                    Deferred.await(innerTimerDone),
                    Deferred.await(discoverySeen),
                ])

                expect(outerWorker).toBeDefined()
                expect(outerRejection).toBeDefined()
                expect(gateway.commands.length).toBeGreaterThan(0)

                for (const label of [
                    "innerLoggingContext",
                    "logicalScheduler",
                    "discovery",
                    "connectWorker",
                    "supervisorCount",
                ]) {
                    const entry = observed.get(label)
                    expect(entry, label).toBeDefined()
                    expect(entry!.rejection, `${label} must not inherit RejectionScope`).toBeUndefined()
                    expect(entry!.worker, `${label} must not inherit OwnedWorker`).toBeUndefined()
                }
                const hookEntry = observed.get("innerOnError")
                expect(hookEntry).toBeDefined()
                expect(hookEntry!.rejection).toBeUndefined()
                expect(hookEntry!.worker).not.toBe(outerWorker)

                yield* Deferred.succeed(releaseOuter, undefined)
                yield* outer.waitForClose()
                yield* outer.shutdown()
                for (const label of ["lifecycle.shutdown", "lifecycle.shutdownComplete"]) {
                    const entry = observed.get(label)
                    expect(entry, label).toBeDefined()
                    expect(entry!.rejection, `${label} must not inherit RejectionScope`).toBeUndefined()
                    expect(entry!.worker, `${label} must not inherit OwnedWorker`).toBeUndefined()
                }

                yield* innerClient.shutdown()
                yield* Scope.close(innerScope, Exit.void)
                yield* Scope.close(outerScope, Exit.void)
            }),
        ).pipe(Effect.withLogger(effectLogger)),
    )
})

test("native webhook and OAuth clients created inside a handler drop RejectionScope and OwnedWorker from logging.context", async () => {
    class CreationTag extends Context.Service<CreationTag, string>()("test/WebhookOAuthCreationTag") {}
    const observed = new Map<
        string,
        {
            readonly worker: OwnedWorker | undefined
            readonly rejection: RejectionScope | undefined
            readonly tag: string | undefined
        }
    >()
    const effectLogger = Logger.make((entry) => {
        const annotations = entry.fiber.getRef(References.CurrentLogAnnotations)
        const label = annotations["fluxerly.probe"]
        if (typeof label === "string") {
            observed.set(label, {
                worker: currentOwnedWorker(entry.fiber.context),
                rejection: fiberRejectionScope(entry.fiber.context),
                tag:
                    Context.getOption(entry.fiber.context, CreationTag)._tag === "Some"
                        ? Context.getUnsafe(entry.fiber.context, CreationTag)
                        : undefined,
            })
        }
    })

    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const outerScope = yield* Scope.make()
                const oauthScope = yield* Scope.make()
                const test = yield* createNativeTestClient({
                    gateway: { ignoredEvents: [] },
                }).pipe(Scope.provide(outerScope))

                const channelId = test.fixtures.nextId()
                const done = yield* Deferred.make<void>()
                let outerWorker: OwnedWorker | undefined
                let outerRejection: RejectionScope | undefined
                let webhookContext: Context.Context<never> | undefined
                let oauthContext: Context.Context<never> | undefined

                yield* test.client
                    .on("typingStart", (event) =>
                        Effect.withFiber((fiber) =>
                            Effect.gen(function* () {
                                if (event.channelId !== channelId) return
                                outerWorker = currentOwnedWorker(fiber.context)
                                outerRejection = fiberRejectionScope(fiber.context)

                                const webhook = yield* makeWebhookClient(
                                    { id: "100", token: "webhook-context-secret" },
                                    true,
                                ).pipe(Effect.provideService(CreationTag, "webhook-tag"))
                                webhookContext = webhook.logging.context
                                webhook.logging.log({
                                    level: "info",
                                    category: "rest",
                                    code: "rest.request",
                                    message: "Webhook probe",
                                    fields: { probe: "webhookLog" },
                                })
                                yield* webhook.shutdown()

                                const oauth = yield* makeOAuthOwner(
                                    { clientId: "200", clientSecret: "oauth-context-secret" },
                                    oauthScope,
                                    true,
                                ).pipe(Effect.provideService(CreationTag, "oauth-tag"))
                                oauthContext = oauth.logging.context
                                oauth.logging.log({
                                    level: "info",
                                    category: "rest",
                                    code: "rest.request",
                                    message: "OAuth probe",
                                    fields: { probe: "oauthLog" },
                                })
                                yield* oauth.shutdown()

                                yield* Deferred.succeed(done, undefined)
                            }),
                        ),
                    )
                    .pipe(Scope.provide(outerScope))

                yield* test.ready()
                yield* test.emit("TYPING_START", typingWire(channelId))
                yield* Deferred.await(done)

                expect(outerWorker).toBeDefined()
                expect(outerRejection).toBeDefined()

                for (const [label, ctx, expectedTag] of [
                    ["webhookContext", webhookContext, "webhook-tag"],
                    ["oauthContext", oauthContext, "oauth-tag"],
                ] as const) {
                    expect(ctx, label).toBeDefined()
                    expect(currentOwnedWorker(ctx!), `${label} must not inherit OwnedWorker`).toBeUndefined()
                    expect(fiberRejectionScope(ctx!), `${label} must not inherit RejectionScope`).toBeUndefined()
                    expect(Context.getUnsafe(ctx!, CreationTag)).toBe(expectedTag)
                }

                for (const [label, expectedTag] of [
                    ["webhookLog", "webhook-tag"],
                    ["oauthLog", "oauth-tag"],
                ] as const) {
                    const entry = observed.get(label)
                    expect(entry, label).toBeDefined()
                    expect(entry!.worker, `${label} must not inherit OwnedWorker`).toBeUndefined()
                    expect(entry!.rejection, `${label} must not inherit RejectionScope`).toBeUndefined()
                    expect(entry!.tag).toBe(expectedTag)
                }

                yield* Scope.close(oauthScope, Exit.void)
                yield* Scope.close(outerScope, Exit.void)
                expect(test.failures()).toEqual([])
            }),
        ).pipe(Effect.withLogger(effectLogger)),
    )
})

test("withoutRejectionScope and inRejectionScope(undefined) exit an active ambient RejectionScope", async () => {
    const outer = new RejectionScope()
    const seen = await inRejectionScope(outer, async () => {
        const before = currentRejectionScope()
        const exitedSync = withoutRejectionScope(() => ({
            rejection: currentRejectionScope(),
            run: currentCallbackRun(),
        }))
        const exitedAsync = await withoutRejectionScope(async () => {
            await Promise.resolve()
            return { rejection: currentRejectionScope(), run: currentCallbackRun() }
        })
        const clearedSync = inRejectionScope(undefined, () => ({
            rejection: currentRejectionScope(),
            run: currentCallbackRun(),
        }))
        const clearedAsync = await inRejectionScope(undefined, async () => {
            await Promise.resolve()
            return { rejection: currentRejectionScope(), run: currentCallbackRun() }
        })
        const after = currentRejectionScope()
        return { before, exitedSync, exitedAsync, clearedSync, clearedAsync, after }
    })
    outer.end()

    expect(seen.before).toBe(outer)
    expect(seen.after).toBe(outer)
    expect(seen.exitedSync).toEqual({ rejection: undefined, run: undefined })
    expect(seen.exitedAsync).toEqual({ rejection: undefined, run: undefined })
    expect(seen.clearedSync).toEqual({ rejection: undefined, run: undefined })
    expect(seen.clearedAsync).toEqual({ rejection: undefined, run: undefined })
})

test("independent default-API callbacks do not inherit an active handler RejectionScope or have 403 rest.rejected warnings suppressed or claimed", async () => {
    const forbidden = () => ({ status: 403, body: { code: "MISSING_PERMISSIONS", message: "Missing Permissions" } })
    const records: LogRecord[] = []
    const test = createDefaultTestClient({
        gateway: { ignoredEvents: [] },
        cache: { messages: true },
        logging: { dedupe: false, sink: (record) => void records.push(record) },
    })
    onTestFinished(() => test.shutdown())

    const clientErrorDone = Promise.withResolvers<void>()
    const stateDone = Promise.withResolvers<void>()
    const readyDone = Promise.withResolvers<void>()
    const subErrorDone = Promise.withResolvers<void>()
    const routerErrorDone = Promise.withResolvers<void>()
    const msgCollectorDone = Promise.withResolvers<void>()
    const reactCollectorDone = Promise.withResolvers<void>()
    const cacheChangeDone = Promise.withResolvers<void>()
    const allTriggered = Promise.withResolvers<void>()
    const releaseOuter = Promise.withResolvers<void>()

    const channelId = test.fixtures.ids.channel
    const registerChannelId = test.fixtures.nextId()
    const subTargetChannelId = test.fixtures.nextId()
    const targetMessageId = test.fixtures.nextId()

    let outerScope: RejectionScope | undefined
    const observed = new Map<
        string,
        {
            readonly rejection: RejectionScope | undefined
            readonly callbackRun: ReturnType<typeof currentCallbackRun>
        }
    >()
    const capturedErrors = new Map<string, unknown>()

    const labels = [
        "partitionReady",
        "subscriptionOnError",
        "routerOnError",
        "clientOnError",
        "messageCollector",
        "reactionCollector",
        "observeState",
        "cacheOnChange",
    ] as const
    const triggerForbidden = async (label: string, done: PromiseWithResolvers<void>) => {
        observed.set(label, {
            rejection: currentRejectionScope(),
            callbackRun: currentCallbackRun(),
        })
        const result = await test.client.messages.send(channelId, { content: label })
        if (result.isErr()) capturedErrors.set(label, result.error)
        done.resolve()
    }

    const hookTest = createDefaultTestClient({
        gateway: { ignoredEvents: [] },
        onError: () => triggerForbidden("clientOnError", clientErrorDone),
    })
    onTestFinished(() => hookTest.shutdown())
    const stateTest = createDefaultTestClient({ gateway: { ignoredEvents: [] } })
    onTestFinished(() => stateTest.shutdown())

    test.rest.respond("POST /channels/:id/messages", forbidden)
    await test.ready()
    await hookTest.ready()
    await stateTest.ready()

    const hookOwner = clientServices(hookTest.client) as unknown as ClientOwner
    let stateTriggered = false
    stateTest.client.observeState((state) => {
        if ((state === "Closing" || state === "Closed") && !stateTriggered) {
            stateTriggered = true
            return triggerForbidden("observeState", stateDone)
        }
        return undefined
    })
    // Let the initial "Connected" delivery settle before triggering shutdown from inside the handler
    await turn()

    let cacheTriggered = false
    test.client.cache.onChange((change) => {
        if (change.kind !== "messages" || cacheTriggered) return
        cacheTriggered = true
        return triggerForbidden("cacheOnChange", cacheChangeDone)
    })

    const subErrorChannelId = test.fixtures.nextId()

    test.client.on("typingStart", async (event) => {
        if (event.channelId !== registerChannelId) return
        outerScope = currentRejectionScope()

        // Register and trigger independent callbacks while this handler's AsyncLocalStorage RejectionScope is active
        test.client.on("typingStart", () => undefined, {
            partition: (inner) => inner.channelId,
            partitionReady: (key) =>
                key === subTargetChannelId ? triggerForbidden("partitionReady", readyDone) : undefined,
        })
        test.client.on(
            "typingStart",
            (inner) => {
                if (inner.channelId === subErrorChannelId) throw new Error("sub-failure")
            },
            {
                onError: () => triggerForbidden("subscriptionOnError", subErrorDone),
            },
        )
        defaultCommands
            .create({ prefix: "!" })
            .register({
                name: "boom",
                execute: () => {
                    throw new Error("cmd-failure")
                },
            })
            .attach(test.client, {
                onError: () => triggerForbidden("routerOnError", routerErrorDone),
            })
        test.client.messages.collect(channelId, {
            maxMessages: 1,
            filter: (message) => message.content === "collect-msg",
            onMessage: () => triggerForbidden("messageCollector", msgCollectorDone),
        })
        test.client.messages.collectReactions(
            { id: targetMessageId, channelId },
            {
                maxReactions: 1,
                onReaction: () => triggerForbidden("reactionCollector", reactCollectorDone),
            },
        )

        test.emit("TYPING_START", typingWire(subTargetChannelId))
        test.emit("TYPING_START", typingWire(subErrorChannelId))
        test.emit(
            "MESSAGE_CREATE",
            test.fixtures.message({ id: test.fixtures.nextId(), channel_id: channelId, content: "!boom" }),
        )
        test.emit(
            "MESSAGE_CREATE",
            test.fixtures.message({
                id: test.fixtures.nextId(),
                channel_id: channelId,
                content: "collect-msg",
            }),
        )
        test.emit("MESSAGE_REACTION_ADD", {
            channel_id: channelId,
            message_id: targetMessageId,
            user_id: test.fixtures.ids.user,
            emoji: { name: "👍" },
        })
        hookOwner.failures.report({ kind: "observer", error: new Error("client-error") })
        void stateTest.client.shutdown()

        allTriggered.resolve()
        // Keep this handler's RejectionScope open while every callback runs, then fail with one of their 403 errors
        await releaseOuter.promise
        throw capturedErrors.get("cacheOnChange")
    })

    test.emit("TYPING_START", typingWire(registerChannelId))
    await allTriggered.promise
    await Promise.all([
        readyDone.promise,
        subErrorDone.promise,
        routerErrorDone.promise,
        clientErrorDone.promise,
        msgCollectorDone.promise,
        reactCollectorDone.promise,
        stateDone.promise,
        cacheChangeDone.promise,
    ])

    expect(outerScope).toBeDefined()
    const leakedRejection = labels.filter((label) => observed.get(label)?.rejection !== undefined)
    const leakedRun = labels.filter((label) => observed.get(label)?.callbackRun !== undefined)
    expect(leakedRejection).toEqual([])
    expect(leakedRun).toEqual([])
    for (const label of labels) {
        const entry = observed.get(label)
        expect(entry, label).toBeDefined()
        expect(capturedErrors.get(label), `${label} must observe 403 error`).toBeDefined()
    }

    // Every 403 rest.rejected Warn must already be logged while the unrelated outer handler is still running
    expect(records.filter((record) => record.code === "rest.rejected")).toHaveLength(labels.length)

    // Failing the outer handler with a callback's 403 error must not claim or suppress the callback's warning
    releaseOuter.resolve()
    await test.idle()
    expect(records.filter((record) => record.code === "rest.rejected")).toHaveLength(labels.length)
    expect(test.failures()).toHaveLength(1)
})

test("default-API message cleanup onProgress callbacks do not inherit an active handler RejectionScope or have 403 rest.rejected warnings suppressed or claimed", async () => {
    const forbidden = () => ({ status: 403, body: { code: "MISSING_PERMISSIONS", message: "Missing Permissions" } })
    const records: LogRecord[] = []
    const test = createDefaultTestClient({
        gateway: { ignoredEvents: [] },
        logging: { dedupe: false, sink: (record) => void records.push(record) },
    })
    onTestFinished(() => test.shutdown())

    const channelId = test.fixtures.ids.channel
    const authorId = test.fixtures.ids.user
    const triggerChannelId = test.fixtures.nextId()
    const releaseOuter = Promise.withResolvers<void>()
    const cleanupsDone = Promise.withResolvers<void>()
    const callbackDone = [
        Promise.withResolvers<void>(),
        Promise.withResolvers<void>(),
        Promise.withResolvers<void>(),
        Promise.withResolvers<void>(),
    ]
    let bulkDeleteAttempts = 0

    test.rest.respond("POST /channels/:id/messages", forbidden)
    test.rest.respond("GET /channels/:id/messages", () => {
        const olderId = test.fixtures.nextId()
        const newerId = test.fixtures.nextId()
        return {
            status: 200,
            body: [
                test.fixtures.message({
                    id: newerId,
                    channel_id: channelId,
                    author: test.fixtures.user({ id: authorId, username: "fixture" }),
                }),
                test.fixtures.message({
                    id: olderId,
                    channel_id: channelId,
                    author: test.fixtures.user({ id: authorId, username: "fixture" }),
                }),
            ],
        }
    })
    test.rest.respond("POST /channels/:id/messages/bulk-delete", () => {
        bulkDeleteAttempts++
        return bulkDeleteAttempts === 1 ? { status: 204 } : { status: 400, body: { message: "bulk delete rejected" } }
    })

    await test.ready()

    let outerScope: RejectionScope | undefined
    let outerScopeAfter: RejectionScope | undefined
    const observed: {
        readonly state: string
        readonly syncRejection: RejectionScope | undefined
        readonly syncCallbackRun: ReturnType<typeof currentCallbackRun>
        asyncRejection?: RejectionScope | undefined
        asyncCallbackRun?: ReturnType<typeof currentCallbackRun>
    }[] = []
    const capturedErrors: unknown[] = []

    const onProgress = (event: { readonly state: string }) => {
        const index = observed.length
        const entry: {
            readonly state: string
            readonly syncRejection: RejectionScope | undefined
            readonly syncCallbackRun: ReturnType<typeof currentCallbackRun>
            asyncRejection?: RejectionScope | undefined
            asyncCallbackRun?: ReturnType<typeof currentCallbackRun>
        } = {
            state: event.state,
            syncRejection: currentRejectionScope(),
            syncCallbackRun: currentCallbackRun(),
        }
        observed.push(entry)
        return (async () => {
            await Promise.resolve()
            entry.asyncRejection = currentRejectionScope()
            entry.asyncCallbackRun = currentCallbackRun()
            const result = await test.client.messages.send(channelId, { content: `progress-${event.state}-${index}` })
            if (result.isErr()) capturedErrors.push(result.error)
            callbackDone[index]?.resolve()
        })()
    }

    test.client.on("typingStart", async (event) => {
        if (event.channelId !== triggerChannelId) return
        outerScope = currentRejectionScope()

        const firstPreview = await test.client.messages.previewCleanup(channelId, {
            authorId,
            maxScanned: 10,
            maxSelected: 2,
        })
        if (firstPreview.isErr()) throw firstPreview.error
        const firstCleanup = await test.client.messages.cleanup(firstPreview.value, { onProgress })
        if (firstCleanup.isErr()) throw firstCleanup.error

        const secondPreview = await test.client.messages.previewCleanup(channelId, {
            authorId,
            maxScanned: 10,
            maxSelected: 2,
        })
        if (secondPreview.isErr()) throw secondPreview.error
        const secondCleanup = await test.client.messages.cleanup(secondPreview.value, { onProgress })
        expect(secondCleanup.isErr()).toBe(true)

        outerScopeAfter = currentRejectionScope()
        cleanupsDone.resolve()
        await releaseOuter.promise
        throw capturedErrors[0]
    })

    test.emit("TYPING_START", typingWire(triggerChannelId))
    await cleanupsDone.promise
    await Promise.all(callbackDone.map((gate) => gate.promise))

    expect(outerScope).toBeDefined()
    expect(outerScopeAfter).toBe(outerScope)
    expect(observed.map((entry) => entry.state)).toEqual(["submitting", "submitted", "submitting", "failed"])
    for (const entry of observed) {
        expect(entry.syncRejection, `${entry.state} sync rejection`).toBeUndefined()
        expect(entry.syncCallbackRun, `${entry.state} sync callbackRun`).toBeUndefined()
        expect(entry.asyncRejection, `${entry.state} async rejection`).toBeUndefined()
        expect(entry.asyncCallbackRun, `${entry.state} async callbackRun`).toBeUndefined()
    }
    expect(capturedErrors).toHaveLength(4)

    // Every 403 rest.rejected Warn must already be logged while the outer handler is still open
    expect(records.filter((record) => record.code === "rest.rejected")).toHaveLength(4)

    // Failing the outer handler with an onProgress callback's 403 error must not claim or suppress its warning
    releaseOuter.resolve()
    await test.idle()
    expect(records.filter((record) => record.code === "rest.rejected")).toHaveLength(4)
    expect(test.failures()).toHaveLength(1)
})
