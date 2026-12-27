/**
 * Stage instance and guild voice-state REST builders and gateway decoders.
 * Invariant: Decoders validate every wire field and project frozen camelCase snapshots without retaining stage state,
 * while REST builders validate inputs before dispatch and share channel or guild rate-limit ownership.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import type { GuildVoiceState } from "#sdk/events"
import type { MemberReference } from "#sdk/guilds"
import { InputValidationFailure, inputValidationFailure, unsupportedKeyFailure } from "#sdk/input-validation"
import {
    StagePrivacyLevel,
    type SelfVoiceStateUpdate,
    type StageCounts,
    type StageCountsUpdate,
    type StageInstance,
    type StageInstanceCreate,
    type StageInstanceDeleteOptions,
    type StageInstanceEdit,
    type StageVoiceStatesSync,
    type UserVoiceStateUpdate,
    type VoiceJoinQueued,
} from "#sdk/stages"
import type { ChannelRequest } from "./channels.js"
import {
    count as nonNegativeInt32,
    fieldsOnce,
    identifier,
    inputId,
    nonNegativeInteger,
    record,
} from "./decode/primitives.js"
import { timestamp } from "./decode/timestamp.js"
import { rejectCheck } from "./decode/trace.js"
import { normalizedText } from "./field-text.js"
import { utcTimestamp } from "./guild-settings.js"
import { decodeVoiceState, memberIds, type GuildRequest } from "./guilds.js"

const stageTopicMin = 1
const stageTopicMax = 120
const stagePrivacyValues: ReadonlySet<unknown> = new Set(Object.values(StagePrivacyLevel))

/** Decode one stage instance from REST or gateway payloads, checking optional guild and channel targets */
export function decodeStageInstance(
    value: unknown,
    expectedGuildId?: string,
    expectedChannelId?: string,
): StageInstance | undefined {
    if (
        !record(value) ||
        !identifier(value.id) ||
        !identifier(value.guild_id) ||
        !identifier(value.channel_id) ||
        typeof value.topic !== "string" ||
        !nonNegativeInt32(value.privacy_level) ||
        typeof value.discoverable_disabled !== "boolean" ||
        (value.guild_scheduled_event_id !== null && !identifier(value.guild_scheduled_event_id))
    )
        return undefined
    if (expectedGuildId !== undefined && value.guild_id !== expectedGuildId) return undefined
    if (expectedChannelId !== undefined && value.channel_id !== expectedChannelId) return rejectCheck("targetMismatch")
    return Object.freeze({
        id: value.id,
        guildId: value.guild_id,
        channelId: value.channel_id,
        topic: value.topic,
        privacyLevel: value.privacy_level,
        discoverableDisabled: value.discoverable_disabled,
        guildScheduledEventId: value.guild_scheduled_event_id,
    })
}

/** Decode one stage count snapshot from GUILD_CREATE or STAGE_COUNTS_UPDATE */
export function decodeStageCounts(value: unknown): StageCounts | undefined {
    if (
        !record(value) ||
        !identifier(value.channel_id) ||
        !nonNegativeInt32(value.listener_count) ||
        !nonNegativeInt32(value.speaker_count) ||
        !nonNegativeInt32(value.request_count) ||
        typeof value.video_enabled !== "boolean"
    )
        return undefined
    return Object.freeze({
        channelId: value.channel_id,
        listenerCount: value.listener_count,
        speakerCount: value.speaker_count,
        requestCount: value.request_count,
        videoEnabled: value.video_enabled,
    })
}

/** Decode one STAGE_COUNTS_UPDATE dispatch payload */
export function decodeStageCountsUpdate(value: unknown): StageCountsUpdate | undefined {
    if (!record(value) || !identifier(value.guild_id)) return undefined
    const counts = decodeStageCounts(value)
    return counts ? Object.freeze({ guildId: value.guild_id, ...counts }) : undefined
}

