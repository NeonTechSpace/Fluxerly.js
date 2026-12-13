import type { ApiErrorDetail } from "./api-errors.js"
import type { InputValidationDetail } from "./input-validation.js"
import { CloseCode, closeCodeInfo } from "#sdk/internal/protocol/gateway"
import { maskDetails, maskedSummary, maskText, maskValue } from "#sdk/internal/masking"

/**
 * Settings shared by SDK error constructors
 *
 * @category Errors
 */
export interface FluxerlyErrorOptions {
    /** Stable dotted identifier for this failure, such as configuration.invalid or guild.rateLimit */
    readonly code: string
    /** Actionable next step for a person reading the error, when the SDK can suggest one */
    readonly hint?: string | undefined
    /** Underlying failure, exposed as the standard ES2022 cause property */
    readonly cause?: unknown
    /** Safe structured facts about the failure, without credentials or private payloads */
    readonly details?: Readonly<Record<string, unknown>> | undefined
}

/**
 * The JSON form of an SDK error, produced by toJSON. Credential patterns are masked in error names, messages and
 * details, including summarized causes. SDK codes remain fixed identifiers
 *
 * @category Errors
 */
export interface FluxerlyErrorJson {
    /** Error class discriminator, such as GuildOperationError */
    readonly _tag: string
    /** Error name, normally equal to _tag */
    readonly name: string
    /** Stable dotted failure code */
    readonly code: string
    /** Human-readable message */
    readonly message: string
    /** Actionable next step, when available */
    readonly hint?: string
    /** Safe structured facts about the failure */
    readonly details: Readonly<Record<string, unknown>>
    /** Summary of the underlying cause, when one was retained */
    readonly cause?:
        | FluxerlyErrorJson
        | {
              /** Name of a non-SDK cause, or Non-Error value (string) and similar for a cause that is not an Error */
              readonly name: string
              /** Message of a non-SDK cause, or its text form when it is not an Error */
              readonly message: string
              /** Summary of an Error cause's own cause, when it has one, up to the same nesting limit as SDK causes */
              readonly cause?: FluxerlyErrorJson["cause"]
          }
}

function causeJson(cause: unknown, depth: number): NonNullable<FluxerlyErrorJson["cause"]> {
    try {
        if (cause instanceof FluxerlyError && depth < 5) return errorJson(cause, depth + 1)
        if (cause instanceof Error) {
            const summary = { name: maskText(String(cause.name)), message: maskText(String(cause.message)) }
            return depth < 5 ? { ...summary, ...nestedCauseJson(cause, depth) } : summary
        }
    } catch {
        // allow-silent: an Error whose name or message getters throw is summarized by the guarded fallback below
    }
    return {
        name: `Non-Error value (${cause === null ? "null" : typeof cause})`,
        message: maskValue(cause),
    }
}

/** The summary of an ordinary Error's own cause, or nothing when it has none or reading it throws */
function nestedCauseJson(error: Error, depth: number): { readonly cause?: FluxerlyErrorJson["cause"] } {
    let nested: unknown
    try {
        nested = error.cause
    } catch {
        // allow-silent: a throwing cause getter leaves the outer Error's own summary intact
        return {}
    }
    return nested === undefined ? {} : { cause: causeJson(nested, depth + 1) }
}

function errorJson(error: FluxerlyError, depth: number): FluxerlyErrorJson {
    let tag = "FluxerlyError"
    try {
        if (typeof error._tag === "string" && error._tag.length > 0) tag = error._tag
    } catch {
        // allow-silent: A throwing _tag getter falls back to the generic SDK error tag
    }
    let name = tag
    try {
        name = maskText(String(error.name))
    } catch {
        // allow-silent: A throwing name getter falls back to the safe tag
    }
    let code = "sdk.unknown"
    try {
        if (typeof error.code === "string") code = error.code
    } catch {
        // allow-silent: A throwing code getter falls back to a safe placeholder code
    }
    let message = ""
    try {
        message = maskText(String(error.message))
    } catch {
        // allow-silent: A throwing message getter falls back to an empty message
    }
    let hint: string | undefined
    try {
        if (typeof error.hint === "string") hint = maskText(error.hint)
    } catch {
        // allow-silent: A throwing hint getter omits hint while keeping the rest of the JSON summary intact
    }
    let details: Readonly<Record<string, unknown>> = Object.freeze({})
    try {
        details = maskDetails(error.details)
    } catch {
        // allow-silent: A throwing details getter falls back to an empty details record
    }
    let cause: unknown
    try {
        cause = error.cause
    } catch {
        // allow-silent: A throwing cause getter omits cause while keeping the rest of the JSON summary intact
    }
    return {
        _tag: tag,
        name,
        code,
        message,
        ...(hint === undefined ? {} : { hint }),
        details,
        ...(cause === undefined ? {} : { cause: causeJson(cause, depth) }),
    }
}

const customInspectSymbol = /* @__PURE__ */ Symbol.for("nodejs.util.inspect.custom")

const inspectLocalMisuseTags = /* @__PURE__ */ new Set([
    "ConfigurationError",
    "HelperError",
    "AssetUrlError",
    "ApplicationError",
    "SdkDefect",
])

function inspectConnectionRetryLine(
    tag: string,
    fields: { readonly phase?: unknown; readonly closeCode?: unknown; readonly status?: unknown },
    wait: number | undefined,
): string | undefined {
    if (tag === "RateLimitError")
        return wait !== undefined ? `Safe to retry after ${wait} ms` : "Safe to retry after waiting"
    if (tag === "ConnectionTimeoutError") return "Safe to retry (create a new client if run ended)"
    if (tag === "AuthenticationError") return "Do not retry unchanged"
    if (tag !== "ConnectionError") return undefined
    const retryable =
        fields.phase === "gateway" && typeof fields.closeCode === "number"
            ? closeCodeInfo(fields.closeCode).action !== "fatal"
            : fields.phase === "rest" && typeof fields.status === "number"
              ? fields.status === 429 || fields.status >= 500
              : true
    return retryable ? "Safe to retry (create a new client if run ended)" : "Do not retry unchanged"
}

