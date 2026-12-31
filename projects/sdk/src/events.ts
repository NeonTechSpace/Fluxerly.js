import type { Message, MessageCore, MessageDeletion, MessageBulkDeletion } from "./messages.js"
import type { ChannelPinsUpdate } from "./pins.js"
import type { Guild, GuildDeletion, GuildMember, GuildRole, MemberReference } from "./guilds.js"
import type { GuildEmoji, GuildSticker } from "./expressions.js"
import type { GuildSoundboardSound, SoundboardSoundReference } from "./soundboard.js"
import type { MessageReaction, MessageReactionBatch, MessageReactionEmojiRemoval, ReactionTarget } from "./reactions.js"
import type { InviteMetadata } from "./invites.js"
import type { AuditLogEntry } from "./audit-logs.js"
import type { GuildChannel, GuildThreadChannel, ThreadMember } from "./channels.js"
import type { GatewayDispatchPayloads, GatewayErrorData } from "./gateway-payloads.js"
import type { ForumUnreads, GatewayReadyInfo } from "./gateway.js"
import type { StageCounts, StageCountsUpdate, StageInstance, StageVoiceStatesSync, VoiceJoinQueued } from "./stages.js"
import type { DirectMessageChannel, User } from "./users.js"
import type { VoiceServerUpdate, VoiceSignal } from "./voice.js"

/** Notice that the webhooks in a channel changed.
 * No webhook details or token are included. Fetch the current set explicitly if needed.
 * This notification does not write or invalidate an SDK cache
 *
 * @category Events and collectors
 */
export interface WebhooksUpdate {
    /** Community that owns the channel, as a decimal ID */
    readonly guildId: string
    /** Channel whose webhook collection changed */
    readonly channelId: string
}

/** Notice that an invite was deleted, without its former settings.
 * Treat the code as access-granting data and keep it out of diagnostics and public logs
 *
 * @category Events and collectors
 */
export interface InviteDeleteEvent {
    /** Deleted invite's code, the stable identity supplied for this event */
    readonly code: string
    /** Invite destination channel ID, when supplied */
    readonly channelId?: string
    /** Invite destination community ID, when supplied */
    readonly guildId?: string
}

/** Audit entry newly written in a community, using the same field names as audit-log requests.
 * The entry and its nested data are frozen. Access requires Fluxer's VIEW_AUDIT_LOG permission.
 * The reason, options and changes fields can contain application or provider data, so do not treat them as safe diagnostics.
 * Numeric and boolean option values are converted to the same types used by audit-log reads
 * @example
 * ```ts
 * import type { Client } from "@neontechspace/fluxerly"
 * export function administrativeEventsExample(client: Client) {
 *     return client.subscribe("guildAuditLogEntryCreate", { maxPendingMessages: 10 })
 * }
 * ```
 *
 * @category Events and collectors
 */
export interface GuildAuditLogEntryCreate extends AuditLogEntry {
    /** Community that recorded the entry */
    readonly guildId: string
    /** Acting account ID supplied for this entry */
    readonly userId: string
    /** Affected resource ID or invite code, or null when Fluxer recorded no target */
    readonly targetId: string | null
}

/** Notice that an account began typing, not a lasting indication that it is still typing.
 * The SDK does not cache this notice or fetch the user or channel. With the members cache enabled, the member that Fluxer
 * attached is stored there
 *
 * @category Events and collectors
 */
export interface TypingStart {
    /** Channel ID where typing began */
    readonly channelId: string
    /** Account ID that began typing */
    readonly userId: string
    /** Fluxer's Unix timestamp in whole seconds, not milliseconds */
    readonly timestamp: number
    /** Owning community ID, when supplied. Absence alone does not prove that the channel is private */
    readonly guildId?: string
    /**
     * Community membership of the account that began typing, as Fluxer attached it from the community's current state at
     * dispatch time. It is a frozen observation, omitted in direct messages, for accounts that left the community, and
     * when the member Fluxer sent does not decode or comes without the account's name, which never costs the event itself.
     * The members cache, when enabled, handles it as MessageReaction.member describes
     */
    readonly member?: GuildMember
}

/** Custom emoji collection supplied in one community update, frozen in received order.
 * No creator accounts or image contents are included. This is not an initial enumeration or an automatic cache refill
 * @example
 * ```ts
 * import type { Client } from "@neontechspace/fluxerly"
 * export function expressionEventsExample(client: Client) {
 *     return client.subscribe("guildEmojisUpdate", { maxPendingMessages: 10 })
 * }
 * ```
 *
 * @category Events and collectors
 */
export interface GuildEmojisUpdate {
    /** Community that owns this emoji collection, as a decimal ID */
    readonly guildId: string
    /** Emoji snapshots in Fluxer's received order */
    readonly items: readonly GuildEmoji[]
}

/** Custom sticker collection supplied in one community update, frozen in received order.
 * No creator accounts or image contents are included. This is not an initial enumeration or an automatic cache refill
 *
 * @category Events and collectors
 */
export interface GuildStickersUpdate {
    /** Community that owns this sticker collection, as a decimal ID */
    readonly guildId: string
    /** Sticker snapshots in Fluxer's received order */
    readonly items: readonly GuildSticker[]
}

/** Identity of a soundboard sound that was deleted from a community, frozen and without the sound itself
 *
 * @category Events and collectors
 */
export interface GuildSoundboardSoundDelete extends SoundboardSoundReference {}

/** Soundboard sounds of one community that changed at once, frozen in received order.
 * Fluxer sends it when a community's sound limit or a deletion above that limit changes which sounds are available, and
 * with every sound the community has after its soundboard goes on, for the whole instance or for this community. Update the listed sounds and keep the
 * others, unlike guildEmojisUpdate and guildStickersUpdate, whose items replace the whole collection
 *
 * @category Events and collectors
 */
export interface GuildSoundboardSoundsUpdate {
    /** Community that owns these sounds, as a decimal ID */
    readonly guildId: string
    /** Only the changed sounds, in Fluxer's received order */
    readonly changed: readonly GuildSoundboardSound[]
}

/** Emoji Fluxer shows while a soundboard sound plays
 *
 * @category Events and collectors
 */
export interface VoiceChannelEffectEmoji {
    /** Custom emoji ID, or null for a Unicode emoji */
    readonly id: string | null
    /** Custom emoji name, or the Unicode emoji itself */
    readonly name: string
    /** Whether the custom emoji is animated, false for a Unicode emoji */
    readonly animated: boolean
}

/** A soundboard sound or entrance sound that someone played in a voice channel or call this account is connected to.
 * Fluxer sends it to every connected account, including the one that played the sound. A soundboard sound plays only while
 * the instance has its soundboard on and everyone in the call is on Fluxer's new voice system. Each client fetches and plays the audio itself, so the SDK downloads and plays nothing.
 * Build the address of the audio file with assets.soundboardSound
 *
 * @category Events and collectors
 */
export interface VoiceChannelEffect {
    /** Voice channel or private call channel ID */
    readonly channelId: string
    /** Community that owns the voice channel, or null for a private call */
    readonly guildId: string | null
    /** Account that played the sound */
    readonly userId: string
    /** Played sound ID */
    readonly soundId: string
    /** Playback volume from 0 through 1 */
    readonly volume: number
    /** Emoji of the sound, or null without one */
    readonly emoji: VoiceChannelEffectEmoji | null
    /** Fluxer's animation type for an entrance sound, 0 for premium or 1 for basic, or null for a soundboard sound */
    readonly animationType: number | null
    /** Fluxer's animation ID from 0 through 20, 0 for a soundboard sound */
    readonly animationId: number
}

/** Frozen community-server health notice, without a cache write or automatic reconnect.
 * A degraded community server is lagging, not disconnected or unavailable
 *
 * @category Events and collectors
 */
export interface GuildHealthUpdate {
    /** Community whose server health changed, as a decimal ID */
    readonly guildId: string
    /** True while the community's server is lagging, false when it recovers. This does not report disconnection or unavailability */
    readonly degraded: boolean
}

/**
 * Member entry carried inside a GUILD_CREATE or GUILD_SYNC snapshot.
 * Startup GUILD_CREATE bursts send each member's user with only id, leaving username, isBot and user omitted until a
 * later full snapshot or member fetch supplies them. Full snapshots such as GUILD_SYNC and post-startup joins include
 * username and isBot
 *
 * @category Events and collectors
 */
export interface GuildSnapshotMember extends Omit<GuildMember, "username" | "isBot" | "user"> {
    /** Account username, omitted in startup GUILD_CREATE bursts where Fluxer sends only user.id */
    readonly username?: string
    /** Account bot flag, omitted in startup GUILD_CREATE bursts where Fluxer sends only user.id */
    readonly isBot?: boolean
    /** Complete public account decoded from user, omitted when Fluxer sends only a partial user */
    readonly user?: User
}

/**
 * Snapshot collections carried by GUILD_CREATE and available GUILD_SYNC dispatches.
 * Each collection is frozen in received order and omitted when absent or malformed on the wire.
 * Malformed threads and members are skipped individually rather than dropping the community snapshot
 *
 * @category Events and collectors
 */
export interface GuildSnapshotCollections {
    /** Community channels included in the snapshot, omitted when absent or malformed */
    readonly channels?: readonly GuildChannel[]
    /** Community roles included in the snapshot, omitted when absent or malformed */
    readonly roles?: readonly GuildRole[]
    /** Custom emojis included in the snapshot, omitted when absent or malformed */
    readonly emojis?: readonly GuildEmoji[]
    /** Custom stickers included in the snapshot, omitted when absent or malformed */
    readonly stickers?: readonly GuildSticker[]
    /** Soundboard sounds included in the snapshot, omitted when malformed, when the community has none or while its
     * soundboard is off
     */
    readonly soundboardSounds?: readonly GuildSoundboardSound[]
    /** Active threads included in the snapshot, omitted when absent or non-array */
    readonly threads?: readonly GuildThreadChannel[]
    /** Community members included in the snapshot, omitted when absent or non-array */
    readonly members?: readonly GuildSnapshotMember[]
}

/** Frozen community data received with an availability event, plus information about whether this is a new join.
 * The event keeps the Guild fields and snapshot collections. REST results and cached Guild values do not gain join state.
 * Subscribe before connecting to receive startup availability events. The `connect` call does not wait for them
 *
 * Join classification requires a Fluxer bot gateway implementing the unavailable-marker distinction.
 * Older or custom instances that omit the marker for startup snapshots cannot be classified reliably.
 * The SDK does not detect that support or infer joins from readiness, elapsed time or cache contents.
 * A supplied marker other than false is invalid for an available snapshot. The event is skipped by default, or ends the
 * connection without retry when gateway.onMalformedDispatch is "terminate"
 * @example
 * ```ts
 * import type { Client } from "@neontechspace/fluxerly"
 *
 * export function waitForGuildJoin(client: Client) {
 *     return client.waitFor("guildCreate", { filter: (guild) => guild.isNewJoin, timeoutMs: 30_000 })
 * }
 * ```
 * @example
 * ```ts
 * import type { Client } from "@neontechspace/fluxerly/effect"
 *
 * export function waitForGuildJoinEffect(client: Client) {
 *     return client.waitFor("guildCreate", { filter: (guild) => guild.isNewJoin, timeoutMs: 30_000 })
 * }
 * ```
 *
 * @category Events and collectors
 */
