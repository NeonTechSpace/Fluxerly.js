import type { AuditedRequestOptions } from "./client.js"
import type { ClientClosedError } from "./errors.js"
import type { GuildMember } from "./guilds.js"
import { operationErrorFields, operationErrorSettings, operationErrorText, type ApiErrorDetail } from "./api-errors.js"
import { FluxerlyError, type OperationErrorOptions, type OperationOutcome, type OperationReason } from "./errors.js"
import { freezeInputValidationDetail, type InputValidationDetail } from "./input-validation.js"

/** Choose what a new community channel does: Text messages, announcements, voice calls, stage events, a category that groups channels, or a link.
 * Received community channels use the community constants ({@link GuildChannelType}) in GuildChannel.type, including threads, forum channels and media channels, while private conversations use DM and GroupDM in DirectMessageChannel.
 * A future Fluxer type that this SDK version does not know arrives as a GuildUnknownChannel, whose type is "unknown"
 * and whose rawType keeps the number, or null when Fluxer omits type on a synthesized channel deletion
 *
 * @category Channels
 */
export const ChannelType: Readonly<{
    /** A community text conversation */
    Text: 0
    /** A one-to-one direct message channel */
    DM: 1
    /** A community voice-call channel */
    Voice: 2
    /** A group direct message channel */
    GroupDM: 3
    /** A grouping parent for community channels */
    Category: 4
    /** A community announcement channel whose published messages can reach following channels */
    Announcement: 5
    /** A thread inside an announcement channel, visible to everyone who can view that channel */
    AnnouncementThread: 10
    /** A thread inside a text, forum or media channel, visible to everyone who can view that channel.
     * Every post in a forum or media channel is a public thread
     */
    PublicThread: 11
    /** A thread inside a text channel, visible only to its members and to members who can manage threads */
    PrivateThread: 12
    /** A community stage channel where speakers talk and an audience listens */
    Stage: 13
    /** A channel that holds posts, each a public thread with its own first message, and no messages of its own */
    Forum: 15
    /** A forum channel that can also hide media download options */
    Media: 16
    /** A channel that points to an external URL */
    Link: 998
}> = /* @__PURE__ */ Object.freeze({
    Text: 0,
    DM: 1,
    Voice: 2,
    GroupDM: 3,
    Category: 4,
    Announcement: 5,
    AnnouncementThread: 10,
    PublicThread: 11,
    PrivateThread: 12,
    Stage: 13,
    Forum: 15,
    Media: 16,
    Link: 998,
})

/** Known numeric channel types that can appear on a community channel, excluding direct message types
 *
 * @category Channels
 */
export type GuildChannelType = Exclude<(typeof ChannelType)[keyof typeof ChannelType], 1 | 3>

/** Known bits in the flags of a thread membership.
 * Test a bit with bitwise AND, such as `(member.flags & ThreadMemberFlags.HasInteracted) !== 0`.
 * Received flags keep bits this SDK version does not name
 *
 * @category Channels
 */
export const ThreadMemberFlags: Readonly<{
    /** The member has interacted with the thread */
    HasInteracted: 1
    /** Notify for every message in the thread */
    AllMessages: 2
    /** Notify only for mentions in the thread */
    OnlyMentions: 4
    /** Suppress thread notifications */
    NoMessages: 8
}> = /* @__PURE__ */ Object.freeze({
    HasInteracted: 1,
    AllMessages: 2,
    OnlyMentions: 4,
    NoMessages: 8,
})

/** Known thread-member flag bit value
 *
 * @category Channels
 */
export type ThreadMemberFlag = (typeof ThreadMemberFlags)[keyof typeof ThreadMemberFlags]

/** Default tag-matching modes for forum and media post searches
 *
 * @category Channels
 */
export const ForumTagSettings: Readonly<{
    /** Match posts carrying any of the requested tags */
    MatchSome: "match_some"
    /** Match only posts carrying every requested tag */
    MatchAll: "match_all"
}> = /* @__PURE__ */ Object.freeze({
    MatchSome: "match_some",
    MatchAll: "match_all",
})

/** Known forum tag-matching setting value
 *
 * @category Channels
 */
export type ForumTagSetting = (typeof ForumTagSettings)[keyof typeof ForumTagSettings]

/** Known bits in the flags of a thread, forum channel or media channel.
 * Test a bit with bitwise AND, such as `((channel.flags ?? 0) & ChannelFlags.RequireTag) !== 0`. Received flags keep
 * bits this SDK version does not name
 *
 * @category Channels
 */
export const ChannelFlags: Readonly<{
    /** On a forum or media post: The post is pinned at the top of its channel. A channel holds at most one pinned
     * post, and archiving the post clears this bit
     */
    Pinned: 2
    /** On a forum or media channel: A new post, or a change to a post's tags, needs at least one tag */
    RequireTag: 16
    /** On a media channel only: Clients hide the media download options */
    HideMediaDownloadOptions: 32768
}> = /* @__PURE__ */ Object.freeze({
    Pinned: 2,
    RequireTag: 16,
    HideMediaDownloadOptions: 32768,
})

/** Inactivity periods, in minutes, after which Fluxer archives a thread.
 * The period counts from the later of the thread's last message and its archiveTimestamp. A new thread uses ThreeDays
 * unless its creation sets another value, and Fluxer does not apply a parent channel's defaultAutoArchiveMinutes to it
 *
 * @category Channels
 */
export const ThreadAutoArchiveMinutes: Readonly<{
    /** Archive after one hour without activity */
    OneHour: 60
    /** Archive after one day without activity */
    OneDay: 1440
    /** Archive after three days without activity, the default for a new thread */
    ThreeDays: 4320
    /** Archive after one week without activity */
    OneWeek: 10080
}> = /* @__PURE__ */ Object.freeze({
    OneHour: 60,
    OneDay: 1440,
    ThreeDays: 4320,
    OneWeek: 10080,
})

/** Orders in which clients list the posts of a forum or media channel by default.
 * A received defaultSortOrder keeps a value this SDK version does not name
 *
 * @category Channels
 */
export const ForumSortOrder: Readonly<{
    /** Newest activity first */
    LatestActivity: 0
    /** Newest post first */
    CreationTime: 1
}> = /* @__PURE__ */ Object.freeze({
    LatestActivity: 0,
    CreationTime: 1,
})

/** Layouts in which clients show the posts of a forum channel by default. Media channels have no layout setting.
 * A received defaultForumLayout keeps a value this SDK version does not name
 *
 * @category Channels
 */
export const ForumLayout: Readonly<{
    /** No layout chosen, so each client uses its own default */
    Default: 0
    /** Posts as a list */
    List: 1
    /** Posts as a grid of previews */
    Grid: 2
}> = /* @__PURE__ */ Object.freeze({
    Default: 0,
    List: 1,
    Grid: 2,
})

/** Give or deny channel permissions to one role or member.
 * A permission absent from both allow and deny remains subject to other applicable roles and overwrites.
 * Build these bitfields with Permissions constants and bigint bitwise operators. This is one explicit overwrite,
 * not the member's final permissions. SDK writes accept values through 9_223_372_036_854_775_807n and send
 * ViewChannelMembers replacements to Fluxer. Received values can use the full unsigned 64-bit range
 *
 * @category Roles and permissions
 */