function inspectOperationRetryLine(
    details: Readonly<Record<string, unknown>>,
    fields: { readonly outcome?: unknown; readonly reason?: unknown },
    wait: number | undefined,
): string | undefined {
    const outcome = fields.outcome
    const read = details.read === true
    if (details.streamUsed === true)
        return wait !== undefined
            ? `Wait ${wait} ms, then retry with a new stream or bytes`
            : "Do not retry with the same stream (create a new stream or pass bytes)"
    if (details.uploadSlotsBusy === true || fields.reason === "rateLimit")
        return wait !== undefined ? `Safe to retry after ${wait} ms` : "Safe to retry after waiting"
    if (
        fields.reason === "busy" ||
        ((fields.reason === "network" || fields.reason === "timeout") && (outcome !== "unknown" || read))
    )
        return "Safe to retry"
    if (outcome === "unknown" && !read)
        return "Do not retry blindly (outcome is unknown and the change may have been applied)"
    return outcome === "rejected" || outcome === "notDispatched" ? "Do not retry unchanged" : undefined
}

/** Build a crisp masked retry guidance line for custom Node inspection, without importing internal/logging */
function inspectRetryLine(error: FluxerlyError, seen = new Set<object>(), depth = 0): string | undefined {
    if (depth > 8 || seen.has(error)) return undefined
    seen.add(error)
    if (inspectLocalMisuseTags.has(error._tag)) return undefined
    const fields = error as unknown as {
        readonly outcome?: unknown
        readonly reason?: unknown
        readonly phase?: unknown
        readonly retryAfterMs?: unknown
        readonly closeCode?: unknown
        readonly status?: unknown
        readonly failure?: unknown
    }
    if (error._tag === "ShardConnectionError" && fields.failure instanceof FluxerlyError)
        return inspectRetryLine(fields.failure, seen, depth + 1)
    const outcome = fields.outcome
    const read = error.details.read === true
    const wait =
        typeof fields.retryAfterMs === "number" && Number.isFinite(fields.retryAfterMs) && fields.retryAfterMs >= 0
            ? fields.retryAfterMs
            : undefined
    if (error._tag === "MessageCleanupError" && fields.phase === "cleanup")
        return outcome === "unknown"
            ? "Do not retry blindly (outcome is unknown and this preview plan is single-use)"
            : "Do not retry unchanged (this preview plan is single-use)"
    if (error._tag === "ClientClosedError")
        return outcome === "unknown" && !read
            ? "Do not retry blindly (outcome is unknown and the change may have been applied)"
            : "Do not retry on this client (create a new client)"
    if (error._tag === "CancelledError") return "Do not retry blindly if a write was already sent"
    return (
        inspectConnectionRetryLine(error._tag, fields, wait) ?? inspectOperationRetryLine(error.details, fields, wait)
    )
}

/** Format validation items from apiError.validationErrors or inputValidation for custom Node inspection */
function inspectValidationLines(error: FluxerlyError): readonly string[] {
    const fields = error as unknown as {
        readonly apiError?: ApiErrorDetail | null
        readonly inputValidation?: InputValidationDetail | null
    }
    const lines: string[] = []
    const apiItems = fields.apiError?.validationErrors
    if (Array.isArray(apiItems) && apiItems.length > 0) {
        for (const item of apiItems) {
            const path = typeof item.path === "string" && item.path.length > 0 ? maskText(item.path) : "input"
            const explanation = typeof item.explanation === "string" ? maskText(item.explanation) : ""
            const code =
                typeof item.providerCode === "string" && item.providerCode.length > 0
                    ? ` (${maskText(item.providerCode)})`
                    : ""
            lines.push(`    - ${path}: ${explanation}${code}`)
        }
        return lines
    }
    const input = fields.inputValidation
    if (input !== null && input !== undefined) {
        const path = typeof input.path === "string" && input.path.length > 0 ? maskText(input.path) : "input"
        const explanation = typeof input.explanation === "string" ? maskText(input.explanation) : ""
        const constraint =
            typeof input.constraint === "string" && input.constraint.length > 0
                ? ` (${maskText(input.constraint)})`
                : ""
        lines.push(`    - ${path}: ${explanation}${constraint}`)
    }
    return lines
}

/** Crisp masked multi-line summary for Node's util.inspect and console.error */
function formatErrorInspect(error: FluxerlyError): string {
    try {
        const lines = [`${maskText(error.name)} [${error.code}]: ${maskText(error.message)}`]
        if (typeof error.hint === "string" && error.hint.length > 0) lines.push(`  Hint: ${maskText(error.hint)}`)
        const retry = inspectRetryLine(error)
        if (retry !== undefined) lines.push(`  Retry: ${retry}`)
        const validation = inspectValidationLines(error)
        if (validation.length > 0) {
            lines.push("  Validation:")
            lines.push(...validation)
        }
        return lines.join("\n")
    } catch {
        // allow-silent: Hostile getters or proxies on an SDK error fall back to a safe non-throwing summary
        let tag = "FluxerlyError"
        try {
            if (typeof error._tag === "string" && error._tag.length > 0) tag = maskText(error._tag)
        } catch {
            // allow-silent: Throwing _tag getter keeps the generic fallback label
        }
        return `${tag}: [uninspectable error]`
    }
}

/**
 * Base class for every error the SDK returns, throws or reports, in both entry points.
 * Narrow a specific failure with its readonly _tag, read code for a stable identifier and hint for a suggested fix.
 * The standard cause property keeps the underlying failure when the SDK retained one, and details holds safe structured facts.
 * Messages the SDK writes and details never include tokens or other credentials.
 * ApplicationError and SdkDefect messages quote application-supplied error text with credential patterns masked, while
 * the cause property keeps the original value unchanged.
 * Use describeError for a readable multi-line summary, and toJSON for a structured summary whose names, messages and
 * details, including those in the cause chain, have credential patterns masked. Built-in JSON log output uses the LogRecord shape instead
 *
 * @category Errors
 */
