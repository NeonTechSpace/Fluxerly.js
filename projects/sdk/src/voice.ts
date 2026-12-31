import { FluxerlyError, operationDetails, type ClientClosedError } from "./errors.js"
import { freezeInputValidationDetail, type InputValidationDetail } from "./input-validation.js"

/**
 * Voice region advertised by Fluxer in the gateway READY payload
 *
 * @category Client and lifecycle
 */
export interface RtcRegion {
    /** Region identifier used in channel rtcRegion settings */
    readonly id: string
    /** Display name of the voice region */
    readonly name: string
    /** Flag or symbol emoji shown for the voice region */
    readonly emoji: string
}

/**
 * Wait settings for client.voice.joinAndWait
 *
 * @category Client and lifecycle
 */
export interface VoiceJoinWaitOptions {
    /** Maximum wait in milliseconds for Fluxer's voice grant or refusal, including time spent waiting behind an earlier concurrent join on the same shard. Defaults to 15,000 ms */
    readonly timeoutMs?: number
}

/**
 * Settings for disconnecting every voice connection held on one shard or across all ready local shards through
 * client.voice.disconnectAll
 *
 * @category Client and lifecycle
 */
export interface VoiceDisconnectAllOptions {
    /** Local shard ID to disconnect, as a non-negative integer. Omit to send the disconnect command on every ready local shard */
    readonly shardId?: number
}

/**
 * Input for joining a community voice channel or private call through client.voice.join or client.voice.joinAndWait.
 * Sends an opcode 4 Voice State Update on the community's owning shard, or shard 0 when guildId is null, without
 * opening a media or audio connection
 *
 * @category Client and lifecycle
 */
export interface VoiceJoinInput {
    /** Community that owns the target voice channel as a positive decimal ID, or null for a direct-message or group-DM call routed through shard 0 */
    readonly guildId: string | null
    /** Target voice channel or private call channel ID, as a positive decimal ID */
    readonly channelId: string
    /** Whether the bot reports its microphone as self-muted. Defaults to false */
    readonly selfMute?: boolean
    /** Whether the bot reports its audio output as self-deafened. Defaults to false */
    readonly selfDeaf?: boolean
    /** Whether the bot advertises camera video on this voice connection. Omitted on the wire unless supplied, where Fluxer defaults it to false */
    readonly selfVideo?: boolean
    /** Whether the bot advertises a screen-share track on this voice connection. Omitted on the wire unless supplied, where Fluxer defaults it to false */
    readonly selfStream?: boolean
    /** Whether the bot reports itself as a mobile voice client on this connection. Omitted on the wire unless supplied */
    readonly isMobile?: boolean
    /** Stream keys this connection is viewing (at most 256 keys formatted as guildId:channelId:connectionId or dm:channelId:connectionId), or null to clear. Omitted on the wire unless supplied */
    readonly viewerStreamKeys?: readonly string[] | null
    /** Optional client latitude in degrees (-90 through 90, as a finite number or numeric string of at most 32 characters) for automatic voice region selection. Must be paired with longitude */
    readonly latitude?: number | string
    /** Optional client longitude in degrees (-180 through 180, as a finite number or numeric string of at most 32 characters) for automatic voice region selection. Must be paired with latitude */
    readonly longitude?: number | string
    /** Whether the client requests peer-to-peer media signaling instead of a server-relayed grant. Fluxer takes no bot into
     * peer-to-peer voice, so this has no effect for a bot. Omitted on the wire unless supplied
     */
    readonly p2p?: boolean
    /** Whether the bot's own media client can connect to Fluxer's new voice system, which needs QUIC and DAVE version 2.
     * Fluxer admits only joins with true to a channel on that system and answers with a grant whose fluxerVoice is true.
     * Any other join there is refused with VOICE_E2EE_REQUIRED. In every other channel the older grant arrives either
     * way. Omitted on the wire unless supplied
     */
    readonly fluxerVoice?: boolean
}

/**
 * Input for updating, moving or disconnecting the bot's voice state in a community or private call through
 * client.voice.updateState. Pass channelId as null to disconnect, optionally naming connectionId to target one voice
 * connection rather than every voice connection the session holds in that community or on shard 0.
 * Sends opcode 4 signaling only and never opens a media or audio connection
 *
 * @category Client and lifecycle
 */
