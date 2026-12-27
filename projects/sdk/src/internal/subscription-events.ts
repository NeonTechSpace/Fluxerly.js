/**
 * Opcode 14 subscription dispatch decoders, community snapshot collection decoders and RATE_LIMITED projection:
 * GUILD_MEMBER_LIST_UPDATE, THREAD_MEMBER_LIST_UPDATE, STAGE_AUDIENCE_LIST_UPDATE, GUILD_SYNC, GUILD_CREATE
 * collections and RATE_LIMITED.
 * Invariant: Subscription list dispatches validate the whole payload and return frozen snapshots without touching
 * caches. Community snapshot collections decode once per GUILD_CREATE or available GUILD_SYNC and feed both the
 * emitted event and the enabled guild and channel caches without double decoding.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import type {
    GatewayRateLimited,
    GuildCreate,
    GuildMemberListUpdate,
    GuildSnapshotCollections,
    GuildSnapshotMember,
    GuildSync,
    GuildSyncAvailable,
    MemberListGroup,
    MemberListItem,
    MemberListOperation,
    MemberListPresence,
    StageAudienceListItem,
    StageAudienceListOperation,
    StageAudienceListUpdate,
    StageAudienceUser,
    ThreadMemberListItem,
    ThreadMemberListUpdate,
    VoiceStateSnapshot,
} from "#sdk/events"
import type { GuildMember } from "#sdk/guilds"
import { decodeGuildChannels } from "./channel-decode.js"
import { count, identifier, int32, nonNegativeInteger, record } from "./decode/primitives.js"
import { timestamp } from "./decode/timestamp.js"
import { isValidVoiceCacheConnectionId } from "./decode/voice.js"
import { expressionItems } from "./expressions.js"
import { guildSounds } from "./soundboard.js"
import { readRateLimited, type RateLimitedNotice } from "./gateway/frames.js"
import {
    decodeGuildLifecycleEvent,
    decodeGuildSnapshot,
    decodeGuildStageCounts,
    decodeGuildStageInstances,
    decodeMember,
    decodeRoles,
    decodeSnapshotMember,
    decodeVoiceStateSnapshot,
    guildSnapshotDetails,
} from "./guilds.js"
import { decodeMemberListPresence } from "./presence.js"
import { decodeSnapshotThreads } from "./thread-events.js"

/** Pre-decoded snapshot collections shared between emitted guildCreate / guildSync events and enabled caches */
export interface DecodedGuildSnapshot {
    readonly collections: GuildSnapshotCollections
    readonly skippedThreads: readonly string[]
}

/** Decoded GUILD_CREATE dispatch bundle with collections decoded once and optional voice-state snapshot */
export interface DecodedGuildCreateDispatch {
    readonly guild: GuildCreate
    readonly snapshot: DecodedGuildSnapshot
    readonly voice: VoiceStateSnapshot | undefined
    readonly rawVoiceStates?: unknown
    readonly rawBody?: unknown
}

/** Decoded GUILD_SYNC dispatch bundle, either an available full snapshot or an unavailable notice */
export type DecodedGuildSyncDispatch =
    | {
          readonly kind: "available"
          readonly sync: GuildSyncAvailable
          readonly snapshot: DecodedGuildSnapshot
          readonly voice: VoiceStateSnapshot | undefined
          readonly rawVoiceStates?: unknown
          readonly rawBody?: unknown
      }
    | {
          readonly kind: "unavailable"
          readonly sync: Extract<GuildSync, { readonly unavailable: true }>
      }

