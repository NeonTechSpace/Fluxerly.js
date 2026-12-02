import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Stream from "effect/Stream"
import { ok } from "neverthrow"
import { afterEach, expect, onTestFinished, test, vi } from "vitest"
import { CancelledError, ConfigurationError } from "../../src/errors.js"
import { ChildBridge } from "../../src/internal/supervisor/child-bridge.js"
import { SupervisorIpc } from "../../src/internal/supervisor/ipc.js"
import { maximumIpcPayloadBytes } from "../../src/internal/supervisor/protocol.js"
import { SupervisorIpcError } from "../../src/supervisor.js"
import { hostTurnsUntil } from "../support/client-clock.js"

const sampleDiagnostics = Object.freeze({
    state: "Connected",
    gatewayLatencyMs: 12,
    shards: [],
    rest: { queued: 0, inFlight: 0, queuedBytes: 0, rateLimitHold: null },
    uploads: { reservedBytes: 0 },
    gatewayRequests: { inFlight: 0 },
    events: { subscriptions: 0, pending: 0, pendingBytes: 0 },
    caches: {},
    counters: {},
})

afterEach(() => {
    vi.restoreAllMocks()
})

/**
 * Connect the real ChildBridge (in this worker thread, which has no Vitest process.send) to a fake parent pipe that
 * roundtrips every frame through JSON.stringify/JSON.parse just like Node's child_process IPC channel
 */
function openLiveChildBridge() {
    const parentInbox: unknown[] = []
    const parentListeners: Array<(message: unknown) => void> = []
    const originalConnected = Object.getOwnPropertyDescriptor(process, "connected")
    const originalSend = process.send
    let connected = true

    Object.defineProperty(process, "connected", {
        configurable: true,
        get: () => connected,
    })
    Object.defineProperty(process, "send", {
        configurable: true,
        writable: true,
        value: (message: unknown, _handle?: unknown, _options?: unknown, cb?: (err: Error | null) => void) => {
            if (!connected) {
                queueMicrotask(() => cb?.(new Error("ERR_IPC_CHANNEL_CLOSED")))
                return false
            }
            const cloned = JSON.parse(JSON.stringify(message)) as unknown
            parentInbox.push(cloned)
            queueMicrotask(() => {
                cb?.(null)
                for (const listener of [...parentListeners]) listener(cloned)
            })
            return true
        },
    })

    const restore = () => {
        connected = false
        if (originalConnected) Object.defineProperty(process, "connected", originalConnected)
        else delete (process as { connected?: boolean }).connected
        if (originalSend === undefined) delete (process as { send?: unknown }).send
        else Object.defineProperty(process, "send", { configurable: true, writable: true, value: originalSend })
    }

    const sendFromParent = (message: unknown) => {
        const cloned = JSON.parse(JSON.stringify(message)) as unknown
        queueMicrotask(() => {
            process.emit("message" as never, cloned as never, undefined as never)
        })
    }

    const disconnectParent = () => {
        connected = false
        process.emit("disconnect" as never)
    }

    return {
        parentInbox,
        onParentMessage: (listener: (message: unknown) => void) => parentListeners.push(listener),
        sendFromParent,
        disconnectParent,
        restore,
    }
}