export interface GuildCreate extends Guild, GuildSnapshotCollections {
    /** True when the outer GUILD_CREATE omits unavailable, false when it supplies literal false.
     * On a supporting bot gateway, true identifies the first create for a community joined during this session
     * and absent from READY. It remains true if temporary unavailability preceded that first create.
     * Startup and recovery snapshots carry false, including a fresh Identify's membership baseline.
     * A retained join dispatch may replay during Resume, so this is not an exactly-once notification
     */
    readonly isNewJoin: boolean
    /** Members of the community when Fluxer delivered this event, or absent when the event carried none. Fluxer documents
     * it on every create. This is a snapshot that GUILD_UPDATE does not refresh and the guild cache does not store, so it
     * can be outdated immediately. Request current totals with guilds.fetchCounts, which returns a GuildCount
     */
    readonly memberCount?: number
    /** Online members of the community when Fluxer delivered this event, or absent when the event carried none. Fluxer
     * counts members with a live gateway session whose status is not offline or invisible, and every recipient receives
     * the same guild-wide figure. It has the snapshot limits of memberCount. GuildCount.onlineCount differs, because it
     * counts only the online members visible to the requesting account
     */
    readonly onlineCount?: number
    /** ISO 8601 time the bot joined the community, null when Fluxer reports none, or absent when the event carried no
     * value. It is delivered with this event only and is not part of Guild or the guild cache
     */
    readonly joinedAt?: string | null
    /** True while the soundboard is on for this community, or absent while it is off and on older servers. Read
     * soundboard on guildUpdate for later changes. A guildSoundboardSoundsUpdate also means that it is on
     */
    readonly soundboard?: boolean
    /** Active stage instances in this community supplied on startup or guild availability, when present */
    readonly stageInstances?: readonly StageInstance[]
    /** Stage listener and speaker counts in this community supplied on startup or guild availability, when present */
    readonly stageCounts?: readonly StageCounts[]
}

/** Frozen current configuration of a community after a change. The guild cache does not keep soundboard
 *
 * @category Events and collectors
 */
export interface GuildUpdate extends Guild {
    /** Whether the soundboard is on for this community, or absent on older servers */
    readonly soundboard?: boolean
}

/**
 * Available community snapshot delivered by GUILD_SYNC in response to opcode 14 Lazy Request `sync: true`.
 * Replaces the community's cached guild, roles, emojis, stickers, channels, threads and voice states before delivery,
 * matching GUILD_CREATE
 *
 * @category Events and collectors
 */
export interface GuildSyncAvailable extends Guild, GuildSnapshotCollections {
    /** Discriminator indicating the community is available and carries full snapshot data */
    readonly unavailable: false
    /** Members of the community when Fluxer delivered this sync, when present */
    readonly memberCount?: number
    /** Online members of the community when Fluxer delivered this sync, when present */
    readonly onlineCount?: number
    /** ISO 8601 time the bot joined the community, null when none, or absent when omitted */
    readonly joinedAt?: string | null
    /** True while the soundboard is on for this community, or absent while it is off and on older servers */
    readonly soundboard?: boolean
    /** Active stage instances in this community, when present */
    readonly stageInstances?: readonly StageInstance[]
    /** Stage listener and speaker counts in this community, when present */
    readonly stageCounts?: readonly StageCounts[]
}

/**
 * Unavailable community notice delivered by GUILD_SYNC in response to opcode 14 Lazy Request `sync: true`.
 * Clears the community's cached guild, roles, emojis, stickers, members, channels, messages and voice states before
 * delivery, matching GUILD_DELETE
 *
 * @category Events and collectors
 */
export interface GuildSyncUnavailable {
    /** Decimal ID of the unavailable community */
    readonly id: string
    /** Discriminator indicating the community is currently unavailable */
    readonly unavailable: true
    /** Whether Fluxer marked this unavailable community as hidden, omitted when absent */
    readonly unavailableHidden?: boolean
}

/**
 * Frozen GUILD_SYNC dispatch delivered in response to opcode 14 Lazy Request `sync: true`.
 * Narrow on `unavailable` to distinguish a full community snapshot from an unavailable notice
 *
 * @category Events and collectors
 */
export type GuildSync = GuildSyncAvailable | GuildSyncUnavailable

/** Payload types for community availability, configuration and visibility events.
 * A create event can mean an existing community became available, rather than a new community was created
 * @example
 * ```ts
 * import type { Client } from "@neontechspace/fluxerly"
 *
 * export function guildEventsExample(client: Client) {
 *     return client.subscribe("guildDelete", { maxPendingMessages: 10 })
 * }
 * ```
 *
 * @category Events and collectors
 */
export interface GuildLifecycleEvents {
    /** Community data became available, including startup hydration, recovery and joins.
     * Use isNewJoin for the provider's join distinction, subject to GuildCreate's gateway-support and replay limits.
     * Before delivery, fills the enabled community, role, emoji, sticker and channel caches from the snapshot, replacing this
     * community's earlier roles, emojis, stickers, channels and threads. The channel cache takes the active threads the
     * bot can view, and a malformed thread is left out with a gateway.threadSkipped Warn record.
     * The enabled member cache stores the members the snapshot lists, which are the bot's own and those in voice channels,
     * without treating them as the community's member list. The snapshots sent while a session starts list member accounts
     * by ID only, so from those only the bot's own member is stored, completed from READY's account
     */
    readonly guildCreate: GuildCreate
    /** Current community configuration, not a patch to merge. EventContext.previous holds the enabled community
     * cache's snapshot from before the update
     */
    readonly guildUpdate: GuildUpdate
    /** Community visibility ended or became temporarily unavailable, without establishing deletion or the bot's membership outcome.
     * Before delivery, enabled community-resource and channel caches invalidate this community's observations.
     * Cached messages in this community or with unknown community scope also invalidate, since the SDK has no channel-to-community lookup index.
     * EventContext.previous holds the enabled community cache's snapshot from before the event
     */
    readonly guildDelete: GuildDeletion
}

/**
 * Account presence reported by Fluxer at one point in time, not a cached or continuously updated status.
 * Changes can be missed during connection gaps. The SDK does not fetch missing presence or account details.
 * Community-scoped updates include guildId, while valid account-scoped observations can omit it.
 * Listening for this event does not request community-member presence subscriptions or guarantee delivery.
 * The hosted provider delivers bot presence through community subscriptions, not friends or group DMs.
 * Common statuses are online, idle, dnd and offline. A status this SDK version does not recognize is reported as unknown.
 * Fluxer's user snapshot on a presence update is not kept, because it can lack fields. Read the raw event for it
 *
 * @example
 * ```ts
 * import type { Client } from "@neontechspace/fluxerly"
 * export function presenceEventsExample(client: Client) {
 *     return client.subscribe("presenceUpdate", { maxPendingMessages: 10 })
 * }
 * ```
 *
 * @category Events and collectors
 */
export interface PresenceUpdate {
    /** Community where the account's presence was observed, when supplied */
    readonly guildId?: string
    /** Account ID whose presence changed, without an account lookup */
    readonly userId: string
    /**
     * Status Fluxer reported at event time, which can already be stale when read.
     * A status this SDK version does not recognize is reported as `unknown`, so a switch over the values stays exhaustive
     */
    readonly status: ObservedPresenceStatus
    /** Whether Fluxer reported a mobile client */
    readonly mobile: boolean
    /** Whether Fluxer reported the account as away from keyboard */
    readonly afk: boolean
    /**
     * The account's custom status, or null when it has none. Fluxer reports null for an account whose status is offline
     * or invisible, so an invisible account never reveals one, and after it clears or expires a status.
     * Fluxer stores custom statuses without validating them, so a field of an unexpected type reads as null and the
     * presence is still delivered
     */
    readonly customStatus: ObservedCustomStatus | null
}

/**
 * A custom status observed in a presence event, kept as Fluxer sent it. The SDK does not compare expiresAt with the
 * clock, so a status can be past its expiry when read. A field Fluxer left out or sent as null is null
 *
 * @category Events and collectors
 */
export interface ObservedCustomStatus {
    /** Status text, or null when the status has none, such as one that shows only an emoji */
    readonly text: string | null
    /** The emoji shown with the text, or null when the status has none */
    readonly emoji: ObservedCustomStatusEmoji | null
    /** ISO 8601 time at which the status expires, or null when it does not expire */
    readonly expiresAt: string | null
}

/**
 * The emoji of an observed custom status. A Unicode emoji has a name and no id, and a custom emoji has both
 *
 * @category Events and collectors
 */
export interface ObservedCustomStatusEmoji {
    /** ID of the custom emoji, or null for a Unicode emoji */
    readonly id: string | null
    /** The Unicode emoji, or the custom emoji's name. Null when Fluxer sent an id without a name */
    readonly name: string | null
    /** Whether the custom emoji is animated, always false for a Unicode emoji or when Fluxer left the flag out */
    readonly animated: boolean
}

/**
 * An account status observed in a presence event. Fluxer reports invisible accounts to others as offline, and a status
 * this SDK version does not recognize is `unknown`
 *
 * @category Events and collectors
 */
export type ObservedPresenceStatus = "online" | "idle" | "dnd" | "offline" | "invisible" | "unknown"

/**
 * Presence snapshot embedded in member list updates, thread member list updates and thread member additions
 *
 * @category Events and collectors
 */
export interface MemberListPresence {
    /** Account status reported by Fluxer, or unknown for an unrecognized value */
    readonly status: ObservedPresenceStatus
    /** Whether Fluxer reported a mobile client */
    readonly mobile: boolean
    /** Whether Fluxer reported the account as away from keyboard */
    readonly afk: boolean
    /** Account custom status, or null when absent or offline */
    readonly customStatus: ObservedCustomStatus | null
}

/**
 * Group header row inside a GUILD_MEMBER_LIST_UPDATE dispatch
 *
 * @category Events and collectors
 */
export interface MemberListGroup {
    /** Hoisted role ID, "online" or "offline" */
    readonly id: string
    /** Number of members currently in this group */
    readonly count: number
}

/**
 * One row inside a GUILD_MEMBER_LIST_UPDATE operation: Either a group header or a member with its embedded presence
 *
 * @category Events and collectors
 */