/** Decode all collections of a GUILD_CREATE or available GUILD_SYNC snapshot in a single pass */
function decodeGuildSnapshotCollections(
    value: Readonly<Record<string, unknown>>,
    guildId: string,
): DecodedGuildSnapshot {
    const channels = value.channels === undefined ? undefined : decodeGuildChannels(value.channels, guildId)
    const roles = value.roles === undefined ? undefined : decodeRoles(value.roles, guildId)
    const emojis = value.emojis === undefined ? undefined : expressionItems("emojis", value.emojis, guildId)
    const stickers = value.stickers === undefined ? undefined : expressionItems("stickers", value.stickers, guildId)
    const soundboardSounds =
        value.soundboard_sounds === undefined ? undefined : guildSounds(value.soundboard_sounds, guildId)
    const threadSnapshot = decodeSnapshotThreads(value, guildId)
    const threads = Array.isArray(value.threads) ? Object.freeze([...threadSnapshot.threads]) : undefined
    let members: readonly GuildSnapshotMember[] | undefined
    if (Array.isArray(value.members)) {
        const list: GuildSnapshotMember[] = []
        for (const item of value.members as readonly unknown[]) {
            const member = decodeSnapshotMember(item, guildId)
            // allow-silent: A malformed member entry in a community snapshot is skipped individually rather than dropping the community
            if (member) list.push(member)
        }
        members = Object.freeze(list)
    }
    const collections: GuildSnapshotCollections = Object.freeze({
        ...(channels === undefined ? {} : { channels }),
        ...(roles === undefined ? {} : { roles }),
        ...(emojis === undefined ? {} : { emojis }),
        ...(stickers === undefined ? {} : { stickers }),
        ...(soundboardSounds === undefined ? {} : { soundboardSounds }),
        ...(threads === undefined ? {} : { threads }),
        ...(members === undefined ? {} : { members }),
    })
    return { collections, skippedThreads: threadSnapshot.skipped }
}

/** Decode one GUILD_CREATE dispatch together with its collections and optional voice-state snapshot */
export function decodeGuildCreateDispatch(body: unknown): DecodedGuildCreateDispatch | undefined {
    const base = decodeGuildLifecycleEvent("GUILD_CREATE", body) as GuildCreate | undefined
    if (!base || !record(body)) return undefined
    const snapshot = decodeGuildSnapshotCollections(body, base.id)
    const guild: GuildCreate = Object.freeze({ ...base, ...snapshot.collections })
    if (!Object.hasOwn(body, "voice_states")) return { guild, snapshot, voice: undefined }
    const voice = decodeVoiceStateSnapshot(body)
    return voice ? { guild, snapshot, voice, rawVoiceStates: body.voice_states, rawBody: body } : undefined
}

/** Decode one GUILD_SYNC dispatch into either an available full snapshot or an unavailable notice */
export function decodeGuildSyncDispatch(body: unknown): DecodedGuildSyncDispatch | undefined {
    if (!record(body) || !identifier(body.id)) return undefined
    if (body.unavailable === true) {
        if (body.unavailable_hidden !== undefined && typeof body.unavailable_hidden !== "boolean") return undefined
        return {
            kind: "unavailable",
            sync: Object.freeze({
                id: body.id,
                unavailable: true as const,
                ...(body.unavailable_hidden === undefined ? {} : { unavailableHidden: body.unavailable_hidden }),
            }),
        }
    }
    if (Object.hasOwn(body, "unavailable") && body.unavailable !== false) return undefined
    const baseGuild = decodeGuildSnapshot(body)
    const details = baseGuild && guildSnapshotDetails(body)
    if (!baseGuild || !details) return undefined
    const stageInstances =
        body.stage_instances === undefined ? undefined : decodeGuildStageInstances(body.stage_instances, baseGuild.id)
    if (body.stage_instances !== undefined && stageInstances === undefined) return undefined
    const stageCounts = body.stage_counts === undefined ? undefined : decodeGuildStageCounts(body.stage_counts)
    if (body.stage_counts !== undefined && stageCounts === undefined) return undefined
    const snapshot = decodeGuildSnapshotCollections(body, baseGuild.id)
    const sync: GuildSyncAvailable = Object.freeze({
        ...baseGuild,
        unavailable: false as const,
        ...details,
        ...(stageInstances === undefined ? {} : { stageInstances }),
        ...(stageCounts === undefined ? {} : { stageCounts }),
        ...snapshot.collections,
    })
    if (!Object.hasOwn(body, "voice_states")) return { kind: "available", sync, snapshot, voice: undefined }
    const voice = decodeVoiceStateSnapshot(body)
    return voice
        ? { kind: "available", sync, snapshot, voice, rawVoiceStates: body.voice_states, rawBody: body }
        : undefined
}