export interface PermissionOverwrite {
    /** Decimal role or member ID */
    readonly id: string
    /** Whether id identifies a role or a community member */
    readonly type: "role" | "member"
    /** Permissions explicitly granted here. While the instance has its soundboard off, Fluxer ignores changes to
     * UseSoundboard and UseExternalSounds in both fields without an error, a denial included. Writes accept 0n through 9_223_372_036_854_775_807n, and responses can use unsigned 64-bit values. 0n grants nothing explicitly */
    readonly allow: bigint
    /** Permissions explicitly denied here. Writes accept 0n through 9_223_372_036_854_775_807n, and responses can use unsigned 64-bit values. 0n denies nothing explicitly */
    readonly deny: bigint
}

/**
 * Fields every community channel shares, whatever its type
 *
 * @category Channels
 */
export interface GuildChannelBase {
    /** Decimal channel ID */
    readonly id: string
    /** Decimal community ID */
    readonly guildId: string
    /** A community ChannelType constant, or "unknown" for a type this SDK version does not know. Compare it to select the
     * matching channel shape
     */
    readonly type: GuildChannelType | "unknown"
    /** Channel name, when Fluxer supplies one */
    readonly name?: string
    /** Server ordering position, not an immutable ordering guarantee */
    readonly position?: number
    /** Parent category ID, with null meaning top-level and omission meaning unavailable */
    readonly parentId?: string | null
    /** Explicit channel overwrites, not inherited or effective permissions */
    readonly permissionOverwrites?: readonly PermissionOverwrite[]
    /** Effective adult-content setting from Fluxer's older NSFW field, when supplied */
    readonly nsfw?: boolean
    /** Permit members with SeeVotesOnAnonymousPolls to inspect anonymous votes on future polls only */
    readonly moderatorsSeeAnonymousVotes?: boolean
    /** Channel adult-content override, with null inheriting from its category then community */
    readonly nsfwOverride?: boolean | null
    /** Channel content-warning override, when supplied. 0 inherits and 1 shows a content warning.
     * Another integer is a level this SDK version does not name and is returned unchanged
     */
    readonly contentWarningLevel?: number
    /** Custom content-warning text, with null inheriting */
    readonly contentWarningText?: string | null
}

/**
 * Message and topic fields shared by community text and announcement channels
 *
 * @category Channels
 */
export interface GuildTextChannelBase extends GuildChannelBase {
    /** Text or announcement channel type. Each received shape has its own literal discriminant */
    readonly type: typeof ChannelType.Text | typeof ChannelType.Announcement
    /** Topic, with null clearing it and omission meaning unavailable */
    readonly topic?: string | null
    /** Last message ID, with null meaning no known message. Kept from when the channel was observed. Sending messages does not update a cached channel's value, so fetch the channel for a current value */
    readonly lastMessageId?: string | null
    /** ISO 8601 time of the most recent pin, or null when nothing was ever pinned. Unpinning does not clear it */
    readonly lastPinTimestamp?: string | null
    /** Slowmode delay in seconds */
    readonly rateLimitPerUser?: number
    /** Stored default auto-archive period for threads in this channel, in minutes, such as
     * ThreadAutoArchiveMinutes.OneDay. Fluxer sends it only when one is stored, and does not apply it to a new thread.
     * Fluxer names it default_auto_archive_duration
     */
    readonly defaultAutoArchiveMinutes?: number | null
    /** Slowmode delay in seconds that a new thread in this channel copies when its creation sets none.
     * Fluxer sends it only when one is stored
     */
    readonly defaultThreadRateLimitPerUser?: number
}

/**
 * A community text conversation, selected by `type === ChannelType.Text`
 *
 * @category Channels
 */
export interface GuildTextChannel extends GuildTextChannelBase {
    /** Always ChannelType.Text */
    readonly type: typeof ChannelType.Text
}

/**
 * A community announcement channel, selected by `type === ChannelType.Announcement`.
 * It has the same message and topic fields as a text channel
 *
 * @category Channels
 */
export interface GuildAnnouncementChannel extends GuildTextChannelBase {
    /** Always ChannelType.Announcement */
    readonly type: typeof ChannelType.Announcement
}

/**
 * A community voice-call channel, selected by `type === ChannelType.Voice`.
 * Gateway voice signaling is available through `client.voice`
 *
 * @category Channels
 */
export interface GuildVoiceChannel extends GuildChannelBase {
    /** Always ChannelType.Voice */
    readonly type: typeof ChannelType.Voice
    /** Topic, with null meaning none and omission meaning unavailable */
    readonly topic?: string | null
    /** Voice bitrate in bits per second, with null meaning no voice setting */
    readonly bitrate?: number | null
    /** Voice user limit, with null meaning no voice setting */
    readonly userLimit?: number | null
    /** Voice connections permitted per user, with null meaning no voice setting */
    readonly voiceConnectionLimit?: number | null
    /** Voice region ID, with null selecting automatic routing */
    readonly rtcRegion?: string | null
    /** Whether peer-to-peer voice routing is enabled for this channel. Fluxer names it rtc_p2p */
    readonly rtcP2p?: boolean
    /** Last message ID in the channel's text chat, with null meaning no known message. Kept from when the channel was observed. Sending messages does not update a cached channel's value, so fetch the channel for a current value */
    readonly lastMessageId?: string | null
    /** ISO 8601 time of the most recent pin in the channel's text chat, or null when nothing was ever pinned. Unpinning
     * does not clear it
     */
    readonly lastPinTimestamp?: string | null
    /** Slowmode delay in seconds for the channel's text chat */
    readonly rateLimitPerUser?: number
}

/**
 * A community stage channel where speakers talk and an audience listens, selected by `type === ChannelType.Stage`.
 * Manage live stages through `client.stages` and voice signaling through `client.voice`.
 * Stage channels do not support peer-to-peer voice routing
 *
 * @category Channels
 */
export interface GuildStageChannel extends GuildChannelBase {
    /** Always ChannelType.Stage */
    readonly type: typeof ChannelType.Stage
    /** Topic, with null meaning none and omission meaning unavailable */
    readonly topic?: string | null
    /** Stage bitrate in bits per second (8,000 through 64,000), with null meaning no voice setting */
    readonly bitrate?: number | null
    /** Maximum stage participants (0 through 10,000, with 0 selecting the instance limit), with null meaning no setting */
    readonly userLimit?: number | null
    /** Voice connections permitted per user, with null meaning no voice setting */
    readonly voiceConnectionLimit?: number | null
    /** Voice region ID, with null selecting automatic routing */
    readonly rtcRegion?: string | null
    /** Last message ID in the channel's text chat, with null meaning no known message. Kept from when the channel was observed. Sending messages does not update a cached channel's value, so fetch the channel for a current value */
    readonly lastMessageId?: string | null
    /** ISO 8601 time of the most recent pin in the channel's text chat, or null when nothing was ever pinned. Unpinning
     * does not clear it
     */
    readonly lastPinTimestamp?: string | null
    /** Slowmode delay in seconds for the channel's text chat */
    readonly rateLimitPerUser?: number
}

/**
 * A grouping parent for community channels, selected by `type === ChannelType.Category`
 *
 * @category Channels
 */
