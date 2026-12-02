import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Stream from "effect/Stream"
import { afterEach, expect, onTestFinished, test, vi } from "vitest"

const fork = vi.hoisted(() => vi.fn())

vi.mock("node:child_process", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node:child_process")>()
    return { ...actual, fork }
})

import { ConfigurationError } from "../../../src/errors.js"
import { supervisor as defaultSupervisor } from "../../../src/index.js"
import { supervisor as nativeSupervisor } from "../../../src/effect.js"
import type {
    SupervisorOptions,
    SupervisorRestartChildOptions,
    SupervisorRollingRestartOptions,
    SupervisorStatus,
} from "../../../src/supervisor.js"
import { modes, type Mode } from "../../support/both-apis.js"
import { hostTurnsUntil } from "../../support/client-clock.js"
import { startInstance } from "../../support/instance.js"
import { captureLogs } from "../../support/log-capture.js"
import { sendJson, type RecordedRequest } from "../../support/rest-server.js"

afterEach(() => {
    vi.useRealTimers()
    fork.mockReset()
})

type WireMessage = { readonly type: string; readonly [key: string]: unknown }

const sampleDiagnostics = Object.freeze({
    state: "Connected",
    gatewayLatencyMs: 25,
    shards: [],
    rest: { queued: 0, inFlight: 0, queuedBytes: 0, rateLimitHold: null },
    uploads: { reservedBytes: 0 },
    gatewayRequests: { inFlight: 0 },
    events: { subscriptions: 0, pending: 0, pendingBytes: 0 },
    caches: {},
    counters: {},
})

let nextPid = 4000

interface ScriptedChildBehavior {
    readonly ready?: boolean
    readonly connect?: boolean
    readonly exitOnShutdown?: boolean
    readonly holdConnect?: boolean
}

function createScriptedChild(behavior: ScriptedChildBehavior = {}) {
    const kills: string[] = []
    const received: WireMessage[] = []
    let generation = 0
    const child = Object.assign(new EventEmitter(), {
        pid: nextPid++,
        connected: true,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kills,
        received,
        get generation() {
            return generation
        },
        send(message: WireMessage, _handle: unknown, _options: unknown, callback?: (error: Error | null) => void) {
            received.push(message)
            if (message.type === "assignment") {
                generation = message.generation as number
                if (behavior.ready !== false) {
                    queueMicrotask(() => {
                        child.emit("message", { type: "ready", generation })
                        if (behavior.connect !== false && behavior.holdConnect !== true)
                            child.emit("message", { type: "state", generation, state: "Connected" })
                    })
                }
            }
            if (message.type === "shutdown" && behavior.exitOnShutdown !== false) child.exit(0, null)
            queueMicrotask(() => callback?.(null))
            return true
        },
        emitConnected() {
            child.emit("message", { type: "state", generation, state: "Connected" })
        },
        emitDiagnostics() {
            child.emit("message", { type: "diagnostics", generation, diagnostics: sampleDiagnostics })
        },
        kill(signal: string) {
            kills.push(signal)
            child.exit(null, "SIGKILL")
            return true
        },
        exit(code: number | null, signal: NodeJS.Signals | null) {
            if (child.exitCode !== null || child.signalCode !== null) return
            child.connected = false
            child.exitCode = code
            child.signalCode = signal
            queueMicrotask(() => {
                for (const stream of [child.stdout, child.stderr]) if (!stream.destroyed) stream.end()
                child.emit("disconnect")
                child.emit("exit", code, signal)
            })
        },
    })
    return child
}

function enqueueScriptedChild(behavior: ScriptedChildBehavior = {}) {
    const child = createScriptedChild(behavior)
    fork.mockImplementationOnce(() => {
        queueMicrotask(() => child.emit("message", { type: "hello" }))
        return child
    })
    return child
}