export interface VoiceStateUpdateInput {
    /** Community that owns the voice state as a positive decimal ID, or null for a private call routed through shard 0 */
    readonly guildId: string | null
    /** Target voice channel or private call channel ID as a positive decimal string, or null to disconnect */
    readonly channelId: string | null
    /** Existing voice connection ID to update, move or disconnect. Omission opens a new connection when channelId is a string, or disconnects every session connection in the community (or on shard 0 when guildId is null) when channelId is null */
    readonly connectionId?: string
    /** Whether the bot reports its microphone as self-muted. Defaults to false */
    readonly selfMute?: boolean
    /** Whether the bot reports its audio output as self-deafened. Defaults to false */
    readonly selfDeaf?: boolean
    /** Whether the bot advertises camera video on this voice connection. Omitted on the wire unless supplied, where Fluxer defaults it to false */
    readonly selfVideo?: boolean
    /** Whether the bot advertises a screen-share track on this voice connection. Omitted on the wire unless supplied, where Fluxer defaults it to false */
    readonly selfStream?: boolean
    /** Whether the bot reports itself as a mobile voice client on this connection. Omitted on the wire unless supplied */
    readonly isMobile?: boolean
    /** Stream keys this connection is viewing (at most 256 keys formatted as guildId:channelId:connectionId or dm:channelId:connectionId), or null to clear. Omitted on the wire unless supplied */
    readonly viewerStreamKeys?: readonly string[] | null
    /** Optional client latitude in degrees (-90 through 90, as a finite number or numeric string of at most 32 characters) for automatic voice region selection. Must be paired with longitude */
    readonly latitude?: number | string
    /** Optional client longitude in degrees (-180 through 180, as a finite number or numeric string of at most 32 characters) for automatic voice region selection. Must be paired with latitude */
    readonly longitude?: number | string
    /** Whether the client requests peer-to-peer media signaling instead of a server-relayed grant. Fluxer takes no bot into
     * peer-to-peer voice, so this has no effect for a bot. Omitted on the wire unless supplied
     */
    readonly p2p?: boolean
    /** Whether the bot's own media client can connect to Fluxer's new voice system, which needs QUIC and DAVE version 2.
     * Fluxer reads it only when this call opens a connection. One that moves keeps what it was opened with, so pass it on
     * the first join. A private call on the new system cannot be reached by moving: Leave the old call and join again.
     * Omitted on the wire unless supplied
     */
    readonly fluxerVoice?: boolean
}

/**
 * One STUN or ICE server entry delivered inside a peer-to-peer VoiceServerUpdate grant.
 * Hosted Fluxer currently supplies STUN URLs only. Optional username and credential fields are preserved when an
 * instance supplies them, and credential values are masked if they appear in SDK logs or error output
 *
 * @category Events and collectors
 */
export interface VoiceIceServer {
    /** ICE server URLs, such as stun: addresses, frozen in received order */
    readonly urls: readonly string[]
    /** Optional ICE authentication username when supplied by the instance */
    readonly username?: string
    /** Optional ICE authentication credential when supplied by the instance. Treat as secret and keep out of logs */
    readonly credential?: string
}

/**
 * Frozen voice connection grant delivered by Fluxer's VOICE_SERVER_UPDATE dispatch to the session that requested voice.
 * A server-relayed grant carries endpoint and token, while a peer-to-peer grant carries p2p true and iceServers.
 * A grant with fluxerVoice true is for Fluxer's new voice system, whose servers speak another protocol than the older
 * media servers, so check fluxerVoice before connecting. Only a join with fluxerVoice true gets one.
 * A new grant arrives when the connection opens, moves channels, switches regions or converts from peer-to-peer to
 * server-relayed media.
 * With fluxerVoice true and endpoint null, the voice server of the connection is gone: Disconnect from it and wait for
 * the next grant. client.voice.joinAndWait never returns such a notice.
 * The token, e2eeKey and any ICE credential grant media access, so treat them as secrets and keep them out of logs.
 * The SDK decodes and delivers this grant without opening a media connection or caching the grant, so bots needing
 * audio today can pass the typed grant straight to their own media client
 *
 * @category Events and collectors
 */
export interface VoiceServerUpdate {
    /** Voice connection ID that this grant applies to */
    readonly connectionId: string
    /** Voice channel or private call channel ID that this grant applies to */
    readonly channelId: string
    /** Community that owns the channel, or null when the grant is for a private call */
    readonly guildId: string | null
    /** Whether this grant is for a server of Fluxer's new voice system rather than an older media server */
    readonly fluxerVoice: boolean
    /** Media server WebSocket URL when Fluxer issued a server-relayed grant, otherwise null */
    readonly endpoint: string | null
    /** Media server access token when Fluxer issued a server-relayed grant, otherwise null. Treat as secret */
    readonly token: string | null
    /** Whether this grant selects peer-to-peer media rather than a media server. Defaults to false when omitted */
    readonly p2p: boolean
    /** Frozen STUN or ICE server entries for peer-to-peer connections, empty when omitted or none are configured */
    readonly iceServers: readonly VoiceIceServer[]
    /** Server-issued room key when encrypted call media is enabled on the channel, otherwise null. Treat as secret */
    readonly e2eeKey: string | null
    /** Media server room identifier when supplied on a guild voice or stage grant, otherwise null */
    readonly room: string | null
    /** Audience room number in a stage channel grant, or null for the main room or non-stage grants */
    readonly shard: number | null
    /** Voice region of the server on a grant for Fluxer's new voice system, otherwise null */
    readonly regionId: string | null
    /** Deep-frozen details for opening the media transport of Fluxer's new voice system before its server answers, such as
     * hostname, quic_port and quic_tls_authentication, with Fluxer's own field names. Null when the grant has none.
     * Ignore an object whose v is not 1
     */
    readonly mediaTransport: Readonly<Record<string, unknown>> | null
}

