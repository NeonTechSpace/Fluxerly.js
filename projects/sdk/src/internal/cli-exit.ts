/**
 * Stops the `fluxerly` subcommands that run bot code or launch a command: Handles Ctrl+C and termination signals,
 * bounds waits on code that may never finish and ends a process that a bot file keeps open
 */

import { constants } from "node:os"
import { clearTimeout, setTimeout } from "node:timers"
import { setTimeout as sleep } from "node:timers/promises"

export type StopSignal = "SIGINT" | "SIGTERM" | "SIGHUP"

/** How long a subcommand waits for bot code to finish, the same as the runner's default drain */
export const stopGraceMs = 5_000

/** How long a stop may take before the subcommand says what it waits for */
export const slowStopNoticeMs = 1_000

// The terminal sends Ctrl+C to its whole process group, and npm forwards its own copy to the command it runs, so one
// key press can arrive twice
const repeatedSignalMs = 500

/** Call stop for the first signal and force for a later key press, until the returned function removes the handlers */
export function onStopSignals(
    signals: readonly StopSignal[],
    { stop, force }: { readonly stop: (signal: StopSignal) => void; readonly force: (signal: StopSignal) => void },
): () => void {
    let stoppedAt: number | undefined
    const onSignal = (signal: NodeJS.Signals) => {
        if (stoppedAt === undefined) {
            stoppedAt = performance.now()
            stop(signal as StopSignal)
        } else if (performance.now() - stoppedAt >= repeatedSignalMs) force(signal as StopSignal)
    }
    for (const signal of signals) process.on(signal, onSignal)
    return () => {
        for (const signal of signals) process.off(signal, onSignal)
    }
}

/**
 * End this process as the signal itself would have, so a shell sees the conventional status and stops a surrounding
 * loop. Remove the handlers from onStopSignals first
 */
export function endWithSignal(signal: StopSignal): never {
    // Windows reports no signal status. The first process of a container also ignores a signal it does not handle
    if (process.platform !== "win32") process.kill(process.pid, signal)
    process.exit(128 + constants.signals[signal])
}

/** Resolve true when the work settles within the time limit, and false when the limit comes first */
export async function settlesWithin(work: Promise<unknown>, limitMs: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined
    // The timer stays referenced, because a promise that never settles does not keep the process running
    const limit = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), limitMs)
    })
    const settled = work.then(
        () => true,
        // allow-silent: The caller only bounds the wait and reports a failure of the work itself where it matters
        () => true,
    )
    try {
        return await Promise.race([settled, limit])
    } finally {
        clearTimeout(timer)
    }
}

async function outputWritten(): Promise<void> {
    for (const stream of [process.stdout, process.stderr])
        while (stream.writableLength > 0 && !stream.destroyed) await sleep(10)
}

/**
 * Let the process end by itself after a subcommand that ran a bot file, which keeps unfinished work of the bot intact.
 * A timer, server or connection pool that the file left open would hold the process forever, so it ends after a grace
 * period, once all output is written. The exit code stays the one already set
 */
export async function endLeftoverWork(warn: (message: string, hint: string) => Promise<void>): Promise<void> {
    await outputWritten()
    const timer = setTimeout(() => {
        void warn(
            `The bot file still had open work ${stopGraceMs / 1000} seconds after the command finished, so the command ended it`,
            "Close timers, servers and connection pools in the bot's teardown",
        )
            .then(outputWritten)
            .finally(() => process.exit())
    }, stopGraceMs)
    timer.unref()
}
