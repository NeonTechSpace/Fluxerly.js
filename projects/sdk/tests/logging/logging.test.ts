import { Cause, Effect, Logger, References } from "effect"
import { inspect } from "node:util"
import { afterEach, expect, test, vi } from "vitest"
import { apiErrorDetail } from "../../src/api-errors.js"
import { ApplicationError, ConfigurationError, FluxerlyError } from "../../src/errors.js"
import { MessageError } from "../../src/message-errors.js"
import { createClient, describeError, type LogRecord } from "../../src/index.js"
import { logCodes, type LogCode } from "../../src/internal/code-catalogue.js"
import { ClientLogger, loggingConfiguration, prettyLine } from "../../src/internal/logging.js"
import { maskPayload, maskText } from "../../src/internal/masking.js"
import { EventBus } from "../../src/internal/events.js"
import { driveSdkTime, sdkClock } from "../support/client-clock.js"
import { stubFetchWithHostedDiscovery } from "../support/hosted-discovery.js"

afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    vi.useRealTimers()
})

function configured(value: unknown, native = false) {
    const result = loggingConfiguration(value, native)
    if (result instanceof ConfigurationError) throw result
    expect(result).toBeInstanceOf(ClientLogger)
    return result
}

function collect(settings: Record<string, unknown> = {}, native = false) {
    const records: LogRecord[] = []
    const logger = configured({ ...settings, sink: (record: LogRecord) => records.push(record) }, native)
    return { records, logger, codes: () => records.map((record) => record.code) }
}

const emit = (logger: ClientLogger, level: LogRecord["level"], category: LogRecord["category"], code = "test.record") =>
    logger.log({ level, category, code: code as LogCode, message: `${level} ${category}` })

test("levels and category overrides choose which records are emitted", () => {
    const warn = collect({ level: "warn", categories: { rest: "debug", cache: "silent" } })
    emit(warn.logger, "info", "lifecycle", "a")
    emit(warn.logger, "warn", "lifecycle", "b")
    emit(warn.logger, "debug", "rest", "c")
    emit(warn.logger, "trace", "rest", "d")
    emit(warn.logger, "error", "cache", "e")
    expect(warn.codes()).toEqual(["b", "c"])

    const silent = collect({ level: "silent" })
    emit(silent.logger, "fatal", "sdk")
    expect(silent.records).toEqual([])

    const defaults = collect()
    emit(defaults.logger, "debug", "gateway", "hidden")
    emit(defaults.logger, "info", "gateway", "shown")
    expect(defaults.codes()).toEqual(["shown"])
    expect(defaults.records[0]).toMatchObject({ level: "info", category: "gateway", message: "info gateway" })
    expect(Date.parse(defaults.records[0]!.time)).not.toBeNaN()
    expect(Object.isFrozen(defaults.records[0])).toBe(true)
})

test("debug and FLUXERLY_DEBUG enable Debug records only for the chosen categories", () => {
    const listed = collect({ debug: ["rest"] })
    emit(listed.logger, "debug", "rest", "rest")
    emit(listed.logger, "debug", "gateway", "gateway")
    emit(listed.logger, "trace", "rest", "trace")
    expect(listed.codes()).toEqual(["rest"])

    vi.stubEnv("FLUXERLY_DEBUG", "gateway, cache, nope")
    const environment = collect({ level: "error" })
    emit(environment.logger, "debug", "gateway", "gateway")
    emit(environment.logger, "debug", "cache", "cache")
    emit(environment.logger, "debug", "rest", "rest")
    environment.logger.banners()
    expect(environment.codes()).toEqual(["gateway", "cache"])

    const warned = collect()
    warned.logger.banners()
    expect(warned.records).toEqual([
        expect.objectContaining({
            level: "warn",
            code: "sdk.unknownDebugCategory",
            message: expect.stringContaining("nope"),
        }),
    ])

    vi.stubEnv("FLUXERLY_DEBUG", "1")
    const everything = collect()
    for (const category of ["lifecycle", "rest", "supervisor"] as const) emit(everything.logger, "debug", category)
    expect(everything.records).toHaveLength(3)
})

test("pretty output prints readable lines with indented stacks and json output prints records", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {})
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const pretty = configured({ format: "pretty" })
    pretty.log({
        level: "info",
        category: "rest",
        code: "rest.request",
        message: "GET /channels/:id returned 200 in 12 ms",
        route: "/channels/:id",
        status: 200,
        fields: { method: "GET" },
    })
    const failure = new TypeError("handler broke", { cause: new RangeError("inner") })
    pretty.log({
        level: "error",
        category: "events",
        code: "events.handlerFailed",
        message: "messageCreate handler failed",
        error: failure,
        origin: "application",
    })
    // The pretty layout is only promised to be readable, so check its facts rather than its columns
    const infoLine = String(log.mock.calls[0]![0])
    expect(infoLine.split("\n")).toHaveLength(1)
    for (const fact of ["INFO", "rest", "GET /channels/:id returned 200 in 12 ms", "route=/channels/:id", "method=GET"])
        expect(infoLine).toContain(fact)
    const errorLines = String(error.mock.calls[0]![0]).split("\n")
    expect(errorLines[0]).toContain("ERROR")
    expect(errorLines[0]).toContain("messageCreate handler failed")
    // The error, its stack frames and its cause follow on indented lines
    expect(errorLines.slice(1).every((line) => /^\s+\S/.test(line))).toBe(true)
    expect(errorLines.some((line) => /^\s+TypeError: handler broke$/.test(line))).toBe(true)
    expect(errorLines.some((line) => /^\s+at /.test(line))).toBe(true)
    expect(errorLines.some((line) => /^\s+Caused by: RangeError: inner$/.test(line))).toBe(true)

    log.mockClear()
    const json = configured({ format: "json" })
    json.log({
        level: "info",
        category: "cache",
        code: "cache.test" as LogCode,
        message: "json record",
        fields: { count: 2 },
    })
    expect(JSON.parse(String(log.mock.calls[0]![0]))).toMatchObject({
        level: "info",
        category: "cache",
        code: "cache.test" as LogCode,
        message: "json record",
        fields: { count: 2 },
    })
})

test("dedupe collapses repeated warnings and reports suppressed counts", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"))
    const { logger, records } = collect({ dedupe: { windowMs: 1_000 } })
    const repeat = () =>
        logger.log({ level: "warn", category: "events", code: "events.dropped", message: "queue is full" })
    for (let index = 0; index < 5; index++) repeat()
    logger.log({
        level: "info",
        category: "events",
        code: "events.other" as LogCode,
        message: "info is never collapsed",
    })
    logger.log({
        level: "info",
        category: "events",
        code: "events.other" as LogCode,
        message: "info is never collapsed",
    })
    expect(records.map((record) => record.message)).toEqual([
        "queue is full",
        "info is never collapsed",
        "info is never collapsed",
    ])
    expect(records[0]!.fields).toBeUndefined()
    vi.setSystemTime(new Date("2026-01-01T00:00:02Z"))
    repeat()
    expect(records.at(-1)).toMatchObject({ code: "events.dropped", fields: { repeated: 4 } })
    // The documented message suffix, checked once
    expect(records.at(-1)!.message).toBe("queue is full (repeated 4× since last shown)")
    repeat()
    repeat()
    expect(records).toHaveLength(4)
    logger.flush()
    expect(records).toHaveLength(5)
    expect(records.at(-1)).toMatchObject({ code: "events.dropped", fields: { repeated: 2 } })

    const plain = collect({ dedupe: false })
    for (let index = 0; index < 3; index++)
        plain.logger.log({ level: "error", category: "sdk", code: "sdk.test" as LogCode, message: "same" })
    expect(plain.records).toHaveLength(3)
})

