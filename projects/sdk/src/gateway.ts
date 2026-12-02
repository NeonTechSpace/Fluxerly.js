import type { ClientClosedError } from "./errors.js"
import { operationErrorFields, operationErrorSettings, operationErrorText, type ApiErrorDetail } from "./api-errors.js"
import {
    FluxerlyError,
    operationDetails,
    type OperationErrorOptions,
    type OperationOutcome,
    type OperationReason,
} from "./errors.js"
import { freezeInputValidationDetail, type InputValidationDetail } from "./input-validation.js"

/**
 * Session start limit values reported by Fluxer's GET /gateway/bot response.
 * The object is frozen and reflects the values returned by that single fresh read
 *
 * @category Client and lifecycle
 */
export interface GatewaySessionStartLimit {
    /** Total session starts reported for the window */
    readonly total: number
    /** Remaining session starts reported for the window */
    readonly remaining: number
    /** Milliseconds until the reported limit resets. Fluxer names it reset_after */
    readonly resetAfterMs: number
    /** Maximum concurrent Identify requests reported by Fluxer. Fluxer names it max_concurrency */
    readonly maxConcurrency: number
}

/**
 * Gateway connection guidance returned by gateway.fetchBot from GET /gateway/bot.
 * The object is frozen and never cached, because the URL, recommended shard count and session start limits are live server state
 *
 * @category Client and lifecycle
 */
export interface GatewayBotInfo {
    /** WebSocket URL (ws or wss) for connecting to the gateway */
    readonly url: string
    /** Recommended shard count for this bot token, at least 1 */
    readonly shards: number
    /** Session start limit values reported by Fluxer. Fluxer names it session_start_limit */
    readonly sessionStartLimit: GatewaySessionStartLimit
}

/**
 * Operation name included in gateway HTTP read failures
 *
 * @category Errors
 */
export type GatewayOperation = "gateway.fetchBot"

/**
 * The SDK could not read bot gateway information from Fluxer.
 * Local input checks, the connection, the deadline or an unusable Fluxer response stopped the read.
 * Metadata includes no credentials or upstream response bodies.
 * This read cannot modify remote state, even when its request outcome is unknown
 *
 * @category Errors
 */
export class GatewayOperationError extends FluxerlyError {
    /** Stable expected-failure discriminator */
    readonly _tag = "GatewayOperationError"
    /** Requested operation */
    readonly operation: GatewayOperation
    /** Input validation, full local capacity, HTTP 404 or another rejection, network failure, invalid response, deadline expiry or rate limit */
    readonly reason: OperationReason
    /** Whether the request may have reached Fluxer, described by {@link OperationOutcome}.
     * The failed operation only reads, so even an unknown outcome cannot have changed remote state
     */
    readonly outcome: OperationOutcome
    /** HTTP status when received, otherwise null */
    readonly status: number | null
    /** Fluxer's retry delay in milliseconds when usable, otherwise null */
    readonly retryAfterMs: number | null
    /** Reviewed Fluxer rejection detail, or null when no safe classification is available */
    readonly apiError: ApiErrorDetail | null
    /** Safe explanation of the locally invalid property, or null when no input problem could be identified */
    readonly inputValidation: InputValidationDetail | null

    /** Create the failure from its operation, reason and outcome, with optional status, retry wait, API detail, input detail and cause */
    constructor(options: OperationErrorOptions<GatewayOperation>) {
        const fields = operationErrorFields(options)
        super(operationErrorText("Gateway", fields), operationErrorSettings("gateway", fields, options.cause))
        this.operation = fields.operation
        this.reason = fields.reason
        this.outcome = fields.outcome
        this.status = fields.status
        this.retryAfterMs = fields.retryAfterMs
        this.apiError = fields.apiError
        this.inputValidation = freezeInputValidationDetail(fields.inputValidation)
        this.name = this._tag
    }
}

/**
 * Expected gateway HTTP read failures in both APIs.
 * The Effect API reports interruption in its Cause. The default API can also return CancelledError
 *
 * @category Errors
 */
export type GatewayOperationFailure = GatewayOperationError | ClientClosedError