test("real ChildBridge answers ipcRequest, isolates handler throws, caps 256 KiB responses and rejects pending forwards on disconnect", async () => {
    const wire = openLiveChildBridge()
    onTestFinished(() => wire.restore())

    const bridge = await Effect.runPromise(ChildBridge.open())
    onTestFinished(() => bridge.close())

    wire.sendFromParent({
        type: "assignment",
        generation: 1,
        assignment: { totalShards: 2, shardIds: [0] },
        diagnosticsIntervalMs: 5_000,
        drainMs: 4_000,
    })
    await Effect.runPromise(bridge.waitForAssignment())
    bridge.ready()

    // Topic and handler registration validation
    expect(bridge.registerIpcHandler("", () => 1)).toBeInstanceOf(ConfigurationError)
    expect(bridge.registerIpcHandler("   ", () => 1)).toBeInstanceOf(ConfigurationError)
    expect(bridge.registerIpcHandler("a".repeat(129), () => 1)).toBeInstanceOf(ConfigurationError)
    expect(bridge.registerIpcHandler("ok", "not-fn")).toBeInstanceOf(ConfigurationError)

    const removeEcho = bridge.registerIpcHandler("echo", (payload: unknown) => ({ echoed: payload }))
    expect(typeof removeEcho).toBe("function")
    expect(bridge.registerIpcHandler("echo", () => 2)).toBeInstanceOf(ConfigurationError)

    bridge.registerIpcHandler("void", () => undefined)
    bridge.registerIpcHandler("throw", () => {
        const error = new TypeError("Secret Bearer my-secret-token-1234567890 failed")
        ;(error as { code?: string }).code = "E_BOOM"
        throw error
    })
    bridge.registerIpcHandler("huge", () => "z".repeat(maximumIpcPayloadBytes))
    bridge.registerIpcHandler("nonJson", () => 10n)

    const waitResponse = async (requestId: number) => {
        await hostTurnsUntil(() =>
            wire.parentInbox.some(
                (item) =>
                    typeof item === "object" &&
                    item !== null &&
                    (item as { type?: unknown }).type === "ipcResponse" &&
                    (item as { requestId?: unknown }).requestId === requestId,
            ),
        )
        return wire.parentInbox.find(
            (item) =>
                typeof item === "object" &&
                item !== null &&
                (item as { type?: unknown }).type === "ipcResponse" &&
                (item as { requestId?: unknown }).requestId === requestId,
        )
    }

    // Echo payload
    wire.sendFromParent({ type: "ipcRequest", generation: 1, requestId: 1, topic: "echo", payload: { n: 7 } })
    expect(await waitResponse(1)).toEqual({
        type: "ipcResponse",
        generation: 1,
        requestId: 1,
        ok: true,
        value: { echoed: { n: 7 } },
    })

    // Void handler omits value cleanly
    wire.sendFromParent({ type: "ipcRequest", generation: 1, requestId: 2, topic: "void" })
    expect(await waitResponse(2)).toEqual({ type: "ipcResponse", generation: 1, requestId: 2, ok: true })

    // Throwing handler does NOT crash child and masks credentials in error response
    wire.sendFromParent({ type: "ipcRequest", generation: 1, requestId: 3, topic: "throw" })
    const throwResp = (await waitResponse(3)) as { ok: false; error: { name: string; message: string; code?: string } }
    expect(throwResp.ok).toBe(false)
    expect(throwResp.error.name).toBe("TypeError")
    expect(throwResp.error.code).toBe("E_BOOM")
    expect(throwResp.error.message).not.toContain("my-secret-token-1234567890")

    // Oversized > 262_144-byte response returns supervisor.ipc.payloadTooLarge
    wire.sendFromParent({ type: "ipcRequest", generation: 1, requestId: 4, topic: "huge" })
    expect(await waitResponse(4)).toMatchObject({
        type: "ipcResponse",
        generation: 1,
        requestId: 4,
        ok: false,
        error: expect.objectContaining({ code: "supervisor.ipc.payloadTooLarge" }),
    })

    // Non-JSON response returns supervisor.ipc.handlerFailed
    wire.sendFromParent({ type: "ipcRequest", generation: 1, requestId: 5, topic: "nonJson" })
    expect(await waitResponse(5)).toMatchObject({
        type: "ipcResponse",
        generation: 1,
        requestId: 5,
        ok: false,
        error: expect.objectContaining({ code: "supervisor.ipc.handlerFailed" }),
    })

    // Unregistered topic returns supervisor.ipc.handlerFailed
    wire.sendFromParent({ type: "ipcRequest", generation: 1, requestId: 6, topic: "missing" })
    expect(await waitResponse(6)).toMatchObject({
        type: "ipcResponse",
        generation: 1,
        requestId: 6,
        ok: false,
        error: expect.objectContaining({ code: "supervisor.ipc.handlerFailed" }),
    })

    // Child-originated forward works for guild and broadcast, and reconstructs SupervisorIpcError entries
    wire.onParentMessage((message) => {
        if (typeof message !== "object" || message === null) return
        const frame = message as {
            type?: string
            requestId?: number
            target?: { kind: string; guildId?: string }
            topic?: string
        }
        if (frame.type !== "ipcForward") return
        if (frame.topic === "ping-all") {
            wire.sendFromParent({
                type: "ipcForwardResponse",
                generation: 1,
                requestId: frame.requestId,
                ok: true,
                value: [
                    { childId: "c0", ok: true, value: "alive" },
                    {
                        childId: "c1",
                        ok: false,
                        error: {
                            name: "SupervisorIpcError",
                            message: "Timed out",
                            code: "supervisor.ipc.timeout",
                            childId: "c1",
                        },
                    },
                ],
            })
        } else if (frame.topic === "guild-hit") {
            wire.sendFromParent({
                type: "ipcForwardResponse",
                generation: 1,
                requestId: frame.requestId,
                ok: true,
                value: { guildId: frame.target?.guildId, ok: true },
            })
        }
    })

    const broadcastEntries = await Effect.runPromise(bridge.ipcBroadcast("ping-all", { hello: 1 }))
    expect(broadcastEntries).toHaveLength(2)
    expect(broadcastEntries[0]).toEqual({ childId: "c0", ok: true, value: "alive" })
    expect(broadcastEntries[1]!.ok).toBe(false)
    if (!broadcastEntries[1]!.ok) {
        expect(broadcastEntries[1]!.error).toBeInstanceOf(SupervisorIpcError)
        expect(broadcastEntries[1]!.error.reason).toBe("timeout")
        expect(broadcastEntries[1]!.error.childId).toBe("c1")
    }

    const guildResult = await Effect.runPromise(bridge.ipcRequestForGuild("4194304", "guild-hit", null))
    expect(guildResult).toEqual({ guildId: "4194304", ok: true })

    // Pending forward rejects with SupervisorIpcError("disconnected") when parent channel drops
    const pendingForward = Effect.runPromiseExit(bridge.ipcBroadcast("never-answered", undefined, { timeoutMs: 5_000 }))
    await hostTurnsUntil(() =>
        wire.parentInbox.some(
            (item) =>
                typeof item === "object" && item !== null && (item as { topic?: unknown }).topic === "never-answered",
        ),
    )
    wire.disconnectParent()
    const exit = await pendingForward
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
        const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail")
        expect(failure?._tag).toBe("Fail")
        const error = failure?._tag === "Fail" ? failure.error : undefined
        expect(error).toBeInstanceOf(SupervisorIpcError)
        expect((error as SupervisorIpcError).reason).toBe("disconnected")
    }
})