function decodeRange(value: unknown): readonly [number, number] | undefined {
    if (!Array.isArray(value) || value.length !== 2) return undefined
    const [start, end] = value as [unknown, unknown]
    if (!nonNegativeInteger(start) || !nonNegativeInteger(end) || end < start) return undefined
    return Object.freeze([start, end] as const)
}

function decodeMemberListGroup(value: unknown): MemberListGroup | undefined {
    if (!record(value) || typeof value.id !== "string" || value.id.length === 0 || !count(value.count)) return undefined
    return Object.freeze({ id: value.id, count: value.count })
}

function decodeMemberListItem(value: unknown, guildId: string): MemberListItem | undefined {
    if (!record(value)) return undefined
    const hasGroup = value.group !== undefined
    const hasMember = value.member !== undefined
    if (!hasGroup && !hasMember) return undefined
    let group: MemberListGroup | undefined
    if (hasGroup) {
        group = decodeMemberListGroup(value.group)
        if (!group) return undefined
    }
    let member: GuildMember | undefined
    let presence: MemberListPresence | null = null
    if (hasMember) {
        if (!record(value.member)) return undefined
        member = decodeMember(value.member, guildId)
        if (!member) return undefined
        if (value.member.presence !== undefined && value.member.presence !== null) {
            const decoded = decodeMemberListPresence(value.member.presence)
            if (!decoded) return undefined
            presence = decoded
        } else {
            presence = null
        }
    }
    return Object.freeze({
        ...(group === undefined ? {} : { group }),
        ...(member === undefined ? {} : { member, presence }),
    })
}

function decodeMemberListOperation(value: unknown, guildId: string): MemberListOperation | undefined {
    if (!record(value) || typeof value.op !== "string") return undefined
    switch (value.op) {
        case "SYNC": {
            const range = decodeRange(value.range)
            if (!range || !Array.isArray(value.items)) return undefined
            const items: MemberListItem[] = []
            for (const rawItem of value.items as readonly unknown[]) {
                const item = decodeMemberListItem(rawItem, guildId)
                if (!item) return undefined
                items.push(item)
            }
            return Object.freeze({ op: "SYNC" as const, range, items: Object.freeze(items) })
        }
        case "INSERT":
        case "UPDATE": {
            if (!nonNegativeInteger(value.index)) return undefined
            const item = decodeMemberListItem(value.item, guildId)
            if (!item) return undefined
            return Object.freeze({ op: value.op, index: value.index, item })
        }
        case "DELETE": {
            if (!nonNegativeInteger(value.index)) return undefined
            return Object.freeze({ op: "DELETE" as const, index: value.index })
        }
        case "INVALIDATE": {
            const range = decodeRange(value.range)
            if (!range) return undefined
            return Object.freeze({ op: "INVALIDATE" as const, range })
        }
        default:
            return undefined
    }
}

/** Decode one GUILD_MEMBER_LIST_UPDATE dispatch into a frozen snapshot, or undefined when malformed */
export function decodeGuildMemberListUpdate(value: unknown): GuildMemberListUpdate | undefined {
    if (
        !record(value) ||
        !identifier(value.guild_id) ||
        typeof value.id !== "string" ||
        value.id.length === 0 ||
        !identifier(value.channel_id) ||
        !count(value.member_count) ||
        !count(value.online_count) ||
        !Array.isArray(value.groups) ||
        !Array.isArray(value.ops)
    )
        return undefined
    const groups: MemberListGroup[] = []
    for (const rawGroup of value.groups as readonly unknown[]) {
        const group = decodeMemberListGroup(rawGroup)
        if (!group) return undefined
        groups.push(group)
    }
    const ops: MemberListOperation[] = []
    for (const rawOp of value.ops as readonly unknown[]) {
        const op = decodeMemberListOperation(rawOp, value.guild_id)
        if (!op) return undefined
        ops.push(op)
    }
    return Object.freeze({
        guildId: value.guild_id,
        id: value.id,
        channelId: value.channel_id,
        memberCount: value.member_count,
        onlineCount: value.online_count,
        groups: Object.freeze(groups),
        ops: Object.freeze(ops),
    })
}

