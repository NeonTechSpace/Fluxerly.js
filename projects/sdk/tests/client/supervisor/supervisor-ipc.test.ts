import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import * as Effect from "effect/Effect"
import { expect, onTestFinished, test, vi } from "vitest"
import { CancelledError, ConfigurationError } from "../../../src/errors.js"
import { supervisor as defaultSupervisor } from "../../../src/index.js"
import { supervisor as nativeSupervisor } from "../../../src/effect.js"
import { maximumIpcPayloadBytes } from "../../../src/internal/supervisor/protocol.js"
import {
    SupervisorIpcError,
    type SupervisorBroadcastEntry,
    type SupervisorOptions,
    type SupervisorRestartChildOptions,
    type SupervisorRollingRestartOptions,
    type SupervisorStatus,
} from "../../../src/supervisor.js"
import { modes, type Mode } from "../../support/both-apis.js"
import { captureLogs } from "../../support/log-capture.js"

const workerEntry = fileURLToPath(new URL("./workers/supervisor-ipc-worker.mjs", import.meta.url))

/** Compute a valid decimal snowflake guaranteed to route to shardId under totalShards */
function guildForShard(shardId: number, totalShards: number): string {
    const id = (BigInt(totalShards + shardId) << 22n) + 1n
    return id.toString()
}

async function createManaged(mode: Mode, options: Partial<SupervisorOptions>) {
    const settings: SupervisorOptions = {
        entry: workerEntry,
        totalShards: 3,
        assignments: [
            { id: "c0", shardIds: [0] },
            { id: "c1", shardIds: [1] },
            { id: "c2", shardIds: [2] },
        ],
        logging: { level: "silent" },
        ...options,
    }
    if (mode === "default") {
        const created = defaultSupervisor.create(settings)
        onTestFinished(async () => {
            await created.shutdown()
        })
        return {
            start: async () => {
                const res = await created.start()
                if (res.isErr()) throw res.error
            },
            waitForReady: async () => {
                const res = await created.waitForReady()
                if (res.isErr()) throw res.error
            },
            shutdown: async () => {
                await created.shutdown()
            },
            status: (): SupervisorStatus => created.status(),
            broadcast: async <T = unknown>(
                topic: string,
                payload?: unknown,
                opts?: { timeoutMs?: number; signal?: AbortSignal },
            ) => {
                const res = await created.broadcast<T>(topic, payload, opts)
                return res.isOk() ? { ok: true as const, value: res.value } : { ok: false as const, error: res.error }
            },
            requestForGuild: async <T = unknown>(
                guildId: string,
                topic: string,
                payload?: unknown,
                opts?: { timeoutMs?: number; signal?: AbortSignal },
            ) => {
                const res = await created.requestForGuild<T>(guildId, topic, payload, opts)
                return res.isOk() ? { ok: true as const, value: res.value } : { ok: false as const, error: res.error }
            },
            restartChild: async (childId: string, opts?: SupervisorRestartChildOptions) => {
                const res = await created.restartChild(childId, opts)
                return res.isErr() ? res.error : undefined
            },
            rollingRestart: async (opts?: SupervisorRollingRestartOptions) => {
                const res = await created.rollingRestart(opts)
                return res.isErr() ? res.error : undefined
            },
        }
    }
    const created = await Effect.runPromise(nativeSupervisor.create(settings))
    onTestFinished(() => Effect.runPromise(created.shutdown()))
    return {
        start: () => Effect.runPromise(created.start()),
        waitForReady: () => Effect.runPromise(created.waitForReady()),
        shutdown: () => Effect.runPromise(created.shutdown()),
        status: (): SupervisorStatus => created.status(),
        broadcast: async <T = unknown>(topic: string, payload?: unknown, opts?: { timeoutMs?: number }) => {
            const exit = await Effect.runPromiseExit(created.broadcast<T>(topic, payload, opts))
            if (exit._tag === "Success") return { ok: true as const, value: exit.value }
            const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail")
            return { ok: false as const, error: failure?._tag === "Fail" ? failure.error : exit.cause }
        },
        requestForGuild: async <T = unknown>(
            guildId: string,
            topic: string,
            payload?: unknown,
            opts?: { timeoutMs?: number },
        ) => {
            const exit = await Effect.runPromiseExit(created.requestForGuild<T>(guildId, topic, payload, opts))
            if (exit._tag === "Success") return { ok: true as const, value: exit.value }
            const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail")
            return { ok: false as const, error: failure?._tag === "Fail" ? failure.error : exit.cause }
        },
        restartChild: async (childId: string, opts?: SupervisorRestartChildOptions) => {
            const exit = await Effect.runPromiseExit(created.restartChild(childId, opts))
            if (exit._tag === "Success") return undefined
            const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail")
            return failure?._tag === "Fail" ? failure.error : exit.cause
        },
        rollingRestart: async (opts?: SupervisorRollingRestartOptions) => {
            const exit = await Effect.runPromiseExit(created.rollingRestart(opts))
            if (exit._tag === "Success") return undefined
            const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail")
            return failure?._tag === "Fail" ? failure.error : exit.cause
        },
    }
}

