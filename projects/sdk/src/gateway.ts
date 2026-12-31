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
import { CloseCode, IdentifyFlag as InternalIdentifyFlag, Opcode } from "./internal/protocol/gateway.js"
import type { User } from "./users.js"
import type { RtcRegion } from "./voice.js"

/**
 * Fluxer gateway protocol-v1 opcodes.
 * Session-managed opcodes (Heartbeat, Identify and Resume), reserved opcodes and server-only opcodes cannot be sent
 * through client.gateway.send
 *
 * @category Client and lifecycle
 */
export const GatewayOpcode: Readonly<{
    /** Server-sent gateway event dispatch (0) */
    readonly Dispatch: 0
    /** Bidirectional keepalive heartbeat (1) */
    readonly Heartbeat: 1
    /** Client-sent initial session handshake (2) */
    readonly Identify: 2
    /** Client-sent bot presence update (3) */
    readonly PresenceUpdate: 3
    /** Client-sent voice channel join, update or disconnect (4) */
    readonly VoiceStateUpdate: 4
    /** Client-sent session resume handshake (6) */
    readonly Resume: 6
    /** Server-sent request to reconnect and resume (7) */
    readonly Reconnect: 7
    /** Client-sent guild member chunk request (8) */
    readonly RequestGuildMembers: 8
    /** Server-sent session invalidation notice (9) */
    readonly InvalidSession: 9
    /** Server-sent handshake greeting with heartbeat interval (10) */
    readonly Hello: 10
    /** Server-sent heartbeat acknowledgement (11) */
    readonly HeartbeatAck: 11
    /** Server-sent refused voice or stage command error frame (12) */
    readonly GatewayError: 12
    /** Bidirectional peer-to-peer voice signaling relay (13) */
    readonly VoiceSignal: 13
    /** Client-sent lazy community subscription update (14) */
    readonly MemberSubscriptions: 14
    /** Client-sent guild member and online count request (15) */
    readonly RequestGuildCounts: 15
    /** Client-sent channel member count request (16) */
    readonly RequestChannelMemberCounts: 16
    /** Client-sent request to start a screen share on Fluxer's new voice system (18). It needs a voice
     * connection there, which a bot opens with fluxerVoice in voice.join. Without one Fluxer answers with STREAM_DELETE. Where
     * that voice system is off, Fluxer closes the connection with 4001, which the SDK does not reconnect from. The answers
     * arrive as raw events
     */
    readonly StreamCreate: 18
    /** Client-sent request to end or stop watching a screen share (19). The notes of StreamCreate apply */
    readonly StreamDelete: 19
    /** Client-sent request to watch a screen share (20). The notes of StreamCreate apply */
    readonly StreamWatch: 20
    /** Client-sent request for a screen share's new voice server (21). The notes of StreamCreate apply */
    readonly StreamPing: 21
    /** Client-sent pause change of the sender's screen share (22). The notes of StreamCreate apply */
    readonly StreamSetPaused: 22
    /** Client-sent forum thread unread count request (28) */
    readonly RequestForumUnreads: 28
    /** Client-sent request for communities' soundboard sounds (31). While the instance has its soundboard off, Fluxer
     * closes the connection with 4001, which the SDK does not reconnect from. Prefer soundboard.fetchAll
     */
    readonly RequestSoundboardSounds: 31
}> = Object.freeze({
    Dispatch: Opcode.dispatch,
    Heartbeat: Opcode.heartbeat,
    Identify: Opcode.identify,
    PresenceUpdate: Opcode.presenceUpdate,
    VoiceStateUpdate: Opcode.voiceStateUpdate,
    Resume: Opcode.resume,
    Reconnect: Opcode.reconnect,
    RequestGuildMembers: Opcode.requestGuildMembers,
    InvalidSession: Opcode.invalidSession,
    Hello: Opcode.hello,
    HeartbeatAck: Opcode.heartbeatAck,
    GatewayError: Opcode.gatewayError,
    VoiceSignal: Opcode.voiceSignal,
    MemberSubscriptions: Opcode.memberSubscriptions,
    RequestGuildCounts: Opcode.requestGuildCounts,
    RequestChannelMemberCounts: Opcode.requestChannelMemberCounts,
    StreamCreate: Opcode.streamCreate,
    StreamDelete: Opcode.streamDelete,
    StreamWatch: Opcode.streamWatch,
    StreamPing: Opcode.streamPing,
    StreamSetPaused: Opcode.streamSetPaused,
    RequestForumUnreads: Opcode.requestForumUnreads,
    RequestSoundboardSounds: Opcode.requestSoundboardSounds,
})

