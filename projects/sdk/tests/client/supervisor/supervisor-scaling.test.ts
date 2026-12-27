import { setImmediate as turn } from "node:timers/promises"
import { Effect } from "effect"
import type { ResultAsync } from "neverthrow"
import { expect, test, vi } from "vitest"

const fork = vi.hoisted(() => vi.fn())

vi.mock("node:child_process", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node:child_process")>()
    return { ...actual, fork }
})

import { ConfigurationError, supervisor } from "../../../src/index.js"
import { supervisor as nativeSupervisor } from "../../../src/effect.js"
import type { SupervisorOptions, SupervisorStatus } from "../../../src/supervisor.js"
import { modes, type Mode } from "../../support/both-apis.js"
import { forkScripted as forkScriptedChildren, type ScriptedChild as Child } from "../../support/scripted-child.js"
import { instanceDocument, startInstance } from "../../support/instance.js"
import { captureLogs } from "../../support/log-capture.js"
import { fakeHostTime, hostTurnsUntil, sdkClock } from "../../support/client-clock.js"
import { sendJson, type RouteHandler } from "../../support/rest-server.js"
import { gatewayBotAnswer } from "../../../src/internal/testing/discovery.js"

const forkScripted = (holdShutdown?: (index: number) => boolean) => forkScriptedChildren(fork, 200, holdShutdown)

/** The same lifecycle in either public API, with Promise results that hold the failure or undefined */
async function managed(mode: Mode, options: SupervisorOptions) {
    if (mode === "default") {
        const created = supervisor.create(options)
        const failure = async <E>(result: ResultAsync<void, E>) => {
            const settled = await result
            return settled.isErr() ? settled.error : undefined
        }
        return {
            start: () => failure(created.start()),
            waitForClose: () => failure(created.waitForClose()),
            waitForReady: () => failure(created.waitForReady()),
            shutdown: () => created.shutdown().then(() => undefined),
            status: (): SupervisorStatus => created.status(),
        }
    }
    const created = await Effect.runPromise(nativeSupervisor.create(options))
    const failure = (effect: Effect.Effect<void, unknown>) =>
        Effect.runPromise(
            effect.pipe(
                Effect.flip,
                Effect.orElseSucceed(() => undefined),
            ),
        )
    return {
        start: () => failure(created.start()),
        waitForClose: () => failure(created.waitForClose()),
        waitForReady: () => failure(created.waitForReady()),
        shutdown: () => Effect.runPromise(created.shutdown()),
        status: (): SupervisorStatus => created.status(),
    }
}

async function createFailure(mode: Mode, options: unknown): Promise<unknown> {
    if (mode === "default") {
        try {
            supervisor.create(options as SupervisorOptions)
        } catch (error) {
            return error
        }
        return undefined
    }
    const exit = await Effect.runPromiseExit(nativeSupervisor.create(options as SupervisorOptions))
    const reason = exit._tag === "Failure" ? exit.cause.reasons[0] : undefined
    return reason?._tag === "Die" ? reason.defect : undefined
}

const base = { entry: process.execPath }

