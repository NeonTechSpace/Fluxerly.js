import * as Cause from "effect/Cause"
import {
    ApplicationError,
    ConfigurationError,
    ConnectionError,
    FluxerlyError,
    RateLimitError,
    SdkDefect,
    ShardConnectionError,
    expectedSdkError,
    type OperationOutcome,
} from "./errors.js"
import { AssetUrlError } from "./assets.js"
import { HelperError, type PermissionName } from "./helpers.js"
import type { ApiErrorCode, ApiErrorDetail, ApiProviderCode } from "./api-errors.js"
import { supportsTerminalColor } from "#sdk/internal/cli-theme"
import { errorInfo, errorText, isRetryableSdkError, ownRetryAfterMs } from "#sdk/internal/logging"

/**
 * Settings for describeError
 *
 * @category Errors
 */
export interface DescribeErrorOptions {
    /** Include stack frames for each error in the cause chain. Defaults to true.
     * Consecutive frames inside the SDK and Effect collapse into one line, and expected SDK errors other than
     * ConfigurationError and SdkDefect print no frames, because their stacks only show SDK internals
     */
    readonly stack?: boolean
    /** Format the error with ANSI colors, vertical gutter rails and icons for terminal output.
     * Pass `"auto"` to enable color only when standard error is an interactive terminal and color is not disabled by
     * NO_COLOR, FORCE_COLOR=0 or TERM=dumb. Defaults to false
     */
    readonly color?: boolean | "auto"
}

/**
 * Describe any error as readable multi-line text: Its name, SDK code, message, suggested fix, safe details and cause chain,
 * with the members of an AggregateError under it.
 * Works for SDK errors, application errors, thrown non-Error values and Effect Causes, and never throws.
 * A Cause is described reason by reason, as Failure, Defect or Interrupted, so pass exit.cause directly rather than
 * squashing it first.
 * Credential patterns, such as Authorization, Cookie and X-API-Key values, bare bot tokens, a value after a name ending in
 * token, secret, password, passwd or API key, written as api_key, apiKey or X-API-Key, token-shaped Bot or Bearer values,
 * values under credential keys of a thrown object, webhook URL tokens and the user information of a URL, such as
 * user:password in https://user:password@host/path, are masked in names, application error codes, messages and stacks.
 * A client's own configured token is masked only in that client's log records and failure reports.
 * Use it to print a failed Result, an SdkDefect or a FailureReport's error
 *
 * @example
 * ```ts
 * import { createClient, describeError, orThrow } from "@neontechspace/fluxerly"
 *
 * try {
 *     const client = createClient({ token: process.env.FLUXER_BOT_TOKEN })
 *     try {
 *         orThrow(await client.run())
 *     } finally {
 *         await client.shutdown()
 *     }
 * } catch (error) {
 *     // Configuration errors, connection failures and SDK defects all print with their cause chain
 *     console.error(describeError(error))
 * }
 * ```
 *
 * @category Errors
 */
export function describeError(error: unknown, options?: DescribeErrorOptions): string {
    const stack = options?.stack !== false
    const color = options?.color === "auto" ? supportsTerminalColor(process.stderr) : options?.color === true
    const reasons = causeOf(error)
    if (!reasons) return describeOne(error, "", stack, color)
    // Each reason of an Effect Cause is described in order, so a cleanup defect is not lost behind the first failure
    const rendered = reasons.map((reason) =>
        reason._tag === "Interrupt"
            ? color
                ? "\u001b[1;33mInterrupted\u001b[0m"
                : "Interrupted"
            : reason._tag === "Fail"
              ? `${color ? "\u001b[1;31mFailure:\u001b[0m" : "Failure:"}\n${describeOne(reason.error, "  ", stack, color)}`
              : `${color ? "\u001b[1;35mDefect:\u001b[0m" : "Defect:"}\n${describeOne(reason.defect, "  ", stack, color)}`,
    )
    return rendered.length ? rendered.join("\n") : "Empty Cause with no failure, defect or interruption"
}

/** Describe one failure or defect value with masked text, indented for a Cause reason */
function describeOne(error: unknown, indent: string, stack: boolean, color: boolean): string {
    return errorText(errorInfo(error, sdkErrorOf(error) ? "sdk" : "application"), indent, stack, "", color)
}

type SafeCauseReason =
    | { readonly _tag: "Fail"; readonly error: unknown }
    | { readonly _tag: "Die"; readonly defect: unknown }
    | { readonly _tag: "Interrupt" }

