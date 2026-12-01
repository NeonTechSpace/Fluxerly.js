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
import type * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import type { ConfigurationError } from "#sdk/errors"
import { omitOwnedWorker } from "#sdk/internal/client/ownership"
import { record } from "#sdk/internal/decode/primitives"
import { suspendMarked } from "#sdk/internal/defects"
import { omitRejectionScope } from "#sdk/internal/rejection-scope"
import { admitReshard } from "#sdk/internal/sharding"
import { SupervisorError, type SupervisorOptions, type SupervisorState, type SupervisorStatus } from "#sdk/supervisor"
import {
    buildPlannedSlots,
    childSlot,
    countSupervisorGuilds,
    supervisorStatusSnapshot,
    type AutomaticPlan,
    type ChildSlot,
    type ProcessSplit,
} from "./supervisor/assignments.js"
import { SupervisorCoordinator, type CoordinatorLogEntry } from "./supervisor/coordination.js"
import { supervisorSettings, type SupervisorConfiguration } from "./supervisor/options.js"
import {
    clearSlotDisconnectTimer,
    clearSlotExitTimers,
    clearSlotLifecycleTimers,
    evaluateRestart,
    forkSupervisorChild,
    logSupervisorEvent,
    sendChildIpcMessage,
    stopChildProcess,
} from "./supervisor/process.js"
import {
    childCloseReserveMs,
    deepFreeze,
    hasExactKeys,
    isDiagnosticsFrame,
    isStateFrame,
    parseChildEndFrame,
} from "./supervisor/protocol.js"

export { supervisorOptionError } from "./supervisor/options.js"
export { maximumForwardedLineLength } from "./supervisor/output.js"
export { ChildBridge, childClientOptions, readChildOptions, type ChildSettings } from "./supervisor/child-bridge.js"
export { childFailureReason } from "./supervisor/protocol.js"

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
    readonly #native: boolean
    readonly #startup = Deferred.makeUnsafe<void, SupervisorError>()
    readonly #terminal = Deferred.makeUnsafe<void, SupervisorError>()
    readonly #stopped = Deferred.makeUnsafe<void>()
    #readiness = Deferred.makeUnsafe<void, SupervisorError>()
    #readyObserved = false
    #configuration: SupervisorConfiguration | undefined
    #state: SupervisorState = "idle"
    #stopping = false
    #failed = false
    #failure: SupervisorError | undefined
    readonly #coordination: SupervisorCoordinator

    constructor(configuration: SupervisorConfiguration, native = false) {
        this.#configuration = configuration
        this.#native = native
        this.#slots = configuration.children.map(childSlot)
        this.#coordination = new SupervisorCoordinator({
            isStoppingOrFailed: () => this.#stopping || this.#failed,
            isResharding: () => this.#resharding !== undefined,
            minimumSpacingMs: () => this.#configuration!.minimumSpacingMs,
            coordinator: () => this.#configuration!.coordinator,
            slots: () => this.#slots,
            send: (slot, message) => this.#send(slot, message),
            fail: (error) => this.#fail(error),
            requestStop: (slot) => this.#requestStop(slot),
            log: (entry) => this.#log(entry),
        })
    }

    start(): Effect.Effect<void, SupervisorError> {
        const owner = this
        return Effect.uninterruptibleMask((restore) =>
            Effect.suspend(() => {
                if (owner.#state === "closed" || owner.#state === "failed" || owner.#state === "stopping")
                    return Effect.fail(new SupervisorError(null, "closed"))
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

    /** Count the communities in the background, for the first plan or, while resharding, a larger one */
    #startCount(automatic: AutomaticPlan) {
        this.#countSettled = false
        const configuration = this.#configuration!
        const counting = countSupervisorGuilds({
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

    #spawn(slot: ChildSlot) {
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
        const startupTimeoutMs = configuration.startupTimeoutMs
        slot.startupTimer = setTimeout(() => {
            if (slot.child !== child || slot.generation !== generation || slot.ready) return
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
        slot.connectionState = null
        slot.diagnostics = null
        this.#refreshReadiness()
        if (this.#stopping || this.#failed || slot.disconnectTimer) return
        if (slot.startupTimer) clearTimeout(slot.startupTimer)
        slot.startupTimer = undefined
        this.#coordination.onChildDisconnected(slot, generation)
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
            this.#lifecycleMessage(slot, generation, message) ||
            this.#coordination.handleIdentifyMessage(slot, generation, message) ||
            this.#endMessage(slot, message)
        )
            return
        this.#fail(new SupervisorError(slot.configuration.id, "protocol"))
    }

    /** Handle a child's hello, diagnostics, state or ready message. Returns false for any other message */
    #lifecycleMessage(slot: ChildSlot, generation: number, message: Record<string, unknown>): boolean {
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
            return true
        }
        if (isStateFrame(message) && slot.hello && !slot.ready) return true
        if (message.type === "ready" && hasExactKeys(message, ["type", "generation"]) && slot.hello && !slot.ready) {
            slot.ready = true
            slot.readyAt = performance.now()
            slot.state = "running"
            if (slot.startupTimer) clearTimeout(slot.startupTimer)
            slot.startupTimer = undefined
            if (this.#slots.every((current) => current.ready)) {
                this.#state = "running"
                Deferred.doneUnsafe(this.#startup, Effect.void)
            }
            return true
        }
        if (isStateFrame(message) && slot.hello && slot.ready) {
            slot.connectionState = message.state
            this.#refreshReadiness()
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
        if (this.#stopping || this.#failed) {
            slot.state = this.#failed ? "failed" : "closed"
            this.#checkStopped()
            return
        }
        if (this.#resharding !== undefined) {
            slot.state = "closed"
            return this.#continueReshard()
        }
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
                if (native) configuration.logger.context = omitRejectionScope(omitOwnedWorker(fiber.context))
                return Effect.void
            }),
        ),
        Effect.map((configuration) => new SupervisorOwner(configuration, native)),
    )
}