test.each(
    modes.flatMap((mode) =>
        (
            [
                ["no child plan", { totalShards: 2 }, "assignments"],
                [
                    "assignments with processes",
                    { totalShards: 2, processes: 2, assignments: [{ id: "a", shardIds: [0] }] },
                    "supervisor",
                ],
                ["more processes than shards", { totalShards: 2, processes: 3 }, "processes"],
                ["zero shards per process", { totalShards: 2, shardsPerProcess: 0 }, "shardsPerProcess"],
                [
                    "automatic total with assignments",
                    { totalShards: "auto", assignments: [{ id: "a", shardIds: [0] }] },
                    "assignments",
                ],
                ["automatic total without a token", { totalShards: "auto", processes: 2 }, "token"],
                [
                    "counting token with a numeric total",
                    { totalShards: 2, processes: 2, token: "fixture-only" },
                    "token",
                ],
                [
                    "coordinator combined with spacing",
                    {
                        totalShards: 1,
                        processes: 1,
                        identify: { minimumSpacingMs: 1_000, coordinator: { permit: async () => {} } },
                    },
                    "identify",
                ],
                [
                    "coordinator without permit",
                    { totalShards: 1, processes: 1, identify: { coordinator: {} } },
                    "identify",
                ],
                ["restart true", { totalShards: 1, processes: 1, restart: true }, "restart"],
                [
                    "short diagnostics interval",
                    { totalShards: 1, processes: 1, diagnosticsIntervalMs: 999 },
                    "diagnosticsIntervalMs",
                ],
            ] as const
        ).map(([name, options, field]) => [mode, name, options, field] as const),
    ),
)("%s supervisor rejects %s without spawning", async (mode, _name, options, field) => {
    const error = await createFailure(mode, { ...base, ...options })
    expect(error).toBeInstanceOf(ConfigurationError)
    expect(error).toMatchObject({ field })
    expect(fork).not.toHaveBeenCalled()
})

test.each(modes)("%s processes and shardsPerProcess split every shard into contiguous children", async (mode) => {
    const assignments = async (options: Partial<SupervisorOptions>) =>
        (await managed(mode, { ...base, totalShards: 5, ...options }))
            .status()
            .children.map((child) => [child.id, child.assignment.shardIds])
    expect(await assignments({ processes: 2 })).toEqual([
        ["process-0", [0, 1, 2]],
        ["process-1", [3, 4]],
    ])
    expect(await assignments({ shardsPerProcess: 2 })).toEqual([
        ["process-0", [0, 1]],
        ["process-1", [2, 3]],
        ["process-2", [4]],
    ])
    expect(fork).not.toHaveBeenCalled()
})

/** Fluxer's GET /gateway/bot answer when it recommends this many shards */
function recommends(shards: number): RouteHandler {
    return (_request, response) => sendJson(response, { ...gatewayBotAnswer(0), shards })
}

test.each(modes)(
    "%s totalShards auto starts the shards Fluxer recommends and splits them across processes",
    async (mode) => {
        try {
            const { instance } = await startInstance({ routes: { "GET /v1/gateway/bot": recommends(3) } })
            const children = forkScripted()
            const logs = captureLogs()
            const owner = await managed(mode, {
                ...base,
                totalShards: "auto",
                processes: 2,
                token: "fixture-only-not-a-credential",
                instance: { url: instance, allowInsecure: true },
                logging: logs.logging,
            })
            expect(owner.status().children).toEqual([])
            expect(await owner.start()).toBeUndefined()
            // Three shards split into blocks of two and one
            expect(owner.status().children.map((child) => [child.id, child.assignment])).toEqual([
                ["process-0", { totalShards: 3, shardIds: [0, 1] }],
                ["process-1", { totalShards: 3, shardIds: [2] }],
            ])
            expect(
                children.map((child) => child.received.find((message) => message.type === "assignment")?.assignment),
            ).toEqual([
                { totalShards: 3, shardIds: [0, 1] },
                { totalShards: 3, shardIds: [2] },
            ])
            expect(logs.withCode("supervisor.automaticSharding")).toEqual([
                expect.objectContaining({
                    level: "info",
                    fields: expect.objectContaining({ recommendedShards: 3, totalShards: 3, children: 2 }),
                }),
            ])
            await owner.shutdown()
        } finally {
            fork.mockReset()
        }
    },
)

