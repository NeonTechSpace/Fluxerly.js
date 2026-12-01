import { setImmediate as turn } from "node:timers/promises"
import { Cause, Deferred, Effect, Exit, Scope } from "effect"
import { afterEach, expect, onTestFinished, test, vi } from "vitest"
import type { Client, FailureReport, LogRecord } from "../../src/index.js"
import { FluxerlyError } from "../../src/errors.js"
import { createTestClient } from "../../src/testing.js"
import { createTestClient as createNativeTestClient } from "../../src/effect-testing.js"
import type { Client as NativeClient } from "../../src/effect.js"
import { modes, setup, type Mode } from "../support/both-apis.js"
import { startGatewayServer } from "../support/gateway-server.js"
import { stubFetchWithHostedDiscovery } from "../support/hosted-discovery.js"
import { captureLogs, counters } from "../support/log-capture.js"
import { settle } from "../support/settle.js"

vi.mock("ws", (original) => import("../support/ws-redirect.js").then((ws) => ws.redirectWebSocket(original)))
afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
})

type AnyClient = Client | NativeClient

test.each([
    ["error", 1],
    ["fatal", 0],
] as const)(
    "a failed handler is an Error record, so a sink at level %s receives %i of them",
    async (level, expected) => {
        const sunk: LogRecord[] = []
        const stub = createTestClient({ logging: { level, sink: (record) => void sunk.push(record) } })
        onTestFinished(() => stub.shutdown())
        stub.client.on("typingStart", () => {
            throw new Error("fixture handler failure")
        })
        await stub.ready()
        stub.emit("TYPING_START", { channel_id: "20", user_id: "30", timestamp: 1 })
        await stub.idle()
        expect(sunk.filter(({ code }) => code === "events.handlerFailed")).toHaveLength(expected)
        // The level only quiets output. The failure still counts for the test either way
        expect(stub.failures()).toHaveLength(1)
    },
)

async function connected(mode: Mode, options: Parameters<typeof setup>[1] = {}) {
    const server = await startGatewayServer()
    stubFetchWithHostedDiscovery(async () => Response.json({}))
    const client = (await setup(mode, options)) as AnyClient
    const registration = Scope.makeUnsafe()
    onTestFinished(() => Effect.runPromise(Scope.close(registration, Exit.void)))
    await settle(client.connect())
    return { server, client, registration }
}

/** Register a typingStart handler that throws the value chosen by the event's timestamp, with an optional hook */
async function failingHandler(
    mode: Mode,
    client: AnyClient,
    registration: Scope.Scope,
    thrown: (timestamp: number) => unknown,
    hook?: {
        readonly default: (report: FailureReport) => unknown
        readonly native: (report: FailureReport) => Effect.Effect<unknown>
    },
    handled?: number[],
) {
    if (mode === "default")
        await settle(
            (client as Client).on(
                "typingStart",
                (event) => {
                    handled?.push(event.timestamp)
                    throw thrown(event.timestamp)
                },
                hook ? { onError: hook.default as (report: FailureReport) => void } : {},
            ),
        )
    else
        await Effect.runPromise(
            (client as NativeClient)
                .on(
                    "typingStart",
                    (event) =>
                        Effect.sync(() => {
                            handled?.push(event.timestamp)
                            throw thrown(event.timestamp)
                        }),
                    hook ? { onError: hook.native } : {},
                )
                .pipe(Scope.provide(registration)),
        )
}

const typing = (timestamp: number) => ({ channel_id: "20", user_id: "30", timestamp })

async function shutdown(mode: Mode, client: AnyClient) {
    if (mode === "default") await settle((client as Client).shutdown())
    else await Effect.runPromise((client as NativeClient).shutdown())
}