test("sinks receive frozen records in order, and failing sinks are counted without stopping others", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    const received: LogRecord[] = []
    const logger = configured({
        sink: [
            () => {
                throw new Error("sink threw")
            },
            () => Promise.reject(new Error("sink rejected")),
            (record: LogRecord) => {
                received.push(record)
            },
        ],
    })
    emit(logger, "info", "sdk", "first")
    emit(logger, "warn", "sdk", "second")
    expect(received.map((record) => record.code)).toEqual(["first", "second"])
    await vi.waitFor(() => expect(logger.counters().sinkFailures).toBe(4))
    expect(stderr).toHaveBeenCalledTimes(1)
    expect(String(stderr.mock.calls[0]![0])).toContain("sink threw")
})

test("credentials stay masked in messages, errors and unsafe payloads, and unsafe mode announces itself", () => {
    const token = "Mzk0.fixture-canary-token.value"
    const { logger, records } = collect({ unsafe: { payloads: true, categories: ["gateway"] } })
    logger.addSecret(token)
    logger.banners()
    expect(records[0]).toMatchObject({ level: "warn", code: "sdk.unsafePayloads" })
    const error = new Error(`request failed with Authorization: Bot ${token} for https://x/webhooks/1/secret-webhook`)
    logger.log({
        level: "error",
        category: "rest",
        code: "rest.test" as LogCode,
        message: `token ${token} leaked into text`,
        error,
        origin: "application",
        fields: { header: `Bearer ${token}` },
    })
    logger.payload("gateway", "gateway.payloadSent", "Sent opcode 2 payload", {
        op: 2,
        d: {
            token,
            client_secret: "client-secret-canary",
            nested: { authorization: "Bot other-token-canary" },
            invite: { code: "invite-code-canary", inviter: { id: "1" }, uses: 1 },
            link: "https://fluxer.gg/invite-link-canary",
            content: "private message content is allowed in unsafe mode",
        },
    })
    logger.payload("rest", "rest.payload" as LogCode, "not a selected category", { token })
    const serialized = JSON.stringify(records)
    for (const secret of [
        token,
        "secret-webhook",
        "client-secret-canary",
        "other-token-canary",
        "invite-code-canary",
        "invite-link-canary",
    ])
        expect(serialized).not.toContain(secret)
    expect(serialized).toContain("private message content is allowed in unsafe mode")
    expect(records.filter((record) => record.code === "gateway.payloadSent")).toEqual([
        expect.objectContaining({ level: "trace", category: "gateway" }),
    ])
    expect(records.some((record) => record.code === "rest.payload")).toBe(false)
    expect(maskText(`Bot ${token}`, [])).toBe("Bot [redacted]")
    expect(maskPayload({ access_token: "a", refresh_token: "b", password: "c" })).not.toMatch(/"[abc]"/)
})

test("REST requests produce Debug records with route templates, and retries and rate-limit waits are counted", async () => {
    const clock = sdkClock()
    let calls = 0
    stubFetchWithHostedDiscovery(async () => {
        calls++
        if (calls === 1) return new Response(null, { status: 503 })
        if (calls === 2) return Response.json({ retry_after: 0.02 }, { status: 429 })
        return Response.json({ id: "10", channel_id: "20", content: "x", author: { id: "30", username: "fixture" } })
    })
    const records: LogRecord[] = []
    const token = "fixture-only-not-a-credential-token"
    const client = createClient({
        token,
        logging: { categories: { rest: "debug", ratelimit: "debug" }, sink: (record) => records.push(record) },
    })
    expect((await driveSdkTime(clock, client.messages.fetch({ id: "10", channelId: "20" }))).isOk()).toBe(true)
    expect((await client.shutdown()).isOk()).toBe(true)
    const requests = records.filter((record) => record.code === "rest.request")
    expect(requests.map((record) => [record.status, record.attempt, record.route])).toEqual([
        [503, 1, "/channels/:id/messages/:id"],
        [429, 2, "/channels/:id/messages/:id"],
        [200, 3, "/channels/:id/messages/:id"],
    ])
    expect(requests[0]).toMatchObject({ level: "debug", category: "rest", durationMs: expect.any(Number) })
    expect(records.find((record) => record.code === "rest.retry")).toMatchObject({
        status: 503,
        delayMs: expect.any(Number),
    })
    expect(records.find((record) => record.code === "ratelimit.wait")).toMatchObject({
        level: "debug",
        status: 429,
        delayMs: 20,
        route: "/channels/:id/messages/:id",
    })
    expect(client.diagnostics().counters).toMatchObject({ restRetries: 1, rateLimitWaits: 1 })
    const serialized = JSON.stringify(records)
    for (const hidden of [token, "fluxer.com/api", "/channels/20"]) expect(serialized).not.toContain(hidden)
})

test("native records keep the real Cause and fluxerly annotations, and chosen Debug records pass the Effect minimum", async () => {
    const entries: {
        level: string
        message: unknown
        cause: Cause.Cause<unknown>
        annotations: Record<string, unknown>
    }[] = []
    const effectLogger = Logger.make((entry) => {
        entries.push({
            level: entry.logLevel,
            message: entry.message,
            cause: entry.cause,
            annotations: { ...entry.fiber.getRef(References.CurrentLogAnnotations) },
        })
    })
    const logger = configured({ categories: { rest: "debug" } }, true)
    const failure = new Error("native failure")
    await Effect.runPromise(
        Effect.gen(function* () {
            yield* logger.logEffect({
                level: "error",
                category: "events",
                code: "events.handlerFailed",
                message: "handler failed",
                error: failure,
                cause: Cause.fail(failure),
            })
            yield* logger.logEffect({ level: "debug", category: "rest", code: "rest.request", message: "debug" })
            yield* logger.logEffect({ level: "info", category: "rest", code: "rest.info" as LogCode, message: "info" })
        }).pipe(
            Effect.withLogger(effectLogger),
            Effect.annotateLogs("requestId", "caller"),
            Effect.provideService(References.MinimumLogLevel, "Warn"),
        ),
    )
    expect(entries.map((entry) => entry.annotations["fluxerly.code"])).toEqual(["events.handlerFailed", "rest.request"])
    expect(entries[0]).toMatchObject({
        level: "Error",
        annotations: { requestId: "caller", "fluxerly.category": "events" },
    })
    expect(entries[0]!.cause.reasons).toEqual([expect.objectContaining({ _tag: "Fail", error: failure })])
    expect(entries[1]!.level).toBe("Debug")
})

