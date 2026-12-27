/**
 * Gateway dispatch table: One entry per known dispatch type with its decoder, cache effects and projection.
 * Invariant: An entry delivers nothing unless its decoder accepts the whole body, and cache effects always run before
 * subscriber delivery. Unknown types are counted and ignored, never treated as protocol failures.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import { decodePollVote, decodePollVoteBatch } from "../polls.js"
import type { EventMap, EventName } from "#sdk/events"
import type { MessageCore } from "#sdk/messages"
import type { GatewayMessageDecoder } from "../message-fields.js"
import {
    decodeDeletion,
    decodeBulkDeletion,
    validateBulkDeletion,
    validateDeletion,
    validateGatewayMessage,
} from "../message.js"
import { identifier, record } from "../decode/primitives.js"
import { guildShardId } from "../sharding.js"
import { decodeUser, decodeDirectMessage } from "../users.js"
import { decodeReaction, reactionEvents } from "../reactions.js"
import { decodePinsUpdate } from "../pins.js"
import {
    decodeGuildEvent,
    decodeGuildLifecycleEvent,
    decodeDispatchMember,
    decodeVoiceState,
    guildEvents,
    memberDecoratedDispatches,
    guildLifecycleEvents,
} from "../guilds.js"
import {
    decodeGuildCreateDispatch,
    decodeGuildMemberListUpdate,
    decodeGuildSyncDispatch,
    decodeRateLimited,
    decodeStageAudienceListUpdate,
    decodeThreadMemberListUpdate,
    type DecodedGuildCreateDispatch,
    type DecodedGuildSnapshot,
    type DecodedGuildSyncDispatch,
} from "../subscription-events.js"
import { decodeChannelEvent, channelEvents, decodeThread } from "../channel-decode.js"
import {
    decodeForumUnreads,
    decodeThreadCreate,
    decodeThreadDeletion,
    decodeThreadListSync,
    decodeThreadMembersUpdate,
    decodeThreadMemberUpdate,
} from "../thread-events.js"
import { decodeExpressionUpdate } from "../expressions.js"
import {
    decodeGuildSound,
    decodeGuildSoundDelete,
    decodeGuildSoundsUpdate,
    decodeVoiceChannelEffect,
} from "../soundboard.js"
import { decodeInviteDelete, decodeInviteMetadata } from "../invites.js"
import { decodeAuditLogEntry } from "../audit-logs.js"
import { decodePresenceUpdate, type PresenceGatewayOwner } from "../presence.js"
import type { CountGatewayOwner } from "../counts.js"
import type { MemberChunkOwner } from "../member-chunks.js"
import { decodeCallCreate, decodeCallDelete, decodeCallUpdate, decodeEntranceSoundPlay } from "../calls.js"
import { decodeVoiceServerUpdate, decodeVoiceSignal } from "../decode/voice.js"
import {
    decodeStageCountsUpdate,
    decodeStageInstance,
    decodeStageVoiceStatesSync,
    decodeVoiceJoinQueued,
} from "../stages.js"

/** Decoder result for a well-formed dispatch the SDK deliberately does not deliver */
const ignored: unique symbol = Symbol("ignored dispatch")

/** Shared frozen placeholder emitted when a valid dispatch had no subscriber, collector or cache consumer */
export const skippedEventPlaceholder: Readonly<{ readonly id: string; readonly channelId: string }> = Object.freeze({
    id: "",
    channelId: "",
})

/** Predicate deciding whether a dispatch type needs full object construction rather than validation only */
export type DispatchNeeded = (type: string) => boolean

const dispatchNeeds = new WeakMap<GatewayMessageDecoder<MessageCore>, DispatchNeeded>()

/** Bind a per-shard dispatch-demand predicate to its messageDecoder so routeDispatch can skip constructing unused payloads */
export function withDispatchFilter<M extends MessageCore>(
    decoder: GatewayMessageDecoder<M>,
    needed: DispatchNeeded,
): GatewayMessageDecoder<M> {
    const wrapped: GatewayMessageDecoder<M> = (value, type) => decoder(value, type)
    dispatchNeeds.set(wrapped as GatewayMessageDecoder<MessageCore>, needed)
    return wrapped
}