/**
 * One known Fluxer gateway protocol-v1 opcode value
 *
 * @category Client and lifecycle
 */
export type GatewayOpcodeValue = (typeof GatewayOpcode)[keyof typeof GatewayOpcode]

/**
 * WebSocket and Fluxer gateway close codes recognized by the SDK
 *
 * @category Client and lifecycle
 */
export const GatewayCloseCode: Readonly<{
    /** Normal WebSocket closure (1000) */
    readonly Normal: 1000
    /** Gateway restart or endpoint going away (1001) */
    readonly GoingAway: 1001
    /** WebSocket protocol error (1002) */
    readonly ProtocolError: 1002
    /** Connection dropped without a close frame (1006) */
    readonly Abnormal: 1006
    /** Invalid UTF-8 or payload encoding (1007) */
    readonly InvalidPayload: 1007
    /** Frame exceeded WebSocket receive size limit (1009) */
    readonly MessageTooBig: 1009
    /** Internal gateway error (1011) */
    readonly ServerError: 1011
    /** Unspecified gateway error (4000) */
    readonly UnknownError: 4000
    /** Unsupported gateway opcode or missing command data (4001) */
    readonly UnknownOpcode: 4001
    /** Invalid payload encoding, size, compression or command fields (4002) */
    readonly DecodeError: 4002
    /** Command sent before session authentication completed (4003) */
    readonly NotAuthenticated: 4003
    /** Rejected bot token or account authentication failure (4004) */
    readonly AuthenticationFailed: 4004
    /** Duplicate Identify or Resume on an already authenticated socket (4005) */
    readonly AlreadyAuthenticated: 4005
    /** Rejected heartbeat or resume sequence number (4007) */
    readonly InvalidSequence: 4007
    /** Connection, payload or session-start rate limit exceeded (4008) */
    readonly RateLimited: 4008
    /** Session timed out without a timely heartbeat (4009) */
    readonly SessionTimeout: 4009
    /** Invalid shard ID or total shard count (4010) */
    readonly InvalidShard: 4010
    /** Shard exceeded Fluxer's community limit and requires more shards (4011) */
    readonly ShardingRequired: 4011
    /** Absent or unsupported gateway API version (4012) */
    readonly InvalidApiVersion: 4012
}> = Object.freeze({
    Normal: CloseCode.normal,
    GoingAway: CloseCode.goingAway,
    ProtocolError: CloseCode.protocolError,
    Abnormal: CloseCode.abnormal,
    InvalidPayload: CloseCode.invalidPayload,
    MessageTooBig: CloseCode.messageTooBig,
    ServerError: CloseCode.serverError,
    UnknownError: CloseCode.unknownError,
    UnknownOpcode: CloseCode.unknownOpcode,
    DecodeError: CloseCode.decodeError,
    NotAuthenticated: CloseCode.notAuthenticated,
    AuthenticationFailed: CloseCode.authenticationFailed,
    AlreadyAuthenticated: CloseCode.alreadyAuthenticated,
    InvalidSequence: CloseCode.invalidSequence,
    RateLimited: CloseCode.rateLimited,
    SessionTimeout: CloseCode.sessionTimeout,
    InvalidShard: CloseCode.invalidShard,
    ShardingRequired: CloseCode.shardingRequired,
    InvalidApiVersion: CloseCode.invalidApiVersion,
})