async function managed(mode: Mode, options: Partial<SupervisorOptions>) {
    const settings = {
        entry: process.execPath,
        totalShards: 1,
        assignments: [{ id: "only", shardIds: [0] }],
        ...options,
    } as unknown as SupervisorOptions
    if (mode === "default") {
        const created = defaultSupervisor.create(settings)
        onTestFinished(async () => {
            await created.shutdown()
        })
        return {
            start: async () => {
                const result = await created.start()
                return result.isErr() ? result.error : undefined
            },
            shutdown: () => created.shutdown().then(() => undefined),
            closed: async () => {
                const result = await created.waitForClose()
                return result.isErr() ? result.error : undefined
            },
            restartChild: async (childId: string, restartOptions?: SupervisorRestartChildOptions) => {
                const result = await created.restartChild(childId, restartOptions)
                return result.isErr() ? result.error : undefined
            },
            rollingRestart: async (rollingOptions?: SupervisorRollingRestartOptions) => {
                const result = await created.rollingRestart(rollingOptions)
                return result.isErr() ? result.error : undefined
            },
            status: (): SupervisorStatus => created.status(),
        }
    }
    const created = await Effect.runPromise(nativeSupervisor.create(settings))
    onTestFinished(() => Effect.runPromise(created.shutdown()))
    const runEffect = <E>(effect: Effect.Effect<void, E>) =>
        Effect.runPromise(
            effect.pipe(
                Effect.flip,
                Effect.orElseSucceed(() => undefined),
            ),
        )
    return {
        start: () => runEffect(created.start()),
        shutdown: () => Effect.runPromise(created.shutdown()),
        closed: () => runEffect(created.waitForClose()),
        restartChild: (childId: string, restartOptions?: SupervisorRestartChildOptions) =>
            runEffect(created.restartChild(childId, restartOptions)),
        rollingRestart: (rollingOptions?: SupervisorRollingRestartOptions) =>
            runEffect(created.rollingRestart(rollingOptions)),
        status: (): SupervisorStatus => created.status(),
    }
}

test.each(modes)(
    "%s watchdog resets on accepted diagnostics and stops a stalled child for restart with watchdogTimeout log",
    async (mode) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
        const logs = captureLogs()
        const first = enqueueScriptedChild({ exitOnShutdown: false })
        const replacement = enqueueScriptedChild()
        const workers = await managed(mode, {
            diagnosticsIntervalMs: 1_000,
            watchdogMs: 2_000,
            shutdownTimeoutMs: 500,
            restart: { maxAttempts: 2, minDelayMs: 100, maxDelayMs: 500 },
            logging: logs.logging,
        })
        expect(await workers.start()).toBeUndefined()

        // Periodic diagnostics reset the 2_000 ms watchdog so the child stays healthy past 3_000 ms
        await vi.advanceTimersByTimeAsync(1_500)
        first.emitDiagnostics()
        const recordedReceivedAt = workers.status().children[0]!.diagnostics!.receivedAt
        expect(typeof recordedReceivedAt).toBe("number")
        await vi.advanceTimersByTimeAsync(1_500)
        expect(logs.withCode("supervisor.watchdogTimeout")).toEqual([])
        expect(workers.status().children[0]).toMatchObject({ state: "running", generation: 1, restarts: 0 })

        // Now the child stalls and stops reporting diagnostics: 500 ms later the 2_000 ms watchdog fires
        await vi.advanceTimersByTimeAsync(500)
        expect(logs.withCode("supervisor.watchdogTimeout")).toEqual([
            expect.objectContaining({
                level: "warn",
                fields: expect.objectContaining({
                    child: "only",
                    watchdogMs: 2_000,
                    lastReceivedAt: recordedReceivedAt,
                }),
            }),
        ])
        expect(first.received.some((message) => message.type === "shutdown")).toBe(true)

        // Because the stalled child ignores graceful shutdown, SIGKILL runs after shutdownTimeoutMs, then normal restart
        await vi.advanceTimersByTimeAsync(500)
        expect(first.kills).toEqual(["SIGKILL"])
        await hostTurnsUntil(() => workers.status().children[0]?.state === "restarting")
        expect(workers.status().children[0]).toMatchObject({ restarts: 1, state: "restarting" })

        await vi.advanceTimersByTimeAsync(100)
        await hostTurnsUntil(() => workers.status().children[0]?.state === "running")
        expect(workers.status().children[0]).toMatchObject({ generation: 2, restarts: 1, pid: replacement.pid })
    },
)