export interface GuildCategoryChannel extends GuildChannelBase {
    /** Always ChannelType.Category */
    readonly type: typeof ChannelType.Category
}

/**
 * A channel that points to an external URL, selected by `type === ChannelType.Link`
 *
 * @category Channels
 */
export interface GuildLinkChannel extends GuildChannelBase {
    /** Always ChannelType.Link */
    readonly type: typeof ChannelType.Link
    /** Link URL, with null when unset on older data and omission meaning unavailable */
    readonly url?: string | null
}

/** The bot's own membership in a thread, as Fluxer reports it beside the thread.
 * A thread read, a thread list or an event only describes this membership at that moment.
 * Fluxer's notification mute settings are not kept, because they only affect notifications
 *
 * @category Channels
 */
export interface ThreadMembership {
    /** ISO 8601 time the bot last joined the thread. Fluxer names it join_timestamp */
    readonly joinedAt: string
    /** Fluxer's thread member flags, such as notification preferences. Unrecognized bits are kept */
    readonly flags: number
}

/** One member of a thread. The object is frozen and does not update when the membership changes.
 * Fluxer's muted and mute_config fields, sent only for the bot's own membership, are not kept, because they only
 * affect notifications, as ThreadMembership says. A raw client.rest.request read of the thread's members returns them
 *
 * @category Channels
 */
export interface ThreadMember {
    /** Decimal thread ID. Fluxer names it id */
    readonly threadId: string
    /** Decimal ID of the member's account */
    readonly userId: string
    /** ISO 8601 time the user last joined the thread. Fluxer names it join_timestamp */
    readonly joinedAt: string
    /** Fluxer's thread member flags, such as notification preferences. Unrecognized bits are kept */
    readonly flags: number
    /** The user's community membership, present only when Fluxer supplied it with the thread member */
    readonly member?: GuildMember
}

/**
 * Fields every thread shares, whatever its type. A thread has no permission overwrites of its own, because Fluxer
 * computes its permissions from the parent channel
 *
 * @category Channels
 */
export interface GuildThreadChannelBase extends GuildChannelBase {
    /** One of the three thread types. Each received shape has its own literal discriminant */
    readonly type:
        typeof ChannelType.AnnouncementThread | typeof ChannelType.PublicThread | typeof ChannelType.PrivateThread
    /** Decimal ID of the text, announcement, forum or media channel that holds the thread, never a category */
    readonly parentId: string
    /** Decimal ID of the user or webhook that created the thread */
    readonly ownerId: string
    /** Thread name */
    readonly name: string
    /** Whether the thread is archived. An archived thread accepts no new members, reactions, pins or edits, and a
     * message sent to it unarchives it.
     * Fluxer sends it as thread_metadata.archived
     */
    readonly archived: boolean
    /** Whether sending and other restricted thread actions require Manage Threads. A lock does not prevent leaving an unarchived thread or otherwise permitted message deletion.
     * Fluxer sends it as thread_metadata.locked
     */
    readonly locked: boolean
    /** Inactivity period in minutes after which Fluxer archives the thread, such as ThreadAutoArchiveMinutes.ThreeDays.
     * Fluxer sends it as thread_metadata.auto_archive_duration
     */
    readonly autoArchiveMinutes: number
    /** ISO 8601 time the thread was last archived, unarchived or given a new autoArchiveMinutes. It equals createdAt
     * until the first of those changes.
     * Fluxer sends it as thread_metadata.archive_timestamp
     */
    readonly archiveTimestamp: string
    /** ISO 8601 time the thread was created. Fluxer sends it as thread_metadata.create_timestamp */
    readonly createdAt: string
    /** Last message ID, with null meaning the thread has no message. Kept from when the channel was observed. Sending messages does not update a cached channel's value, so fetch the channel for a current value */
    readonly lastMessageId?: string | null
    /** ISO 8601 last-pin time, with null meaning nothing was ever pinned */
    readonly lastPinTimestamp?: string | null
    /** Slowmode delay in seconds */
    readonly rateLimitPerUser?: number
    /** Thread flags. Only ChannelFlags.Pinned can be set, and only on a forum or media post. Unrecognized bits are kept */
    readonly flags?: number
    /** Messages in the thread, excluding the first message of a forum post and deleted messages */
    readonly messageCount?: number
    /** Messages ever sent in the thread, excluding the first message of a forum post. Deleting a message does not lower it */
    readonly totalMessageSent?: number
    /** Approximate number of thread members, capped at 50 */
    readonly memberCount?: number
    /** Preview list of decimal user IDs for thread members when Fluxer supplies it. Fluxer names it member_ids_preview */
    readonly memberIdsPreview?: readonly string[]
    /** The bot's own membership, present when Fluxer reports that the bot is a member. Absence does not prove that the
     * bot is not a member, because some reads leave it out
     */
    readonly membership?: ThreadMembership
}

/**
 * A thread inside an announcement channel, selected by `type === ChannelType.AnnouncementThread`
 *
 * @category Channels
 */
export interface GuildAnnouncementThreadChannel extends GuildThreadChannelBase {
    /** Always ChannelType.AnnouncementThread */
    readonly type: typeof ChannelType.AnnouncementThread
}

/**
 * A public thread inside a text channel, or a post inside a forum or media channel, selected by
 * `type === ChannelType.PublicThread`.
 * Use threads.fetchMembers for the complete member list of a post
 *
 * @category Channels
 */
export interface GuildPublicThreadChannel extends GuildThreadChannelBase {
    /** Always ChannelType.PublicThread */
    readonly type: typeof ChannelType.PublicThread
    /** IDs of the forum tags applied to a forum or media post, at most 5. Absent on a thread in a text channel.
     * Fluxer names it applied_tags
     */
    readonly appliedTagIds?: readonly string[]
}

/**
 * A private thread inside a text channel, selected by `type === ChannelType.PrivateThread`
 *
 * @category Channels
 */
export interface GuildPrivateThreadChannel extends GuildThreadChannelBase {
    /** Always ChannelType.PrivateThread */
    readonly type: typeof ChannelType.PrivateThread
    /** Whether members who cannot manage threads may add other such members.
     * Fluxer sends it as thread_metadata.invitable
     */
    readonly invitable: boolean
}

/** A thread: A channel inside a text, announcement, forum or media channel that holds its own messages.
 * Compare type with ChannelType constants to narrow to one thread shape, or use isThreadChannel to tell threads from
 * other community channels. The object is frozen and does not update when the thread changes
 *
 * @category Channels
 */
export type GuildThreadChannel = GuildAnnouncementThreadChannel | GuildPublicThreadChannel | GuildPrivateThreadChannel

/** A tag that posts in a forum or media channel can carry
 *
 * @category Channels
 */
export interface ForumTag {
    /** Decimal tag ID */
    readonly id: string
    /** Tag name, unique within its channel */
    readonly name: string
    /** Whether only members who can manage threads may apply or remove the tag */
    readonly moderated: boolean
    /** Decimal ID of a custom emoji of this community, or null when the tag has none */
    readonly emojiId: string | null
    /** A Unicode emoji, or null when the tag has none. At most one of emojiId and emojiName is set */
    readonly emojiName: string | null
}

/** The reaction that clients show on each post of a forum or media channel
 *
 * @category Channels
 */