/** Decode one THREAD_MEMBER_LIST_UPDATE dispatch into a frozen snapshot, or undefined when malformed */
export function decodeThreadMemberListUpdate(value: unknown): ThreadMemberListUpdate | undefined {
    if (!record(value) || !identifier(value.guild_id) || !identifier(value.thread_id) || !Array.isArray(value.members))
        return undefined
    const members: ThreadMemberListItem[] = []
    for (const item of value.members as readonly unknown[]) {
        if (!record(item) || !identifier(item.user_id) || !timestamp(item.join_timestamp) || !int32(item.flags))
            return undefined
        let member: GuildMember | null = null
        if (item.member !== null) {
            const decoded = decodeMember(item.member, value.guild_id)
            if (!decoded || decoded.userId !== item.user_id) return undefined
            member = decoded
        }
        const presence = decodeMemberListPresence(item.presence)
        if (!presence) return undefined
        members.push(
            Object.freeze({
                userId: item.user_id,
                joinedAt: item.join_timestamp,
                flags: item.flags,
                member,
                presence,
            }),
        )
    }
    return Object.freeze({
        guildId: value.guild_id,
        threadId: value.thread_id,
        members: Object.freeze(members),
    })
}

function decodeStageAudienceUser(value: unknown): StageAudienceUser | undefined {
    if (!record(value)) return undefined
    if (
        (value.username !== undefined && typeof value.username !== "string") ||
        (value.discriminator !== undefined && typeof value.discriminator !== "string") ||
        (value.global_name !== undefined && typeof value.global_name !== "string") ||
        (value.avatar !== undefined && typeof value.avatar !== "string") ||
        (value.avatar_color !== undefined && (!count(value.avatar_color) || value.avatar_color > 0xffffff)) ||
        (value.bot !== undefined && typeof value.bot !== "boolean") ||
        (value.flags !== undefined && !nonNegativeInteger(value.flags))
    )
        return undefined
    return Object.freeze({
        ...(value.username === undefined ? {} : { username: value.username }),
        ...(value.discriminator === undefined ? {} : { discriminator: value.discriminator }),
        ...(value.global_name === undefined ? {} : { globalName: value.global_name }),
        ...(value.avatar === undefined ? {} : { avatar: value.avatar }),
        ...(value.avatar_color === undefined ? {} : { avatarColor: value.avatar_color }),
        ...(value.bot === true ? { isBot: true as const } : {}),
        ...(value.flags === undefined ? {} : { flags: value.flags }),
    })
}

function decodeStageAudienceListItem(value: unknown): StageAudienceListItem | undefined {
    if (
        !record(value) ||
        !identifier(value.user_id) ||
        !isValidVoiceCacheConnectionId(value.connection_id) ||
        typeof value.suppress !== "boolean" ||
        (value.request_to_speak_timestamp !== undefined && !timestamp(value.request_to_speak_timestamp)) ||
        (value.moderator !== undefined && typeof value.moderator !== "boolean") ||
        (value.nick !== undefined && typeof value.nick !== "string") ||
        (value.avatar !== undefined && typeof value.avatar !== "string")
    )
        return undefined
    const user = decodeStageAudienceUser(value.user)
    if (!user) return undefined
    return Object.freeze({
        userId: value.user_id,
        connectionId: value.connection_id,
        isSuppressed: value.suppress,
        ...(value.request_to_speak_timestamp === undefined
            ? {}
            : { requestToSpeakTimestamp: value.request_to_speak_timestamp }),
        ...(value.moderator === undefined ? {} : { isModerator: value.moderator }),
        user,
        ...(value.nick === undefined ? {} : { nickname: value.nick }),
        ...(value.avatar === undefined ? {} : { avatar: value.avatar }),
    })
}