export abstract class FluxerlyError extends Error {
    /** Discriminator that identifies the concrete error class */
    abstract readonly _tag: string
    /** Stable dotted identifier for this failure, suitable for alerts and metrics */
    readonly code: string
    /** Actionable next step for a person reading the error, or undefined when the SDK has no suggestion */
    readonly hint: string | undefined
    /** Frozen safe structured facts about the failure, without credentials or private payloads */
    readonly details: Readonly<Record<string, unknown>>

    constructor(message: string, options: FluxerlyErrorOptions) {
        super(message, options.cause === undefined ? undefined : { cause: options.cause })
        this.code = options.code
        this.hint = options.hint
        this.details = Object.freeze({ ...options.details })
    }

    /** Return a plain JSON-safe summary with tag, code, message, hint, masked details and a summarized cause chain.
     * Credential patterns in names, messages and details are masked, while the original cause remains unchanged
     */
    toJSON(): FluxerlyErrorJson {
        return errorJson(this, 0)
    }
}

Object.defineProperty(FluxerlyError.prototype, customInspectSymbol, {
    value(this: FluxerlyError): string {
        return formatErrorInspect(this)
    },
    configurable: true,
    writable: true,
})

/**
 * Whether a request may have reached Fluxer.
 * The outcome notDispatched means it was not sent, rejected means Fluxer refused it, and unknown means the result is uncertain.
 * A server error is unknown, except Fluxer's answer that its file upload slots stayed busy.
 * The SDK recognizes it only when all of these hold: The request was a multipart request with file parts, as inline uploads and webhook messages send, and not an upload plan or a signed upload, the status is 503, Fluxer's error code is SERVICE_UNAVAILABLE, and the Retry-After header is exactly 5.
 * Fluxer sends that answer while reading the files, before applying anything, so a recognized one is rejected and sending again after retryAfterMs cannot duplicate the write.
 * Such a failure sets details.uploadSlotsBusy, and unlike other rejections it is retryable for errors.isRetryable, unless the call read a stream source, marked by details.streamUsed, which needs a fresh stream.
 * A write with an unknown outcome may already have applied, so reconcile remote state before repeating it.
 * A read with an unknown outcome cannot have changed remote state and is safe to repeat.
 * A rejection does not prove rollback
 *
 * @category Errors
 */
export type OperationOutcome = "notDispatched" | "rejected" | "unknown"

/**
 * Why a remote operation failed.
 * The reason input means local validation failed, busy means local request capacity was full, and notFound means HTTP 404.
 * A 404 does not prove that an earlier deletion succeeded.
 * The reason rejected means Fluxer refused the request, or with outcome notDispatched that the SDK refused it before
 * sending because a permission is missing. The reason network is a transport failure, response means unusable success data,
 * timeout means the deadline expired, and rateLimit means the wait the server required could not be completed.
 * A connection lost while a response body arrives is a network failure.
 * HTTP failures keep their status, never their response bodies
 *
 * @category Errors
 */
export type OperationReason =
    "input" | "busy" | "notFound" | "rejected" | "network" | "response" | "timeout" | "rateLimit"

/**
 * Constructor settings shared by resource operation errors, such as GuildOperationError and MessageOperationError
 *
 * @category Errors
 */
export interface OperationErrorOptions<Operation extends string, Reason extends string = OperationReason> {
    /** The failed step */
    readonly operation: Operation
    /** Failure category */
    readonly reason: Reason
    /** Whether the request may have reached Fluxer */
    readonly outcome: OperationOutcome
    /** HTTP status when available. Defaults to null */
    readonly status?: number | null | undefined
    /** Usable server-required retry wait in milliseconds. Defaults to null */
    readonly retryAfterMs?: number | null | undefined
    /** Safe classification of a Fluxer rejection. Defaults to null */
    readonly apiError?: ApiErrorDetail | null | undefined
    /** Safe explanation of locally invalid input. Defaults to null */
    readonly inputValidation?: InputValidationDetail | null | undefined
    /**
     * Fluxer error code that this SDK version does not recognize, recorded as details.providerCode and named in the
     * message. Kept only when apiError is null and the code is an uppercase code of at most 64 characters. Defaults to null
     */
    readonly providerCode?: string | null | undefined
    /**
     * For reason response, the response field path or named check that failed, such as type or channelMismatch.
     * Recorded as details.responseField and named in the message. Defaults to null
     */
    readonly responseField?: string | null | undefined
    /** Whether the failed request only read data, so even an unknown outcome cannot have changed remote state.
     * A read is recorded as details.read and keeps network and timeout failures retryable. Defaults to false
     */
    readonly read?: boolean | undefined
    /** Whether a rate-limited upload, or one Fluxer refused because its upload slots stayed busy, read an attachment
     * from a ReadableStream, which cannot be read again. Recorded as details.streamUsed. It makes errors.isRetryable
     * false, because repeating the same call would send the used stream. Send again with a new stream or with the file
     * as bytes. Defaults to false
     */
    readonly streamUsed?: boolean | undefined
    /** Whether Fluxer refused a multipart upload because its file upload slots stayed busy, the answer OperationOutcome
     * describes. Recorded as details.uploadSlotsBusy. Fluxer applied nothing, so errors.isRetryable returns true for it
     * unless streamUsed is set. Defaults to false
     */
    readonly uploadSlotsBusy?: boolean | undefined
    /** Underlying failure retained as the error's cause */
    readonly cause?: unknown
}

/**
 * Suggest the next step for an operation failure from its reason, outcome and retry wait. Rejections are left to
 * apiErrorHint, which knows Fluxer's code and the HTTP status
 *
 * @internal
 */
export function operationHint(
    reason: string,
    outcome: string,
    retryAfterMs: number | null,
    { read = false, streamUsed = false }: { readonly read?: boolean; readonly streamUsed?: boolean } = {},
): string | undefined {
    if (reason === "rateLimit" && streamUsed)
        return retryAfterMs !== null && retryAfterMs > 0
            ? `The upload was rate-limited. Wait at least ${retryAfterMs} ms, then send it again with a new stream or with the file as bytes`
            : "The upload was rate-limited. Wait briefly, then send it again with a new stream or with the file as bytes"
    if (reason === "rateLimit")
        return retryAfterMs !== null && retryAfterMs > 0
            ? `The request was rate-limited. Wait at least ${retryAfterMs} ms before retrying`
            : "The request was rate-limited. Wait before retrying"
    if (outcome === "unknown" && !read) return "Check whether Fluxer applied the change before repeating it"
    return reasonHints[reason]
}

