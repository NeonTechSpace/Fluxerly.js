import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Redacted from "effect/Redacted"
import * as Stream from "effect/Stream"
import { expect, test, vi } from "vitest"
import { ConfigurationError } from "../../src/errors.js"
import { supervisor as defaultSupervisor } from "../../src/index.js"
import { supervisor as nativeSupervisor } from "../../src/effect.js"
import {
    decodeIpcForwardError,
    encodeIpcForwardError,
    isIpcForwardCancelFrame,
    isIpcForwardFrame,
    isIpcForwardResponseFrame,
    isIpcRequestFrame,
    isIpcResponseFrame,
    isValidIpcTopic,
    isWireBroadcastEntry,
    maximumIpcPayloadBytes,
    maximumIpcTopicLength,
    sanitizeIpcError,
    serializeIpcValue,
    withinIpcPayloadLimit,
} from "../../src/internal/supervisor/protocol.js"
import { SupervisorIpcError, type SupervisorAssignment, type SupervisorIpcReason } from "../../src/supervisor.js"
import { modes } from "../support/both-apis.js"
import { expectFailure } from "../support/settle.js"

const emDash = String.fromCharCode(0x2014)
const exactValues = new Set(["true", "false", "null"])

function wordingProblems(text: string): string[] {
    const problems: string[] = []
    if (text.includes(emDash)) problems.push("em dash")
    for (const match of text.matchAll(/\S*;(?=\s|$)/g)) problems.push(`semicolon in ${JSON.stringify(match[0])}`)
    for (const paragraph of text.split(/\n\s*\n/))
        if (/[^.]\.\s*$/.test(paragraph))
            problems.push(`final period in ${JSON.stringify(paragraph.trim().slice(-40))}`)
    for (const match of text.matchAll(/: ([a-z]+)(?=[\s,)]|$)/g))
        if (!exactValues.has(match[1]!)) problems.push(`lowercase after a colon in ${JSON.stringify(match[0])}`)
    return problems
}

const allReasons: readonly SupervisorIpcReason[] = [
    "input",
    "notOwned",
    "notReady",
    "timeout",
    "handlerFailed",
    "disconnected",
    "payloadTooLarge",
]

test("SupervisorIpcError sets stable codes, fields, masking and wording for every reason", () => {
    for (const reason of allReasons) {
        const error = new SupervisorIpcError(reason, {
            topic: "stats",
            childId: "worker-0",
            remoteError:
                reason === "handlerFailed" ? { name: "TypeError", message: "Bad value", code: "ERR_BAD" } : null,
        })
        expect(error._tag).toBe("SupervisorIpcError")
        expect(error.name).toBe("SupervisorIpcError")
        expect(error.code).toBe(`supervisor.ipc.${reason}`)
        expect(error.reason).toBe(reason)
        expect(error.topic).toBe("stats")
        expect(error.childId).toBe("worker-0")
        expect(error.hint).toBeTruthy()
        expect(wordingProblems(error.message)).toEqual([])
        expect(wordingProblems(error.hint!)).toEqual([])
        expect(error.toJSON()).toMatchObject({
            _tag: "SupervisorIpcError",
            code: `supervisor.ipc.${reason}`,
            details: expect.objectContaining({ reason, topic: "stats", childId: "worker-0" }),
        })
    }
})