export interface ForumDefaultReaction {
    /** Decimal ID of a custom emoji of this community, or null for a Unicode emoji */
    readonly emojiId: string | null
    /** A Unicode emoji, or null for a custom emoji */
    readonly emojiName: string | null
}

/** Fields shared by forum and media channels, which hold posts and no messages of their own.
 * Fluxer leaves the post settings out of some payloads, such as the guildChannelDelete event, so each of them is
 * optional and absence means unavailable rather than a default
 *
 * @category Channels
 */
export interface GuildForumChannelBase extends GuildChannelBase {
    /** Forum or media channel type. Each received shape has its own literal discriminant */
    readonly type: typeof ChannelType.Forum | typeof ChannelType.Media
    /** Posting guidelines, with null meaning none */
    readonly topic?: string | null
    /** ID of the newest post, with null meaning the channel never had one. Kept from when the channel was observed. Creating posts does not update a cached channel's value, so fetch the channel for a current value */
    readonly lastMessageId?: string | null
    /** Delay in seconds between one member's new posts */
    readonly rateLimitPerUser?: number
    /** Channel flags, such as ChannelFlags.RequireTag. Unrecognized bits are kept */
    readonly flags?: number
    /** Tags that posts can carry, at most 20 */
    readonly availableTags?: readonly ForumTag[]
    /** Reaction that clients show on each post, with null meaning none */
    readonly defaultReactionEmoji?: ForumDefaultReaction | null
    /** Default post order, such as ForumSortOrder.LatestActivity, with null meaning none is set */
    readonly defaultSortOrder?: number | null
    /** Default tag matching of a post search, "match_some" or "match_all". Another string Fluxer adds later is kept */
    readonly defaultTagSetting?: string
    /** Stored default auto-archive period for posts, in minutes, with null meaning none is set. Fluxer does not apply
     * it to a new post.
     * Fluxer names it default_auto_archive_duration
     */
    readonly defaultAutoArchiveMinutes?: number | null
    /** Slowmode delay in seconds that a new post copies when its creation sets none */
    readonly defaultThreadRateLimitPerUser?: number
}

/**
 * A forum channel, selected by `type === ChannelType.Forum`
 *
 * @category Channels
 */
export interface GuildForumChannel extends GuildForumChannelBase {
    /** Always ChannelType.Forum */
    readonly type: typeof ChannelType.Forum
    /** Default post layout, such as ForumLayout.List */
    readonly defaultForumLayout?: number
}

/**
 * A media channel, a forum channel that can hide media download options, selected by `type === ChannelType.Media`
 *
 * @category Channels
 */
export interface GuildMediaChannel extends GuildForumChannelBase {
    /** Always ChannelType.Media */
    readonly type: typeof ChannelType.Media
}

/**
 * Whether a community channel is a thread of any type. Any other value, including undefined, returns false
 * @example
 * ```ts
 * import { isThreadChannel, type GuildChannel } from "@neontechspace/fluxerly"
 * export function parentOf(channel: GuildChannel) {
 *     return isThreadChannel(channel) ? channel.parentId : undefined
 * }
 * ```
 *
 * @category Channels
 */
export function isThreadChannel(channel: GuildChannel | undefined): channel is GuildThreadChannel {
    if (typeof channel !== "object" || channel === null) return false
    const type: unknown = channel.type
    return (
        type === ChannelType.AnnouncementThread ||
        type === ChannelType.PublicThread ||
        type === ChannelType.PrivateThread
    )
}

/**
 * A community channel of a type this SDK version does not know, such as a type Fluxer adds later, or a synthesized
 * guildChannelDelete that Fluxer emits without a channel type when the session loses ViewChannel, selected by
 * `type === "unknown"`. No ChannelType constant equals "unknown", so a ChannelType comparison always excludes this
 * shape, and rawType keeps the number Fluxer sent or null when Fluxer omitted type. The common optional fields of text,
 * voice and link channels stay readable, so the channel remains usable without a type-specific shape. A later SDK
 * version that knows a numeric type returns the matching shape instead
 *
 * @category Channels
 */
export interface GuildUnknownChannel
    extends
        GuildChannelBase,
        Omit<GuildTextChannelBase, "type" | "defaultAutoArchiveMinutes" | "defaultThreadRateLimitPerUser">,
        Omit<GuildVoiceChannel, "type">,
        Omit<GuildLinkChannel, "type"> {
    /** Always "unknown" */
    readonly type: "unknown"
    /** Numeric channel type Fluxer sent outside the known ChannelType constants, or null when Fluxer omitted type on a synthesized CHANNEL_DELETE dispatch after the session lost ViewChannel */
    readonly rawType: number | null
}

/** Settings and identity of a community channel returned by a read or gateway event, as one shape per channel type.
 * Compare `type` with ChannelType constants to narrow to exactly one shape, such as `channel.type === ChannelType.Voice`
 * before reading `bitrate`. Threads, forum channels and media channels have their own shapes, and isThreadChannel
 * selects every thread type at once. A type this SDK version does not know, or a synthesized deletion without a type,
 * is a GuildUnknownChannel with type "unknown", its Fluxer number or null in rawType and the common optional text, voice
 * and link fields, so a switch on type
 * that also handles "unknown" is exhaustive. The object is frozen and does not update when the channel changes.
 * Optional fields may be unavailable rather than set to their creation defaults. This excludes private conversations,
 * which use DirectMessageChannel
 *
 * @category Channels
 */
export type GuildChannel =
    | GuildTextChannel
    | GuildAnnouncementChannel
    | GuildVoiceChannel
    | GuildStageChannel
    | GuildCategoryChannel
    | GuildAnnouncementThreadChannel
    | GuildPublicThreadChannel
    | GuildPrivateThreadChannel
    | GuildForumChannel
    | GuildMediaChannel
    | GuildLinkChannel
    | GuildUnknownChannel

/** Settings shared by new text, announcement, voice, category and link channels.
 * Supply the matching ChannelCreate type. Fluxer decides which settings apply to that channel type and
 * enforces permissions. Omitted permissionOverwrites inherit from the parent category, while [] requests none.
 * Unknown input keys fail locally. The encoded request body must fit within 15,029,592 bytes, Fluxer's default body limit
 *
 * @category Channels
 */