test.each(modes)(
    "%s totalShards auto waits out a rate-limited instance discovery that fits the startup deadline",
    async (mode) => {
        try {
            const clock = sdkClock()
            let discoveries = 0
            const { instance } = await startInstance({
                routes: {
                    "GET /v1/gateway/bot": recommends(1),
                    "GET /.well-known/fluxer": (request, response) =>
                        ++discoveries === 1
                            ? sendJson(response, { code: "RATE_LIMITED", message: "Rate limited", retry_after: 1 }, 429)
                            : sendJson(response, instanceDocument(`http://${request.headers.host}`)),
                },
            })
            forkScripted()
            const owner = await managed(mode, {
                ...base,
                totalShards: "auto",
                processes: 1,
                token: "fixture-only-not-a-credential",
                instance: { url: instance, allowInsecure: true },
                logging: { level: "silent" },
            })
            const starting = owner.start()
            await clock.waiting(1_000)
            expect(discoveries).toBe(1)
            await clock.advance(1_000)
            expect(await starting).toBeUndefined()
            expect(discoveries).toBe(2)
            expect(owner.status().children.map((child) => child.assignment)).toEqual([
                { totalShards: 1, shardIds: [0] },
            ])
            await owner.shutdown()
        } finally {
            fork.mockReset()
        }
    },
)

test.each(modes)(
    "%s a failed automatic count fails start with reason shardCount and the count's error",
    async (mode) => {
        try {
            const { instance } = await startInstance({
                routes: {
                    "GET /v1/gateway/bot": (_request, response) =>
                        sendJson(response, { code: 0, message: "401: Unauthorized" }, 401),
                },
            })
            const owner = await managed(mode, {
                ...base,
                totalShards: "auto",
                processes: 2,
                token: "fixture-only-not-a-credential",
                instance: { url: instance, allowInsecure: true },
                logging: { level: "silent" },
            })
            const failure = await owner.start()
            expect(failure).toMatchObject({ _tag: "SupervisorError", reason: "shardCount", childId: null })
            expect((failure as Error).cause).toMatchObject({ _tag: "AuthenticationError" })
            expect(owner.status()).toMatchObject({ state: "failed", children: [] })
            expect(fork).not.toHaveBeenCalled()
        } finally {
            fork.mockReset()
        }
    },
)

test.each(modes)("%s shutdown during the automatic count stops it without starting a child", async (mode) => {
    try {
        let entered!: () => void
        const counting = new Promise<void>((resolve) => (entered = resolve))
        const { instance } = await startInstance({
            routes: {
                // The request never gets an answer, so only shutdown can end the read
                "GET /v1/gateway/bot": () => entered(),
            },
        })
        const owner = await managed(mode, {
            ...base,
            totalShards: "auto",
            processes: 1,
            token: "fixture-only-not-a-credential",
            instance: { url: instance, allowInsecure: true },
            logging: { level: "silent" },
        })
        const starting = owner.start()
        await counting
        await owner.shutdown()
        expect(await starting).toMatchObject({ _tag: "SupervisorError", reason: "closed" })
        expect(owner.status()).toMatchObject({ state: "closed", children: [] })
        expect(fork).not.toHaveBeenCalled()
    } finally {
        fork.mockReset()
    }
})

test.each(modes)(
    "%s identify coordinator gates every grant, replaces spacing and turns a refusal into a retryable denial",
    async (mode) => {
        try {
            const children = forkScripted()
            const logs = captureLogs()
            const refusal = new Error("coordinator refused")
            const permits: [number, number][] = []
            const owner = await managed(mode, {
                ...base,
                totalShards: 2,
                processes: 2,
                identify: {
                    coordinator: {
                        async permit(shardId: number, totalShards: number) {
                            permits.push([shardId, totalShards])
                            if (permits.length === 1) throw refusal
                        },
                    },
                },
                logging: logs.logging,
            })
            expect(await owner.start()).toBeUndefined()
            const [first, second] = children as [Child, Child]
            fakeHostTime()
            first.emit("message", { type: "identify", generation: 1, requestId: 0, shardId: 0 })
            second.emit("message", { type: "identify", generation: 1, requestId: 0, shardId: 1 })
            await hostTurnsUntil(() => first.received.some((message) => message.type === "denied"))
            expect(first.received.find((message) => message.type === "denied")).toEqual({
                type: "denied",
                generation: 1,
                requestId: 0,
            })
            expect(logs.withCode("supervisor.identifyPermitFailed")).toEqual([
                expect.objectContaining({ level: "error", fields: expect.objectContaining({ shardId: 0 }) }),
            ])
            // The refusal released the permit, so the second child is granted without the one-second spacing
            await hostTurnsUntil(() => second.received.some((message) => message.type === "grant"))
            second.emit("message", { type: "sent", generation: 1, requestId: 0 })
            first.emit("message", { type: "identify", generation: 1, requestId: 1, shardId: 0 })
            // No host time passes, so a spacing timer cannot account for either grant
            await hostTurnsUntil(() => first.received.some((message) => message.type === "grant"))
            expect(first.received.filter((message) => message.type === "grant")).toHaveLength(1)
            expect(performance.now()).toBe(0)
            expect(permits).toEqual([
                [0, 2],
                [1, 2],
                [0, 2],
            ])
            expect(owner.status().state).toBe("running")
            await owner.shutdown()
        } finally {
            vi.useRealTimers()
            vi.restoreAllMocks()
            fork.mockReset()
        }
    },
)