test.each(modes)(
    "%s real parent/child broadcast fans out, isolates handler/timeout/oversized/exit failures and never crashes supervisor",
    async (mode) => {
        const workers = await createManaged(mode, {
            restart: { maxAttempts: 2, minDelayMs: 50, maxDelayMs: 100 },
        })
        await workers.start()
        await workers.waitForReady()

        // 1. Healthy broadcast across all 3 real child processes
        const info = await workers.broadcast<{ pid: number; shardIds: number[]; payload: unknown }>("info", {
            tag: "v1",
        })
        expect(info.ok).toBe(true)
        if (info.ok) {
            expect(info.value).toHaveLength(3)
            expect(info.value.map((entry) => entry.childId)).toEqual(["c0", "c1", "c2"])
            for (let shard = 0; shard < 3; shard += 1) {
                const entry = info.value[shard]!
                expect(entry.ok).toBe(true)
                if (entry.ok) {
                    expect(entry.value.shardIds).toEqual([shard])
                    expect(entry.value.payload).toEqual({ tag: "v1" })
                    expect(entry.value.pid).toBe(workers.status().children[shard]!.pid)
                }
            }
        }

        // Omitted payload & void handler roundtrip cleanly
        const voidRes = await workers.broadcast<undefined>("void")
        expect(voidRes.ok).toBe(true)
        if (voidRes.ok) {
            expect(voidRes.value).toEqual([
                { childId: "c0", ok: true, value: undefined },
                { childId: "c1", ok: true, value: undefined },
                { childId: "c2", ok: true, value: undefined },
            ])
        }

        // 2. Partial handler failure: only shard 1 fails, siblings succeed
        const partialThrow = await workers.broadcast<{ shardIds: number[] }>("throwOnShard", { shardId: 1 })
        expect(partialThrow.ok).toBe(true)
        if (partialThrow.ok) {
            expect(partialThrow.value[0]).toEqual({ childId: "c0", ok: true, value: { shardIds: [0] } })
            expect(partialThrow.value[2]).toEqual({ childId: "c2", ok: true, value: { shardIds: [2] } })
            const failed = partialThrow.value[1]!
            expect(failed.ok).toBe(false)
            if (!failed.ok) {
                expect(failed.error).toBeInstanceOf(SupervisorIpcError)
                expect(failed.error.reason).toBe("handlerFailed")
                expect(failed.error.childId).toBe("c1")
                expect(failed.error.remoteError).toEqual({
                    name: "RangeError",
                    message: "Intentional failure on shard 1",
                    code: "E_SHARD_FAIL",
                })
            }
        }

        // 3. Partial oversized response: only shard 2 fails with payloadTooLarge
        const partialLarge = await workers.broadcast("oversizedOnShard", { shardId: 2 })
        expect(partialLarge.ok).toBe(true)
        if (partialLarge.ok) {
            expect(partialLarge.value[0]!.ok).toBe(true)
            expect(partialLarge.value[1]!.ok).toBe(true)
            const large = partialLarge.value[2]!
            expect(large.ok).toBe(false)
            if (!large.ok) expect(large.error.reason).toBe("payloadTooLarge")
        }

        // 4. Partial timeout: shard 0 stalls past 150 ms, siblings succeed
        const partialTimeout = await workers.broadcast(
            "slowOnShard",
            { shardId: 0, delayMs: 2_000 },
            { timeoutMs: 150 },
        )
        expect(partialTimeout.ok).toBe(true)
        if (partialTimeout.ok) {
            expect(partialTimeout.value[0]!.ok).toBe(false)
            if (!partialTimeout.value[0]!.ok) expect(partialTimeout.value[0]!.error.reason).toBe("timeout")
            expect(partialTimeout.value[1]).toEqual({ childId: "c1", ok: true, value: "fast-done" })
            expect(partialTimeout.value[2]).toEqual({ childId: "c2", ok: true, value: "fast-done" })
        }

        // 5. Partial child exit mid-broadcast: shard 1 exits(1), siblings succeed, supervisor recovers shard 1
        const partialExit = await workers.broadcast("crashOnShard", { shardId: 1 })
        expect(partialExit.ok).toBe(true)
        if (partialExit.ok) {
            expect(partialExit.value[0]).toEqual({ childId: "c0", ok: true, value: { survived: [0] } })
            expect(partialExit.value[2]).toEqual({ childId: "c2", ok: true, value: { survived: [2] } })
            expect(partialExit.value[1]!.ok).toBe(false)
            if (!partialExit.value[1]!.ok) expect(partialExit.value[1]!.error.reason).toBe("disconnected")
        }
        // Supervisor stayed running and automatically restarted c1
        expect(workers.status().state).toBe("running")
        await vi.waitFor(() => expect(workers.status().children[1]).toMatchObject({ state: "running", generation: 2 }))

        // 6. Oversized outbound payload rejected locally before sending
        const tooBig = await workers.broadcast("info", "x".repeat(maximumIpcPayloadBytes))
        expect(tooBig.ok).toBe(false)
        if (!tooBig.ok) expect(tooBig.error).toMatchObject({ _tag: "SupervisorIpcError", reason: "payloadTooLarge" })

        // Non-JSON payload rejected locally as input
        const badPayload = await workers.broadcast("info", 42n)
        expect(badPayload.ok).toBe(false)
        if (!badPayload.ok) expect(badPayload.error).toMatchObject({ _tag: "SupervisorIpcError", reason: "input" })
    },
)