export interface MemberListItem {
    /** Group header row when this position is a group header */
    readonly group?: MemberListGroup
    /** Community member snapshot when this position is a member row */
    readonly member?: GuildMember
    /** Embedded presence snapshot attached to the member row, or null when omitted */
    readonly presence?: MemberListPresence | null
}

/**
 * One list mutation inside a GUILD_MEMBER_LIST_UPDATE dispatch.
 * Mode `MemberListOps.Sync` emits `SYNC`, while `MemberListOps.Ordered` can also emit `INSERT`, `UPDATE`, `DELETE` and
 * `INVALIDATE`
 *
 * @category Events and collectors
 */
export type MemberListOperation =
    | {
          /** Replace every row in the inclusive range */
          readonly op: "SYNC"
          /** Inclusive zero-based [start, end] viewport range */
          readonly range: readonly [number, number]
          /** Replacement rows for the range */
          readonly items: readonly MemberListItem[]
      }
    | {
          /** Insert one row at index */
          readonly op: "INSERT"
          /** Zero-based list index */
          readonly index: number
          /** Row to insert */
          readonly item: MemberListItem
      }
    | {
          /** Update one row at index */
          readonly op: "UPDATE"
          /** Zero-based list index */
          readonly index: number
          /** Replacement row */
          readonly item: MemberListItem
      }
    | {
          /** Remove one row at index */
          readonly op: "DELETE"
          /** Zero-based list index */
          readonly index: number
      }
    | {
          /** Invalidate rows in the inclusive range */
          readonly op: "INVALIDATE"
          /** Inclusive zero-based [start, end] range to clear */
          readonly range: readonly [number, number]
      }

/**
 * Frozen GUILD_MEMBER_LIST_UPDATE dispatch delivered for an opcode 14 memberListChannels subscription
 *
 * @category Events and collectors
 */
export interface GuildMemberListUpdate {
    /** Community that owns the member list */
    readonly guildId: string
    /** List identifier reported by Fluxer, matching channelId */
    readonly id: string
    /** Channel that the member list belongs to */
    readonly channelId: string
    /** Total members in the list */
    readonly memberCount: number
    /** Online members in the list */
    readonly onlineCount: number
    /** Group headers in list order */
    readonly groups: readonly MemberListGroup[]
    /** Ordered operations to apply to the subscribed viewport */
    readonly ops: readonly MemberListOperation[]
}

/**
 * One member entry inside a THREAD_MEMBER_LIST_UPDATE dispatch
 *
 * @category Events and collectors
 */
export interface ThreadMemberListItem {
    /** Decimal user ID of the thread member */
    readonly userId: string
    /** ISO 8601 timestamp when the user joined the thread */
    readonly joinedAt: string
    /** Thread member flags bitfield */
    readonly flags: number
    /** Community member snapshot for the user, or null when the community has none */
    readonly member: GuildMember | null
    /** Presence snapshot for the user, with offline status when not visibly online */
    readonly presence: MemberListPresence
}

/**
 * Frozen THREAD_MEMBER_LIST_UPDATE dispatch delivered for an opcode 14 threadMemberLists subscription
 *
 * @category Events and collectors
 */
export interface ThreadMemberListUpdate {
    /** Community that holds the thread */
    readonly guildId: string
    /** Decimal ID of the thread */
    readonly threadId: string
    /** Thread members, at most 1,000, frozen in received order */
    readonly members: readonly ThreadMemberListItem[]
}

/**
 * Partial user summary inside a STAGE_AUDIENCE_LIST_UPDATE item.
 * Fields that are null, 0, false or uncached on Fluxer are omitted
 *
 * @category Events and collectors
 */
export interface StageAudienceUser {
    /** Account username, omitted when uncached */
    readonly username?: string
    /** Four-digit discriminator, omitted when uncached */
    readonly discriminator?: string
    /** Account display name, omitted when null or uncached */
    readonly globalName?: string
    /** Account avatar hash, omitted when null or uncached */
    readonly avatar?: string
    /** 24-bit RGB avatar accent color, omitted when null, 0 or uncached */
    readonly avatarColor?: number
    /** True when the account is a bot, omitted when false or uncached */
    readonly isBot?: true
    /** Public user flags bitfield, omitted when 0 or uncached */
    readonly flags?: number
}

/**
 * One audience member entry inside a STAGE_AUDIENCE_LIST_UPDATE operation
 *
 * @category Events and collectors
 */
export interface StageAudienceListItem {
    /** Decimal user ID of the audience member */
    readonly userId: string
    /** Member's voice connection ID */
    readonly connectionId: string
    /** Whether the member is suppressed. False while the member has an open invite to speak */
    readonly isSuppressed: boolean
    /** ISO 8601 timestamp when the member raised a hand or was invited to speak, omitted otherwise */
    readonly requestToSpeakTimestamp?: string
    /** True when the member is a stage moderator, omitted otherwise */
    readonly isModerator?: boolean
    /** Partial user summary, empty when uncached */
    readonly user: StageAudienceUser
    /** Member's nickname in the community, omitted when absent */
    readonly nickname?: string
    /** Member's community avatar hash, omitted when absent */
    readonly avatar?: string
}

/**
 * One viewport operation inside a STAGE_AUDIENCE_LIST_UPDATE dispatch
 *
 * @category Events and collectors
 */
export interface StageAudienceListOperation {
    /** Operation kind, always SYNC */
    readonly op: "SYNC"
    /** Inclusive zero-based [start, end] range replaced by items */
    readonly range: readonly [number, number]
    /** Replacement audience items for the range */
    readonly items: readonly StageAudienceListItem[]
}

/**
 * Frozen STAGE_AUDIENCE_LIST_UPDATE dispatch delivered for an opcode 14 stageAudience subscription
 *
 * @category Events and collectors
 */
export interface StageAudienceListUpdate {
    /** Community that owns the stage channel */
    readonly guildId: string
    /** Decimal ID of the stage channel */
    readonly channelId: string
    /** Total members currently in the stage audience */
    readonly count: number
    /** Ordered viewport operations to apply */
    readonly ops: readonly StageAudienceListOperation[]
}

/**
 * Frozen shard-ready event emitted each time a local shard accepts a new-session gateway READY dispatch.
 * Session credentials are omitted here: Read the shard's session ID explicitly with client.gateway.getSessionId.
 * When cache.directMessages is enabled, READY.private_channels also seeds the direct-message cache before delivery
 *
 * @category Events and collectors
 */
export interface ShardReadyEvent extends GatewayReadyInfo {
    /** Direct-message and group-DM channels decoded from READY.private_channels */
    readonly privateChannels: readonly DirectMessageChannel[]
}

/**
 * Frozen RATE_LIMITED gateway dispatch delivered when Fluxer refuses an Identify (opcode 2) or Request Guild Members
 * (opcode 8) command due to gateway rate limits
 *
 * @category Events and collectors
 */
export interface GatewayRateLimited {
    /** Local shard that received the RATE_LIMITED dispatch */
    readonly shardId: number
    /** Refused gateway opcode, such as GatewayOpcode.Identify (2) or GatewayOpcode.RequestGuildMembers (8) */
    readonly opcode: number
    /** Wait reported by Fluxer in milliseconds before retrying */
    readonly retryAfterMs: number
    /** Target community ID from meta.guild_id when present, such as for opcode 8 */
    readonly guildId?: string
    /** Request correlation nonce from meta.nonce when present, such as for opcode 8 */
    readonly nonce?: string
    /** Deep-frozen metadata object supplied by Fluxer in d.meta */
    readonly meta: Readonly<Record<string, unknown>>
}

/**
 * One account's voice connection as observed in a community or private call, without audio or video access.
 * A null `guildId` identifies a direct-message or group-DM call voice state.
 * A null `channelId` reports a disconnect. Moving channels can produce a disconnect followed by a join with a new connectionId.
 * Fluxer filters delivery by channel visibility, and connection gaps can miss changes.
 * This frozen observation updates the opt-in voice-state cache when cache.voiceStates is enabled, and otherwise is not
 * retained and does not trigger lookups
 *
 * @category Events and collectors
 */
export interface VoiceState {
    /** Community that owns this voice connection, or null for a direct-message or group-DM call */
    readonly guildId: string | null
    /** Observed voice channel ID, or null for a disconnect */
    readonly channelId: string | null
    /** Connected account's user ID */
    readonly userId: string
    /** Fluxer's connection ID, usable to target one connection in a move or disconnect request */
    readonly connectionId: string
    /** Gateway session ID, when supplied by Fluxer */
    readonly sessionId?: string
    /** Whether the community has muted this connection. Fluxer names it mute */
    readonly isMuted: boolean
    /** Whether the community has deafened this connection. Fluxer names it deaf */
    readonly isDeafened: boolean
    /** Whether the participant has muted themselves. Fluxer names it self_mute */
    readonly isSelfMuted: boolean
    /** Whether the participant has deafened themselves. Fluxer names it self_deaf */
    readonly isSelfDeafened: boolean
    /** Whether Fluxer identifies this connection as mobile */
    readonly isMobile: boolean
    /** Whether Fluxer reports this connection as prevented from speaking. Fluxer names it suppress.
     * In a stage channel, a speaker has false together with a null requestToSpeakTimestamp. False with a timestamp marks
     * an audience member who was invited to speak and has not accepted yet
     */
    readonly isSuppressed: boolean
    /** ISO 8601 timestamp when the participant requested to speak in a stage channel or was invited to, or null for neither */
    readonly requestToSpeakTimestamp: string | null
    /** Whether the participant is publishing camera video. An omitted flag reads as false */
    readonly isSelfVideoOn: boolean
    /**
     * Whether the connection advertises a screen-share track. The participant's client reports it, and in a community
     * Fluxer sets it to false while the participant lacks the Stream permission. An omitted flag reads as false
     */
    readonly isSelfStreaming: boolean
    /**
     * Whether the participant's client supports encrypted call media. Fluxer's server issues the room key, so this is
     * not end-to-end encryption. An omitted flag reads as false
     */
    readonly isE2eeCapable: boolean
    /**
     * Whether this connection exchanges media peer-to-peer rather than through a media server. A channel or call is
     * peer-to-peer when every voice state in it has this flag. Fluxer sets it to false on all of them when it converts
     * the channel or call to server-relayed media, which cannot be undone until the channel or call has emptied. An
     * omitted flag reads as false
     */
    readonly isPeerToPeer: boolean
    /**
     * Whether this connection is on Fluxer's new voice system. While anyone in a channel is, voice.join and
     * voice.joinAndWait there are refused with VOICE_E2EE_REQUIRED unless they pass fluxerVoice. An empty channel can
     * refuse them as well, which no voice state shows: GuildFeatures.FluxerVoice marks some of those communities. On the new system a
     * voice state can arrive before the participant's join completes, and arrive again with a null channelId if it does
     * not. An omitted flag reads as false
     */
    readonly isFluxerVoice: boolean
    /**
     * Fluxer's monotonic version of this participant's voice state, omitted when Fluxer sends none.
     * It versions one participant's state only, so values of different participants are not comparable
     */
    readonly version?: number
    /**
     * Keys of the screen shares this connection is watching, empty when it watches none or Fluxer omits them.
     * A key reads `{guildId}:{channelId}:{connectionId}` for a community voice channel and `dm:{channelId}:{connectionId}`
     * for a private call, where the last part is the publisher's connectionId
     */
    readonly viewerStreamKeys: readonly string[]
    /**
     * The participant's community member data as Fluxer attached it to this voice state, null for a private call, or
     * omitted when Fluxer sends none.
     * Fluxer refreshes it when the voice state changes, so it can lag behind later nickname or role edits.
     * It is a frozen observation and neither reads nor writes any member cache, unlike the member on message, reaction and
     * typing events, which Fluxer reads from current state at dispatch. A member that does not decode rejects the whole
     * voice state, while those events only omit their member
     */
    readonly member?: GuildMember | null
}