export interface ChannelCreateBase {
    /** Channel name. Raw input may contain at most 10,000 UTF-16 code units. For validation, Fluxer's general-name
     * rules remove U+000C and U+202E, trim surrounding whitespace, strip provider-defined invisible characters,
     * normalize whitespace and collapse its runs, then require 1–100 UTF-16 code units. The SDK sends the original
     * string without lowercasing or hyphenating it
     */
    readonly name: string
    /** Description shown for the channel, 1–1,024 UTF-16 code units after U+000C and U+202E removal and
     * surrounding-whitespace trimming, or null or an empty string for none, as Fluxer reads an empty string as null
     * here. The original string is sent unchanged
     */
    readonly topic?: string | null
    /** Link-channel URL, or null or an empty string for none. After Fluxer's normalization it must hold 1–2,048 UTF-16
     * code units, start with http:// or https:// and carry no credentials, and its host must be an IP address or a domain
     * name with a top-level domain, such as example.com, not localhost, as hosted Fluxer requires. A client for a custom
     * instance skips only the top-level domain rule locally and leaves it to that server. The original string is sent
     * unchanged. The SDK does not open or fetch the URL
     */
    readonly url?: string | null
    /** Parent category, with null, an empty string or omission creating a top-level channel */
    readonly parentId?: string | null
    /** Voice audio bitrate in bits per second, integer 8,000–384,000 or null, default 64,000 for voice channels.
     * Fluxer clamps the requested value to the community's enabled bitrate tier. Read the returned channel for the applied value
     */
    readonly bitrate?: number | null
    /** Maximum voice users from 0 through 99, with 0 unlimited and the voice default */
    readonly userLimit?: number | null
    /** Voice connections per user from 1 through 100, default 5 for voice channels */
    readonly voiceConnectionLimit?: number | null
    /** Explicit overrides, omitted to inherit a parent category and [] to create no overrides. Fluxer takes at most
     * 10,000, and a longer list fails before sending
     */
    readonly permissionOverwrites?: readonly PermissionOverwrite[]
    /** Adult-content setting using Fluxer's older NSFW field. True marks the channel adult-only, while false inherits
     * the parent category or community setting like omission. Use nsfwOverride false to mark it not adult-only.
     * When both are present, nsfwOverride wins
     */
    readonly nsfw?: boolean
    /** Explicit adult-content override, with null inheriting */
    readonly nsfwOverride?: boolean | null
    /** 0 inherits the content-warning level, 1 requests a channel content warning */
    readonly contentWarningLevel?: number
    /** Warning shown before viewing content, with 0–200 raw UTF-16 code units and null inheriting. Fluxer stores an
     * empty or blank text as null, so it inherits too. No text normalization is applied before validation
     */
    readonly contentWarningText?: string | null
    /** Delay between a user's messages in seconds, integer 0–21,600 or null. Zero disables slowmode */
    readonly rateLimitPerUser?: number | null
}

/**
 * Default settings for the threads that start inside a text, announcement, forum or media channel.
 * Where threads are not active for a community (GuildListSummary.threadsActive is false), Fluxer ignores both settings
 * on a text or announcement channel
 *
 * @category Channels
 */
export interface ThreadParentDefaults {
    /** Auto-archive period in minutes that the channel stores for its threads: One of the ThreadAutoArchiveMinutes values,
     * or null to clear it. Fluxer stores the value but does not apply it to a new thread, which uses
     * ThreadAutoArchiveMinutes.ThreeDays unless its creation sets another period.
     * Fluxer names it default_auto_archive_duration
     */
    readonly defaultAutoArchiveMinutes?: number | null
    /** Slowmode delay in seconds that a new thread in this channel copies when its creation sets none, an integer
     * from 0 through 21,600, or null to clear it
     */
    readonly defaultThreadRateLimitPerUser?: number | null
}

/**
 * Creates a text channel
 *
 * @category Channels
 */
export interface TextChannelCreate extends ChannelCreateBase, ThreadParentDefaults {
    /** Text channel type */
    readonly type: typeof ChannelType.Text
}

/**
 * Creates an announcement channel with the same settings as a text channel
 *
 * @category Channels
 */
export interface AnnouncementChannelCreate extends ChannelCreateBase, ThreadParentDefaults {
    /** Announcement channel type */
    readonly type: typeof ChannelType.Announcement
}

/**
 * Creates a voice channel
 *
 * @category Channels
 */
export interface VoiceChannelCreate extends ChannelCreateBase {
    /** Voice channel type */
    readonly type: typeof ChannelType.Voice
}

/**
 * Creates a stage channel where speakers talk and an audience listens
 *
 * @category Channels
 */
export interface StageChannelCreate extends ChannelCreateBase {
    /** Stage channel type */
    readonly type: typeof ChannelType.Stage
    /** Stage audio bitrate in bits per second, integer 8,000–64,000 or null, default 64,000, never raised by community features */
    readonly bitrate?: number | null
    /** Maximum stage participants from 0 through 10,000, or null, with 0 selecting the instance limit */
    readonly userLimit?: number | null
}

/**
 * Create a category to group community channels
 *
 * @category Channels
 */
export interface CategoryChannelCreate extends ChannelCreateBase {
    /** Category channel type */
    readonly type: typeof ChannelType.Category
}

/**
 * Create a community channel that points readers to a URL
 *
 * @category Channels
 */
export interface LinkChannelCreate extends ChannelCreateBase {
    /** Link channel type */
    readonly type: typeof ChannelType.Link
    /** Required destination URL for the link channel. After Fluxer's normalization it must hold 1–2,048 UTF-16 code
     * units, start with http:// or https:// and carry no credentials, and its host must be an IP address or a domain
     * name with a top-level domain, such as example.com, not localhost, as hosted Fluxer requires. A client for a custom
     * instance skips only the top-level domain rule locally and leaves it to that server. The original string is sent
     * unchanged. The SDK does not open or fetch the URL
     */
    readonly url: string
}

/** Settings of one tag that posts in a forum or media channel can carry.
 * Fluxer rejects a name that another tag of the channel already uses. A received ForumTag is also valid input
 *
 * @category Channels
 */
export interface ForumTagInput {
    /** Decimal ID of an existing tag, which only an entry of a channel edit's availableTags uses: The entry keeps
     * that tag and replaces its settings, while an entry without an ID adds a tag. Fluxer rejects an ID that the
     * channel does not have, and an ID that appears twice in the list.
     * A new channel has no tags, so its availableTags fail locally with an ID. The single-tag operations never send
     * an ID, so createForumTag ignores one, and editForumTag fails locally unless it equals the tagId argument
     */
    readonly id?: string
    /** Tag name, 1–50 UTF-16 code units after U+000C and U+202E removal and surrounding-whitespace trimming.
     * The original string is sent unchanged
     */
    readonly name: string
    /** Whether only members who can manage threads may apply or remove the tag. Omission means false */
    readonly moderated?: boolean
    /** Decimal ID of a custom emoji of this community, or null or an empty string for none. Fluxer rejects an emoji
     * that the community does not have. Set at most one of emojiId and emojiName
     */
    readonly emojiId?: string | null
    /** A single Unicode emoji, or null or an empty string for none, up to 64 UTF-16 code units. Fluxer rejects other
     * text. Set at most one of emojiId and emojiName
     */
    readonly emojiName?: string | null
}

/** The reaction that clients show on each post of a forum or media channel.
 * Set at most one of emojiId and emojiName. A received ForumDefaultReaction is also valid input.
 * Fluxer reads an empty string as null here, and an input whose values are all null or empty, or an empty object, as
 * null for the whole field, which clears the default reaction
 *
 * @category Channels
 */
export interface ForumDefaultReactionInput {
    /** Decimal ID of a custom emoji of this community, or null or an empty string. Fluxer rejects an emoji that the
     * community does not have
     */
    readonly emojiId?: string | null
    /** A single Unicode emoji, or null or an empty string, up to 64 UTF-16 code units. Fluxer rejects other text */
    readonly emojiName?: string | null
}

/**
 * Settings shared by new forum and media channels. Supply ForumChannelCreate or MediaChannelCreate.
 * The tags, default reaction, sort order, tag setting and flags are the same as the matching ChannelEdit fields.
 * Fluxer rejects creating a forum or media channel in a community where threads are not active
 * (GuildListSummary.threadsActive is false)
 *
 * @category Channels
 */