/** Snapshot the reasons of an Effect Cause safely, or undefined for any other or unreadable value */
function causeOf(value: unknown): readonly SafeCauseReason[] | undefined {
    try {
        if (!Cause.isCause(value)) return undefined
        const raw = (value as { readonly reasons?: unknown }).reasons
        if (raw === null || raw === undefined || typeof (raw as Iterable<unknown>)[Symbol.iterator] !== "function") {
            return undefined
        }
        const copy: SafeCauseReason[] = []
        for (const item of raw as Iterable<unknown>) {
            if (typeof item !== "object" || item === null) return undefined
            const tag = (item as { readonly _tag?: unknown })._tag
            if (tag === "Fail") copy.push({ _tag: "Fail", error: (item as { readonly error?: unknown }).error })
            else if (tag === "Die") copy.push({ _tag: "Die", defect: (item as { readonly defect?: unknown }).defect })
            else if (tag === "Interrupt") copy.push({ _tag: "Interrupt" })
            else return undefined
        }
        return copy
    } catch {
        // allow-silent: A proxy or malformed Cause that rejects inspection is read as a plain value
        return undefined
    }
}

/** The value as an SDK error, or undefined for any other value, including a proxy that rejects prototype inspection */
function sdkErrorOf(value: unknown): FluxerlyError | undefined {
    try {
        return value instanceof FluxerlyError ? value : undefined
    } catch {
        // allow-silent: a proxy that rejects prototype inspection is read as an application value
        return undefined
    }
}

/** Whether repeating the same call is safe and may succeed. True for rate limits, except an upload that read a stream,
 * marked by details.streamUsed, for full local capacity, and for network
 * failures and timeouts of reads or of writes that were not sent. Also true for Fluxer's answer that its file upload
 * slots stayed busy, marked by details.uploadSlotsBusy, which changed nothing, again except when the call read a
 * stream. Wait its retryAfterMs, 5,000 ms, before repeating it. False for other
 * rejections, invalid input, writes with an unknown outcome, cancellation and closed clients. An Effect Cause is retryable when it has a reason and every reason
 * is a retryable failure, so a defect or an interruption in it makes it false. A failed cleanup is never retryable,
 * because its plan works only once. A retryable failure from run needs a new client, because run always closes the
 * client when it ends. Create a new client and call run on it instead of repeating run on the same client
 */
function isRetryableFromReasons(reasons: readonly SafeCauseReason[]): boolean {
    return reasons.length > 0 && reasons.every((reason) => reason._tag === "Fail" && isRetryableSdkError(reason.error))
}

function isRetryable(error: unknown): boolean {
    const reasons = causeOf(error)
    if (reasons === undefined) return isRetryableSdkError(error)
    return isRetryableFromReasons(reasons)
}

function retryAfterMsFromReasons(reasons: readonly SafeCauseReason[]): number | undefined {
    let longest: number | undefined
    for (const reason of reasons) {
        const wait = reason._tag === "Fail" ? ownRetryAfterMs(reason.error) : undefined
        if (wait !== undefined && (longest === undefined || wait > longest)) longest = wait
    }
    return longest
}

/** The wait of an error, or the largest wait among the failures of an Effect Cause */
function retryAfterMs(error: unknown): number | undefined {
    const reasons = causeOf(error)
    if (reasons === undefined) return ownRetryAfterMs(error)
    return retryAfterMsFromReasons(reasons)
}

const outcomeRank = { notDispatched: 0, rejected: 1, unknown: 2 } as const

/** The SDK error's own outcome, or undefined for any other value or an error without one */
function ownOutcome(error: unknown): OperationOutcome | undefined {
    const sdk = sdkErrorOf(error)
    if (sdk === undefined) return undefined
    try {
        const value = (sdk as { readonly outcome?: unknown }).outcome
        return value === "notDispatched" || value === "rejected" || value === "unknown" ? value : undefined
    } catch {
        // allow-silent: A proxy or error whose outcome getter throws carries no readable outcome
        return undefined
    }
}

function outcomeFromReasons(reasons: readonly SafeCauseReason[]): OperationOutcome | undefined {
    let result: OperationOutcome | undefined
    for (const reason of reasons) {
        // A defect or interruption can hide any progress, and a failure without an outcome says nothing about progress
        const own = reason._tag === "Fail" ? ownOutcome(reason.error) : undefined
        if (own === undefined) return undefined
        if (result === undefined || outcomeRank[own] > outcomeRank[result]) result = own
    }
    return result
}

/** The outcome of an error, or the least certain outcome across every failure of an Effect Cause */
function outcome(error: unknown): OperationOutcome | undefined {
    const reasons = causeOf(error)
    if (reasons === undefined) return ownOutcome(error)
    return outcomeFromReasons(reasons)
}

/**
 * Resources that Fluxer reports as missing, accepted by errors.isNotFound.
 * A thread is a channel, and `"ban"` matches Fluxer's UNKNOWN_BAN rejection
 *
 * @category Errors
 */
export type NotFoundResource =
    | "application"
    | "ban"
    | "channel"
    | "emoji"
    | "forumTag"
    | "guild"
    | "invite"
    | "member"
    | "message"
    | "role"
    | "soundboardSound"
    | "stageInstance"
    | "sticker"
    | "threadMember"
    | "user"
    | "voiceState"
    | "webhook"