test("overflow policies drop and record events, and unmanaged sources report the stop", () => {
    const records: LogRecord[] = []
    const logger = configured({ sink: (record: LogRecord) => records.push(record), dedupe: false })
    const bus = new EventBus(() => logger)
    const oldest = Effect.runSync(
        bus.open("typingStart", { maxPendingMessages: 2, overflow: "dropOldest" }, { handler: true }),
    )
    const newest = Effect.runSync(
        bus.open("typingStart", { maxPendingMessages: 2, overflow: "dropNewest" }, { handler: true }),
    )
    const stopping = Effect.runSync(bus.open("typingStart", { maxPendingMessages: 2 }))
    for (const timestamp of [1, 2, 3, 4])
        bus.offer("typingStart", { channelId: "1", userId: "2", timestamp } as never, 10)
    expect(Effect.runSync(oldest.take())).toMatchObject({ timestamp: 3 })
    expect(Effect.runSync(oldest.take())).toMatchObject({ timestamp: 4 })
    expect(Effect.runSync(newest.take())).toMatchObject({ timestamp: 1 })
    expect(Effect.runSync(newest.take())).toMatchObject({ timestamp: 2 })
    expect(stopping.active).toBe(false)
    expect(stopping.failure).toMatchObject({ _tag: "EventOverflowError", limit: "messages", capacity: 2 })
    expect(logger.counters().eventsDropped.overflow).toBe(2 + 2 + 3)
    expect(records.filter((record) => record.code === "events.dropped")).toHaveLength(4)
    expect(records.filter((record) => record.code === "events.overflow")).toEqual([
        expect.objectContaining({
            level: "warn",
            event: "typingStart",
            subscriptionId: stopping.id,
            error: expect.objectContaining({ name: "EventOverflowError", code: "events.overflow" }),
        }),
    ])
    expect(oldest.active && newest.active).toBe(true)
    bus.stop()
})

test("unsafe REST payload records show bodies while the configured token stays masked", async () => {
    const token = "fixture-canary-token-value"
    stubFetchWithHostedDiscovery(async () =>
        Response.json({
            id: "10",
            channel_id: "20",
            content: `echo ${token}`,
            author: { id: "30", username: "fixture" },
        }),
    )
    const records: LogRecord[] = []
    const client = createClient({
        token,
        logging: { unsafe: { payloads: true, categories: ["rest"] }, sink: (record) => records.push(record) },
    })
    expect((await client.messages.send("20", { content: `hello ${token}` })).isOk()).toBe(true)
    await vi.waitFor(() => expect(records.some((record) => record.code === "rest.payloadReceived")).toBe(true))
    expect((await client.shutdown()).isOk()).toBe(true)
    const sent = records.find((record) => record.code === "rest.payloadSent")!
    expect(sent).toMatchObject({ level: "trace", category: "rest", route: "/channels/:id/messages" })
    expect(String(sent.fields?.payload)).toContain("hello [redacted]")
    expect(JSON.stringify(records)).not.toContain(token)
})

test("standalone scheme words mask only token-shaped values, while authorization contexts mask any value", () => {
    for (const prose of [
        "Bot processSignals must be a boolean",
        "Basic validation failed for the request",
        "Bearer tokens expire after one hour",
        "Bot someVeryLongIdentifierNameWithoutDigits",
    ])
        expect(maskText(prose)).toBe(prose)
    expect(maskText("Bot Mzk0NTQ2.fixture-canary.token-value")).toBe("Bot [redacted]")
    expect(maskText("Bearer 7f3c9a1e2b4d6f8a0c1e3b5d7f9a")).toBe("Bearer [redacted]")
    expect(maskText("Authorization: Basic dXNlcjpwYXNz")).toBe("Authorization: [redacted]")
    expect(maskText('{"authorization":"Bot short"}')).not.toContain("short")
})

test("unsafe payloads print nothing at silent and announce themselves before the first payload at any other level", () => {
    const silent = collect({ level: "silent", unsafe: { payloads: true } })
    silent.logger.banners()
    silent.logger.payload("rest", "rest.payloadSent", "request body", { content: "private" })
    expect(silent.records).toEqual([])

    // A REST-only client never starts, so the first payload record brings the banner, even at level error
    const quiet = collect({ level: "error", unsafe: { payloads: true, categories: ["rest"] } })
    quiet.logger.payload("rest", "rest.payloadSent", "request body", { content: "private" })
    quiet.logger.payload("rest", "rest.payloadReceived", "response body", { content: "private" })
    quiet.logger.banners()
    expect(quiet.codes()).toEqual(["sdk.unsafePayloads", "rest.payloadSent", "rest.payloadReceived"])

    // A silent payload category prints no payload and needs no banner, while another category still does
    const mixed = collect({
        unsafe: { payloads: true, categories: ["rest", "gateway"] },
        categories: { rest: "silent" },
    })
    mixed.logger.payload("rest", "rest.payloadSent", "request body", {})
    expect(mixed.records).toEqual([])
    mixed.logger.payload("gateway", "gateway.payloadSent", "command", {})
    expect(mixed.codes()).toEqual(["sdk.unsafePayloads", "gateway.payloadSent"])
})

test("dedupe eviction reports the evicted record's suppressed repeats instead of losing them", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"))
    const { logger, records } = collect({ dedupe: { windowMs: 60_000 } })
    const warn = (message: string) =>
        logger.log({ level: "warn", category: "events", code: "events.test" as LogCode, message })
    warn("first")
    warn("first")
    warn("first")
    for (let index = 0; index < 512; index++) warn(`other ${index}`)
    const first = records.filter((record) => record.message.startsWith("first"))
    expect(first.map((record) => record.fields?.repeated)).toEqual([undefined, 2])
})

test("deduplication shows a failure with a new cause at once and still collapses repeats of the same cause", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"))
    const { logger, records } = collect({ dedupe: { windowMs: 60_000 } })
    // An application that wraps every failure in one stable outer error
    const failed = (cause: string) =>
        logger.log({
            level: "error",
            category: "events",
            code: "events.test" as LogCode,
            message: "Saving failed",
            error: new Error("Saving failed", { cause: new Error(cause) }),
        })
    failed("Connection refused")
    failed("Permission rejected")
    failed("Permission rejected")
    expect(records.map((record) => record.error?.cause?.message)).toEqual(["Connection refused", "Permission rejected"])
})

test("deferred repeat summaries follow thresholds that configure lowered after the repeats", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"))
    const { logger, records } = collect({ dedupe: { windowMs: 60_000 } })
    const warn = (category: LogRecord["category"], message: string) =>
        logger.log({ level: "warn", category, code: "sdk.test" as LogCode, message })
    for (let index = 0; index < 3; index++) {
        warn("events", "evicted")
        warn("rest", "flushed")
    }
    expect(logger.configure({ categories: { events: "silent", rest: "error" } })).toBeUndefined()
    records.length = 0
    // One record past the dedupe capacity evicts the oldest key, events, and shutdown flushes the rest key
    for (let index = 0; index < 511; index++) warn("sdk", `other ${index}`)
    logger.flush()
    expect(records.filter((record) => record.category !== "sdk")).toEqual([])
    expect(records).toHaveLength(511)
})