test("Default API child.run exposes context.ipc with handle, broadcast, requestForGuild and AbortSignal cancellation", async () => {
    const wire = openLiveChildBridge()
    onTestFinished(() => wire.restore())

    const { makeDefaultSupervisor } = await import("../../src/default-supervisor.js")
    const stopped = Promise.withResolvers<void>()
    const tools = makeDefaultSupervisor(
        () =>
            ({
                observeState: () => ({ close: () => undefined }),
                run: () => stopped.promise.then(() => ok(undefined)),
                shutdown: async () => stopped.resolve(),
                diagnostics: () => sampleDiagnostics,
                state: "Connected",
            }) as never,
    )

    let ipcApi:
        | {
              handle: (topic: string, handler: (payload: unknown) => unknown) => () => void
              broadcast: (
                  topic: string,
                  payload?: unknown,
                  options?: { timeoutMs?: number; signal?: AbortSignal },
              ) => unknown
              requestForGuild: (
                  guildId: string,
                  topic: string,
                  payload?: unknown,
                  options?: { timeoutMs?: number; signal?: AbortSignal },
              ) => unknown
          }
        | undefined
    const configured = Promise.withResolvers<void>()

    const childPromise = tools.child.run({
        token: "fixture-token",
        configure: ({ ipc }) => {
            ipcApi = ipc as never
            ipc.handle("sum", (nums: number[]) => nums.reduce((a, b) => a + b, 0))
            // Duplicate topic throws ConfigurationError synchronously in Default API
            expect(() => ipc.handle("sum", () => 0)).toThrow(ConfigurationError)
            configured.resolve()
        },
    })

    await hostTurnsUntil(() =>
        wire.parentInbox.some(
            (item) => typeof item === "object" && item !== null && (item as { type?: unknown }).type === "hello",
        ),
    )
    wire.sendFromParent({
        type: "assignment",
        generation: 1,
        assignment: { totalShards: 2, shardIds: [0] },
        diagnosticsIntervalMs: 5_000,
        drainMs: 4_000,
    })
    await configured.promise

    // Test real ipcRequest handled via Default API context.ipc.handle
    wire.sendFromParent({ type: "ipcRequest", generation: 1, requestId: 10, topic: "sum", payload: [3, 4, 5] })
    await hostTurnsUntil(() =>
        wire.parentInbox.some(
            (item) =>
                typeof item === "object" &&
                item !== null &&
                (item as { type?: unknown }).type === "ipcResponse" &&
                (item as { requestId?: unknown }).requestId === 10,
        ),
    )
    expect(
        wire.parentInbox.find(
            (item) =>
                typeof item === "object" &&
                item !== null &&
                (item as { type?: unknown }).type === "ipcResponse" &&
                (item as { requestId?: unknown }).requestId === 10,
        ),
    ).toEqual({ type: "ipcResponse", generation: 1, requestId: 10, ok: true, value: 12 })

    // Default API signal cancellation on child ipc.broadcast
    const controller = new AbortController()
    const inFlight = ipcApi!.broadcast("hang", undefined, { signal: controller.signal, timeoutMs: 5_000 }) as Promise<{
        isErr(): boolean
        error?: unknown
    }>
    controller.abort()
    const aborted = await inFlight
    expect(aborted.isErr()).toBe(true)
    expect(aborted.error).toBeInstanceOf(CancelledError)

    // Invalid signal fails with ConfigurationError("signal")
    const badSignal = (await ipcApi!.requestForGuild("4194304", "sum", [1], {
        signal: { aborted: false } as never,
    })) as { isErr(): boolean; error?: unknown }
    expect(badSignal.isErr()).toBe(true)
    expect(badSignal.error).toBeInstanceOf(ConfigurationError)
    expect(badSignal.error).toMatchObject({ field: "signal" })

    wire.sendFromParent({ type: "shutdown", generation: 1 })
    const result = await childPromise
    expect(result.isOk()).toBe(true)
})

