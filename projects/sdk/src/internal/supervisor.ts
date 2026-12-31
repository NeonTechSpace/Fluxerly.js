/**
 * Local supervisor: Forked child clients with fixed or computed assignments, Identify coordination, restarts, child
 * diagnostics and output forwarding.
 * Invariant: Assignments are fixed once known: At creation, or at start after one community count for totalShards "auto".
 * An automatic plan changes only when a child reports a 4011 (sharding required) closure: Every child stops, the
 * communities are counted again and a larger plan starts, at most three times an hour.
 * Only an application-supplied identify coordinator reaches beyond the children it forked. The children share Fluxer's
 * account-wide limits through the parent: It relays a global rate-limit pause one child learns to the others, and keeps
 * the one member request window, counting a granted request from its grant and again once it reached the socket. An
 * unanswered child uses its own window. Per-route REST buckets stay per process, and session retention belongs to each
 * child's own SessionStore. It terminates only an
 * unresponsive child after the graceful deadline and awaits that child's exit, has children log JSON and prints each
 * child record in the format of the parent's own stream, and keeps forwarded JSON output valid JSON Lines. Implements [SDK contracts: Connection and recovery](/docs/SDK-CONTRACTS.md#connection-and-recovery)
 */
import type { ChildProcess } from "node:child_process"
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Scope from "effect/Scope"
import { ConfigurationError, type CancelledError, type ConnectError } from "#sdk/errors"
import type { ClientDiagnostics, ConnectionState } from "#sdk/client"
import { maximumTimerMs } from "#sdk/internal/clock"
import { clientServices } from "#sdk/internal/client-registry"
import { omitOwnedWorker } from "#sdk/internal/client/ownership"
import { record, safeInteger } from "#sdk/internal/decode/primitives"
import { callerFields, readCaller, readInput, suspendMarked } from "#sdk/internal/defects"
import { rememberForCrash, saveCrash } from "#sdk/internal/crash-memory"
import { holdsReason } from "#sdk/internal/effect-failures"
import { omitRejectionScope } from "#sdk/internal/rejection-scope"
import { admitReshard } from "#sdk/internal/sharding"
import { unsupportedKeyHint } from "#sdk/internal/suggest"
import {
    SupervisorChildError,
    SupervisorError,
    type SupervisorAssignment,
    type SupervisorBroadcastEntry,
    type SupervisorIpcError,
    type SupervisorOptions,
    type SupervisorState,
    type SupervisorStatus,
} from "#sdk/supervisor"
import {
    buildPlannedSlots,
    childSlot,
    readSupervisorShardCount,
    supervisorStatusSnapshot,
    type AutomaticPlan,
    type ChildRestartState,
    type ChildSlot,
    type ProcessSplit,
} from "./supervisor/assignments.js"
import { SupervisorCoordinator, type CoordinatorLogEntry } from "./supervisor/coordination.js"
import { SupervisorIpc } from "./supervisor/ipc.js"
import { supervisorOptionError, supervisorSettings, type SupervisorConfiguration } from "./supervisor/options.js"
import {
    clearSlotDisconnectTimer,
    clearSlotExitTimers,
    clearSlotLifecycleTimers,
    clearSlotWatchdogTimer,
    evaluateRestart,
    forkSupervisorChild,
    logSupervisorEvent,
    sendChildIpcMessage,
    sendOptionalChildIpcMessage,
    stopChildProcess,
} from "./supervisor/process.js"
import {
    childCloseReserveMs,
    deepFreeze,
    hasExactKeys,
    isDiagnosticsFrame,
    isStateFrame,
    parseChildEndFrame,
    positiveTimer,
} from "./supervisor/protocol.js"

import { ChildBridge, readChildOptions, type ChildSettings } from "./supervisor/child-bridge.js"
import { childFailureReason } from "./supervisor/protocol.js"

export { supervisorOptionError } from "./supervisor/options.js"
export { maximumForwardedLineLength } from "./supervisor/output.js"
export { ChildBridge, childClientOptions, readChildOptions, type ChildSettings } from "./supervisor/child-bridge.js"

const maximumChildIdLength = 128

interface RollingRestartController {
    cancelled: boolean
    error: SupervisorError | undefined
    delayTimer: ReturnType<typeof setTimeout> | undefined
    cancelDelay: ((error: SupervisorError) => void) | undefined
}

function parseRestartChildOptions(
    options: unknown,
): { readonly waitForReady: boolean; readonly timeoutMs: number | undefined } | ConfigurationError {
    if (options === undefined) return { waitForReady: true, timeoutMs: undefined }
    const invalid = supervisorOptionError(
        options,
        ["waitForReady", "timeoutMs"],
        "configuration",
        "Supervisor child restart options",
    )
    if (invalid) return invalid
    const field = callerFields(options as Record<string, unknown>)
    const waitInput = field("waitForReady")
    const waitForReady = waitInput === undefined ? true : waitInput
    if (typeof waitForReady !== "boolean")
        return new ConfigurationError("configuration", 'The restart option "waitForReady" must be a boolean')
    const timeoutMs = field("timeoutMs")
    if (timeoutMs !== undefined && !positiveTimer(timeoutMs))
        return new ConfigurationError(
            "timeoutMs",
            'The restart option "timeoutMs" must be an integer from 1 through 2,147,483,647 milliseconds',
        )
    return { waitForReady, timeoutMs }
}

function parseRollingRestartOptions(options: unknown):
    | {
          readonly maxUnavailable: number
          readonly delayBetweenMs: number
          readonly waitForReady: boolean
          readonly timeoutMs: number | undefined
      }
    | ConfigurationError {
    if (options === undefined) return { maxUnavailable: 1, delayBetweenMs: 0, waitForReady: true, timeoutMs: undefined }
    const invalid = supervisorOptionError(
        options,
        ["maxUnavailable", "delayBetweenMs", "waitForReady", "timeoutMs"],
        "configuration",
        "Supervisor rolling restart options",
    )
    if (invalid) return invalid
    const field = callerFields(options as Record<string, unknown>)
    const maxUnavailableInput = field("maxUnavailable")
    const maxUnavailable = maxUnavailableInput === undefined ? 1 : maxUnavailableInput
    if (!safeInteger(maxUnavailable) || maxUnavailable < 1)
        return new ConfigurationError(
            "configuration",
            'The rolling restart option "maxUnavailable" must be a positive safe integer',
        )
    const delayInput = field("delayBetweenMs")
    const delayBetweenMs = delayInput === undefined ? 0 : delayInput
    if (!safeInteger(delayBetweenMs) || delayBetweenMs < 0 || delayBetweenMs > maximumTimerMs)
        return new ConfigurationError(
            "delayMs",
            'The rolling restart option "delayBetweenMs" must be an integer from 0 through 2,147,483,647 milliseconds',
        )
    const waitInput = field("waitForReady")
    const waitForReady = waitInput === undefined ? true : waitInput
    if (typeof waitForReady !== "boolean")
        return new ConfigurationError("configuration", 'The rolling restart option "waitForReady" must be a boolean')
    const timeoutMs = field("timeoutMs")
    if (timeoutMs !== undefined && !positiveTimer(timeoutMs))
        return new ConfigurationError(
            "timeoutMs",
            'The rolling restart option "timeoutMs" must be an integer from 1 through 2,147,483,647 milliseconds',
        )
    return { maxUnavailable, delayBetweenMs, waitForReady, timeoutMs }
}

