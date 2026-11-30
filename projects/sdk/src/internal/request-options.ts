/**
 * Shared validation for operation request options: timeoutMs, AbortSignal compatibility, auditReason and allowed keys.
 * Invariant: Every option field is read at most once, timeoutMs is a safe integer from 1 through maximumTimerMs,
 * unknown keys are rejected with allowedFields, and auditReason follows the single audit-header rule in audit.ts.
 * Implements [SDK contracts: Validation requirements](/docs/SDK-CONTRACTS.md#validation-requirements)
 */
import type { OperationSignal } from "#sdk/client"
import { InputValidationFailure, inputValidationFailure, unsupportedKeyFailure } from "#sdk/input-validation"
import { auditSettings } from "./audit.js"
import { maximumTimerMs } from "./clock.js"
import { record } from "./decode/primitives.js"

/** Default keys accepted on operation options (signal is accepted by both APIs so key checks stay aligned) */
export const defaultRequestOptionKeys: readonly string[] = Object.freeze(["timeoutMs", "signal"])

/** Whether value is a finite positive safe integer within the host timer ceiling (maximumTimerMs) */
export function isValidTimeoutMs(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= maximumTimerMs
}

/** Whether value implements the AbortSignal members required by default-API cancellation */
export function isAbortSignalLike(value: unknown): value is OperationSignal {
    return (
        record(value) &&
        typeof value.aborted === "boolean" &&
        typeof value.addEventListener === "function" &&
        typeof value.removeEventListener === "function"
    )
}

/** Validate one optional auditReason value, rewriting the reported field path when needed */
export function validateAuditReason(
    value: unknown,
    path = "options.auditReason",
): string | undefined | InputValidationFailure {
    const audit = auditSettings({ auditReason: value })
    if (audit instanceof InputValidationFailure) {
        if (audit.detail.path === path) return audit
        return inputValidationFailure(path, audit.detail.constraint, audit.detail.explanation)
    }
    return audit.auditReason
}

/** Validated subset of shared request options extracted from a caller options object */
export interface ValidatedRequestOptions {
    readonly timeoutMs?: number
    readonly signal?: OperationSignal
    readonly auditReason?: string
}

/** Rules and error metadata for one validateRequestOptions call */
export interface ValidateRequestOptionsConfig {
    /** Allowed own keys on the options object. Defaults to ["timeoutMs", "signal"] */
    readonly keys?: readonly string[]
    /** When true, undefined options fail with type error instead of succeeding as {} */
    readonly required?: boolean
    /** Default timeoutMs used when options or options.timeoutMs is omitted */
    readonly defaultTimeoutMs?: number
    /** When true, validate options.signal with isAbortSignalLike */
    readonly validateSignal?: boolean
    /** When true, validate options.auditReason with auditSettings */
    readonly validateAuditReason?: boolean
    /** Subject phrase used in unsupported-key explanations. Defaults to "the operation options" */
    readonly label?: string
    /** Error path for the options container itself. Defaults to "options" */
    readonly path?: string
    /** Error path for timeoutMs. Defaults to `${path}.timeoutMs` */
    readonly timeoutPath?: string
    /** Error path for signal. Defaults to `${path}.signal` */
    readonly signalPath?: string
    /** Error path for auditReason. Defaults to `${path}.auditReason` */
    readonly auditReasonPath?: string
    /** Explanation when options is not a plain object */
    readonly objectMessage?: string
    /** Explanation when timeoutMs is not an integer from 1 through maximumTimerMs */
    readonly timeoutMessage?: string
    /** Explanation when signal is not AbortSignal-compatible */
    readonly signalMessage?: string
}

const defaultTimeoutMessage = "Operation timeoutMs must be an integer from 1 through 2,147,483,647 ms"

/** Validate shared request options (object shape, allowed keys, timeoutMs, optional signal and optional auditReason) */
export function validateRequestOptions(
    value: unknown,
    config: ValidateRequestOptionsConfig = {},
): ValidatedRequestOptions | InputValidationFailure {
    const path = config.path ?? "options"
    const keys = config.keys ?? defaultRequestOptionKeys
    const label = config.label ?? "the operation options"
    const objectMessage = config.objectMessage ?? "Operation options must be an object"
    const timeoutPath = config.timeoutPath ?? `${path}.timeoutMs`
    const timeoutMessage = config.timeoutMessage ?? defaultTimeoutMessage
    if (value === undefined) {
        if (config.required) return inputValidationFailure(path, "type", objectMessage)
        if (config.defaultTimeoutMs === undefined) return {}
        if (!isValidTimeoutMs(config.defaultTimeoutMs))
            return inputValidationFailure(timeoutPath, "range", timeoutMessage)
        return { timeoutMs: config.defaultTimeoutMs }
    }
    if (!record(value)) return inputValidationFailure(path, "type", objectMessage)
    const unsupported = unsupportedKeyFailure(value, keys, path, label)
    if (unsupported) return unsupported
    const rawTimeout = value.timeoutMs
    const timeoutMs = rawTimeout === undefined ? config.defaultTimeoutMs : rawTimeout
    if (timeoutMs !== undefined && !isValidTimeoutMs(timeoutMs))
        return inputValidationFailure(timeoutPath, "range", timeoutMessage)
    let signal: OperationSignal | undefined
    if (config.validateSignal) {
        const rawSignal = value.signal
        if (rawSignal !== undefined && !isAbortSignalLike(rawSignal))
            return inputValidationFailure(
                config.signalPath ?? `${path}.signal`,
                "type",
                config.signalMessage ?? "Operation signal must be an AbortSignal",
            )
        signal = rawSignal
    }
    let auditReason: string | undefined
    if (config.validateAuditReason) {
        const validatedAudit = validateAuditReason(value.auditReason, config.auditReasonPath ?? `${path}.auditReason`)
        if (validatedAudit instanceof InputValidationFailure) return validatedAudit
        auditReason = validatedAudit
    }
    return {
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        ...(signal === undefined ? {} : { signal }),
        ...(auditReason === undefined ? {} : { auditReason }),
    }
}