/** Next steps for failure reasons that need no knowledge of Fluxer's answer */
const reasonHints: Readonly<Record<string, string | undefined>> = {
    busy: "Send fewer requests at once, wait for pending requests to finish, or raise rest.maxQueued, rest.queuedJsonMaxBytes or uploads.maxBytes before retrying",
    input: "Correct the invalid input. Nothing was sent to Fluxer",
    network: "Check network access to Fluxer, then retry",
    timeout: "Retry, or pass a larger timeoutMs",
    notConnected:
        "Connect the client and wait until the community's shard is ready before calling this, and check that this client owns that shard",
    connectionLost: "Retry after the shard reconnects",
    response:
        "Fluxer's answer changed shape, or a test fixture is wrong. Check the fixture, or report this error with details.responseField when it is present",
    tooLarge: "Raise maxBytes if the attachment is expected to be this large",
    untrustedUrl: "Pass an attachment URL received from this client's Fluxer instance",
    overflow: "Read the batches faster, or raise maxPendingBytes",
    filter: "Make the filter return true or false without throwing",
    closed: "Create a new client to run this again",
}

/** @internal Build the frozen details shared by resource operation errors */
export function operationDetails(fields: Record<string, unknown>): Record<string, unknown> {
    const details: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(fields)) if (value !== null && value !== undefined) details[key] = value
    return details
}

/** A client setting or operation option is invalid before the requested work starts.
 * Use field to identify the setting without exposing its rejected value
 *
 * @category Errors
 */
export class ConfigurationError extends FluxerlyError {
    /** Discriminator for narrowing a local configuration failure */
    readonly _tag = "ConfigurationError"

    constructor(
        /** The invalid option or containing object, including unsupported cache keys, without its rejected value */
        readonly field:
            | "configuration"
            | "instance"
            | "logging"
            | "level"
            | "categories"
            | "debug"
            | "format"
            | "sink"
            | "dedupe"
            | "unsafe"
            | "gateway"
            | "onMalformedDispatch"
            | "e2eeCapable"
            | "mobile"
            | "latitude"
            | "longitude"
            | "overflow"
            | "childOutput"
            | "token"
            | "connection"
            | "sharding"
            | "totalShards"
            | "shardIds"
            | "shardId"
            | "startupTimeoutMs"
            | "maxStartupAttempts"
            | "event"
            | "handler"
            | "eventOptions"
            | "concurrency"
            | "partition"
            | "partitionReady"
            | "maxPendingMessages"
            | "maxPendingBytes"
            | "maxPendingChanges"
            | "cacheObserverOptions"
            | "onError"
            | "observe"
            | "cache"
            | "uploads"
            | "messages"
            | "guilds"
            | "members"
            | "roles"
            | "emojis"
            | "stickers"
            | "channels"
            | "users"
            | "directMessages"
            | "maxEntries"
            | "maxBytes"
            | "maxAgeMs"
            | "kind"
            | "limit"
            | "key"
            | "collectorOptions"
            | "channelId"
            | "guildId"
            | "filter"
            | "onReaction"
            | "onMessage"
            | "pages"
            | "paginateOptions"
            | "confirmOptions"
            | "askOptions"
            | "userId"
            | "parse"
            | "approveEmoji"
            | "cancelEmoji"
            | "removeClicks"
            | "includeRemovals"
            | "emoji"
            | "signal"
            | "maxMessages"
            | "maxReactions"
            | "message"
            | "timeoutMs"
            | "idleMs"
            | "messageFields"
            | "commands"
            | "help"
            | "prefix"
            | "parser"
            | "command"
            | "aliases"
            | "cooldown"
            | "supervisor"
            | "assignments"
            | "childId"
            | "entry"
            | "restart"
            | "maxAttempts"
            | "minDelayMs"
            | "maxDelayMs"
            | "identify"
            | "minimumSpacingMs"
            | "processes"
            | "shardsPerProcess"
            | "diagnosticsIntervalMs"
            | "shutdownTimeoutMs"
            | "drainMs"
            | "childEnvironment"
            | "args"
            | "execArgv"
            | "ignoredEvents"
            | "flags"
            | "presence"
            | "sessions"
            | "recovery"
            | "attemptTimeoutMs"
            | "healthyResetMs"
            | "schedule"
            | "rest"
            | "transport"
            | "mediaConcurrency"
            | "maxQueued"
            | "queuedJsonMaxBytes"
            | "defaultTimeoutMs"
            | "fetch"
            | "webSocket"
            | "userAgent"
            | "middleware"
            | "listener"
            | "next"
            | "task"
            | "delayMs"
            | "intervalMs"
            | "name"
            | "embed"
            | "embedField"
            | "tts"
            | "teardown"
            | "cooldownStore"
            | "hungHandlerMs"
            | "rateLimitCoordinator"
            | "coordinatorTimeoutMs"
            | "snapshotStore"
            | "watchdogMs"
            | "compress"
            | "voiceStates",
        /** Explanation of the accepted setting, without its rejected value */
        message: string,
        /** Optional suggested fix and underlying cause */
        options?: { readonly hint?: string | undefined; readonly cause?: unknown },
    ) {
        super(message, {
            code: "configuration.invalid",
            hint: options?.hint,
            cause: options?.cause,
            details: { field },
        })
        this.name = "ConfigurationError"
    }
}

/** Identifies the default API call during which an SdkDefect was observed.
 * This attribution does not establish whether a dispatched server mutation took effect or was rolled back
 *
 * @category Errors
 */