/** Decode one STAGE_VOICE_STATES_SYNC dispatch payload */
export function decodeStageVoiceStatesSync(value: unknown): StageVoiceStatesSync | undefined {
    if (
        !record(value) ||
        !identifier(value.guild_id) ||
        !identifier(value.channel_id) ||
        !Array.isArray(value.voice_states)
    )
        return undefined
    const connectionIds = new Set<string>()
    const voiceStates: GuildVoiceState[] = []
    for (const item of value.voice_states as readonly unknown[]) {
        const state = decodeVoiceState(item, value.guild_id)
        if (!state || state.channelId !== value.channel_id || connectionIds.has(state.connectionId)) return undefined
        connectionIds.add(state.connectionId)
        voiceStates.push(state)
    }
    return Object.freeze({
        guildId: value.guild_id,
        channelId: value.channel_id,
        voiceStates: Object.freeze(voiceStates),
    })
}

/** Decode one VOICE_JOIN_QUEUED dispatch payload */
export function decodeVoiceJoinQueued(value: unknown): VoiceJoinQueued | undefined {
    if (
        !record(value) ||
        !identifier(value.guild_id) ||
        !identifier(value.channel_id) ||
        !nonNegativeInteger(value.retry_after_ms)
    )
        return undefined
    return Object.freeze({
        guildId: value.guild_id,
        channelId: value.channel_id,
        retryAfterMs: value.retry_after_ms,
    })
}