/**
 * One known WebSocket or Fluxer gateway close code value
 *
 * @category Client and lifecycle
 */
export type GatewayCloseCodeValue = (typeof GatewayCloseCode)[keyof typeof GatewayCloseCode]

/**
 * Fluxer Identify session flag bits.
 * The SDK always enables StageChannels (16) and exposes DebounceMessageReactions (2) and StageVoiceStates (64) through
 * gateway.flags
 *
 * @category Client and lifecycle
 */
export const IdentifyFlags: Readonly<{
    /** Buffer reaction additions for 650 ms and flush multi-reaction runs as messageReactionAddMany (2) */
    readonly DebounceMessageReactions: 2
    /** Client-rollout bit for channel thread support (4) */
    readonly ChannelThreads: 4
    /** User-only guild visits feature bit (8) */
    readonly GuildVisits: 8
    /** Opt in to stage channel dispatches and stage voice joins (16) */
    readonly StageChannels: 16
    /** User sessions with the favorites collection enabled (32) */
    readonly Favorites: 32
    /** Opt in to every stage voice state, the audience included, where the instance has Fluxer's new voice system on (64) */
    readonly StageVoiceStates: 64
}> = Object.freeze({
    DebounceMessageReactions: InternalIdentifyFlag.debounceMessageReactions,
    ChannelThreads: InternalIdentifyFlag.channelThreads,
    GuildVisits: InternalIdentifyFlag.guildVisits,
    StageChannels: InternalIdentifyFlag.stageChannels,
    Favorites: InternalIdentifyFlag.favorites,
    StageVoiceStates: InternalIdentifyFlag.stageVoiceStates,
})

/**
 * One known Fluxer Identify session flag bit
 *
 * @category Client and lifecycle
 */
export type IdentifyFlag = (typeof IdentifyFlags)[keyof typeof IdentifyFlags]

/**
 * Member list update operation mode for opcode 14 Lazy Request memberListOps
 *
 * @category Client and lifecycle
 */
export const MemberListOps: Readonly<{
    /** Deliver full range replacement SYNC operations (0) */
    readonly Sync: 0
    /** Deliver incremental ordered list operations (INSERT, UPDATE, DELETE, INVALIDATE and SYNC) (1) */
    readonly Ordered: 1
}> = Object.freeze({
    Sync: 0,
    Ordered: 1,
})

/**
 * One supported MemberListOps mode value for opcode 14 Lazy Request
 *
 * @category Client and lifecycle
 */
export type MemberListOpsMode = (typeof MemberListOps)[keyof typeof MemberListOps]

/**
 * Frozen metadata observed from one shard's latest accepted gateway READY dispatch.
 * Session credentials are deliberately excluded from this snapshot so it stays safe to inspect and serialize.
 * Read the shard's current session ID explicitly through client.gateway.getSessionId instead
 *
 * @category Client and lifecycle
 */
export interface GatewayReadyInfo {
    /** Local shard ID that received this READY dispatch */
    readonly shardId: number
    /** Client-wide ShardState.sessionEpoch assigned to this session */
    readonly sessionEpoch: number
    /** Negotiated gateway API version from READY.version, falling back to READY.v when absent */
    readonly version?: number
    /** Authenticated bot account decoded from READY.user, omitted when incomplete or absent */
    readonly user?: User
    /** Number of communities listed in READY.guilds for this shard, when supplied */
    readonly guildCount?: number
    /** Voice regions advertised in READY.rtc_regions, frozen in received order */
    readonly rtcRegions: readonly RtcRegion[]
    /** Country code of the connecting address from READY.country_code, when supplied */
    readonly countryCode?: string
    /** Country code detected by IP geolocation, null when unknown, omitted when absent */
    readonly geoipCountryCode?: string | null
    /** Latitude of the connecting address as a decimal string, when supplied */
    readonly latitude?: string
    /** Longitude of the connecting address as a decimal string, when supplied */
    readonly longitude?: string
    /** The gateway always sends true in READY.stage_channels. Older gateways that omit it report false here */
    readonly stageChannels: boolean
    /** The gateway always sends true in READY.stage_channels_everyone. A community can still have
     * GuildFeatures.StageChannelsDisabled. Older gateways report false here if either stage flag is missing or false
     */
    readonly stageChannelsEveryone: boolean
    /** Whether Fluxer honors gateway.flags.stageVoiceStates in this session. False when the flag was not set or the
     * instance has Fluxer's new voice system off
     */
    readonly stageVoiceStates: boolean
    /** Accepted [shardId, totalShards] tuple when Identify sent a shard tuple */
    readonly shard?: readonly [shardId: number, totalShards: number]
}