test("serializeIpcValue and withinIpcPayloadLimit enforce the exact 262,144-byte UTF-8 cap", () => {
    expect(serializeIpcValue(undefined)).toEqual({ ok: true, hasValue: false })
    expect(serializeIpcValue(null)).toEqual({ ok: true, hasValue: true, value: null, bytes: 4 })
    expect(serializeIpcValue({ count: 3 })).toEqual({ ok: true, hasValue: true, value: { count: 3 }, bytes: 11 })

    // JSON quotes add 2 bytes, so a string of 262,142 ASCII characters serializes to exactly 262,144 bytes
    const exactLimit = "a".repeat(maximumIpcPayloadBytes - 2)
    expect(serializeIpcValue(exactLimit)).toEqual({
        ok: true,
        hasValue: true,
        value: exactLimit,
        bytes: maximumIpcPayloadBytes,
    })
    expect(withinIpcPayloadLimit(exactLimit)).toBe(true)

    const oneByteOver = "a".repeat(maximumIpcPayloadBytes - 1)
    expect(serializeIpcValue(oneByteOver)).toEqual({ ok: false, reason: "payloadTooLarge" })
    expect(withinIpcPayloadLimit(oneByteOver)).toBe(false)

    // Multi-byte UTF-8 characters (4 bytes each) count by UTF-8 bytes rather than UTF-16 code units
    const emojiOver = "😀".repeat(Math.floor(maximumIpcPayloadBytes / 4))
    expect(emojiOver.length).toBeLessThan(maximumIpcPayloadBytes)
    expect(serializeIpcValue(emojiOver)).toEqual({ ok: false, reason: "payloadTooLarge" })

    const circular: Record<string, unknown> = {}
    circular.self = circular
    expect(serializeIpcValue(circular)).toEqual({ ok: false, reason: "notSerializable" })
    expect(serializeIpcValue(1n)).toEqual({ ok: false, reason: "notSerializable" })
    expect(serializeIpcValue(() => undefined)).toEqual({ ok: false, reason: "notSerializable" })
    expect(serializeIpcValue(Symbol("x"))).toEqual({ ok: false, reason: "notSerializable" })
})