export interface ForumChannelCreateBase extends ChannelCreateBase, ThreadParentDefaults {
    /** Posting guidelines, 1–4,096 UTF-16 code units after U+000C and U+202E removal and surrounding-whitespace
     * trimming, or null or an empty string for none. The original string is sent unchanged
     */
    readonly topic?: string | null
    /** Tags that posts can carry, at most 20. Fluxer rejects two tags with the same name. Omission creates none */
    readonly availableTags?: readonly ForumTagInput[]
    /** Reaction that clients show on each post, or null for none */
    readonly defaultReactionEmoji?: ForumDefaultReactionInput | null
    /** Default post order, a ForumSortOrder value, or null for none */
    readonly defaultSortOrder?: number | null
    /** How a post search matches several tags by default: "match_some" finds posts with any of them and
     * "match_all" only posts with all of them. Null and omission leave "match_some"
     */
    readonly defaultTagSetting?: "match_some" | "match_all" | null
    /** Channel flags. Supply ChannelFlags.RequireTag to make every new post carry a tag, which needs at least one tag
     * that is not moderated. On a media channel, add ChannelFlags.HideMediaDownloadOptions to hide the download options.
     * Any other bit fails locally
     */
    readonly flags?: number
}

/**
 * Creates a forum channel, which holds posts instead of messages
 *
 * @category Channels
 */
export interface ForumChannelCreate extends ForumChannelCreateBase {
    /** Forum channel type */
    readonly type: typeof ChannelType.Forum
    /** Default post layout, a ForumLayout value. Null sets ForumLayout.Default */
    readonly defaultForumLayout?: number | null
}

/**
 * Creates a media channel, a forum channel that can hide media download options. It has no layout setting
 *
 * @category Channels
 */
export interface MediaChannelCreate extends ForumChannelCreateBase {
    /** Media channel type */
    readonly type: typeof ChannelType.Media
}

/**
 * One supported community-channel creation request, with Fluxer positioning a new channel itself
 *
 * @category Channels
 */
export type ChannelCreate =
    | TextChannelCreate
    | AnnouncementChannelCreate
    | VoiceChannelCreate
    | StageChannelCreate
    | CategoryChannelCreate
    | LinkChannelCreate
    | ForumChannelCreate
    | MediaChannelCreate

/** Change an existing community channel's settings without replacing the channel.
 * Omitted fields stay unchanged. The permissionOverwrites list replaces the whole explicit list, so include entries that
 * must stay. Supply parentId to move a channel to another category or the top level, or use channels.reorder for bulk
 * moves and sibling positioning. Unknown keys and an empty patch fail locally.
 * Fluxer checks channel-type compatibility and permissions after local validation
 *
 * @category Channels
 */
export interface ChannelEdit {
    /** Convert between Text (0) and Announcement (5), alone or with other settings. Omission preserves the type.
     * Other values fail locally. Fluxer requires ManageChannels and rejects converting a text channel that receives
     * follows with CHANNEL_HAS_FOLLOWED_CHANNELS. Converting Announcement to Text queues asynchronous follower removal.
     * Fluxer emits a complete Channel Update with the new type, replacing any cached observation before handlers run.
     * The edit does not await that event or follower removal
     * @see https://github.com/fluxerapp/fluxer/blob/597116a0b4bf3a212789bdebe7f284babc33b445/fluxer_api/src/api/channel/services/channel_data/ChannelOperationsService.ts
     */
    readonly type?: typeof ChannelType.Text | typeof ChannelType.Announcement
    /** Channel name. Raw input may contain at most 10,000 UTF-16 code units. For validation, Fluxer's general-name
     * rules remove U+000C and U+202E, trim surrounding whitespace, strip provider-defined invisible characters,
     * normalize whitespace and collapse its runs, then require 1–100 UTF-16 code units. The SDK sends the original
     * string without lowercasing or hyphenating it. Fluxer reads an empty name as null and leaves the name unchanged
     */
    readonly name?: string
    /** Channel description, 1–1,024 UTF-16 code units after U+000C and U+202E removal and
     * surrounding-whitespace trimming, or null or an empty string to clear it, as Fluxer reads an empty string as null
     * here. A forum or media channel allows up to 4,096 code units, which Fluxer checks against the channel's type.
     * The original string is sent unchanged
     */
    readonly topic?: string | null
    /** Replacement URL for a link channel. Null and an empty string are rejected before dispatch, because Fluxer
     * requires a link channel to keep a URL. After Fluxer's normalization it must hold 1–2,048 UTF-16 code units,
     * start with http:// or https:// and carry no credentials, and its host must be an IP address or a domain name
     * with a top-level domain, such as example.com, not localhost, as hosted Fluxer requires. A client for a custom
     * instance skips only the top-level domain rule locally and leaves it to that server. The original string is sent
     * unchanged. No URL is fetched by this request
     */
    readonly url?: string
    /** Parent category ID, with null or an empty string moving the channel to the top level and omission keeping the current parent */
    readonly parentId?: string | null
    /** Voice or stage bitrate in bits per second, integer 8,000–384,000 (8,000–64,000 on stage channels), or null.
     * Fluxer clamps a voice channel's requested value to the community's enabled bitrate tier. Read the returned channel for the applied value
     */
    readonly bitrate?: number | null
    /** Maximum voice or stage participants, integer 0–10,000 (0–99 for voice channels and 0–10,000 for stage channels), or null. Zero selects unlimited voice users or the instance stage limit */
    readonly userLimit?: number | null
    /** Maximum simultaneous voice connections per user, integer 1–100, or null */
    readonly voiceConnectionLimit?: number | null
    /** Adult-content setting using Fluxer's older NSFW field. True marks the channel adult-only, while false and null
     * restore inheritance from the parent category or community. Use nsfwOverride false to mark it not adult-only.
     * When both are present, nsfwOverride wins
     */
    readonly nsfw?: boolean | null
    /** Permit members with SeeVotesOnAnonymousPolls to inspect anonymous votes on future polls only */
    readonly moderatorsSeeAnonymousVotes?: boolean
    /** Explicit adult-content override, with null inheriting */
    readonly nsfwOverride?: boolean | null
    /** 0 inherits the content-warning level, 1 requests a channel content warning */
    readonly contentWarningLevel?: number
    /** Warning text with 0–200 raw UTF-16 code units, with null inheriting. Fluxer stores an empty or blank text as
     * null, so it inherits too. No text normalization is applied before validation
     */
    readonly contentWarningText?: string | null
    /** Delay between a user's messages in seconds, integer 0–21,600, or null. Zero disables slowmode */
    readonly rateLimitPerUser?: number | null
    /** Replace all explicit overwrites, with [] clearing them and omission preserving them. Fluxer takes at most
     * 10,000, and a longer list fails before sending
     */
    readonly permissionOverwrites?: readonly PermissionOverwrite[]
    /** Voice region ID of 1–64 UTF-16 code units after U+000C and U+202E removal and surrounding-whitespace
     * trimming, with null or an empty string selecting automatic routing. The original string is sent unchanged
     */
    readonly rtcRegion?: string | null
    /** Whether peer-to-peer voice routing is enabled on a voice channel. Supported on channel edits only, matching
     * Fluxer's OpenAPI schema. Fluxer rejects this setting on stage channels with validation code
     * STAGE_CHANNEL_CANNOT_BE_PEER_TO_PEER. Fluxer names it rtc_p2p
     */
    readonly rtcP2p?: boolean
    /** Auto-archive period in minutes that a text, announcement, forum or media channel stores for its threads: One of
     * the ThreadAutoArchiveMinutes values, or null to clear it. Fluxer stores the value but does not apply it to a
     * new thread. Fluxer ignores it for another channel type, and on a text or announcement channel in a community
     * where threads are not active.
     * Fluxer names it default_auto_archive_duration
     */
    readonly defaultAutoArchiveMinutes?: number | null
    /** Slowmode delay in seconds that a new thread in a text, announcement, forum or media channel copies when its
     * creation sets none, an integer from 0 through 21,600, or null to clear it. Fluxer ignores it for another channel
     * type, and on a text or announcement channel in a community where threads are not active
     */
    readonly defaultThreadRateLimitPerUser?: number | null
    /** Replace the complete tag list of a forum or media channel, at most 20 tags. Fluxer rejects two tags with the
     * same name. Entries with an id keep that tag, entries without one add a tag, and a tag left out is deleted.
     * Use channels.createForumTag, editForumTag and deleteForumTag to change one tag without sending the list.
     * Fluxer ignores this setting for another channel type
     */
    readonly availableTags?: readonly ForumTagInput[]
    /** Reaction that clients show on each post of a forum or media channel, or null for none. Fluxer ignores it for
     * another channel type
     */
    readonly defaultReactionEmoji?: ForumDefaultReactionInput | null
    /** Default post order of a forum or media channel, a ForumSortOrder value, or null for none. Fluxer ignores it for
     * another channel type
     */
    readonly defaultSortOrder?: number | null
    /** Default post layout of a forum channel, a ForumLayout value. Null sets ForumLayout.Default. Fluxer ignores it
     * for a media channel and for another channel type
     */
    readonly defaultForumLayout?: number | null
    /** How a post search of a forum or media channel matches several tags by default: "match_some" finds posts with any
     * of them and "match_all" only posts with all of them. Null sets "match_some". Fluxer ignores it for another
     * channel type
     */
    readonly defaultTagSetting?: "match_some" | "match_all" | null
    /** Flags of a forum or media channel, replacing all of them: Include ChannelFlags.RequireTag to keep it required.
     * RequireTag needs at least one tag that is not moderated, and ChannelFlags.HideMediaDownloadOptions is valid on a
     * media channel only. Fluxer checks both against the channel, and any other bit fails locally.
     * Fluxer ignores this setting for another channel type
     */
    readonly flags?: number
}