test("live SupervisorOwner + ChildBridge cross-process protocol stays strict on malformed IPC frames", async () => {
    const child = Object.assign(new EventEmitter(), {
        pid: 9001,
        connected: true,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        send(message: { type: string; generation?: number }, _h: unknown, _o: unknown, cb?: (e: Error | null) => void) {
            if (message.type === "assignment")
                queueMicrotask(() => child.emit("message", { type: "ready", generation: message.generation }))
            if (message.type === "shutdown") {
                child.connected = false
                child.exitCode = 0
                queueMicrotask(() => {
                    child.stdout.end()
                    child.stderr.end()
                    child.emit("disconnect")
                    child.emit("exit", 0, null)
                })
            }
            queueMicrotask(() => cb?.(null))
            return true
        },
        kill: () => true,
    })

    vi.resetModules()
    vi.doMock("node:child_process", async (importOriginal) => ({
        ...(await importOriginal<typeof import("node:child_process")>()),
        fork: () => {
            queueMicrotask(() => child.emit("message", { type: "hello" }))
            return child
        },
    }))
    const { makeNativeSupervisor } = await import("../../src/native-supervisor.js")
    const tools = makeNativeSupervisor(() =>
        Effect.succeed({
            observeState: () => Stream.empty,
            run: () => Effect.never,
            shutdown: () => Effect.void,
            diagnostics: () => sampleDiagnostics,
            state: "Connected",
        } as never),
    )
    const managed = await Effect.runPromise(
        tools.create({
            entry: process.execPath,
            totalShards: 1,
            assignments: [{ id: "bad-child", shardIds: [0] }],
            logging: { level: "silent" },
        }),
    )
    onTestFinished(() => Effect.runPromise(managed.shutdown()))
    await Effect.runPromise(managed.start())

    // Rogue child sends malformed ipcResponse with extra key -> supervisor fails with SupervisorError("protocol")
    child.emit("message", { type: "ipcResponse", generation: 1, requestId: 0, ok: true, extra: 1 })
    const exit = await Effect.runPromiseExit(managed.waitForClose())
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
        const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail")
        expect(failure?._tag === "Fail" && failure.error).toMatchObject({
            _tag: "SupervisorError",
            childId: "bad-child",
            reason: "protocol",
        })
    }
    vi.doUnmock("node:child_process")
})