export class SupervisorOwner {
    /** One slot per assignment. Empty for an automatic plan until its count completes */
    #slots: ChildSlot[]
    /** The running community count for totalShards "auto" */
    #counting: Fiber.Fiber<void> | undefined
    /** Whether the count finished, which can happen before runFork returns its fiber */
    #countSettled = false
    /** Times of moves to a larger automatic plan, for the hourly limit */
    readonly #reshards: number[] = []
    /** The plan being replaced while its children stop and the communities are counted again */
    #resharding: { readonly previousTotalShards: number; readonly childId: string } | undefined
    /** Active rolling restart controller, preventing overlapping rolling restarts */
    #rollingRestart: RollingRestartController | undefined
    /** Per-restart deadline for intentional child replacements */
    readonly #restartTimeouts = new WeakMap<ChildRestartState, number>()
    readonly #native: boolean
    readonly #startup = Deferred.makeUnsafe<void, SupervisorError>()
    readonly #terminal = Deferred.makeUnsafe<void, SupervisorError>()
    readonly #stopped = Deferred.makeUnsafe<void>()
    #readiness = Deferred.makeUnsafe<void, SupervisorError>()
    #readyObserved = false
    #configuration: SupervisorConfiguration | undefined
    /** Effect services captured from create() and start() for running EffectIdentifyCoordinator permits */
    #coordinatorContext: Context.Context<never> | undefined
    #state: SupervisorState = "idle"
    #stopping = false
    #failed = false
    #failure: SupervisorError | undefined
    readonly #coordination: SupervisorCoordinator
    readonly #ipc: SupervisorIpc