/**
 * Community-scoped VoiceState narrowed to a non-null community ID, used by community-only snapshots, stage syncs and
 * community voice-state reads
 *
 * @category Events and collectors
 */
export interface GuildVoiceState extends VoiceState {
    /** Community that owns this voice connection */
    readonly guildId: string
}

/**
 * Visible voice connections supplied when a community becomes available.
 * Register before connecting to receive startup snapshots.
 * An empty voiceStates array means Fluxer explicitly supplied no initial connections. No event is emitted when the collection is absent.
 * The frozen collection is not a complete member roster or a voice-state cache, and can become stale immediately
 *
 * @category Events and collectors
 */
export interface VoiceStateSnapshot {
    /** Community whose availability data supplied these connections */
    readonly guildId: string
    /** Frozen voice connections in received order, including an explicitly supplied empty array */
    readonly voiceStates: readonly GuildVoiceState[]
}

/**
 * A participant's entrance sound started playing in a voice channel or private call they were already connected to.
 * Fluxer sends one event to every other connected participant, never to the participant whose sound plays.
 * The SDK does not download the sound, fetch the channel or account, or cache this notice
 *
 * @category Events and collectors
 */
export interface EntranceSoundPlay {
    /** Account ID of the participant whose sound plays */
    readonly userId: string
    /** Voice channel or private call channel ID */
    readonly channelId: string
    /** Community that owns the voice channel, or null for a private call */
    readonly guildId: string | null
    /** Entrance sound ID */
    readonly soundId: string
    /** Fluxer's content hash of the sound file, usable to reuse an already downloaded copy */
    readonly hash: string
    /** Address to download the sound from, as received and without an SDK download or validation of its host */
    readonly url: string
    /** Sound length in whole milliseconds, a nonnegative safe integer */
    readonly durationMs: number
    /** Media type Fluxer reported for the sound file, such as audio/ogg */
    readonly contentType: string
}

/**
 * One participant's connection in a private call, as observed when the call was created or updated.
 * Unified with VoiceState with `guildId: null` and `member: null`, since calls take place in private channels and
 * Fluxer attaches no community member there.
 * Fluxer's region_id and server_id entry fields are internal routing data and are not projected
 *
 * @category Events and collectors
 */
export interface CallVoiceState extends VoiceState {
    /** Always null for a private call */
    readonly guildId: null
    /** Always null for a private call */
    readonly member: null
}

/**
 * Current state of an active private-channel call: Its ringing set, participants and voice region.
 * This is a frozen observation, not a patch to merge and not a cached call record. Changes can be missed during connection gaps
 *
 * @category Events and collectors
 */
export interface CallUpdate {
    /** Private channel ID the call takes place in */
    readonly channelId: string
    /** ID of the call message that opened the call */
    readonly messageId: string
    /** Voice region serving the call, or null until Fluxer chooses one */
    readonly region: string | null
    /** Account IDs currently being rung, in received order */
    readonly ringingUserIds: readonly string[]
    /** Connected participants, frozen in Fluxer's order by participant ID */
    readonly voiceStates: readonly CallVoiceState[]
}

/**
 * A private-channel call began or became visible, including initial call state delivered shortly after READY
 * and state recovered after a lost call connection.
 * Recovered state can repeat a call that was already observed, so this is not proof that a new call started
 *
 * @category Events and collectors
 */
export interface CallCreate extends CallUpdate {
    /** Every recipient of the channel, whether or not they joined the call. Fluxer's gateway at commit 66cede64 omits this field on gateway CALL_CREATE dispatches, and the SDK still decodes it when supplied */
    readonly recipientIds?: readonly string[]
    /** Unix time in milliseconds when the call was opened. Fluxer's gateway at commit 66cede64 omits this field on gateway CALL_CREATE dispatches, and the SDK still decodes it when supplied */
    readonly createdAtMs?: number
}

/**
 * A private-channel call ended or became temporarily unavailable
 *
 * @category Events and collectors
 */
export interface CallDelete {
    /** Private channel ID the call took place in */
    readonly channelId: string
    /** True when the call became unavailable rather than ending.
     * An unavailable call can return with a later callCreate, although Fluxer does not guarantee recovery
     */
    readonly unavailable: boolean
}

/**
 * A thread that was created or that the bot was added to, with whether it was just created.
 * Fluxer also sends this event to the bot when it joins or is added to an existing thread, then with isNewlyCreated
 * false. The bot's own membership is in membership when the bot is a member
 * @example
 * ```ts
 * import type { Client } from "@neontechspace/fluxerly"
 *
 * export function greetNewThreads(client: Client) {
 *     return client.on("threadCreate", (thread) =>
 *         thread.isNewlyCreated ? client.messages.send(thread.id, `Welcome to ${thread.name}`) : undefined,
 *     )
 * }
 * ```
 *
 * @category Events and collectors
 */
export type ThreadCreateEvent = GuildThreadChannel & {
    /** True when the thread was just created, false when the bot joined or was added to an existing thread */
    readonly isNewlyCreated: boolean
}

/**
 * Identity of a deleted thread, without its former settings or messages, which EventContext.previous can hold from the
 * channel cache. Deleting a parent channel deletes its threads without this event
 *
 * @category Events and collectors
 */
export interface ThreadDeletion {
    /** Decimal ID of the deleted thread */
    readonly id: string
    /** Community that held the thread */
    readonly guildId: string
    /** Channel that held the thread */
    readonly parentId: string
    /** Type of the deleted thread */
    readonly type: GuildThreadChannel["type"]
}

/**
 * The bot's complete set of active threads in a community, or in some of its channels, as Fluxer replaced it.
 * Fluxer sends it when the bot gains access to channels with active threads, and when a community reloads its thread
 * state. It is never replayed on Resume
 *
 * @category Events and collectors
 */
export interface ThreadListSync {
    /** Community whose threads were replaced */
    readonly guildId: string
    /** Channels whose threads were replaced. Absent when the list replaces every thread in the community.
     * Fluxer names it channel_ids
     */
    readonly parentIds?: readonly string[]
    /** Every active thread the bot can view in the replaced scope, each with the bot's membership when it is a member */
    readonly threads: readonly GuildThreadChannel[]
}

/**
 * Updated thread membership for the bot itself, delivered on THREAD_MEMBER_UPDATE.
 * Before delivery, the enabled channel cache evicts the thread because GuildThreadChannel.membership is now out of date.
 * Fluxer's muted and mute_config fields are not kept, as ThreadMember describes
 *
 * @category Events and collectors
 */
export interface ThreadMemberUpdate extends ThreadMember {
    /** Community that holds the thread, as a decimal ID */
    readonly guildId: string
}

/**
 * One account added to a thread in THREAD_MEMBERS_UPDATE, pairing ThreadMember with its optional embedded presence
 *
 * @category Events and collectors
 */
export interface ThreadMemberAddition extends ThreadMember {
    /** Embedded presence snapshot supplied by Fluxer for the joined user, or null when absent */
    readonly presence: MemberListPresence | null
}

/**
 * Accounts that joined or left one thread, including the bot itself
 *
 * @category Events and collectors
 */
export interface ThreadMembersUpdate {
    /** Decimal ID of the thread. Fluxer names it id */
    readonly threadId: string
    /** Community that holds the thread */
    readonly guildId: string
    /** Approximate number of thread members after the change, capped at 50 */
    readonly memberCount: number
    /** Members who joined, each with their community membership and embedded presence when Fluxer supplies them. Empty
     * when none joined
     */
    readonly added: readonly ThreadMemberAddition[]
    /** Decimal IDs of the accounts that left. Empty when none left */
    readonly removedUserIds: readonly string[]
}

/**
 * The cached snapshot that EventContext.previous holds for each event that changes or removes one cached entity, keyed
 * by event name. Events not listed here have no previous snapshot.
 * Each snapshot is the frozen value the client's own cache held just before it applied the event, the same value a
 * local lookup such as client.messages.get returned until then. It is never fetched and is not Fluxer's history of the
 * entity. It can be older than the change, because Fluxer may have sent changes this client did not receive or apply.
 * The previous field is undefined when the cache category is not enabled in the cache client option, or when the cache
 * held no snapshot: The entity was never observed, the snapshot expired or was removed for capacity, or an earlier event,
 * write, clear or connection gap removed it
 *
 * @example
 * ```ts
 * import type { Client } from "@neontechspace/fluxerly"
 * export function editLog(client: Client, log: (line: string) => void) {
 *     // Create the client with the message cache enabled, as in createClient({ token, cache: { messages: true } })
 *     return client.on("messageUpdate", (message, _signal, { previous }) => {
 *         if (previous !== undefined && previous.content !== message.content)
 *             log(`Message ${message.id} changed from ${previous.content} to ${message.content}`)
 *     })
 * }
 * ```
 *
 * @category Events and collectors
 */
