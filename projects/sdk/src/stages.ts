import type { AuditedRequestOptions } from "./client.js"
import type { GuildVoiceState } from "./events.js"

/**
 * Visibility level of a live stage instance.
 * Fluxer currently supports only GuildOnly (2) and rejects Public (1) with apiError.code stagePrivacyLevelUnsupported
 *
 * @category Channels
 */
export const StagePrivacyLevel: Readonly<{
    /** Deprecated public visibility level. Fluxer currently rejects it */
    readonly Public: 1
    /** Visible only to members of the owning community */
    readonly GuildOnly: 2
}> = Object.freeze({
    Public: 1,
    GuildOnly: 2,
})

/**
 * One known visibility level from StagePrivacyLevel
 *
 * @category Channels
 */
export type StagePrivacyLevelValue = (typeof StagePrivacyLevel)[keyof typeof StagePrivacyLevel]

/**
 * A live stage instance in a community stage channel, returned as a frozen snapshot by stage reads, stage writes and
 * stage lifecycle gateway events
 *
 * @category Channels
 */
export interface StageInstance {
    /** Decimal stage instance ID */
    readonly id: string
    /** Decimal owning community ID */
    readonly guildId: string
    /** Decimal stage channel ID */
    readonly channelId: string
    /** Topic of the live stage, 1 through 120 characters */
    readonly topic: string
    /** Visibility level of the stage, compared with StagePrivacyLevel. Unrecognized future integers are retained */
    readonly privacyLevel: number
    /** Deprecated discovery-disabled flag supplied by Fluxer, currently always true */
    readonly discoverableDisabled: boolean
    /** Decimal scheduled-event ID associated with this stage, or null when none */
    readonly guildScheduledEventId: string | null
}

/**
 * Input for starting a live stage in a community stage channel through client.stages.create.
 * Fluxer requires ModerateStage, or ManageChannels, MuteMembers and MoveMembers together, on the stage channel, and
 * MentionEveryone when sendStartNotification is true
 *
 * @category Channels
 */
export interface StageInstanceCreate {
    /** Decimal ID of the community stage channel */
    readonly channelId: string
    /** Topic of the live stage, 1 through 120 UTF-16 code units after Fluxer's normalization. Sent unchanged */
    readonly topic: string
    /** Visibility level of the stage. Defaults to StagePrivacyLevel.GuildOnly (2). Fluxer currently rejects Public (1) */
    readonly privacyLevel?: StagePrivacyLevelValue
    /** Whether to notify @everyone in the stage channel that the stage started. Requires MentionEveryone */
    readonly sendStartNotification?: boolean
    /** Decimal scheduled-event ID, or null or omitted for none. Fluxer currently rejects non-null values */
    readonly guildScheduledEventId?: string | null
}

/**
 * Input for updating a live stage instance through client.stages.edit.
 * Fluxer requires ModerateStage, or ManageChannels, MuteMembers and MoveMembers together, on the stage channel
 *
 * @category Channels
 */
export interface StageInstanceEdit {
    /** Replacement topic of the live stage, 1 through 120 UTF-16 code units after Fluxer's normalization. Sent unchanged */
    readonly topic?: string
    /** Replacement visibility level of the stage. Fluxer currently accepts only StagePrivacyLevel.GuildOnly (2) */
    readonly privacyLevel?: StagePrivacyLevelValue
}

/**
 * Options for ending a live stage instance through client.stages.delete.
 * Extends AuditedRequestOptions with disconnectAll
 *
 * @category Options
 */
export interface StageInstanceDeleteOptions extends AuditedRequestOptions {
    /** Whether to disconnect everyone currently in the stage channel when ending the stage. Defaults to false */
    readonly disconnectAll?: boolean
}

/**
 * Live participant and request counts for one community stage channel, delivered in GUILD_CREATE snapshots and
 * STAGE_COUNTS_UPDATE dispatches
 *
 * @category Events and collectors
 */
export interface StageCounts {
    /** Decimal stage channel ID */
    readonly channelId: string
    /** Count of members in the stage audience */
    readonly listenerCount: number
    /** Count of speakers in the stage */
    readonly speakerCount: number
    /** Count of audience members with a raised hand */
    readonly requestCount: number
    /** Whether speakers can share video, which is false while participants exceed Guild.maxStageVideoChannelUsers */
    readonly videoEnabled: boolean
}

/**
 * Updated participant and request counts for one stage channel delivered on STAGE_COUNTS_UPDATE
 *
 * @category Events and collectors
 */
export interface StageCountsUpdate extends StageCounts {
    /** Decimal owning community ID */
    readonly guildId: string
}

/**
 * Replacement set of visible voice states for one stage channel delivered on STAGE_VOICE_STATES_SYNC.
 * When cache.voiceStates is enabled, the cache replaces retained voice states for this channel except the bot's own
 * connection with these entries
 *
 * @category Events and collectors
 */
export interface StageVoiceStatesSync {
    /** Decimal owning community ID */
    readonly guildId: string
    /** Decimal stage channel ID */
    readonly channelId: string
    /** Frozen replacement voice states for this stage channel, empty when stopping observation or leaving */
    readonly voiceStates: readonly GuildVoiceState[]
}

/**
 * Notice delivered on VOICE_JOIN_QUEUED when Fluxer queued a stage-channel voice join because many members are joining
 * at once. Send the same join again after retryAfterMs with a small random jitter
 *
 * @category Events and collectors
 */
export interface VoiceJoinQueued {
    /** Decimal owning community ID */
    readonly guildId: string
    /** Decimal stage channel ID */
    readonly channelId: string
    /** Milliseconds to wait before sending the stage voice join again */
    readonly retryAfterMs: number
}

/**
 * Input for updating the bot's own stage voice state through client.voice.updateSelfState.
 * Raises or lowers a hand, accepts or declines an invite to speak, or moves between the audience and speakers
 *
 * @category Client and lifecycle
 */
export interface SelfVoiceStateUpdate {
    /** Decimal ID of the stage channel the bot is connected to */
    readonly channelId: string
    /** True to move to the audience, decline an open invite or lower a raised hand. False to become a speaker with
     * MuteMembers or ModerateStage, or to accept an open invite without either
     */
    readonly suppress?: boolean
    /** ISO 8601 timestamp with timezone offset (up to 7 days in the future) to raise a hand (requiring RequestToSpeak
     * and a live stage) or decline an open invite on a live stage, or null to lower a hand or accept an invite to speak
     */
    readonly requestToSpeakTimestamp?: string | null
    /** Whether Fluxer leaves out the notice in the stage channel when this call accepts an invite to speak. It only acts
     * in stages on Fluxer's new voice system, which bots cannot join yet
     */
    readonly silent?: boolean
}

/**
 * Input for updating another member's stage voice state through client.voice.updateUserState.
 * Requires MuteMembers or ModerateStage on the stage channel
 *
 * @category Client and lifecycle
 */
export interface UserVoiceStateUpdate {
    /** Decimal ID of the stage channel the member is connected to */
    readonly channelId: string
    /** False to invite the member to speak (with or without a raised hand) or promote a bot to speaker, true to move a
     * speaker to the audience or dismiss a raised hand or open invite
     */
    readonly suppress?: boolean
}
