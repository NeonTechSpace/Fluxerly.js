/**
 * Supervisor child process mechanics: Forking with output-drain exit settlement, safe IPC sends and restart backoff
 * evaluation
 */
import { fork, type ChildProcess } from "node:child_process"
import type { ClientLogger } from "#sdk/internal/logging"
import type { ChildSlot } from "./assignments.js"
import type { CoordinatorLogEntry } from "./coordination.js"
import type { RestartConfiguration, SupervisorConfiguration } from "./options.js"
import { forwardLines, outputDrainGraceMs } from "./output.js"

/** Write one structured supervisor log record, attaching the child's ID and shards when a slot is named */
export function logSupervisorEvent(logger: ClientLogger | undefined, entry: CoordinatorLogEntry) {
    logger?.log({
        level: entry.level,
        category: "supervisor",
        code: entry.code,
        message: entry.message,
        ...(entry.error === undefined ? {} : { error: entry.error }),
        ...(entry.origin === undefined ? {} : { origin: entry.origin }),
        fields: {
            ...(entry.slot === undefined
                ? {}
                : {
                      child: entry.slot.configuration.id,
                      shards: entry.slot.configuration.assignment.shardIds.join(","),
                  }),
            ...entry.fields,
        },
    })
}

export interface ChildProcessCallbacks {
    readonly onMessage: (child: ChildProcess, message: unknown) => void
    readonly onDisconnect: (child: ChildProcess) => void
    readonly onError: (child: ChildProcess, error: unknown) => void
    readonly onExit: (child: ChildProcess, code: number | null, signal: NodeJS.Signals | null) => void
}

/**
 * Fork one child process, wire prefixed output forwarding when enabled and attach IPC and exit handlers.
 * Exit is delivered after forwarded output drains or after outputDrainGraceMs, and the error listener stays attached
 * so repeated child errors never become unhandled
 */
export function forkSupervisorChild(
    configuration: SupervisorConfiguration,
    slot: ChildSlot,
    callbacks: ChildProcessCallbacks,
): { readonly ok: true; readonly child: ChildProcess } | { readonly ok: false; readonly error: unknown } {
    const output = configuration.childOutput
    const stdio = output === "prefix" ? "pipe" : output
    // Prefixed children write into pipes, so they always log JSON without color. The supervisor reads each record
    // and prints it in the format of the parent stream it goes to. Explicit environment values still win
    const inherited = output === "prefix" ? { FLUXERLY_LOG_FORMAT: "json", FLUXERLY_LOG_COLOR: "0" } : {}
    let child: ChildProcess
    try {
        child = fork(configuration.entry, [...configuration.args], {
            env: { ...inherited, ...Object.fromEntries(configuration.environment) },
            execArgv: [...configuration.execArgv],
            stdio: ["ignore", stdio, stdio, "ipc"],
            windowsHide: true,
        } as unknown as Parameters<typeof fork>[2])
    } catch (error) {
        return { ok: false, error }
    }
    // Exit is handled after forwarded output has drained, so a crash stack trace printed just before exit is kept.
    // A grandchild holding a pipe open cannot delay exit handling beyond a bounded grace period
    let openStreams = output === "prefix" ? 2 : 0
    let exited: [number | null, NodeJS.Signals | null] | undefined
    let grace: ReturnType<typeof setTimeout> | undefined
    const stopForwarders: Array<() => void> = []
    const settle = (force = false) => {
        if (!exited || (openStreams > 0 && !force)) return
        const [code, signal] = exited
        exited = undefined
        if (grace) clearTimeout(grace)
        if (force) for (const stop of stopForwarders) stop()
        callbacks.onExit(child, code, signal)
    }
    if (output === "prefix") {
        const drained = () => {
            openStreams -= 1
            settle()
        }
        const logger = configuration.logger
        stopForwarders.push(
            forwardLines({
                stream: child.stdout,
                target: process.stdout,
                name: "stdout",
                configuration: slot.configuration,
                logger,
                done: drained,
            }),
            forwardLines({
                stream: child.stderr,
                target: process.stderr,
                name: "stderr",
                configuration: slot.configuration,
                logger,
                done: drained,
            }),
        )
    }
    let childErrored = false
    const onMessage = (message: unknown) => callbacks.onMessage(child, message)
    child.on("message", onMessage)
    child.once("disconnect", () => callbacks.onDisconnect(child))
    child.on("error", (error) => {
        if (childErrored) return
        childErrored = true
        callbacks.onError(child, error)
    })
    child.once("exit", (code, signal) => {
        child.off?.("message", onMessage)
        exited = [code, signal]
        if (openStreams > 0) grace = setTimeout(() => settle(true), outputDrainGraceMs)
        settle()
    })
    return { ok: true, child }
}

export type RestartDecision =
    | { readonly kind: "disabled" }
    | { readonly kind: "limitReached"; readonly maxAttempts: number; readonly restarts: number }
    | {
          readonly kind: "restart"
          readonly restarts: number
          readonly maxAttempts: number
          readonly delayMs: number
          readonly budgetReset: boolean
      }