test("IPC wire frame guards reject malformed keys, bad topics, wrong generations and oversized payloads", () => {
    expect(isValidIpcTopic("x")).toBe(true)
    expect(isValidIpcTopic("x".repeat(maximumIpcTopicLength))).toBe(true)
    expect(isValidIpcTopic("")).toBe(false)
    expect(isValidIpcTopic("   ")).toBe(false)
    expect(isValidIpcTopic("x".repeat(maximumIpcTopicLength + 1))).toBe(false)

    const oversized = "b".repeat(maximumIpcPayloadBytes)

    // ipcRequest
    expect(isIpcRequestFrame({ type: "ipcRequest", generation: 1, requestId: 0, topic: "ping" }, 1)).toBe(true)
    expect(
        isIpcRequestFrame({ type: "ipcRequest", generation: 1, requestId: 4, topic: "ping", payload: { ok: true } }, 1),
    ).toBe(true)
    expect(isIpcRequestFrame({ type: "ipcRequest", generation: 2, requestId: 0, topic: "ping" }, 1)).toBe(false)
    expect(isIpcRequestFrame({ type: "ipcRequest", generation: 1, requestId: -1, topic: "ping" }, 1)).toBe(false)
    expect(isIpcRequestFrame({ type: "ipcRequest", generation: 1, requestId: 1.5, topic: "ping" }, 1)).toBe(false)
    expect(isIpcRequestFrame({ type: "ipcRequest", generation: 1, requestId: 0, topic: " " }, 1)).toBe(false)
    expect(isIpcRequestFrame({ type: "ipcRequest", generation: 1, requestId: 0, topic: "ping", extra: 1 }, 1)).toBe(
        false,
    )
    expect(
        isIpcRequestFrame({ type: "ipcRequest", generation: 1, requestId: 0, topic: "ping", payload: oversized }, 1),
    ).toBe(false)

    // ipcResponse
    expect(isIpcResponseFrame({ type: "ipcResponse", generation: 1, requestId: 0, ok: true }, 1)).toBe(true)
    expect(isIpcResponseFrame({ type: "ipcResponse", generation: 1, requestId: 0, ok: true, value: 42 }, 1)).toBe(true)
    expect(
        isIpcResponseFrame(
            { type: "ipcResponse", generation: 1, requestId: 0, ok: false, error: { name: "Error", message: "boom" } },
            1,
        ),
    ).toBe(true)
    expect(
        isIpcResponseFrame(
            {
                type: "ipcResponse",
                generation: 1,
                requestId: 0,
                ok: false,
                error: { name: "Error", message: "boom", code: "E_TEST" },
            },
            1,
        ),
    ).toBe(true)
    expect(
        isIpcResponseFrame({ type: "ipcResponse", generation: 1, requestId: 0, ok: true, value: oversized }, 1),
    ).toBe(false)
    expect(
        isIpcResponseFrame(
            { type: "ipcResponse", generation: 1, requestId: 0, ok: false, error: { name: "", message: "boom" } },
            1,
        ),
    ).toBe(false)
    expect(
        isIpcResponseFrame(
            {
                type: "ipcResponse",
                generation: 1,
                requestId: 0,
                ok: false,
                error: { name: "Error", message: "boom", extra: true },
            },
            1,
        ),
    ).toBe(false)
    expect(isIpcResponseFrame({ type: "ipcResponse", generation: 1, requestId: 0, ok: true, error: {} }, 1)).toBe(false)

    // ipcForward
    expect(
        isIpcForwardFrame(
            { type: "ipcForward", generation: 1, requestId: 2, target: { kind: "all" }, topic: "stats" },
            1,
        ),
    ).toBe(true)
    expect(
        isIpcForwardFrame(
            {
                type: "ipcForward",
                generation: 1,
                requestId: 2,
                target: { kind: "guild", guildId: "4194304" },
                topic: "lookup",
                payload: { fields: ["name"] },
                timeoutMs: 2_000,
            },
            1,
        ),
    ).toBe(true)
    expect(
        isIpcForwardFrame(
            { type: "ipcForward", generation: 1, requestId: 2, target: { kind: "all", extra: 1 }, topic: "stats" },
            1,
        ),
    ).toBe(false)
    expect(
        isIpcForwardFrame(
            { type: "ipcForward", generation: 1, requestId: 2, target: { kind: "guild" }, topic: "stats" },
            1,
        ),
    ).toBe(false)
    expect(
        isIpcForwardFrame(
            {
                type: "ipcForward",
                generation: 1,
                requestId: 2,
                target: { kind: "all" },
                topic: "stats",
                payload: oversized,
            },
            1,
        ),
    ).toBe(false)
    expect(
        isIpcForwardFrame(
            {
                type: "ipcForward",
                generation: 1,
                requestId: 2,
                target: { kind: "all" },
                topic: "stats",
                timeoutMs: 0,
            },
            1,
        ),
    ).toBe(false)

    // ipcForwardResponse and broadcast entries
    expect(
        isIpcForwardResponseFrame({ type: "ipcForwardResponse", generation: 1, requestId: 2, ok: true, value: [] }, 1),
    ).toBe(true)
    expect(
        isIpcForwardResponseFrame(
            {
                type: "ipcForwardResponse",
                generation: 1,
                requestId: 2,
                ok: false,
                error: { name: "SupervisorIpcError", message: "Not owned", code: "supervisor.ipc.notOwned" },
            },
            1,
        ),
    ).toBe(true)
    expect(
        isIpcForwardResponseFrame(
            { type: "ipcForwardResponse", generation: 1, requestId: 2, ok: true, value: oversized },
            1,
        ),
    ).toBe(false)
    expect(isWireBroadcastEntry({ childId: "a", ok: true, value: 1 })).toBe(true)
    expect(isWireBroadcastEntry({ childId: "a", ok: true })).toBe(true)
    expect(
        isWireBroadcastEntry({
            childId: "a",
            ok: false,
            error: { name: "SupervisorIpcError", message: "Timed out", code: "supervisor.ipc.timeout" },
        }),
    ).toBe(true)
    expect(isWireBroadcastEntry({ childId: "", ok: true })).toBe(false)
    expect(isWireBroadcastEntry({ childId: "a", ok: true, extra: 1 })).toBe(false)
})