/** Decode one STAGE_AUDIENCE_LIST_UPDATE dispatch into a frozen snapshot, or undefined when malformed */
export function decodeStageAudienceListUpdate(value: unknown): StageAudienceListUpdate | undefined {
    if (
        !record(value) ||
        !identifier(value.guild_id) ||
        !identifier(value.channel_id) ||
        !count(value.count) ||
        !Array.isArray(value.ops)
    )
        return undefined
    const ops: StageAudienceListOperation[] = []
    for (const rawOp of value.ops as readonly unknown[]) {
        if (!record(rawOp) || rawOp.op !== "SYNC" || !Array.isArray(rawOp.items)) return undefined
        const range = decodeRange(rawOp.range)
        if (!range) return undefined
        const items: StageAudienceListItem[] = []
        for (const rawItem of rawOp.items as readonly unknown[]) {
            const item = decodeStageAudienceListItem(rawItem)
            if (!item) return undefined
            items.push(item)
        }
        ops.push(Object.freeze({ op: "SYNC" as const, range, items: Object.freeze(items) }))
    }
    return Object.freeze({
        guildId: value.guild_id,
        channelId: value.channel_id,
        count: value.count,
        ops: Object.freeze(ops),
    })
}

const maxMetaDepth = 32
const maxMetaNodes = 1_024

/** Deep-clone and freeze an opaque JSON metadata object without prototype pollution or stack recursion */
function cloneMetadataObject(root: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> | undefined {
    const out: Record<string, unknown> = {}
    const containers: object[] = [out]
    const seen = new Set<object>([root])
    type Frame =
        | {
              readonly kind: "object"
              readonly source: Readonly<Record<string, unknown>>
              readonly target: Record<string, unknown>
              readonly depth: number
          }
        | {
              readonly kind: "array"
              readonly source: readonly unknown[]
              readonly target: unknown[]
              readonly depth: number
          }
    const stack: Frame[] = [{ kind: "object", source: root, target: out, depth: 0 }]
    let nodes = 1

    const convert = (item: unknown, depth: number): { readonly ok: true; readonly value: unknown } | undefined => {
        nodes += 1
        if (nodes > maxMetaNodes) return undefined
        if (item === null || typeof item === "string" || typeof item === "boolean") return { ok: true, value: item }
        if (typeof item === "number") return Number.isFinite(item) ? { ok: true, value: item } : undefined
        if (typeof item !== "object") return undefined
        if (depth >= maxMetaDepth || seen.has(item)) return undefined
        seen.add(item)
        if (Array.isArray(item)) {
            const copy: unknown[] = []
            containers.push(copy)
            stack.push({ kind: "array", source: item, target: copy, depth: depth + 1 })
            return { ok: true, value: copy }
        }
        const copy: Record<string, unknown> = {}
        containers.push(copy)
        stack.push({
            kind: "object",
            source: item as Readonly<Record<string, unknown>>,
            target: copy,
            depth: depth + 1,
        })
        return { ok: true, value: copy }
    }

    while (stack.length > 0) {
        const frame = stack.pop()!
        if (frame.kind === "array") {
            for (const item of frame.source) {
                const cloned = convert(item, frame.depth)
                if (!cloned) return undefined
                frame.target.push(cloned.value)
            }
        } else {
            for (const key of Object.keys(frame.source)) {
                const cloned = convert(frame.source[key], frame.depth)
                if (!cloned) return undefined
                Object.defineProperty(frame.target, key, {
                    value: cloned.value,
                    enumerable: true,
                    writable: false,
                    configurable: false,
                })
            }
        }
    }
    for (const container of containers) Object.freeze(container)
    return out
}

/** Project one validated RateLimitedNotice into a frozen public GatewayRateLimited event */
export function projectRateLimited(notice: RateLimitedNotice, shardId: number): GatewayRateLimited | undefined {
    const meta = cloneMetadataObject(notice.meta)
    if (!meta) return undefined
    const guildId = identifier(meta.guild_id) ? meta.guild_id : undefined
    const nonce = typeof meta.nonce === "string" && meta.nonce.length > 0 ? meta.nonce : undefined
    return Object.freeze({
        shardId,
        opcode: notice.opcode,
        retryAfterMs: notice.retryAfterMs,
        ...(guildId === undefined ? {} : { guildId }),
        ...(nonce === undefined ? {} : { nonce }),
        meta,
    })
}

/** Decode one post-READY RATE_LIMITED dispatch into a frozen GatewayRateLimited event */
export function decodeRateLimited(value: unknown, shardId: number): GatewayRateLimited | undefined {
    const notice = readRateLimited(value)
    return notice.rejected ? undefined : projectRateLimited(notice, shardId)
}
