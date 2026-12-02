import { Cause, Deferred, Effect, Exit, Logger, References, Scope, Stream, Tracer } from "effect"
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest"
import { ConfigurationError, type FailureReport, type LogRecord } from "../../src/index.js"
import { createTestClient } from "../../src/testing.js"
import { createTestClient as createNativeTestClient } from "../../src/effect-testing.js"
import { EventBus } from "../../src/internal/events.js"
import { ClientLogger, loggingConfiguration } from "../../src/internal/logging.js"
import { captureLogs } from "../support/log-capture.js"
import { sdkClock } from "../support/client-clock.js"

afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

describe("EventSource and EventBus queue depth diagnostics", () => {
    test("tracks pendingBytes on EventSource and aggregates queuedEvents and queuedBytes in EventBus.diagnostics()", async () => {
        const bus = new EventBus()
        const sourceA = await Effect.runPromise(bus.open("messageDelete"))
        const sourceB = await Effect.runPromise(bus.open("messageDelete"))
        expect(sourceA.pendingBytes).toBe(0)
        expect(bus.diagnostics()).toMatchObject({ subscriptions: 2, queuedEvents: 0, queuedBytes: 0 })

        bus.offer("messageDelete", { id: "10", channelId: "20" }, 128, 1)
        bus.offer("messageDelete", { id: "11", channelId: "20" }, 256, 1)
        expect(sourceA.pendingBytes).toBe(384)
        expect(sourceB.pendingBytes).toBe(384)
        expect(bus.diagnostics()).toMatchObject({
            subscriptions: 2,
            queuedEvents: 4,
            queuedBytes: 768,
        })

        // Reading one event from sourceA reduces only sourceA's pending count and bytes
        const first = await Effect.runPromise(sourceA.next())
        expect(first).toEqual({ id: "10", channelId: "20" })
        expect(sourceA.pendingBytes).toBe(256)
        expect(bus.diagnostics()).toMatchObject({
            subscriptions: 2,
            queuedEvents: 3,
            queuedBytes: 640,
        })

        // Stopping sourceB drops its queued events and bytes from diagnostics immediately
        sourceB.stop()
        expect(sourceB.pendingBytes).toBe(0)
        expect(bus.diagnostics()).toMatchObject({
            subscriptions: 1,
            queuedEvents: 1,
            queuedBytes: 256,
        })

        sourceA.stop()
        expect(bus.diagnostics()).toMatchObject({
            subscriptions: 0,
            queuedEvents: 0,
            queuedBytes: 0,
        })
    })
})