export type Operation =
    | "attachments.download"
    | "attachments.stream"
    | import("./attachments.js").AttachmentRefreshOperation
    | "instance.resolve"
    | "presence.set"
    | "presence.setMembers"
    | "cache.entries"
    | "cache.exportSnapshot"
    | "cache.importSnapshot"
    | "users.getSelf"
    | "directMessages.send"
    | import("./application.js").BotApplicationOperation
    | import("./gifts.js").GiftOperation
    | "oauth.create"
    | import("./oauth.js").OAuthOperation
    | import("./counts.js").CountOperation
    | "members.iterateChunks"
    | import("./users.js").UserOperation
    | import("./webhooks.js").WebhookOperation
    | "createWebhookClient"
    | import("./channels.js").ChannelOperation
    | import("./guilds.js").GuildOperation
    | import("./rest.js").RestOperation
    | import("./gateway.js").GatewayOperation
    | "gateway.send"
    | "gateway.requestForumUnreads"
    | "gateway.updateSubscriptions"
    | "gateway.getReadyInfo"
    | "gateway.getSessionId"
    | import("./voice.js").VoiceOperation
    | "logging.configure"
    | "cache.onChange"
    | import("./pagination.js").PaginationOperation
    | "createClient"
    | "supervisor.create"
    | "supervisor.start"
    | "supervisor.waitForClose"
    | "supervisor.waitForReady"
    | "supervisor.shutdown"
    | "supervisor.broadcast"
    | "supervisor.requestForGuild"
    | "supervisor.restartChild"
    | "supervisor.rollingRestart"
    | "supervisor.child.run"
    | "commands"
    | "connect"
    | "run"
    | "runBot"
    | "waitForClose"
    | "waitFor"
    | "shutdown"
    | "on"
    | "onMany"
    | "subscribe"
    | "schedule"
    | "next"
    | "send"
    | "forward"
    | "reply"
    | "typing"
    | "keepTyping"
    | "fetch"
    | "publish"
    | "fetchCrosspostSource"
    | "messages.get"
    | "messages.getOrFetch"
    | "fetchHistory"
    | "previewCleanup"
    | "search"
    | "fetchReactionUsers"
    | "fetchPollVoters"
    | "endPoll"
    | "fetchHasReaction"
    | "pin"
    | "unpin"
    | "fetchPins"
    | "addReaction"
    | "removeReaction"
    | "removeUserReaction"
    | "clearReaction"
    | "clearReactions"
    | "edit"
    | "delete"
    | "deleteAttachment"
    | "deleteMany"
    | "deleteOwnMessages"
    | "cleanup"
    | "subscription.waitForClose"
    | "collect"
    | "collector.result"
    | "collectReactions"
    | "reactionCollector.result"
    | "paginate"
    | "confirm"
    | "ask"

const rejectedTokenHint =
    "Check the whole bot token and the application owner's account standing. A valid token can be rejected if that account is closed, disabled or limited (ACCOUNT_LIMITED), which a new token cannot fix. The rejection alone does not identify the cause. The SDK does not retry it"

/** Suggested next step for a discovery or gateway connection failure */
function connectionErrorHint(
    phase: "discovery" | "gateway",
    reason: "network" | "protocol" | "closed",
    status: number | null,
): string {
    if (phase === "gateway") {
        if (status === CloseCode.authenticationFailed) return rejectedTokenHint
        if (status === CloseCode.shardingRequired)
            return 'Set sharding to "auto", or configure sharding with a larger totalShards'
        if (status === CloseCode.invalidShard) return "Check the configured shard IDs and total shard count"
        if (status === CloseCode.invalidApiVersion)
            return "Check instance.url and update @neontechspace/fluxerly if Fluxer changed its gateway API version"
        if (status === CloseCode.unknownOpcode || status === CloseCode.decodeError)
            return "Check any gateway.send payloads and gateway.ignoredEvents settings. Older Fluxer instances limit gateway payloads to 4,096 bytes"
        if (status === CloseCode.notAuthenticated && reason === "closed")
            return "The gateway closed before Identify or Resume arrived in time. Check any sharding.identify coordinator delay, then create a new client to reconnect"
        if (status === CloseCode.notAuthenticated || status === CloseCode.alreadyAuthenticated)
            return "This is a gateway session state error. Create a new client to reconnect, or report it with describeError if it repeats"
        if (status === CloseCode.invalidPayload || status === CloseCode.messageTooBig)
            return "The received gateway frame failed local UTF-8 or size checks, so the SDK stopped retrying. Report it with describeError if the Fluxer instance sent valid data"
        if (reason === "closed") return "The gateway connection closed. Create a new client before calling run again"
        if (reason === "protocol")
            return "The gateway sent data the SDK could not decode. Report this error with describeError and details if Fluxer's gateway payloads changed"
        return "Check network access to the Fluxer instance, then retry"
    }
    if (reason === "network" && status !== null && status < 500)
        return "Check instance.url, because the discovery endpoint returned a client error status"
    if (reason === "protocol")
        return "Check instance.url and proxy redirects, because the endpoint did not return a valid Fluxer discovery document"
    if (reason === "closed") return "Create a new client to connect again"
    return "Check network access to the Fluxer instance, then retry"
}

/** Fluxer rejected the bot token during connection startup or recovery.
 * Check the token and the application owner's account standing before connecting again.
 * A closed or disabled owner account can cause rejection of a valid token, and a new token does not fix that account standing.
 * The rejection alone does not identify the cause. The SDK does not retry this rejection unchanged
 *
 * @category Errors
 */
export class AuthenticationError extends FluxerlyError {
    /** Discriminator for identifying a rejected bot credential */
    readonly _tag = "AuthenticationError"
    constructor() {
        super("Fluxer rejected the bot token", {
            code: "auth.rejected",
            hint: rejectedTokenHint,
        })
        this.name = this._tag
    }
}

/** Instance discovery or the gateway connection failed.
 * Inspect phase, reason and status to distinguish network failure, invalid protocol data and gateway closure.
 * The message includes a reviewed Fluxer close-code explanation when available, but no Fluxer response body or close-reason text.
 * An explanation does not establish whether the session can resume or whether the SDK will retry.
 * Local gateway receive-limit and UTF-8 failures use reason protocol and status 1009 and 1007 respectively.
 * These failures and binary frames do not retry automatically. No rejected payload is retained.
 * Other invalid frame or session data, such as a frame that is not JSON or a sequence that goes backwards, is retried with a
 * new session. Three such failures in a row without a healthy connection between them end the shard with reason protocol.
 * A malformed event body follows gateway.onMalformedDispatch instead.
 * Protocol failures name the violated opcode, dispatch type or field path in details when the SDK identified one
 *
 * @category Errors
 */