test.each(modes)(
    "%s subscription hooks queue reports in order without holding handler slots, and shutdown does not wait for a stuck hook",
    async (mode) => {
        const logs = captureLogs()
        const { server, client, registration } = await connected(mode, { logging: { ...logs.logging, dedupe: false } })
        const calls: string[] = []
        const handled: number[] = []
        await failingHandler(
            mode,
            client,
            registration,
            (timestamp) => new Error(`fail-${timestamp}`),
            {
                // The first report's hook never finishes; the native one also ignores interruption
                default: (report) => {
                    calls.push((report.error as Error).message)
                    return new Promise(() => {})
                },
                native: (report) =>
                    Effect.sync(() => calls.push((report.error as Error).message)).pipe(
                        Effect.andThen(Effect.uninterruptible(Effect.never)),
                    ),
            },
            handled,
        )
        for (let timestamp = 1; timestamp <= 70; timestamp++) server.dispatch("TYPING_START", typing(timestamp))
        // The handler keeps running while the hook is stuck, so reporting never holds its only slot
        await vi.waitFor(() => expect(handled).toHaveLength(70))
        await vi.waitFor(() => expect(counters(client).reportsDropped).toBe(5))
        expect(calls).toEqual(["fail-1"])
        // The hook never resolves, so completed shutdown proves it was not awaited beyond bounded cleanup. The native
        // hook ignores interruption, so shutdown waits out its one-second cleanup grace on a host timer
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
        onTestFinished(() => void vi.useRealTimers())
        let closed = false
        const closing = shutdown(mode, client).then(() => {
            closed = true
        })
        for (let step = 0; !closed; step++) {
            if (step > 100) throw new Error("Shutdown did not finish within the cleanup grace")
            await vi.advanceTimersByTimeAsync(50)
            await turn()
        }
        await closing
        const failures = logs.withCode("events.handlerFailed").filter((record) => record.level === "error")
        const logged = (outcome: string) =>
            failures.filter((record) => record.fields?.reportOutcome === outcome).map((record) => record.error?.message)
        expect(logged("queueFull")).toEqual(["fail-66", "fail-67", "fail-68", "fail-69", "fail-70"])
        expect(logged("interrupted")).toEqual(["fail-1"])
        // Every queued report is logged in its original order rather than dropped
        expect(logged("subscriptionClosed")).toEqual(Array.from({ length: 64 }, (_, index) => `fail-${index + 2}`))
        expect(failures).toHaveLength(70)
    },
)

test("a native client hook that interrupts itself logs that report and keeps delivering later ones", async () => {
    const logs = captureLogs()
    const delivered: string[] = []
    const { server, client, registration } = await connected("native", {
        logging: { ...logs.logging, dedupe: false },
        onError: (report: FailureReport) =>
            (report.error as Error).message === "fail-1"
                ? Effect.interrupt
                : Effect.sync(() => delivered.push((report.error as Error).message)),
    } as never)
    await failingHandler("native", client, registration, (timestamp) => new Error(`fail-${timestamp}`))
    for (const timestamp of [1, 2, 3]) server.dispatch("TYPING_START", typing(timestamp))
    await vi.waitFor(() => expect(delivered).toEqual(["fail-2", "fail-3"]))
    expect(logs.withCode("events.handlerFailed").filter((record) => record.level === "error")).toEqual([
        expect.objectContaining({
            level: "error",
            error: expect.objectContaining({ message: "fail-1" }),
            fields: { reportOutcome: "interrupted" },
        }),
    ])
})

/** Values that break naive String() or property access, thrown by application code */
const unusualValues = (): unknown[] => [
    Object.create(null),
    new Proxy(
        {},
        {
            get: () => {
                throw new Error("hostile get")
            },
            getPrototypeOf: () => {
                throw new Error("hostile prototype")
            },
        },
    ),
    null,
    undefined,
    Symbol("thrown symbol"),
    10n,
]

test.each(modes)("%s failures with unusual thrown values are reported and logged without escaping", async (mode) => {
    const rejections: unknown[] = []
    const onRejection = (reason: unknown) => rejections.push(reason)
    process.on("unhandledRejection", onRejection)
    onTestFinished(() => void process.off("unhandledRejection", onRejection))
    const logs = captureLogs()
    const reports: FailureReport[] = []
    const described: string[] = []
    const values = unusualValues()
    const { server, client, registration } = await connected(mode, { logging: { ...logs.logging, dedupe: false } })
    // One subscription reports to a hook that describes each report, the other falls back to the Error log
    await failingHandler(mode, client, registration, (timestamp) => values[timestamp - 1], {
        default: (report) => {
            reports.push(report)
            described.push(report.describe())
        },
        native: (report) =>
            Effect.sync(() => {
                reports.push(report)
                described.push(report.describe())
            }),
    })
    await failingHandler(mode, client, registration, (timestamp) => values[timestamp - 1])
    for (let timestamp = 1; timestamp <= values.length; timestamp++) server.dispatch("TYPING_START", typing(timestamp))
    await vi.waitFor(() => expect(described).toHaveLength(values.length))
    await vi.waitFor(() =>
        expect(logs.withCode("events.handlerFailed").filter((record) => record.level === "error")).toHaveLength(
            values.length,
        ),
    )
    expect(reports.map((report) => [report.kind, report.event])).toEqual(values.map(() => ["handler", "typingStart"]))
    expect(described.every((text) => typeof text === "string" && text.length > 0)).toBe(true)
    expect(counters(client).sinkFailures).toBe(0)
    await turn()
    expect(rejections).toEqual([])
})

