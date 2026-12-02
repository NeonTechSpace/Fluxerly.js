/**
 * Supervisor IPC wire protocol: Shared timing constants, wire-frame checks, snapshot freezing and child failure
 * classification used by both the parent supervisor and its child bridge
 */
import type { ClientDiagnostics, ConnectionState } from "#sdk/client"
import { maximumTimerMs } from "#sdk/internal/clock"
import { record, safeInteger, snapshotArray } from "#sdk/internal/decode/primitives"
import { maskText, maskValue } from "#sdk/internal/masking"
import { CloseCode } from "#sdk/internal/protocol/gateway"
import { SupervisorIpcError, type SupervisorIpcReason, type SupervisorIpcRemoteError } from "#sdk/supervisor"

export const grantAcknowledgementMs = 5_000
/** Longest wait for the parent's answer to a member request slot, after which the child uses its own window */
export const memberAnswerMs = 1_000
export const defaultDiagnosticsIntervalMs = 5_000
/** Part of shutdownTimeoutMs a stopping child keeps for closing its connections after draining running work */
export const childCloseReserveMs = 1_000
/** Maximum character length for a supervisor IPC topic */
export const maximumIpcTopicLength = 128
/** Maximum UTF-8 JSON byte length for a supervisor IPC request payload or response value */
export const maximumIpcPayloadBytes = 262_144
/** Default deadline in milliseconds for one supervisor IPC call */
export const defaultIpcTimeoutMs = 10_000
/** Maximum concurrent outbound parent-to-child IPC requests kept pending at once */
export const maximumPendingIpcRequests = 1_024
/** Maximum concurrent child-originated IPC forwards kept active at once */
export const maximumActiveIpcForwards = 256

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

const ipcReasons = new Set<SupervisorIpcReason>([
    "input",
    "notOwned",
    "notReady",
    "timeout",
    "handlerFailed",
    "disconnected",
    "payloadTooLarge",
])

const maximumWireErrorNameLength = 256
const maximumWireErrorMessageLength = 4_096
const maximumWireErrorCodeLength = 128
const maximumWireIdLength = 128

function hasAllowedKeys(
    value: Record<string, unknown>,
    required: readonly string[],
    optional: readonly string[],
): boolean {
    const keys = Object.keys(value)
    return (
        required.every((key) => key in value) && keys.every((key) => required.includes(key) || optional.includes(key))
    )
}

/** Whether a value is a valid non-blank IPC topic string of at most 128 characters */
export function isValidIpcTopic(value: unknown): value is string {
    return typeof value === "string" && value.trim().length > 0 && value.length <= maximumIpcTopicLength
}

export type SerializedIpcValue =
    | { readonly ok: true; readonly hasValue: false }
    | { readonly ok: true; readonly hasValue: true; readonly value: unknown; readonly bytes: number }
    | { readonly ok: false; readonly reason: "notSerializable" | "payloadTooLarge" }

/**
 * Validate that a value is JSON-serializable and fits within the 262,144-byte UTF-8 IPC cap.
 * Returns a fresh JSON-decoded copy so caller getters never run again on child.send
 */
export function serializeIpcValue(value: unknown): SerializedIpcValue {
    if (value === undefined) return { ok: true, hasValue: false }
    let json: string | undefined
    try {
        json = JSON.stringify(value)
    } catch {
        // allow-silent: Circular values or BigInt values become a typed IPC failure for the caller
        return { ok: false, reason: "notSerializable" }
    }
    if (json === undefined) return { ok: false, reason: "notSerializable" }
    const bytes = Buffer.byteLength(json, "utf8")
    if (bytes > maximumIpcPayloadBytes) return { ok: false, reason: "payloadTooLarge" }
    return { ok: true, hasValue: true, value: JSON.parse(json) as unknown, bytes }
}