/** Values a dispatch decoder depends on besides the body */
export interface DispatchContext {
    readonly messageDecoder: GatewayMessageDecoder<MessageCore>
    /** Invite URL base from instance discovery */
    readonly inviteBase: string
    /** Local shard ID that received the dispatch, defaulting to 0 when omitted in unit tests */
    readonly shardId?: number | undefined
    /** Total shards of the session's plan, defaulting to 1 as for a session without a shard pair */
    readonly totalShards?: number | undefined
}

/** Where decoded dispatches go. Every sink is optional except subscriber delivery */
export interface DispatchSinks {
    /** Deliver a decoded event to the client's intake, which updates caches before subscribers see it */
    readonly emit: <K extends EventName>(event: K, value: EventMap<MessageCore>[K], bytes?: number) => void
    /** Guild, channel and member cache intake over the raw body. Present when the guild, channel, message or voice-state cache is enabled */
    readonly guildCache?: ((type: string, body: unknown, decoded?: DecodedGuildSnapshot) => void) | undefined
    readonly presence?: Pick<PresenceGatewayOwner, "guildCreate"> | undefined
    readonly counts?: Pick<CountGatewayOwner, "receiveGuildCounts" | "receiveChannelMemberCounts"> | undefined
    readonly memberChunks?: Pick<MemberChunkOwner, "receive" | "rateLimited"> | undefined
    /** Received byte length of the whole frame, charged against subscriber and member-chunk budgets */
    readonly bytes: number
    /** Optional demand predicate allowing direct callers to test validation-only routing without constructing unused payloads */
    readonly shouldDecode?: DispatchNeeded | undefined
}

/** One dispatch type's handling */
interface DispatchEntry<V> {
    /** The one public event this type delivers, when a dispatch of it can only ever be that event */
    readonly event?: EventName
    /** Cache intake that validates the raw body itself and runs before this entry's decoder */
    readonly rawCache?: (body: unknown, sinks: DispatchSinks, type: string) => void
    /** Validate the body without constructing or freezing a public snapshot when no consumer needs it */
    readonly validate?: (body: unknown, context: DispatchContext, type: string) => boolean
    /** Validate and convert the body. A result of undefined marks it malformed, and ignored marks a valid body that is not delivered */
    readonly decode: (body: unknown, context: DispatchContext, type: string) => V | undefined | typeof ignored
    /** Cache intake that runs after successful decoding and before projection */
    readonly cache?: (value: V, body: unknown, sinks: DispatchSinks, type: string) => void
    /** Deliver the decoded value */
    readonly project: (value: V, sinks: DispatchSinks, type: string) => void
}

const entry = <V>(value: DispatchEntry<V>) => value as DispatchEntry<unknown>

/** Hand the raw body to an owner that validates it itself, including an absent body */
const passThrough = (body: unknown) => ({ body })

const guildCache = (body: unknown, sinks: DispatchSinks, type: string, decoded?: DecodedGuildSnapshot) =>
    sinks.guildCache?.(type, body, decoded)

/** Estimate top-level guild payload size from array lengths without serializing megabytes of JSON */
function estimateGuildBodyBytes(rawBody: unknown, estimatedVoiceBytes: number): number {
    if (!record(rawBody)) return estimatedVoiceBytes + 256
    let estimate = 256 + estimatedVoiceBytes
    if (Array.isArray(rawBody.channels)) estimate += rawBody.channels.length * 256
    if (Array.isArray(rawBody.roles)) estimate += rawBody.roles.length * 160
    if (Array.isArray(rawBody.members)) estimate += rawBody.members.length * 256
    if (Array.isArray(rawBody.emojis)) estimate += rawBody.emojis.length * 96
    if (Array.isArray(rawBody.stickers)) estimate += rawBody.stickers.length * 128
    if (Array.isArray(rawBody.threads)) estimate += rawBody.threads.length * 256
    return estimate
}

/**
 * Split one GUILD_CREATE or GUILD_SYNC frame's byte count between the guild event and voiceStateSnapshot so their sum
 * never exceeds totalBytes and both receive a positive share whenever totalBytes >= 2
 */