/** Decide whether an unexpected exit fails the supervisor or schedules a backed-off restart, updating slot.restarts */
export function evaluateRestart(
    slot: ChildSlot,
    restart: RestartConfiguration | undefined,
    now: number,
): RestartDecision {
    if (!restart) return { kind: "disabled" }
    // Only consecutive crashes count: A child that ran long enough after readiness failed on its own, not in a loop
    const budgetReset = slot.restarts > 0 && slot.readyAt !== undefined && now - slot.readyAt >= restart.healthyResetMs
    if (budgetReset) slot.restarts = 0
    if (slot.restarts >= restart.maxAttempts)
        return { kind: "limitReached", maxAttempts: restart.maxAttempts, restarts: slot.restarts }
    slot.restarts += 1
    const delayMs = Math.min(restart.maxDelayMs, restart.minDelayMs * 2 ** (slot.restarts - 1))
    return { kind: "restart", restarts: slot.restarts, maxAttempts: restart.maxAttempts, delayMs, budgetReset }
}

/** Clear any active stale-diagnostics watchdog timer on a child slot */
export function clearSlotWatchdogTimer(slot: ChildSlot) {
    if (slot.watchdogTimer) clearTimeout(slot.watchdogTimer)
    slot.watchdogTimer = undefined
}

/** Clear any active lifecycle timers belonging to one child slot */
export function clearSlotLifecycleTimers(slot: ChildSlot) {
    if (slot.restartTimer) clearTimeout(slot.restartTimer)
    slot.restartTimer = undefined
    if (slot.startupTimer) clearTimeout(slot.startupTimer)
    slot.startupTimer = undefined
    clearSlotWatchdogTimer(slot)
}

/** Clear any active disconnect observation timer on a child slot */
export function clearSlotDisconnectTimer(slot: ChildSlot) {
    if (slot.disconnectTimer) clearTimeout(slot.disconnectTimer)
    slot.disconnectTimer = undefined
}

/** Clear all active timers on a child slot after its exit is observed */
export function clearSlotExitTimers(slot: ChildSlot) {
    if (slot.startupTimer) clearTimeout(slot.startupTimer)
    slot.startupTimer = undefined
    if (slot.stopTimer) clearTimeout(slot.stopTimer)
    slot.stopTimer = undefined
    clearSlotWatchdogTimer(slot)
    clearSlotDisconnectTimer(slot)
}

export interface SendChildOptions {
    readonly slot: ChildSlot
    readonly message: object
    readonly stopping: boolean
    readonly failed: boolean
    readonly onDisconnected: () => void
    readonly onChildError: (child: ChildProcess, error: unknown) => void
}

/** Send one IPC message to an active child, tolerating shutdown races and EPIPE during child exit */
export function sendChildIpcMessage(options: SendChildOptions): boolean {
    const { slot, message, stopping, failed, onDisconnected, onChildError } = options
    const child = slot.child
    if (!child || !child.connected) {
        // Parent-initiated shutdown remains successful when a child has already lost IPC. The owned process
        // still follows the normal stop deadline and verified-exit path
        if (!stopping && !failed && !slot.disconnectTimer) onDisconnected()
        return false
    }
    try {
        child.send(message, undefined, undefined, (error) => {
            // A child exiting on its own can fail a stop request with EPIPE before IPC reports the disconnect.
            // The stop deadline and verified exit still complete a shutdown or the stop of one child, so a failed
            // send cannot fail either
            if (error && slot.child === child && !stopping && slot.state !== "stopping" && !slot.disconnectTimer)
                onChildError(child, error)
        })
        return true
    } catch (error) {
        if ((stopping && !child.connected) || slot.disconnectTimer) return false
        onChildError(child, error)
        return false
    }
}

/**
 * Send one application IPC frame to an active child without failing the supervisor if the child disconnects or exits
 * while the send is in flight. Invokes onFailure whenever delivery cannot complete
 */
export function sendOptionalChildIpcMessage(slot: ChildSlot, message: object, onFailure: () => void): boolean {
    const child = slot.child
    if (!child || !child.connected) {
        onFailure()
        return false
    }
    try {
        child.send(message, undefined, undefined, (error) => {
            if (error) onFailure()
        })
        return true
    } catch {
        // allow-silent: Application IPC send failures settle only the affected IPC request via onFailure
        onFailure()
        return false
    }
}

export interface StopChildOptions {
    readonly slot: ChildSlot
    readonly force: boolean
    readonly shutdownTimeoutMs: number
    readonly sendShutdown: (generation: number) => void
    readonly onForceTerminate: () => void
    readonly onKillError: (child: ChildProcess, generation: number, error: unknown) => void
}

/** Request graceful shutdown of a child process or force-terminate it with SIGKILL after shutdownTimeoutMs */
export function stopChildProcess(options: StopChildOptions) {
    const { slot, force, shutdownTimeoutMs, sendShutdown, onForceTerminate, onKillError } = options
    clearSlotWatchdogTimer(slot)
    const child = slot.child
    if (!child) return
    if (force) {
        if (slot.stopTimer) clearTimeout(slot.stopTimer)
        slot.stopTimer = undefined
        slot.state = "stopping"
        try {
            // The disconnected child has already consumed its configured observation window
            child.kill("SIGKILL")
        } catch (error) {
            onKillError(child, slot.generation, error)
        }
        return
    }
    if (slot.stopTimer) return
    slot.state = "stopping"
    const generation = slot.generation
    slot.stopTimer = setTimeout(() => {
        if (slot.child !== child || slot.generation !== generation) return
        onForceTerminate()
        try {
            // Only this exact ChildProcess is force-terminated. Completion still waits for its exit event
            child.kill("SIGKILL")
        } catch (error) {
            onKillError(child, generation, error)
        }
    }, shutdownTimeoutMs)
    sendShutdown(generation)
}