/** Whether a received IPC payload or response value serializes to valid JSON within 262,144 UTF-8 bytes */
export function withinIpcPayloadLimit(value: unknown): boolean {
    return serializeIpcValue(value).ok
}

function boundedText(value: string, maximum: number): string {
    return value.length <= maximum ? value : value.slice(0, maximum)
}

/** Turn any thrown or rejected child IPC handler error into a masked, bounded wire error summary */
export function sanitizeIpcError(error: unknown, secrets: readonly string[] = []): SupervisorIpcRemoteError {
    if (error instanceof Error) {
        let rawName = "Error"
        let rawMessage = ""
        let rawCode: string | undefined
        try {
            if (typeof error.name === "string" && error.name.length > 0) rawName = error.name
            if (typeof error.message === "string") rawMessage = error.message
            const candidate = (error as { readonly code?: unknown }).code
            if (typeof candidate === "string" && candidate.length > 0) rawCode = candidate
        } catch {
            // allow-silent: A throwing Error getter falls back to the masked safe summary fields
        }
        const name = boundedText(maskText(rawName, secrets), maximumWireErrorNameLength) || "Error"
        const message = boundedText(maskText(rawMessage, secrets), maximumWireErrorMessageLength)
        const code =
            rawCode === undefined ? undefined : boundedText(maskText(rawCode, secrets), maximumWireErrorCodeLength)
        return Object.freeze({
            name,
            message,
            ...(code === undefined || code.length === 0 ? {} : { code }),
        })
    }
    return Object.freeze({
        name: "Error",
        message: boundedText(maskValue(error, secrets), maximumWireErrorMessageLength),
    })
}

/** Whether a value matches the sanitized child IPC error object carried on ipcResponse */
function isIpcWireError(value: unknown): value is SupervisorIpcRemoteError {
    if (!record(value)) return false
    const hasCode = "code" in value
    if (!hasExactKeys(value, hasCode ? ["name", "message", "code"] : ["name", "message"])) return false
    if (typeof value.name !== "string" || value.name.length === 0 || value.name.length > maximumWireErrorNameLength)
        return false
    if (typeof value.message !== "string" || value.message.length > maximumWireErrorMessageLength) return false
    if (
        hasCode &&
        (typeof value.code !== "string" || value.code.length === 0 || value.code.length > maximumWireErrorCodeLength)
    )
        return false
    return true
}

export interface IpcForwardWireError extends SupervisorIpcRemoteError {
    readonly childId?: string
    readonly remoteError?: SupervisorIpcRemoteError
}

/** Whether a value matches the structured IPC error carried on ipcForwardResponse and broadcast error entries */
function isIpcForwardWireError(value: unknown): value is IpcForwardWireError {
    if (!record(value)) return false
    if (!hasAllowedKeys(value, ["name", "message"], ["code", "childId", "remoteError"])) return false
    if (typeof value.name !== "string" || value.name.length === 0 || value.name.length > maximumWireErrorNameLength)
        return false
    if (typeof value.message !== "string" || value.message.length > maximumWireErrorMessageLength) return false
    if (
        "code" in value &&
        (typeof value.code !== "string" || value.code.length === 0 || value.code.length > maximumWireErrorCodeLength)
    )
        return false
    if (
        "childId" in value &&
        (typeof value.childId !== "string" || value.childId.length === 0 || value.childId.length > maximumWireIdLength)
    )
        return false
    if ("remoteError" in value && !isIpcWireError(value.remoteError)) return false
    return true
}

export type IpcForwardTarget = { readonly kind: "all" } | { readonly kind: "guild"; readonly guildId: string }

/** Whether a value is a valid target descriptor for a child-originated ipcForward frame */
function isIpcForwardTarget(value: unknown): value is IpcForwardTarget {
    if (!record(value)) return false
    if (value.kind === "all") return hasExactKeys(value, ["kind"])
    if (value.kind === "guild")
        return (
            hasExactKeys(value, ["kind", "guildId"]) &&
            typeof value.guildId === "string" &&
            value.guildId.length > 0 &&
            value.guildId.length <= maximumWireIdLength
        )
    return false
}