function splitGuildCreateBytes(
    totalBytes: number,
    rawVoiceStates: unknown,
    rawBody: unknown,
): readonly [guildBytes: number, voiceBytes: number] {
    const total = Math.max(0, totalBytes)
    if (total <= 1) return [total, 0]
    const estimatedVoiceBytes = Array.isArray(rawVoiceStates) ? 2 + rawVoiceStates.length * 240 : 2
    let voiceBytes: number
    if (estimatedVoiceBytes < total) {
        voiceBytes = Math.max(1, estimatedVoiceBytes)
    } else {
        const estimatedBodyBytes = Math.max(
            estimatedVoiceBytes + 1,
            estimateGuildBodyBytes(rawBody, estimatedVoiceBytes),
        )
        voiceBytes = Math.min(total - 1, Math.max(1, Math.round((total * estimatedVoiceBytes) / estimatedBodyBytes)))
    }
    return [total - voiceBytes, voiceBytes]
}

function validateTypingStart(value: unknown): boolean {
    return (
        record(value) &&
        identifier(value.channel_id) &&
        identifier(value.user_id) &&
        typeof value.timestamp === "number" &&
        Number.isSafeInteger(value.timestamp) &&
        value.timestamp >= 0 &&
        (value.guild_id === undefined || value.guild_id === null || identifier(value.guild_id))
    )
}

function decodeTypingStart(value: unknown): EventMap["typingStart"] | undefined {
    if (!validateTypingStart(value)) return undefined
    const wire = value as Record<string, unknown> & {
        readonly channel_id: string
        readonly user_id: string
        readonly timestamp: number
    }
    const member = decodeDispatchMember("TYPING_START", wire)
    const typing: Record<string, unknown> = {
        channelId: wire.channel_id,
        userId: wire.user_id,
        timestamp: wire.timestamp,
    }
    if (typeof wire.guild_id === "string") typing.guildId = wire.guild_id
    if (member !== undefined) typing.member = member
    return Object.freeze(typing) as unknown as EventMap["typingStart"]
}

function validateRecipientChange(value: unknown): boolean {
    return record(value) && identifier(value.channel_id) && record(value.user) && identifier(value.user.id)
}

function decodeRecipientChange(value: unknown) {
    if (!validateRecipientChange(value)) return undefined
    const wire = value as Record<string, unknown> & {
        readonly channel_id: string
        readonly user: Record<string, unknown> & { readonly id: string }
    }
    const user = decodeUser(wire.user)
    return Object.freeze({ channelId: wire.channel_id, userId: wire.user.id, ...(user ? { user } : {}) })
}

function validateGuildHealthUpdate(value: unknown): boolean {
    return record(value) && identifier(value.guild_id) && typeof value.degraded === "boolean"
}

function decodeGuildHealthUpdate(value: unknown): EventMap["guildHealthUpdate"] | undefined {
    if (!validateGuildHealthUpdate(value)) return undefined
    const wire = value as Record<string, unknown> & { readonly guild_id: string; readonly degraded: boolean }
    return Object.freeze({ guildId: wire.guild_id, degraded: wire.degraded })
}

function validateWebhooksUpdate(value: unknown): boolean {
    return record(value) && identifier(value.guild_id) && identifier(value.channel_id)
}

function decodeWebhooksUpdate(value: unknown) {
    if (!validateWebhooksUpdate(value)) return undefined
    const wire = value as Record<string, unknown> & { readonly guild_id: string; readonly channel_id: string }
    return Object.freeze({ guildId: wire.guild_id, channelId: wire.channel_id })
}

function decodeAuditLogEntryCreate(value: unknown): EventMap["guildAuditLogEntryCreate"] | undefined {
    const audit = decodeAuditLogEntry(value)
    if (
        !audit ||
        !record(value) ||
        !identifier(value.guild_id) ||
        !identifier(value.user_id) ||
        (value.target_id !== null && typeof value.target_id !== "string")
    )
        return undefined
    return Object.freeze({ ...audit, guildId: value.guild_id, userId: value.user_id, targetId: value.target_id })
}

/** Private conversations share the channel dispatch names, distinguished by an absent or null guild ID */
type ChannelDispatch =
    | { readonly kind: "directDelete"; readonly id: string }
    | { readonly kind: "direct"; readonly channel: NonNullable<ReturnType<typeof decodeDirectMessage>> }
    | { readonly kind: "guild"; readonly event: keyof typeof channelEvents; readonly value: unknown }

