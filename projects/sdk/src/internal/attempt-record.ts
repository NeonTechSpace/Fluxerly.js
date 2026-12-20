/**
 * The in-memory transport attaches a recorder to an individual attempt's abort signal. Retries receive fresh
 * signals, even for simultaneous writes to the same route. Production transports never register a recorder
 */
import type { RestOperationObservation } from "#sdk/observer"

export interface AttemptRecord {
    outcome?: RestOperationObservation["outcome"]
    /** Observe the parsed wire value without cloning or reading a response stream twice */
    received(value: unknown): void
}

let attempts: WeakMap<AbortSignal, AttemptRecord> | undefined

export function trackAttempt(signal: AbortSignal, record: AttemptRecord): void {
    attempts ??= new WeakMap()
    attempts.set(signal, record)
}

export function attemptRecord(signal: AbortSignal): AttemptRecord | undefined {
    return attempts?.get(signal)
}