test.each(modes)(
    "%s real requestForGuild routes to exact shard owner, reports notOwned/notReady/input and supports child-to-child forwarding",
    async (mode) => {
        // Assign only shards 0 and 2 out of 3 shards so shard 1 is deliberately unowned
        const workers = await createManaged(mode, {
            totalShards: 3,
            assignments: [
                { id: "owner-0", shardIds: [0] },
                { id: "owner-2", shardIds: [2] },
            ],
        })

        // Before start: owning shard returns notReady, unowned shard returns notOwned
        const idleOwned = await workers.requestForGuild(guildForShard(0, 3), "info")
        expect(idleOwned.ok).toBe(false)
        if (!idleOwned.ok) expect(idleOwned.error).toMatchObject({ _tag: "SupervisorIpcError", reason: "notReady" })

        const idleUnowned = await workers.requestForGuild(guildForShard(1, 3), "info")
        expect(idleUnowned.ok).toBe(false)
        if (!idleUnowned.ok) expect(idleUnowned.error).toMatchObject({ _tag: "SupervisorIpcError", reason: "notOwned" })

        // Invalid decimal guildId fails with reason input
        for (const badId of ["", "abc", "-5", "0123", "9999999999999999999999"]) {
            const invalid = await workers.requestForGuild(badId, "info")
            expect(invalid.ok).toBe(false)
            if (!invalid.ok) expect(invalid.error).toMatchObject({ _tag: "SupervisorIpcError", reason: "input" })
        }

        await workers.start()
        await workers.waitForReady()

        // Exact routing to shard 0 and shard 2
        const hit0 = await workers.requestForGuild<{ pid: number; shardIds: number[] }>(guildForShard(0, 3), "info", {
            probe: 0,
        })
        expect(hit0.ok).toBe(true)
        if (hit0.ok) {
            expect(hit0.value.shardIds).toEqual([0])
            expect(hit0.value.pid).toBe(workers.status().children[0]!.pid)
        }

        const hit2 = await workers.requestForGuild<{ pid: number; shardIds: number[] }>(guildForShard(2, 3), "info", {
            probe: 2,
        })
        expect(hit2.ok).toBe(true)
        if (hit2.ok) {
            expect(hit2.value.shardIds).toEqual([2])
            expect(hit2.value.pid).toBe(workers.status().children[1]!.pid)
        }

        // Unowned shard 1 fails with notOwned
        const miss1 = await workers.requestForGuild(guildForShard(1, 3), "info")
        expect(miss1.ok).toBe(false)
        if (!miss1.ok) expect(miss1.error).toMatchObject({ _tag: "SupervisorIpcError", reason: "notOwned" })

        // Cross-shard child-to-child forwarding: child 0 forwards a guild request to child 2
        const crossShard = await workers.requestForGuild<{
            ok: true
            value: { pid: number; shardIds: number[] }
        }>(guildForShard(0, 3), "forwardGuild", {
            guildId: guildForShard(2, 3),
            topic: "info",
            payload: { from: "owner-0" },
        })
        expect(crossShard.ok).toBe(true)
        if (crossShard.ok) {
            expect(crossShard.value.ok).toBe(true)
            expect(crossShard.value.value.shardIds).toEqual([2])
            expect(crossShard.value.value.pid).toBe(workers.status().children[1]!.pid)
        }

        // Self-targeted child forwarding (child 0 -> guild on shard 0) completes without deadlock
        const selfShard = await workers.requestForGuild<{
            ok: true
            value: { pid: number; shardIds: number[] }
        }>(guildForShard(0, 3), "forwardGuild", {
            guildId: guildForShard(0, 3),
            topic: "info",
        })
        expect(selfShard.ok).toBe(true)
        if (selfShard.ok) {
            expect(selfShard.value.ok).toBe(true)
            expect(selfShard.value.value.shardIds).toEqual([0])
        }

        // Child-originated forward to unowned shard returns supervisor.ipc.notOwned error frame
        const unownedForward = await workers.requestForGuild<{
            ok: false
            error: { code: string }
        }>(guildForShard(0, 3), "forwardGuild", {
            guildId: guildForShard(1, 3),
            topic: "info",
        })
        expect(unownedForward.ok).toBe(true)
        if (unownedForward.ok) {
            expect(unownedForward.value.ok).toBe(false)
            expect(unownedForward.value.error.code).toBe("supervisor.ipc.notOwned")
        }

        // Child-originated broadcast reaches every running child (including itself) and preserves partial errors
        const childBroadcast = await workers.requestForGuild<{
            ok: true
            value: readonly SupervisorBroadcastEntry<unknown>[]
        }>(guildForShard(0, 3), "forwardBroadcast", {
            topic: "throwOnShard",
            payload: { shardId: 2 },
        })
        expect(childBroadcast.ok).toBe(true)
        if (childBroadcast.ok) {
            expect(childBroadcast.value.ok).toBe(true)
            expect(childBroadcast.value.value).toHaveLength(2)
            expect(childBroadcast.value.value[0]).toEqual({ childId: "owner-0", ok: true, value: { shardIds: [0] } })
            expect(childBroadcast.value.value[1]).toMatchObject({
                childId: "owner-2",
                ok: false,
                error: expect.objectContaining({ code: "supervisor.ipc.handlerFailed" }),
            })
        }
    },
)