test.each(modes)(
    "%s watchdog logs lastReceivedAt null when a child stalls immediately after ready without diagnostics",
    async (mode) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
        const logs = captureLogs()
        enqueueScriptedChild()
        const workers = await managed(mode, {
            diagnosticsIntervalMs: 1_000,
            watchdogMs: 2_000,
            restart: false,
            logging: logs.logging,
        })
        expect(await workers.start()).toBeUndefined()
        await vi.advanceTimersByTimeAsync(2_000)
        expect(logs.withCode("supervisor.watchdogTimeout")).toEqual([
            expect.objectContaining({
                level: "warn",
                fields: expect.objectContaining({
                    child: "only",
                    watchdogMs: 2_000,
                    lastReceivedAt: null,
                }),
            }),
        ])
        expect(await workers.closed()).toMatchObject({ _tag: "SupervisorError", reason: "closed" })
    },
)

test.each(modes)(
    "%s restartChild gracefully replaces one child without spending crash budget or logging an unexpected crash",
    async (mode) => {
        const logs = captureLogs()
        const first = enqueueScriptedChild()
        const second = enqueueScriptedChild({ holdConnect: true })
        const third = enqueueScriptedChild({ holdConnect: true })
        // Even with restart: false, intentional restartChild succeeds without treating exit as a crash
        const workers = await managed(mode, { restart: false, logging: logs.logging })
        expect(await workers.start()).toBeUndefined()
        expect(workers.status().children[0]).toMatchObject({ generation: 1, restarts: 0, pid: first.pid })

        // Default waitForReady: true waits until Connected arrives after ready
        let settled = false
        const restarting = workers.restartChild("only").then((error) => {
            settled = true
            return error
        })
        await hostTurnsUntil(() => workers.status().children[0]?.generation === 2)
        expect(first.received.some((message) => message.type === "shutdown")).toBe(true)
        expect(workers.status().children[0]).toMatchObject({ generation: 2, restarts: 0, state: "running" })
        // Still waiting for Connected because waitForReady defaults to true
        expect(settled).toBe(false)
        second.emitConnected()
        expect(await restarting).toBeUndefined()
        expect(workers.status().children[0]).toMatchObject({
            generation: 2,
            restarts: 0,
            pid: second.pid,
            connectionState: "Connected",
        })
        expect(logs.withCode("supervisor.crash")).toEqual([])
        expect(logs.withCode("supervisor.restart")).toEqual([])
        expect(logs.withCode("supervisor.exit")).toEqual([
            expect.objectContaining({ level: "info", fields: expect.objectContaining({ child: "only", exitCode: 0 }) }),
        ])

        // waitForReady: false resolves on ready without waiting for Connected
        expect(await workers.restartChild("only", { waitForReady: false })).toBeUndefined()
        expect(workers.status().children[0]).toMatchObject({
            generation: 3,
            restarts: 0,
            pid: third.pid,
            state: "running",
            connectionState: null,
        })
    },
)

test.each(modes)("%s restartChild enforces timeoutMs, validates options and rejects unknown childId", async (mode) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    enqueueScriptedChild()
    enqueueScriptedChild({ holdConnect: true })
    const workers = await managed(mode, { logging: { level: "silent" } })
    expect(await workers.start()).toBeUndefined()

    const unknown = await workers.restartChild("only2")
    expect(unknown).toBeInstanceOf(ConfigurationError)
    expect(unknown).toMatchObject({ field: "childId", hint: expect.stringContaining('"only"') })

    const invalidOption = await workers.restartChild("only", { waitForRead: false } as never)
    expect(invalidOption).toBeInstanceOf(ConfigurationError)

    const badTimeout = await workers.restartChild("only", { timeoutMs: 0 })
    expect(badTimeout).toBeInstanceOf(ConfigurationError)
    expect(badTimeout).toMatchObject({ field: "timeoutMs" })

    const timedOut = workers.restartChild("only", { timeoutMs: 250 })
    await vi.advanceTimersByTimeAsync(250)
    expect(await timedOut).toMatchObject({ _tag: "SupervisorError", reason: "startupTimeout", childId: "only" })
    // Supervisor itself stays running after a waitForReady restartChild timeout
    expect(workers.status().state).toBe("running")
})