test("console format and color are chosen per stream, and FLUXERLY_LOG_FORMAT sets the unconfigured format", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {})
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const stdoutTerminal = Object.getOwnPropertyDescriptor(process.stdout, "isTTY")
    const stderrTerminal = Object.getOwnPropertyDescriptor(process.stderr, "isTTY")
    Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true })
    Object.defineProperty(process.stderr, "isTTY", { value: true, configurable: true })
    vi.stubEnv("NO_COLOR", undefined)
    vi.stubEnv("FORCE_COLOR", undefined)
    vi.stubEnv("TERM", "xterm-256color")
    vi.stubEnv("FLUXERLY_LOG_FORMAT", undefined)
    vi.stubEnv("FLUXERLY_LOG_COLOR", undefined)
    try {
        const logger = configured({})
        logger.log({ level: "info", category: "sdk", code: "sdk.info" as LogCode, message: "to stdout" })
        logger.log({ level: "warn", category: "sdk", code: "sdk.warn" as LogCode, message: "to stderr" })
        expect(JSON.parse(String(log.mock.calls[0]![0]))).toMatchObject({ code: "sdk.info" as LogCode })
        const warned = String(error.mock.calls[0]![0])
        expect(warned).toMatch(/WARN.*to stderr/)
        expect(warned).toContain("\u001b[")

        vi.stubEnv("FLUXERLY_LOG_FORMAT", "pretty")
        vi.stubEnv("FLUXERLY_LOG_COLOR", "0")
        const child = configured({})
        child.log({ level: "info", category: "sdk", code: "sdk.info" as LogCode, message: "child line" })
        const line = String(log.mock.calls.at(-1)![0])
        expect(line).toMatch(/INFO +sdk +\[sdk\.info\] child line/)
        expect(line).not.toContain("\u001b[")
        // An explicit format still wins over the environment
        const explicit = configured({ format: "json" })
        explicit.log({ level: "info", category: "sdk", code: "sdk.info" as LogCode, message: "json line" })
        expect(JSON.parse(String(log.mock.calls.at(-1)![0]))).toMatchObject({ message: "json line" })
    } finally {
        if (stdoutTerminal) Object.defineProperty(process.stdout, "isTTY", stdoutTerminal)
        else delete (process.stdout as { isTTY?: boolean }).isTTY
        if (stderrTerminal) Object.defineProperty(process.stderr, "isTTY", stderrTerminal)
        else delete (process.stderr as { isTTY?: boolean }).isTTY
    }
})

test.each(["default", "native"] as const)(
    "%s console and Effect log output never shows a thrown error's credentials or extra properties",
    async (mode) => {
        const webhookToken = "webhook-canary-secret-value"
        const authorization = "Bot Mzk0NTQ2.header-canary.token-value"
        const failure = Object.assign(new Error(`POST https://fluxer.com/api/v1/webhooks/123/${webhookToken} failed`), {
            config: { headers: { Authorization: authorization } },
        })
        const printed: string[] = []
        const capture = (...args: unknown[]) =>
            void printed.push(args.map((arg) => inspect(arg, { depth: 8 })).join(" "))
        vi.spyOn(console, "log").mockImplementation(capture)
        vi.spyOn(console, "error").mockImplementation(capture)
        const logger = configured({}, mode === "native")
        const cause = Cause.die(failure)
        await Effect.runPromise(
            Effect.gen(function* () {
                yield* logger.logEffect({
                    level: "error",
                    category: "events",
                    code: "events.handlerFailed",
                    message: "handler failed",
                    error: failure,
                    cause,
                    origin: "application",
                })
                yield* logger.logEffect({
                    level: "error",
                    category: "events",
                    code: "events.other" as LogCode,
                    message: "x",
                    error: failure,
                })
            }).pipe(
                // The native path must hold up under Effect's own pretty printer, not only a custom logger
                Effect.provideService(Logger.CurrentLoggers, new Set([Logger.consolePretty()])),
            ),
        )
        const output = printed.join("\n")
        expect(output).toContain("handler failed")
        expect(output).not.toContain(webhookToken)
        expect(output).not.toContain("header-canary")
        expect(output).not.toContain("config")
    },
)

test("bare Fluxer bot tokens and token or secret values are masked, while snowflake pairs and prose stay readable", () => {
    // A fixture shaped like <application_id>.<secret>, whose secret is 32 random bytes in base64url
    const secret = "fixtureOnlyNotACredential0123456789abcdefgh"
    const token = `1456074443980800001.${secret}`
    for (const text of [
        `login failed for ${token}`,
        `FLUXER_BOT_TOKEN=${secret}`,
        `{"botToken":"${secret}"}`,
        `{"token": "${secret}"}`,
        `clientSecret: ${secret}`,
        `FLUXER_BOT_TOKEN: ${secret}`,
        `https://example.com/callback?access_token=${secret}&state=1`,
    ])
        expect(maskText(text), text).not.toContain(secret)
    // Any value after an assignment or a quoted key is a credential, even one without digits
    expect(maskText("client_secret=plain-value")).toBe("client_secret=[redacted]")
    expect(maskText('{"secret":"plain-value"}')).toBe('{"secret":"[redacted]"}')
    // An unquoted key and a colon in prose keep the following word
    for (const prose of ["Missing token: check config", "Rotate the secret: see the settings page", "token: none"])
        expect(maskText(prose)).toBe(prose)
    // The application ID part of a token is not secret and stays readable
    expect(maskText(`login failed for ${token}`)).toContain("1456074443980800001.")
    for (const prose of ["message 1456074443980800001.1456074443980800002 was deleted", "version 1.2.3", "tokens: 5"])
        expect(maskText(prose)).toBe(prose)
    // Payload keys ending in token or secret are masked too
    expect(maskPayload({ bot_token: secret, clientSecret: secret })).not.toContain(secret)
    // Error text built outside any client, such as describeError, masks the same shapes
    expect(describeError(new ApplicationError("setup", new Error(`cannot use ${token}`)))).not.toContain(secret)
})

test("unrecognized FLUXERLY_LOG_FORMAT and FLUXERLY_LOG_COLOR values are ignored with one startup Warn each", () => {
    vi.stubEnv("FLUXERLY_LOG_FORMAT", "jsonl")
    vi.stubEnv("FLUXERLY_LOG_COLOR", "maybe")
    const unknown = collect()
    unknown.logger.banners()
    unknown.logger.banners()
    expect(unknown.records.map((record) => [record.level, record.code, record.fields?.variable])).toEqual([
        ["warn", "sdk.unknownEnvironmentValue", "FLUXERLY_LOG_FORMAT"],
        ["warn", "sdk.unknownEnvironmentValue", "FLUXERLY_LOG_COLOR"],
    ])

    // Words people commonly use for a flag are accepted for color
    vi.stubEnv("FLUXERLY_LOG_FORMAT", "pretty")
    vi.stubEnv("NO_COLOR", undefined)
    for (const [value, color] of [
        ["yes", true],
        ["on", true],
        ["no", false],
        ["off", false],
    ] as const) {
        vi.stubEnv("FLUXERLY_LOG_COLOR", value)
        const accepted = collect()
        accepted.logger.banners()
        expect(accepted.records).toEqual([])
        expect(configured({}).consoleFormat("stdout")).toEqual({ format: "pretty", color })
    }
})