/**
 * Session start limit values in Fluxer's GET /gateway/bot response, which are the same constants for every bot and every read.
 * The gateway does not use them. It allows 6 session starts per shard and 300 Identify and Resume commands per IP address in
 * each 60 seconds, which no response reports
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
 * The object is frozen and never cached, because the URL and recommended shard count are live server state
 *
 * @category Client and lifecycle
 */
export interface GatewayBotInfo {
    /** WebSocket URL (ws or wss) for connecting to the gateway */
    readonly url: string
    /** Recommended shard count for this bot token, at least 1. Fluxer recommends one for every 1,000 communities, while older
     * self-hosted instances recommend one for every 2,500, the most a shard can serve
     */
    readonly shards: number
    /** Constant session start limit values that the gateway does not use. Fluxer names it session_start_limit */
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
 * Covers all Fluxer guild subscription fields
 *
 * @category Client and lifecycle
 */
export interface GuildSubscriptionInput {
    /** Whether the community is active for this session */
    readonly active?: boolean
    /** Whether to request a GUILD_SYNC dispatch for this community */
    readonly sync?: boolean
    /** Optional safe-integer nonce echoed or tracked alongside a sync request. Maps to wire sync_nonce */
    readonly syncNonce?: number
    /** Whether to receive TYPING_START dispatches for this community, overriding active */
    readonly typing?: boolean
    /** Member list viewport ranges keyed by channel ID. At most 50 channels per community and at most 10 ranges per
     * channel, each [start, end] with 0 <= start <= end <= 100,000 and end - start <= 99. Pass an empty range list
     * (`{ [channelId]: [] }`) to unsubscribe from a channel. An empty object `{}` is rejected. Maps to wire
     * member_list_channels
     */
    readonly memberListChannels?: Readonly<Record<string, readonly GuildMemberListRange[]>>
    /** Operation mode for member list updates (`MemberListOps.Sync` or `MemberListOps.Ordered`). Maps to wire
     * member_list_ops
     */
    readonly memberListOps?: MemberListOpsMode
    /** Explicit member user IDs to subscribe to for presence and updates, at most 1,000 per community */
    readonly members?: readonly string[]
    /**
     * Channels or public threads whose messages and reactions a visiting user session receives. Bots cannot visit
     * communities, so this field has no effect on bot delivery. During a visit, Fluxer ignores other subscription
     * options. Pass one ID or a list. The SDK sends the first two distinct IDs in order. Fluxer then drops any
     * the session cannot read. Pass `null` or `[]` to clear focus. Maps to wire focused_channel_id
     */
    readonly focusedChannelId?: string | readonly string[] | null
    /** Whether to subscribe to thread events in this community */
    readonly threads?: boolean
    /** Thread IDs whose full member lists to subscribe to, at most 10 per community. Maps to wire thread_member_lists */
    readonly threadMemberLists?: readonly string[]
    /** Stage audience list viewport ranges keyed by stage channel ID. At most 1 stage channel per community and at most
     * 3 ranges, each [start, end] with 0 <= start <= end <= 100,000 and end - start <= 99. Pass an empty range list
     * (`{ [channelId]: [] }`) to unsubscribe from a stage channel. An empty object `{}` is rejected. Maps to wire
     * stage_audience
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