/** Options for deleting a channel with channels.delete
 *
 * @category Channels
 */
export interface ChannelDeleteOptions extends AuditedRequestOptions {
    /** Whether to also schedule deletion of the authenticated account's messages in the channel */
    readonly deleteMessages?: boolean
}

/** Move or reorder one community channel with channels.reorder.
 * Channels left out of the request are not explicit targets. Fluxer applies entries in order, so the requested position
 * may not be the final position if another change happens at the same time
 *
 * @category Channels
 */
export interface ChannelPosition {
    /** Decimal channel ID */
    readonly id: string
    /** Nonnegative requested sibling position */
    readonly position?: number
    /** New parent category, with null or an empty string moving to the top level and omission preserving the parent */
    readonly parentId?: string | null
    /** Sibling directly preceding this channel, with null or an empty string placing it first */
    readonly precedingSiblingId?: string | null
    /** Copy destination overwrites only when moving into a new category, default false and no sync for the same parent */
    readonly syncPermissionsOnMove?: boolean
}

/**
 * Visible channel updates delivered together, not a complete community channel list
 *
 * @category Events and collectors
 */
export interface GuildChannelUpdateBulk {
    /** Decimal community ID */
    readonly guildId: string
    /** Frozen channel snapshots delivered in this dispatch */
    readonly channels: readonly GuildChannel[]
}

/** Subscribe a text channel to messages published from an announcement channel.
 * Fluxer validates the source, target and permissions without an SDK prefetch
 *
 * @category Channels
 */
export interface ChannelFollowInput {
    /** Decimal ID of the receiving community text channel, whose type must be ChannelType.Text */
    readonly targetChannelId: string
}

/** A confirmed announcement-channel follow, returned as a frozen value.
 * Delete webhookId through client.webhooks.delete to stop following
 *
 * @category Channels
 */
export interface FollowedChannel {
    /** Decimal ID of the followed announcement channel, not the receiving channel */
    readonly channelId: string
    /** Decimal ID of the channel-follower webhook created in the receiving channel */
    readonly webhookId: string
}

/** A frozen count of channels and communities following one announcement channel.
 * Fluxer can cache these counts for up to 60 seconds. They are not live subscriptions
 *
 * @category Channels
 */
export interface ChannelFollowerStats {
    /** Number of following channels */
    readonly channelCount: number
    /** Number of distinct communities containing following channels */
    readonly guildCount: number
}

/**
 * The channel or thread action named in an expected failure or SdkDefect
 *
 * @category Errors
 */
export type ChannelOperation =
    | "channels.get"
    | "channels.fetch"
    | "channels.getOrFetch"
    | "channels.fetchAll"
    | "channels.follow"
    | "channels.fetchFollowerStats"
    | "channels.create"
    | "channels.edit"
    | "channels.delete"
    | "channels.reorder"
    | "channels.setPermissionOverwrite"
    | "channels.removePermissionOverwrite"
    | "channels.createForumTag"
    | "channels.editForumTag"
    | "channels.deleteForumTag"
    | "threads.create"
    | "threads.createFromMessage"
    | "threads.createPost"
    | "threads.edit"
    | "threads.fetchActive"
    | "threads.fetchArchived"
    | "threads.search"
    | "threads.fetchPostData"
    | "threads.join"
    | "threads.leave"
    | "threads.addMember"
    | "threads.removeMember"
    | "threads.fetchMember"
    | "threads.fetchMembers"
    | "stages.create"
    | "stages.fetch"
    | "stages.edit"
    | "stages.delete"
    | "channels.sort"
    | "channels.groupByCategory"

/** Expected failure when reading or changing community channels, threads and forum tags.
 * Check reason to identify the failure. Check outcome before retrying a change because an uncertain write may have happened.
 * The error contains no token, private input value or server response body. The default API returns it in an Err.
 * The Effect API fails with it in its typed error channel.
 * A missing-permission rejection lists the permissions that the operation needs in details.requiredPermissions when
 * the SDK knows them, as ApiErrorDetail describes
 *
 * @category Errors
 */