export class ConnectionError extends FluxerlyError {
    /** Discriminator for identifying an expected discovery or gateway connection failure */
    readonly _tag = "ConnectionError"
    constructor(
        /** The transport stage that failed */
        readonly phase: "discovery" | "gateway",
        /** Network failure, invalid protocol data, or a closed gateway connection */
        readonly reason: "network" | "protocol" | "closed",
        /** HTTP status during discovery or WebSocket close code at the gateway, including local receive rejection, or null when unavailable */
        readonly status: number | null = null,
        /** Optional protocol facts and underlying transport cause */
        options?: {
            /** Safe protocol facts such as opcode, dispatch type, field path or transport error code */
            readonly details?: Readonly<Record<string, string | number | boolean>> | undefined
            readonly cause?: unknown
            readonly hint?: string | undefined
        },
    ) {
        super(connectionErrorMessage(phase, reason, status, options?.details?.detail), {
            code: `connection.${phase}.${reason}`,
            hint: options?.hint ?? connectionErrorHint(phase, reason, status),
            cause: options?.cause,
            details: { phase, reason, ...(status === null ? {} : { status }), ...options?.details },
        })
        this.name = this._tag
    }
}

/** What went wrong, then the close code or HTTP status in parentheses */
function connectionErrorMessage(
    phase: "discovery" | "gateway",
    reason: "network" | "protocol" | "closed",
    status: number | null,
    detail: string | number | boolean | undefined,
): string {
    const known = phase === "gateway" && status !== null ? closeCodeInfo(status) : undefined
    const specific = detail === undefined ? undefined : String(detail)
    const general =
        phase === "discovery"
            ? {
                  network:
                      status === null
                          ? "The instance could not be reached"
                          : "The instance answered with an error status",
                  protocol:
                      status !== null && status >= 300 && status < 400
                          ? "The instance redirected too often or to an unusable location"
                          : "The instance returned an unusable discovery document",
                  closed: "The client shut down before discovery finished",
              }[reason]
            : {
                  network: "A network error interrupted the gateway connection",
                  protocol: "The gateway sent data that the SDK cannot use",
                  closed: "The gateway closed the connection",
              }[reason]
    const sentence = specific === undefined ? undefined : `${specific.charAt(0).toUpperCase()}${specific.slice(1)}`
    const what = known ? `${known.meaning}${sentence === undefined ? "" : `. ${sentence}`}` : (sentence ?? general)
    const code =
        status === null
            ? ""
            : phase === "gateway"
              ? ` (close code ${status}${known && known.name !== "UNKNOWN" ? ` ${known.name}` : ""})`
              : ` (HTTP ${status})`
    return `Fluxer ${phase === "gateway" ? "gateway connection" : "instance discovery"} failed: ${what}${code}`
}

/** Gateway startup or explicit instance discovery exceeded its time budget.
 * Required cleanup is still awaited, so completion can occur after timeoutMs has elapsed
 *
 * @category Errors
 */
export class ConnectionTimeoutError extends FluxerlyError {
    /** Discriminator for identifying an expired connection or discovery deadline */
    readonly _tag = "ConnectionTimeoutError"
    constructor(
        /** Connection or discovery budget in milliseconds, not a guarantee of completion before cleanup finishes */
        readonly timeoutMs: number,
    ) {
        super(`The connection to Fluxer was not ready within ${timeoutMs} ms`, {
            code: "connection.timeout",
            hint: "Check network access to the Fluxer instance, or raise the timeout that expired, usually connection.startupTimeoutMs",
            details: { timeoutMs },
        })
        this.name = this._tag
    }
}

/** Discovery HTTP or the gateway imposed a connection rate limit.
 * When retryAfterMs is available, wait at least that duration before another manual attempt
 *
 * @category Errors
 */
export class RateLimitError extends FluxerlyError {
    /** Discriminator for identifying a connection rate limit */
    readonly _tag = "RateLimitError"
    constructor(
        /** Whether discovery HTTP or the gateway imposed the limit */
        readonly source: "http" | "gateway",
        /** Server-required wait in milliseconds, or null when no usable duration was supplied */
        readonly retryAfterMs: number | null,
    ) {
        super(
            `Fluxer rate-limited the ${source === "gateway" ? "gateway connection" : "connection setup request"}${retryAfterMs === null ? " without saying how long to wait" : ` (retry after ${retryAfterMs} ms)`}`,
            {
                code: "ratelimit.connection",
                hint:
                    source === "gateway"
                        ? retryAfterMs !== null && retryAfterMs > 0
                            ? `Wait at least ${retryAfterMs} ms before connecting again. After a failed run, create a new client`
                            : "Wait before connecting again. After a failed run, create a new client"
                        : operationHint("rateLimit", "notDispatched", retryAfterMs),
                details: { source, ...(retryAfterMs === null ? {} : { retryAfterMs }) },
            },
        )
        this.name = this._tag
    }
}

/** A configured gateway shard failed startup or permanently lost its established connection.
 * Use shardId to identify the local connection and failure to inspect its expected cause, which is also the error's cause.
 * The client waits for its other shards to clean up before returning this failure.
 * This does not undo delivered events or dispatched HTTP work
 *
 * @category Errors
 */
export class ShardConnectionError extends FluxerlyError {
    /** Discriminator for narrowing a failure attributed to one local shard */
    readonly _tag = "ShardConnectionError"
    constructor(
        /** The locally assigned shard whose connection failed */
        readonly shardId: number,
        /** Original SDK-owned expected failure, without private upstream payloads */
        readonly failure: AuthenticationError | ConnectionError | ConnectionTimeoutError | RateLimitError,
    ) {
        super(`Shard ${shardId} stopped: ${failure.message}`, {
            code: "connection.shard",
            hint: failure.hint,
            cause: failure,
            details: { shardId },
        })
        this.name = this._tag
    }
}