/** Build the POST /stage-instances request that starts a live stage */
export function stageInstanceCreate(
    input: StageInstanceCreate,
): ChannelRequest<StageInstance> | InputValidationFailure {
    if (!record(input)) return inputValidationFailure("input", "type", "Stage instance input must be an object")
    const unsupported = unsupportedKeyFailure(
        input,
        ["channelId", "topic", "privacyLevel", "sendStartNotification", "guildScheduledEventId"],
        "input",
        "the stage instance create input",
    )
    if (unsupported) return unsupported
    const read = fieldsOnce(input)
    const channelId = inputId(read("channelId"))
    if (channelId === undefined)
        return inputValidationFailure(
            "channelId",
            "format",
            "Channel IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    const topic = read("topic")
    if (topic === undefined) return inputValidationFailure("topic", "required", "Stage topic is required")
    if (!normalizedText(topic, stageTopicMin, stageTopicMax))
        return inputValidationFailure(
            "topic",
            "length",
            "Stage topic must contain 1 through 120 UTF-16 code units after Fluxer's normalization",
        )
    const privacyLevel = read("privacyLevel")
    if (privacyLevel !== undefined && !stagePrivacyValues.has(privacyLevel))
        return inputValidationFailure(
            "privacyLevel",
            "allowedValue",
            "Stage privacyLevel must be 1 (Public) or 2 (GuildOnly)",
        )
    const sendStartNotification = read("sendStartNotification")
    if (sendStartNotification !== undefined && typeof sendStartNotification !== "boolean")
        return inputValidationFailure("sendStartNotification", "type", "Stage sendStartNotification must be boolean")
    const rawScheduledEventId = read("guildScheduledEventId")
    const scheduledEventId =
        rawScheduledEventId === undefined || rawScheduledEventId === null
            ? rawScheduledEventId
            : inputId(rawScheduledEventId)
    if (rawScheduledEventId !== undefined && scheduledEventId === undefined)
        return inputValidationFailure(
            "guildScheduledEventId",
            "format",
            "Stage guildScheduledEventId must be null or a decimal string, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    return {
        majorId: channelId,
        bucket: "stage_instance:create",
        audited: true,
        path: "/stage-instances",
        method: "POST",
        status: 200,
        json: JSON.stringify({
            channel_id: channelId,
            topic,
            ...(privacyLevel === undefined ? {} : { privacy_level: privacyLevel }),
            ...(sendStartNotification === undefined ? {} : { send_start_notification: sendStartNotification }),
            ...(scheduledEventId === undefined ? {} : { guild_scheduled_event_id: scheduledEventId }),
        }),
        decode: (value) => decodeStageInstance(value, undefined, channelId),
    }
}

/** Build the GET /stage-instances/{channel_id} request */
export function stageInstanceFetch(rawChannelId: string): ChannelRequest<StageInstance> | InputValidationFailure {
    const channelId = inputId(rawChannelId)
    if (channelId === undefined)
        return inputValidationFailure(
            "channelId",
            "format",
            "Channel IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    return {
        majorId: channelId,
        bucket: "stage_instance:read",
        path: `/stage-instances/${channelId}`,
        method: "GET",
        status: 200,
        decode: (value) => decodeStageInstance(value, undefined, channelId),
    }
}

/** Build the PATCH /stage-instances/{channel_id} request */
export function stageInstanceEdit(
    rawChannelId: string,
    input: StageInstanceEdit,
): ChannelRequest<StageInstance> | InputValidationFailure {
    const channelId = inputId(rawChannelId)
    if (channelId === undefined)
        return inputValidationFailure(
            "channelId",
            "format",
            "Channel IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    if (!record(input)) return inputValidationFailure("input", "type", "Stage instance edit input must be an object")
    const unsupported = unsupportedKeyFailure(
        input,
        ["topic", "privacyLevel"],
        "input",
        "the stage instance edit input",
    )
    if (unsupported) return unsupported
    const read = fieldsOnce(input)
    const topic = read("topic")
    if (topic !== undefined && !normalizedText(topic, stageTopicMin, stageTopicMax))
        return inputValidationFailure(
            "topic",
            "length",
            "Stage topic must contain 1 through 120 UTF-16 code units after Fluxer's normalization",
        )
    const privacyLevel = read("privacyLevel")
    if (privacyLevel !== undefined && !stagePrivacyValues.has(privacyLevel))
        return inputValidationFailure(
            "privacyLevel",
            "allowedValue",
            "Stage privacyLevel must be 1 (Public) or 2 (GuildOnly)",
        )
    if (topic === undefined && privacyLevel === undefined)
        return inputValidationFailure("input", "required", "Stage instance edit must contain a change")
    return {
        majorId: channelId,
        bucket: "stage_instance:write",
        audited: true,
        path: `/stage-instances/${channelId}`,
        method: "PATCH",
        status: 200,
        json: JSON.stringify({
            ...(topic === undefined ? {} : { topic }),
            ...(privacyLevel === undefined ? {} : { privacy_level: privacyLevel }),
        }),
        decode: (value) => decodeStageInstance(value, undefined, channelId),
    }
}

/** Build the DELETE /stage-instances/{channel_id} request */
export function stageInstanceDelete(
    rawChannelId: string,
    options?: StageInstanceDeleteOptions,
): ChannelRequest<void> | InputValidationFailure {
    const channelId = inputId(rawChannelId)
    if (channelId === undefined)
        return inputValidationFailure(
            "channelId",
            "format",
            "Channel IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    if (options !== undefined && !record(options))
        return inputValidationFailure("options", "type", "Stage instance delete options must be an object")
    const disconnectAll = options?.disconnectAll
    if (disconnectAll !== undefined && typeof disconnectAll !== "boolean")
        return inputValidationFailure("options.disconnectAll", "type", "Stage delete disconnectAll must be a boolean")
    return {
        majorId: channelId,
        bucket: "stage_instance:write",
        audited: true,
        path:
            disconnectAll === undefined
                ? `/stage-instances/${channelId}`
                : `/stage-instances/${channelId}?disconnect_all=${disconnectAll}`,
        method: "DELETE",
        status: 204,
        decode: () => undefined,
    }
}

/** Build the GET /guilds/{guild_id}/voice-states/@me request */
export function voiceStateFetchSelf(rawGuildId: string): GuildRequest<GuildVoiceState> | InputValidationFailure {
    const guildId = inputId(rawGuildId)
    if (guildId === undefined)
        return inputValidationFailure(
            "guildId",
            "format",
            "Guild IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    return {
        guildId,
        bucket: "guild:voice_state:get",
        path: `/guilds/${guildId}/voice-states/@me`,
        method: "GET",
        status: 200,
        decode: (value) => decodeVoiceState(value, guildId),
    }
}

/** Build the GET /guilds/{guild_id}/voice-states/{user_id} request */
export function voiceStateFetchUser(target: MemberReference): GuildRequest<GuildVoiceState> | InputValidationFailure {
    const ids = memberIds(target)
    if (ids instanceof InputValidationFailure) return ids
    const { guildId, userId } = ids
    return {
        guildId,
        bucket: "guild:voice_state:get",
        path: `/guilds/${guildId}/voice-states/${userId}`,
        method: "GET",
        status: 200,
        decode: (value) => {
            const state = decodeVoiceState(value, guildId)
            return state === undefined || state.userId === userId ? state : rejectCheck("targetMismatch")
        },
    }
}

/** Build the PATCH /guilds/{guild_id}/voice-states/@me request */
export function voiceStateUpdateSelf(
    rawGuildId: string,
    input: SelfVoiceStateUpdate,
): GuildRequest<void> | InputValidationFailure {
    const guildId = inputId(rawGuildId)
    if (guildId === undefined)
        return inputValidationFailure(
            "guildId",
            "format",
            "Guild IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    if (!record(input)) return inputValidationFailure("input", "type", "Voice state update input must be an object")
    const unsupported = unsupportedKeyFailure(
        input,
        ["channelId", "suppress", "requestToSpeakTimestamp", "silent"],
        "input",
        "the self voice state update input",
    )
    if (unsupported) return unsupported
    const read = fieldsOnce(input)
    const channelId = inputId(read("channelId"))
    if (channelId === undefined)
        return inputValidationFailure(
            "channelId",
            "format",
            "Channel IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    const suppress = read("suppress")
    if (suppress !== undefined && typeof suppress !== "boolean")
        return inputValidationFailure("suppress", "type", "Voice state suppress must be boolean")
    const requestToSpeak = read("requestToSpeakTimestamp")
    if (requestToSpeak !== undefined && requestToSpeak !== null && !timestamp(requestToSpeak))
        return inputValidationFailure(
            "requestToSpeakTimestamp",
            "format",
            "Voice state requestToSpeakTimestamp must be null or an ISO 8601 timestamp with seconds and a Z or ±hh:mm offset",
        )
    const silent = read("silent")
    if (silent !== undefined && typeof silent !== "boolean")
        return inputValidationFailure("silent", "type", "Voice state silent must be boolean")
    return {
        guildId,
        bucket: "guild:voice_state:update_self",
        path: `/guilds/${guildId}/voice-states/@me`,
        method: "PATCH",
        status: 204,
        json: JSON.stringify({
            channel_id: channelId,
            ...(suppress === undefined ? {} : { suppress }),
            ...(requestToSpeak === undefined
                ? {}
                : { request_to_speak_timestamp: requestToSpeak === null ? null : utcTimestamp(requestToSpeak) }),
            ...(silent === undefined ? {} : { silent }),
        }),
        decode: () => undefined,
    }
}

/** Build the PATCH /guilds/{guild_id}/voice-states/{user_id} request */
export function voiceStateUpdateUser(
    target: MemberReference,
    input: UserVoiceStateUpdate,
): GuildRequest<void> | InputValidationFailure {
    const ids = memberIds(target)
    if (ids instanceof InputValidationFailure) return ids
    const { guildId, userId } = ids
    if (!record(input)) return inputValidationFailure("input", "type", "Voice state update input must be an object")
    const unsupported = unsupportedKeyFailure(
        input,
        ["channelId", "suppress"],
        "input",
        "the user voice state update input",
    )
    if (unsupported) return unsupported
    const read = fieldsOnce(input)
    const channelId = inputId(read("channelId"))
    if (channelId === undefined)
        return inputValidationFailure(
            "channelId",
            "format",
            "Channel IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
        )
    const suppress = read("suppress")
    if (suppress !== undefined && typeof suppress !== "boolean")
        return inputValidationFailure("suppress", "type", "Voice state suppress must be boolean")
    return {
        guildId,
        bucket: "guild:voice_state:update",
        path: `/guilds/${guildId}/voice-states/${userId}`,
        method: "PATCH",
        status: 204,
        json: JSON.stringify({
            channel_id: channelId,
            ...(suppress === undefined ? {} : { suppress }),
        }),
        decode: () => undefined,
    }
}