    constructor(configuration: SupervisorConfiguration, native = false) {
        this.#configuration = configuration
        this.#native = native
        this.#slots = configuration.children.map(childSlot)
        this.#coordination = new SupervisorCoordinator({
            isStoppingOrFailed: () => this.#stopping || this.#failed,
            isResharding: () => this.#resharding !== undefined,
            minimumSpacingMs: () => this.#configuration!.minimumSpacingMs,
            coordinator: () => this.#configuration!.coordinator,
            context: () => this.#coordinatorContext ?? this.#configuration?.logger.context,
            slots: () => this.#slots,
            send: (slot, message) => this.#send(slot, message),
            fail: (error) => this.#fail(error),
            requestStop: (slot) => this.#requestStop(slot),
            log: (entry) => this.#log(entry),
        })
        this.#ipc = new SupervisorIpc({
            state: () => this.#state,
            isStoppingOrFailed: () => this.#stopping || this.#failed,
            isResharding: () => this.#resharding !== undefined,
            slots: () => this.#slots,
            sendIpc: (slot, message, onFailure) => sendOptionalChildIpcMessage(slot, message, onFailure),
        })
    }

    start(): Effect.Effect<void, SupervisorError> {
        const owner = this
        return Effect.uninterruptibleMask((restore) =>
            Effect.withFiber((fiber) => {
                if (owner.#state === "closed" || owner.#state === "failed" || owner.#state === "stopping")
                    return Effect.fail(new SupervisorError(null, "closed"))
                if (owner.#native && owner.#state === "idle") {
                    const startContext = omitRejectionScope(omitOwnedWorker(Context.omit(Scope.Scope)(fiber.context)))
                    const base = owner.#configuration?.logger.context
                    owner.#coordinatorContext = base ? Context.merge(base, startContext) : startContext
                }
                owner.#beginStart()
                return restore(Deferred.await(owner.#startup)).pipe(Effect.onInterrupt(() => owner.shutdown()))
            }),
        )
    }

    waitForClose(): Effect.Effect<void, SupervisorError> {
        return Deferred.await(this.#terminal)
    }

    waitForReady(): Effect.Effect<void, SupervisorError> {
        return Effect.suspend(() => {
            if (this.#state === "idle" || this.#state === "closed" || this.#state === "stopping")
                return Effect.fail(new SupervisorError(null, "closed"))
            if (this.#state === "failed") return Effect.fail(this.#failure ?? new SupervisorError(null, "closed"))
            if (this.#allConnected()) return Effect.void
            return Deferred.await(this.#readiness)
        })
    }

    status(): SupervisorStatus {
        return supervisorStatusSnapshot(this.#state, this.#slots)
    }

    shutdown(): Effect.Effect<void> {
        return Effect.uninterruptible(
            Effect.sync(() => this.#beginShutdown()).pipe(Effect.andThen(Deferred.await(this.#stopped))),
        )
    }

    broadcast<T = unknown>(
        topic: unknown,
        payload: unknown,
        options?: unknown,
    ): Effect.Effect<readonly SupervisorBroadcastEntry<T>[], SupervisorIpcError> {
        return this.#ipc.broadcast<T>(topic, payload, options)
    }

    requestForGuild<T = unknown>(
        guildId: unknown,
        topic: unknown,
        payload: unknown,
        options?: unknown,
    ): Effect.Effect<T, SupervisorIpcError> {
        return this.#ipc.requestForGuild<T>(guildId, topic, payload, options)
    }

    restartChild(childId: unknown, options?: unknown): Effect.Effect<void, SupervisorError | ConfigurationError> {
        return suspendMarked((): Effect.Effect<void, SupervisorError | ConfigurationError> => {
            if (typeof childId !== "string" || childId.trim().length === 0 || childId.length > maximumChildIdLength)
                return Effect.fail(
                    new ConfigurationError(
                        "childId",
                        `Supervisor child IDs must be non-blank strings of at most ${maximumChildIdLength} characters`,
                    ),
                )
            const parsed = readCaller(() => parseRestartChildOptions(options))
            if (parsed instanceof ConfigurationError) return Effect.fail(parsed)
            if (this.#state === "failed") return Effect.fail(this.#failure ?? new SupervisorError(null, "closed"))
            if (this.#state !== "running" || this.#stopping || this.#resharding !== undefined)
                return Effect.fail(new SupervisorError(null, "closed"))
            if (this.#rollingRestart !== undefined)
                return Effect.fail(
                    new ConfigurationError("supervisor", "A rolling restart is already in progress", {
                        hint: "Wait for the current rollingRestart call to finish before restarting individual children",
                    }),
                )
            const slot = this.#slots.find((current) => current.configuration.id === childId)
            if (!slot)
                return Effect.fail(
                    new ConfigurationError("childId", `Unknown supervisor child ${JSON.stringify(childId)}`, {
                        hint: unsupportedKeyHint(
                            childId,
                            this.#slots.map((current) => current.configuration.id),
                            "children",
                        ),
                    }),
                )
            if (slot.intentionalRestart !== undefined)
                return Effect.fail(
                    new ConfigurationError(
                        "childId",
                        `Supervisor child ${JSON.stringify(childId)} is already restarting`,
                        {
                            hint: "Wait for the active restart of this child to finish before restarting it again",
                        },
                    ),
                )
            const timeoutMs = parsed.timeoutMs ?? this.#configuration!.startupTimeoutMs
            return this.#restartSlot(slot, parsed.waitForReady, timeoutMs)
        })
    }

    rollingRestart(options?: unknown): Effect.Effect<void, SupervisorError | ConfigurationError> {
        const owner = this
        return suspendMarked((): Effect.Effect<void, SupervisorError | ConfigurationError> => {
            const parsed = readCaller(() => parseRollingRestartOptions(options))
            if (parsed instanceof ConfigurationError) return Effect.fail(parsed)
            if (owner.#state === "failed") return Effect.fail(owner.#failure ?? new SupervisorError(null, "closed"))
            if (owner.#state !== "running" || owner.#stopping || owner.#resharding !== undefined)
                return Effect.fail(new SupervisorError(null, "closed"))
            if (owner.#rollingRestart !== undefined)
                return Effect.fail(
                    new ConfigurationError("supervisor", "A rolling restart is already in progress", {
                        hint: "Wait for the current rollingRestart call to finish before starting another",
                    }),
                )
            if (owner.#slots.some((slot) => slot.intentionalRestart !== undefined))
                return Effect.fail(
                    new ConfigurationError("supervisor", "A child restart is already in progress", {
                        hint: "Wait for active child restarts to finish before starting a rolling restart",
                    }),
                )
            const targets = [...owner.#slots]
            const timeoutMs = parsed.timeoutMs ?? owner.#configuration!.startupTimeoutMs
            const controller: RollingRestartController = {
                cancelled: false,
                error: undefined,
                delayTimer: undefined,
                cancelDelay: undefined,
            }
            owner.#rollingRestart = controller
            const waves: ChildSlot[][] = []
            for (let index = 0; index < targets.length; index += parsed.maxUnavailable)
                waves.push(targets.slice(index, index + parsed.maxUnavailable))
            return Effect.gen(function* () {
                for (let index = 0; index < waves.length; index += 1) {
                    if (controller.cancelled || owner.#stopping || owner.#failed || owner.#resharding !== undefined)
                        return yield* Effect.fail(
                            controller.error ?? owner.#failure ?? new SupervisorError(null, "closed"),
                        )
                    const wave = waves[index]!
                    yield* Effect.all(
                        wave.map((slot) => owner.#restartSlot(slot, parsed.waitForReady, timeoutMs)),
                        { concurrency: "unbounded" },
                    )
                    if (index < waves.length - 1 && parsed.delayBetweenMs > 0)
                        yield* owner.#waitRollingDelay(controller, parsed.delayBetweenMs)
                }
            }).pipe(
                Effect.ensuring(
                    Effect.sync(() => {
                        if (controller.delayTimer) clearTimeout(controller.delayTimer)
                        controller.delayTimer = undefined
                        controller.cancelDelay = undefined
                        if (owner.#rollingRestart === controller) owner.#rollingRestart = undefined
                    }),
                ),
            )
        })
    }

    #restartSlot(slot: ChildSlot, waitForReady: boolean, timeoutMs: number): Effect.Effect<void, SupervisorError> {
        return Effect.suspend(() => {
            if (this.#stopping || this.#failed || this.#resharding !== undefined)
                return Effect.fail(this.#failure ?? new SupervisorError(null, "closed"))
            const done = Deferred.makeUnsafe<void, SupervisorError>()
            const restart: ChildRestartState = {
                spawnedGeneration: undefined,
                waitForReady,
                done,
                timer: undefined,
            }
            this.#restartTimeouts.set(restart, timeoutMs)
            restart.timer = setTimeout(() => {
                restart.timer = undefined
                this.#timeoutIntentionalRestart(slot, restart)
            }, timeoutMs)
            slot.intentionalRestart = restart
            clearSlotLifecycleTimers(slot)
            if (slot.child) {
                slot.respawnOnExit = true
                this.#requestStop(slot)
            } else {
                slot.respawnOnExit = false
                this.#spawn(slot, restart)
                if (!this.#failed && slot.intentionalRestart === restart) restart.spawnedGeneration = slot.generation
            }
            return Deferred.await(done).pipe(
                Effect.onInterrupt(() =>
                    Effect.sync(() => {
                        if (restart.timer) clearTimeout(restart.timer)
                        restart.timer = undefined
                        if (slot.intentionalRestart === restart) slot.intentionalRestart = undefined
                    }),
                ),
            )
        })
    }

    #waitRollingDelay(controller: RollingRestartController, delayMs: number): Effect.Effect<void, SupervisorError> {
        return Effect.callback<void, SupervisorError>((resume) => {
            if (controller.cancelled || this.#stopping || this.#failed || this.#resharding !== undefined) {
                resume(Effect.fail(controller.error ?? this.#failure ?? new SupervisorError(null, "closed")))
                return
            }
            const timer = setTimeout(() => {
                controller.delayTimer = undefined
                controller.cancelDelay = undefined
                if (controller.cancelled || this.#stopping || this.#failed || this.#resharding !== undefined) {
                    resume(Effect.fail(controller.error ?? this.#failure ?? new SupervisorError(null, "closed")))
                    return
                }
                resume(Effect.void)
            }, delayMs)
            controller.delayTimer = timer
            controller.cancelDelay = (error) => {
                clearTimeout(timer)
                controller.delayTimer = undefined
                controller.cancelDelay = undefined
                resume(Effect.fail(error))
            }
            return Effect.sync(() => {
                clearTimeout(timer)
                if (controller.delayTimer === timer) {
                    controller.delayTimer = undefined
                    controller.cancelDelay = undefined
                }
            })
        })
    }

    #cancelAllRestarts(error: SupervisorError) {
        for (const slot of this.#slots) {
            slot.respawnOnExit = false
            const restart = slot.intentionalRestart
            if (!restart) continue
            if (restart.timer) clearTimeout(restart.timer)
            restart.timer = undefined
            slot.intentionalRestart = undefined
            Deferred.doneUnsafe(restart.done, Effect.fail(error))
        }
        const rolling = this.#rollingRestart
        if (rolling) {
            rolling.cancelled = true
            rolling.error = error
            rolling.cancelDelay?.(error)
        }
    }

    #completeIntentionalRestart(slot: ChildSlot) {
        const restart = slot.intentionalRestart
        if (!restart) return
        if (restart.timer) clearTimeout(restart.timer)
        restart.timer = undefined
        slot.intentionalRestart = undefined
        Deferred.doneUnsafe(restart.done, Effect.void)
    }

    #timeoutIntentionalRestart(slot: ChildSlot, restart: ChildRestartState) {
        if (slot.intentionalRestart !== restart) return
        if (restart.timer) clearTimeout(restart.timer)
        restart.timer = undefined
        slot.intentionalRestart = undefined
        const timedOutGeneration = restart.spawnedGeneration
        if (timedOutGeneration !== undefined && slot.generation === timedOutGeneration && slot.startupTimer) {
            clearTimeout(slot.startupTimer)
            slot.startupTimer = undefined
        }
        Deferred.doneUnsafe(restart.done, Effect.fail(new SupervisorError(slot.configuration.id, "startupTimeout")))
        // A replacement child that never finished configure (ready) cannot stay orphaned in "starting" with no timer.
        // Stop it so it exits or is force-terminated after shutdownTimeoutMs, then recovers under the restart policy
        if (
            !this.#stopping &&
            !this.#failed &&
            this.#resharding === undefined &&
            timedOutGeneration !== undefined &&
            slot.generation === timedOutGeneration &&
            slot.child !== undefined &&
            !slot.ready
        ) {
            this.#log({
                level: "warn",
                code: "supervisor.startupTimeout",
                message: `Replacement child ${slot.configuration.id} did not become ready before the restart deadline, so the supervisor stops it`,
                slot,
            })
            this.#requestStop(slot)
        }
    }

    #resetWatchdog(slot: ChildSlot, child: ChildProcess, generation: number) {
        clearSlotWatchdogTimer(slot)
        const watchdogMs = this.#configuration?.watchdogMs
        if (watchdogMs === undefined || this.#stopping || this.#failed) return
        slot.watchdogTimer = setTimeout(() => {
            slot.watchdogTimer = undefined
            if (
                this.#stopping ||
                this.#failed ||
                this.#resharding !== undefined ||
                slot.child !== child ||
                slot.generation !== generation ||
                slot.state !== "running"
            )
                return
            this.#log({
                level: "warn",
                code: "supervisor.watchdogTimeout",
                message: `Child ${slot.configuration.id} did not send diagnostics within ${watchdogMs} ms (watchdogMs), so the supervisor stops it for restart`,
                slot,
                fields: { watchdogMs, lastReceivedAt: slot.diagnostics?.receivedAt ?? null },
            })
            this.#requestStop(slot)
        }, watchdogMs)
    }

    /** Whether every child reported Connected. An automatic plan that is still counting has no children yet */
    #allConnected() {
        return this.#slots.length > 0 && this.#slots.every((slot) => slot.connectionState === "Connected")
    }

    #beginStart() {
        if (this.#state !== "idle") return
        this.#state = "starting"
        const automatic = this.#configuration!.automatic
        if (automatic) return this.#startCount(automatic)
        this.#spawnAll()
    }

    /** Read the recommended shard count in the background, for the first plan or, while resharding, a larger one */
    #startCount(automatic: AutomaticPlan) {
        this.#countSettled = false
        const configuration = this.#configuration!
        const counting = readSupervisorShardCount({
            automatic,
            native: this.#native,
            startupTimeoutMs: configuration.startupTimeoutMs,
            onExit: (exit) => this.#planned(exit, automatic.split),
        })
        const context = configuration.logger.context
        const sanitized = context ? omitRejectionScope(omitOwnedWorker(context)) : undefined
        const fiber = (sanitized ? Effect.runForkWith(sanitized) : Effect.runFork)(
            counting.pipe(
                Effect.updateContext((current: Context.Context<never>) => omitRejectionScope(omitOwnedWorker(current))),
            ),
        )
        if (!this.#countSettled) this.#counting = fiber
    }

    /**
     * Answer a child's 4011 (sharding required) closure under an automatic plan: Stop every child, then count the
     * communities again and start a larger plan once all have exited. Beyond the hourly limit the supervisor fails, as a
     * client with sharding "auto" ends. A second report during the move joins it
     */
    #reshard(slot: ChildSlot) {
        if (this.#resharding !== undefined) return
        const previousTotalShards = slot.configuration.assignment.totalShards
        const refused = admitReshard(this.#reshards, performance.now(), previousTotalShards)
        if (refused !== undefined) {
            this.#log({
                level: "error",
                code: "supervisor.resharded",
                message: `Fluxer closed a shard of child ${slot.configuration.id} with close code 4011 (sharding required), but the supervisor cannot move to a larger plan because ${refused}, so the supervisor shuts down`,
                slot,
                fields: { totalShards: previousTotalShards },
            })
            this.#fail(new SupervisorError(slot.configuration.id, "closed"))
            return
        }
        this.#resharding = { previousTotalShards, childId: slot.configuration.id }
        this.#coordination.onReshardStart()
        this.#ipc.onShutdownOrReshard()
        this.#cancelAllRestarts(new SupervisorError(null, "closed"))
        for (const current of this.#slots) {
            clearSlotLifecycleTimers(current)
            if (current.child) this.#requestStop(current)
            else current.state = "closed"
        }
        this.#continueReshard()
    }

    /** Count again once every child of the old plan has exited */
    #continueReshard() {
        if (this.#resharding === undefined || this.#counting || this.#slots.some((slot) => slot.child !== undefined))
            return
        this.#startCount(this.#configuration!.automatic!)
    }

    #spawnAll() {
        for (const slot of this.#slots) {
            this.#spawn(slot)
            if (this.#failed) break
        }
    }

    #planned(exit: Exit.Exit<number, unknown>, split: ProcessSplit) {
        this.#counting = undefined
        this.#countSettled = true
        if (this.#stopping || this.#failed) return this.#checkStopped()
        if (Exit.isFailure(exit)) {
            const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail")
            const cause = failure?._tag === "Fail" ? failure.error : Cause.squash(exit.cause)
            return this.#fail(new SupervisorError(null, "shardCount", { cause }))
        }
        const guilds = exit.value
        const resharding = this.#resharding
        this.#resharding = undefined
        const planned = buildPlannedSlots(guilds, split, resharding)
        this.#slots = planned.slots
        this.#log(planned.log)
        this.#spawnAll()
    }

    #spawn(slot: ChildSlot, replacementRestart?: ChildRestartState) {
        if (this.#stopping || this.#failed) return
        clearSlotDisconnectTimer(slot)
        slot.generation += 1
        slot.hello = false
        slot.ready = false
        slot.readyAt = undefined
        slot.connectionState = null
        slot.diagnostics = null
        slot.state = "starting"
        const generation = slot.generation
        const configuration = this.#configuration!
        const launched = forkSupervisorChild(configuration, slot, {
            onMessage: (child, message) => this.#message(slot, child, generation, message),
            onDisconnect: (child) => this.#disconnect(slot, child, generation),
            onError: (child, error) => this.#childError(slot, child, generation, error),
            onExit: (child, code, signal) => this.#exit(slot, child, generation, { code, signal }),
        })
        if (!launched.ok) {
            slot.state = "failed"
            this.#log({
                level: "error",
                code: "supervisor.spawnFailed",
                message: `Could not start child ${slot.configuration.id}`,
                slot,
                error: launched.error,
            })
            this.#fail(new SupervisorError(slot.configuration.id, "spawn", { cause: launched.error }))
            return
        }
        const child = launched.child
        this.#log({
            level: "info",
            code: "supervisor.spawn",
            message: `Started child ${slot.configuration.id}${typeof child.pid === "number" ? ` (pid ${child.pid})` : ""} for ${slot.configuration.assignment.shardIds.length === 1 ? "shard" : "shards"} ${slot.configuration.assignment.shardIds.join(", ")}`,
            slot,
            fields: { generation: slot.generation },
        })
        slot.child = child
        const restartTimeoutMs =
            replacementRestart === undefined ? undefined : this.#restartTimeouts.get(replacementRestart)
        const startupTimeoutMs =
            restartTimeoutMs === undefined
                ? configuration.startupTimeoutMs
                : Math.max(configuration.startupTimeoutMs, restartTimeoutMs)
        slot.startupTimer = setTimeout(() => {
            slot.startupTimer = undefined
            if (slot.child !== child || slot.generation !== generation || slot.ready) return
            if (replacementRestart !== undefined && slot.intentionalRestart === replacementRestart) {
                this.#timeoutIntentionalRestart(slot, replacementRestart)
                return
            }
            this.#log({
                level: "error",
                code: "supervisor.startupTimeout",
                message: `Child ${slot.configuration.id} did not become ready within ${startupTimeoutMs} ms (startupTimeoutMs), so the supervisor shuts down`,
                slot,
                fields: { startupTimeoutMs },
            })
            this.#fail(new SupervisorError(slot.configuration.id, "startupTimeout"))
        }, startupTimeoutMs)
    }

    #log(entry: CoordinatorLogEntry) {
        logSupervisorEvent(this.#configuration?.logger, entry)
    }

    #childError(slot: ChildSlot, child: ChildProcess, generation: number, error?: unknown) {
        if (slot.child !== child || slot.generation !== generation) return
        slot.state = "failed"
        this.#log({
            level: "error",
            code: "supervisor.spawnFailed",
            message: `Child ${slot.configuration.id} failed to start, or the supervisor could not send it a message`,
            slot,
            error,
        })
        this.#fail(new SupervisorError(slot.configuration.id, "spawn", { cause: error }))
        if (typeof child.pid !== "number") {
            if (slot.stopTimer) clearTimeout(slot.stopTimer)
            slot.stopTimer = undefined
            clearSlotDisconnectTimer(slot)
            slot.child = undefined
            this.#checkStopped()
            return
        }
        this.#requestStop(slot)
    }

    #disconnect(slot: ChildSlot, child: ChildProcess, generation: number) {
        if (slot.child !== child || slot.generation !== generation) return
        clearSlotWatchdogTimer(slot)
        slot.connectionState = null
        slot.diagnostics = null
        this.#refreshReadiness()
        this.#ipc.onChildClosed(slot, generation)
        if (this.#stopping || this.#failed || slot.disconnectTimer) return
        if (slot.startupTimer) clearTimeout(slot.startupTimer)
        slot.startupTimer = undefined
        this.#coordination.onChildDisconnected(slot, generation)
        // An intentionally restarting child already has stopTimer guarding its exit, so avoid failing the supervisor
        if (slot.respawnOnExit) return
        // A normal process exit closes IPC just before its exit event. Reuse the configured graceful deadline
        // before classifying a still-running current child as a terminal supervisor failure
        const shutdownTimeoutMs = this.#configuration!.shutdownTimeoutMs
        slot.disconnectTimer = setTimeout(() => {
            slot.disconnectTimer = undefined
            if (
                this.#stopping ||
                this.#failed ||
                slot.child !== child ||
                slot.generation !== generation ||
                child.exitCode !== null ||
                child.signalCode !== null
            )
                return
            // The observation window is the disconnected child's only graceful exit window. Do not give it a
            // second shutdown timeout after terminal coordination loss, while sibling children still receive
            // their normal graceful stop request
            this.#log({
                level: "error",
                code: "supervisor.terminated",
                message: `Child ${slot.configuration.id} lost its message channel to the supervisor and was still running ${shutdownTimeoutMs} ms later (shutdownTimeoutMs), so the supervisor shuts down and force-terminates it`,
                slot,
                fields: { shutdownTimeoutMs },
            })
            this.#fail(new SupervisorError(slot.configuration.id, "closed"))
            this.#requestStop(slot, true)
        }, shutdownTimeoutMs)
    }

    #message(slot: ChildSlot, child: ChildProcess, generation: number, message: unknown) {
        if (slot.child !== child || slot.generation !== generation || slot.disconnectTimer) return
        // Children that drain during a shutdown still share the account limits, so they never wait for an answer
        if (this.#coordination.handleAccountLimitMessage(slot, generation, message)) return
        if (this.#stopping || this.#failed) return
        if (!record(message) || typeof message.type !== "string")
            return this.#fail(new SupervisorError(slot.configuration.id, "protocol"))
        if ("generation" in message && message.generation !== generation) return
        if (
            this.#lifecycleMessage(slot, child, generation, message) ||
            this.#coordination.handleIdentifyMessage(slot, generation, message) ||
            this.#ipc.handleMessage(slot, generation, message) ||
            this.#endMessage(slot, message)
        )
            return
        this.#fail(new SupervisorError(slot.configuration.id, "protocol"))
    }

    /** Handle a child's hello, diagnostics, state or ready message. Returns false for any other message */
    #lifecycleMessage(
        slot: ChildSlot,
        child: ChildProcess,
        generation: number,
        message: Record<string, unknown>,
    ): boolean {
        if (message.type === "hello") {
            if (!hasExactKeys(message, ["type"]) || slot.hello) {
                this.#fail(new SupervisorError(slot.configuration.id, "protocol"))
                return true
            }
            slot.hello = true
            const { diagnosticsIntervalMs, shutdownTimeoutMs } = this.#configuration!
            this.#send(slot, {
                type: "assignment",
                generation,
                assignment: slot.configuration.assignment,
                diagnosticsIntervalMs,
                // A stopping child lets running work finish, keeping a reserve of shutdownTimeoutMs to close
                drainMs: Math.max(0, shutdownTimeoutMs - childCloseReserveMs),
            })
            // A new or restarted child starts with the account's running global pause
            const waitMs = this.#coordination.globalPauseRemainingMs()
            if (waitMs > 0) this.#send(slot, { type: "globalPause", generation, waitMs })
            return true
        }
        if (isDiagnosticsFrame(message) && slot.ready) {
            slot.diagnostics = Object.freeze({ receivedAt: Date.now(), client: deepFreeze(message.diagnostics) })
            this.#resetWatchdog(slot, child, generation)
            return true
        }
        if (isStateFrame(message) && slot.hello && !slot.ready) return true
        if (message.type === "ready" && hasExactKeys(message, ["type", "generation"]) && slot.hello && !slot.ready) {
            slot.ready = true
            slot.readyAt = performance.now()
            slot.state = "running"
            if (slot.startupTimer) clearTimeout(slot.startupTimer)
            slot.startupTimer = undefined
            this.#resetWatchdog(slot, child, generation)
            if (this.#slots.every((current) => current.ready)) {
                this.#state = "running"
                Deferred.doneUnsafe(this.#startup, Effect.void)
            }
            if (
                slot.intentionalRestart !== undefined &&
                slot.intentionalRestart.spawnedGeneration === generation &&
                !slot.intentionalRestart.waitForReady
            )
                this.#completeIntentionalRestart(slot)
            return true
        }
        if (isStateFrame(message) && slot.hello && slot.ready) {
            slot.connectionState = message.state
            this.#refreshReadiness()
            if (
                message.state === "Connected" &&
                slot.intentionalRestart !== undefined &&
                slot.intentionalRestart.spawnedGeneration === generation &&
                slot.intentionalRestart.waitForReady
            )
                this.#completeIntentionalRestart(slot)
            return true
        }
        return false
    }

    /** Handle a child's report that its client closed or failed. Returns false for any other message */
    #endMessage(slot: ChildSlot, message: Record<string, unknown>): boolean {
        const parsed = parseChildEndFrame(message, slot.hello)
        if (!parsed) return false
        if (parsed.kind === "protocolError") {
            this.#fail(new SupervisorError(slot.configuration.id, "protocol"))
            return true
        }
        // An explicit total is the application's plan, so its 4011 closure is an ordinary child failure
        if (parsed.kind === "failed" && parsed.reason === "sharding" && this.#configuration!.automatic) {
            this.#reshard(slot)
            return true
        }
        this.#requestStop(slot)
        return true
    }

    #refreshReadiness() {
        const ready = this.#allConnected()
        if (ready && !this.#readyObserved) {
            this.#readyObserved = true
            Deferred.doneUnsafe(this.#readiness, Effect.void)
        } else if (!ready && this.#readyObserved) {
            this.#readyObserved = false
            this.#readiness = Deferred.makeUnsafe<void, SupervisorError>()
        }
    }

    #send(slot: ChildSlot, message: object): boolean {
        return sendChildIpcMessage({
            slot,
            message,
            stopping: this.#stopping,
            failed: this.#failed,
            onDisconnected: () => this.#fail(new SupervisorError(slot.configuration.id, "spawn")),
            onChildError: (child, error) => this.#childError(slot, child, slot.generation, error),
        })
    }

    #exit(
        slot: ChildSlot,
        child: ChildProcess,
        generation: number,
        outcome: { readonly code?: number | null; readonly signal?: NodeJS.Signals | null } = {},
    ) {
        if (slot.child !== child || slot.generation !== generation) return
        const code = outcome.code ?? null
        const signal = outcome.signal ?? null
        const expected = this.#stopping || slot.state === "stopping"
        this.#log({
            level: expected ? "info" : "warn",
            code: "supervisor.exit",
            message: `Child ${slot.configuration.id} exited${signal === null ? ` with code ${code ?? "unknown"}` : ` after signal ${signal}`}${expected ? "" : " unexpectedly"}`,
            slot,
            fields: { exitCode: code, signal },
        })
        slot.child = undefined
        slot.connectionState = null
        slot.diagnostics = null
        this.#refreshReadiness()
        clearSlotExitTimers(slot)
        this.#coordination.onChildExited(slot, generation)
        this.#ipc.onChildClosed(slot, generation)
        if (this.#stopping || this.#failed) {
            slot.respawnOnExit = false
            slot.state = this.#failed ? "failed" : "closed"
            this.#checkStopped()
            return
        }
        if (this.#resharding !== undefined) {
            slot.respawnOnExit = false
            slot.state = "closed"
            return this.#continueReshard()
        }
        if (slot.respawnOnExit) {
            slot.respawnOnExit = false
            const restart = slot.intentionalRestart
            this.#spawn(slot, restart)
            if (!this.#failed && restart !== undefined && slot.intentionalRestart === restart)
                restart.spawnedGeneration = slot.generation
            this.#coordination.scheduleGrant()
            return
        }
        const pendingRestart =
            slot.intentionalRestart?.spawnedGeneration === generation ? slot.intentionalRestart : undefined
        const decision = evaluateRestart(slot, this.#configuration!.restart, performance.now())
        if (decision.kind === "disabled") {
            slot.state = "failed"
            this.#log({
                level: "error",
                code: "supervisor.crash",
                message: `Child ${slot.configuration.id} stopped unexpectedly, and the supervisor option restart is false, so the supervisor shuts down`,
                slot,
                fields: { exitCode: code, signal },
            })
            this.#fail(new SupervisorError(slot.configuration.id, "closed"))
            return
        }
        if (decision.kind === "limitReached") {
            slot.state = "failed"
            this.#log({
                level: "error",
                code: "supervisor.crash",
                message: `Child ${slot.configuration.id} stopped again after using all ${decision.maxAttempts} restarts (restart.maxAttempts), so the supervisor shuts down`,
                slot,
                fields: { exitCode: code, signal, restarts: decision.restarts },
            })
            this.#fail(new SupervisorError(slot.configuration.id, "restartLimit"))
            return
        }
        if (pendingRestart !== undefined && slot.intentionalRestart === pendingRestart) {
            if (pendingRestart.timer) clearTimeout(pendingRestart.timer)
            pendingRestart.timer = undefined
            slot.intentionalRestart = undefined
            Deferred.doneUnsafe(pendingRestart.done, Effect.fail(new SupervisorError(slot.configuration.id, "closed")))
        }
        slot.state = "restarting"
        this.#log({
            level: "warn",
            code: "supervisor.restart",
            message: `Restarting child ${slot.configuration.id} in ${decision.delayMs} ms (restart ${decision.restarts} of ${decision.maxAttempts}${decision.budgetReset ? ", count reset after a healthy run" : ""})`,
            slot,
            fields: { restarts: decision.restarts, delayMs: decision.delayMs, budgetReset: decision.budgetReset },
        })
        slot.restartTimer = setTimeout(() => {
            slot.restartTimer = undefined
            this.#spawn(slot)
        }, decision.delayMs)
        this.#coordination.scheduleGrant()
    }

    #requestStop(slot: ChildSlot, force = false) {
        const shutdownTimeoutMs = this.#configuration!.shutdownTimeoutMs
        stopChildProcess({
            slot,
            force,
            shutdownTimeoutMs,
            sendShutdown: (generation) => this.#send(slot, { type: "shutdown", generation }),
            onForceTerminate: () =>
                this.#log({
                    level: "warn",
                    code: "supervisor.terminated",
                    message: `Child ${slot.configuration.id} did not exit within ${shutdownTimeoutMs} ms (shutdownTimeoutMs) of the stop request, so the supervisor force-terminates it`,
                    slot,
                    fields: { shutdownTimeoutMs },
                }),
            onKillError: (child, generation, error) => this.#childError(slot, child, generation, error),
        })
    }

    #fail(error: SupervisorError) {
        if (this.#failed) return
        this.#failed = true
        this.#state = "failed"
        this.#failure = error
        this.#beginShutdown()
    }

    #beginShutdown() {
        if (this.#stopping) return
        this.#stopping = true
        if (!this.#failed) this.#state = "stopping"
        this.#coordination.onShutdownStart()
        this.#ipc.onShutdownOrReshard()
        this.#cancelAllRestarts(this.#failure ?? new SupervisorError(null, "closed"))
        // The count's own cleanup closes its transient client, and #planned then completes the shutdown
        if (this.#counting) Effect.runFork(Fiber.interrupt(this.#counting))
        for (const slot of this.#slots) {
            clearSlotLifecycleTimers(slot)
            clearSlotDisconnectTimer(slot)
            if (slot.child) this.#requestStop(slot)
            else {
                slot.state = this.#failed ? "failed" : "closed"
                slot.connectionState = null
            }
        }
        this.#checkStopped()
    }

    #checkStopped() {
        if (this.#counting || this.#slots.some((slot) => slot.child !== undefined)) return
        this.#coordination.clearOutstanding()
        if (this.#failed) {
            Deferred.doneUnsafe(this.#startup, Effect.fail(this.#failure!))
            Deferred.doneUnsafe(this.#terminal, Effect.fail(this.#failure!))
            Deferred.doneUnsafe(this.#readiness, Effect.fail(this.#failure!))
        } else {
            this.#state = "closed"
            Deferred.doneUnsafe(this.#startup, Effect.fail(new SupervisorError(null, "closed")))
            Deferred.doneUnsafe(this.#terminal, Effect.void)
            Deferred.doneUnsafe(this.#readiness, Effect.fail(new SupervisorError(null, "closed")))
        }
        // Report duplicate records that no later record announced, as the logging options promise for shutdown
        this.#configuration?.logger.flush()
        this.#configuration = undefined
        this.#coordinatorContext = undefined
        Deferred.doneUnsafe(this.#stopped, Effect.void)
    }
}

export function createSupervisor(
    options: SupervisorOptions,
    native = false,
): Effect.Effect<SupervisorOwner, ConfigurationError> {
    return suspendMarked(() => supervisorSettings(options, native)).pipe(
        Effect.tap((configuration) =>
            Effect.withFiber((fiber) => {
                if (native)
                    configuration.logger.context = omitRejectionScope(
                        omitOwnedWorker(Context.omit(Scope.Scope)(fiber.context)),
                    )
                return Effect.void
            }),
        ),
        Effect.map((configuration) => new SupervisorOwner(configuration, native)),
    )
}

/** Minimal client handle driven by the unified supervised child lifecycle */
export interface SupervisedChildClientHandle {
    readonly state: ConnectionState
    readonly rawClient: object
    readonly diagnostics: () => ClientDiagnostics
    readonly run: () => Effect.Effect<void, ConnectError | CancelledError | ConfigurationError>
    readonly shutdown: (drainMs?: number) => Effect.Effect<void>
}

/** Adapter hooks connecting either the default or native supervisor child API to `runSupervisedChild` */
export interface SupervisedChildLifecycleAdapter<
    Options extends object,
    Configure extends (context: never) => unknown,
    C extends SupervisedChildClientHandle,
    E,
    R,
> {
    readonly native: boolean
    readonly openBridge: () => Effect.Effect<ChildBridge, SupervisorChildError>
    readonly createClient: (
        settings: ChildSettings<Options, Configure>,
        assigned: SupervisorAssignment,
        bridge: ChildBridge,
    ) => Effect.Effect<C, ConfigurationError, Scope.Scope | R>
    readonly prepareScope?: (client: C, bridge: ChildBridge) => Effect.Effect<void, never, Scope.Scope>
    readonly observeState: (client: C, bridge: ChildBridge) => Effect.Effect<void, never, Scope.Scope>
    readonly configure: (
        settings: ChildSettings<Options, Configure>,
        client: C,
        assigned: SupervisorAssignment,
        bridge: ChildBridge,
    ) => Effect.Effect<unknown, E, Scope.Scope | R>
}

/** Whether a child ended because of an error of its own, rather than a lost parent or a move to a larger shard plan */
function crashedChild(cause: Cause.Cause<unknown>): boolean {
    if (Cause.hasInterruptsOnly(cause)) return false
    const failure = cause.reasons.find((reason) => reason._tag === "Fail")
    return (
        failure?._tag !== "Fail" ||
        (!(failure.error instanceof SupervisorChildError) && childFailureReason(failure.error) !== "sharding")
    )
}

/**
 * Shared supervised child lifecycle executed by both default and native `supervisor.child.run`:
 * Read options, open bridge, await assignment or stop, create client, configure, signal ready, run client until stop
 * or failure, and run deterministic scoped cleanup
 */
export function runSupervisedChild<
    Options extends object,
    Configure extends (context: never) => unknown,
    C extends SupervisedChildClientHandle,
    E,
    R,
>(
    options: Parameters<typeof readChildOptions<Options, Configure>>[0],
    adapter: SupervisedChildLifecycleAdapter<Options, Configure, C, E, R>,
): Effect.Effect<
    void,
    ConfigurationError | ConnectError | CancelledError | SupervisorChildError | E,
    Exclude<R, Scope.Scope>
> {
    return readInput(() => readChildOptions<Options, Configure>(options, adapter.native)).pipe(
        Effect.flatMap((settings) => {
            if (settings instanceof ConfigurationError) return Effect.fail(settings)
            const body = Effect.gen(function* () {
                const bridge = yield* adapter.openBridge()
                yield* Effect.addFinalizer(() => Effect.sync(() => bridge.close()))
                const initial = yield* Effect.raceFirst(
                    bridge
                        .waitForAssignment()
                        .pipe(Effect.map((assignment) => ({ kind: "assignment" as const, assignment }))),
                    bridge.waitForStop().pipe(Effect.map(() => ({ kind: "stop" as const }))),
                )
                if (initial.kind === "stop") return
                const assigned = initial.assignment
                const created = yield* Effect.exit(adapter.createClient(settings, assigned, bridge))
                if (Exit.isFailure(created)) {
                    const failure = created.cause.reasons.find((reason) => reason._tag === "Fail")
                    if (failure?._tag === "Fail" && failure.error instanceof ConfigurationError)
                        bridge.failed("configure")
                    return yield* Effect.failCause(created.cause)
                }
                const client = created.value
                const services = clientServices(client.rawClient)
                if (services) bridge.setSecretReader?.(() => services.logging.secrets)
                if (services && services.logging.crashFile !== false) {
                    const forget = rememberForCrash(services.logging)
                    yield* Effect.addFinalizer((exit) =>
                        Effect.sync(() => {
                            if (Exit.isFailure(exit) && crashedChild(exit.cause))
                                saveCrash(Cause.squash(exit.cause), "supervised child", services.logging)
                        }).pipe(
                            // allow-silent: A failure whose own fields throw when read saves no file, and the child still
                            // ends with it
                            Effect.catchCause(() => Effect.void),
                            Effect.andThen(Effect.sync(forget)),
                        ),
                    )
                }
                if (adapter.prepareScope) yield* adapter.prepareScope(client, bridge)
                yield* adapter.observeState(client, bridge)
                const configureExits: Exit.Exit<unknown, E>[] = []
                let stoppedDuringConfiguration = false
                const configured = yield* Effect.exit(
                    Effect.raceFirst(
                        adapter.configure(settings, client, assigned, bridge).pipe(
                            Effect.onExit((exit) =>
                                Effect.sync(() => {
                                    configureExits.push(exit)
                                }),
                            ),
                            Effect.as("configured" as const),
                        ),
                        bridge.waitForStop().pipe(
                            Effect.tap(() =>
                                Effect.sync(() => {
                                    stoppedDuringConfiguration = true
                                }),
                            ),
                            Effect.as("stop" as const),
                        ),
                    ).pipe(
                        // raceFirst awaits the interrupted configure branch but discards its finalizer defects
                        // A cooperative stop remains an IPC success, while the child retains local cleanup defects
                        Effect.onExit((outcome) => {
                            const missing = configureExits.flatMap((exit) =>
                                Exit.isFailure(exit)
                                    ? exit.cause.reasons.filter(
                                          (reason) =>
                                              reason._tag !== "Interrupt" &&
                                              (!Exit.isFailure(outcome) || !holdsReason(outcome.cause, reason)),
                                      )
                                    : [],
                            )
                            return missing.length ? Effect.failCause(Cause.fromReasons(missing)) : Effect.void
                        }),
                    ),
                )
                if (Exit.isFailure(configured)) {
                    if (!stoppedDuringConfiguration) bridge.failed("configure")
                    return yield* Effect.failCause(configured.cause)
                }
                if (configured.value === "stop") return
                bridge.ready()
                bridge.state(client.state)
                bridge.reportDiagnostics?.(() => client.diagnostics())
                let stopping = false
                const outcome = yield* Effect.exit(
                    Effect.raceFirst(
                        client.run().pipe(
                            // A stop before READY cancels startup, so run fails with ClientClosedError.
                            // The stop branch then finishes the drain and decides the outcome
                            Effect.catchIf(
                                (error) => stopping && error._tag === "ClientClosedError",
                                () => Effect.never,
                            ),
                            Effect.as("client" as const),
                        ),
                        bridge.waitForStop().pipe(
                            // Begin the drain before raceFirst interrupts run and its zero-drain finalizer
                            Effect.flatMap(() => {
                                stopping = true
                                return client.shutdown((bridge.drainMs ?? 0) > 0 ? bridge.drainMs : undefined)
                            }),
                            Effect.as("stop" as const),
                        ),
                    ),
                )
                if (Exit.isFailure(outcome)) {
                    const failure = outcome.cause.reasons.find((reason) => reason._tag === "Fail")
                    if (failure?._tag !== "Fail") bridge.failed("client")
                    else if (!(failure.error instanceof SupervisorChildError))
                        bridge.failed(childFailureReason(failure.error))
                    return yield* Effect.failCause(outcome.cause)
                }
            })
            if (adapter.native) return Effect.scoped(body)
            // Default child.run exposes typed failures as Failure entries beside cleanup Defects inside SdkDefect.reasons
            return Effect.uninterruptibleMask((restore) =>
                Effect.gen(function* () {
                    const scope = yield* Scope.make()
                    const bodyExit = yield* Effect.exit(restore(body.pipe(Scope.provide(scope))))
                    const closeExit = yield* Effect.exit(Scope.close(scope, bodyExit))
                    if (Exit.isFailure(bodyExit) && Exit.isFailure(closeExit))
                        return yield* Effect.failCause(Cause.combine(bodyExit.cause, closeExit.cause))
                    if (Exit.isFailure(bodyExit)) return yield* Effect.failCause(bodyExit.cause)
                    if (Exit.isFailure(closeExit)) return yield* Effect.failCause(closeExit.cause)
                }),
            )
        }),
    ) as Effect.Effect<
        void,
        ConfigurationError | ConnectError | CancelledError | SupervisorChildError | E,
        Exclude<R, Scope.Scope>
    >
}