function decodeChannelDispatch(body: unknown, type: string): ChannelDispatch | undefined | typeof ignored {
    const event = type as keyof typeof channelEvents
    if (record(body) && (body.guild_id === undefined || body.guild_id === null)) {
        // Type 999 is a private conversation kind this SDK version does not project
        if (body.type === 999) return ignored
        if (type === "CHANNEL_DELETE" && identifier(body.id)) return { kind: "directDelete", id: body.id }
        const channel = decodeDirectMessage(body)
        return channel ? { kind: "direct", channel } : undefined
    }
    const value = decodeChannelEvent(event, body)
    return value ? { kind: "guild", event, value } : undefined
}

/**
 * Decode a dispatch that Fluxer sends to the bot's account rather than through its community, and deliver it once.
 * ENTRANCE_SOUND_PLAY (fluxer_api/src/api/user/entrance_sound/EntranceSoundPlayService.ts:56-60 at 6aa78b49) and
 * VOICE_CHANNEL_EFFECT_SEND (fluxer_api/src/api/voice/soundboard/SoundboardSendService.ts:199-208) reach every session of
 * the account, and the shard filter keeps a dispatch with a guild_id on every shard
 * (fluxer_gateway/src/fluxer_gateway/session/dispatch.gleam:160-189). Fluxer's documentation describes that filter only
 * for dispatches without a community (fluxer_docs/src/content/docs/gateway/event-filtering.md:123-125), so nothing there
 * announces the copies. Only the shard that owns the community delivers its copy, and a private call, whose guild_id is
 * null, reaches shard 0 alone. Raw subscribers still see every copy
 */
function accountWide<V extends { readonly guildId: string | null }>(decode: (body: unknown) => V | undefined) {
    return (body: unknown, { shardId = 0, totalShards = 1 }: DispatchContext): V | undefined | typeof ignored => {
        const value = decode(body)
        if (value === undefined) return undefined
        const owner = value.guildId === null ? 0 : guildShardId(value.guildId, totalShards)
        return owner === shardId ? value : ignored
    }
}

