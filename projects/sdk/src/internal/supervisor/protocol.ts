/**
 * Supervisor IPC wire protocol: Shared timing constants, wire-frame checks, snapshot freezing and child failure
 * classification used by both the parent supervisor and its child bridge
 */
import type { ClientDiagnostics, ConnectionState } from "#sdk/client"
import { maximumTimerMs } from "#sdk/internal/clock"
import { record, safeInteger, snapshotArray } from "#sdk/internal/decode/primitives"
import { CloseCode } from "#sdk/internal/protocol/gateway"

export const grantAcknowledgementMs = 5_000
/** Longest wait for the parent's answer to a member request slot, after which the child uses its own window */
export const memberAnswerMs = 1_000
export const defaultDiagnosticsIntervalMs = 5_000
/** Part of shutdownTimeoutMs a stopping child keeps for closing its connections after draining running work */
export const childCloseReserveMs = 1_000

const connectionStates = ["Disconnected", "Connecting", "Connected", "Recovering", "Closing", "Closed"] as const

function connectionState(value: unknown): value is ConnectionState {
    return typeof value === "string" && connectionStates.includes(value as ConnectionState)
}

/** Top-level fields of a ClientDiagnostics snapshot, which a diagnostics message must carry exactly */
const diagnosticsKeys: readonly (keyof ClientDiagnostics)[] = [
    "state",
    "gatewayLatencyMs",
    "shards",
    "rest",
    "uploads",
    "gatewayRequests",
    "events",
    "caches",
    "counters",
]

/** Freeze a snapshot received over IPC, which Node has already copied, so status readers cannot change it */
export function deepFreeze<T>(value: T): T {
    if (typeof value === "object" && value !== null) {
        for (const entry of Object.values(value)) deepFreeze(entry)
        Object.freeze(value)
    }
    return value
}

export function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    return Object.keys(value).every((key) => keys.includes(key)) && keys.every((key) => key in value)
}

export function positiveTimer(value: unknown): value is number {
    return safeInteger(value) && value > 0 && value <= maximumTimerMs
}

/** Copy caller shard IDs once, then validate the copy, so the validated IDs are the ones assigned */
export function parseAssignmentShards(value: unknown, totalShards: number): readonly number[] | undefined {
    const copied = snapshotArray(value, totalShards)
    if (copied === undefined || copied.length === 0) return undefined
    const seen = new Set<number>()
    for (const shardId of copied) {
        if (!safeInteger(shardId) || shardId < 0 || shardId >= totalShards || seen.has(shardId)) return undefined
        seen.add(shardId)
    }
    return copied as readonly number[]
}

/** Whether a parent-bound message carries a valid diagnostics snapshot frame */
export function isDiagnosticsFrame(
    message: Record<string, unknown>,
): message is { readonly type: "diagnostics"; readonly generation: number; readonly diagnostics: ClientDiagnostics } {
    return (
        message.type === "diagnostics" &&
        hasExactKeys(message, ["type", "generation", "diagnostics"]) &&
        record(message.diagnostics) &&
        hasExactKeys(message.diagnostics, diagnosticsKeys)
    )
}

/** Whether a parent-bound message carries a valid connection state frame */
export function isStateFrame(
    message: Record<string, unknown>,
): message is { readonly type: "state"; readonly generation: number; readonly state: ConnectionState } {
    return (
        message.type === "state" &&
        hasExactKeys(message, ["type", "generation", "state"]) &&
        connectionState(message.state)
    )
}

/** Whether a child-bound message carries an assignment frame with valid outer fields */
export function isAssignmentFrame(message: Record<string, unknown>): message is {
    readonly type: "assignment"
    readonly generation: number
    readonly assignment: { readonly totalShards: number; readonly shardIds: unknown }
    readonly diagnosticsIntervalMs: number
    readonly drainMs: number
} {
    return (
        message.type === "assignment" &&
        hasExactKeys(message, ["type", "generation", "assignment", "diagnosticsIntervalMs", "drainMs"]) &&
        safeInteger(message.generation) &&
        message.generation > 0 &&
        positiveTimer(message.diagnosticsIntervalMs) &&
        safeInteger(message.drainMs) &&
        message.drainMs >= 0 &&
        message.drainMs <= maximumTimerMs &&
        record(message.assignment) &&
        hasExactKeys(message.assignment, ["totalShards", "shardIds"]) &&
        safeInteger(message.assignment.totalShards) &&
        message.assignment.totalShards > 0
    )
}

/** Whether a child-bound message matches a request-scoped frame for the current generation */
export function isGenerationRequestFrame<T extends "grant" | "cancelled" | "denied">(
    message: Record<string, unknown>,
    type: T,
    generation: number | undefined,
): message is { readonly type: T; readonly generation: number; readonly requestId: number } {
    return (
        message.type === type &&
        hasExactKeys(message, ["type", "generation", "requestId"]) &&
        message.generation === generation &&
        safeInteger(message.requestId)
    )
}

export type ChildEndMessage =
    | { readonly kind: "closed" }
    | { readonly kind: "failed"; readonly reason: "client" | "configure" | "sharding" }
    | { readonly kind: "protocolError" }

/** Parse a child's closed or failed frame once hello has completed. Undefined for any other message */
export function parseChildEndFrame(message: Record<string, unknown>, hello: boolean): ChildEndMessage | undefined {
    if (!(
        (message.type === "closed" || message.type === "failed") &&
        hasExactKeys(message, message.type === "closed" ? ["type", "generation"] : ["type", "generation", "reason"]) &&
        hello
    ))
        return undefined
    if (message.type === "closed") return { kind: "closed" }
    if (message.reason !== "client" && message.reason !== "configure" && message.reason !== "sharding")
        return { kind: "protocolError" }
    return { kind: "failed", reason: message.reason }
}

/**
 * The failure reason a child reports for its stopped client: Sharding when Fluxer closed a shard with 4011 (sharding
 * required), so a supervisor with totalShards "auto" can move to a larger plan, otherwise client
 */
export function childFailureReason(error: unknown): "client" | "sharding" {
    // Tags rather than classes, so a failure from another copy of the SDK module graph is still recognized
    const failure = record(error) && error._tag === "ShardConnectionError" ? error.failure : error
    return record(failure) &&
        failure._tag === "ConnectionError" &&
        failure.phase === "gateway" &&
        failure.status === CloseCode.shardingRequired
        ? "sharding"
        : "client"
}