describe("hungHandlerMs watchdog warnings", () => {
    test("validates hungHandlerMs bounds with ConfigurationError in both default and native clients", async () => {
        const defaultTest = createTestClient()
        onTestFinished(() => defaultTest.shutdown())
        for (const bad of [0, -1, 1.5, Number.NaN, "slow", 2_147_483_648]) {
            expect(() =>
                defaultTest.client.on("messageDelete", () => undefined, { hungHandlerMs: bad as never }),
            ).toThrow(expect.objectContaining({ _tag: "ConfigurationError", field: "hungHandlerMs" }))
        }

        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const nativeTest = yield* createNativeTestClient()
                    for (const bad of [0, -1, 1.5, "slow", 2_147_483_648]) {
                        const exit = yield* Effect.exit(
                            nativeTest.client.on("messageDelete", () => Effect.void, { hungHandlerMs: bad as never }),
                        )
                        expect(Exit.isFailure(exit)).toBe(true)
                        if (Exit.isFailure(exit)) {
                            expect(Cause.squash(exit.cause)).toMatchObject({
                                _tag: "ConfigurationError",
                                field: "hungHandlerMs",
                            })
                        }
                    }
                }),
            ),
        )
    })

    test("emits Warn events.handlerHung without interrupting the handler, and stays silent when handler finishes in time", async () => {
        const clock = sdkClock()
        const logs = captureLogs()
        const logger = loggingConfiguration(logs.logging, false) as ClientLogger
        const bus = new EventBus(() => logger)
        const scope = Scope.makeUnsafe()
        const entered = Deferred.makeUnsafe<void>()
        const release = Deferred.makeUnsafe<void>()
        const finished = Deferred.makeUnsafe<void>()
        let completedNormally = false

        try {
            await Effect.runPromise(
                bus.on("messageDelete", {
                    options: { hungHandlerMs: 500 },
                    handler: (event) =>
                        Effect.gen(function* () {
                            if (event.id === "fast") return
                            yield* Deferred.succeed(entered, undefined)
                            yield* Deferred.await(release)
                            completedNormally = true
                            yield* Deferred.succeed(finished, undefined)
                        }),
                    onError: () => Effect.void,
                    scope,
                }),
            )

            // Fast handler finishes before threshold -> zero hung warnings
            bus.offer("messageDelete", { id: "fast", channelId: "20" }, 10, 2)
            await clock.advance(100)
            expect(logs.withCode("events.handlerHung")).toEqual([])

            // Slow handler crosses hungHandlerMs -> Warn emitted with structured fields, handler stays alive
            bus.offer("messageDelete", { id: "slow", channelId: "20" }, 10, 3)
            await Effect.runPromise(Deferred.await(entered))
            await clock.advance(600)

            const warnings = logs.withCode("events.handlerHung")
            expect(warnings).toHaveLength(1)
            expect(warnings[0]).toMatchObject({
                level: "warn",
                category: "events",
                code: "events.handlerHung",
                fields: {
                    event: "messageDelete",
                    subscriptionId: expect.any(String),
                    elapsedMs: expect.any(Number),
                    shardId: 3,
                },
            })
            expect((warnings[0]!.fields!.elapsedMs as number) >= 500).toBe(true)

            // Releasing the handler completes cleanly with zero interruption
            await Effect.runPromise(Deferred.succeed(release, undefined))
            await Effect.runPromise(Deferred.await(finished))
            expect(completedNormally).toBe(true)
        } finally {
            await Effect.runPromise(Scope.close(scope, Exit.void))
        }
    })

    test("default client.on honors hungHandlerMs end-to-end", async () => {
        const records: LogRecord[] = []
        const entered = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        let finished = false
        const testClient = createTestClient({
            logging: { sink: (record) => void records.push(record) },
        })
        onTestFinished(() => testClient.shutdown())

        testClient.client.on(
            "messageCreate",
            async () => {
                entered.resolve()
                await release.promise
                finished = true
            },
            { hungHandlerMs: 40 },
        )
        await testClient.ready()
        testClient.emit("MESSAGE_CREATE", testClient.fixtures.message({ content: "slow" }))
        await entered.promise
        await vi.waitFor(() => expect(records.some((r) => r.code === "events.handlerHung")).toBe(true))
        const hung = records.find((r) => r.code === "events.handlerHung")!
        expect(hung.level).toBe("warn")
        expect(hung.fields).toMatchObject({ event: "messageCreate", shardId: 0 })

        release.resolve()
        await testClient.idle()
        expect(finished).toBe(true)
    })

    test("interrupting a handler cancels its hungHandlerMs watchdog cleanly with no post-interruption warning", async () => {
        const clock = sdkClock()
        const logs = captureLogs()
        const logger = loggingConfiguration(logs.logging, false) as ClientLogger
        const bus = new EventBus(() => logger)

        for (const preCloseAdvanceMs of [0, 200]) {
            const scope = Scope.makeUnsafe()
            const entered = Deferred.makeUnsafe<void>()
            await Effect.runPromise(
                bus.on("messageDelete", {
                    options: { hungHandlerMs: 500 },
                    handler: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
                    onError: () => Effect.void,
                    scope,
                }),
            )

            bus.offer("messageDelete", { id: `interrupted-${preCloseAdvanceMs}`, channelId: "20" }, 10, 0)
            await Effect.runPromise(Deferred.await(entered))
            if (preCloseAdvanceMs > 0) await clock.advance(preCloseAdvanceMs)
            expect(logs.withCode("events.handlerHung")).toEqual([])

            // Close the subscription Scope to interrupt the running handler before hungHandlerMs elapses
            await Effect.runPromise(Scope.close(scope, Exit.void))

            // Advance well past hungHandlerMs: the scoped watchdog was cancelled atomically and never warns
            await clock.advance(1_000)
            expect(logs.withCode("events.handlerHung")).toEqual([])
        }
    })
})