/** A competing connection operation already owns the client, so this call did not take ownership.
 * The rejected call does not cancel or close the existing connection work
 *
 * @category Errors
 */
export class ClientBusyError extends FluxerlyError {
    /** Discriminator for identifying competing connection ownership */
    readonly _tag = "ClientBusyError"
    constructor() {
        super("The client is already connecting or connected", {
            code: "client.busy",
            hint: "Call connect or run once per client, and await that call instead of starting another",
        })
        this.name = this._tag
    }
}

/**
 * The client is permanently closing or closed, so reconnecting requires a new client.
 * A REST call that this error ends reports whether its request may have reached Fluxer in outcome, so a write cut off
 * in flight is not repeated blindly. An OAuth request that closure cuts off in flight fails with OAuthOperationError reason
 * network and outcome unknown instead
 *
 * @category Errors
 */
export class ClientClosedError extends FluxerlyError {
    /** Discriminator for identifying permanent client closure */
    readonly _tag = "ClientClosedError"
    /** Whether the REST request that this closure ended may have reached Fluxer.
     * The outcome is notDispatched when the client was already closed or the request was still queued, rejected when
     * closure came while waiting out a rate limit before a retry, and unknown when the request was in flight.
     * An unknown write may already have applied, so check remote state before repeating it with a new client.
     * The preparation steps of a message send, namely opening a direct message and uploading attachments, count as not
     * sent for the message, so a closure during them reports notDispatched for the message request even if the earlier
     * step took effect.
     * Undefined for closures that are not a REST request, such as gateway commands, collectors, waits, counts, member
     * chunks, downloads and connecting. Also recorded as details.outcome when defined
     */
    readonly outcome: OperationOutcome | undefined
    constructor(
        /** Settings for the closure. The outcome defaults to undefined and read to false */
        options?: {
            /** Whether the closed REST request may have reached Fluxer */
            readonly outcome?: OperationOutcome | undefined
            /** Whether the closed REST request was a read, which cannot have changed anything. Recorded as details.read
             * when true, and a read gets no hint to check whether Fluxer applied a change
             */
            readonly read?: boolean | undefined
        },
    ) {
        const outcome = options?.outcome
        const read = options?.read === true
        super(
            outcome === "unknown" && !read
                ? "The client is shutting down or has shut down, so it cannot do more work. The change may still have been applied"
                : "The client is shutting down or has shut down, so it cannot do more work",
            {
                code: "client.closed",
                hint:
                    outcome === "unknown" && !read
                        ? "Check whether Fluxer applied the change before repeating it with a new client"
                        : "Create a new client to connect again",
                details:
                    outcome === undefined && !read
                        ? undefined
                        : { ...(outcome === undefined ? {} : { outcome }), ...(read ? { read } : {}) },
            },
        )
        this.outcome = outcome
        this.name = this._tag
    }
}

/** A default API operation was cancelled through its signal.
 * The SDK returns this expected failure after required cleanup, not as proof that remote work was undone.
 * Cancellation combined with an unexpected cleanup failure rejects with SdkDefect instead
 *
 * @category Errors
 */
export class CancelledError extends FluxerlyError {
    /** Error tag for identifying cancellation in the default API */
    readonly _tag = "CancelledError"
    constructor(
        /** The cancelled default API call, recorded as details.operation and named in the message. Defaults to undefined */
        operation?: Operation,
    ) {
        super(
            `${operation === undefined ? "The operation" : `The operation ${operation}`} was cancelled before it finished`,
            {
                code: "operation.cancelled",
                hint: "Its AbortSignal was aborted. Signals that the SDK passes to handlers abort when the client shuts down, so this is expected during shutdown. Cancellation does not undo a write that was already sent",
                details: operation === undefined ? undefined : { operation },
            },
        )
        this.name = this._tag
    }
}

/** Short masked text for an application-thrown value. Never throws, including for null, symbols and hostile proxies */
function thrownText(value: unknown): string {
    // Masked before it is cut, so the cut cannot shorten a credential below the length a rule recognizes, and before
    // it is quoted, because quoting escapes the quotes that the text rules read
    if (typeof value === "string") {
        const masked = maskText(value)
        return JSON.stringify(masked.length > 200 ? `${masked.slice(0, 200)}…` : masked)
    }
    let error = false
    try {
        error = value instanceof Error
    } catch {
        // allow-silent: a proxy that rejects prototype inspection is described as a non-Error object below
    }
    if (error) return maskedSummary(value)
    return typeof value === "object" && value !== null ? "a non-Error object" : maskValue(value)
}

/** The masked message of an application fault, usually an ApplicationError, or a guarded description of another value */
function defectMessage(value: unknown): string {
    try {
        if (value instanceof Error) return maskText(String(value.message))
    } catch {
        // allow-silent: an Error whose message getter throws is described by the guarded fallback below
    }
    return thrownText(value)
}

/** An application callback invoked by the SDK failed, threw or rejected.
 * The runBot function returns it as an expected failure, with source "runBot setup", when its setup callback fails,
 * and with source "runBot commands" when its commands register callback throws.
 * Where the SDK cannot return a typed failure, such as a default keepTyping task, it appears as a fault inside SdkDefect.
 * The original failure or thrown value is the cause. Handler, filter and collector callback failures are reported with
 * their original value through FailureReport or their own error types instead
 *
 * @category Errors
 */
export class ApplicationError extends FluxerlyError {
    /** Discriminator for a failure thrown by application code rather than the SDK */
    readonly _tag = "ApplicationError"
    constructor(
        /** Names the application callback that failed, such as runBot setup or keepTyping task */
        readonly source: string,
        /** The original thrown or rejected value */
        cause: unknown,
    ) {
        super(`Application callback ${source} failed: ${thrownText(cause)}`, {
            code: "application.callbackFailed",
            hint: `Fix the ${source} callback. The error's cause is the value it threw`,
            cause,
            details: { source },
        })
        this.name = this._tag
    }
}