test("native records carry the error code, hint and safe details that default records carry", async () => {
    const annotations: Record<string, unknown>[] = []
    const printed: unknown[] = []
    const effectLogger = Logger.make((entry) => {
        annotations.push({ ...entry.fiber.getRef(References.CurrentLogAnnotations) })
        printed.push(...entry.cause.reasons.map((reason) => (reason._tag === "Fail" ? reason.error : undefined)))
    })
    const failure = new MessageError({
        reason: "rejected",
        outcome: "rejected",
        status: 403,
        apiError: apiErrorDetail({ code: "MISSING_PERMISSIONS" }),
    })
    const input = {
        level: "error",
        category: "events",
        code: "events.handlerFailed",
        message: "messageCreate handler failed",
        error: failure,
    } as const
    const nativeLogger = configured({}, true)
    await Effect.runPromise(nativeLogger.logEffect(input).pipe(Effect.withLogger(effectLogger)))
    const records: LogRecord[] = []
    configured({ sink: (record: LogRecord) => records.push(record) }).log(input)

    expect(records[0]!.error).toMatchObject({
        code: failure.code,
        hint: failure.hint,
        details: { apiError: "MISSING_PERMISSIONS" },
    })
    expect(annotations[0]).toMatchObject({
        "fluxerly.error.code": failure.code,
        "fluxerly.error.hint": failure.hint,
        "fluxerly.error.apiError": "MISSING_PERMISSIONS",
    })
    // The masked copy that Effect's printer shows names the code next to the error name
    expect(printed[0]).toMatchObject({ name: "MessageError", code: failure.code })
})

test("native records carry the code, hint and details of every error in the cause chain", async () => {
    const annotations: Record<string, unknown>[] = []
    const effectLogger = Logger.make((entry) => {
        annotations.push({ ...entry.fiber.getRef(References.CurrentLogAnnotations) })
    })
    const step = new MessageError({
        reason: "rejected",
        outcome: "rejected",
        status: 400,
        providerCode: "SOMETHING_NEW",
    })
    const failure = new MessageError({ reason: "network", outcome: "unknown", cause: step })
    const nativeLogger = configured({}, true)
    await Effect.runPromise(
        nativeLogger
            .logEffect({
                level: "error",
                category: "events",
                code: "events.handlerFailed",
                message: "messageCreate handler failed",
                error: failure,
            })
            .pipe(Effect.withLogger(effectLogger)),
    )
    expect(annotations[0]).toMatchObject({
        "fluxerly.error.code": failure.code,
        "fluxerly.error.reason": "network",
        "fluxerly.error.cause.code": step.code,
        "fluxerly.error.cause.status": 400,
        "fluxerly.error.cause.providerCode": "SOMETHING_NEW",
    })
})

test("ErrorInfo promotes retryable, retryAfterMs and capped masked validationErrors and reconstructs pretty output across JSON", () => {
    const token = "1456074443980800001.fixtureOnlyNotACredential0123456789abcdefgh"
    const manyErrors = Array.from({ length: 40 }, (_, index) => ({
        path: `embeds.${index}.title`,
        code: "CONTENT_EXCEEDS_MAX_LENGTH",
        message: index === 0 ? `Bad field with ${token}` : `Too long ${index}`,
    }))
    const validationFailure = new MessageError({
        reason: "rejected",
        outcome: "rejected",
        status: 400,
        apiError: apiErrorDetail({ code: "INVALID_FORM_BODY", errors: manyErrors }),
    })
    const rateLimited = new MessageError({
        reason: "rateLimit",
        outcome: "rejected",
        status: 429,
        retryAfterMs: 1_500,
    })
    const { logger, records } = collect({ dedupe: false })
    logger.log({
        level: "error",
        category: "commands",
        code: "commands.failed",
        message: "Command send failed",
        command: "send",
        error: validationFailure,
    })
    logger.log({
        level: "error",
        category: "events",
        code: "events.handlerFailed",
        message: "The messageCreate handler failed",
        error: rateLimited,
    })

    const validationInfo = records[0]!.error!
    expect(validationInfo.retryable).toBe(false)
    expect(validationInfo.validationErrors).toHaveLength(32)
    expect(Object.isFrozen(validationInfo.validationErrors)).toBe(true)
    expect(Object.isFrozen(validationInfo.validationErrors![0])).toBe(true)
    expect(validationInfo.validationErrors![0]).toMatchObject({
        path: "embeds.0.title",
        providerCode: "CONTENT_EXCEEDS_MAX_LENGTH",
    })
    expect(JSON.stringify(validationInfo)).not.toContain("fixtureOnlyNotACredential")

    expect(records[1]!.error).toMatchObject({ retryable: true, retryAfterMs: 1_500 })

    // Re-parsing from JSON strips in-process WeakMap state (as in a supervised parent) yet keeps Retry and Validation rails
    const roundTrippedValidation = JSON.parse(JSON.stringify(records[0])) as LogRecord
    const renderedValidation = prettyLine(roundTrippedValidation, false)
    expect(renderedValidation).toContain("  Retry: Do not retry unchanged")
    expect(renderedValidation).toContain("  Validation:")
    expect(renderedValidation).toContain("embeds.0.title [CONTENT_EXCEEDS_MAX_LENGTH]:")

    const roundTrippedRateLimit = JSON.parse(JSON.stringify(records[1])) as LogRecord
    expect(prettyLine(roundTrippedRateLimit, false)).toContain("  Retry: Safe to retry after 1500 ms")
})

test("Effect logger annotations mirror hint, requestId, retryable, retryAfterMs, validationErrors and otherErrors", async () => {
    const annotations: Record<string, unknown>[] = []
    const effectLogger = Logger.make((entry) => {
        annotations.push({ ...entry.fiber.getRef(References.CurrentLogAnnotations) })
    })
    const primary = new MessageError({
        reason: "rejected",
        outcome: "rejected",
        status: 400,
        apiError: apiErrorDetail({
            code: "INVALID_FORM_BODY",
            errors: [{ path: "content", code: "CANNOT_SEND_EMPTY_MESSAGE" }],
        }),
    })
    const cleanup = new MessageError({
        reason: "rateLimit",
        outcome: "rejected",
        status: 429,
        retryAfterMs: 2_500,
    })
    const cause = Cause.fromReasons([Cause.makeFailReason(primary), Cause.makeDieReason(cleanup)])
    const nativeLogger = configured({}, true)
    await Effect.runPromise(
        nativeLogger
            .logEffect({
                level: "error",
                category: "events",
                code: "events.handlerFailed",
                message: "The messageCreate handler failed",
                hint: "Provide content or an embed",
                requestId: 7,
                error: primary,
                cause,
            })
            .pipe(Effect.withLogger(effectLogger)),
    )
    expect(annotations[0]).toMatchObject({
        "fluxerly.hint": "Provide content or an embed",
        "fluxerly.requestId": 7,
        "fluxerly.error.retryable": false,
        "fluxerly.otherErrors.0.name": "MessageError",
        "fluxerly.otherErrors.0.code": cleanup.code,
        "fluxerly.otherErrors.0.retryable": true,
        "fluxerly.otherErrors.0.retryAfterMs": 2_500,
    })
    expect(JSON.parse(String(annotations[0]!["fluxerly.error.validationErrors"]))).toEqual([
        expect.objectContaining({ path: "content", providerCode: "CANNOT_SEND_EMPTY_MESSAGE" }),
    ])
})