test.each(modes)(
    "%s restartChild timeoutMs longer than startupTimeoutMs is honored and stops a hung replacement child cleanly",
    async (mode) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
        enqueueScriptedChild()
        const slowReplacement = enqueueScriptedChild({ ready: false })
        const hungReplacement = enqueueScriptedChild({ ready: false, exitOnShutdown: false })
        const recoveredReplacement = enqueueScriptedChild()
        const workers = await managed(mode, {
            startupTimeoutMs: 100,
            shutdownTimeoutMs: 200,
            restart: { maxAttempts: 2, minDelayMs: 50, maxDelayMs: 100 },
            logging: { level: "silent" },
        })
        expect(await workers.start()).toBeUndefined()

        // Replacement takes 250 ms (> startupTimeoutMs: 100, < timeoutMs: 400): Must succeed without killing supervisor
        const restarting = workers.restartChild("only", { timeoutMs: 400 })
        await hostTurnsUntil(() => workers.status().children[0]?.generation === 2)
        await vi.advanceTimersByTimeAsync(250)
        expect(workers.status().state).toBe("running")
        slowReplacement.emit("message", { type: "ready", generation: 2 })
        slowReplacement.emit("message", { type: "state", generation: 2, state: "Connected" })
        expect(await restarting).toBeUndefined()
        expect(workers.status().state).toBe("running")

        // Replacement that never becomes ready past timeoutMs fails the restart handle, stops the hung child
        // (force-terminating after shutdownTimeoutMs if unresponsive) and recovers via the supervisor restart policy
        const failedRestart = workers.restartChild("only", { timeoutMs: 300 })
        await hostTurnsUntil(() => workers.status().children[0]?.generation === 3)
        await vi.advanceTimersByTimeAsync(300)
        expect(await failedRestart).toMatchObject({
            _tag: "SupervisorError",
            reason: "startupTimeout",
            childId: "only",
        })
        expect(workers.status().state).toBe("running")
        expect(hungReplacement.received.some((message) => message.type === "shutdown")).toBe(true)
        expect(workers.status().children[0]?.state).toBe("stopping")

        // Hung replacement ignores shutdown -> SIGKILL after shutdownTimeoutMs -> recovers as generation 4
        await vi.advanceTimersByTimeAsync(200)
        expect(hungReplacement.kills).toEqual(["SIGKILL"])
        await hostTurnsUntil(() => workers.status().children[0]?.state === "restarting")
        await vi.advanceTimersByTimeAsync(50)
        await hostTurnsUntil(() => workers.status().children[0]?.state === "running")
        expect(workers.status().children[0]).toMatchObject({
            generation: 4,
            pid: recoveredReplacement.pid,
            state: "running",
            restarts: 1,
        })
    },
)

test.each(modes)(
    "%s timed-out hung replacement with restart: false fails supervisor and timed-out old child still respawns",
    async (mode) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
        // Case 1: restart: false with hung replacement -> killed after shutdownTimeoutMs, supervisor fails cleanly
        enqueueScriptedChild()
        const hungReplacement = enqueueScriptedChild({ ready: false, exitOnShutdown: false })
        const noRestart = await managed(mode, {
            startupTimeoutMs: 100,
            shutdownTimeoutMs: 200,
            restart: false,
            logging: { level: "silent" },
        })
        expect(await noRestart.start()).toBeUndefined()

        const timedOutNoRestart = noRestart.restartChild("only", { timeoutMs: 150 })
        await hostTurnsUntil(() => noRestart.status().children[0]?.generation === 2)
        await vi.advanceTimersByTimeAsync(150)
        expect(await timedOutNoRestart).toMatchObject({
            _tag: "SupervisorError",
            reason: "startupTimeout",
            childId: "only",
        })
        expect(hungReplacement.received.some((message) => message.type === "shutdown")).toBe(true)

        await vi.advanceTimersByTimeAsync(200)
        expect(hungReplacement.kills).toEqual(["SIGKILL"])
        expect(await noRestart.closed()).toMatchObject({
            _tag: "SupervisorError",
            reason: "closed",
            childId: "only",
        })
        expect(noRestart.status().state).toBe("failed")
        expect(noRestart.status().children[0]?.state).toBe("failed")

        // Case 2: timeoutMs < shutdownTimeoutMs while old child ignores shutdown -> old child killed and slot respawns
        const slowOld = enqueueScriptedChild({ exitOnShutdown: false })
        const replacementAfterSlowOld = enqueueScriptedChild()
        const slowStop = await managed(mode, {
            startupTimeoutMs: 100,
            shutdownTimeoutMs: 300,
            restart: false,
            logging: { level: "silent" },
        })
        expect(await slowStop.start()).toBeUndefined()

        const timedOutOld = slowStop.restartChild("only", { timeoutMs: 100 })
        await vi.advanceTimersByTimeAsync(100)
        expect(await timedOutOld).toMatchObject({
            _tag: "SupervisorError",
            reason: "startupTimeout",
            childId: "only",
        })
        expect(slowStop.status().state).toBe("running")
        expect(slowStop.status().children[0]?.state).toBe("stopping")

        // At 300 ms total, SIGKILL terminates slowOld and respawnOnExit spawns generation 2 cleanly
        await vi.advanceTimersByTimeAsync(200)
        expect(slowOld.kills).toEqual(["SIGKILL"])
        await hostTurnsUntil(() => slowStop.status().children[0]?.state === "running")
        expect(slowStop.status().state).toBe("running")
        expect(slowStop.status().children[0]).toMatchObject({
            generation: 2,
            pid: replacementAfterSlowOld.pid,
            state: "running",
            restarts: 0,
        })
    },
)