const notFoundCodes: Readonly<Record<NotFoundResource, ApiProviderCode>> = {
    application: "UNKNOWN_APPLICATION",
    ban: "UNKNOWN_BAN",
    channel: "UNKNOWN_CHANNEL",
    emoji: "UNKNOWN_EMOJI",
    forumTag: "UNKNOWN_FORUM_TAG",
    guild: "UNKNOWN_GUILD",
    invite: "UNKNOWN_INVITE",
    member: "UNKNOWN_MEMBER",
    message: "UNKNOWN_MESSAGE",
    role: "UNKNOWN_ROLE",
    soundboardSound: "UNKNOWN_SOUNDBOARD_SOUND",
    stageInstance: "UNKNOWN_STAGE_INSTANCE",
    sticker: "UNKNOWN_STICKER",
    threadMember: "UNKNOWN_THREAD_MEMBER",
    user: "UNKNOWN_USER",
    voiceState: "UNKNOWN_VOICE_STATE",
    webhook: "UNKNOWN_WEBHOOK",
}

/** Whether one error value is an SDK 404 error, optionally for the named missing resource */
function ownIsNotFound(error: unknown, resource?: NotFoundResource): boolean {
    const sdk = sdkErrorOf(error)
    if (sdk === undefined) return false
    try {
        if ((sdk as { readonly status?: unknown }).status !== 404) return false
        if (resource === undefined) return true
        return (sdk as { readonly apiError?: ApiErrorDetail | null }).apiError?.providerCode === notFoundCodes[resource]
    } catch {
        // allow-silent: A proxy of an SDK error whose properties reject reads does not match
        return false
    }
}

/** Whether the value is an SDK error or Effect Cause for an HTTP 404, optionally for the named missing resource */
function isNotFound(error: unknown, resource?: NotFoundResource): boolean {
    if (resource !== undefined && (typeof resource !== "string" || !Object.hasOwn(notFoundCodes, resource)))
        throw new HelperError("errors.isNotFound", "resource")
    const reasons = causeOf(error)
    if (reasons === undefined) return ownIsNotFound(error, resource)
    return reasons.some((reason) => reason._tag === "Fail" && ownIsNotFound(reason.error, resource))
}

/** Recognized Fluxer rejection category of one SDK operation error, or undefined for any other value */
function ownApiCode(error: unknown): ApiErrorCode | undefined {
    const sdk = sdkErrorOf(error)
    if (sdk === undefined) return undefined
    try {
        return (sdk as { readonly apiError?: ApiErrorDetail | null }).apiError?.code
    } catch {
        // allow-silent: A proxy of an SDK error whose properties reject reads carries no readable API code
        return undefined
    }
}

function apiCodeFromReasons(reasons: readonly SafeCauseReason[]): ApiErrorCode | undefined {
    for (const reason of reasons) {
        if (reason._tag !== "Fail") continue
        const code = ownApiCode(reason.error)
        if (code !== undefined) return code
    }
    return undefined
}

/** Recognized Fluxer rejection category of an SDK operation error or Effect Cause, or undefined for any other value */
function apiCode(error: unknown): ApiErrorCode | undefined {
    const reasons = causeOf(error)
    if (reasons === undefined) return ownApiCode(error)
    return apiCodeFromReasons(reasons)
}

/** Required permissions listed in one SDK error's details.requiredPermissions, or undefined when none are recorded */
function ownRequiredPermissions(error: unknown): readonly PermissionName[] | undefined {
    const sdk = sdkErrorOf(error)
    if (sdk === undefined) return undefined
    try {
        const raw: unknown = sdk.details.requiredPermissions
        if (!Array.isArray(raw) || raw.length === 0) return undefined
        const names: PermissionName[] = []
        for (let index = 0; index < raw.length; index += 1) {
            if (!Object.hasOwn(raw, index)) return undefined
            const entry: unknown = raw[index]
            if (typeof entry !== "string" || entry.length === 0) return undefined
            names.push(entry as PermissionName)
        }
        return Object.freeze(names)
    } catch {
        // allow-silent: A proxy of an SDK error whose properties reject reads carries no readable required permissions
        return undefined
    }
}

/** Required permissions of an SDK error or Effect Cause, or undefined for any other value */
function requiredPermissions(error: unknown): readonly PermissionName[] | undefined {
    const reasons = causeOf(error)
    if (reasons === undefined) return ownRequiredPermissions(error)
    for (const reason of reasons) {
        if (reason._tag !== "Fail") continue
        const permissions = ownRequiredPermissions(reason.error)
        if (permissions !== undefined) return permissions
    }
    return undefined
}

/** HTTP status carried by one SDK error, excluding gateway ConnectionError close codes */
function ownStatus(error: unknown, seen = new Set<object>(), depth = 0): number | undefined {
    if (depth > 8) return undefined
    const sdk = sdkErrorOf(error)
    if (sdk === undefined || seen.has(sdk)) return undefined
    seen.add(sdk)
    try {
        if (sdk instanceof ShardConnectionError) return ownStatus(sdk.failure, seen, depth + 1)
        if (sdk instanceof ConnectionError && sdk.phase === "gateway") return undefined
        const code = (sdk as { readonly status?: unknown }).status
        return typeof code === "number" && Number.isInteger(code) && code >= 100 && code <= 599 ? code : undefined
    } catch {
        // allow-silent: A proxy of an SDK error whose properties reject reads carries no readable HTTP status
        return undefined
    }
}