/**
 * Frozen peer-to-peer voice signaling message delivered by Fluxer's VOICE_SIGNAL dispatch to the target connection's
 * session.
 * The data object is a deep-frozen copy of the signaling payload relayed unread from the sender, so validate its
 * contents before passing them to a peer connection and ignore signals whose sender is no longer in the channel roster.
 * The SDK delivers this event without caching it or opening a peer connection
 *
 * @category Events and collectors
 */
export interface VoiceSignal {
    /** Community that owns the channel, or null when the signal belongs to a private call */
    readonly guildId: string | null
    /** Voice channel or private call channel ID shared by both connections */
    readonly channelId: string
    /** Sender's voice connection ID */
    readonly from: string
    /** Account ID that owns the sending connection */
    readonly userId: string
    /** Deep-frozen signaling payload object relayed from the sender */
    readonly data: Readonly<Record<string, unknown>>
}

/**
 * Voice signaling operation names included in VoiceError and default-API SdkDefect attribution
 *
 * @category Errors
 */
export type VoiceOperation =
    | "voice.join"
    | "voice.joinAndWait"
    | "voice.leave"
    | "voice.leaveCall"
    | "voice.disconnectAll"
    | "voice.updateState"
    | "voice.getRegions"
    | "voice.getState"
    | "voice.getGuildStates"
    | "voice.getChannelStates"
    | "voice.getUserStates"

/**
 * Why a client.voice signaling command or join wait failed.
 * The reason input means the community ID, channel ID, connection ID, flags, coordinates, stream keys or options are invalid.
 * The reason notOwned means the community or private call routes to a shard (such as shard 0 for DM calls) or explicit shardId that this client does not run.
 * The reason notReady means the target shard is not currently Connected, lost its connection before the frame reached
 * the socket, or has not resolved an automatic shard plan yet.
 * The reason busy means 500 earlier paced commands on that shard are still waiting for the pacing budget.
 * None of input, notOwned, notReady or busy sent anything to Fluxer.
 * For joinAndWait after sending opcode 4, the reason refused means Fluxer replied with an opcode 12 VOICE_* or STAGE_*
 * refusal carrying gatewayErrorCode, timeout means no matching grant or refusal arrived before timeoutMs expired, and
 * connectionLost means the target shard left Connected while waiting.
 * On fire-and-forget voice.join and voice.updateState calls, a refusal from Fluxer still arrives as an opcode 12
 * gatewayError event instead of a VoiceError
 *
 * @category Errors
 */
export class VoiceError extends FluxerlyError {
    /** Stable expected-failure discriminator */
    readonly _tag = "VoiceError"
    /** Requested voice signaling operation */
    readonly operation: VoiceOperation
    /** Why the voice signaling command or join wait failed */
    readonly reason: "input" | "notOwned" | "notReady" | "busy" | "refused" | "timeout" | "connectionLost"
    /** Validated community ID targeted by the command, or null for a private call, a shard-wide disconnect or an invalid guildId */
    readonly guildId: string | null
    /** Owning shard ID resolved from the client's shard plan, or null when unavailable */
    readonly shardId: number | null
    /** Safe explanation of the invalid argument for reason input, otherwise null. It never contains the rejected value */
    readonly inputValidation: InputValidationDetail | null
    /** Fluxer opcode 12 VOICE_* or STAGE_* error code when reason is refused, otherwise null */
    readonly gatewayErrorCode: string | null