describe("fluxerly.event.handle OTel span error status without double-reporting", () => {
    test("marks span failed for direct handler failure, middleware-wrapped handler failure and middleware failure with exactly one report", async () => {
        for (const scenario of ["direct", "wrapped", "middleware", "success"] as const) {
            const spans: Tracer.Span[] = []
            const reports: FailureReport[] = []
            const tracer = Tracer.make({
                span: (options) => {
                    const span = Tracer.nativeTracer.span(options)
                    spans.push(span)
                    return span
                },
            })
            const boom = new TypeError(`boom-${scenario}`)

            await Effect.runPromise(
                Effect.gen(function* () {
                    const testClient = yield* createNativeTestClient()
                    if (scenario === "wrapped" || scenario === "middleware") {
                        yield* testClient.client.use((_ctx, next) =>
                            scenario === "middleware" ? Effect.fail(boom) : next,
                        )
                    }
                    yield* testClient.client.on(
                        "messageCreate",
                        () => (scenario === "success" ? Effect.void : Effect.fail(boom)),
                        { onError: (report) => Effect.sync(() => void reports.push(report)) },
                    )
                    yield* testClient.ready()
                    yield* testClient.emit("MESSAGE_CREATE", testClient.fixtures.message({ content: scenario }))
                    yield* testClient.idle()
                }).pipe(Effect.scoped, Effect.provideService(Tracer.Tracer, tracer)),
            )

            const handleSpans = spans.filter((span) => span.name === "fluxerly.event.handle")
            expect(handleSpans).toHaveLength(1)
            const span = handleSpans[0]!
            expect(span.status._tag).toBe("Ended")
            if (span.status._tag === "Ended") {
                if (scenario === "success") {
                    expect(Exit.isSuccess(span.status.exit)).toBe(true)
                    expect(reports).toEqual([])
                } else {
                    expect(Exit.isFailure(span.status.exit)).toBe(true)
                    if (Exit.isFailure(span.status.exit)) {
                        const squashed = Cause.squash(span.status.exit.cause) as Error
                        expect(squashed.name).toBe("TypeError")
                        expect(squashed.message).toBe(`boom-${scenario}`)
                    }
                    // Zero double-reporting: onError receives the failure exactly once
                    expect(reports).toHaveLength(1)
                    expect(reports[0]!.error).toBe(boom)
                }
            }
        }
    })

    test("masks secrets in OTel ReportedSpanFailure without attaching unmasked cause, and propagates fiber context to events.handlerHung", async () => {
        const secret = "bot-secret-token-xyz-98765"
        const spans: Tracer.Span[] = []
        const tracer = Tracer.make({
            span: (options) => {
                const span = Tracer.nativeTracer.span(options)
                spans.push(span)
                return span
            },
        })

        await Effect.runPromise(
            Effect.gen(function* () {
                const testClient = yield* createNativeTestClient({ token: secret })
                yield* testClient.client.on(
                    "messageCreate",
                    () => {
                        const err = new Error(`Failed with ${secret} and Bearer header-secret-token-1234567890`)
                        err.stack = `Error: leaked ${secret}\n    at handler (${secret}.ts:1:1)`
                        return Effect.fail(err)
                    },
                    { onError: () => Effect.void },
                )
                yield* testClient.ready()
                yield* testClient.emit("MESSAGE_CREATE", testClient.fixtures.message({ content: "fail-secret" }))
                yield* testClient.idle()
            }).pipe(Effect.scoped, Effect.provideService(Tracer.Tracer, tracer)),
        )

        const failedSpan = spans.find(
            (span) =>
                span.name === "fluxerly.event.handle" &&
                span.status._tag === "Ended" &&
                Exit.isFailure(span.status.exit),
        )
        expect(failedSpan).toBeDefined()
        if (failedSpan && failedSpan.status._tag === "Ended" && Exit.isFailure(failedSpan.status.exit)) {
            const squashed = Cause.squash(failedSpan.status.exit.cause) as Error & Record<string, unknown>
            expect(squashed.message).not.toContain(secret)
            expect(squashed.message).not.toContain("header-secret-token-1234567890")
            expect(squashed.stack ?? "").not.toContain(secret)
            expect(squashed.cause).toBeUndefined()
            expect("reportedCause" in squashed).toBe(false)
            expect(Object.keys(squashed)).not.toContain("reportedCause")
        }

        // Hostile Error getters (throwing name/message/stack and non-string values) never throw or double-report
        const hostileSpans: Tracer.Span[] = []
        const hostileReports: FailureReport[] = []
        const hostileTracer = Tracer.make({
            span: (options) => {
                const span = Tracer.nativeTracer.span(options)
                hostileSpans.push(span)
                return span
            },
        })
        await Effect.runPromise(
            Effect.gen(function* () {
                const testClient = yield* createNativeTestClient()
                let invocation = 0
                yield* testClient.client.on(
                    "messageCreate",
                    () => {
                        invocation += 1
                        if (invocation === 1) {
                            const throwing = new Error("base")
                            Object.defineProperty(throwing, "name", {
                                get() {
                                    throw new Error("hostile name getter")
                                },
                            })
                            Object.defineProperty(throwing, "message", {
                                get() {
                                    throw new Error("hostile message getter")
                                },
                            })
                            Object.defineProperty(throwing, "stack", {
                                get() {
                                    throw new Error("hostile stack getter")
                                },
                            })
                            return Effect.fail(throwing)
                        }
                        const nonString = Object.assign(new Error("base"), {
                            name: 42 as unknown as string,
                            message: null as unknown as string,
                            stack: { bad: true } as unknown as string,
                        })
                        return Effect.fail(nonString)
                    },
                    { onError: (report) => Effect.sync(() => void hostileReports.push(report)) },
                )
                yield* testClient.ready()
                yield* testClient.emit("MESSAGE_CREATE", testClient.fixtures.message({ content: "hostile-1" }))
                yield* testClient.emit("MESSAGE_CREATE", testClient.fixtures.message({ content: "hostile-2" }))
                yield* testClient.idle()
            }).pipe(Effect.scoped, Effect.provideService(Tracer.Tracer, hostileTracer)),
        )
        const hostileEnded = hostileSpans.filter((span) => span.name === "fluxerly.event.handle")
        expect(hostileEnded).toHaveLength(2)
        expect(hostileReports).toHaveLength(2)
        for (const span of hostileEnded) {
            expect(span.status._tag).toBe("Ended")
            if (span.status._tag === "Ended") {
                expect(Exit.isFailure(span.status.exit)).toBe(true)
                if (Exit.isFailure(span.status.exit)) {
                    const squashed = Cause.squash(span.status.exit.cause) as Error
                    expect(squashed.name).toBe("Error")
                    expect(squashed.message).toBe("Event handler failed")
                }
            }
        }

        // events.handlerHung passes registration fiber.context so Effect Logger & log annotations apply
        const clock = sdkClock()
        const effectLogEntries: Array<{ readonly annotations: Record<string, unknown> }> = []
        const customLogger = Logger.make((options) => {
            effectLogEntries.push({ annotations: { ...options.fiber.getRef(References.CurrentLogAnnotations) } })
        })
        const logger = loggingConfiguration(undefined, true) as ClientLogger
        const bus = new EventBus(() => logger)
        const scope = Scope.makeUnsafe()
        const entered = Deferred.makeUnsafe<void>()
        const release = Deferred.makeUnsafe<void>()
        try {
            await Effect.runPromise(
                bus
                    .on("messageDelete", {
                        options: { hungHandlerMs: 500 },
                        handler: () =>
                            Effect.gen(function* () {
                                yield* Deferred.succeed(entered, undefined)
                                yield* Deferred.await(release)
                            }),
                        onError: () => Effect.void,
                        scope,
                    })
                    .pipe(
                        Effect.annotateLogs({ requestTrace: "trace-42" }),
                        Effect.provide(Logger.layer([customLogger], { mergeWithExisting: false })),
                    ),
            )
            bus.offer("messageDelete", { id: "slow", channelId: "20" }, 10, 0)
            await Effect.runPromise(Deferred.await(entered))
            await clock.advance(600)
            const hungLog = effectLogEntries.find(
                (entry) => entry.annotations["fluxerly.code"] === "events.handlerHung",
            )
            expect(hungLog?.annotations.requestTrace).toBe("trace-42")
            await Effect.runPromise(Deferred.succeed(release, undefined))
        } finally {
            await Effect.runPromise(Scope.close(scope, Exit.void))
        }
    })
})