function statusFromReasons(reasons: readonly SafeCauseReason[]): number | undefined {
    for (const reason of reasons) {
        if (reason._tag !== "Fail") continue
        const code = ownStatus(reason.error)
        if (code !== undefined) return code
    }
    return undefined
}

/** HTTP status of an SDK error or Effect Cause, or undefined when unavailable */
function status(error: unknown): number | undefined {
    const reasons = causeOf(error)
    if (reasons === undefined) return ownStatus(error)
    return statusFromReasons(reasons)
}

/** Failure reason string carried by one SDK error, unwrapping ShardConnectionError */
function ownReason(error: unknown, seen = new Set<object>(), depth = 0): string | undefined {
    if (depth > 8) return undefined
    const sdk = sdkErrorOf(error)
    if (sdk === undefined || seen.has(sdk)) return undefined
    seen.add(sdk)
    try {
        if (sdk instanceof ShardConnectionError) return ownReason(sdk.failure, seen, depth + 1)
        const value = (sdk as { readonly reason?: unknown }).reason
        return typeof value === "string" && value.length > 0 ? value : undefined
    } catch {
        // allow-silent: A proxy of an SDK error whose properties reject reads carries no readable reason
        return undefined
    }
}

function reasonFromReasons(reasons: readonly SafeCauseReason[]): string | undefined {
    for (const item of reasons) {
        if (item._tag !== "Fail") continue
        const extracted = ownReason(item.error)
        if (extracted !== undefined) return extracted
    }
    return undefined
}

/** Failure reason string of an SDK error or Effect Cause, or undefined when unavailable */
function reason(error: unknown): string | undefined {
    const reasons = causeOf(error)
    if (reasons === undefined) return ownReason(error)
    return reasonFromReasons(reasons)
}

const permissionApiCodes: ReadonlySet<ApiErrorCode> = new Set(["missingPermissions", "missingAccess"])

/** Whether one error value represents a missing-permissions or missing-access rejection */
function ownIsMissingPermissions(error: unknown, seen = new Set<object>(), depth = 0): boolean {
    if (depth > 8) return false
    const sdk = sdkErrorOf(error)
    if (sdk === undefined || seen.has(sdk)) return false
    seen.add(sdk)
    try {
        if (sdk instanceof ShardConnectionError) return ownIsMissingPermissions(sdk.failure, seen, depth + 1)
        const code = ownApiCode(sdk)
        if (code !== undefined) return permissionApiCodes.has(code)
        if (ownRequiredPermissions(sdk) !== undefined) return true
        return (
            ownStatus(sdk) === 403 &&
            sdk.details.providerCode === undefined &&
            sdk.details.oauthError === undefined &&
            sdk._tag !== "AttachmentDownloadError" &&
            sdk._tag !== "OAuthOperationError"
        )
    } catch {
        // allow-silent: A proxy of an SDK error whose properties reject reads does not match missing permissions
        return false
    }
}

/** Whether an SDK error or Effect Cause represents a missing-permissions, missing-access or bare HTTP 403 rejection */
function isMissingPermissions(error: unknown): boolean {
    const reasons = causeOf(error)
    if (reasons === undefined) return ownIsMissingPermissions(error)
    return reasons.some((item) => item._tag === "Fail" && ownIsMissingPermissions(item.error))
}

/** Whether one error value represents a local or remote rate limit */
function ownIsRateLimited(error: unknown, seen = new Set<object>(), depth = 0): boolean {
    if (depth > 8) return false
    const sdk = sdkErrorOf(error)
    if (sdk === undefined || seen.has(sdk)) return false
    seen.add(sdk)
    try {
        if (sdk instanceof ShardConnectionError) return ownIsRateLimited(sdk.failure, seen, depth + 1)
        if (sdk instanceof RateLimitError) return true
        if (ownStatus(sdk) === 429) return true
        if (ownReason(sdk) === "rateLimit") return true
        return ownApiCode(sdk) === "rateLimited"
    } catch {
        // allow-silent: A proxy of an SDK error whose properties reject reads does not match rate limiting
        return false
    }
}

/** Whether an SDK error or Effect Cause represents a rate limit, including HTTP 429, RateLimitError and MemberChunkError */
function isRateLimited(error: unknown): boolean {
    const reasons = causeOf(error)
    if (reasons === undefined) return ownIsRateLimited(error)
    return reasons.some((item) => item._tag === "Fail" && ownIsRateLimited(item.error))
}

/**
 * Frozen, PII-free structured summary of any error or Effect Cause returned by errors.inspect.
 * Contains only fixed tag, code, enum, numeric and boolean fields with no free-text messages, hints or stack traces,
 * making it safe for structured logs, metrics and alerts
 *
 * @category Errors
 */