test("sanitizeIpcError masks credentials and forward error encode/decode preserves SupervisorIpcError", () => {
    const leaky = new Error("Authorization: Bearer secret-bearer-token-1234567890")
    const sanitized = sanitizeIpcError(leaky)
    expect(sanitized.message).not.toContain("secret-bearer-token-1234567890")

    const throwingError = new Error("fallback")
    Object.defineProperty(throwingError, "message", {
        get() {
            throw new Error("getter exploded")
        },
    })
    expect(() => sanitizeIpcError(throwingError)).not.toThrow()

    const original = new SupervisorIpcError("handlerFailed", {
        topic: "guild-info",
        childId: "shard-1",
        remoteError: { name: "RangeError", message: "Out of bounds", code: "E_RANGE" },
    })
    const wire = encodeIpcForwardError(original)
    const decoded = decodeIpcForwardError(wire, "guild-info")
    expect(decoded).toBeInstanceOf(SupervisorIpcError)
    expect(decoded.reason).toBe("handlerFailed")
    expect(decoded.topic).toBe("guild-info")
    expect(decoded.childId).toBe("shard-1")
    expect(decoded.remoteError).toEqual({ name: "RangeError", message: "Out of bounds", code: "E_RANGE" })
})

const baseOptions = {
    entry: new URL("../client/supervisor/workers/supervisor-worker.js", import.meta.url),
    totalShards: 1,
    processes: 1,
    logging: { level: "silent" as const },
}

async function createFailure(mode: "default" | "native", options: unknown): Promise<unknown> {
    if (mode === "default") {
        try {
            const created = defaultSupervisor.create(options as never)
            await created.shutdown()
            return undefined
        } catch (error) {
            return error
        }
    }
    const cause = await expectFailure(nativeSupervisor.create(options as never))
    const reason = cause.reasons[0]
    return reason?._tag === "Die" ? reason.defect : undefined
}

test.each(modes)("%s validates watchdogMs against diagnosticsIntervalMs and maximumTimerMs", async (mode) => {
    // Default omitted, false, and exact 2x diagnosticsIntervalMs boundary are accepted
    for (const valid of [
        baseOptions,
        { ...baseOptions, watchdogMs: false as const },
        { ...baseOptions, watchdogMs: 10_000 },
        { ...baseOptions, diagnosticsIntervalMs: 1_000, watchdogMs: 2_000 },
    ]) {
        if (mode === "default") {
            const created = defaultSupervisor.create(valid)
            await created.shutdown()
        } else {
            const created = await Effect.runPromise(nativeSupervisor.create(valid))
            await Effect.runPromise(created.shutdown())
        }
    }

    // Rejects values below 2x diagnosticsIntervalMs, non-integers, booleans other than false, and overflows
    for (const invalid of [
        { ...baseOptions, watchdogMs: 9_999 },
        { ...baseOptions, diagnosticsIntervalMs: 1_000, watchdogMs: 1_999 },
        { ...baseOptions, watchdogMs: 0 },
        { ...baseOptions, watchdogMs: -1 },
        { ...baseOptions, watchdogMs: 10_000.5 },
        { ...baseOptions, watchdogMs: true },
        { ...baseOptions, watchdogMs: null },
        { ...baseOptions, watchdogMs: "10000" },
        { ...baseOptions, watchdogMs: 2_147_483_648 },
        { ...baseOptions, diagnosticsIntervalMs: 1_500_000_000, watchdogMs: 2_000_000_000 },
    ]) {
        const error = await createFailure(mode, invalid)
        expect(error).toBeInstanceOf(ConfigurationError)
        expect(error).toMatchObject({ field: "watchdogMs" })
    }

    // Unknown misspelled key suggests watchdogMs
    const misspelled = await createFailure(mode, { ...baseOptions, watchdogM: 10_000 })
    expect(misspelled).toBeInstanceOf(ConfigurationError)
    expect(misspelled).toMatchObject({ hint: expect.stringContaining('"watchdogMs"') })
})