test("native supervisor executes EffectIdentifyCoordinator with services captured at start(), runs per-invocation Scope and recovers after self-interruption", async () => {
    class PermitEnv extends Context.Service<PermitEnv, { readonly label: string }>()("PermitEnv") {}
    const logs = captureLogs()
    const events: string[] = []
    let releaseSecond: (() => void) | undefined
    const secondInterrupted = Promise.withResolvers<void>()
    let calls = 0

    const child = enqueueScriptedChild()
    // Create inside an Effect.scoped block that closes immediately so any leaked outer Scope would be dead at permit time
    const workers = await Effect.runPromise(
        Effect.scoped(
            nativeSupervisor.create({
                entry: process.execPath,
                totalShards: 1,
                assignments: [{ id: "only", shardIds: [0] }],
                logging: logs.logging,
                identify: {
                    coordinator: {
                        permit: (shardId, totalShards) =>
                            Effect.gen(function* () {
                                const env = yield* PermitEnv
                                calls += 1
                                events.push(`start:${env.label}:${shardId}/${totalShards}:${calls}`)
                                if (calls === 1) {
                                    // Self-interruption must deny this request and never deadlock subsequent grants
                                    return yield* Effect.interrupt
                                }
                                if (calls === 2) {
                                    // Per-invocation Scope must acquire and release cleanly even though create() Scope closed
                                    yield* Effect.acquireRelease(
                                        Effect.sync(() => events.push(`acquire:${env.label}`)),
                                        () => Effect.sync(() => events.push(`release:${env.label}`)),
                                    )
                                    return
                                }
                                yield* Effect.callback<void>((resume) => {
                                    releaseSecond = () => resume(Effect.void)
                                    return Effect.sync(() => {
                                        events.push("interrupted")
                                        secondInterrupted.resolve()
                                    })
                                })
                            }),
                    },
                },
            }),
        ),
    )
    onTestFinished(() => Effect.runPromise(workers.shutdown()))

    // Compile-time check: workers.start() requires PermitEnv from EffectIdentifyCoordinator
    if (false as boolean) {
        // @ts-expect-error PermitEnv must be provided before executing workers.start()
        // @effect-diagnostics-next-line missingEffectContext:off
        void Effect.runPromise(workers.start())
    }

    await Effect.runPromise(workers.start().pipe(Effect.provide(Layer.succeed(PermitEnv, { label: "coord-svc" }))))

    // 1. Self-interrupted coordinator Effect denies request 1 cleanly and logs supervisor.identifyPermitFailed
    child.emit("message", { type: "identify", generation: 1, requestId: 1, shardId: 0 })
    await vi.waitFor(() => expect(child.received.some((m) => m.type === "denied" && m.requestId === 1)).toBe(true))
    expect(logs.withCode("supervisor.identifyPermitFailed")).toHaveLength(1)

    // 2. Subsequent identify is NOT deadlocked, receives PermitEnv from start(), and acquires/releases its own Scope
    child.emit("message", { type: "identify", generation: 1, requestId: 2, shardId: 0 })
    await vi.waitFor(() => expect(child.received.some((m) => m.type === "grant" && m.requestId === 2)).toBe(true))
    child.emit("message", { type: "sent", generation: 1, requestId: 2 })

    // 3. Waiting identify is interrupted cleanly when the child cancels
    child.emit("message", { type: "identify", generation: 1, requestId: 3, shardId: 0 })
    await vi.waitFor(() => expect(releaseSecond).toBeDefined())
    child.emit("message", { type: "cancel", generation: 1, requestId: 3 })
    await secondInterrupted.promise
    await vi.waitFor(() => expect(child.received.some((m) => m.type === "cancelled" && m.requestId === 3)).toBe(true))
    expect(events).toEqual([
        "start:coord-svc:0/1:1",
        "start:coord-svc:0/1:2",
        "acquire:coord-svc",
        "release:coord-svc",
        "start:coord-svc:0/1:3",
        "interrupted",
    ])
})