export interface ErrorSummary {
    /** SDK error class tag such as `"MessageError"`, `"RateLimitError"` or `"SdkDefect"`, or undefined for non-SDK values */
    readonly tag: string | undefined
    /** Stable dotted SDK failure code such as `"message.rateLimit"` or `"sdk.defect"`, or undefined for non-SDK values */
    readonly code: string | undefined
    /** SDK failure reason such as `"rateLimit"`, `"notFound"` or `"input"`, or undefined when unavailable */
    readonly reason: string | undefined
    /** Whether a remote request may have reached Fluxer, or undefined when unavailable */
    readonly outcome: OperationOutcome | undefined
    /** HTTP status code from 100 through 599 when available, excluding gateway WebSocket close codes */
    readonly status: number | undefined
    /** Recognized Fluxer rejection category such as `"missingPermissions"`, or undefined when unavailable */
    readonly apiCode: ApiErrorCode | undefined
    /** Whether repeating the same call is safe and may succeed */
    readonly retryable: boolean
    /** Required retry delay in milliseconds when known, or undefined */
    readonly retryAfterMs: number | undefined
    /** Whether the value represents an unexpected defect, interruption, SdkDefect, ApplicationError or non-SDK fault */
    readonly isDefect: boolean
}

/**
 * Action classification for a failed write operation returned by errors.classifyWrite:
 * `"retry"` when repeating the same call is safe, `"rejected"` when the write definitely did not apply and should not
 * be repeated unchanged, and `"uncertain"` when the write may have applied and remote state must be checked first
 *
 * @category Errors
 */
export type WriteClassification = "retry" | "rejected" | "uncertain"

/** Extract fixed SDK tag and dotted code safely from an SDK error */
function ownTagAndCode(error: FluxerlyError): { readonly tag: string | undefined; readonly code: string | undefined } {
    try {
        const tag = typeof error._tag === "string" ? error._tag : undefined
        const code = typeof error.code === "string" ? error.code : undefined
        return { tag, code }
    } catch {
        // allow-silent: A proxy of an SDK error whose properties reject reads exposes no tag or code
        return { tag: undefined, code: undefined }
    }
}

/** Build a frozen, PII-free structured summary for any error value or Effect Cause */
function inspect(error: unknown): ErrorSummary {
    const reasons = causeOf(error)
    if (reasons !== undefined) {
        let firstFailSdk: FluxerlyError | undefined
        let firstDieSdk: FluxerlyError | undefined
        let hasDefectOrInterrupt = reasons.length === 0
        for (const item of reasons) {
            if (item._tag !== "Fail") {
                hasDefectOrInterrupt = true
                if (firstDieSdk === undefined && item._tag === "Die") firstDieSdk = sdkErrorOf(item.defect)
                continue
            }
            const sdk = sdkErrorOf(item.error)
            if (firstFailSdk === undefined && sdk !== undefined) firstFailSdk = sdk
            if (!expectedSdkError(item.error)) hasDefectOrInterrupt = true
        }
        if (firstFailSdk === undefined && firstDieSdk !== undefined) {
            const identity = ownTagAndCode(firstDieSdk)
            return Object.freeze({
                tag: identity.tag,
                code: identity.code,
                reason: ownReason(firstDieSdk),
                outcome: undefined,
                status: ownStatus(firstDieSdk),
                apiCode: ownApiCode(firstDieSdk),
                retryable: false,
                retryAfterMs: undefined,
                isDefect: true,
            })
        }
        const identity = firstFailSdk === undefined ? { tag: undefined, code: undefined } : ownTagAndCode(firstFailSdk)
        return Object.freeze({
            tag: identity.tag,
            code: identity.code,
            reason: reasonFromReasons(reasons),
            outcome: outcomeFromReasons(reasons),
            status: statusFromReasons(reasons),
            apiCode: apiCodeFromReasons(reasons),
            retryable: isRetryableFromReasons(reasons),
            retryAfterMs: retryAfterMsFromReasons(reasons),
            isDefect: hasDefectOrInterrupt,
        })
    }
    const sdk = sdkErrorOf(error)
    if (sdk === undefined)
        return Object.freeze({
            tag: undefined,
            code: undefined,
            reason: undefined,
            outcome: undefined,
            status: undefined,
            apiCode: undefined,
            retryable: false,
            retryAfterMs: undefined,
            isDefect: true,
        })
    const identity = ownTagAndCode(sdk)
    let isDefect = true
    try {
        isDefect = sdk instanceof SdkDefect || sdk instanceof ApplicationError
    } catch {
        // allow-silent: A proxy whose prototype check throws is classified as a defect
        isDefect = true
    }
    return Object.freeze({
        tag: identity.tag,
        code: identity.code,
        reason: ownReason(sdk),
        outcome: ownOutcome(sdk),
        status: ownStatus(sdk),
        apiCode: ownApiCode(sdk),
        retryable: isRetryableSdkError(sdk),
        retryAfterMs: ownRetryAfterMs(sdk),
        isDefect,
    })
}