export class ChannelOperationError extends FluxerlyError {
    /** Stable expected-failure discriminator */
    readonly _tag = "ChannelOperationError"
    /** Requested operation */
    readonly operation: ChannelOperation
    /** Failure category, described by {@link OperationReason} */
    readonly reason: OperationReason
    /** Whether the request may have reached Fluxer, described by {@link OperationOutcome} */
    readonly outcome: OperationOutcome
    /** HTTP status when available, otherwise null */
    readonly status: number | null
    /** Usable server-required retry wait in milliseconds, otherwise null */
    readonly retryAfterMs: number | null
    /** Safe classification of why Fluxer rejected the request, or null when the response could not be classified */
    readonly apiError: ApiErrorDetail | null
    /** Safe explanation of the locally invalid property, or null when no input problem could be identified */
    readonly inputValidation: InputValidationDetail | null
    /** Create the failure from its operation, reason and outcome, with optional status, retry wait, API detail, input detail and cause */
    constructor(options: OperationErrorOptions<ChannelOperation>) {
        const fields = operationErrorFields(options)
        super(operationErrorText("Channel", fields), operationErrorSettings("channel", fields, options.cause))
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
 * Native interruption is outside this union, with default API methods additionally returning CancelledError
 *
 * @category Errors
 */
export type ChannelOperationFailure = ChannelOperationError | ClientClosedError

/**
 * One category and its sorted child channels returned by groupChannelsByCategory, or the top-level and orphaned
 * uncategorized channels when `category` is null
 *
 * @category Channels
 */
export interface ChannelCategoryGroup {
    /** Owning category channel, or null for top-level channels and orphaned children whose parentId is not in the supplied list */
    readonly category: GuildCategoryChannel | null
    /** Channels in this group, sorted in canonical Fluxer `(position, BigInt(id))` order */
    readonly channels: readonly GuildChannel[]
}

const channelIdPattern = /^(?:0|[1-9][0-9]{0,18})$/
const maxChannelSnowflake = (1n << 63n) - 1n

function channelSortKey(
    value: unknown,
    operation: "channels.sort" | "channels.groupByCategory",
): { readonly position: number; readonly id: bigint; readonly channel: GuildChannel } {
    if (typeof value !== "object" || value === null)
        throw new ChannelOperationError({
            operation,
            reason: "input",
            outcome: "notDispatched",
            inputValidation: { path: "channels[]", constraint: "type", explanation: "Each channel must be an object" },
        })
    const candidate = value as { readonly id?: unknown; readonly position?: unknown }
    const rawId = typeof candidate.id === "string" ? candidate.id.trim() : undefined
    if (rawId === undefined || !channelIdPattern.test(rawId))
        throw new ChannelOperationError({
            operation,
            reason: "input",
            outcome: "notDispatched",
            inputValidation: {
                path: "channels[].id",
                constraint: "format",
                explanation:
                    "Channel IDs must be decimal strings, because JavaScript numbers cannot hold Fluxer IDs exactly",
            },
        })
    const id = BigInt(rawId)
    if (id > maxChannelSnowflake)
        throw new ChannelOperationError({
            operation,
            reason: "input",
            outcome: "notDispatched",
            inputValidation: {
                path: "channels[].id",
                constraint: "format",
                explanation: "Channel IDs must be decimal strings from 0 through 9,223,372,036,854,775,807",
            },
        })
    const rawPosition = candidate.position
    if (
        rawPosition !== undefined &&
        (typeof rawPosition !== "number" ||
            !Number.isInteger(rawPosition) ||
            rawPosition < -2_147_483_648 ||
            rawPosition > 2_147_483_647)
    )
        throw new ChannelOperationError({
            operation,
            reason: "input",
            outcome: "notDispatched",
            inputValidation: {
                path: "channels[].position",
                constraint: "range",
                explanation: "Channel position must be omitted or a signed 32-bit integer",
            },
        })
    return { position: rawPosition ?? 0, id, channel: value as GuildChannel }
}

function compareChannelSortKeys(
    left: { readonly position: number; readonly id: bigint },
    right: { readonly position: number; readonly id: bigint },
): number {
    if (left.position !== right.position) return left.position - right.position
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
}

/**
 * Return a new frozen array of community channels sorted in canonical Fluxer order: Ascending `position` (defaulting
 * omitted positions to 0), with ties broken by ascending numeric `BigInt(id)`.
 * The input array is not mutated.
 * Throws ChannelOperationError channels.sort/input when channels is not an array or contains a malformed channel
 *
 * @category Channels
 */
export function sortChannels<T extends GuildChannel>(channels: readonly T[]): readonly T[] {
    if (!Array.isArray(channels))
        throw new ChannelOperationError({
            operation: "channels.sort",
            reason: "input",
            outcome: "notDispatched",
            inputValidation: { path: "channels", constraint: "type", explanation: "Channels must be an array" },
        })
    const keyed = channels.map((item) => channelSortKey(item, "channels.sort"))
    keyed.sort(compareChannelSortKeys)
    return Object.freeze(keyed.map((item) => item.channel as T))
}

/**
 * Group community channels by their parent category in canonical Fluxer `(position, BigInt(id))` order.
 * Top-level channels with no `parentId` and orphaned children whose `parentId` does not match any supplied category are
 * placed first in a group with `category: null` when any exist, followed by each category in sorted order with its own
 * sorted children (including empty categories).
 * Throws ChannelOperationError channels.groupByCategory/input when channels is not an array or contains a malformed
 * channel
 *
 * @category Channels
 */
export function groupChannelsByCategory(channels: readonly GuildChannel[]): readonly ChannelCategoryGroup[] {
    if (!Array.isArray(channels))
        throw new ChannelOperationError({
            operation: "channels.groupByCategory",
            reason: "input",
            outcome: "notDispatched",
            inputValidation: { path: "channels", constraint: "type", explanation: "Channels must be an array" },
        })
    const keyed = channels.map((item) => channelSortKey(item, "channels.groupByCategory"))
    const categories: { readonly position: number; readonly id: bigint; readonly channel: GuildCategoryChannel }[] = []
    const categoryBuckets = new Map<
        string,
        { readonly position: number; readonly id: bigint; readonly channel: GuildChannel }[]
    >()
    for (const item of keyed) {
        if (item.channel.type === ChannelType.Category) {
            const category = item.channel as GuildCategoryChannel
            categories.push({ position: item.position, id: item.id, channel: category })
            if (!categoryBuckets.has(category.id)) categoryBuckets.set(category.id, [])
        }
    }
    const uncategorized: { readonly position: number; readonly id: bigint; readonly channel: GuildChannel }[] = []
    for (const item of keyed) {
        if (item.channel.type === ChannelType.Category) continue
        const parentId =
            "parentId" in item.channel && typeof item.channel.parentId === "string" ? item.channel.parentId : undefined
        const bucket = parentId !== undefined ? categoryBuckets.get(parentId) : undefined
        if (bucket !== undefined) bucket.push(item)
        else uncategorized.push(item)
    }
    const groups: ChannelCategoryGroup[] = []
    if (uncategorized.length > 0) {
        uncategorized.sort(compareChannelSortKeys)
        groups.push(
            Object.freeze({
                category: null,
                channels: Object.freeze(uncategorized.map((item) => item.channel)),
            }),
        )
    }
    categories.sort(compareChannelSortKeys)
    const emittedCategories = new Set<string>()
    for (const entry of categories) {
        if (emittedCategories.has(entry.channel.id)) continue
        emittedCategories.add(entry.channel.id)
        const bucket = categoryBuckets.get(entry.channel.id) ?? []
        bucket.sort(compareChannelSortKeys)
        groups.push(
            Object.freeze({
                category: entry.channel,
                channels: Object.freeze(bucket.map((item) => item.channel)),
            }),
        )
    }
    return Object.freeze(groups)
}
