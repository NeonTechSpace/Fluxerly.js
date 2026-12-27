/**
 * Supervisor shard assignments and automatic plans: Process splitting, child slot state and the transient client that
 * reads the shard count Fluxer recommends for totalShards "auto"
 */
import type { ChildProcess } from "node:child_process"
import * as Cause from "effect/Cause"
import type * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import type { ConnectionState } from "#sdk/client"
import { ConfigurationError } from "#sdk/errors"
import { makeClient } from "#sdk/internal/client"
import { validateConfiguration } from "#sdk/internal/configuration"
import { safeInteger } from "#sdk/internal/decode/primitives"
import { automaticShardPlan, largerShardPlan, maximumShardCount } from "#sdk/internal/sharding"
import type {
    SupervisorAssignment,
    SupervisorChildDiagnostics,
    SupervisorChildState,
    SupervisorError,
    SupervisorState,
    SupervisorStatus,
} from "#sdk/supervisor"
import type { CoordinatorLogEntry } from "./coordination.js"

/** How processes or shardsPerProcess divide every shard among the children */
export type ProcessSplit = { readonly processes: number } | { readonly shardsPerProcess: number }

/** Settings for sizing the plan at start from the shard count Fluxer recommends */
export interface AutomaticPlan {
    readonly split: ProcessSplit
    /** Validated client options for the transient client that reads the recommended shard count */
    readonly clientOptions: Readonly<Record<string, unknown>>
}

export interface ChildConfiguration {
    readonly id: string
    readonly assignment: SupervisorAssignment
}

/** Tracking state for an active caller-initiated restartChild or rollingRestart on one slot */
export interface ChildRestartState {
    /** Generation of the newly spawned replacement child once the previous process has exited */
    spawnedGeneration: number | undefined
    /** Whether readiness requires the replacement child to report Connected in addition to finishing configure */
    readonly waitForReady: boolean
    /** Settles once the replacement child is ready or the restart fails */
    readonly done: Deferred.Deferred<void, SupervisorError>
    /** Deadline timer for this intentional restart */
    timer: ReturnType<typeof setTimeout> | undefined
}

export interface ChildSlot {
    readonly configuration: ChildConfiguration
    generation: number
    restarts: number
    child: ChildProcess | undefined
    hello: boolean
    ready: boolean
    /** Host time at which the current process finished configuration */
    readyAt: number | undefined
    connectionState: ConnectionState | null
    /** Latest diagnostics snapshot from the current process */
    diagnostics: SupervisorChildDiagnostics | null
    state: SupervisorChildState
    restartTimer: ReturnType<typeof setTimeout> | undefined
    startupTimer: ReturnType<typeof setTimeout> | undefined
    stopTimer: ReturnType<typeof setTimeout> | undefined
    disconnectTimer: ReturnType<typeof setTimeout> | undefined
    watchdogTimer: ReturnType<typeof setTimeout> | undefined
    /** Whether the current stop is an intentional restart that should respawn immediately without spending crash budget */
    respawnOnExit: boolean
    /** Active caller-initiated restart waiting for this slot's replacement to become ready */
    intentionalRestart: ChildRestartState | undefined
}

/** Owns only processes forked from one local supervisor instance */
export function childSlot(configuration: ChildConfiguration): ChildSlot {
    return {
        configuration,
        generation: 0,
        restarts: 0,
        child: undefined,
        hello: false,
        ready: false,
        readyAt: undefined,
        connectionState: null,
        diagnostics: null,
        state: "idle",
        restartTimer: undefined,
        startupTimer: undefined,
        stopTimer: undefined,
        disconnectTimer: undefined,
        watchdogTimer: undefined,
        respawnOnExit: false,
        intentionalRestart: undefined,
    }
}

/**
 * Split every shard of a plan into contiguous blocks, one per child, named process-0, process-1 and so on.
 * Processes get sizes that differ by at most one, and shardsPerProcess leaves the remainder to the last child
 */
export function splitShards(totalShards: number, split: ProcessSplit): readonly ChildConfiguration[] {
    const count =
        "processes" in split ? Math.min(split.processes, totalShards) : Math.ceil(totalShards / split.shardsPerProcess)
    const children: ChildConfiguration[] = []
    let next = 0
    for (let index = 0; index < count; index += 1) {
        const size =
            "processes" in split
                ? Math.floor(totalShards / count) + (index < totalShards % count ? 1 : 0)
                : Math.min(split.shardsPerProcess, totalShards - next)
        const shardIds = Array.from({ length: size }, (_, offset) => next + offset)
        next += size
        children.push(
            Object.freeze({
                id: `process-${index}`,
                assignment: Object.freeze({ totalShards, shardIds: Object.freeze(shardIds) }),
            }),
        )
    }
    return Object.freeze(children)
}

/**
 * Choose how children are formed: undefined for explicit assignments, otherwise the processes or shardsPerProcess
 * split. Exactly one of the three must be present, and an automatic total needs a split
 */