test.each(modes)("%s collector filter and callback failures reach onError with message IDs", async (mode) => {
    const reports: FailureReport[] = []
    const onError =
        mode === "default"
            ? (report: FailureReport) => void reports.push(report)
            : (report: FailureReport) => Effect.sync(() => void reports.push(report))
    const { server, client, registration } = await connected(mode, { onError } as never)
    const filterFailure = new Error("filter detail")
    const callbackFailure = new Error("callback detail")
    const filter = () => {
        throw filterFailure
    }
    let filtered: Promise<unknown>
    let called: Promise<unknown>
    if (mode === "default") {
        const api = client as Client
        const first = await settle(api.messages.collect("20", { filter, maxMessages: 1 }))
        const second = await settle(
            api.messages.collect("21", {
                maxMessages: 1,
                onMessage: () => {
                    throw callbackFailure
                },
            }),
        )
        filtered = (async () => first.result())()
        called = (async () => second.result())()
    } else {
        const api = client as NativeClient
        const first = await Effect.runPromise(
            api.messages.collect("20", { filter, maxMessages: 1 }).pipe(Scope.provide(registration)),
        )
        const second = await Effect.runPromise(
            api.messages
                .collect("21", { maxMessages: 1, onMessage: () => Effect.fail(callbackFailure) })
                .pipe(Scope.provide(registration)),
        )
        filtered = Effect.runPromise(Effect.exit(first.result()))
        called = Effect.runPromise(Effect.exit(second.result()))
    }
    const message = (id: string, channel: string) => ({
        id,
        channel_id: channel,
        guild_id: "40",
        content: "private content",
        author: { id: "30", username: "fixture" },
    })
    server.dispatch("MESSAGE_CREATE", message("10", "20"))
    server.dispatch("MESSAGE_CREATE", message("11", "21"))
    await vi.waitFor(() => expect(reports).toHaveLength(2))
    await Promise.all([filtered, called])
    const byKind = Object.fromEntries(reports.map((report) => [report.kind, report]))
    expect(byKind.filter).toMatchObject({
        error: filterFailure,
        message: { id: "10", channelId: "20", guildId: "40" },
    })
    expect(byKind.collector).toMatchObject({
        error: callbackFailure,
        message: { id: "11", channelId: "21", guildId: "40" },
    })
    expect(JSON.stringify(reports.map((report) => report.describe()))).not.toContain("private content")
})