export interface IpcRequestFrame {
    readonly type: "ipcRequest"
    readonly generation: number
    readonly requestId: number
    readonly topic: string
    readonly payload?: unknown
}

/** Whether a child-bound message is a valid ipcRequest frame for the active generation */
export function isIpcRequestFrame(
    message: Record<string, unknown>,
    generation: number | undefined,
): message is IpcRequestFrame & Record<string, unknown> {
    if (message.type !== "ipcRequest") return false
    if (!hasAllowedKeys(message, ["type", "generation", "requestId", "topic"], ["payload"])) return false
    if (!safeInteger(message.generation) || message.generation !== generation) return false
    if (!safeInteger(message.requestId) || message.requestId < 0) return false
    if (!isValidIpcTopic(message.topic)) return false
    if ("payload" in message && !withinIpcPayloadLimit(message.payload)) return false
    return true
}

export type IpcResponseFrame =
    | {
          readonly type: "ipcResponse"
          readonly generation: number
          readonly requestId: number
          readonly ok: true
          readonly value?: unknown
      }
    | {
          readonly type: "ipcResponse"
          readonly generation: number
          readonly requestId: number
          readonly ok: false
          readonly error: SupervisorIpcRemoteError
      }

/** Whether a parent-bound message is a valid ipcResponse frame for the active generation */
export function isIpcResponseFrame(
    message: Record<string, unknown>,
    generation: number,
): message is IpcResponseFrame & Record<string, unknown> {
    if (message.type !== "ipcResponse") return false
    if (!safeInteger(message.generation) || message.generation !== generation) return false
    if (!safeInteger(message.requestId) || message.requestId < 0) return false
    if (message.ok === true) {
        if (!hasAllowedKeys(message, ["type", "generation", "requestId", "ok"], ["value"])) return false
        if ("value" in message && !withinIpcPayloadLimit(message.value)) return false
        return true
    }
    if (message.ok === false) {
        if (!hasExactKeys(message, ["type", "generation", "requestId", "ok", "error"])) return false
        return isIpcWireError(message.error)
    }
    return false
}

export interface IpcForwardFrame {
    readonly type: "ipcForward"
    readonly generation: number
    readonly requestId: number
    readonly target: IpcForwardTarget
    readonly topic: string
    readonly payload?: unknown
    readonly timeoutMs?: number
}

/** Whether a parent-bound message is a valid ipcForward frame for the active generation */
export function isIpcForwardFrame(
    message: Record<string, unknown>,
    generation: number,
): message is IpcForwardFrame & Record<string, unknown> {
    if (message.type !== "ipcForward") return false
    if (!hasAllowedKeys(message, ["type", "generation", "requestId", "target", "topic"], ["payload", "timeoutMs"]))
        return false
    if (!safeInteger(message.generation) || message.generation !== generation) return false
    if (!safeInteger(message.requestId) || message.requestId < 0) return false
    if (!isIpcForwardTarget(message.target)) return false
    if (!isValidIpcTopic(message.topic)) return false
    if ("payload" in message && !withinIpcPayloadLimit(message.payload)) return false
    if ("timeoutMs" in message && !positiveTimer(message.timeoutMs)) return false
    return true
}

export interface IpcForwardCancelFrame {
    readonly type: "ipcForwardCancel"
    readonly generation: number
    readonly requestId: number
}

/** Whether a parent-bound message is a valid ipcForwardCancel frame for the active generation */
export function isIpcForwardCancelFrame(
    message: Record<string, unknown>,
    generation: number,
): message is IpcForwardCancelFrame & Record<string, unknown> {
    return (
        message.type === "ipcForwardCancel" &&
        hasExactKeys(message, ["type", "generation", "requestId"]) &&
        safeInteger(message.generation) &&
        message.generation === generation &&
        safeInteger(message.requestId) &&
        message.requestId >= 0
    )
}