test.each(modes)(
    "%s a permit that never settles is denied after two minutes and frees the other child",
    async (mode) => {
        try {
            const children = forkScripted()
            const logs = captureLogs()
            const signals: AbortSignal[] = []
            const owner = await managed(mode, {
                ...base,
                totalShards: 2,
                processes: 2,
                identify: {
                    coordinator: {
                        permit: (_shardId: number, _totalShards: number, signal: AbortSignal) => {
                            signals.push(signal)
                            return signals.length === 1 ? new Promise<void>(() => {}) : Promise.resolve()
                        },
                    },
                },
                logging: logs.logging,
            })
            expect(await owner.start()).toBeUndefined()
            const [first, second] = children as [Child, Child]
            fakeHostTime()
            first.emit("message", { type: "identify", generation: 1, requestId: 0, shardId: 0 })
            second.emit("message", { type: "identify", generation: 1, requestId: 0, shardId: 1 })
            await vi.advanceTimersByTimeAsync(119_000)
            expect(first.received.some((message) => message.type === "denied")).toBe(false)
            expect(signals).toHaveLength(1)
            await vi.advanceTimersByTimeAsync(1_000)
            expect(first.received.find((message) => message.type === "denied")).toMatchObject({ requestId: 0 })
            expect(signals[0]!.aborted).toBe(true)
            expect(logs.withCode("supervisor.identifyPermitFailed")).toHaveLength(1)
            await hostTurnsUntil(() => second.received.some((message) => message.type === "grant"))
            await owner.shutdown()
        } finally {
            vi.useRealTimers()
            vi.restoreAllMocks()
            fork.mockReset()
        }
    },
)

test.each(modes)("%s a child cancel or shutdown aborts the coordinator's pending permit", async (mode) => {
    try {
        const children = forkScripted()
        const signals: AbortSignal[] = []
        const owner = await managed(mode, {
            ...base,
            totalShards: 1,
            processes: 1,
            identify: {
                coordinator: {
                    permit: (_shardId: number, _totalShards: number, signal: AbortSignal) => {
                        signals.push(signal)
                        return new Promise<void>(() => {})
                    },
                },
            },
        })
        await owner.start()
        const child = children[0]!
        child.emit("message", { type: "identify", generation: 1, requestId: 0, shardId: 0 })
        await vi.waitFor(() => expect(signals).toHaveLength(1))
        child.emit("message", { type: "cancel", generation: 1, requestId: 0 })
        expect(signals[0]!.aborted).toBe(true)
        expect(child.received.at(-1)).toEqual({ type: "cancelled", generation: 1, requestId: 0 })
        child.emit("message", { type: "identify", generation: 1, requestId: 1, shardId: 0 })
        await vi.waitFor(() => expect(signals).toHaveLength(2))
        await owner.shutdown()
        expect(signals[1]!.aborted).toBe(true)
        expect(child.received.some((message) => message.type === "grant")).toBe(false)
    } finally {
        fork.mockReset()
    }
})