/**
 * Why gateway.send did not hand a command to the shard's connection.
 * The reason input means the shard ID, opcode or data is malformed, cannot be encoded as JSON, or encodes to more than
 * Fluxer's 16,384-byte message limit. The reason reserved means the opcode belongs to the SDK-managed session
 * (heartbeat, Identify or Resume) or is a reserved or server-only opcode that Fluxer answers by closing the connection.
 * The reason notOwned means this client does not own the shard, and notReady means the shard is not currently
 * Connected or lost its connection before the command reached the socket.
 * The reason busy means 500 earlier gateway.send commands on that shard are still waiting for the pacing budget.
 * Cancelling an unsent command immediately releases its queue capacity, even while the pacing window is full.
 * None of these failures sent anything
 *
 * @category Errors
 */
export class GatewaySendError extends FluxerlyError {
    /** Stable expected-failure discriminator */
    readonly _tag = "GatewaySendError"
    /** Local shard the command was for, or null when the supplied shard ID was not a non-negative integer */
    readonly shardId: number | null
    /** Requested opcode, or null when the supplied opcode was not a non-negative integer */
    readonly opcode: number | null
    /** Why the command was not sent */
    readonly reason: "input" | "reserved" | "notOwned" | "notReady" | "busy"
    /** Safe explanation of the invalid argument for reason input, otherwise null. It never contains the rejected value */
    readonly inputValidation: InputValidationDetail | null

    /** Describe a command that was not sent. Construction has no side effects */
    constructor(options: {
        /** Why the command was not sent */
        readonly reason: GatewaySendError["reason"]
        /** Local shard ID, or null when the supplied value was not a valid shard ID. Defaults to null */
        readonly shardId?: number | null | undefined
        /** Requested opcode, or null when the supplied value was not a valid opcode. Defaults to null */
        readonly opcode?: number | null | undefined
        /** Safe input detail for reason input. Defaults to null */
        readonly inputValidation?: InputValidationDetail | null | undefined
        /** Underlying failure retained as the error's cause, such as a JSON encoding error */
        readonly cause?: unknown
    }) {
        const { reason, shardId = null, opcode = null, inputValidation = null } = options
        const target = shardId === null ? "the requested shard" : `shard ${shardId}`
        super(
            `Gateway command${opcode === null ? "" : ` with opcode ${opcode}`} was not sent on ${target}: ${
                // The input detail names the invalid argument, such as an unsupported option
                reason === "input" && inputValidation !== null ? inputValidation.explanation : explanations[reason]
            }`,
            {
                code: `gateway.send.${reason}`,
                hint:
                    reason === "input" && inputValidation?.path
                        ? `Correct ${inputValidation.path}. Nothing was sent to Fluxer`
                        : hints[reason],
                cause: options.cause,
                details: operationDetails({
                    reason,
                    shardId,
                    opcode,
                    inputPath: inputValidation?.path,
                    inputConstraint: inputValidation?.constraint,
                }),
            },
        )
        this.name = this._tag
        this.shardId = shardId
        this.opcode = opcode
        this.reason = reason
        this.inputValidation = freezeInputValidationDetail(inputValidation)
    }
}

const explanations: Record<GatewaySendError["reason"], string> = {
    input: "The shard ID, opcode or command data is invalid",
    reserved: "The SDK manages this opcode itself, or Fluxer closes the connection when a client sends it",
    notOwned: "This client does not run the shard",
    notReady: "The shard is not connected",
    busy: "Too many earlier commands are waiting, because the SDK sends at most 500 commands per minute on each connection",
}

const hints: Record<GatewaySendError["reason"], string> = {
    input: "Pass a non-negative integer shard ID and opcode, and JSON data that encodes to at most 16,384 bytes with its opcode",
    reserved: "Use the SDK's own methods, such as presence.set, instead of sending session opcodes",
    notOwned:
        "Send on a shard listed in client.shards. Use snowflakes.shardFor(guildId, totalShards) to find the shard that owns a community",
    notReady: "Retry after the shard is Connected again, for example after observing client state",
    busy: "Wait for earlier gateway.send operations to complete before sending more",
}

/**
 * One post entry inside a FORUM_UNREADS gateway dispatch, answering opcode 28 Request Forum Unreads.
 * Carries either count (messages after the requested ackMessageId, capped at 25 by Fluxer) or `missing: true` when the
 * request supplied no valid ackMessageId for that post
 *
 * @category Events and collectors
 */