test("cancelled child ipcForward sends ipcForwardCancel, SupervisorIpc interrupts active forward and blocks broadcast during reshard", async () => {
    const wire = openLiveChildBridge()
    onTestFinished(() => wire.restore())

    const bridge = await Effect.runPromise(ChildBridge.open())
    onTestFinished(() => bridge.close())
    bridge.addSecret("custom-child-secret-999")

    wire.sendFromParent({
        type: "assignment",
        generation: 1,
        assignment: { totalShards: 1, shardIds: [0] },
        diagnosticsIntervalMs: 5_000,
        drainMs: 4_000,
    })
    await Effect.runPromise(bridge.waitForAssignment())
    bridge.ready()

    // Registered bridge secrets are masked in outbound ipcResponse error messages
    bridge.registerIpcHandler("secretBoom", () => {
        throw new Error("leaked custom-child-secret-999")
    })
    wire.sendFromParent({ type: "ipcRequest", generation: 1, requestId: 50, topic: "secretBoom" })
    await hostTurnsUntil(() =>
        wire.parentInbox.some(
            (item) =>
                typeof item === "object" &&
                item !== null &&
                (item as { type?: unknown }).type === "ipcResponse" &&
                (item as { requestId?: unknown }).requestId === 50,
        ),
    )
    const secretResp = wire.parentInbox.find(
        (item) =>
            typeof item === "object" &&
            item !== null &&
            (item as { type?: unknown }).type === "ipcResponse" &&
            (item as { requestId?: unknown }).requestId === 50,
    ) as { ok: false; error: { message: string } }
    expect(secretResp.error.message).not.toContain("custom-child-secret-999")

    // Interrupting a child ipcForward sends ipcForwardCancel with the matching requestId
    const fiber = Effect.runFork(bridge.ipcBroadcast("slow", undefined, { timeoutMs: 5_000 }))
    await hostTurnsUntil(() =>
        wire.parentInbox.some(
            (item) => typeof item === "object" && item !== null && (item as { type?: unknown }).type === "ipcForward",
        ),
    )
    const forwardFrame = wire.parentInbox.find(
        (item) => typeof item === "object" && item !== null && (item as { type?: unknown }).type === "ipcForward",
    ) as { requestId: number }
    await Effect.runPromise(Fiber.interrupt(fiber))
    await hostTurnsUntil(() =>
        wire.parentInbox.some(
            (item) =>
                typeof item === "object" &&
                item !== null &&
                (item as { type?: unknown }).type === "ipcForwardCancel" &&
                (item as { requestId?: unknown }).requestId === forwardFrame.requestId,
        ),
    )

    // Parent SupervisorIpc rejects broadcast with notReady while resharding, and handles ipcForwardCancel cleanly
    let resharding = true
    const sentFrames: unknown[] = []
    const fakeSlot = {
        configuration: { id: "c0", assignment: { totalShards: 1, shardIds: [0] } },
        generation: 1,
        state: "running" as const,
        ready: true,
        child: { connected: true },
        disconnectTimer: undefined,
    }
    const ipc = new SupervisorIpc({
        state: () => "running",
        isStoppingOrFailed: () => false,
        isResharding: () => resharding,
        slots: () => [fakeSlot as never],
        sendIpc: (_slot, message) => {
            sentFrames.push(message)
            return true
        },
    })
    const reshardExit = await Effect.runPromiseExit(ipc.broadcast("ping", undefined))
    expect(Exit.isFailure(reshardExit)).toBe(true)
    if (Exit.isFailure(reshardExit)) {
        const failure = reshardExit.cause.reasons.find((reason) => reason._tag === "Fail")
        expect(failure?._tag === "Fail" && failure.error).toMatchObject({
            _tag: "SupervisorIpcError",
            reason: "notReady",
        })
    }

    // ipcForward followed by ipcForwardCancel stops the active forward without sending a late timeout response
    resharding = false
    expect(
        ipc.handleMessage(fakeSlot as never, 1, {
            type: "ipcForward",
            generation: 1,
            requestId: 77,
            target: { kind: "all" },
            topic: "slow",
            timeoutMs: 30,
        }),
    ).toBe(true)
    expect(sentFrames.some((frame) => (frame as { type?: unknown }).type === "ipcRequest")).toBe(true)
    expect(
        ipc.handleMessage(fakeSlot as never, 1, {
            type: "ipcForwardCancel",
            generation: 1,
            requestId: 77,
        }),
    ).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(sentFrames.some((frame) => (frame as { type?: unknown }).type === "ipcForwardResponse")).toBe(false)
})