function diagnosticsSnapshot() {
    return {
        state: "Connected",
        gatewayLatencyMs: 42,
        shards: [{ shardId: 0, state: "Connected", gatewayLatencyMs: 42, sessionEpoch: 1, recovery: null }],
        rest: {
            activeRequests: 1,
            activeCapacity: 8,
            queuedRequests: 0,
            queuedCapacity: 256,
            queuedJsonBytes: 0,
            queuedJsonByteCapacity: 4_194_304,
            rateLimitHold: null,
        },
        uploads: { reservedBytes: 0, byteCapacity: 104_857_600 },
        gatewayRequests: { activeRequests: 0, activeCapacity: 4 },
        events: { subscriptions: 1, messageCollectors: 0, reactionCollectors: 0, activeHandlers: 0 },
        caches: {},
        counters: { handlerFailures: 2 },
    }
}

test.each(modes)(
    "%s status exposes each child's latest diagnostics and clears them when the child exits",
    async (mode) => {
        try {
            const children = forkScripted()
            const owner = await managed(mode, { ...base, totalShards: 1, processes: 1, diagnosticsIntervalMs: 2_000 })
            await owner.start()
            const child = children[0]!
            expect(child.received.find((message) => message.type === "assignment")).toMatchObject({
                diagnosticsIntervalMs: 2_000,
            })
            expect(owner.status().children[0]!.diagnostics).toBeNull()
            const before = Date.now()
            child.emit("message", { type: "diagnostics", generation: 1, diagnostics: diagnosticsSnapshot() })
            const diagnostics = owner.status().children[0]!.diagnostics
            expect(diagnostics?.client).toEqual(diagnosticsSnapshot())
            expect(diagnostics?.receivedAt).toBeGreaterThanOrEqual(before)
            expect(Object.isFrozen(diagnostics?.client.rest)).toBe(true)
            child.exit(1)
            await vi.waitFor(() => expect(owner.status().children[0]).toMatchObject({ pid: null, diagnostics: null }))
            await owner.shutdown()
        } finally {
            fork.mockReset()
        }
    },
)

test("default readiness with a signal whose listener method throws fails as an application defect", async () => {
    // Catches: A throw from the caller's signal escaped the wait unclassified, or stopped or failed the supervisor
    try {
        forkScripted()
        const created = supervisor.create({ ...base, totalShards: 1, processes: 1, logging: { level: "silent" } })
        expect((await created.start()).isOk()).toBe(true)
        const fault = new Error("signal listener failure")
        const signal = {
            aborted: false,
            addEventListener() {
                throw fault
            },
            removeEventListener() {},
        }
        const rejection = await created.waitForReady({ signal: signal as never }).then(
            () => undefined,
            (error: unknown) => error,
        )
        expect(rejection).toMatchObject({ _tag: "SdkDefect", code: "application.defect" })
        expect((rejection as Error).cause).toBe(fault)
        expect(created.status().state).toBe("running")
        expect((await created.shutdown()).isOk()).toBe(true)
    } finally {
        fork.mockReset()
    }
})

test.each(modes)("%s a diagnostics message without the snapshot's fields is a protocol failure", async (mode) => {
    try {
        const children = forkScripted()
        const owner = await managed(mode, { ...base, totalShards: 1, processes: 1 })
        await owner.start()
        children[0]!.emit("message", { type: "diagnostics", generation: 1, diagnostics: { state: "Connected" } })
        await vi.waitFor(() => expect(owner.status().state).toBe("failed"))
        await owner.shutdown()
    } finally {
        fork.mockReset()
    }
})