export interface PreviousSnapshots<out M extends MessageCore = Message> {
    /** The edited message from the message cache, with this client's selected message fields. Like every cached
     * message it has no member or other field that only messageCreate carries. A lost gateway connection clears cached
     * messages even when the session resumes
     */
    readonly messageUpdate: M
    /** The deleted message from the message cache, as for messageUpdate */
    readonly messageDelete: M
    /** The deleted messages from the message cache, as for messageUpdate, in a frozen list in the order of the event's ids and
     * once per message. Fluxer sends only IDs for a bulk deletion, so this list is the only source of their content and
     * authors. It leaves out each message the cache did not hold, so an ID with no message here is unknown, not absent in
     * Fluxer. When the cache held none of them, previous is undefined instead of an empty list
     */
    readonly messageDeleteBulk: readonly M[]
    /** The member from the member cache before the update */
    readonly guildMemberUpdate: GuildMember
    /** The member from the member cache before the removal. A guildBanAdd event for the account removes it from the
     * cache first, so a removal that follows one has none
     */
    readonly guildMemberRemove: GuildMember
    /** The role from the role cache before the update. A guildRoleUpdateBulk event has no previous snapshots */
    readonly guildRoleUpdate: GuildRole
    /** The deleted role from the role cache */
    readonly guildRoleDelete: GuildRole
    /** The channel from the channel cache before the update. A category update or a guildChannelUpdateBulk event clears
     * the community's cached channels, so a later update of one of them has none
     */
    readonly guildChannelUpdate: GuildChannel
    /** The deleted or hidden channel from the channel cache */
    readonly guildChannelDelete: GuildChannel
    /** The thread from the channel cache before the update, with the bot's membership when the cached snapshot had it */
    readonly threadUpdate: GuildThreadChannel
    /** The deleted thread from the channel cache */
    readonly threadDelete: GuildThreadChannel
    /** The community from the community cache, the guilds category, before the update */
    readonly guildUpdate: Guild
    /** The community from the community cache before it was removed or became unavailable */
    readonly guildDelete: Guild
    /** The voice connection from the voice-state cache before the update or disconnect */
    readonly voiceStateUpdate: VoiceState
}

/**
 * The type of EventContext.previous for event K: The PreviousSnapshots entry or undefined, and only undefined for an
 * event without one
 *
 * @category Events and collectors
 */
export type PreviousSnapshot<
    K extends EventName,
    M extends MessageCore = Message,
> = K extends keyof PreviousSnapshots<M> ? PreviousSnapshots<M>[K] | undefined : undefined

/**
 * Delivery details for one event, passed to on and onMany handlers, subscribe streams with includeContext, runBot handlers and event middleware.
 * The object is frozen and describes how this client received the event, not Fluxer state.
 * The type parameters K and M choose the event and the client's message type that previous is typed for. A handler's
 * context has both set for its event. The defaults accept the context of any event and message selection, so a helper
 * that takes EventContext works with every handler
 *
 * @category Events and collectors
 */
export interface EventContext<out K extends EventName = EventName, out M extends MessageCore = MessageCore> {
    /**
     * Local shard whose gateway connection received the event. A client without a sharding plan uses shard 0 until
     * Fluxer requires more shards and it moves to automatic sharding
     */
    readonly shardId: number
    /**
     * The receiving shard's ShardState.sessionEpoch when the client accepted the event, before it waited in this
     * handler's queue. An event received before a new session keeps its earlier value even when the handler runs after
     * the new session started, so compare this value rather than the shard's current one to tell which session an event
     * belongs to. Keep the last value seen per community, because one shard serves many communities, and treat a changed
     * value as a sign that events of that community between the two sessions may have been missed.
     * Fluxer then sends the community again as a guildCreate event. It is 0 for events of a session resumed from a
     * saved session before the shard's first new session in this client
     *
     * @example
     * ```ts
     * import type { EventContext } from "@neontechspace/fluxerly"
     * const seen = new Map<string, number>()
     * export function missedEvents(guildId: string, context: EventContext) {
     *     const previous = seen.get(guildId)
     *     seen.set(guildId, context.sessionEpoch)
     *     return previous !== undefined && previous !== context.sessionEpoch
     * }
     * ```
     */
    readonly sessionEpoch: number
    /**
     * A number that orders events by arrival. The client gives each event the next number when it accepts it, starting
     * at 1 and counting across all of its shards in the order it received the events. Every handler of the same event
     * sees the same number, and events decoded from one frame get consecutive numbers in dispatch order.
     * Handlers of one community can run out of order because of handler concurrency, partitions or partitionReady, so
     * compare receipts to learn which event came first: The smaller receipt arrived first.
     * One handler sees gaps between the numbers, because the client also numbers events that its subscription does not
     * receive, so only the order has meaning.
     * Under a supervisor each child process numbers its own events, so receipts from different processes cannot be
     * compared. The client's lastReceipt reads the newest receipt given, for work that is not an event
     *
     * @example
     * ```ts
     * import type { EventContext } from "@neontechspace/fluxerly"
     * const newest = new Map<string, number>()
     * export function isOutOfOrder(channelId: string, context: EventContext) {
     *     const last = newest.get(channelId) ?? 0
     *     newest.set(channelId, Math.max(last, context.receipt))
     *     return context.receipt < last
     * }
     * ```
     */
    readonly receipt: number
    /** UTF-8 byte length accounted for this event against maxPendingBytes.
     * When one GUILD_CREATE frame emits both guildCreate and voiceStateSnapshot, its bytes are split between them so
     * their combined accounted size never exceeds the frame length
     */
    readonly receivedBytes: number
    /**
     * The snapshot this client's cache held for the changed or removed entity just before it applied the event, as
     * PreviousSnapshots lists per event, or undefined. It is undefined for every other event, when that cache category
     * is disabled, and when the cache held no snapshot because the entity was never observed or its snapshot expired or
     * was removed. Compare it with the payload to log what changed, and treat undefined as unknown, not as absent in Fluxer.
     * A write through an SDK resource method updates the cache too, so the event after it can hold the value the write stored, or undefined
     * where the write removed the entry, instead of the value from before the write.
     * Every handler of the event receives the same frozen snapshot, which is not copied. A queued event keeps its
     * snapshot in memory until the handler runs or the event is dropped, and maxPendingBytes does not count it.
     * The SDK always sets the property. It is optional so that a context built by hand, such as in a unit test, can leave it out
     */
    readonly previous?: PreviousSnapshot<K, M>
}

/**
 * One on handler invocation of a specific event type, as seen by event middleware
 *
 * @category Events and collectors
 */
export interface EventInvocationOf<K extends EventName, M extends MessageCore = Message> {
    /** Event name the subscription was registered for */
    readonly event: K
    /** Frozen event payload the handler receives */
    readonly payload: EventMap<M>[K]
    /** Shard, its session epoch, receipt number, received size of the frame that carried the event and the previous snapshot */
    readonly context: EventContext<K, M>
    /** Identifier of the subscription whose handler this invocation runs, such as messageCreate#3 */
    readonly subscriptionId: string
}

/**
 * One on handler invocation passed to event middleware.
 * Compare the event field with an event name to narrow the payload type
 *
 * @category Events and collectors
 */
export type EventInvocation<M extends MessageCore = Message> =
    | {
          readonly [
              K in Exclude<EventName, "messageCreate" | "messageUpdate" | "messageDelete" | "messageDeleteBulk">
          ]: {
              /** Event name the subscription was registered for */
              readonly event: K
              /** Frozen event payload the handler receives */
              readonly payload: EventMap<MessageCore>[K]
              /** Shard, its session epoch, receipt number, received size of the frame that carried the event and the previous snapshot */
              readonly context: EventContext<K, MessageCore>
              /** Identifier of the subscription whose handler this invocation runs, such as messageCreate#3 */
              readonly subscriptionId: string
          }
      }[Exclude<EventName, "messageCreate" | "messageUpdate" | "messageDelete" | "messageDeleteBulk">]
    | {
          /** Event name the subscription was registered for */
          readonly event: "messageCreate"
          /** Frozen event payload the handler receives */
          readonly payload: M
          /** Shard, its session epoch, receipt number, received size of the frame that carried the event and the previous snapshot */
          readonly context: EventContext<"messageCreate", M>
          /** Identifier of the subscription whose handler this invocation runs, such as messageCreate#3 */
          readonly subscriptionId: string
      }
    | {
          /** Event name the subscription was registered for */
          readonly event: "messageUpdate"
          /** Frozen event payload the handler receives */
          readonly payload: M
          /** Shard, its session epoch, receipt number, received size of the frame that carried the event and the previous snapshot */
          readonly context: EventContext<"messageUpdate", M>
          /** Identifier of the subscription whose handler this invocation runs, such as messageCreate#3 */
          readonly subscriptionId: string
      }
    | {
          /** Event name the subscription was registered for */
          readonly event: "messageDelete"
          /** Frozen event payload the handler receives */
          readonly payload: MessageDeletion
          /** Shard, its session epoch, receipt number, received size of the frame that carried the event and the previous snapshot */
          readonly context: EventContext<"messageDelete", M>
          /** Identifier of the subscription whose handler this invocation runs, such as messageCreate#3 */
          readonly subscriptionId: string
      }
    | {
          /** Event name the subscription was registered for */
          readonly event: "messageDeleteBulk"
          /** Frozen event payload the handler receives */
          readonly payload: MessageBulkDeletion
          /** Shard, its session epoch, receipt number, received size of the frame that carried the event and the previous snapshot */
          readonly context: EventContext<"messageDeleteBulk", M>
          /** Identifier of the subscription whose handler this invocation runs, such as messageCreate#3 */
          readonly subscriptionId: string
      }

/** Event names and payload types accepted by on, onMany, events, subscribe and waitFor.
 * Register listeners before triggering an action to observe its event.
 * Payloads are frozen copies of data received from Fluxer. They cannot be changed and do not update as Fluxer changes.
 * A new listener does not receive earlier events from the cache.
 * Requests do not generate synthetic events. Changes can be missed during disconnection and recovery.
 * Bulk events remain one event instead of also delivering their individual entries.
 * Message events use this client's messageFields selection, and excluded fields are still checked. A malformed known event is skipped and logged by default, and cache entries it could have changed are cleared. Set gateway.onMalformedDispatch to "terminate" to end the connection without retry instead.
 * Community and account cache handling, where documented below, occurs before event delivery
 *
 * @category Events and collectors
 */