test("native child shutdown interrupts and awaits active incoming IPC handler fibers before settling", async () => {
    const wire = openLiveChildBridge()
    onTestFinished(() => wire.restore())

    const { makeNativeSupervisor } = await import("../../src/native-supervisor.js")
    const handlerEntered = Deferred.makeUnsafe<void>()
    let cleanedUpBeforeRunSettled = false
    let cleanupDone = false

    const tools = makeNativeSupervisor(() =>
        Effect.succeed({
            observeState: () => Stream.empty,
            run: () => Effect.never,
            shutdown: () => Effect.void,
            diagnostics: () => sampleDiagnostics,
            state: "Connected",
        } as never),
    )

    const running = Effect.runPromiseExit(
        tools.child.run({
            token: "fixture-token",
            configure: ({ ipc }) =>
                ipc.handle("longWork", () =>
                    Effect.gen(function* () {
                        yield* Effect.addFinalizer(() =>
                            Effect.promise(async () => {
                                await new Promise((resolve) => setTimeout(resolve, 35))
                                cleanupDone = true
                            }),
                        )
                        yield* Deferred.succeed(handlerEntered, undefined)
                        return yield* Effect.never
                    }),
                ),
        }),
    )

    await hostTurnsUntil(() =>
        wire.parentInbox.some(
            (item) => typeof item === "object" && item !== null && (item as { type?: unknown }).type === "hello",
        ),
    )
    wire.sendFromParent({
        type: "assignment",
        generation: 1,
        assignment: { totalShards: 1, shardIds: [0] },
        diagnosticsIntervalMs: 5_000,
        drainMs: 4_000,
    })
    await hostTurnsUntil(() =>
        wire.parentInbox.some(
            (item) => typeof item === "object" && item !== null && (item as { type?: unknown }).type === "ready",
        ),
    )

    wire.sendFromParent({ type: "ipcRequest", generation: 1, requestId: 9, topic: "longWork" })
    await Effect.runPromise(Deferred.await(handlerEntered))

    // Trigger parent shutdown while longWork fiber is running: child.run must interrupt AND await its Scope finalizer
    wire.sendFromParent({ type: "shutdown", generation: 1 })
    const exit = await running
    cleanedUpBeforeRunSettled = cleanupDone
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(cleanedUpBeforeRunSettled).toBe(true)
})

test("ipcForward/ipcForwardCancel before ready returns notReady without killing supervisor, and 0-ready broadcast fails notReady", async () => {
    // 1. SupervisorIpc.handleMessage replies notReady for starting slot (hello: true, ready: false) instead of protocol error
    const sentFrames: unknown[] = []
    const startingSlot = {
        configuration: { id: "c0", assignment: { totalShards: 1, shardIds: [0] } },
        generation: 1,
        state: "starting" as const,
        hello: true,
        ready: false,
        child: { connected: true },
        disconnectTimer: undefined,
    }
    const ipc = new SupervisorIpc({
        state: () => "running",
        isStoppingOrFailed: () => false,
        isResharding: () => false,
        slots: () => [startingSlot as never],
        sendIpc: (_slot, message) => {
            sentFrames.push(message)
            return true
        },
    })
    expect(
        ipc.handleMessage(startingSlot as never, 1, {
            type: "ipcForward",
            generation: 1,
            requestId: 3,
            target: { kind: "all" },
            topic: "ping",
            timeoutMs: 1_000,
        }),
    ).toBe(true)
    expect(sentFrames).toEqual([
        {
            type: "ipcForwardResponse",
            generation: 1,
            requestId: 3,
            ok: false,
            error: expect.objectContaining({ code: "supervisor.ipc.notReady", childId: "c0" }),
        },
    ])
    expect(
        ipc.handleMessage(startingSlot as never, 1, {
            type: "ipcForwardCancel",
            generation: 1,
            requestId: 3,
        }),
    ).toBe(true)

    // 2. Broadcast when 0 slots are ready (e.g. all slots restarting) fails with SupervisorIpcError("notReady")
    const noReadyExit = await Effect.runPromiseExit(ipc.broadcast("ping", undefined))
    expect(Exit.isFailure(noReadyExit)).toBe(true)
    if (Exit.isFailure(noReadyExit)) {
        const failure = noReadyExit.cause.reasons.find((reason) => reason._tag === "Fail")
        expect(failure?._tag === "Fail" && failure.error).toMatchObject({
            _tag: "SupervisorIpcError",
            reason: "notReady",
        })
    }

    // 3. Calling context.ipc.broadcast() / requestForGuild() inside child configure() fails cleanly with notReady
    const wire = openLiveChildBridge()
    onTestFinished(() => wire.restore())
    const bridge = await Effect.runPromise(ChildBridge.open())
    onTestFinished(() => bridge.close())
    wire.sendFromParent({
        type: "assignment",
        generation: 1,
        assignment: { totalShards: 1, shardIds: [0] },
        diagnosticsIntervalMs: 5_000,
        drainMs: 4_000,
    })
    await Effect.runPromise(bridge.waitForAssignment())
    // Before bridge.ready() (during configure()): both broadcast and requestForGuild fail with notReady and send no frame
    const preReadyBroadcast = await Effect.runPromiseExit(bridge.ipcBroadcast("ping", undefined))
    expect(Exit.isFailure(preReadyBroadcast)).toBe(true)
    if (Exit.isFailure(preReadyBroadcast)) {
        const failure = preReadyBroadcast.cause.reasons.find((reason) => reason._tag === "Fail")
        expect(failure?._tag === "Fail" && failure.error).toMatchObject({
            _tag: "SupervisorIpcError",
            reason: "notReady",
        })
    }
    expect(
        wire.parentInbox.some(
            (item) => typeof item === "object" && item !== null && (item as { type?: unknown }).type === "ipcForward",
        ),
    ).toBe(false)
})