test.each(modes)(
    "%s totalShards auto answers a child's 4011 by restarting every child under a larger plan, three times an hour",
    async (mode) => {
        try {
            const { instance } = await startInstance({ routes: { "GET /v1/gateway/bot": recommends(1) } })
            const children = forkScripted()
            const logs = captureLogs()
            const owner = await managed(mode, {
                ...base,
                totalShards: "auto",
                processes: 2,
                shutdownTimeoutMs: 3_000,
                token: "fixture-only-not-a-credential",
                instance: { url: instance, allowInsecure: true },
                logging: logs.logging,
            })
            expect(await owner.start()).toBeUndefined()
            // Children drain running work within shutdownTimeoutMs, keeping one second to close
            expect(children[0]!.received.find((message) => message.type === "assignment")).toMatchObject({
                drainMs: 2_000,
            })
            const totals = () => owner.status().children.map((child) => child.assignment.totalShards)
            expect(totals()).toEqual([1])
            // Fluxer still recommends one shard, so each move multiplies the total by 2.5, as a client with sharding "auto" does
            for (const expected of [3, 8, 20]) {
                const running = children.filter((child) => child.connected)
                running[0]!.emit("message", { type: "failed", generation: 1, reason: "sharding" })
                await vi.waitFor(() => expect(totals()).toEqual(Array(Math.min(2, expected)).fill(expected)))
                await vi.waitFor(() =>
                    expect(owner.status().children.every((child) => child.state === "running")).toBe(true),
                )
                // Every child of the old plan was asked to stop, not only the one that reported the closure
                for (const child of running) expect(child.received.at(-1)).toMatchObject({ type: "shutdown" })
            }
            expect(logs.withCode("supervisor.resharded")).toEqual(
                [
                    [1, 3],
                    [3, 8],
                    [8, 20],
                ].map(([previousTotalShards, totalShards]) =>
                    expect.objectContaining({
                        level: "warn",
                        fields: expect.objectContaining({ recommendedShards: 1, previousTotalShards, totalShards }),
                    }),
                ),
            )
            expect(logs.withCode("supervisor.restart")).toEqual([])
            // A fourth closure within the hour stops the supervisor instead of moving again
            children
                .find((child) => child.connected)!
                .emit("message", {
                    type: "failed",
                    generation: 1,
                    reason: "sharding",
                })
            await vi.waitFor(() => expect(owner.status().state).toBe("failed"))
            expect(logs.withCode("supervisor.resharded").at(-1)).toMatchObject({ level: "error" })
            await owner.shutdown()
        } finally {
            fork.mockReset()
        }
    },
)

test.each(modes)("%s a 4011 report under a numeric totalShards restarts only that child", async (mode) => {
    try {
        const children = forkScripted()
        const logs = captureLogs()
        const owner = await managed(mode, { ...base, totalShards: 2, processes: 2, logging: logs.logging })
        await owner.start()
        children[0]!.emit("message", { type: "failed", generation: 1, reason: "sharding" })
        await vi.waitFor(() => expect(logs.withCode("supervisor.restart")).toHaveLength(1))
        expect(children[1]!.received.some((message) => message.type === "shutdown")).toBe(false)
        expect(owner.status().children.map((child) => child.assignment.totalShards)).toEqual([2, 2])
        expect(logs.withCode("supervisor.resharded")).toEqual([])
        await owner.shutdown()
    } finally {
        fork.mockReset()
    }
})

/** A supervisor with totalShards "auto" over two processes, whose recommended shard count the given route answers */
async function automaticOwner(mode: Mode, count: RouteHandler, options: Partial<SupervisorOptions> = {}) {
    const { instance, rest } = await startInstance({ routes: { "GET /v1/gateway/bot": count } })
    const owner = await managed(mode, {
        ...base,
        totalShards: "auto",
        processes: 2,
        token: "fixture-only-not-a-credential",
        instance: { url: instance, allowInsecure: true },
        logging: { level: "silent" },
        ...options,
    })
    return { owner, counts: () => rest.requestsTo("GET /v1/gateway/bot").length }
}

const totals = (status: SupervisorStatus) => status.children.map((child) => child.assignment.totalShards)