test("REST logs correlate attempts, retries, rate limits, rejections and payloads with monotonic requestId", async () => {
    const clock = sdkClock()
    let calls = 0
    stubFetchWithHostedDiscovery(async () => {
        calls++
        if (calls === 1) return new Response(null, { status: 503 })
        if (calls === 2) return Response.json({ retry_after: 0.02 }, { status: 429 })
        if (calls === 3)
            return Response.json({ id: "10", channel_id: "20", content: "ok", author: { id: "30", username: "a" } })
        return Response.json({ code: "MISSING_PERMISSIONS", message: "Missing Permissions" }, { status: 403 })
    })
    const records: LogRecord[] = []
    const client = createClient({
        token: "fixture-only-not-a-credential-token",
        logging: {
            categories: { rest: "debug", ratelimit: "debug" },
            unsafe: { payloads: true, categories: ["rest"] },
            sink: (record) => records.push(record),
        },
    })
    expect((await driveSdkTime(clock, client.messages.fetch({ id: "10", channelId: "20" }))).isOk()).toBe(true)
    expect((await client.messages.send("20", { content: "hi" })).isErr()).toBe(true)
    await vi.waitFor(() => expect(records.some((record) => record.code === "rest.payloadReceived")).toBe(true))
    expect((await client.shutdown()).isOk()).toBe(true)

    const firstId = records.find((record) => record.code === "rest.request" && record.attempt === 1)?.requestId
    expect(firstId).toBe(1)
    for (const code of ["rest.retry", "ratelimit.wait", "rest.payloadReceived"] as const) {
        expect(records.find((record) => record.code === code)?.requestId).toBe(firstId)
    }
    const rejected = records.find((record) => record.code === "rest.rejected")!
    expect(rejected.requestId).toBe(2)
    expect(rejected.hint).toMatch(/Send messages/)
    expect(records.find((record) => record.code === "rest.payloadSent")?.requestId).toBe(2)
})

test("NO_COLOR follows no-color.org empty-string rule, and FORCE_COLOR=0 and TERM=dumb disable automatic color", () => {
    const stdoutTerminal = Object.getOwnPropertyDescriptor(process.stdout, "isTTY")
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true })
    try {
        vi.stubEnv("FLUXERLY_LOG_FORMAT", undefined)
        vi.stubEnv("FLUXERLY_LOG_COLOR", undefined)
        vi.stubEnv("FORCE_COLOR", undefined)
        vi.stubEnv("TERM", "xterm-256color")

        vi.stubEnv("NO_COLOR", "")
        expect(configured({}).consoleFormat("stdout")).toEqual({ format: "pretty", color: true })

        vi.stubEnv("NO_COLOR", "1")
        expect(configured({}).consoleFormat("stdout")).toEqual({ format: "pretty", color: false })

        vi.stubEnv("NO_COLOR", "")
        vi.stubEnv("FORCE_COLOR", "0")
        expect(configured({}).consoleFormat("stdout")).toEqual({ format: "pretty", color: false })

        vi.stubEnv("FORCE_COLOR", undefined)
        vi.stubEnv("TERM", "dumb")
        expect(configured({}).consoleFormat("stdout")).toEqual({ format: "pretty", color: false })

        // Explicit FLUXERLY_LOG_COLOR=1 forces color unless NO_COLOR is non-empty
        vi.stubEnv("FLUXERLY_LOG_COLOR", "1")
        expect(configured({}).consoleFormat("stdout")).toEqual({ format: "pretty", color: true })
        vi.stubEnv("NO_COLOR", "1")
        expect(configured({}).consoleFormat("stdout")).toEqual({ format: "pretty", color: false })
    } finally {
        if (stdoutTerminal) Object.defineProperty(process.stdout, "isTTY", stdoutTerminal)
        else delete (process.stdout as { isTTY?: boolean }).isTTY
    }
})

test("dedupe keeps warnings on different routes and commands separate", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"))
    const { logger, records } = collect({ dedupe: { windowMs: 60_000 } })
    logger.log({
        level: "warn",
        category: "rest",
        code: "rest.responseRejected",
        message: "Unexpected response",
        route: "/channels/:id/messages",
    })
    logger.log({
        level: "warn",
        category: "rest",
        code: "rest.responseRejected",
        message: "Unexpected response",
        route: "/guilds/:id/roles",
    })
    logger.log({
        level: "warn",
        category: "rest",
        code: "rest.responseRejected",
        message: "Unexpected response",
        route: "/guilds/:id/roles",
    })
    logger.log({
        level: "error",
        category: "commands",
        code: "commands.failed",
        message: "Command failed",
        command: "ping",
    })
    logger.log({
        level: "error",
        category: "commands",
        code: "commands.failed",
        message: "Command failed",
        command: "ban",
    })
    expect(records.filter((record) => record.code === "rest.responseRejected").map((record) => record.route)).toEqual([
        "/channels/:id/messages",
        "/guilds/:id/roles",
    ])
    expect(records.filter((record) => record.code === "commands.failed").map((record) => record.command)).toEqual([
        "ping",
        "ban",
    ])
})