test("Effect supervisor.create accepts Redacted token for totalShards auto and never quotes secrets on error", async () => {
    const validSecret = "fixture-redacted-auto-token-value"
    const created = await Effect.runPromise(
        nativeSupervisor.create({
            ...baseOptions,
            totalShards: "auto",
            token: Redacted.make(validSecret),
        }),
    )
    await Effect.runPromise(created.shutdown())

    const leakedCandidate = "super-secret-value-must-never-appear"
    for (const invalidOptions of [
        // Numeric totalShards rejects token without quoting it
        { ...baseOptions, totalShards: 1, token: Redacted.make(leakedCandidate) },
        // Blank Redacted token fails ConfigurationError("token")
        { ...baseOptions, totalShards: "auto", token: Redacted.make("   ") },
        // Auth-prefixed Redacted token fails ConfigurationError("token") without quoting the secret
        { ...baseOptions, totalShards: "auto", token: Redacted.make(`Bot ${leakedCandidate}`) },
        // Non-string wrapped in Redacted fails ConfigurationError("token") without quoting
        { ...baseOptions, totalShards: "auto", token: Redacted.make(12345 as unknown as string) },
    ]) {
        const error = await createFailure("native", invalidOptions)
        expect(error).toBeInstanceOf(ConfigurationError)
        expect(error).toMatchObject({ field: "token" })
        const serialized = JSON.stringify((error as ConfigurationError).toJSON())
        expect(serialized).not.toContain(leakedCandidate)
        expect((error as ConfigurationError).message).not.toContain(leakedCandidate)
    }
})

test("Effect supervisor.child.run unwraps Redacted token and never leaks invalid redacted secrets", async () => {
    const assignment = Deferred.makeUnsafe<SupervisorAssignment, never>()
    const stop = Deferred.makeUnsafe<void, never>()
    Deferred.doneUnsafe(assignment, Effect.succeed({ totalShards: 1, shardIds: Object.freeze([0]) }))

    const bridge = {
        identifyGate: { permit: () => Effect.void },
        accountLimits: {
            shareGlobalPause: () => undefined,
            onGlobalPause: () => undefined,
            members: { request: () => Effect.succeed({ kind: "unreachable" }), sent: () => undefined },
        },
        waitForAssignment: () => Deferred.await(assignment),
        waitForStop: () => Deferred.await(stop),
        ready: vi.fn(),
        state: vi.fn(),
        failed: vi.fn(),
        close: vi.fn(),
        reportDiagnostics: vi.fn(),
        drainMs: 0,
    }

    vi.resetModules()
    vi.doMock("#sdk/internal/supervisor", async (importOriginal) => ({
        ...(await importOriginal<object>()),
        ChildBridge: { open: () => Effect.succeed(bridge) },
    }))
    const { makeNativeSupervisor } = await import("../../src/native-supervisor.js")
    const receivedTokens: unknown[] = []
    const tools = makeNativeSupervisor((options) => {
        receivedTokens.push(options.token)
        return Effect.succeed({
            observeState: () => Stream.empty,
            run: () => Effect.never,
            shutdown: () => Effect.void,
            diagnostics: () => ({ state: "Connected" }),
            state: "Connected",
        } as never)
    })

    const running = Effect.runPromiseExit(
        tools.child.run({
            token: Redacted.make("fixture-redacted-child-token"),
            configure: () => Effect.void,
        }),
    )
    await vi.waitFor(() => expect(receivedTokens).toHaveLength(1))
    expect(receivedTokens[0]).toBe("fixture-redacted-child-token")
    Deferred.doneUnsafe(stop, Effect.void)
    expect(Exit.isSuccess(await running)).toBe(true)

    // Invalid Redacted token passes through normalizeToken via real openClient without leaking secret
    const secret = "child-secret-never-quoted-123"
    const { ConfigurationError: FreshConfigurationError } = await import("../../src/errors.js")
    const { openClient } = await import("../../src/api/effect/client.js")
    const realTools = makeNativeSupervisor(openClient)
    const exit = await Effect.runPromiseExit(
        realTools.child.run({
            token: Redacted.make(`Bot ${secret}`),
            configure: () => Effect.void,
        }),
    )
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
        const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail")
        expect(failure?._tag).toBe("Fail")
        const error = failure?._tag === "Fail" ? failure.error : undefined
        expect(error).toBeInstanceOf(FreshConfigurationError)
        expect(error).toMatchObject({ _tag: "ConfigurationError", field: "token" })
        expect((error as ConfigurationError).message).not.toContain(secret)
        expect(JSON.stringify((error as ConfigurationError).toJSON())).not.toContain(secret)
    }
})