test.each(modes)(
    "%s rollingRestart respects maxUnavailable, delayBetweenMs, serializes overlap and preserves crash budget",
    async (mode) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
        const logs = captureLogs()
        const waveEvents: string[] = []
        const activeRestarts = new Set<string>()
        let maxConcurrentUnavailable = 0
        const spawned: ReturnType<typeof createScriptedChild>[] = []

        fork.mockImplementation(() => {
            const child = createScriptedChild()
            spawned.push(child)
            queueMicrotask(() => child.emit("message", { type: "hello" }))
            const originalSend = child.send.bind(child)
            child.send = (message, handle, options, callback) => {
                if (message.type === "shutdown") {
                    const id = String(child.pid)
                    activeRestarts.add(id)
                    maxConcurrentUnavailable = Math.max(maxConcurrentUnavailable, activeRestarts.size)
                    waveEvents.push(`stop:${child.pid}`)
                    setTimeout(() => {
                        activeRestarts.delete(id)
                        child.exit(0, null)
                    }, 10)
                    queueMicrotask(() => callback?.(null))
                    return true
                }
                return originalSend(message, handle, options, callback)
            }
            return child
        })

        const workers = await managed(mode, {
            totalShards: 3,
            assignments: [
                { id: "c0", shardIds: [0] },
                { id: "c1", shardIds: [1] },
                { id: "c2", shardIds: [2] },
            ],
            logging: logs.logging,
        })
        expect(await workers.start()).toBeUndefined()
        expect(spawned).toHaveLength(3)

        // Start rollingRestart with maxUnavailable: 2 and delayBetweenMs: 200
        let finished = false
        const rolling = workers.rollingRestart({ maxUnavailable: 2, delayBetweenMs: 200 }).then((error) => {
            finished = true
            return error
        })

        // Overlapping rollingRestart and restartChild calls are rejected cleanly with ConfigurationError
        const overlapRolling = await workers.rollingRestart()
        expect(overlapRolling).toBeInstanceOf(ConfigurationError)
        expect(overlapRolling).toMatchObject({ field: "supervisor" })

        const overlapChild = await workers.restartChild("c2")
        expect(overlapChild).toBeInstanceOf(ConfigurationError)
        expect(overlapChild).toMatchObject({ field: "supervisor" })

        // First wave (c0, c1) stops and restarts after 10 ms, then pauses for delayBetweenMs (200 ms)
        await vi.advanceTimersByTimeAsync(15)
        await hostTurnsUntil(
            () => workers.status().children[0]?.generation === 2 && workers.status().children[1]?.generation === 2,
        )
        expect(workers.status().children[2]?.generation).toBe(1)
        expect(maxConcurrentUnavailable).toBe(2)
        expect(finished).toBe(false)

        // Still inside the 200 ms inter-wave delay at 150 ms
        await vi.advanceTimersByTimeAsync(150)
        expect(workers.status().children[2]?.generation).toBe(1)
        expect(finished).toBe(false)

        // Advance past the remaining inter-wave delay + wave 2 stop time
        await vi.advanceTimersByTimeAsync(100)
        expect(await rolling).toBeUndefined()
        expect(
            workers
                .status()
                .children.map((child) => ({ id: child.id, generation: child.generation, restarts: child.restarts })),
        ).toEqual([
            { id: "c0", generation: 2, restarts: 0 },
            { id: "c1", generation: 2, restarts: 0 },
            { id: "c2", generation: 2, restarts: 0 },
        ])
        expect(logs.withCode("supervisor.crash")).toEqual([])
        expect(logs.withCode("supervisor.restart")).toEqual([])
    },
)