/** Classify a failed write operation into safe retry, definite rejection or uncertain state */
function classifyWrite(error: unknown): WriteClassification {
    if (isRetryable(error)) return "retry"
    const resolvedOutcome = outcome(error)
    if (resolvedOutcome === "notDispatched" || resolvedOutcome === "rejected") return "rejected"
    if (resolvedOutcome === "unknown") return "uncertain"
    const cause = causeOf(error)
    if (cause === undefined) {
        const sdk = sdkErrorOf(error)
        try {
            if (sdk instanceof ConfigurationError || sdk instanceof HelperError || sdk instanceof AssetUrlError)
                return "rejected"
        } catch {
            // allow-silent: A proxy whose prototype check throws falls back to uncertain
        }
    }
    return "uncertain"
}

/**
 * Handlers for errors.match, keyed by each possible error's _tag, plus an optional _ fallback
 *
 * @category Errors
 */
export type ErrorMatchHandlers<E, R> = {
    readonly [
        K in E extends {
            /** Discriminator of a tagged error */
            readonly _tag: string
        }
            ? E["_tag"]
            : never
    ]?: (
        error: Extract<
            E,
            {
                /** Discriminator selecting this handler */
                readonly _tag: K
            }
        >,
    ) => R
} & {
    /** Called for any value without a matching handler, including non-SDK values */
    readonly _?: (error: unknown) => R
}

/** Call the handler named by the error's _tag, or the _ fallback. Returns the matched handler result when _ is supplied, or the result or undefined otherwise */
const match: ErrorTools["match"] = ((error: unknown, handlers: ErrorMatchHandlers<unknown, unknown>): unknown => {
    let tag: string | undefined
    try {
        if (typeof error === "object" && error !== null) {
            const rawTag = (error as { readonly _tag?: unknown })._tag
            if (typeof rawTag === "string") tag = rawTag
        }
    } catch {
        // allow-silent: A proxy or error whose _tag getter throws falls back to the _ handler
    }
    const handler =
        tag !== undefined && tag !== "_" && Object.hasOwn(handlers, tag)
            ? (handlers as Record<string, ((error: unknown) => unknown) | undefined>)[tag]
            : undefined
    if (handler) return handler(error)
    return handlers._ ? handlers._(error) : undefined
}) as ErrorTools["match"]

/**
 * Helpers for inspecting SDK errors in either entry point
 *
 * @category Errors
 */