export type IpcForwardResponseFrame =
    | {
          readonly type: "ipcForwardResponse"
          readonly generation: number
          readonly requestId: number
          readonly ok: true
          readonly value?: unknown
      }
    | {
          readonly type: "ipcForwardResponse"
          readonly generation: number
          readonly requestId: number
          readonly ok: false
          readonly error: IpcForwardWireError
      }

/** Whether a child-bound message is a valid ipcForwardResponse frame for the active generation */
export function isIpcForwardResponseFrame(
    message: Record<string, unknown>,
    generation: number | undefined,
): message is IpcForwardResponseFrame & Record<string, unknown> {
    if (message.type !== "ipcForwardResponse") return false
    if (!safeInteger(message.generation) || message.generation !== generation) return false
    if (!safeInteger(message.requestId) || message.requestId < 0) return false
    if (message.ok === true) {
        if (!hasAllowedKeys(message, ["type", "generation", "requestId", "ok"], ["value"])) return false
        if ("value" in message && !withinIpcPayloadLimit(message.value)) return false
        return true
    }
    if (message.ok === false) {
        if (!hasExactKeys(message, ["type", "generation", "requestId", "ok", "error"])) return false
        return isIpcForwardWireError(message.error)
    }
    return false
}

export type WireBroadcastEntry =
    | { readonly childId: string; readonly ok: true; readonly value?: unknown }
    | { readonly childId: string; readonly ok: false; readonly error: IpcForwardWireError }

/** Whether a value is a valid wire-encoded broadcast entry inside an ipcForwardResponse payload */
export function isWireBroadcastEntry(value: unknown): value is WireBroadcastEntry {
    if (!record(value)) return false
    if (typeof value.childId !== "string" || value.childId.length === 0 || value.childId.length > maximumWireIdLength)
        return false
    if (value.ok === true) return hasAllowedKeys(value, ["childId", "ok"], ["value"])
    if (value.ok === false) return hasExactKeys(value, ["childId", "ok", "error"]) && isIpcForwardWireError(value.error)
    return false
}

/** Encode a SupervisorIpcError into a JSON-safe wire error for ipcForwardResponse and broadcast entries */
export function encodeIpcForwardError(error: SupervisorIpcError, secrets: readonly string[] = []): IpcForwardWireError {
    return Object.freeze({
        name: boundedText(maskText(error.name, secrets), maximumWireErrorNameLength) || "SupervisorIpcError",
        message: boundedText(maskText(error.message, secrets), maximumWireErrorMessageLength),
        code: boundedText(error.code, maximumWireErrorCodeLength),
        ...(error.childId === null ? {} : { childId: boundedText(error.childId, maximumWireIdLength) }),
        ...(error.remoteError === null ? {} : { remoteError: error.remoteError }),
    })
}

/** Reconstruct a SupervisorIpcError from a wire error received in ipcForwardResponse */
export function decodeIpcForwardError(
    error: IpcForwardWireError,
    topic: string,
    fallbackChildId?: string,
): SupervisorIpcError {
    const prefix = "supervisor.ipc."
    const candidate = error.code?.startsWith(prefix) ? error.code.slice(prefix.length) : undefined
    const reason: SupervisorIpcReason =
        candidate !== undefined && ipcReasons.has(candidate as SupervisorIpcReason)
            ? (candidate as SupervisorIpcReason)
            : "handlerFailed"
    return new SupervisorIpcError(reason, {
        topic,
        childId: error.childId ?? fallbackChildId ?? null,
        detail: error.message.length > 0 ? error.message : undefined,
        remoteError:
            error.remoteError ??
            (reason === "handlerFailed"
                ? {
                      name: error.name,
                      message: error.message,
                      ...(error.code === undefined ? {} : { code: error.code }),
                  }
                : null),
    })
}