test.each(modes)("%s rollingRestart cancels cleanly on supervisor shutdown during inter-wave delay", async (mode) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    fork.mockImplementation(() => {
        const child = createScriptedChild()
        queueMicrotask(() => child.emit("message", { type: "hello" }))
        return child
    })
    const workers = await managed(mode, {
        totalShards: 2,
        assignments: [
            { id: "a", shardIds: [0] },
            { id: "b", shardIds: [1] },
        ],
        logging: { level: "silent" },
    })
    expect(await workers.start()).toBeUndefined()

    const rolling = workers.rollingRestart({ maxUnavailable: 1, delayBetweenMs: 5_000 })
    // Let wave 1 complete so rollingRestart enters the 5_000 ms delay
    await hostTurnsUntil(() => workers.status().children[0]?.generation === 2)
    expect(workers.status().children[1]?.generation).toBe(1)

    await workers.shutdown()
    const error = await rolling
    expect(error).toMatchObject({ _tag: "SupervisorError", reason: "closed" })
    // Wave 2 never started
    expect(workers.status().children[1]?.generation).toBe(1)
})

test.each(modes)("%s rollingRestart cancels cleanly when a child reports 4011 reshard", async (mode) => {
    const logs = captureLogs()
    const children: ReturnType<typeof createScriptedChild>[] = []
    fork.mockImplementation(() => {
        const child = createScriptedChild()
        children.push(child)
        queueMicrotask(() => child.emit("message", { type: "hello" }))
        return child
    })
    let countCalls = 0
    const { instance } = await startInstance({
        routes: {
            "GET /v1/users/@me/guilds": (request: RecordedRequest, response) => {
                const limit = Number(request.query.get("limit"))
                const after = Number(request.query.get("after") ?? 0)
                if (after === 0) countCalls += 1
                // First count: 2,500 guilds -> 2 shards (2 processes); second count after 4011: 4,500 -> 3 shards
                const total = countCalls === 1 ? 2_500 : 4_500
                const ids = Array.from(
                    { length: Math.max(0, Math.min(limit, total - after)) },
                    (_, index) => after + index + 1,
                )
                sendJson(
                    response,
                    ids.map((id) => ({ id: String(id), name: "fixture", owner_id: "90", features: [] })),
                )
            },
        },
    })

    const workers = await managed(mode, {
        totalShards: "auto",
        assignments: undefined as never,
        shardsPerProcess: 1,
        token: "fixture-only-not-a-credential",
        instance: { url: instance, allowInsecure: true },
        logging: logs.logging,
    })
    expect(await workers.start()).toBeUndefined()
    expect(workers.status().children).toHaveLength(2)

    const rolling = workers.rollingRestart({ maxUnavailable: 1, delayBetweenMs: 60_000 })
    await hostTurnsUntil(() => workers.status().children[0]?.generation === 2)
    // Child 1 reports a 4011 sharding closure while rollingRestart is waiting in delayBetweenMs
    children[1]!.emit("message", { type: "failed", generation: 1, reason: "sharding" })
    const error = await rolling
    expect(error).toMatchObject({ _tag: "SupervisorError", reason: "closed" })
    await vi.waitFor(() => expect(workers.status().children).toHaveLength(3))
    expect(logs.withCode("supervisor.resharded")).toHaveLength(1)
})