test("prettyLine renders hint and payload rails, distinct styles, deduped handler message, ANSI sanitization and invalid timestamps", () => {
    vi.stubEnv("TERM", "xterm-256color")
    const { logger, records } = collect({ dedupe: false, unsafe: { payloads: true, categories: ["rest"] } })
    logger.log({
        level: "warn",
        category: "events",
        code: "events.dropped",
        message: "Dropped event",
        event: "messageCreate",
    })
    // Actionable warn code receives concise catalogue hint automatically
    expect(records[0]!.hint).toBe(logCodes["events.dropped"].action)
    const plainDrop = prettyLine(records[0]!, false)
    expect(plainDrop).toContain(`\n    Hint: ${records[0]!.hint}`)
    const colorDrop = prettyLine(records[0]!, true)
    expect(colorDrop).toContain("Hint:")

    // Payload traces print on a clean indented rail instead of double-JSON-escaped on line 1
    logger.payload(
        "rest",
        "rest.payloadSent",
        "POST /channels/:id/messages request body",
        { content: "hello world" },
        {
            requestId: 4,
            route: "/channels/:id/messages",
        },
    )
    const payloadRecord = records.find((record) => record.code === "rest.payloadSent")!
    const payloadPlain = prettyLine(payloadRecord, false)
    const payloadLines = payloadPlain.split("\n")
    expect(payloadLines[0]).toContain("requestId=4")
    expect(payloadLines[0]).not.toContain("payload=")
    expect(payloadLines[1]).toBe('    Payload: {"content":"hello world"}')

    // Distinct success info, debug vs info, status tinting and #requestId in color mode
    const readyColored = prettyLine(
        {
            time: "2026-12-01T00:00:00.000Z",
            level: "info",
            category: "lifecycle",
            code: "lifecycle.ready",
            message: "Ready",
        },
        true,
    )
    const restoredColored = prettyLine(
        {
            time: "2026-12-01T00:00:00.000Z",
            level: "info",
            category: "lifecycle",
            code: "lifecycle.sessionRestored",
            message: "Restored",
        },
        true,
    )
    expect(readyColored).toContain("\u001b[1;32m")
    expect(restoredColored).toContain("\u001b[1;32m")

    const debugColored = prettyLine(
        {
            time: "2026-12-01T00:00:00.000Z",
            level: "debug",
            category: "rest",
            code: "rest.request",
            message: "GET /x returned 200 in 5 ms",
            requestId: 12,
            status: 200,
        },
        true,
    )
    const infoColored = prettyLine(
        {
            time: "2026-12-01T00:00:00.000Z",
            level: "info",
            category: "gateway",
            code: "lifecycle.starting",
            message: "Starting",
        },
        true,
    )
    expect(debugColored).toContain("\u001b[35m")
    expect(debugColored).toContain("#12")
    expect(debugColored).toContain("\u001b[32m200")
    expect(infoColored).toContain("\u001b[36m")

    // Handler failure avoids repeating the full error message on line 1 when error follows on line 2
    const longErr = new TypeError("A very long failure message that should not be repeated verbatim on line one")
    const handlerPretty = prettyLine(
        {
            time: "2026-12-01T00:00:00.000Z",
            level: "error",
            category: "events",
            code: "events.handlerFailed",
            message: `The messageCreate handler failed: ${longErr.message}`,
            error: { origin: "application", name: "TypeError", message: longErr.message },
        },
        false,
    )
    const handlerLines = handlerPretty.split("\n")
    expect(handlerLines[0]).toContain("The messageCreate handler failed")
    expect(handlerLines[0]).not.toContain(longErr.message)
    expect(handlerLines[1]).toContain(longErr.message)

    // Untrusted ANSI escapes and CR/LF cannot spoof terminal styling or break line 1, and invalid dates avoid NaN
    const adversarial = prettyLine(
        {
            time: "not-a-date",
            level: "warn",
            category: "sdk",
            code: "sdk.test",
            message: "Line1\n\u001b[31mSPOOFED\u001b[0m\rOverwrite",
            fields: { note: "bad\u001b[32mgreen\u001b[0m" },
        },
        false,
    )
    expect(adversarial.split("\n")).toHaveLength(1)
    expect(adversarial).not.toContain("NaN")
    expect(adversarial).toContain("not-a-date")
    // oxlint-disable-next-line no-control-regex -- Verifies raw ANSI escapes are stripped from untrusted fields
    expect(adversarial).not.toMatch(/\x1b\[/)
    expect(adversarial).toContain("Line1\\nSPOOFED\\rOverwrite")
})

test("errorText sanitizes CR, OSC and non-CSI escapes and keeps multiline bold styling scoped per line", () => {
    vi.stubEnv("TERM", "xterm-256color")
    const adversarialMessage =
        "Line 1\u001b]0;spoofed-title\u0007\r\nLine 2\rFakeOverwrite\n\u001b]8;;https://evil.test\u001b\\Click\u001b]8;;\u001b\\ \u001bc\u001b(B\u001b7clean"
    const entry: LogRecord = {
        time: "2026-12-01T00:00:00.000Z",
        level: "error",
        category: "events",
        code: "events.handlerFailed",
        message: "The messageCreate handler failed",
        error: { origin: "application", name: "Error", message: adversarialMessage },
    }

    const plain = prettyLine(entry, false)
    expect(plain).not.toContain("\r")
    expect(plain).not.toContain("\u001b")
    expect(plain).not.toContain("spoofed-title")
    expect(plain).not.toContain("evil.test")
    const plainLines = plain.split("\n")
    expect(plainLines).toHaveLength(4)
    expect(plainLines[1]).toBe("    Error: Line 1")
    expect(plainLines[2]).toBe("      Line 2\\rFakeOverwrite")
    expect(plainLines[3]).toBe("      Click clean")

    const colored = prettyLine(entry, true)
    expect(colored).not.toContain("\r")
    expect(colored).not.toContain("spoofed-title")
    expect(colored).not.toContain("evil.test")
    const coloredLines = colored.split("\n")
    expect(coloredLines).toHaveLength(4)
    // Each error line has its own gutter rail and opens and closes bold styling on that line so prefixing never bleeds
    for (const line of coloredLines.slice(1)) {
        expect(line).toMatch(/[│|]/)
        // oxlint-disable-next-line no-control-regex -- Verifies bold styling opens and closes on each line
        expect(line).toMatch(/\u001b\[1m[^\n]+\u001b\[0m$/)
    }
    expect(coloredLines[2]).toContain("Line 2\\rFakeOverwrite")
    expect(coloredLines[3]).toContain("Click clean")
})

test("FLUXERLY_LOG_COLOR ignores Object.prototype property names with sdk.unknownEnvironmentValue", () => {
    const stdoutTerminal = Object.getOwnPropertyDescriptor(process.stdout, "isTTY")
    Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true })
    try {
        vi.stubEnv("FLUXERLY_LOG_FORMAT", "pretty")
        vi.stubEnv("NO_COLOR", undefined)
        vi.stubEnv("FORCE_COLOR", undefined)
        for (const value of ["constructor", "__proto__", "toString", "valueOf"]) {
            vi.stubEnv("FLUXERLY_LOG_COLOR", value)
            const captured = collect()
            captured.logger.banners()
            expect(captured.records).toEqual([
                expect.objectContaining({
                    level: "warn",
                    code: "sdk.unknownEnvironmentValue",
                    fields: expect.objectContaining({ variable: "FLUXERLY_LOG_COLOR" }),
                }),
            ])
            expect(captured.logger.consoleFormat("stdout")).toEqual({ format: "pretty", color: false })
        }
    } finally {
        if (stdoutTerminal) Object.defineProperty(process.stdout, "isTTY", stdoutTerminal)
        else delete (process.stdout as { isTTY?: boolean }).isTTY
    }
})

test("prettyLine, errorText and describeError strip 8-bit C1 sequences and ST terminators", () => {
    const c1Message =
        "head \x9b31mSPOOFED\x9b0m \x9d0;c1-title\x9c \x90dcs-secret\x9c \x98sos-secret\x9c \x9epm-secret\x9c \x9fapc-secret\x9c \x1b]0;esc-st\x9c tail\x9d"
    const entry: LogRecord = {
        time: "2026-12-01T00:00:00.000Z",
        level: "error",
        category: "events",
        code: "events.handlerFailed",
        message: "The messageCreate handler failed",
        fields: { note: "tag \x9b32mgreen\x9b0m \x9d0;field-title\x9c" },
        error: { origin: "application", name: "Error", message: c1Message },
    }
    const plain = prettyLine(entry, false)
    const described = describeError(new Error(c1Message))
    for (const output of [plain, described]) {
        expect(output).toContain("head SPOOFED")
        expect(output).toContain("tail")
        for (const stripped of [
            "c1-title",
            "dcs-secret",
            "sos-secret",
            "pm-secret",
            "apc-secret",
            "esc-st",
            "\x9b",
            "\x9c",
            "\x9d",
            "\x90",
            "\x98",
            "\x9e",
            "\x9f",
        ])
            expect(output).not.toContain(stripped)
    }
    expect(plain).not.toContain("field-title")
})

test("FluxerlyError.details masks secrets and credential keys across sinks, JSON logs, pretty logs and native Effect annotations", async () => {
    class DetailCanaryError extends FluxerlyError {
        readonly _tag = "DetailCanaryError"
    }
    const clientSecret = "customClientCanarySecretToken99"
    const nestedSecret = "nestedClientSecretCanaryValue88"
    const rawToken = "short-raw-token"
    const rawApiKey = "short-raw-apikey"
    const rawPassword = "short-raw-password"
    const rawAuth = "Basic dXNlcjpwYXNz"
    const rawSecret = "short-raw-secret"
    const failure = new DetailCanaryError("Operation failed", {
        code: "test.detailMasking",
        details: {
            token: rawToken,
            secret: rawSecret,
            password: rawPassword,
            apiKey: rawApiKey,
            authorization: rawAuth,
            note: `carried ${clientSecret}`,
            nested: {
                clientSecret: nestedSecret,
                items: [`Authorization: Bot ${clientSecret}`, 42, true, null],
            },
            requiredPermissions: ["SendMessages"],
            streamUsed: true,
            read: true,
            uploadSlotsBusy: false,
            count: 7,
            empty: null,
        },
    })
    const input = {
        level: "error",
        category: "rest",
        code: "rest.test" as LogCode,
        message: "Request failed",
        error: failure,
    } as const

    // 1. Custom sink receives a frozen masked details object while preserving non-secret structured facts
    const sunk = collect({ dedupe: false })
    sunk.logger.addSecret(clientSecret)
    sunk.logger.log(input)
    const sunkDetails = sunk.records[0]!.error!.details!
    expect(Object.isFrozen(sunkDetails)).toBe(true)
    expect(Object.isFrozen(sunkDetails.nested)).toBe(true)
    expect(Object.isFrozen((sunkDetails.nested as { readonly items: readonly unknown[] }).items)).toBe(true)
    expect(sunkDetails).toEqual({
        token: "[redacted]",
        secret: "[redacted]",
        password: "[redacted]",
        apiKey: "[redacted]",
        authorization: "[redacted]",
        note: "carried [redacted]",
        nested: {
            clientSecret: "[redacted]",
            items: ["Authorization: [redacted]", 42, true, null],
        },
        requiredPermissions: ["SendMessages"],
        streamUsed: true,
        read: true,
        uploadSlotsBusy: false,
        count: 7,
        empty: null,
    })

    // 2. JSON and pretty console outputs never emit raw details credentials
    const printed: string[] = []
    vi.spyOn(console, "error").mockImplementation((line: unknown) => void printed.push(String(line)))
    const jsonLogger = configured({ format: "json", dedupe: false })
    jsonLogger.addSecret(clientSecret)
    jsonLogger.log(input)
    const parsedJson = JSON.parse(printed[0]!) as LogRecord
    expect(parsedJson.error?.details).toEqual(sunkDetails)

    const prettyLogger = configured({ format: "pretty", dedupe: false })
    prettyLogger.addSecret(clientSecret)
    prettyLogger.log(input)

    // 3. Native Effect annotations mask string and object details while keeping primitive types
    const annotations: Record<string, unknown>[] = []
    const effectLogger = Logger.make((entry) => {
        annotations.push({ ...entry.fiber.getRef(References.CurrentLogAnnotations) })
    })
    const nativeLogger = configured({ dedupe: false }, true)
    nativeLogger.addSecret(clientSecret)
    await Effect.runPromise(nativeLogger.logEffect(input).pipe(Effect.withLogger(effectLogger)))
    expect(annotations[0]).toMatchObject({
        "fluxerly.error.token": "[redacted]",
        "fluxerly.error.secret": "[redacted]",
        "fluxerly.error.password": "[redacted]",
        "fluxerly.error.apiKey": "[redacted]",
        "fluxerly.error.authorization": "[redacted]",
        "fluxerly.error.note": "carried [redacted]",
        "fluxerly.error.streamUsed": true,
        "fluxerly.error.read": true,
        "fluxerly.error.uploadSlotsBusy": false,
        "fluxerly.error.count": 7,
        "fluxerly.error.empty": null,
    })

    const allOutputs = [JSON.stringify(sunk.records), printed.join("\n"), JSON.stringify(annotations)].join("\n")
    for (const secret of [clientSecret, nestedSecret, rawToken, rawApiKey, rawPassword, rawAuth, rawSecret])
        expect(allOutputs).not.toContain(secret)
})

test("FluxerlyError.toJSON masks credential details and handles BigInt, cycles and throwing getters without throwing", () => {
    class JsonDetailError extends FluxerlyError {
        readonly _tag = "JsonDetailError"
    }
    const circular: Record<string, unknown> = {
        token: "circular-raw-token",
        label: "kept-cycle-label",
    }
    circular.self = circular
    const bearer = "Bearer toJsonCanarySecretToken0123456789"
    const nestedSecret = "nested-tojson-secret-value"
    const failure = new JsonDetailError("Failed with details", {
        code: "test.toJsonDetails",
        details: {
            token: "raw-tojson-token",
            password: "raw-tojson-password",
            authorization: bearer,
            note: `saw ${bearer}`,
            snowflake: 9007199254740993123n,
            circular,
            nested: {
                apiKey: nestedSecret,
                count: 3,
            },
            safe: "visible-fact",
        },
    })

    const json = failure.toJSON()
    expect(Object.isFrozen(json.details)).toBe(true)
    expect(Object.isFrozen(json.details.nested)).toBe(true)
    expect(json.details).toEqual({
        token: "[redacted]",
        password: "[redacted]",
        authorization: "[redacted]",
        note: "saw Bearer [redacted]",
        snowflake: "9007199254740993123",
        circular: {
            token: "[redacted]",
            label: "kept-cycle-label",
            self: "[circular]",
        },
        nested: {
            apiKey: "[redacted]",
            count: 3,
        },
        safe: "visible-fact",
    })
    const serialized = JSON.stringify(failure)
    expect(() => JSON.parse(serialized)).not.toThrow()
    for (const leaked of [
        "raw-tojson-token",
        "raw-tojson-password",
        "circular-raw-token",
        "toJsonCanarySecretToken0123456789",
        nestedSecret,
    ])
        expect(serialized).not.toContain(leaked)
    expect(serialized).toContain("visible-fact")
    expect(serialized).toContain("9007199254740993123")

    // Throwing getters inside details and hostile Proxy details never throw from toJSON()
    const throwingNested = {
        secret: "nested-getter-secret",
        get boom(): string {
            throw new Error("getter exploded")
        },
    }
    const withGetter = new JsonDetailError("Getter detail failure", {
        code: "test.toJsonGetter",
        details: {
            safe: "still-here",
            token: "raw-token-beside-getter",
            nested: throwingNested,
        },
    })
    const getterJson = withGetter.toJSON()
    expect(getterJson.details.safe).toBe("still-here")
    expect(getterJson.details.token).toBe("[redacted]")
    expect(String(getterJson.details.nested)).not.toContain("nested-getter-secret")
    expect(() => JSON.stringify(withGetter)).not.toThrow()

    const hostileProxy = new Proxy(
        {},
        {
            ownKeys() {
                throw new Error("ownKeys exploded")
            },
        },
    )
    const withHostileDetails = new JsonDetailError("Hostile details", { code: "test.hostile" })
    Object.defineProperty(withHostileDetails, "details", { value: hostileProxy })
    expect(withHostileDetails.toJSON().details).toEqual({})
})