test("Default API parent IPC honors AbortSignal cancellation and validates malformed signal", async () => {
    const workers = await createManaged("default", {
        totalShards: 1,
        assignments: [{ id: "solo", shardIds: [0] }],
    })
    await workers.start()
    await workers.waitForReady()

    const malformed = await workers.broadcast("info", undefined, { signal: { aborted: false } as never })
    expect(malformed.ok).toBe(false)
    if (!malformed.ok) expect(malformed.error).toBeInstanceOf(ConfigurationError)

    const controller = new AbortController()
    const slow = workers.requestForGuild(
        guildForShard(0, 1),
        "slowOnShard",
        { shardId: 0, delayMs: 5_000 },
        {
            signal: controller.signal,
            timeoutMs: 10_000,
        },
    )
    controller.abort()
    const aborted = await slow
    expect(aborted.ok).toBe(false)
    if (!aborted.ok) expect(aborted.error).toBeInstanceOf(CancelledError)
    expect(workers.status().state).toBe("running")
})

test.each(modes)(
    "%s real OS restartChild and rollingRestart perform graceful stop, replace PIDs and preserve crash budget",
    async (mode) => {
        const tempDir = mkdtempSync(join(tmpdir(), "fluxerly-sup-restart-"))
        const shutdownLog = join(tempDir, "shutdowns.jsonl")
        onTestFinished(() => rmSync(tempDir, { recursive: true, force: true }))

        const workers = await createManaged(mode, {
            restart: false,
            childEnvironment: { FLUXERLY_SHUTDOWN_LOG: shutdownLog },
        })
        await workers.start()
        await workers.waitForReady()

        const initialProcessIds = workers.status().children.map((child) => child.pid)
        expect(initialProcessIds.every((pid) => typeof pid === "number")).toBe(true)

        // Single-child intentional restart
        expect(await workers.restartChild("c1")).toBeUndefined()
        const afterSingle = workers.status().children
        expect(afterSingle[0]!.pid).toBe(initialProcessIds[0])
        expect(afterSingle[1]!.pid).not.toBe(initialProcessIds[1])
        expect(afterSingle[1]).toMatchObject({
            generation: 2,
            restarts: 0,
            state: "running",
            connectionState: "Connected",
        })
        expect(afterSingle[2]!.pid).toBe(initialProcessIds[2])

        const preRollProcessIds = afterSingle.map((child) => child.pid)
        // Rolling restart across all 3 real child processes in waves of 2 with delay
        expect(
            await workers.rollingRestart({ maxUnavailable: 2, delayBetweenMs: 50, waitForReady: true }),
        ).toBeUndefined()
        const afterRoll = workers.status().children
        for (let index = 0; index < 3; index += 1) {
            expect(afterRoll[index]!.pid).not.toBe(preRollProcessIds[index])
            expect(afterRoll[index]!.restarts).toBe(0)
            expect(afterRoll[index]!.state).toBe("running")
            expect(afterRoll[index]!.connectionState).toBe("Connected")
        }

        // Every replaced process received graceful shutdown and wrote its drain marker before exiting
        const shutdownEntries = readFileSync(shutdownLog, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as { pid: number })
        expect(shutdownEntries).toHaveLength(4)
        expect(shutdownEntries.map((entry) => entry.pid)).toContain(initialProcessIds[1])
    },
)