const entries: Record<string, DispatchEntry<unknown>> = {
    // Correlated request replies are validated by their owners, which match them to pending requests
    GUILD_MEMBERS_CHUNK: entry({
        decode: passThrough,
        project: ({ body }, sinks) => sinks.memberChunks?.receive(body, sinks.bytes),
    }),
    RATE_LIMITED: entry<{ readonly event: EventMap["rateLimited"]; readonly body: unknown }>({
        event: "rateLimited",
        decode: (body, context) => {
            const event = decodeRateLimited(body, context.shardId ?? 0)
            return event ? { event, body } : undefined
        },
        project: ({ event, body }, sinks) => {
            sinks.memberChunks?.rateLimited(body)
            sinks.emit("rateLimited", event, sinks.bytes)
        },
    }),
    GUILD_COUNTS_UPDATE: entry({
        decode: passThrough,
        project: ({ body }, sinks) => sinks.counts?.receiveGuildCounts(body),
    }),
    CHANNEL_MEMBER_COUNTS_UPDATE: entry({
        decode: passThrough,
        project: ({ body }, sinks) => sinks.counts?.receiveChannelMemberCounts(body),
    }),
    USER_UPDATE: entry({
        event: "userUpdate",
        decode: (body) => decodeUser(body),
        project: (user, sinks) => sinks.emit("userUpdate", user),
    }),
    GUILD_CREATE: entry<DecodedGuildCreateDispatch>({
        decode: decodeGuildCreateDispatch,
        cache: (value, body, sinks, type) => guildCache(body, sinks, type, value.snapshot),
        project: ({ guild, voice, rawVoiceStates, rawBody }, sinks) => {
            if (voice) {
                const [guildBytes, voiceBytes] = splitGuildCreateBytes(sinks.bytes, rawVoiceStates, rawBody)
                sinks.emit("guildCreate", guild, guildBytes)
                sinks.presence?.guildCreate(guild.id)
                sinks.emit("voiceStateSnapshot", voice, voiceBytes)
                return
            }
            sinks.emit("guildCreate", guild, sinks.bytes)
            sinks.presence?.guildCreate(guild.id)
        },
    }),
    GUILD_SYNC: entry<DecodedGuildSyncDispatch>({
        event: "guildSync",
        decode: decodeGuildSyncDispatch,
        cache: (value, body, sinks, type) =>
            guildCache(body, sinks, type, value.kind === "available" ? value.snapshot : undefined),
        project: (value, sinks) => {
            if (value.kind === "unavailable") {
                sinks.emit("guildSync", value.sync, sinks.bytes)
                return
            }
            if (value.voice) {
                const [guildBytes, voiceBytes] = splitGuildCreateBytes(sinks.bytes, value.rawVoiceStates, value.rawBody)
                sinks.emit("guildSync", value.sync, guildBytes)
                sinks.presence?.guildCreate(value.sync.id)
                sinks.emit("voiceStateSnapshot", value.voice, voiceBytes)
                return
            }
            sinks.emit("guildSync", value.sync, sinks.bytes)
            sinks.presence?.guildCreate(value.sync.id)
        },
    }),
    GUILD_MEMBER_LIST_UPDATE: entry({
        event: "guildMemberListUpdate",
        decode: decodeGuildMemberListUpdate,
        project: (update, sinks) => sinks.emit("guildMemberListUpdate", update),
    }),
    THREAD_MEMBER_LIST_UPDATE: entry({
        event: "threadMemberListUpdate",
        decode: decodeThreadMemberListUpdate,
        project: (update, sinks) => sinks.emit("threadMemberListUpdate", update),
    }),
    STAGE_AUDIENCE_LIST_UPDATE: entry({
        event: "stageAudienceListUpdate",
        decode: decodeStageAudienceListUpdate,
        project: (update, sinks) => sinks.emit("stageAudienceListUpdate", update),
    }),
    ...Object.fromEntries(
        (["GUILD_UPDATE", "GUILD_DELETE"] as const).map((type) => [
            type,
            entry({
                event: guildLifecycleEvents[type],
                rawCache: guildCache,
                decode: (body) => decodeGuildLifecycleEvent(type, body),
                project: (update, sinks) => sinks.emit(guildLifecycleEvents[type], update),
            }),
        ]),
    ),
    GUILD_HEALTH_UPDATE: entry({
        event: "guildHealthUpdate",
        validate: validateGuildHealthUpdate,
        decode: decodeGuildHealthUpdate,
        project: (health, sinks) => sinks.emit("guildHealthUpdate", health),
    }),
    VOICE_STATE_UPDATE: entry({
        event: "voiceStateUpdate",
        decode: (body) => decodeVoiceState(body),
        project: (voiceState, sinks) => sinks.emit("voiceStateUpdate", voiceState),
    }),
    // Voice grants and peer signals deliver directly and never write a cache
    VOICE_SERVER_UPDATE: entry({
        event: "voiceServerUpdate",
        decode: decodeVoiceServerUpdate,
        project: (grant, sinks) => sinks.emit("voiceServerUpdate", grant),
    }),
    VOICE_SIGNAL: entry({
        event: "voiceSignal",
        decode: decodeVoiceSignal,
        project: (signal, sinks) => sinks.emit("voiceSignal", signal),
    }),
    VOICE_JOIN_QUEUED: entry({
        event: "voiceJoinQueued" as EventName,
        decode: decodeVoiceJoinQueued,
        project: (queued, sinks) => sinks.emit("voiceJoinQueued" as EventName, queued as never),
    }),
    STAGE_INSTANCE_CREATE: entry({
        event: "stageInstanceCreate" as EventName,
        decode: (body) => decodeStageInstance(body),
        project: (stage, sinks) => sinks.emit("stageInstanceCreate" as EventName, stage as never),
    }),
    STAGE_INSTANCE_UPDATE: entry({
        event: "stageInstanceUpdate" as EventName,
        decode: (body) => decodeStageInstance(body),
        project: (stage, sinks) => sinks.emit("stageInstanceUpdate" as EventName, stage as never),
    }),
    STAGE_INSTANCE_DELETE: entry({
        event: "stageInstanceDelete" as EventName,
        decode: (body) => decodeStageInstance(body),
        project: (stage, sinks) => sinks.emit("stageInstanceDelete" as EventName, stage as never),
    }),
    STAGE_COUNTS_UPDATE: entry({
        event: "stageCountsUpdate" as EventName,
        decode: decodeStageCountsUpdate,
        project: (counts, sinks) => sinks.emit("stageCountsUpdate" as EventName, counts as never),
    }),
    STAGE_VOICE_STATES_SYNC: entry({
        event: "stageVoiceStatesSync" as EventName,
        decode: decodeStageVoiceStatesSync,
        project: (sync, sinks) => sinks.emit("stageVoiceStatesSync" as EventName, sync as never),
    }),
    // Private calls and entrance sounds are notices only and never write a cache
    CALL_CREATE: entry({
        event: "callCreate",
        decode: decodeCallCreate,
        project: (call, sinks) => sinks.emit("callCreate", call),
    }),
    CALL_UPDATE: entry({
        event: "callUpdate",
        decode: decodeCallUpdate,
        project: (call, sinks) => sinks.emit("callUpdate", call),
    }),
    CALL_DELETE: entry({
        event: "callDelete",
        decode: decodeCallDelete,
        project: (call, sinks) => sinks.emit("callDelete", call),
    }),
    ENTRANCE_SOUND_PLAY: entry<EventMap["entranceSoundPlay"]>({
        event: "entranceSoundPlay",
        decode: accountWide(decodeEntranceSoundPlay),
        project: (sound, sinks) => sinks.emit("entranceSoundPlay", sound),
    }),
    PRESENCE_UPDATE: entry({
        event: "presenceUpdate",
        decode: (body) => decodePresenceUpdate(body),
        project: (presence, sinks) => sinks.emit("presenceUpdate", presence),
    }),
    GUILD_EMOJIS_UPDATE: entry({
        event: "guildEmojisUpdate",
        rawCache: guildCache,
        decode: (body) => decodeExpressionUpdate("emojis", body),
        project: (update, sinks) => sinks.emit("guildEmojisUpdate", update),
    }),
    GUILD_STICKERS_UPDATE: entry({
        event: "guildStickersUpdate",
        rawCache: guildCache,
        decode: (body) => decodeExpressionUpdate("stickers", body),
        project: (update, sinks) => sinks.emit("guildStickersUpdate", update),
    }),
    // Sounds are notices only and never write a cache
    GUILD_SOUNDBOARD_SOUND_CREATE: entry({
        event: "guildSoundboardSoundCreate",
        decode: (body) => decodeGuildSound(body),
        project: (sound, sinks) => sinks.emit("guildSoundboardSoundCreate", sound),
    }),
    GUILD_SOUNDBOARD_SOUND_UPDATE: entry({
        event: "guildSoundboardSoundUpdate",
        decode: (body) => decodeGuildSound(body),
        project: (sound, sinks) => sinks.emit("guildSoundboardSoundUpdate", sound),
    }),
    GUILD_SOUNDBOARD_SOUND_DELETE: entry({
        event: "guildSoundboardSoundDelete",
        decode: decodeGuildSoundDelete,
        project: (sound, sinks) => sinks.emit("guildSoundboardSoundDelete", sound),
    }),
    GUILD_SOUNDBOARD_SOUNDS_UPDATE: entry({
        event: "guildSoundboardSoundsUpdate",
        decode: decodeGuildSoundsUpdate,
        project: (update, sinks) => sinks.emit("guildSoundboardSoundsUpdate", update),
    }),
    VOICE_CHANNEL_EFFECT_SEND: entry<EventMap["voiceChannelEffectSend"]>({
        event: "voiceChannelEffectSend",
        decode: accountWide(decodeVoiceChannelEffect),
        project: (effect, sinks) => sinks.emit("voiceChannelEffectSend", effect),
    }),
    CHANNEL_RECIPIENT_ADD: entry({
        event: "directMessageRecipientAdd",
        validate: validateRecipientChange,
        decode: decodeRecipientChange,
        project: (change, sinks) => sinks.emit("directMessageRecipientAdd", change),
    }),
    CHANNEL_RECIPIENT_REMOVE: entry({
        event: "directMessageRecipientRemove",
        validate: validateRecipientChange,
        decode: decodeRecipientChange,
        project: (change, sinks) => sinks.emit("directMessageRecipientRemove", change),
    }),
    WEBHOOKS_UPDATE: entry({
        event: "webhooksUpdate",
        validate: validateWebhooksUpdate,
        decode: decodeWebhooksUpdate,
        project: (update, sinks) => sinks.emit("webhooksUpdate", update),
    }),
    INVITE_CREATE: entry({
        event: "inviteCreate",
        decode: (body, context) => decodeInviteMetadata(body, context.inviteBase),
        project: (invite, sinks) => sinks.emit("inviteCreate", invite),
    }),
    INVITE_DELETE: entry({
        event: "inviteDelete",
        decode: (body) => decodeInviteDelete(body),
        project: (invite, sinks) => sinks.emit("inviteDelete", invite),
    }),
    THREAD_CREATE: entry({
        event: "threadCreate",
        decode: decodeThreadCreate,
        project: (thread, sinks) => sinks.emit("threadCreate", thread),
    }),
    THREAD_UPDATE: entry({
        event: "threadUpdate",
        decode: (body) => decodeThread(body),
        project: (thread, sinks) => sinks.emit("threadUpdate", thread),
    }),
    THREAD_DELETE: entry({
        event: "threadDelete",
        decode: decodeThreadDeletion,
        project: (deletion, sinks) => sinks.emit("threadDelete", deletion),
    }),
    THREAD_LIST_SYNC: entry({
        event: "threadListSync",
        decode: decodeThreadListSync,
        project: (sync, sinks) => sinks.emit("threadListSync", sync),
    }),
    THREAD_MEMBERS_UPDATE: entry({
        event: "threadMembersUpdate",
        decode: decodeThreadMembersUpdate,
        project: (update, sinks) => sinks.emit("threadMembersUpdate", update),
    }),
    THREAD_MEMBER_UPDATE: entry({
        event: "threadMemberUpdate",
        decode: decodeThreadMemberUpdate,
        cache: (_value, body, sinks, type) => guildCache(body, sinks, type),
        project: (update, sinks) => sinks.emit("threadMemberUpdate", update),
    }),
    FORUM_UNREADS: entry({
        event: "forumUnreads" as EventName,
        decode: decodeForumUnreads,
        project: (unreads, sinks) => sinks.emit("forumUnreads" as EventName, unreads as never),
    }),
    GUILD_AUDIT_LOG_ENTRY_CREATE: entry({
        event: "guildAuditLogEntryCreate",
        decode: decodeAuditLogEntryCreate,
        project: (audit, sinks) => sinks.emit("guildAuditLogEntryCreate", audit),
    }),
    MESSAGE_CREATE: entry({
        event: "messageCreate",
        validate: (body) => validateGatewayMessage(body, "MESSAGE_CREATE"),
        decode: (body, context) => context.messageDecoder(body, "MESSAGE_CREATE"),
        cache: (_value, body, sinks, type) => guildCache(body, sinks, type),
        project: (message, sinks) => sinks.emit("messageCreate", message),
    }),
    MESSAGE_UPDATE: entry({
        event: "messageUpdate",
        validate: (body) => validateGatewayMessage(body, "MESSAGE_UPDATE"),
        decode: (body, context) => context.messageDecoder(body, "MESSAGE_UPDATE"),
        cache: (_value, body, sinks, type) => guildCache(body, sinks, type),
        project: (message, sinks) => sinks.emit("messageUpdate", message),
    }),
    TYPING_START: entry({
        event: "typingStart",
        validate: validateTypingStart,
        decode: decodeTypingStart,
        cache: (_value, body, sinks, type) => guildCache(body, sinks, type),
        project: (typing, sinks) => sinks.emit("typingStart", typing),
    }),
    ...Object.fromEntries(
        (Object.keys(guildEvents) as (keyof typeof guildEvents)[]).map((type) => [
            type,
            entry({
                event: guildEvents[type],
                decode: (body) => decodeGuildEvent(type, body),
                project: (update, sinks) => sinks.emit(guildEvents[type], update as never),
            }),
        ]),
    ),
    ...Object.fromEntries(
        Object.keys(channelEvents).map((type) => [
            type,
            entry<ChannelDispatch>({
                decode: (body, _context, type) => decodeChannelDispatch(body, type),
                project: (value, sinks, type) => {
                    if (value.kind === "directDelete")
                        sinks.emit("directMessageDelete", Object.freeze({ id: value.id }))
                    else if (value.kind === "direct")
                        sinks.emit(
                            type === "CHANNEL_CREATE" ? "directMessageCreate" : "directMessageUpdate",
                            value.channel,
                        )
                    else sinks.emit(channelEvents[value.event], value.value as never)
                },
            }),
        ]),
    ),
    CHANNEL_PINS_UPDATE: entry({
        event: "channelPinsUpdate",
        decode: (body) => decodePinsUpdate(body),
        project: (update, sinks) => sinks.emit("channelPinsUpdate", update),
    }),
    MESSAGE_DELETE: entry({
        event: "messageDelete",
        validate: validateDeletion,
        decode: (body) => decodeDeletion(body),
        project: (deletion, sinks) => sinks.emit("messageDelete", deletion),
    }),
    MESSAGE_POLL_VOTE_ADD: entry({
        event: "messagePollVoteAdd",
        decode: decodePollVote,
        project: (vote, sinks) => sinks.emit("messagePollVoteAdd", vote),
    }),
    MESSAGE_POLL_VOTE_ADD_MANY: entry({
        event: "messagePollVoteAddMany",
        decode: decodePollVoteBatch,
        project: (vote, sinks) => sinks.emit("messagePollVoteAddMany", vote),
    }),
    MESSAGE_POLL_VOTE_REMOVE: entry({
        event: "messagePollVoteRemove",
        decode: decodePollVote,
        project: (vote, sinks) => sinks.emit("messagePollVoteRemove", vote),
    }),
    MESSAGE_POLL_VOTE_REMOVE_MANY: entry({
        event: "messagePollVoteRemoveMany",
        decode: decodePollVoteBatch,
        project: (vote, sinks) => sinks.emit("messagePollVoteRemoveMany", vote),
    }),
    MESSAGE_DELETE_BULK: entry({
        event: "messageDeleteBulk",
        validate: validateBulkDeletion,
        decode: (body) => decodeBulkDeletion(body),
        project: (deletion, sinks) => sinks.emit("messageDeleteBulk", deletion),
    }),
    ...Object.fromEntries(
        (Object.keys(reactionEvents) as (keyof typeof reactionEvents)[]).map((type) => [
            type,
            entry({
                event: reactionEvents[type],
                decode: (body) => decodeReaction(type, body),
                // Single reaction additions, batched additions and removals can carry acting members
                ...(memberDecoratedDispatches.has(type)
                    ? { cache: (_value: unknown, body: unknown, sinks: DispatchSinks) => guildCache(body, sinks, type) }
                    : {}),
                project: (reaction, sinks) => sinks.emit(reactionEvents[type], reaction as never),
            }),
        ]),
    ),
}