export interface EventMap<out M extends MessageCore = Message> extends GuildLifecycleEvents {
    /** Community-server lag or recovery, without a disconnection, availability change, cache invalidation or automatic reconnect */
    readonly guildHealthUpdate: GuildHealthUpdate
    /** Current public account data, without private account settings.
     * Updates the enabled account cache and clears the enabled private-conversation cache
     */
    readonly userUpdate: import("./users.js").User
    /** A private conversation became visible to this bot, which does not prove it was just created.
     * Updates its enabled private-conversation cache observation
     */
    readonly directMessageCreate: import("./users.js").DirectMessageChannel
    /** Current private conversation data, without previous values to compare. Updates its enabled private-conversation cache observation */
    readonly directMessageUpdate: import("./users.js").DirectMessageChannel
    /** Visible initial voice connections when a community becomes available, including an explicitly supplied empty collection. Replaces the community's entries in the enabled voice-state cache when cache.voiceStates is enabled */
    readonly voiceStateSnapshot: VoiceStateSnapshot
    /** A visible voice connection joined, changed or disconnected. A move can produce multiple phases. Updates or removes the connection's entry in the enabled voice-state cache when cache.voiceStates is enabled */
    readonly voiceStateUpdate: VoiceState
    /** Voice connection grant sent to this session after a voice join, move or region change, carrying endpoint/token or peer-to-peer ICE servers without opening a media connection or caching state */
    readonly voiceServerUpdate: VoiceServerUpdate
    /** Peer-to-peer voice signaling message relayed from another connection in the same channel, without caching state or opening a peer connection */
    readonly voiceSignal: VoiceSignal
    /** A private conversation closed, was left, or was deleted for this bot. Other accounts may still have access.
     * Clears the enabled private-conversation cache and evicts this channel's cached messages
     */
    readonly directMessageDelete: {
        /** Private conversation channel ID as a decimal string */
        readonly id: string
    }
    /** A private conversation gained a recipient. Clears the enabled private-conversation cache without reconstructing a recipient list */
    readonly directMessageRecipientAdd: import("./users.js").DirectMessageRecipientChange
    /** A private conversation lost a recipient. Clears the enabled private-conversation cache without establishing conversation deletion */
    readonly directMessageRecipientRemove: import("./users.js").DirectMessageRecipientChange
    /** A visible community channel's webhook collection changed, without webhook details, tokens, cache writes or automatic requests */
    readonly webhooksUpdate: WebhooksUpdate
    /** Invite metadata supplied when an invite was created. Fluxer sends it only to a bot with Manage Channels in the invite's
     * channel. Its code and URL grant access, so keep them out of diagnostics and public logs
     */
    readonly inviteCreate: InviteMetadata
    /** A deleted invite's code and any destination IDs Fluxer still supplied, without reconstructing its old settings.
     * Fluxer sends it only to a bot with Manage Channels in the invite's channel
     */
    readonly inviteDelete: InviteDeleteEvent
    /** A newly recorded community audit entry, requiring VIEW_AUDIT_LOG. Its reason, options and changes are not safe diagnostic text */
    readonly guildAuditLogEntryCreate: GuildAuditLogEntryCreate
    /** Updated community emoji collection, not an initial list or cache refill.
     * Invalidates the enabled expression cache before delivery. Fetch explicitly when current state matters after a connection gap
     */
    readonly guildEmojisUpdate: GuildEmojisUpdate
    /** Updated community sticker collection, not an initial list or cache refill.
     * Invalidates the enabled expression cache before delivery. Fetch explicitly when current state matters after a connection gap
     */
    readonly guildStickersUpdate: GuildStickersUpdate
    /** A soundboard sound was added to a community, without a cache write */
    readonly guildSoundboardSoundCreate: GuildSoundboardSound
    /** A community's soundboard sound changed its name, volume or emoji, without a cache write. A changed availability
     * arrives as guildSoundboardSoundsUpdate
     */
    readonly guildSoundboardSoundUpdate: GuildSoundboardSound
    /** A soundboard sound was deleted from a community */
    readonly guildSoundboardSoundDelete: GuildSoundboardSoundDelete
    /** Several of a community's soundboard sounds changed at once. The list holds only the changed sounds */
    readonly guildSoundboardSoundsUpdate: GuildSoundboardSoundsUpdate
    /** A ban was recorded for these community and account IDs, without full ban details or proof that member removal finished.
     * Fluxer sends it only to a bot with Ban Members.
     * Evicts the enabled member cache entry
     */
    readonly guildBanAdd: MemberReference
    /** An explicit ban removal, not proof of rejoining. A ban expiring automatically may not emit this event.
     * Fluxer sends it only to a bot with Ban Members.
     * Evicts the enabled member cache entry
     */
    readonly guildBanRemove: MemberReference
    /** A community channel became visible, possibly after creation, without establishing its creation time or enumerating initial channels.
     * Updates its enabled channel-cache observation
     */
    readonly guildChannelCreate: import("./channels.js").GuildChannel
    /** Current community channel data. EventContext.previous holds the enabled channel cache's snapshot from before the
     * update. Fetch explicitly if a decision requires fresh permissions.
     * Updates its enabled channel-cache observation, except a category update invalidates all channels cached for the community.
     * Fluxer retypes a converted channel's threads without thread events for archived ones, so a text or announcement
     * channel update also evicts the channel's cached threads whose type its type cannot hold. Fluxer removes forum tags
     * through this update alone and drops them from posts on read, so a forum or media channel update also evicts the
     * channel's cached posts that apply a tag missing from its availableTags. Either update also stops pending reads from
     * storing the channel's threads, whether or not the channel was cached. Other pending reads by ID, and reads of other
     * communities, still store what they return, while a pending read of the channel's own community stores nothing
     */
    readonly guildChannelUpdate: import("./channels.js").GuildChannel
    /** A community channel was deleted or became invisible. Evicts its cached messages, without generating message deletion events.
     * Evicts its enabled channel-cache entry. A category deletion invalidates all channels cached for that community.
     * Deleting a text, announcement, forum or media channel also deletes its threads, and Fluxer sends no threadDelete
     * for them. The channel cache then evicts the threads whose parentId is this channel, and the message cache evicts
     * the messages of every channel in this community that the channel cache does not hold outside those threads,
     * including messages without community context. Without the channel cache that is every message of the community.
     * EventContext.previous holds the enabled channel cache's snapshot of the channel from before the event
     */
    readonly guildChannelDelete: import("./channels.js").GuildChannel
    /** Visible community-channel updates grouped into one batch, without individual guildChannelUpdate events.
     * This is not the complete channel list or proof that permission copying has finished.
     * Invalidates the enabled channel cache for this community
     */
    readonly guildChannelUpdateBulk: import("./channels.js").GuildChannelUpdateBulk
    /** A thread was created, or the bot joined or was added to an existing thread, as isNewlyCreated tells.
     * Stores the thread, without isNewlyCreated, in the enabled channel cache
     */
    readonly threadCreate: ThreadCreateEvent
    /** Current thread data after a change such as a rename, archive or lock.
     * Fluxer leaves the bot's membership out of this event. Replaces the thread's enabled channel-cache observation, and
     * EventContext.previous holds the snapshot it replaced
     */
    readonly threadUpdate: GuildThreadChannel
    /** A thread was deleted. Evicts it from the enabled channel cache and evicts its cached messages, without
     * generating message deletion events. Deleting a parent channel deletes its threads without this event.
     * EventContext.previous holds the enabled channel cache's snapshot of the thread from before the event
     */
    readonly threadDelete: ThreadDeletion
    /** The bot's active threads in a community, or in some of its channels, were replaced. Before delivery, the enabled
     * channel cache evicts its threads in that scope and stores the listed ones. Fluxer never replays this event on Resume,
     * so a resumed shard's cached threads are evicted instead
     */
    readonly threadListSync: ThreadListSync
    /** The bot's own membership in a thread changed. Before delivery, the enabled channel cache evicts the thread,
     * because its membership field is now out of date
     */
    readonly threadMemberUpdate: ThreadMemberUpdate
    /** Accounts joined or left a thread. When the bot is one of them, or before the bot's account ID is known, the
     * enabled channel cache evicts the thread, because its membership changed. Otherwise the cached memberCount is not
     * updated
     */
    readonly threadMembersUpdate: ThreadMembersUpdate
    /** A community role creation observation, not an initial enumeration of roles. Updates the enabled role-cache observation */
    readonly guildRoleCreate: import("./guilds.js").GuildRole
    /** Current role data. Updates the enabled role-cache observation, and EventContext.previous holds the snapshot it replaced */
    readonly guildRoleUpdate: import("./guilds.js").GuildRole
    /** Role updates grouped into one batch, without individual guildRoleUpdate events or a complete role list.
     * Updates the enabled role-cache observations for supplied roles
     */
    readonly guildRoleUpdateBulk: import("./guilds.js").GuildRoleUpdateBulk
    /** Deleted role's IDs, without a guarantee that affected members each produce an update.
     * Invalidates enabled role and member caches for the community. EventContext.previous holds the enabled role cache's
     * snapshot of the role from before the event
     */
    readonly guildRoleDelete: import("./guilds.js").RoleReference
    /** A member join observation, not an initial roster or complete community membership view. Updates the enabled member-cache observation */
    readonly guildMemberAdd: import("./guilds.js").GuildMember
    /** Current member data. Fluxer can limit delivery by community size and session visibility, so fetch when current state matters.
     * Updates the enabled member-cache observation, and EventContext.previous holds the snapshot it replaced. Before
     * handlers run, invalidates the member's enabled account-cache entry and affected private-conversation snapshots
     */
    readonly guildMemberUpdate: import("./guilds.js").GuildMember
    /** Membership ended, with only community and account IDs supplied. No account lookup or removal-cause inference follows.
     * Evicts the enabled member-cache entry, and EventContext.previous holds the evicted snapshot
     */
    readonly guildMemberRemove: import("./guilds.js").MemberReference
    /** A delivered presence observation with its custom status, without account data, retained state or automatic member subscriptions */
    readonly presenceUpdate: PresenceUpdate
    /** A channel's pins changed, with community context only when supplied and without fetching the list.
     * Does not identify the message. The timestamp may stay unchanged after unpin
     */
    readonly channelPinsUpdate: ChannelPinsUpdate
    /** A short-lived typing notice, subject to Fluxer's delivery filtering. It is not an account presence snapshot or cache entry.
     * Carries the typing member when Fluxer attached one, and the enabled member cache stores it
     */
    readonly typingStart: TypingStart
    /** Newly created message using this client's selected fields, with frozen nested metadata rather than downloaded file contents.
     * Updates the enabled message-cache observation. Also stores the author's member, when Fluxer attached one, in the enabled
     * member cache, whichever message fields the client selects
     */
    readonly messageCreate: M
    /** Message data supplied for an update, not a patch to merge. EventContext.previous holds the enabled message
     * cache's snapshot from before the update.
     * Optional metadata may be absent. A non-text change can deliver the same selected values again.
     * Replaces the enabled message-cache observation rather than merging absent metadata from an older snapshot.
     * Also stores the author's member, when Fluxer attached one, in the enabled member cache
     */
    readonly messageUpdate: M
    /** One deleted message's channel and message IDs, plus supplied community ID, text and author ID when available.
     * Evicts its enabled message-cache entry without reconstructing missing context, and EventContext.previous holds the
     * evicted message
     */
    readonly messageDelete: MessageDeletion
    /** Deleted message IDs grouped by channel, with community context only when supplied.
     * Listen to this and messageDelete to observe both deletion forms.
     * Evicts the listed enabled message-cache entries
     */
    readonly messageDeleteBulk: MessageBulkDeletion
    /** One user's reaction addition, not synthesized from reaction batches or successful addReaction requests.
     * The enabled member cache stores the member Fluxer attached
     */
    readonly messageReactionAdd: MessageReaction
    /** Poll vote removals received together. Subscribe to both forms for batched sessions */
    readonly messagePollVoteRemoveMany: MessagePollVoteBatch
    /** Poll vote removals received individually. Subscribe to both forms for batched sessions */
    readonly messagePollVoteRemove: MessagePollVote
    /** Poll vote additions received together. Subscribe to both forms for batched sessions */
    readonly messagePollVoteAddMany: MessagePollVoteBatch
    /** Poll vote additions received individually. Subscribe to both forms for batched sessions */
    readonly messagePollVoteAdd: MessagePollVote
    /** Reaction additions grouped by Fluxer. Listen to this and messageReactionAdd to observe both addition forms */
    readonly messageReactionAddMany: MessageReactionBatch
    /** One user's reaction was removed, possibly by a moderator rather than that user.
     * The enabled member cache stores the member Fluxer attached
     */
    readonly messageReactionRemove: MessageReaction
    /** All reactions on the target message were cleared, without a list of affected users */
    readonly messageReactionRemoveAll: ReactionTarget
    /** All reactions using one emoji were cleared from the target message, without a list of affected users */
    readonly messageReactionRemoveEmoji: MessageReactionEmojiRemoval
    /** Another participant's entrance sound started playing where this account has a voice connection, without a download or cache write.
     * Fluxer sends it to every shard, and the SDK delivers it once, on the shard that owns the community, or on shard 0
     * for a private call
     */
    readonly entranceSoundPlay: EntranceSoundPlay
    /** Someone, this account included, played a soundboard or entrance sound where this account has a voice connection.
     * Fluxer sends it to every shard, and the SDK delivers it once, on the shard that owns the community, or on shard 0
     * for a private call
     */
    readonly voiceChannelEffectSend: VoiceChannelEffect
    /** A private-channel call began or became visible, including initial and recovered call state, without a call cache */
    readonly callCreate: CallCreate
    /** An active private-channel call's ringing set, participants or region changed. This is the full current state, not a patch */
    readonly callUpdate: CallUpdate
    /** A private-channel call ended, or became unavailable when unavailable is true */
    readonly callDelete: CallDelete
    /** Forum thread unread counts returned in response to gateway.requestForumUnreads (opcode 28) */
    readonly forumUnreads: ForumUnreads
    /** A stage session started in a visible stage channel */
    readonly stageInstanceCreate: StageInstance
    /** A visible stage session's topic or settings changed */
    readonly stageInstanceUpdate: StageInstance
    /** A visible stage session ended */
    readonly stageInstanceDelete: StageInstance
    /** Updated speaker, listener and request-to-speak counts for a visible stage channel */
    readonly stageCountsUpdate: StageCountsUpdate
    /** Large-guild voice state replacement for one stage channel. When cache.voiceStates is enabled, replaces cached
     * voice states for that channel except the bot's own connection
     */
    readonly stageVoiceStatesSync: StageVoiceStatesSync
    /** Stage channel join admission queued the bot's voice join request and reported when to resend opcode 4 */
    readonly voiceJoinQueued: VoiceJoinQueued
    /** Community member list viewport update delivered for an opcode 14 memberListChannels subscription */
    readonly guildMemberListUpdate: GuildMemberListUpdate
    /** Thread member list snapshot delivered for an opcode 14 threadMemberLists subscription */
    readonly threadMemberListUpdate: ThreadMemberListUpdate
    /** Stage audience list viewport update delivered for an opcode 14 stageAudience subscription */
    readonly stageAudienceListUpdate: StageAudienceListUpdate
    /** Community sync snapshot or unavailable notice delivered for an opcode 14 `sync: true` request.
     * Available snapshots replace cached community resources and voice states matching guildCreate. Unavailable notices
     * clear cached community resources, messages and voice states matching guildDelete
     */
    readonly guildSync: GuildSync
    /** Per-shard session-ready metadata emitted when a local shard accepts a new-session gateway READY dispatch.
     * When cache.directMessages is enabled, READY.private_channels seeds the direct-message cache before delivery
     */
    readonly shardReady: ShardReadyEvent
    /** Gateway rate-limit notice emitted when Fluxer refuses an Identify (opcode 2) or Request Guild Members (opcode 8)
     * command
     */
    readonly rateLimited: GatewayRateLimited
    /** Every received gateway dispatch in its wire form, including types this SDK version does not decode.
     * When documented is true, comparing t with a dispatch type gives d the type the SDK describes from Fluxer's documentation and source.
     * The body is not part of the SDK's compatibility contract. See RawDispatchEvent
     */
    readonly raw: RawDispatchEvent
    /** An opcode 12 Gateway Error frame, which Fluxer sends when it refuses a voice join the session asked for.
     * It is not a dispatch and never arrives as raw. See GatewayErrorEvent
     */
    readonly gatewayError: GatewayErrorEvent
}