test.each(modes)("%s an Identify request from an old child during a reshard leaves the move running", async (mode) => {
    // Catches: An identify message that arrived during an automatic reshard fell through to the protocol failure,
    // so the supervisor shut down instead of moving to the larger plan
    try {
        const children = forkScripted((index) => index === 1)
        // One shard per process
        const { owner } = await automaticOwner(mode, recommends(2))
        expect(await owner.start()).toBeUndefined()
        const [reporting, stopping] = children as [Child, Child]
        reporting.emit("message", { type: "failed", generation: 1, reason: "sharding" })
        expect(stopping.received.at(-1)).toMatchObject({ type: "shutdown" })
        // The other child's shard asked to identify before it handled the stop request
        stopping.emit("message", { type: "identify", generation: 1, requestId: 0, shardId: 1 })
        expect(owner.status().state).toBe("running")
        // Stopping withdraws the request
        stopping.emit("message", { type: "cancel", generation: 1, requestId: 0 })
        stopping.exit(0)
        await vi.waitFor(() => expect(totals(owner.status())).toEqual([5, 5]))
        await vi.waitFor(() => expect(owner.status().children.every((child) => child.state === "running")).toBe(true))
        expect(stopping.received.some((message) => message.type === "grant")).toBe(false)
        expect(owner.status().state).toBe("running")
        await owner.shutdown()
        expect(await owner.waitForClose()).toBeUndefined()
    } finally {
        fork.mockReset()
    }
})

test.each(modes)(
    "%s an Identify that an old child sends during a reshard keeps the full spacing before the larger plan's first",
    async (mode) => {
        // Catches: The reshard dropped a granted Identify, so the old child's sent report failed the supervisor, or the
        // larger plan's first Identify followed that one without the minimum spacing
        try {
            const children = forkScripted((index) => index === 1)
            const { owner } = await automaticOwner(mode, recommends(2))
            expect(await owner.start()).toBeUndefined()
            fakeHostTime()
            const [reporting, sending] = children as [Child, Child]
            sending.emit("message", { type: "identify", generation: 1, requestId: 0, shardId: 1 })
            expect(sending.received.at(-1)).toEqual({ type: "grant", generation: 1, requestId: 0 })
            reporting.emit("message", { type: "failed", generation: 1, reason: "sharding" })
            // The granted child sends its Identify 400 ms later, while it is already asked to stop
            await vi.advanceTimersByTimeAsync(400)
            sending.emit("message", { type: "sent", generation: 1, requestId: 0 })
            expect(owner.status().state).toBe("running")
            sending.exit(0)
            // The loopback count takes real I/O turns but no SDK time. The turn limit only bounds a hung test
            await hostTurnsUntil(
                () => children.length === 4 && owner.status().children.every((child) => child.state === "running"),
                100_000,
            )
            const first = children[2]!
            first.emit("message", { type: "identify", generation: 1, requestId: 0, shardId: 0 })
            await vi.advanceTimersByTimeAsync(999)
            expect(first.received.some((message) => message.type === "grant")).toBe(false)
            await vi.advanceTimersByTimeAsync(1)
            expect(first.received.at(-1)).toEqual({ type: "grant", generation: 1, requestId: 0 })
            vi.useRealTimers()
            await owner.shutdown()
        } finally {
            vi.useRealTimers()
            vi.restoreAllMocks()
            fork.mockReset()
        }
    },
)