/** Dispatch types the SDK knows. READY and RESUMED are session control, handled before this table */
const dispatchTable: Readonly<Record<string, DispatchEntry<unknown>>> = Object.freeze(entries)

/** Every dispatch type the table handles, for the checks that compare it with Fluxer's gateway documentation */
export const handledDispatchTypes: readonly string[] = Object.freeze(Object.keys(dispatchTable).sort())

/**
 * The one public event a dispatch type delivers, used to attribute a rejected dispatch whose body is never decoded.
 * Types that deliver several events or none have no answer, such as CHANNEL_CREATE, which is a guild channel or a
 * private conversation, and GUILD_CREATE, which also carries a voice snapshot
 */
export function dispatchEvent(type: string): EventName | undefined {
    return Object.hasOwn(dispatchTable, type) ? dispatchTable[type]!.event : undefined
}

/** Result of routing one dispatch through the table */
export type DispatchResult =
    | { readonly kind: "delivered" | "ignored" | "unknown" }
    /** The body failed its decoder. The decode step re-runs it on a copy to locate the failing field */
    | { readonly kind: "malformed"; readonly decode: (body: unknown) => unknown }

/** Decode, apply cache effects and project one dispatch in that order */
export function routeDispatch(
    type: string,
    body: unknown,
    context: DispatchContext,
    sinks: DispatchSinks,
): DispatchResult {
    if (!Object.hasOwn(dispatchTable, type)) return { kind: "unknown" }
    const handler = dispatchTable[type]!
    const shouldDecode = sinks.shouldDecode ?? dispatchNeeds.get(context.messageDecoder)
    if (
        shouldDecode !== undefined &&
        handler.validate !== undefined &&
        handler.event !== undefined &&
        !shouldDecode(type)
    ) {
        if (!handler.validate(body, context, type))
            return { kind: "malformed", decode: (copy) => handler.decode(copy, context, type) }
        sinks.emit(handler.event, skippedEventPlaceholder as never, 0)
        return { kind: "delivered" }
    }
    handler.rawCache?.(body, sinks, type)
    const value = handler.decode(body, context, type)
    if (value === ignored) return { kind: "ignored" }
    if (value === undefined) return { kind: "malformed", decode: (copy) => handler.decode(copy, context, type) }
    handler.cache?.(value, body, sinks, type)
    handler.project(value, sinks, type)
    return { kind: "delivered" }
}