test("Default API supervised child masks custom logging.secrets in outbound IPC error responses", async () => {
    const wire = openLiveChildBridge()
    onTestFinished(() => wire.restore())

    const { makeDefaultSupervisor } = await import("../../src/default-supervisor.js")
    const { registerClientOwner } = await import("../../src/internal/client-registry.js")
    const customSecret = "default-child-custom-secret-888"
    const stopped = Promise.withResolvers<void>()
    const tools = makeDefaultSupervisor(() =>
        registerClientOwner(
            {
                observeState: () => ({ close: () => undefined }),
                run: () => stopped.promise.then(() => ok(undefined)),
                shutdown: async () => stopped.resolve(),
                diagnostics: () => sampleDiagnostics,
                state: "Connected",
            } as never,
            { logging: { secrets: [customSecret] } } as never,
        ),
    )

    const childPromise = tools.child.run({
        token: "fixture-token",
        configure: ({ ipc }) => {
            ipc.handle("leakCustomSecret", () => {
                throw new Error(`boom with ${customSecret}`)
            })
        },
    })

    await hostTurnsUntil(() =>
        wire.parentInbox.some(
            (item) => typeof item === "object" && item !== null && (item as { type?: unknown }).type === "hello",
        ),
    )
    wire.sendFromParent({
        type: "assignment",
        generation: 1,
        assignment: { totalShards: 1, shardIds: [0] },
        diagnosticsIntervalMs: 5_000,
        drainMs: 4_000,
    })
    await hostTurnsUntil(() =>
        wire.parentInbox.some(
            (item) => typeof item === "object" && item !== null && (item as { type?: unknown }).type === "ready",
        ),
    )

    wire.sendFromParent({ type: "ipcRequest", generation: 1, requestId: 91, topic: "leakCustomSecret" })
    await hostTurnsUntil(() =>
        wire.parentInbox.some(
            (item) =>
                typeof item === "object" &&
                item !== null &&
                (item as { type?: unknown }).type === "ipcResponse" &&
                (item as { requestId?: unknown }).requestId === 91,
        ),
    )
    const response = wire.parentInbox.find(
        (item) =>
            typeof item === "object" &&
            item !== null &&
            (item as { type?: unknown }).type === "ipcResponse" &&
            (item as { requestId?: unknown }).requestId === 91,
    ) as { ok: false; error: { message: string } }
    expect(response.ok).toBe(false)
    expect(response.error.message).not.toContain(customSecret)

    wire.sendFromParent({ type: "shutdown", generation: 1 })
    const result = await childPromise
    expect(result.isOk()).toBe(true)
})