test("isIpcForwardCancelFrame validates cancel frames, sanitizeIpcError masks caller secrets, and native child accepts EffectSessionStore", async () => {
    expect(isIpcForwardCancelFrame({ type: "ipcForwardCancel", generation: 1, requestId: 5 }, 1)).toBe(true)
    expect(isIpcForwardCancelFrame({ type: "ipcForwardCancel", generation: 2, requestId: 5 }, 1)).toBe(false)
    expect(isIpcForwardCancelFrame({ type: "ipcForwardCancel", generation: 1, requestId: -1 }, 1)).toBe(false)
    expect(isIpcForwardCancelFrame({ type: "ipcForwardCancel", generation: 1, requestId: 5, extra: true }, 1)).toBe(
        false,
    )

    const secret = "plain-logger-secret-value-42"
    const sanitized = sanitizeIpcError(new Error(`failed with ${secret}`), [secret])
    expect(sanitized.message).not.toContain(secret)

    // Verify native SupervisorChildOptions accepts EffectSessionStore without casts
    const effectSessions = {
        load: () => Effect.succeed(undefined),
        save: () => Effect.void,
    }
    const stop = Deferred.makeUnsafe<void>()
    let receivedSessions: unknown
    const bridge = {
        waitForAssignment: () => Effect.succeed({ totalShards: 1, shardIds: [0] }),
        waitForStop: () => Deferred.await(stop),
        ready: () => undefined,
        state: () => undefined,
        failed: () => undefined,
        reportDiagnostics: () => undefined,
        close: () => undefined,
        addSecret: () => undefined,
        setSecretReader: () => undefined,
        drainMs: 0,
        identifyGate: { permit: () => Effect.void },
        accountLimits: {
            shareGlobalPause: () => undefined,
            onGlobalPause: () => undefined,
            members: { request: () => Effect.succeed({ kind: "unreachable" as const }), sent: () => undefined },
        },
        registerIpcHandler: () => () => undefined,
        ipcBroadcast: () => Effect.succeed([]),
        ipcRequestForGuild: () => Effect.succeed(undefined),
    }
    vi.resetModules()
    vi.doMock("#sdk/internal/supervisor", async (importOriginal) => ({
        ...(await importOriginal<object>()),
        ChildBridge: { open: () => Effect.succeed(bridge) },
    }))
    const { makeNativeSupervisor } = await import("../../src/native-supervisor.js")
    const tools = makeNativeSupervisor((options) => {
        receivedSessions = typeof options.sharding === "object" ? options.sharding.sessions : undefined
        return Effect.succeed({
            observeState: () => Stream.empty,
            run: () => Effect.never,
            shutdown: () => Effect.void,
            diagnostics: () => ({ state: "Connected" }),
            state: "Connected",
        } as never)
    })
    const running = Effect.runPromiseExit(
        tools.child.run({
            token: "fixture-token",
            clientOptions: { sharding: { sessions: effectSessions } },
            configure: () => Effect.void,
        }),
    )
    await vi.waitFor(() => expect(receivedSessions).toBe(effectSessions))
    Deferred.doneUnsafe(stop, Effect.void)
    expect(Exit.isSuccess(await running)).toBe(true)
    vi.doUnmock("#sdk/internal/supervisor")
})