/**
 * Expected startup or terminal connection failures, excluding cancellation and SDK defects
 *
 * @category Errors
 */
export type ConnectionFailure =
    AuthenticationError | ConnectionError | ConnectionTimeoutError | RateLimitError | ShardConnectionError
/**
 * Expected connect and run failures, with default API methods adding CancelledError to their result union
 *
 * @category Errors
 */
export type ConnectError = ConnectionFailure | ClientBusyError | ClientClosedError

/** Details of what caused an SdkDefect in the default API.
 * Failure holds an expected SDK or application-setup failure, Defect holds an unexpected fault with its original value, and Interruption marks cancellation.
 * More than one entry can describe both the original failure and a cleanup fault.
 * Effect reports an expected failure that occurs together with a fault as a fault too, so that failure appears as a Defect
 * entry holding the expected SDK error
 *
 * @category Errors
 */
export type DefectReason =
    | {
          /** This cause entry retains an expected failure */
          readonly kind: "Failure"
          /** Typed expected failure preserved alongside the unexpected fault, including ApplicationError from runBot setup or command registration */
          readonly failure:
              | ConnectError
              | ConfigurationError
              | ApplicationError
              | import("./message-errors.js").EventReadError
              | import("./message-errors.js").EventWaitError
              | import("./message-errors.js").MessageError
              | import("./message-errors.js").MessageOperationError
              | import("./message-cleanup.js").MessageCleanupError
              | import("./guilds.js").GuildOperationError
              | import("./channels.js").ChannelOperationError
              | import("./webhooks.js").WebhookOperationError
              | import("./users.js").UserOperationError
              | import("./application.js").BotApplicationOperationError
              | import("./gifts.js").GiftOperationError
              | import("./gateway.js").GatewayOperationError
              | import("./gateway.js").GatewaySendError
              | import("./oauth.js").OAuthOperationError
              | import("./rest.js").RestRequestError
              | import("./counts.js").CountOperationError
              | import("./member-chunks.js").MemberChunkError
              | import("./presence.js").PresenceError
              | import("./voice.js").VoiceError
              | import("./pagination.js").PaginationError
              | import("./collectors.js").CollectorError
              | import("./attachments.js").AttachmentDownloadFailure
              | import("./attachments.js").AttachmentRefreshFailure
              | import("./supervisor.js").SupervisorError
              | import("./supervisor.js").SupervisorChildError
              | CancelledError
              | import("./bot-runner.js").CriticalWorkerStoppedError
      }
    | {
          /** An unexpected fault occurred */
          readonly kind: "Defect"
          /**
           * The original fault value. An application callback failure is an ApplicationError naming the callback, and a
           * throw while the SDK read caller-supplied input, such as from a property getter or a caller AbortSignal
           * listener method, is the thrown value itself
           */
          readonly defect: unknown
          /**
           * Where the fault came from. The value application means an application callback failed or reading caller-supplied
           * options or input threw, and sdk means any other fault, including one in SDK work that runs between those reads
           */
          readonly origin: "application" | "sdk"
      }
    | {
          /** Cancellation interrupted work, possibly alongside another failure */
          readonly kind: "Interruption"
      }

/**
 * An unexpected fault thrown or rejected by the default API instead of returned as a typed error result.
 * Client creation throws synchronously, while asynchronous operations reject.
 * This includes expected failures or cancellation combined with an unexpected cleanup fault.
 * Effect reports an expected failure that occurs together with a fault as a fault too, so its entry has kind Defect and
 * holds the expected SDK error.
 * The first fault the application raised or that is not an expected SDK error, such as a cleanup fault, is the standard
 * cause property and names the message and code. Reasons list every failure, fault and interruption entry.
 * A fault from an application callback, such as a default keepTyping task, is an ApplicationError with origin application.
 * A throw while the SDK reads caller-supplied options or input, such as from a property getter or a caller AbortSignal
 * listener method, keeps the thrown value as the cause with origin application. Either application origin sets code
 * application.defect instead of sdk.defect. A fault in SDK work around those reads, such as building a command registry
 * or a client logger, keeps origin sdk.
 * The native entry point uses Effect causes rather than wrapping them in this exception
 *
 * @category Errors
 */
export class SdkDefect extends FluxerlyError {
    /** Discriminator for an unexpected fault in the default API */
    readonly _tag = "SdkDefect"
    constructor(
        /** Public call during which the fault was observed, not proof that a server mutation was rolled back */
        readonly operation: Operation = "createClient",
        /** Cause entries, which can include both the primary failure and cleanup faults */
        readonly reasons: readonly DefectReason[] = [],
    ) {
        // An expected failure that Effect reported as a fault only accompanies the actual fault, which names the defect
        const faults = reasons.filter((reason) => reason.kind === "Defect")
        const fault =
            faults.find((reason) => reason.origin === "application" || !expectedSdkError(reason.defect)) ?? faults[0]
        const application = fault?.kind === "Defect" && fault.origin === "application"
        super(
            application
                ? `Application failure during ${operation}: ${defectMessage(fault.defect)}`
                : `Unexpected SDK failure during ${operation}${fault?.kind === "Defect" ? `: ${thrownText(fault.defect)}` : ""}`,
            {
                code: application ? "application.defect" : "sdk.defect",
                hint: application
                    ? "Fix the application callback or the input property getter that raised the cause"
                    : "This is an SDK or cleanup fault. Report it with the output of describeError",
                cause:
                    fault?.kind === "Defect"
                        ? fault.defect
                        : reasons.find((reason) => reason.kind === "Failure")?.failure,
                details: { operation, reasons: reasons.map((reason) => reason.kind) },
            },
        )
        this.reasons = Object.freeze([...reasons])
        this.name = "SdkDefect"
    }
}

/** @internal Whether a fault value is an expected SDK error, which Effect reports as a fault when another fault occurs with it */
export function expectedSdkError(value: unknown): boolean {
    try {
        return value instanceof FluxerlyError && !(value instanceof SdkDefect) && !(value instanceof ApplicationError)
    } catch {
        // allow-silent: A proxy that rejects prototype inspection is an application value, not an SDK error
        return false
    }
}