/** One gateway dispatch as Fluxer sent it, before the SDK decodes or validates its body.
 * Delivered for every dispatch the session accepts, including READY, RESUMED and types this SDK version does not handle.
 * The body is Fluxer's unvalidated wire data and is not part of the SDK's compatibility contract, so its shape can change without an SDK release.
 * Raw subscribers do not change cache updates or decoded event delivery
 *
 * Each delivery is logged at Trace with code events.raw.
 * A raw dispatch is offered before its decoded event, but its handler runs after the SDK has updated caches for it, so it cannot read the values the dispatch replaced.
 * The body object is shared by every raw subscriber, so treat it as read-only.
 * A raw subscriber turns off automatic event suppression. Types in an explicit gateway.ignoredEvents list do not arrive, apart from the mention and reaction batch exceptions that GatewayOptions.ignoredEvents describes.
 * Some dispatches have no typed event, such as USER_SETTINGS_UPDATE and SESSIONS_REPLACE. Read them here and validate their data before relying on it.
 * The raw event delivers each one as a RawDispatchEvent, which adds documented and types d for documented dispatch types.
 * An opcode 12 Gateway Error frame is not a dispatch and arrives as the gatewayError event instead
 *
 * @category Events and collectors
 */
export interface RawDispatch {
    /** Local shard that received the dispatch */
    readonly shardId: number
    /** Upper-case dispatch type, such as MESSAGE_CREATE */
    readonly t: string
    /** Session sequence number of the dispatch, or null for a pre-session sequence-less RATE_LIMITED dispatch */
    readonly s: number | null
    /** Unvalidated dispatch body */
    readonly d: unknown
}

/** What the raw event delivers: A dispatch whose type the SDK describes, or one it does not.
 * The SDK describes each type Fluxer's documentation describes, with reviewed corrections where Fluxer's source sends
 * something else. Check documented first, then compare t with a dispatch type, and TypeScript gives d that type's shape
 * with Fluxer's own field names. A dispatch type that is new, or that the SDK at its reviewed Fluxer commit does not
 * describe, still arrives, with documented false and an unknown d.
 * The types check nothing at runtime: The d payload is still the unvalidated body Fluxer sent, which can lack a documented field or
 * carry newer ones, so check a value before relying on it
 *
 * @example
 * ```ts
 * import type { Client } from "@neontechspace/fluxerly"
 * export function logForumUnreads(client: Client) {
 *     return client.on("raw", (dispatch) => {
 *         if (!dispatch.documented || dispatch.t !== "FORUM_UNREADS") return
 *         // Fluxer's own field names are typed on dispatch.d for documented dispatches
 *         console.log(`Forum ${dispatch.d.channel_id} reported ${dispatch.d.threads.length} threads`)
 *     })
 * }
 * ```
 *
 * @category Events and collectors
 */
export type RawDispatchEvent =
    | { readonly [T in keyof GatewayDispatchPayloads]: DocumentedRawDispatch<T> }[keyof GatewayDispatchPayloads]
    | UndocumentedRawDispatch

/** A raw dispatch whose type T the SDK describes from Fluxer's documentation and source, with d typed by
 * GatewayDispatchPayloads.
 * The type is a description, not a check, as RawDispatchEvent explains
 *
 * @category Events and collectors
 */
export interface DocumentedRawDispatch<T extends keyof GatewayDispatchPayloads> extends RawDispatch {
    /** The dispatch type, one that GatewayDispatchPayloads describes */
    readonly t: T
    /** The unvalidated body, typed from the documentation and reviewed source corrections at the SDK's reviewed Fluxer commit */
    readonly d: GatewayDispatchPayloads[T]
    /** True: The SDK's types describe this dispatch type */
    readonly documented: true
}

/** A raw dispatch whose type GatewayDispatchPayloads does not describe, such as one Fluxer added after the SDK's reviewed
 * commit. Its d is unknown, so validate it before use
 *
 * @category Events and collectors
 */
export interface UndocumentedRawDispatch extends RawDispatch {
    /** False: No SDK type describes this dispatch type */
    readonly documented: false
}

/** One opcode 12 Gateway Error frame as Fluxer sent it, delivered as the gatewayError event.
 * Fluxer sends it to the session that sent a Voice State Update, such as one sent with client.voice.join or client.gateway.send, when it
 * refuses the join. At the SDK's reviewed Fluxer commit the gateway sends VOICE_PERMISSION_DENIED,
 * VOICE_MEMBER_TIMED_OUT, VOICE_CHANNEL_FULL, VOICE_CONNECTION_LIMIT_REACHED, VOICE_CAMERA_USER_LIMIT,
 * VOICE_UNCLAIMED_ACCOUNT, VOICE_ACCOUNT_VERIFICATION_REQUIRED, VOICE_E2EE_REQUIRED, VOICE_P2P_CONSENT_REQUIRED,
 * VOICE_P2P_UNAVAILABLE, VOICE_P2P_NATIVE_REQUIRED, VOICE_TOKEN_FAILED, VOICE_ENGINE_UNAVAILABLE, VOICE_NOT_CONFIGURED and
 * stage-channel refusals such as STAGE_FULL, STAGE_CHANNELS_UNAVAILABLE and STAGE_CLIENT_UNSUPPORTED, while other refused joins get no
 * frame.
 * The connection stays open, and the frame does not stop or reconnect the shard
 *
 * The frame is not a dispatch: It has no t or s, raw subscribers never receive it, Resume does not replay it, and a
 * frame sent while the shard is disconnected is lost. The gateway.ignoredEvents option never suppresses it, and subscribing does not
 * change automatic event filtering.
 * Each subscription has its own queue and limits, like every event. Frames reach a subscription in the order the shard
 * received them, but a gatewayError handler and a raw handler run independently, so either can finish first.
 * Nothing is built while no subscription exists. Each frame is logged with code gateway.gatewayError, at Debug while a
 * subscription receives it or a voice.joinAndWait call reports it, and at Warn otherwise.
 * The data is not validated. Its type is the documented one, so check code before relying on it
 *
 * @example
 * ```ts
 * import type { Client } from "@neontechspace/fluxerly"
 * export function reportRefusedVoiceJoins(client: Client) {
 *     return client.on("gatewayError", (frame) => {
 *         if (frame.d.code === "VOICE_CHANNEL_FULL") console.log(`Shard ${frame.shardId} could not join voice: ${frame.d.message}`)
 *     })
 * }
 * ```
 *
 * @category Events and collectors
 */