test("Effect ipc.handle captures services, rejects duplicate topics and allows unsubscribe re-registration", async () => {
    class CounterService extends Context.Service<CounterService, { readonly label: string }>()("CounterService") {}

    const handlers = new Map<string, (payload: unknown) => unknown>()
    vi.resetModules()
    const { Deferred } = await import("effect")
    const { ConfigurationError: FreshConfigurationError } = await import("../../../src/errors.js")
    const stopFlag = Deferred.makeUnsafe<void, never>()
    const bridge = {
        drainMs: 0,
        identifyGate: { permit: () => Effect.void },
        accountLimits: {
            shareGlobalPause: () => undefined,
            onGlobalPause: () => undefined,
            members: { request: () => Effect.succeed({ kind: "unreachable" }), sent: () => undefined },
        },
        waitForAssignment: () => Effect.succeed({ totalShards: 1, shardIds: Object.freeze([0]) }),
        waitForStop: () => Deferred.await(stopFlag),
        ready: vi.fn(),
        state: vi.fn(),
        failed: vi.fn(),
        close: vi.fn(),
        reportDiagnostics: vi.fn(),
        registerIpcHandler: (topic: string, handler: (payload: unknown) => unknown) => {
            if (handlers.has(topic)) return new FreshConfigurationError("configuration", "Duplicate IPC topic")
            handlers.set(topic, handler)
            return () => {
                if (handlers.get(topic) === handler) handlers.delete(topic)
            }
        },
    }
    vi.doMock("#sdk/internal/supervisor", async (importOriginal) => ({
        ...(await importOriginal<object>()),
        ChildBridge: { open: () => Effect.succeed(bridge) },
    }))
    const { makeNativeSupervisor } = await import("../../../src/native-supervisor.js")
    const tools = makeNativeSupervisor(() =>
        Effect.succeed({
            observeState: () => Stream.empty,
            run: () => Effect.never,
            shutdown: () => Effect.void,
            diagnostics: () => sampleDiagnostics,
            state: "Connected",
        } as never),
    )

    const setupDone = Promise.withResolvers<void>()
    let removeHandler: (() => void) | undefined
    let reregister: (() => Effect.Effect<() => void, never, CounterService>) | undefined
    const childRun = Effect.runPromiseExit(
        tools.child
            .run({
                token: "fixture-token",
                configure: ({ ipc }) =>
                    Effect.gen(function* () {
                        removeHandler = yield* ipc.handle("greet", (name: string) =>
                            CounterService.use((svc) => Effect.succeed(`${svc.label}:${name}`)),
                        )
                        // Duplicate topic registration dies with ConfigurationError
                        const dupExit = yield* Effect.exit(ipc.handle("greet", () => Effect.succeed("dup")))
                        expect(Exit.isFailure(dupExit)).toBe(true)
                        if (Exit.isFailure(dupExit))
                            expect(dupExit.cause.reasons[0]).toMatchObject({
                                _tag: "Die",
                                defect: expect.objectContaining({ _tag: "ConfigurationError" }),
                            })
                        // Non-function handler dies with ConfigurationError
                        const badHandlerExit = yield* Effect.exit(ipc.handle("bad", null as never))
                        expect(Exit.isFailure(badHandlerExit)).toBe(true)
                        if (Exit.isFailure(badHandlerExit))
                            expect(badHandlerExit.cause.reasons[0]).toMatchObject({
                                _tag: "Die",
                                defect: expect.objectContaining({ _tag: "ConfigurationError" }),
                            })
                        reregister = () =>
                            ipc.handle("greet", (name: string) =>
                                CounterService.use((svc) => Effect.succeed(`re:${svc.label}:${name}`)),
                            )
                        setupDone.resolve()
                    }),
            })
            .pipe(Effect.provide(Layer.succeed(CounterService, { label: "worker-svc" }))),
    )

    await Promise.race([
        setupDone.promise,
        childRun.then((exit) => {
            if (Exit.isFailure(exit)) throw new Error(`childRun failed early: ${String(exit.cause)}`)
        }),
    ])
    const registered = handlers.get("greet")
    expect(registered).toBeTypeOf("function")
    expect(await registered!("fluxer")).toBe("worker-svc:fluxer")

    // Unsubscribe removes handler and allows re-registration
    removeHandler?.()
    expect(handlers.has("greet")).toBe(false)
    await Effect.runPromise(reregister!().pipe(Effect.provide(Layer.succeed(CounterService, { label: "worker-svc" }))))
    expect(await handlers.get("greet")!("fluxer")).toBe("re:worker-svc:fluxer")

    Deferred.doneUnsafe(stopFlag, Effect.void)
    expect(Exit.isSuccess(await childRun)).toBe(true)
    vi.doUnmock("#sdk/internal/supervisor")
})