test.each([0, 500] as const)(
    "a native client onError hook calling shutdown (drainMs=%i) records its cleanup defect and stops before later queued reports",
    async (drainMs) => {
        const fault = new Error(`hook-shutdown-cleanup-${drainMs}`)
        const seen: string[] = []
        let observed:
            | {
                  waitExit: Exit.Exit<void, unknown>
                  shutdownExit: Exit.Exit<void>
                  logs: readonly LogRecord[]
                  hookFailures: number
                  cleanupFailures: number
              }
            | undefined
        await Effect.runPromiseExit(
            Effect.scoped(
                Effect.gen(function* () {
                    const releaseFirst = yield* Deferred.make<void>()
                    const firstEntered = yield* Deferred.make<void>()
                    let stopClient!: () => Effect.Effect<void>
                    const test = yield* createNativeTestClient({
                        logging: { dedupe: false },
                        onError: (report) =>
                            Effect.gen(function* () {
                                const message = (report.error as Error).message
                                seen.push(message)
                                if (message === "fail-1") {
                                    yield* Deferred.succeed(firstEntered, undefined)
                                    yield* Deferred.await(releaseFirst)
                                    yield* stopClient().pipe(Effect.ensuring(Effect.die(fault)))
                                }
                            }),
                    })
                    stopClient = () => test.client.shutdown(drainMs === 0 ? undefined : { drainMs })
                    yield* test.client.on("typingStart", (event) => Effect.fail(new Error(`fail-${event.timestamp}`)))
                    yield* test.ready()
                    yield* test.emit("TYPING_START", typing(1))
                    yield* Deferred.await(firstEntered)
                    // Enqueue a second report while onError is still inside the first one
                    yield* test.emit("TYPING_START", typing(2))
                    yield* Effect.promise(() => vi.waitFor(() => expect(test.counters().handlerFailures).toBe(2)))
                    yield* Deferred.succeed(releaseFirst, undefined)
                    const waitExit = yield* Effect.exit(test.client.waitForClose())
                    const shutdownExit = yield* Effect.exit(test.client.shutdown())
                    observed = {
                        waitExit,
                        shutdownExit,
                        logs: test.logs(),
                        hookFailures: test.counters().hookFailures,
                        cleanupFailures: test.counters().cleanupFailures,
                    }
                }),
            ),
        )
        if (!observed) throw new Error("The scenario did not finish")
        expect(seen).toEqual(["fail-1"])
        expect(observed.hookFailures).toBe(0)
        expect(observed.cleanupFailures).toBe(1)
        expect(observed.logs.filter((record) => record.code === "events.hookFailed")).toEqual([])
        const handlerLogs = observed.logs.filter(
            (record) => record.code === "events.handlerFailed" && record.level === "error",
        )
        expect(handlerLogs).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    error: expect.objectContaining({ message: "fail-1" }),
                    fields: expect.objectContaining({ reportOutcome: "interrupted" }),
                }),
                expect.objectContaining({
                    error: expect.objectContaining({ message: "fail-2" }),
                    fields: expect.objectContaining({ reportOutcome: "clientClosed" }),
                }),
            ]),
        )
        for (const exit of [observed.waitExit, observed.shutdownExit] as readonly Exit.Exit<unknown, unknown>[]) {
            expect(Exit.isFailure(exit)).toBe(true)
            const defects = Exit.isFailure(exit)
                ? exit.cause.reasons.filter(Cause.isDieReason).map((reason) => reason.defect)
                : []
            expect(defects).toContain(fault)
        }
    },
)

test("a native subscription onError hook calling draining shutdown records its cleanup defect and skips later queued reports", async () => {
    const fault = new Error("subscription-hook-drain-cleanup-sentinel")
    const seen: string[] = []
    let observed:
        | {
              waitExit: Exit.Exit<void, unknown>
              shutdownExit: Exit.Exit<void>
              logs: readonly LogRecord[]
              hookFailures: number
              cleanupFailures: number
          }
        | undefined
    await Effect.runPromiseExit(
        Effect.scoped(
            Effect.gen(function* () {
                const releaseFirst = yield* Deferred.make<void>()
                const firstEntered = yield* Deferred.make<void>()
                const test = yield* createNativeTestClient({ logging: { dedupe: false } })
                yield* test.client.on("typingStart", (event) => Effect.fail(new Error(`sub-fail-${event.timestamp}`)), {
                    onError: (report) =>
                        Effect.gen(function* () {
                            const message = (report.error as Error).message
                            seen.push(message)
                            if (message === "sub-fail-1") {
                                yield* Deferred.succeed(firstEntered, undefined)
                                yield* Deferred.await(releaseFirst)
                                yield* test.client.shutdown({ drainMs: 500 }).pipe(Effect.ensuring(Effect.die(fault)))
                            }
                        }),
                })
                yield* test.ready()
                yield* test.emit("TYPING_START", typing(1))
                yield* Deferred.await(firstEntered)
                yield* test.emit("TYPING_START", typing(2))
                yield* Effect.promise(() => vi.waitFor(() => expect(test.counters().handlerFailures).toBe(2)))
                yield* Deferred.succeed(releaseFirst, undefined)
                const waitExit = yield* Effect.exit(test.client.waitForClose())
                const shutdownExit = yield* Effect.exit(test.client.shutdown())
                observed = {
                    waitExit,
                    shutdownExit,
                    logs: test.logs(),
                    hookFailures: test.counters().hookFailures,
                    cleanupFailures: test.counters().cleanupFailures,
                }
            }),
        ),
    )
    if (!observed) throw new Error("The scenario did not finish")
    expect(seen).toEqual(["sub-fail-1"])
    expect(observed.hookFailures).toBe(0)
    expect(observed.cleanupFailures).toBe(1)
    expect(observed.logs.filter((record) => record.code === "events.hookFailed")).toEqual([])
    const handlerLogs = observed.logs.filter(
        (record) => record.code === "events.handlerFailed" && record.level === "error",
    )
    expect(handlerLogs).toEqual(
        expect.arrayContaining([
            expect.objectContaining({
                error: expect.objectContaining({ message: "sub-fail-2" }),
                fields: expect.objectContaining({ reportOutcome: "subscriptionClosed" }),
            }),
        ]),
    )
    for (const exit of [observed.waitExit, observed.shutdownExit] as readonly Exit.Exit<unknown, unknown>[]) {
        expect(Exit.isFailure(exit)).toBe(true)
        const defects = Exit.isFailure(exit)
            ? exit.cause.reasons.filter(Cause.isDieReason).map((reason) => reason.defect)
            : []
        expect(defects).toContain(fault)
    }
})