test.each(modes)(
    "%s a reshard counts again and starts the larger plan only after every old child exited",
    async (mode) => {
        // Catches: The move counted again or started new children while an old child was still running, so the old and
        // new plans overlapped
        try {
            const children = forkScripted((index) => index === 1)
            const { owner, counts } = await automaticOwner(mode, recommends(2))
            expect(await owner.start()).toBeUndefined()
            const counted = counts()
            const [reporting, slow] = children as [Child, Child]
            const fetches = vi.spyOn(globalThis, "fetch")
            reporting.emit("message", { type: "failed", generation: 1, reason: "sharding" })
            expect(reporting.connected).toBe(false)
            // A read would request the shard count within these turns, since it waits on no timer or network first
            for (let index = 0; index < 100; index++) await turn()
            expect(fetches).not.toHaveBeenCalled()
            expect(counts()).toBe(counted)
            expect(fork).toHaveBeenCalledTimes(2)
            // The supervisor saw the first child exit and still waits for the second
            expect(owner.status().children).toMatchObject([
                { pid: null, state: "closed" },
                { pid: slow.pid, state: "stopping" },
            ])
            slow.exit(0)
            await vi.waitFor(() => expect(totals(owner.status())).toEqual([5, 5]))
            expect(counts()).toBeGreaterThan(counted)
            expect(fork).toHaveBeenCalledTimes(4)
            await owner.shutdown()
        } finally {
            vi.restoreAllMocks()
            fork.mockReset()
        }
    },
)

/** A route that recommends one shard at first and answers later reads as the test chooses */
function recount(later: RouteHandler): RouteHandler {
    let calls = 0
    return (request, response) => {
        calls += 1
        return calls === 1 ? recommends(1)(request, response) : later(request, response)
    }
}

test.each(modes)(
    "%s a failed count after a 4011 closure fails every observer after the old children exit, without new children",
    async (mode) => {
        // Catches: A failed recount left start's observers waiting, or the supervisor kept going with no children or
        // started a plan it could not size
        try {
            const children = forkScripted()
            const { owner } = await automaticOwner(
                mode,
                recount((_request, response) => sendJson(response, { code: 0, message: "401: Unauthorized" }, 401)),
            )
            expect(await owner.start()).toBeUndefined()
            // The scripted child never reports Connected, so readiness is still pending
            const ready = owner.waitForReady()
            const closed = owner.waitForClose()
            children[0]!.emit("message", { type: "failed", generation: 1, reason: "sharding" })
            const failure = await closed
            expect(failure).toMatchObject({ _tag: "SupervisorError", reason: "shardCount", childId: null })
            expect((failure as Error).cause).toMatchObject({ _tag: "AuthenticationError" })
            expect(await ready).toBe(failure)
            expect(await owner.waitForReady()).toBe(failure)
            expect(owner.status()).toMatchObject({ state: "failed", children: [{ pid: null, state: "failed" }] })
            expect(fork).toHaveBeenCalledTimes(1)
            await owner.shutdown()
            expect(await owner.waitForClose()).toBe(failure)
        } finally {
            fork.mockReset()
        }
    },
)

test.each(modes)(
    "%s shutdown during the count after a 4011 closure cancels it and closes without new children",
    async (mode) => {
        // Catches: Shutdown did not interrupt the recount, so it waited for the count or started the larger plan after
        // shutdown, or left the count's request open
        try {
            const children = forkScripted()
            const entered = Promise.withResolvers<void>()
            const abandoned = Promise.withResolvers<void>()
            const { owner } = await automaticOwner(
                mode,
                recount((_request, response) => {
                    // This read never gets an answer, so only shutdown can end it
                    response.on("close", () => abandoned.resolve())
                    entered.resolve()
                }),
            )
            expect(await owner.start()).toBeUndefined()
            const ready = owner.waitForReady()
            const closed = owner.waitForClose()
            children[0]!.emit("message", { type: "failed", generation: 1, reason: "sharding" })
            await entered.promise
            await owner.shutdown()
            expect(await closed).toBeUndefined()
            expect(await ready).toMatchObject({ _tag: "SupervisorError", reason: "closed" })
            // The count's client closed its request
            await abandoned.promise
            expect(owner.status()).toMatchObject({ state: "closed", children: [{ pid: null, state: "closed" }] })
            expect(fork).toHaveBeenCalledTimes(1)
        } finally {
            fork.mockReset()
        }
    },
)