test("Effect supervisor.child.run and supervisor.create propagate SessionServices and IdentifyServices independently at compile time", () => {
    class ErrorSvc extends Context.Service<ErrorSvc, { readonly tag: string }>()("ErrorSvc") {}
    class SessionSvc extends Context.Service<SessionSvc, { readonly store: string }>()("SessionSvc") {}
    class ConfigSvc extends Context.Service<ConfigSvc, { readonly ready: boolean }>()("ConfigSvc") {}
    class CoordSvc extends Context.Service<CoordSvc, { readonly pace: number }>()("CoordSvc") {}

    const childWithBoth = nativeSupervisor.child.run({
        token: "fixture-token",
        clientOptions: {
            onError: () => ErrorSvc.use(() => Effect.fail("onError-err" as const)),
            sharding: {
                sessions: {
                    load: () => SessionSvc.use(() => Effect.fail("load-err" as const)),
                    save: () => SessionSvc.use(() => Effect.void),
                },
            },
        },
        configure: () => ConfigSvc.use(() => Effect.void),
    })

    const childWithPromiseSessions = nativeSupervisor.child.run({
        token: "fixture-token",
        clientOptions: {
            sharding: {
                sessions: {
                    load: async () => undefined,
                    save: async () => undefined,
                },
            },
        },
        configure: () => Effect.void,
    })

    const supervisorWithEffectCoord = nativeSupervisor.create({
        ...baseOptions,
        identify: {
            coordinator: {
                permit: () => CoordSvc.use(() => Effect.void),
            },
        },
    })

    const supervisorWithPromiseCoord = nativeSupervisor.create({
        ...baseOptions,
        identify: {
            coordinator: {
                permit: async () => undefined,
            },
        },
    })

    if (false as boolean) {
        // @ts-expect-error ErrorSvc, SessionSvc and ConfigSvc remain required on child.run
        // @effect-diagnostics-next-line missingEffectContext:off
        void Effect.runPromise(childWithBoth)
        const missingSessionSvc = childWithBoth.pipe(
            Effect.provideService(ErrorSvc, { tag: "e" }),
            Effect.provideService(ConfigSvc, { ready: true }),
        )
        // @ts-expect-error SessionSvc is still required even when ErrorSvc and ConfigSvc are provided
        // @effect-diagnostics-next-line missingEffectContext:off
        void Effect.runPromise(missingSessionSvc)
        // Providing all three services satisfies R cleanly
        void Effect.runPromise(
            childWithBoth.pipe(
                Effect.provideService(ErrorSvc, { tag: "e" }),
                Effect.provideService(SessionSvc, { store: "s" }),
                Effect.provideService(ConfigSvc, { ready: true }),
            ),
        )
        // Promise-based SessionStore leaves R as never (never widening to unknown)
        void Effect.runPromise(childWithPromiseSessions)

        // EffectIdentifyCoordinator propagates CoordSvc onto Supervisor<CoordSvc>.start()
        void supervisorWithEffectCoord.pipe(
            Effect.flatMap((managed) => {
                // @ts-expect-error CoordSvc is required by managed.start()
                // @effect-diagnostics-next-line missingEffectContext:off
                void Effect.runPromise(managed.start())
                return managed.start().pipe(Effect.provideService(CoordSvc, { pace: 1 }))
            }),
        )
        // Promise-based IdentifyCoordinator leaves Supervisor<never>.start() with R = never
        void supervisorWithPromiseCoord.pipe(Effect.flatMap((managed) => managed.start()))
    }

    expect(Effect.isEffect(childWithBoth)).toBe(true)
    expect(Effect.isEffect(childWithPromiseSessions)).toBe(true)
    expect(Effect.isEffect(supervisorWithEffectCoord)).toBe(true)
    expect(Effect.isEffect(supervisorWithPromiseCoord)).toBe(true)
})