test('FailureReport.describe supports { color: true } and { color: "auto" } while preserving credential masking', async () => {
    const secret = "1456074443980800001.fixtureOnlyNotACredential0123456789abcdefgh"
    const stderrTerminal = Object.getOwnPropertyDescriptor(process.stderr, "isTTY")
    const seen: FailureReport[] = []
    const stub = createTestClient({
        onError: (report) => {
            seen.push(report)
        },
    })
    onTestFinished(() => stub.shutdown())
    stub.client.on("typingStart", () => {
        throw new Error(`Boom with ${secret}`)
    })
    await stub.ready()
    stub.emit("TYPING_START", typing(1))
    await stub.idle()
    await vi.waitFor(() => expect(seen).toHaveLength(1))
    const report = seen[0]!

    try {
        // oxlint-disable-next-line no-control-regex -- Verifies default describe stays plain text
        expect(report.describe()).not.toMatch(/\x1b\[/)
        const colored = report.describe({ color: true })
        // oxlint-disable-next-line no-control-regex -- Verifies explicit color emits ANSI escapes
        expect(colored).toMatch(/\x1b\[/)
        expect(colored).not.toContain("fixtureOnlyNotACredential")
        expect(colored).toContain("[redacted]")

        Object.defineProperty(process.stderr, "isTTY", { value: true, configurable: true })
        vi.stubEnv("NO_COLOR", "")
        vi.stubEnv("FORCE_COLOR", undefined)
        vi.stubEnv("TERM", "xterm-256color")
        // oxlint-disable-next-line no-control-regex -- Verifies auto color enables ANSI on an interactive stderr TTY
        expect(report.describe({ color: "auto" })).toMatch(/\x1b\[/)

        vi.stubEnv("NO_COLOR", "1")
        // oxlint-disable-next-line no-control-regex -- Verifies non-empty NO_COLOR disables auto color
        expect(report.describe({ color: "auto" })).not.toMatch(/\x1b\[/)
    } finally {
        if (stderrTerminal) Object.defineProperty(process.stderr, "isTTY", stderrTerminal)
        else delete (process.stderr as { isTTY?: boolean }).isTTY
    }
})

test("FailureReport.describe({ color: true }) masks before ANSI styling so prose and resets stay intact", async () => {
    class DetailSecretError extends FluxerlyError {
        readonly _tag = "DetailSecretError"
    }
    const clientSecret = "customClientCanarySecretValue99"
    const webhookSecret = "webhookSecretCanaryValue88"
    const signedSecret = "signedHashCanaryValue77"
    const seen: FailureReport[] = []
    const stub = createTestClient({
        token: clientSecret,
        onError: (report) => {
            seen.push(report)
        },
    })
    onTestFinished(() => stub.shutdown())
    const errors = [
        new Error("Invalid token: missing"),
        new Error(`Webhook failed at https://fluxer.com/api/v1/webhooks/123/${webhookSecret}`),
        new Error(`Signed link failed at https://media.fluxer.test/a.png?ex=1&hm=${signedSecret}`),
        new DetailSecretError("Detail check failed", {
            code: "test.detailSecret",
            details: { note: `carried ${clientSecret}` },
        }),
    ]
    stub.client.on("typingStart", (event) => {
        throw errors[event.timestamp - 1]
    })
    await stub.ready()
    for (let index = 1; index <= errors.length; index++) stub.emit("TYPING_START", typing(index))
    await stub.idle()
    await vi.waitFor(() => expect(seen).toHaveLength(errors.length))

    // Prose like "Invalid token: missing" must stay readable rather than matching the trailing ANSI reset as a digit
    const proseColored = seen[0]!.describe({ color: true })
    expect(proseColored).toContain("\u001b[1mInvalid token: missing\u001b[0m")
    expect(proseColored).not.toContain("[redacted]")

    // Webhook and signed URL errors redact secrets while keeping closing ANSI resets intact
    const webhookColored = seen[1]!.describe({ color: true })
    expect(webhookColored).not.toContain(webhookSecret)
    expect(webhookColored).toContain("[redacted]\u001b[0m")

    const signedColored = seen[2]!.describe({ color: true })
    expect(signedColored).not.toContain(signedSecret)
    expect(signedColored).toContain("hm=[redacted]\u001b[0m")

    // SDK error details also mask client secrets before ANSI wrapping
    const detailColored = seen[3]!.describe({ color: true })
    expect(detailColored).not.toContain(clientSecret)
    expect(detailColored).toContain(`note=${"\u001b[0m"}carried [redacted]`)
})

test("FailureReport.describe strips 8-bit C1 escapes and masks credential details across reports and error logs", async () => {
    class DetailLeakError extends FluxerlyError {
        readonly _tag = "DetailLeakError"
    }
    const clientSecret = "reportCanaryBotSecretToken42"
    const records: LogRecord[] = []
    const reports: FailureReport[] = []
    const stub = createTestClient({
        token: clientSecret,
        logging: { dedupe: false, sink: (record) => void records.push(record) },
    })
    onTestFinished(() => stub.shutdown())
    const errors = [
        new Error("Alert \x9b31mSPOOFED\x9b0m \x9d0;hidden-title\x9c \x90hidden-dcs\x9c safe\x9d"),
        new DetailLeakError("Detail leak check", {
            code: "test.detailLeak",
            details: {
                token: "raw-detail-token",
                apiKey: "raw-detail-apikey",
                note: `saw ${clientSecret}`,
                streamUsed: true,
            },
        }),
    ]
    stub.client.on(
        "typingStart",
        (event) => {
            throw errors[event.timestamp - 1]
        },
        {
            onError: (report) => {
                reports.push(report)
            },
        },
    )
    stub.client.on("typingStart", (event) => {
        throw errors[event.timestamp - 1]
    })
    await stub.ready()
    stub.emit("TYPING_START", typing(1))
    stub.emit("TYPING_START", typing(2))
    await stub.idle()
    await vi.waitFor(() => expect(reports).toHaveLength(2))
    await vi.waitFor(() =>
        expect(
            records.filter((record) => record.code === "events.handlerFailed" && record.level === "error"),
        ).toHaveLength(2),
    )

    const c1Described = reports[0]!.describe()
    expect(c1Described).toContain("Alert SPOOFED")
    expect(c1Described).toContain("safe")
    for (const forbidden of ["hidden-title", "hidden-dcs", "\x9b", "\x9c", "\x9d", "\x90"])
        expect(c1Described).not.toContain(forbidden)

    const detailDescribed = reports[1]!.describe()
    const detailRecord = records.find(
        (record) => record.code === "events.handlerFailed" && record.error?.code === "test.detailLeak",
    )!
    expect(detailRecord.error?.details).toEqual({
        token: "[redacted]",
        apiKey: "[redacted]",
        note: "saw [redacted]",
        streamUsed: true,
    })
    for (const output of [detailDescribed, JSON.stringify(detailRecord)]) {
        for (const secret of [clientSecret, "raw-detail-token", "raw-detail-apikey"])
            expect(output).not.toContain(secret)
    }
    expect(stub.failures()).toHaveLength(2)
})