export interface ErrorTools {
    /** The recognized Fluxer rejection category of an operation error, such as `"missingPermissions"`, read from its
     * apiError. For an Effect Cause, returns the first recognized category among its Fail reasons, ignoring defects and
     * interruptions. Returns undefined for any other value, including cancellation, closed clients, invalid input and
     * rejections Fluxer did not describe with a recognized code, so one condition works on every error of an operation's Result
     */
    readonly apiCode: (error: unknown) => ApiErrorCode | undefined
    /** Whether the value is an SDK error for an HTTP 404, such as a deleted channel or a member who left.
     * A 404 does not prove that the resource is gone. Fluxer also answers UNKNOWN_CHANNEL for a channel the bot cannot view,
     * even for a short time, and UNKNOWN_MESSAGE for a message the bot cannot read without Read Message History, so do not
     * delete stored settings because of one 404.
     * UNKNOWN_CHANNEL also answers message and reaction requests in a thread from a bot that is no longer in the community,
     * while other requests from such a bot get a 403 missingPermissions.
     * The check reads the error's HTTP status, so it also holds for a 404 that an operation reports with reason
     * rejected, such as messages.send to a missing channel.
     * Pass a resource, such as `"member"` or `"ban"`, to also require that Fluxer named that resource as the missing one,
     * which separates a missing member from a missing guild. A thread counts as a `"channel"`.
     * For an Effect Cause, returns true when any Fail reason matches, ignoring defects and interruptions.
     * A 404 without a recognized Fluxer code is true without a resource and false with one.
     * Returns false for any other value, so one condition works on every error of an operation's Result.
     * Throws HelperError with operation errors.isNotFound and reason resource for a resource that is not a NotFoundResource,
     * which is a defect in the native API. A 404 does not prove that an earlier deletion succeeded
     */
    readonly isNotFound: (error: unknown, resource?: NotFoundResource) => boolean
    /** Whether repeating the same call is safe and may succeed, such as after a rate limit, full local capacity,
     * or a network failure or timeout of a read or of a write that was not sent.
     * A write whose outcome is unknown is not retryable, because Fluxer may already have applied it.
     * Fluxer's answer that its file upload slots stayed busy, marked by details.uploadSlotsBusy, is the one retryable
     * rejection, because Fluxer applied nothing. Wait its retryAfterMs, 5,000 ms, before repeating the call.
     * Other rejections, invalid input, cancellation and closed clients are never retryable, because a closed client
     * cannot send again and a new client is needed.
     * A failed cleanup is never retryable, because its plan works only once.
     * A rate-limited or busy-slot upload that read an attachment from a ReadableStream, marked by details.streamUsed, is
     * not retryable, because the stream is used up. Send it again with a new stream or with the file as bytes.
     * A retryable failure can still require a wait, so first wait errors.retryAfterMs(error) milliseconds when it returns
     * a number.
     * A retryable failure from run needs a new client, because run always closes the client when it ends. Create a new
     * client and call run on it instead of repeating run on the same client.
     * An Effect Cause, such as that of a failed Exit, is retryable only when it has at least one reason and every reason
     * is a retryable failure. A defect, an interruption or an empty Cause gives false, because the work may have stopped
     * part-way.
     * Concurrent forEach and all can drop the reasons of siblings they interrupt, as described for outcome, so for several
     * concurrent writes check each item's own result rather than the combined Cause
     */
    readonly isRetryable: (error: unknown) => boolean
    /** How many milliseconds to wait before repeating the call, as Fluxer or the SDK's own rate limiting requires.
     * It reads the error's retryAfterMs, which every operation error and RateLimitError carries when the wait is known.
     * For a ShardConnectionError it is the wait of the failure that stopped the shard.
     * For an Effect Cause it is the longest wait among its failures, which covers all of them, and defects and
     * interruptions in the Cause are ignored.
     * Returns undefined when there is no usable wait, including for a value that is not an SDK error, so the caller can
     * use its own backoff. It never throws. It does not say whether repeating the call is safe, so check isRetryable too
     */
    readonly retryAfterMs: (error: unknown) => number | undefined
    /** Call the handler named by the error's _tag, or the _ fallback, and return its result.
     * Returns the matched handler's result when `_` is provided, and the result or undefined when `_` is omitted and no handler applies
     */
    readonly match: {
        <E, H extends ErrorMatchHandlers<E, unknown>>(
            error: E,
            handlers: H & {
                /** Called for any value without a matching tag handler */
                readonly _: (error: unknown) => unknown
            } & ([H extends unknown ? Exclude<keyof H, keyof ErrorMatchHandlers<E, unknown>> : never] extends [never]
                    ? {}
                    : Record<
                          H extends unknown ? Exclude<keyof H, keyof ErrorMatchHandlers<E, unknown>> : never,
                          never
                      >),
        ): H extends unknown
            ? {
                  [K in keyof H]-?: NonNullable<H[K]> extends infer Handler
                      ? Handler extends (...args: never[]) => infer Result
                          ? Result
                          : never
                      : never
              }[keyof H]
            : never
        <E, H extends ErrorMatchHandlers<E, unknown>>(
            error: E,
            handlers: H &
                ([H extends unknown ? Exclude<keyof H, keyof ErrorMatchHandlers<E, unknown>> : never] extends [never]
                    ? {}
                    : Record<
                          H extends unknown ? Exclude<keyof H, keyof ErrorMatchHandlers<E, unknown>> : never,
                          never
                      >),
        ):
            | (H extends unknown
                  ? {
                        [K in keyof H]-?: NonNullable<H[K]> extends infer Handler
                            ? Handler extends (...args: never[]) => infer Result
                                ? Result
                                : never
                            : never
                    }[keyof H]
                  : never)
            | undefined
    }
    /** Whether the failed request may have reached Fluxer: `"notDispatched"` when it was not sent, `"rejected"` when
     * Fluxer refused it and `"unknown"` when the result is uncertain, such as a write whose response was lost.
     * An unknown write may already have applied, so check remote state before repeating it.
     * Only `"notDispatched"` shows that a write was not sent. Treat every other value, including undefined, as a write that
     * may have applied, and reconcile before sending it again.
     * Reads the outcome of an SDK error, including a closed client's, and for an Effect Cause the least certain
     * outcome of its failures, where unknown outranks rejected and rejected outranks notDispatched.
     * A Cause covers only the failures it kept. Effect's concurrent forEach and all drop the reasons of siblings that they
     * interrupt, so for several concurrent writes check each item's own result, such as with `{ mode: "result" }` or
     * Effect.result, instead of the combined Cause.
     * Returns undefined when the SDK cannot establish an outcome, so the caller applies its own policy. That holds
     * for errors without an outcome, such as CancelledError, SdkDefect, collector and gateway failures and non-SDK
     * values, and for a Cause that is empty or holds a defect, an interruption or a failure without an outcome.
     * For a multi-step operation the outcome covers the failed step, not the steps before it. The preparation steps of a
     * message send, namely opening a direct message and uploading attachments, count as not sent for the message, so a
     * closure during them reports `"notDispatched"` for the message request even if the earlier step took effect.
     * Wrapping an SDK call in Effect.timeout yields only a TimeoutError, which has no outcome, so pass the operation's
     * timeoutMs option instead to keep it. A default-API CancelledError carries no outcome either
     */
    readonly outcome: (error: unknown) => OperationOutcome | undefined
    /** Required permissions recorded on an SDK missing-permission rejection in `details.requiredPermissions`, as a frozen
     * non-empty array of PermissionName strings.
     * For an Effect Cause, returns the first recorded permission list among its Fail reasons, ignoring defects and
     * interruptions. Returns undefined for any other value and never throws
     */
    readonly requiredPermissions: (error: unknown) => readonly PermissionName[] | undefined
    /** HTTP status code recorded on an SDK error, such as 403, 404, 429 or 503.
     * Excludes gateway-phase ConnectionError close codes such as 4004, which are WebSocket close codes rather than HTTP
     * statuses. For an Effect Cause, returns the first HTTP status among its Fail reasons, ignoring defects and
     * interruptions. Returns undefined for any other value and never throws
     */
    readonly status: (error: unknown) => number | undefined
    /** Return a frozen, PII-free structured summary of any error value or Effect Cause, containing only fixed tag, code,
     * reason, outcome, HTTP status, recognized API code, retryable flag, retry delay and defect flag with no free-text
     * messages, hints or stack traces. For an Effect Cause with no SDK failure reason, inspects the first SDK error
     * defect for tag, code, reason, status and apiCode while keeping isDefect true, retryable false, outcome undefined
     * and retryAfterMs undefined. Never throws
     */
    readonly inspect: (error: unknown) => ErrorSummary
    /** Whether the value is an SDK error or Effect Cause representing a permission or access refusal: Recognized API code
     * `missingPermissions` or `missingAccess`, a refusal listing `requiredPermissions`, or a bare HTTP 403 rejection
     * without a Fluxer error code (excluding AttachmentDownloadError and OAuthOperationError). Non-permission rejections
     * such as `twoFactorRequired`, `communicationDisabled` and `cannotSendMessagesToUser` return false. For an Effect
     * Cause, returns true when any Fail reason matches, ignoring defects and interruptions. Never throws
     */
    readonly isMissingPermissions: (error: unknown) => boolean
    /** Whether the value is an SDK error or Effect Cause representing a rate limit: HTTP status 429, local
     * RateLimitError, recognized API code `rateLimited`, or an operation or member-chunk failure with reason
     * `"rateLimit"`. For an Effect Cause, returns true when any Fail reason matches, ignoring defects and interruptions.
     * Never throws
     */
    readonly isRateLimited: (error: unknown) => boolean
    /** Extract the string failure reason recorded on an SDK error (such as `"rateLimit"`, `"notFound"` or `"input"`),
     * unwrapping ShardConnectionError. For an Effect Cause, returns the first reason among its Fail reasons, ignoring
     * defects and interruptions. Returns undefined for any other value and never throws
     */
    readonly reason: (error: unknown) => string | undefined
    /** Classify a failed write operation as `"retry"` when repeating the call is safe, `"rejected"` when the write
     * definitely did not apply and should not be repeated unchanged, or `"uncertain"` when the write may have applied
     * and remote state must be checked first. Never throws
     */
    readonly classifyWrite: (error: unknown) => WriteClassification
}