describe("context-bearing EventSource and EventBus delivery plumbing", () => {
    test("nextDelivery, openDelivery and streamDelivery yield event with frozen context and validate includeContext", async () => {
        const bus = new EventBus()

        // Non-boolean includeContext fails with ConfigurationError
        for (const bad of ["yes", 1, null]) {
            const exit = await Effect.runPromiseExit(bus.open("messageDelete", { includeContext: bad as never }))
            expect(Exit.isFailure(exit)).toBe(true)
            if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBeInstanceOf(ConfigurationError)
        }

        // Direct EventSource.nextDelivery()
        const rawSource = await Effect.runPromise(bus.open("messageDelete"))
        const deliveryHandle = await Effect.runPromise(bus.openDelivery("messageDelete"))

        // EventBus.streamDelivery() collects items cleanly
        const scope = Scope.makeUnsafe()
        const stream = bus.streamDelivery("messageDelete")
        const collector = Effect.runPromise(Stream.take(stream, 1).pipe(Stream.runCollect, Scope.provide(scope)))

        bus.offer("messageDelete", { id: "42", channelId: "20" }, 64, 2, 7)

        const rawDelivery = await Effect.runPromise(rawSource.nextDelivery())
        expect(rawDelivery).toMatchObject({
            event: "messageDelete",
            message: { id: "42", channelId: "20" },
            bytes: 64,
            shardId: 2,
            sessionEpoch: 7,
        })

        const withContext = await Effect.runPromise(deliveryHandle.next())
        expect(withContext).toBeDefined()
        expect(withContext!.payload).toEqual({ id: "42", channelId: "20" })
        expect(withContext!.context).toMatchObject({ shardId: 2, sessionEpoch: 7 })
        expect(Object.isFrozen(withContext)).toBe(true)
        expect(Object.isFrozen(withContext!.context)).toBe(true)

        const collected = await collector
        expect(collected).toHaveLength(1)
        expect(collected[0]!.payload).toEqual({ id: "42", channelId: "20" })
        expect(collected[0]!.context).toMatchObject({ shardId: 2, sessionEpoch: 7 })

        rawSource.stop()
        deliveryHandle.stop()
        await Effect.runPromise(Scope.close(scope, Exit.void))
    })
})