export function processSplit(
    assignments: unknown,
    processes: unknown,
    shardsPerProcess: unknown,
    totalShards: number | "auto",
): ProcessSplit | undefined | ConfigurationError {
    const chosen = [assignments, processes, shardsPerProcess].filter((value) => value !== undefined).length
    if (chosen !== 1)
        return new ConfigurationError(
            chosen === 0 ? "assignments" : "supervisor",
            chosen === 0
                ? 'The supervisor needs one of the options "assignments", "processes" or "shardsPerProcess"'
                : 'The supervisor options "assignments", "processes" and "shardsPerProcess" cannot be combined',
            {
                hint: "Use processes to split every shard evenly across that many children, or assignments to choose each child's shards",
            },
        )
    if (assignments !== undefined) {
        if (totalShards === "auto")
            return new ConfigurationError(
                "assignments",
                'The supervisor option "assignments" needs a numeric totalShards, because fixed shard IDs depend on the total',
                { hint: 'Use processes or shardsPerProcess with totalShards "auto"' },
            )
        return undefined
    }
    const name = processes !== undefined ? "processes" : "shardsPerProcess"
    const value = processes ?? shardsPerProcess
    if (!safeInteger(value) || value < 1 || value > maximumShardCount)
        return new ConfigurationError(name, `The supervisor option "${name}" must be an integer from 1 through 16,384`)
    if (name === "processes" && totalShards !== "auto" && value > totalShards)
        return new ConfigurationError(
            "processes",
            'The supervisor option "processes" can be at most totalShards, because each child needs at least one shard',
            { hint: "Set processes to at most totalShards, or omit it to let the supervisor match totalShards" },
        )
    return name === "processes" ? { processes: value } : { shardsPerProcess: value }
}

/** Validate the settings of the transient client that reads the recommended shard count for totalShards "auto" */
export function countingOptions(
    counting: readonly (readonly [string, unknown])[],
    logging: unknown,
    split: ProcessSplit,
    native: boolean,
): AutomaticPlan | ConfigurationError {
    const clientOptions: Record<string, unknown> = {}
    for (const [key, value] of counting) if (value !== undefined) clientOptions[key] = value
    if (logging !== undefined) clientOptions.logging = logging
    if (clientOptions.token === undefined)
        return new ConfigurationError("token", 'The supervisor option "token" is required when totalShards is "auto"', {
            hint: "Pass the bot token, such as process.env.FLUXER_BOT_TOKEN, so the supervisor can read how many shards Fluxer recommends for the bot",
        })
    const validated = Effect.runSyncExit(validateConfiguration(clientOptions, native))
    if (Exit.isFailure(validated)) {
        const failure = validated.cause.reasons.find((reason) => reason._tag === "Fail")
        if (failure?._tag === "Fail") return failure.error
        throw Cause.squash(validated.cause)
    }
    return Object.freeze({ split, clientOptions: Object.freeze(clientOptions) })
}

/**
 * Read the shard count Fluxer recommends with a transient client, as a client with sharding "auto" does, then report the
 * Exit to the caller. Shutdown interrupts the read, and cleanup completes only after the transient client has closed
 */
export function readSupervisorShardCount(options: {
    readonly automatic: AutomaticPlan
    readonly native: boolean
    readonly startupTimeoutMs: number
    readonly onExit: (exit: Exit.Exit<number, unknown>) => void
}): Effect.Effect<void> {
    const read = Effect.scoped(
        Effect.gen(function* () {
            const scope = yield* Effect.scope
            const client = yield* makeClient(options.automatic.clientOptions, scope, options.native)
            yield* Effect.addFinalizer(() => client.shutdown())
            return yield* client.recommendedShards(options.startupTimeoutMs)
        }),
    )
    // onExit also runs when shutdown interrupts the read, so shutdown can finish after the client has closed
    return read.pipe(
        Effect.onExit((exit) => Effect.sync(() => options.onExit(exit))),
        // allow-silent: onExit turns a failed read into the SupervisorError that start and waitForClose return
        Effect.ignore,
    )
}

/** Build the immutable supervisor status snapshot from the current state and child slots */
export function supervisorStatusSnapshot(state: SupervisorState, slots: readonly ChildSlot[]): SupervisorStatus {
    return Object.freeze({
        state,
        children: Object.freeze(
            slots.map((slot) =>
                Object.freeze({
                    id: slot.configuration.id,
                    assignment: slot.configuration.assignment,
                    generation: slot.generation,
                    pid: typeof slot.child?.pid === "number" ? slot.child.pid : null,
                    restarts: slot.restarts,
                    state: slot.state,
                    connectionState: slot.connectionState,
                    diagnostics: slot.diagnostics,
                }),
            ),
        ),
    })
}

/** Turn a recommended shard count into child slots and its matching automatic-sharding or resharding log entry */
export function buildPlannedSlots(
    recommendedShards: number,
    split: ProcessSplit,
    resharding: { readonly previousTotalShards: number; readonly childId: string } | undefined,
): { readonly slots: ChildSlot[]; readonly log: CoordinatorLogEntry } {
    if (resharding !== undefined) {
        const { totalShards } = largerShardPlan(recommendedShards, resharding.previousTotalShards)
        const slots = splitShards(totalShards, split).map(childSlot)
        return {
            slots,
            log: {
                level: "warn",
                code: "supervisor.resharded",
                message: `Fluxer closed a shard of child ${resharding.childId} with close code 4011 (sharding required), so the supervisor moved from ${resharding.previousTotalShards} to ${totalShards} shards, while Fluxer recommends ${recommendedShards}, split across ${slots.length} child process${slots.length === 1 ? "" : "es"}. Every shard starts a new session, so events sent during the move are missed`,
                slot: undefined,
                fields: {
                    recommendedShards,
                    previousTotalShards: resharding.previousTotalShards,
                    totalShards,
                    children: slots.length,
                },
            },
        }
    }
    const { totalShards } = automaticShardPlan(recommendedShards)
    const slots = splitShards(totalShards, split).map(childSlot)
    return {
        slots,
        log: {
            level: "info",
            code: "supervisor.automaticSharding",
            message: `The supervisor chose ${totalShards} shard${totalShards === 1 ? "" : "s"} because Fluxer recommends ${recommendedShards} for this bot, split across ${slots.length} child process${slots.length === 1 ? "" : "es"}`,
            slot: undefined,
            fields: { recommendedShards, totalShards, children: slots.length },
        },
    }
}