test.each(modes)(
    "%s real stalled child triggers supervisor.watchdogTimeout, force-terminates if unresponsive and restarts",
    async (mode) => {
        const logs = captureLogs()
        const workers = await createManaged(mode, {
            totalShards: 1,
            assignments: [{ id: "stalled", shardIds: [0] }],
            diagnosticsIntervalMs: 1_000,
            watchdogMs: 2_000,
            shutdownTimeoutMs: 400,
            restart: { maxAttempts: 2, minDelayMs: 50, maxDelayMs: 100 },
            logging: logs.logging,
        })
        await workers.start()
        await workers.waitForReady()

        const originalPid = workers.status().children[0]!.pid
        expect(typeof originalPid).toBe("number")
        // Ensure at least one diagnostics snapshot arrived before stalling
        await vi.waitFor(() => expect(workers.status().children[0]!.diagnostics).not.toBeNull())

        // Tell the real child to stop sending diagnostics AND ignore graceful shutdown (simulating a hung event loop)
        const stalled = await workers.requestForGuild(guildForShard(0, 1), "stallDiagnostics", { ignoreShutdown: true })
        expect(stalled.ok).toBe(true)

        // Wait for real watchdog timeout (~2s) -> SIGKILL (~400ms) -> restart (~50ms) -> new running child
        await vi.waitFor(
            () => {
                const status = workers.status().children[0]!
                expect(status.generation).toBe(2)
                expect(status.state).toBe("running")
                expect(status.pid).not.toBe(originalPid)
            },
            { timeout: 10_000, interval: 50 },
        )

        expect(workers.status().children[0]).toMatchObject({
            generation: 2,
            restarts: 1,
            state: "running",
        })
        expect(logs.withCode("supervisor.watchdogTimeout")).toEqual([
            expect.objectContaining({
                level: "warn",
                fields: expect.objectContaining({
                    child: "stalled",
                    watchdogMs: 2_000,
                    lastReceivedAt: expect.any(Number),
                }),
            }),
        ])
        expect(logs.withCode("supervisor.terminated")).toHaveLength(1)
    },
)