export interface GatewayErrorEvent {
    /** Local shard that received the frame, whose session sent the refused Voice State Update */
    readonly shardId: number
    /** Unvalidated frame data with Fluxer's field names, code and message */
    readonly d: GatewayErrorData
}

/**
 * Event-name strings accepted by on, onMany, events, subscribe and waitFor in both entry points
 *
 * @category Events and collectors
 */
export type EventName = keyof EventMap

/**
 * One event delivered to a `client.onMany` handler or partition function, pairing the event name with its frozen payload
 *
 * @category Events and collectors
 */
export interface EventEntryOf<K extends EventName, M extends MessageCore = Message> {
    /** Name of the event that arrived */
    readonly event: K
    /** Frozen payload for `event` */
    readonly payload: EventMap<M>[K]
}

/**
 * Discriminated union of event entries delivered to `client.onMany`.
 * Narrow `entry.event` to access the event-specific fields of `entry.payload`
 *
 * @category Events and collectors
 */
export type EventEntry<K extends EventName = EventName, M extends MessageCore = Message> = ({
    readonly [E in Exclude<EventName, "messageCreate" | "messageUpdate">]: {
        /** Name of the event that arrived */
        readonly event: E
        /** Frozen payload for `event` */
        readonly payload: EventMap<MessageCore>[E]
    }
} & {
    /** Event entry for a created message */
    readonly messageCreate: {
        /** Name of the event that arrived */
        readonly event: "messageCreate"
        /** Frozen payload for `event` */
        readonly payload: M
    }
    /** Event entry for an updated message */
    readonly messageUpdate: {
        /** Name of the event that arrived */
        readonly event: "messageUpdate"
        /** Frozen payload for `event` */
        readonly payload: M
    }
})[K]

/** Limit the waiting queue for one event subscription or collector.
 * Each registration owns its own queue. Filling it stops that registration, or drops events for a handler whose overflow policy drops them, and never affects unrelated subscriptions.
 * These limits measure pending payloads and received JSON bytes, not total application memory use.
 * A subscription rejects any other option, including a misspelled one or a handler option such as overflow, with ConfigurationError
 *
 * @category Events and collectors
 */
export interface EventBufferOptions {
    /** Maximum waiting payloads, excluding active handlers. A bulk event counts once, positive safe integer, default 256 */
    readonly maxPendingMessages?: number
    /** Maximum UTF-8 bytes of waiting received JSON, including full bulk payloads. Positive safe integer, default 4,194,304 */
    readonly maxPendingBytes?: number
}

/**
 * One event payload paired with its frozen delivery context from `client.subscribe(..., { includeContext: true })`
 *
 * @category Events and collectors
 */
export type EventWithContext<K extends EventName = EventName, M extends MessageCore = Message> = ({
    readonly [E in Exclude<EventName, "messageCreate" | "messageUpdate" | "messageDelete" | "messageDeleteBulk">]: {
        /** Frozen event payload */
        readonly payload: EventMap<MessageCore>[E]
        /** Shard, its session epoch, receipt number, received frame size and previous cache snapshot */
        readonly context: EventContext<E, MessageCore>
    }
} & {
    /** Event payload and context for a created message */
    readonly messageCreate: {
        /** Frozen event payload */
        readonly payload: M
        /** Shard, its session epoch, receipt number, received frame size and previous cache snapshot */
        readonly context: EventContext<"messageCreate", M>
    }
    /** Event payload and context for an updated message */
    readonly messageUpdate: {
        /** Frozen event payload */
        readonly payload: M
        /** Shard, its session epoch, receipt number, received frame size and previous cache snapshot */
        readonly context: EventContext<"messageUpdate", M>
    }
    /** Event payload and context for a deleted message */
    readonly messageDelete: {
        /** Frozen event payload */
        readonly payload: MessageDeletion
        /** Shard, its session epoch, receipt number, received frame size and previous cache snapshot */
        readonly context: EventContext<"messageDelete", M>
    }
    /** Event payload and context for a bulk message deletion */
    readonly messageDeleteBulk: {
        /** Frozen event payload */
        readonly payload: MessageBulkDeletion
        /** Shard, its session epoch, receipt number, received frame size and previous cache snapshot */
        readonly context: EventContext<"messageDeleteBulk", M>
    }
})[K]

/**
 * Settings for `client.subscribe`, adding opt-in delivery context alongside the queue limits of EventBufferOptions
 *
 * @category Events and collectors
 */
export interface EventSubscribeOptions extends EventBufferOptions {
    /** Pair each delivered payload with its frozen EventContext. Defaults to false */
    readonly includeContext?: boolean
}

/** Settings for waitFor to receive one future event that passes an optional filter.
 * Waiting does not connect the gateway, read cached history or reconstruct missed events.
 * The queue budgets apply to events received before the wait can take them.
 * Completion, timeout, cancellation and shutdown release the wait's subscription
 *
 * @category Events and collectors
 */
export interface EventWaitOptions<K extends EventName, in M extends MessageCore = Message> extends EventBufferOptions {
    /** Return true to complete with this event, false to keep waiting. Omit to accept the first event.
     * Runs synchronously and can run while the gateway receives events. Keep it short, since deadlines cannot preempt blocking JavaScript.
     * A throw or non-boolean return fails with EventWaitError reason filter. A thrown value is the error's cause.
     * Do not return a Promise. Mistaken asynchronous work is neither awaited nor cancelled, and its rejection is discarded
     */
    readonly filter?: (event: EventMap<M>[K]) => boolean
    /** Total milliseconds to wait from registration, an integer from 1 through 2,147,483,647, default 30,000.
     * Expiry fails with EventWaitError reason timeout, rather than returning an empty event
     */
    readonly timeoutMs?: number
}

/** Queue limits, parallelism, ordering and overflow behavior for one on callback registration.
 * Callbacks are not retried. A callback or middleware failure, including a synchronous throw, is reported and releases
 * the invocation's slot and partition key without stopping later event delivery.
 * The Effect API waits for handler cleanup registered with Effect. The default API signals handlers to stop without
 * waiting for returned application promises, so applications must wait for their own cleanup before releasing resources.
 * Registration, including a command router's attach, rejects an option not listed here, such as a misspelled one, with ConfigurationError.
 * The type parameter T is the event payload that a partition function receives
 *
 * @category Events and collectors
 */
export interface HandlerOptions<T = unknown> extends EventBufferOptions {
    /** Maximum active callbacks, a positive safe integer.
     * The default is 8 for messageCreate or when partition is set, and 1 for other events.
     * A messageCreate callback that must not overlap another needs concurrency 1 or a partition such as channel.
     * Without a partition, starts follow receive order and values above 1 allow callbacks to finish out of order.
     * Within one partition, callbacks run one at a time in receive order, while a later event for another key may start
     * first
     */
    readonly concurrency?: number
    /**
     * Keep related events in order while unrelated events run side by side, up to concurrency.
     * Events with the same key run one at a time in receive order, each starting after the previous one with that key finished.
     * An event whose key is busy waits in the queue while later events with other keys start.
     * The value guild keys each event by its community, which the API calls a guild, and a direct message by its channel.
     * An invite creation is keyed by its destination community, or by its channel for a group invite.
     * The value channel keys each event by its channel, or by its community when it has no channel.
     * A function receives the event and returns its key as a string.
     * Events without a key, including those for which the function returns undefined, share one key.
     * A function that throws or returns another value is reported as a failure of that event's handler, which then does not run.
     * The function runs once per event, when the event is received.
     * With overflow dropOldest, a full queue discards from the longest backlog of one key, as described at overflow.
     * The client.on option partitionReady holds a key's events until that key's own setup is done
     *
     * @example
     * ```ts
     * import type { Client, Message } from "@neontechspace/fluxerly"
     * export function orderedPerChannel(client: Client, handle: (message: Message) => Promise<void>) {
     *     // Up to 8 channels at a time, and the messages of one channel in order
     *     return client.on("messageCreate", (message) => handle(message), { partition: "channel" })
     * }
     * ```
     */
    readonly partition?: "guild" | "channel" | ((event: T) => string | undefined)
    /** What happens when an event arrives while the waiting queue is full.
     * The default, dropOldest, discards the oldest waiting events to make room, and dropNewest discards the arriving event.
     * Both drop policies keep the subscription running, log a Warn record and count the drop in diagnostics().counters.eventsDropped and eventsDroppedByEvent.
     * The policy stop ends the subscription and reports an overflow failure, so waitForClose returns EventOverflowError
     *
     * With a partition, dropOldest discards from the longest backlog instead of the oldest event overall.
     * The backlog of the arriving event's key counts the arriving event. When another key has a longer backlog, that key
     * loses its oldest waiting event, and ties go to the key whose oldest waiting event is oldest.
     * Otherwise the arriving event's own key loses its oldest waiting event, or the arriving event itself when that key
     * has none waiting. This repeats until the arriving event fits.
     * So an event of another key is discarded only when that key's backlog is longer than the arriving key's, a longer or
     * equal backlog never takes room from a shorter one, and a busy key's backlog shrinks itself first.
     * Events whose partition function failed form one backlog of their own.
     * Under maxPendingBytes the choice still follows the number of waiting events, not their sizes.
     * Events held by partitionReady count as waiting, so a bot that holds many starting keys needs a larger
     * maxPendingMessages than the default 256
     */
    readonly overflow?: "stop" | "dropOldest" | "dropNewest"
    /**
     * Milliseconds an invocation may run before the SDK emits a Warn log with code `events.handlerHung`, an integer
     * from 1 through 2,147,483,647. The handler is not interrupted or cancelled when the warning fires
     */
    readonly hungHandlerMs?: number
}

/** A poll vote change. Hidden results can leave only the message target. Cached messages keep their observed counts
 * @category Events and collectors
 */
export interface MessagePollVote {
    /** Message ID */
    readonly id: string
    /** Channel containing the poll */
    readonly channelId: string
    /** Community ID when present */
    readonly guildId?: string
    /** Answer affected when counts are visible */
    readonly answerId?: number
    /** Voter when identities are visible */
    readonly userId?: string
    /** Originating private channel session when disclosed */
    readonly sessionId?: string
}

/** Vote changes delivered together for one poll, in received order. Single events are not emitted again
 * @category Events and collectors
 */
export interface MessagePollVoteBatch extends Pick<MessagePollVote, "id" | "channelId" | "guildId"> {
    /** An empty entry still represents one change when results are hidden */
    readonly votes: readonly Pick<MessagePollVote, "userId" | "answerId">[]
}