export interface ForumUnreadEntry {
    /** Forum or media post thread ID */
    readonly threadId: string
    /** Unread message count after ackMessageId, capped at 25 by Fluxer. Omitted when missing is true */
    readonly count?: number
    /** True when the request supplied no valid ackMessageId for this post. Omitted when count is present */
    readonly missing?: true
}

/**
 * Frozen FORUM_UNREADS gateway dispatch returned in answer to opcode 28 Request Forum Unreads
 *
 * @category Events and collectors
 */
export interface ForumUnreads {
    /** Community ID owning the forum or media channel */
    readonly guildId: string
    /** Forum or media channel ID */
    readonly channelId: string
    /** One frozen unread entry per requested post found in the channel */
    readonly threads: readonly ForumUnreadEntry[]
}

/**
 * One post target inside a client.gateway.requestForumUnreads command
 *
 * @category Client and lifecycle
 */
export interface ForumUnreadsThreadInput {
    /** Post thread ID inside the forum or media channel, as a positive canonical decimal ID */
    readonly threadId: string
    /** Optional last-acknowledged message ID in the post, as a positive canonical decimal ID */
    readonly ackMessageId?: string
}

/**
 * Input for client.gateway.requestForumUnreads, sending opcode 28 Request Forum Unreads on the community's owning shard
 *
 * @category Client and lifecycle
 */
export interface ForumUnreadsRequest {
    /** Community ID owning the forum or media channel, as a positive canonical decimal ID */
    readonly guildId: string
    /** Forum or media channel ID, as a positive canonical decimal ID */
    readonly channelId: string
    /** Between 1 and 40 unique posts to check */
    readonly threads: readonly ForumUnreadsThreadInput[]
}

/**
 * Inclusive zero-based member list window [start, end] for an opcode 14 Lazy Request channel subscription.
 * Requires 0 <= start <= end <= 100,000 and end - start <= 99
 *
 * @category Client and lifecycle
 */
export type GuildMemberListRange = readonly [start: number, end: number]

/**
 * Per-community subscription options for opcode 14 Lazy Request through client.gateway.updateSubscriptions.
 * Covers all ten Fluxer guild subscription fields
 *
 * @category Client and lifecycle
 */
export interface GuildSubscriptionInput {
    /** Whether the community is active for this session */
    readonly active?: boolean
    /** Whether to request a GUILD_SYNC dispatch for this community */
    readonly sync?: boolean
    /** Whether to receive TYPING_START dispatches for this community, overriding active */
    readonly typing?: boolean
    /** Member list viewport ranges keyed by channel ID. At most 50 channels per community, at most 10 ranges per
     * channel, each [start, end] with 0 <= start <= end <= 100,000 and end - start <= 99. Maps to wire
     * member_list_channels
     */
    readonly memberListChannels?: Readonly<Record<string, readonly GuildMemberListRange[]>>
    /** Explicit member user IDs to subscribe to for presence and updates, at most 1,000 per community */
    readonly members?: readonly string[]
    /** Open channel or public thread ID for a visiting session, or null to clear it. Maps to wire focused_channel_id */
    readonly focusedChannelId?: string | null
    /** Whether to subscribe to thread events in this community */
    readonly threads?: boolean
    /** Thread IDs whose full member lists to subscribe to, at most 10 per community. Maps to wire thread_member_lists */
    readonly threadMemberLists?: readonly string[]
    /** Stage audience list viewport ranges keyed by stage channel ID. At most 1 stage channel per community and at most
     * 3 ranges, each [start, end] with 0 <= start <= end <= 100,000 and end - start <= 99. An empty object drops the
     * subscription. Maps to wire stage_audience
     */
    readonly stageAudience?: Readonly<Record<string, readonly GuildMemberListRange[]>>
    /** Stage channel IDs to watch in a large community, at most 2 per community. Each update replaces the list, and an
     * empty array clears it. Maps to wire stage_watch
     */
    readonly stageWatch?: readonly string[]
}

/**
 * Community-keyed map of opcode 14 Lazy Request subscription updates passed to client.gateway.updateSubscriptions
 *
 * @category Client and lifecycle
 */
export type GuildSubscriptionsInput = Readonly<Record<string, GuildSubscriptionInput>>

/**
 * Expected gateway.send failures in both APIs
 *
 * @category Errors
 */
export type GatewaySendFailure = GatewaySendError | ClientClosedError