    /** Describe a voice signaling failure. Construction has no side effects */
    constructor(options: {
        /** Requested voice signaling operation */
        readonly operation: VoiceOperation
        /** Why the voice signaling command or join wait failed */
        readonly reason: VoiceError["reason"]
        /** Validated community ID, or null when invalid. Defaults to null */
        readonly guildId?: string | null | undefined
        /** Resolved owning shard ID, or null when unavailable. Defaults to null */
        readonly shardId?: number | null | undefined
        /** Safe input detail for reason input. Defaults to null */
        readonly inputValidation?: InputValidationDetail | null | undefined
        /** Fluxer opcode 12 VOICE_* or STAGE_* error code for reason refused. Defaults to null */
        readonly gatewayErrorCode?: string | null | undefined
        /** Underlying failure retained as the error's cause */
        readonly cause?: unknown
    }) {
        const {
            operation,
            reason,
            guildId = null,
            shardId = null,
            inputValidation = null,
            gatewayErrorCode = null,
        } = options
        const safeCode =
            typeof gatewayErrorCode === "string" && /^[A-Z0-9_]{1,64}$/.test(gatewayErrorCode) ? gatewayErrorCode : null
        const sentFailure = reason === "refused" || reason === "timeout" || reason === "connectionLost"
        const explanation =
            reason === "input" && inputValidation !== null
                ? inputValidation.explanation
                : reason === "refused" && safeCode !== null
                  ? `Fluxer refused the voice join (${safeCode})`
                  : explanations[reason]
        super(
            sentFailure
                ? `Voice operation ${operation} failed: ${explanation}`
                : `Voice operation ${operation} was not sent: ${explanation}`,
            {
                code: `voice.${reason}`,
                hint:
                    reason === "input" && inputValidation?.path
                        ? `Correct ${inputValidation.path}. Nothing was sent to Fluxer`
                        : ((reason === "refused" && safeCode !== null ? refusalHints[safeCode] : undefined) ??
                          hints[reason]),
                cause: options.cause,
                details: operationDetails({
                    operation,
                    reason,
                    guildId,
                    shardId,
                    gatewayErrorCode: safeCode,
                    inputPath: inputValidation?.path,
                    inputConstraint: inputValidation?.constraint,
                }),
            },
        )
        this.name = this._tag
        this.operation = operation
        this.reason = reason
        this.guildId = guildId
        this.shardId = shardId
        this.inputValidation = freezeInputValidationDetail(inputValidation)
        this.gatewayErrorCode = safeCode
    }
}

const explanations: Record<VoiceError["reason"], string> = {
    input: "The voice signaling input is invalid",
    notOwned: "The target shard is not run by this client",
    notReady: "The target shard is not connected",
    busy: "Too many earlier commands are waiting, because the SDK sends at most 500 commands per minute on each connection",
    refused: "Fluxer refused the voice join",
    timeout: "No matching voice server grant arrived before the wait deadline expired",
    connectionLost: "The target shard left Connected before a voice server grant arrived",
}

const hints: Record<VoiceError["reason"], string> = {
    input: "Pass valid IDs, flags, stream keys and coordinates. Nothing was sent to Fluxer",
    notOwned:
        "Send community voice commands from the client that owns that community's shard, and private-call commands from the client that owns shard 0",
    notReady: "Connect the client and retry after the target shard is Connected again",
    busy: "Wait for earlier gateway commands on this shard to complete before sending more",
    refused:
        "Check channel permissions, user limits and voice connection limits using gatewayErrorCode before retrying",
    timeout:
        "Check the channel ID, because Fluxer does not answer a join to an unknown or non-voice channel. Otherwise retry, or pass a larger timeoutMs",
    connectionLost: "Wait for the target shard to return to Connected before joining voice again",
}

/** Next steps for refusals that permissions and limits do not explain. A bot gets VOICE_E2EE_REQUIRED only for Fluxer's
 * new voice system, because Fluxer exempts bots from the encryption requirement that shares the code
 * (fluxer_gateway/src/fluxer_gateway/voice/e2ee.gleam:38 and core/error.gleam:185-189 at 9309afd1)
 */
const refusalHints: Readonly<Partial<Record<string, string>>> = {
    VOICE_E2EE_REQUIRED:
        "This channel runs on Fluxer's new voice system, which admits only joins with fluxerVoice set to true. Pass it when the bot's media client can connect to that system. Otherwise use a channel whose participants are on the older voice system",
    VOICE_ENGINE_UNAVAILABLE:
        "No server of Fluxer's new voice system can take this join right now. Wait a little and join again",
    VOICE_P2P_CONSENT_REQUIRED:
        "Everyone in this channel uses peer-to-peer voice, which bots cannot join. Try again once the channel is empty",
    VOICE_TOKEN_FAILED:
        "Fluxer could not prepare the voice connection. Retry later. On an instance with Fluxer's new voice system, the raw event VOICE_API_AVAILABLE says when joining works again",
    VOICE_NOT_CONFIGURED: "This instance has no voice server that bots can use. Ask its administrator",
}

/**
 * Expected client.voice signaling failures in both APIs.
 * The Effect API reports interruption in its Cause. The default API can also return CancelledError or ConfigurationError
 *
 * @category Errors
 */
export type VoiceFailure = VoiceError | ClientClosedError