/**
 * Error helpers that classify, inspect and match errors through apiCode, classifyWrite, inspect, isMissingPermissions,
 * isNotFound, isRateLimited, isRetryable, outcome, reason, requiredPermissions, retryAfterMs, status and match.
 * To print an error, use describeError
 *
 * @example
 * ```ts
 * import { describeError, errors, type Client } from "@neontechspace/fluxerly"
 *
 * export async function sendWithOneRetry(client: Client, channelId: string) {
 *     let sent = await client.messages.send(channelId, { content: "Hello" })
 *     if (sent.isErr() && errors.isRetryable(sent.error)) {
 *         // A rate limit or busy upload slots name a wait that must pass before the call is repeated
 *         const waitMs = errors.retryAfterMs(sent.error)
 *         if (waitMs !== undefined) await new Promise((resolve) => setTimeout(resolve, waitMs))
 *         sent = await client.messages.send(channelId, { content: "Hello" })
 *     }
 *     if (sent.isErr() && errors.isNotFound(sent.error, "channel")) return console.warn("The channel was not found")
 *     if (sent.isErr() && errors.apiCode(sent.error) === "missingPermissions") return console.warn("The bot cannot post here")
 *     if (sent.isErr() && errors.outcome(sent.error) === "rejected")
 *         return console.warn("Fluxer refused the message", describeError(sent.error))
 *     if (sent.isErr() && errors.outcome(sent.error) !== "notDispatched")
 *         return console.warn("The message may have been sent, so check the channel before sending it again")
 *     // Only a request that was not dispatched is safe to send again
 *     if (sent.isErr())
 *         errors.match(sent.error, {
 *             MessageError: (error) => console.warn("The message was not sent", error.reason),
 *             _: (error) => console.error(describeError(error)),
 *         })
 * }
 * ```
 *
 * @category Errors
 */
export const errors: ErrorTools = Object.freeze({
    apiCode,
    classifyWrite,
    inspect,
    isMissingPermissions,
    isNotFound,
    isRateLimited,
    isRetryable,
    match,
    outcome,
    reason,
    requiredPermissions,
    retryAfterMs,
    status,
})
