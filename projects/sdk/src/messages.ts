import type { RequestOptions } from "./client.js"
import type { Embed, EmbedInput } from "./embeds.js"
import type { EmbedBuilder } from "./builders.js"
import type { Attachment, AttachmentInput, AttachmentReference } from "./attachments.js"
import type { GuildThreadChannel } from "./channels.js"
import type { DeletedMessageMember, GuildMember } from "./guilds.js"

/** Identify a message by its channel ID and message ID.
 * Pass this plain object to message operations without fetching the message first.
 * The SDK captures and validates both IDs once when an operation starts.
 * It holds no client and makes no request by itself
 *
 * @category Messages
 */
export interface MessageReference {
    /** Message ID as a decimal string. Keep it as a string to avoid losing integer precision */
    readonly id: string
    /** Channel ID as a decimal string, identifying where to send the operation */
    readonly channelId: string
}

/** A public community snapshot identifying where a published copy or follow notice originated.
 * This is not a complete Guild and never populates the client's community cache
 *
 * @category Messages
 */
export interface CrosspostSourceGuild {
    /** Decimal source community ID */
    readonly id: string
    /** Source community name */
    readonly name: string
    /** Public discovery description, with null meaning unavailable */
    readonly description: string | null
    /** Provider-supplied public badge features, currently VERIFIED, PARTNERED and DISCOVERABLE. Unknown strings are preserved */
    readonly features: readonly string[]
    /** Approximate member count, with null meaning unavailable rather than zero */
    readonly approximateMemberCount: number | null
    /** Approximate online-member count, with null meaning unavailable rather than zero */
    readonly approximatePresenceCount: number | null
    /** Whether the source community is discoverable */
    readonly discoverable: boolean
    /** Source icon hash, with null meaning no icon and omission meaning unavailable */
    readonly icon?: string | null
    /** Source banner hash, with null meaning no banner and omission meaning unavailable */
    readonly banner?: string | null
    /** Decimal IDs of the source community's custom badges, when Fluxer supplies them. Read their names and images with
     * client.instance.fetchBadges
     */
    readonly badgeIds?: readonly string[]
}

/** Frozen source metadata for a published message copy or a channel-follow notice.
 * It describes the source community without fetching the original message or retaining a Guild snapshot
 *
 * @category Messages
 */
export interface CrosspostSource {
    /** Frozen public source community snapshot */
    readonly guild: CrosspostSourceGuild
}

/** Message data returned by a request or delivered through messageCreate and messageUpdate.
 * This object and its nested data cannot be changed. They record what Fluxer returned at that time, not a live message with methods.
 * Later edits, deletions and reaction changes do not update it.
 * If an optional field is missing, Fluxer did not supply it. Do not read that as false or empty.
 * A field whose type includes null holds null when Fluxer sent null. The embeds, attachments and stickers arrays are
 * always present, and empty when Fluxer sent null or nothing. Inside an attachment or embed, a member Fluxer sent as
 * null is left out, as if Fluxer had not sent it.
 * References and mentioned accounts are included only as supplied, without extra fetches.
 * Clients configured with messageFields return SelectedMessage instead of the complete Message shape
 * @example
 * ```ts
 * import type { Message } from "@neontechspace/fluxerly"
 * export function messageMetadataExample(message: Message) {
 *     const forwardedFrom = message.messageReference?.type === 1 ? message.messageReference.channelId : undefined
 *     const totals = message.reactions?.map(({ emoji, count }) => `${emoji.name}: ${count}`) ?? []
 *     return { createdAt: message.createdAt, forwardedFrom, totals }
 * }
 * ```
 *
 * @category Messages
 */
export interface Message extends MessageReference {
    /** Correlation nonce returned by Fluxer, null when explicitly reported, or absent when not supplied */
    readonly nonce?: string | null
    /** Webhook that sent this message, when Fluxer supplied its ID. A missing or null response value omits this field */
    readonly webhookId?: string
    /** Pin status at observation time. Absence means unknown, not unpinned */
    readonly pinned?: boolean
    /** Whether the message was sent as text-to-speech. Absence means unknown, not false.
     * Fluxer does not store this value, so it is meaningful only on the message returned by a send and on messageCreate events.
     * Every other read, including fetches, history pages and later message events, reports false.
     * In a community, Fluxer creates a normal message and reports false when the sender lacks the Send TTS Messages permission
     */
    readonly tts?: boolean
    /** Creation timestamp as an ISO 8601 string with a timezone, when supplied. Fluxer names it timestamp */
    readonly createdAt?: string
    /** Latest edit timestamp as an ISO 8601 string with a timezone. Null means no edit was reported, absence means unknown.
     * Fluxer names it edited_timestamp
     */
    readonly editedAt?: string | null
    /** Fluxer's integer message type, when supplied, such as MessageType.Reply. Values added by Fluxer in the future are retained */
    readonly type?: number
    /** Fluxer's integer flag set, when supplied. Unrecognized bits are retained, and absence does not mean zero */
    readonly flags?: number
    /** Community containing the message, when supplied. Absence alone does not establish that the channel is private */
    readonly guildId?: string
    /** Whether Fluxer reports an @everyone or @here mention. Absence means unknown. Fluxer names it mention_everyone */
    readonly mentionedEveryone?: boolean
    /**
     * Whether Fluxer reported a here mention on a messageCreate event. Fluxer sends the flag only as true, so absence
     * means it reported none rather than false.
     * Gateway messageCreate events only: REST reads and messageUpdate events never carry it. It is delivered on the
     * event only and is not kept in the message cache, whose copy of the message omits it.
     * Fluxer names it mention_here
     */
    readonly mentionedHere?: boolean
    /**
     * Fluxer's numeric type of the channel the message was sent in, such as ChannelType.Text. A direct message reports 1
     * and a group direct message 3, which ChannelType does not name. Values added by Fluxer in the future are retained,
     * so do not assume a closed set. Absent when Fluxer supplied none, and reading it performs no request.
     * Gateway messageCreate events only: REST reads and messageUpdate events never carry it. It is delivered on the
     * event only and is not kept in the message cache, whose copy of the message omits it
     */
    readonly channelType?: number
    /**
     * The nicknames of a group direct message, keyed by decimal user ID, as Fluxer attached them to a messageCreate event.
     * It is frozen, and an ID without an entry has no nickname there. Fluxer omits it for every other channel and when the
     * group has no nicknames, so absence does not mean the channel is not a group direct message.
     * Gateway messageCreate events only: REST reads and messageUpdate events never carry it. It is delivered on the
     * event only and is not kept in the message cache, whose copy of the message omits it.
     * Fluxer names it nicks
     */
    readonly nicknames?: Readonly<Record<string, string>>
    /** Message text without trimming, possibly empty for a message containing only media */
    readonly content: string
    /** Received embeds in display order, or an empty array when none were supplied */
    readonly embeds: readonly Embed[]
    /** Attached file metadata in received order, or an empty array. File contents are not downloaded */
    readonly attachments: readonly Attachment[]
    /** Attached sticker metadata in received order, or an empty array. Sticker images are not downloaded */
    readonly stickers: readonly MessageSticker[]
    /** Mentioned accounts in received order. An empty array means no mentions were reported, absence means unknown */
    readonly mentions?: readonly MessageUser[]
    /** Accounts referenced by non-notifying text, embeds or forward snapshots.
     * These are separate from active mentions and never change notification behavior. Null, absence and an empty array
     * preserve the distinct values supplied by Fluxer.
     * Fluxer names it users
     */
    readonly referencedUsers?: readonly MessageUser[] | null
    /** Mentioned role IDs in received order. An empty array means none were reported, absence means unknown.
     * Fluxer names it mention_roles
     */
    readonly mentionRoleIds?: readonly string[]
    /** Channel mentions supplied with the message. Null and absence preserve distinct response values */
    readonly mentionChannels?: readonly MessageChannelMention[] | null
    /** Reaction counts at observation time, not a list of users or counts that update after delivery */
    readonly reactions?: readonly MessageReactionSummary[] | null
    /** Poll as observed on this message. Vote events do not rewrite cached snapshots */
    readonly poll?: MessagePoll | null
    /** Bookmark status when Fluxer supplies it. Bot requests generally omit this field */
    readonly saved?: boolean
    /** Received context for a reply, forward, published copy or channel-follow notice, when supplied.
     * A channel-follow notice can identify only a source channel, without a message ID. Reading this field performs no request
     */
    readonly messageReference?: MessageContextReference | null
    /** Copies captured when Fluxer created a forward. They contain no source ID and do not follow later source edits */
    readonly messageSnapshots?: readonly MessageSnapshot[] | null
    /** Custom emoji IDs that Fluxer classified as explicit. An empty array is known empty and absence is unknown */
    readonly nsfwEmojiIds?: readonly string[]
    /** Resolved reply snapshot. Null means the target was missing and absence means no resolution was supplied.
     * Fluxer omits a second referencedMessage from this snapshot, so reply nesting is bounded to one level.
     * Reading this field performs no request
     */
    readonly referencedMessage?: ReferencedMessage | null
    /** The thread started from this message, as observed when Fluxer supplied the message. Fluxer includes it only
     * while the thread exists, on a message with MessageFlags.HasThread. Reading this field performs no request
     */
    readonly thread?: GuildThreadChannel
    /** Call summary attached to a call system message, null when explicitly absent, or omitted when Fluxer supplied none */
    readonly call?: MessageCall | null
    /**
     * The author's community membership as Fluxer attached it to a messageCreate or messageUpdate event, read from the
     * community's current state at dispatch time. It is a frozen observation completed with the author's username and bot
     * flag, with the community taken from guildId.
     * Gateway events only: REST reads never carry it. It is also omitted for direct messages, webhook messages and authors
     * who left the community, and when the member Fluxer sent does not decode, which never costs the event itself.
     * It is delivered on the event only and is not kept in the message cache, whose copy of the message omits it, so a
     * later cache read never shows a stale member. The members cache holds the current one: With it enabled, the SDK
     * stores this member there whether or not messageFields selects it
     */
    readonly member?: GuildMember
    /** Partial account identity supplied as the author, without profile lookup or account methods.
     * Webhook and deleted-user authors remain partial MessageUser values and must not be treated as complete User objects
     */
    readonly author: MessageUser
}

/** Message fields available even when messageFields is an empty array.
 * IDs, text, author and type remain available for message operations, commands and collectors.
 * Prefix commands read the type to run only for messages a person typed.
 * The type and guildId are retained when supplied, but remain optional
 *
 * @category Messages
 */
export type MessageCore = Pick<Message, "id" | "channelId" | "content" | "author" | "type" | "guildId">

/** Name of a Message property accepted by the client's messageFields option.
 * Selecting a MessageCore property, which is always kept, does not change the result.
 * The member field appears only on messageCreate and messageUpdate events, as Message.member describes. The
 * mentionedHere, channelType and nicknames fields appear only on messageCreate events, as their own comments describe
 *
 * @category Messages
 */
export type MessageField = keyof Message

/** Message property names to retain in this client's request results, events, cache and collectors.
 * Omit messageFields to keep the full Message shape, or use [] to keep only MessageCore.
 * The client copies the list at creation, so later edits to the supplied array do not change its selection.
 * A selected property includes its complete nested value, including media metadata inside messageSnapshots.
 * Excluded data is still validated when received, so selection does not hide malformed responses
 *
 * @category Messages
 */
export type MessageFields = readonly MessageField[]

/** Type of message returned for a client's messageFields selection.
 * With no selection, this is Message. With a fixed list, it includes MessageCore and the named properties.
 * Properties optional in Message remain optional, even when selected.
 * If the list is built dynamically, TypeScript cannot know which fields it contains, so selectable fields remain optional.
 * Alternative fixed lists produce alternative message shapes, not a shape promising properties from both lists
 *
 * @category Messages
 */
export type SelectedMessage<F extends MessageFields | undefined = undefined> = F extends undefined
    ? Message
    : F extends MessageFields
      ? number extends F["length"]
          ? MessageCore & Partial<Pick<Message, F[number]>>
          : Pick<Message, keyof MessageCore | F[number]>
      : never

/** Partial account identity embedded in a message response.
 * This deeply frozen observation can describe an author, active mention or non-notifying referenced account.
 * It is not a complete User, community member or live cached object. Optional fields remain absent when Fluxer omitted
 * them, including for webhook and deleted-user placeholders. The mentionFlags value is descriptive only and never
 * enables a notification or overrides AllowedMentions
 *
 * @category Messages
 */
export interface MessageUser {
    /** Account or webhook identity as a decimal string */
    readonly id: string
    /** Username or webhook name at observation time */
    readonly username: string
    /** True when Fluxer marked the identity as a bot, otherwise false. Fluxer names it bot */
    readonly isBot: boolean
    /** Provider discriminator when supplied */
    readonly discriminator?: string
    /** Account-wide display name, null when explicitly unset. Fluxer names it global_name */
    readonly displayName?: string | null
    /** Avatar asset hash, null when explicitly absent */
    readonly avatar?: string | null
    /** Dominant avatar color, null when explicitly absent */
    readonly avatarColor?: number | null
    /** Whether Fluxer marked this as an official system account. Fluxer names it system */
    readonly isSystem?: boolean
    /** Public account flags when supplied. Unrecognized 32-bit values are retained */
    readonly flags?: number
    /** Account-wide reply mention preference: 0 for none, 1 to prefer a mention, 2 to prefer no mention.
     * Values 5 and 6 have the same preferences as 1 and 2 without a warning on override.
     * Absent when Fluxer omits it or sends a value this SDK version does not know, so a new preference never fails the
     * read. This is displayable context only. Sending and replying continue to use explicit AllowedMentions
     */
    readonly mentionFlags?: 0 | 1 | 2 | 5 | 6
}

/** One resolved reply supplied inline with a message.
 * This is a frozen Message snapshot without another resolved reply or member, keeping nesting finite and avoiding hidden fetches
 *
 * @category Messages
 */
export type ReferencedMessage = Omit<
    Message,
    "referencedMessage" | "member" | "mentionedHere" | "channelType" | "nicknames"
>

/** Channel identity supplied in message or forward-snapshot mention data.
 * It contains only an ID, name and type, not cached channel settings or a decision that the bot may access it
 *
 * @category Messages
 */
export interface MessageChannelMention {
    /** Mentioned channel ID as a decimal string */
    readonly id: string
    /** Channel name captured with the mention */
    readonly name: string
    /** Fluxer's numeric channel type. Unrecognized future values are retained */
    readonly type: number
}

/** Emoji information supplied beside a message's reaction count.
 * Fluxer always sends id (null for Unicode emoji). Optional values still preserve both null and absence when older or
 * custom instances distinguish them
 *
 * @category Messages
 */
export interface MessageReactionEmoji {
    /** Literal Unicode emoji text or the custom emoji's name */
    readonly name: string
    /** Custom emoji ID, or null for an explicitly identified Unicode emoji. Fluxer always sends this field. Absence means an older or custom instance omitted it */
    readonly id?: string | null
    /** Animation flag when supplied, retaining null separately from absence */
    readonly animated?: boolean | null
}

/** Count of reactions using one emoji when Fluxer supplied this message.
 * Fluxer always sends me and emoji.id. This is not a user list or a count that updates after delivery
 *
 * @category Messages
 */
export interface MessageReactionSummary {
    /** Emoji to which this count belongs */
    readonly emoji: MessageReactionEmoji
    /** Nonnegative reaction count reported at observation time */
    readonly count: number
    /** Whether the observing bot had reacted. Fluxer always sends this field. Null and absence still preserve distinct values from older or custom instances */
    readonly me?: boolean | null
}

/** Call summary attached to a call system message
 *
 * @category Messages
 */
export interface MessageCall {
    /** Decimal user IDs of accounts that participated in the call */
    readonly participants: readonly string[]
    /** ISO 8601 timestamp when the call ended, or null while ongoing or unspecified. Fluxer names it ended_timestamp */
    readonly endedAt: string | null
}

/** Known numeric values of MessageContextReference.type
 *
 * @category Messages
 */
export const MessageReferenceTypes: Readonly<{
    /** Default reference such as a reply, crosspost or follow notice */
    Default: 0
    /** Forwarded message reference */
    Forward: 1
}> = /* @__PURE__ */ Object.freeze({
    Default: 0,
    Forward: 1,
})

/** One known reference kind from MessageReferenceTypes
 *
 * @category Messages
 */
export type MessageReferenceType = (typeof MessageReferenceTypes)[keyof typeof MessageReferenceTypes]

/** Received source context for a reply, forward, published copy or channel-follow notice.
 * A channel-follow notice identifies the followed announcement channel without a source message ID.
 * Type 0 is a default reference and type 1 is a forward. The containing message's type and flags distinguish
 * replies, published copies and channel-follow notices. Future numeric reference types are retained
 *
 * Check that id is present before constructing a MessageReference for a fetch, reply or other message operation.
 * Reading this context performs no request and does not establish access to the source
 *
 * @category Messages
 */
export interface MessageContextReference {
    /** Source channel ID as a decimal string, required even when no source message is identified */
    readonly channelId: string
    /** Source message ID as a decimal string. A missing or null response value omits this field.
     * Fluxer names it message_id
     */
    readonly id?: string
    /** Source community ID, or null when Fluxer explicitly supplied no community. Absence means unknown */
    readonly guildId?: string | null
    /** Reference kind, when supplied. A partial gateway observation can omit it */
    readonly type?: number
}

/** Copy of source content captured by Fluxer when a message was forwarded.
 * The snapshot is deeply frozen and contains no source message or author ID.
 * Later source edits and deletions do not change this copy. Optional null and absent values remain distinct
 *
 * @category Messages
 */
export interface MessageSnapshot {
    /** Source text at capture time, including null when explicitly supplied */
    readonly content?: string | null
    /** Source message creation time as an ISO 8601 string with a timezone. Fluxer names it timestamp */
    readonly createdAt: string
    /** Source edit time at capture, as an ISO 8601 string, or null when explicitly supplied.
     * Fluxer names it edited_timestamp
     */
    readonly editedAt?: string | null
    /** Account IDs mentioned in the source, not account objects. No account lookup is performed.
     * Fluxer names it mentions
     */
    readonly mentionUserIds?: readonly string[] | null
    /** Role IDs mentioned in the source at capture time. Fluxer names it mention_roles */
    readonly mentionRoleIds?: readonly string[] | null
    /** Source channel mentions in captured display order */
    readonly mentionChannels?: readonly MessageChannelMention[] | null
    /** Source embed copies in captured display order */
    readonly embeds?: readonly Embed[] | null
    /** Copied attachment metadata in display order, without downloading file contents */
    readonly attachments?: readonly Attachment[] | null
    /** Source sticker metadata in captured display order, without downloading images */
    readonly stickers?: readonly MessageSticker[] | null
    /** Fluxer's integer source message type at capture, retaining unrecognized future values */
    readonly type: number
    /** Source flag set at capture, retaining unrecognized bits */
    readonly flags: number
}

/** Sticker metadata supplied with a message or forward snapshot.
 * This frozen observation is not the editable community sticker resource
 *
 * @category Messages
 */
export interface MessageSticker {
    /** Sticker ID as a decimal string */
    readonly id: string
    /** Sticker name at observation time */
    readonly name: string
    /** Whether Fluxer identifies this sticker as animated */
    readonly animated: boolean
}

/** Notice identifying one deleted message, not its full contents or a recoverable copy.
 * The SDK does not fetch or reconstruct missing details from its cache
 *
 * @category Events and collectors
 */
export interface MessageDeletion extends MessageReference {
    /** Community ID when Fluxer supplies it. Omission means no community context was supplied, not a confirmed private channel.
     * No channel lookup or cache inference supplies this field
     */
    readonly guildId?: string
    /** Deleted text when supplied. Absence means unavailable, null is preserved, and "" means known empty text */
    readonly content?: string | null
    /** Deleted message's author ID, only when supplied by Fluxer */
    readonly authorId?: string
    /**
     * The author's community membership as Fluxer attached it to the deletion, read from the community's current state at
     * dispatch time. It is a frozen DeletedMessageMember, which has no username or bot flag because Fluxer removes the
     * member's user.
     * Omitted when Fluxer sent none, such as for a message without an author or whose author is no longer a member, and
     * when the member Fluxer sent does not decode or the deletion names no community or author. A member that does not
     * decode never costs the event itself. It is delivered on the event only and the member cache does not store it, so a
     * deletion never changes a cached member
     */
    readonly member?: DeletedMessageMember
}

/** Message IDs deleted together in one channel.
 * The frozen batch produces one messageDeleteBulk event, without additional messageDelete events
 *
 * @category Events and collectors
 */
export interface MessageBulkDeletion {
    /** Channel ID shared by the deleted messages */
    readonly channelId: string
    /** Community ID when Fluxer supplies it. Omission means no community context was supplied, not a confirmed private channel.
     * No channel lookup or cache inference supplies this field
     */
    readonly guildId?: string
    /** Deleted decimal message IDs in received order, not necessarily chronological or guaranteed to arrive exactly once */
    readonly ids: readonly string[]
}

/** Choose which existing mentions may notify users when sending or replying, and which mentions an edit stores.
 * All notification categories are disabled unless explicitly enabled. ID arrays are copied by index when the operation starts.
 * These settings allow notifications but do not add mention text or bypass Fluxer's permissions.
 * Whole categories combine freely, such as `{ users: "all", roles: "all" }`. Listed IDs combine only with other listed
 * IDs: Where Fluxer reads mentions, it refuses a nonempty list together with `everyone: true` or `"all"`, so that
 * combination fails with reason `input`, constraint `relationship` and path `allowedMentions`, before any request.
 * Fluxer reads the mention settings of channel and webhook edits, and of a send, reply or webhook send that has content or
 * replies to a message. Elsewhere, such as a send with only embeds or files, Fluxer ignores the combination, so it is sent
 *
 * @category Messages
 */
export interface AllowedMentions {
    /** Permit notifications for textual mentions of these account IDs, at most 100, or `"all"` for every user mentioned in
     * the text. Omit to permit none. Use a list when the text can contain mentions written by someone else
     */
    readonly users?: readonly string[] | "all"
    /** Permit notifications for textual mentions of these role IDs, at most 100, or `"all"` for every role mentioned in the
     * text. Omit to permit none. Fluxer's community permissions still apply
     */
    readonly roles?: readonly string[] | "all"
    /** Permit @everyone and @here notifications, default false. Combine it with `"all"` or empty lists, not with listed IDs */
    readonly everyone?: boolean
    /** Permit notification of the reply target's author, default false */
    readonly repliedUser?: boolean
}

/**
 * Pre-built AllowedMentions presets for message sends, replies and edits
 *
 * @category Messages
 */
export const AllowedMentions: Readonly<{
    /** Disable every mention notification category: No users, no roles, no everyone/here and no replied-user ping */
    readonly none: Readonly<{
        /** Empty user mention list */
        readonly users: readonly never[]
        /** Empty role mention list */
        readonly roles: readonly never[]
        /** Disables @everyone and @here notifications */
        readonly everyone: false
        /** Disables reply-target author notifications */
        readonly repliedUser: false
    }>
}> = /* @__PURE__ */ Object.freeze({
    none: /* @__PURE__ */ Object.freeze({
        users: /* @__PURE__ */ Object.freeze([]),
        roles: /* @__PURE__ */ Object.freeze([]),
        everyone: false,
        repliedUser: false,
    }),
})

/**
 * Frozen Fluxer message limits enforced by the SDK or Fluxer's default server rules.
 * Server-configurable limits such as `content`, `embeds` and `attachments` can be higher on some bots or instances
 *
 * @category Messages
 */
export const MessageLimits: Readonly<{
    /** Guaranteed minimum maximum content length for bots and webhooks (4,000 characters) */
    readonly content: 4_000
    /** Default maximum embeds per message */
    readonly embeds: 10
    /** Default maximum attachments per message */
    readonly attachments: 10
    /** Maximum sticker IDs per message */
    readonly stickers: 3
    /** Default maximum normalized poll question length in UTF-16 code units */
    readonly pollQuestion: 300
    /** Default maximum choices per poll */
    readonly pollAnswers: 10
    /** Default maximum normalized choice length in UTF-16 code units */
    readonly pollAnswer: 55
    /** Default maximum poll duration in whole hours */
    readonly pollDurationHours: 768
    /** Maximum user IDs in allowedMentions.users */
    readonly mentionUsers: 100
    /** Maximum role IDs in allowedMentions.roles */
    readonly mentionRoles: 100
    /** Maximum normalized UTF-16 code units in a string message nonce */
    readonly nonce: 32
    /** Maximum message IDs accepted by one bulkDelete call */
    readonly bulkDeleteMax: 100
    /** Maximum messages requested in one history page */
    readonly historyPageMax: 100
    /** Maximum attachment IDs selected in one message forward */
    readonly forwardAttachments: 10
    /** Maximum embed indices selected in one message forward */
    readonly forwardEmbeds: 10
    /** Maximum UTF-16 code units in an attachment filename */
    readonly attachmentFilename: 255
    /** Maximum normalized UTF-16 code units in an attachment title */
    readonly attachmentTitle: 1_024
    /** Maximum normalized UTF-16 code units in an attachment description */
    readonly attachmentDescription: 4_096
    /** Maximum normalized UTF-16 code units in a message voice-note waveform */
    readonly voiceWaveform: 4_096
    /** Maximum normalized UTF-16 code units in a webhook voice-note waveform */
    readonly webhookVoiceWaveform: 256
}> = /* @__PURE__ */ Object.freeze({
    content: 4_000,
    embeds: 10,
    attachments: 10,
    stickers: 3,
    pollQuestion: 300,
    pollAnswers: 10,
    pollAnswer: 55,
    pollDurationHours: 768,
    mentionUsers: 100,
    mentionRoles: 100,
    nonce: 32,
    bulkDeleteMax: 100,
    historyPageMax: 100,
    forwardAttachments: 10,
    forwardEmbeds: 10,
    attachmentFilename: 255,
    attachmentTitle: 1_024,
    attachmentDescription: 4_096,
    voiceWaveform: 4_096,
    webhookVoiceWaveform: 256,
} as const)

/** Known bits in a received message's flags, including server-managed publishing state.
 * Test an observed bit with bitwise AND, such as `(message.flags & MessageFlags.IsCrosspost) !== 0`.
 * Only SuppressEmbeds and SuppressNotifications are writable through message or webhook send and edit operations,
 * and VoiceMessage through a send that carries a voice note.
 * Combine those two with bitwise OR. Server-managed bits and all other bits are rejected locally before dispatch.
 * When editing a message authored by the bot, or a webhook's message through that webhook, supplied flags replace
 * Fluxer's sendable flag set and clear VoiceMessage. On another author's message through the bot client, Fluxer
 * requires Manage Messages in a community and changes only SuppressEmbeds, preserving the other flags. Omit flags to
 * preserve them
 *
 * @category Messages
 */
export const MessageFlags: Readonly<{
    /** Server-managed bit on an announcement message that has been published to following channels */
    readonly Crossposted: 1
    /** Server-managed bit on a published copy delivered to a following channel. Its messageReference identifies the source */
    readonly IsCrosspost: 2
    /** Writable bit that hides embeds on this message */
    readonly SuppressEmbeds: 4
    /** Server-managed bit on a published copy whose source was deleted or can no longer be delivered.
     * Fluxer replaces the copy's content with "[Original message deleted]" and clears attachments, embeds and stickers
     */
    readonly SourceMessageDeleted: 8
    /** Server-managed bit on a message that a thread was started from. Its thread field describes that thread while it exists */
    readonly HasThread: 32
    /** Server-managed bit on a message in a thread that mentions a role, when Fluxer could not add every member of
     * that role to the thread
     */
    readonly FailedToMentionSomeRolesInThread: 256
    /** Server-managed bit indicating that Fluxer generated the message's embeds from links in its content */
    readonly EmbedsFromLinks: 512
    /** Writable bit that suppresses push and desktop notifications */
    readonly SuppressNotifications: 4096
    /** Bit that marks a voice note, an uploaded audio file unrelated to voice channel connections. Message sends,
     * replies, direct message sends, a forum post's first message and webhook sends accept it with one new attachment
     * that has duration and waveform. A webhook voice note's waveform may hold at most 256 characters, and any other
     * at most 4,096. Edits and webhook forwards reject it before dispatch
     */
    readonly VoiceMessage: 8192
    /** Server-managed bit on a StageEnd system message indicating that the stage ended automatically without a moderator ending it */
    readonly StageEndedAutomatically: 16_777_216
}> = /* @__PURE__ */ Object.freeze({
    Crossposted: 1,
    IsCrosspost: 2,
    SuppressEmbeds: 4,
    SourceMessageDeleted: 8,
    HasThread: 32,
    FailedToMentionSomeRolesInThread: 256,
    EmbedsFromLinks: 512,
    SuppressNotifications: 4096,
    VoiceMessage: 8192,
    StageEndedAutomatically: 16_777_216,
} as const)

/** Fluxer's message types, the values of Message.type, such as `message.type === MessageType.UserJoin`.
 * Every type shares the one Message shape. A value missing here, added by Fluxer later, is still kept in Message.type
 *
 * @category Messages
 */
export const MessageType: Readonly<{
    /** A regular message */
    readonly Default: 0
    /** A notice that a user was added to a group conversation or a thread */
    readonly RecipientAdd: 1
    /** A notice that a user was removed from a group conversation or a thread */
    readonly RecipientRemove: 2
    /** A call in a private conversation, whose participant IDs and end time appear in Message.call when supplied */
    readonly Call: 3
    /** A notice that a group conversation or thread was renamed */
    readonly ChannelNameChange: 4
    /** A notice that the conversation's icon changed */
    readonly ChannelIconChange: 5
    /** A notice that a message was pinned */
    readonly ChannelPinnedMessage: 6
    /** A notice that a user joined the community */
    readonly UserJoin: 7
    /** A notice that this channel began following an announcement channel.
     * Its messageReference identifies the followed channel without a source message ID
     */
    readonly ChannelFollowAdd: 12
    /** A notice in a text or announcement channel that a public or announcement thread was started there.
     * Its content is the thread name, its author started the thread, and its messageReference names the thread
     * without a message ID
     */
    readonly ThreadCreated: 18
    /** A reply to another message, whose messageReference names the target */
    readonly Reply: 19
    /** The first message of a thread started from a message. Its messageReference names that message, and
     * referencedMessage holds it, or null once it is deleted. Fluxer builds it on read and never stores it
     */
    readonly ThreadStarterMessage: 21
    /** A notice in a stage channel that a stage went live */
    readonly StageStart: 27
    /** A notice in a stage channel that a live stage ended */
    readonly StageEnd: 28
    /** A notice in a stage channel that a member became a speaker */
    readonly StageSpeaker: 29
    /** A notice in a stage channel that a member raised a hand to speak. Fluxer posts it only in stages on its new voice
     * system, at most once a minute for each member, and older messages can have this type as well
     */
    readonly StageRaiseHand: 30
    /** A notice in a stage channel that a live stage's topic changed */
    readonly StageTopic: 31
    /** Automatic summary posted when a poll ends, with the poll author in the mentions */
    readonly PollResult: 46
}> = /* @__PURE__ */ Object.freeze({
    Default: 0,
    RecipientAdd: 1,
    RecipientRemove: 2,
    Call: 3,
    ChannelNameChange: 4,
    ChannelIconChange: 5,
    ChannelPinnedMessage: 6,
    UserJoin: 7,
    ChannelFollowAdd: 12,
    ThreadCreated: 18,
    Reply: 19,
    ThreadStarterMessage: 21,
    StageStart: 27,
    StageEnd: 28,
    StageSpeaker: 29,
    StageRaiseHand: 30,
    StageTopic: 31,
    PollResult: 46,
} as const)

/**
 * One known bit from MessageFlags, including server-managed bits observed in received messages.
 * Message sends, replies, forum posts and webhook sends accept SuppressEmbeds, SuppressNotifications and VoiceMessage, which requires a voice-note attachment.
 * Edits and webhook forwards accept only SuppressEmbeds and SuppressNotifications
 *
 * @category Messages
 */
export type MessageFlag = (typeof MessageFlags)[keyof typeof MessageFlags]

/** Correlation identifier attached to a send, reply or forward.
 * Use a string of 1 through 32 UTF-16 code units, or a nonnegative safe integer encoded as a decimal string.
 * Fluxer counts a string after removing form feeds and U+202E and trimming surrounding whitespace, and keeps that form,
 * so a blank nonce fails locally with reason input. The SDK sends the string as given
 * This is not the message ID returned after creation
 *
 * @category Messages
 */
export type MessageNonce = string | number

/** Content for a new message: Text, embeds, file uploads, stickers, or a combination.
 * At least one of these must be nonempty when the operation runs, even if TypeScript accepts an empty value. Text
 * that is blank or only invisible characters, such as a zero-width space, counts as none, as in Fluxer.
 * Stickers can be sent by bots and webhooks, but cannot be replaced in message edits
 * @example
 * ```ts
 * import type { Client } from "@neontechspace/fluxerly"
 * export function stickerExample(client: Client, channelId: string, stickerId: string) {
 *     return client.messages.send(channelId, { stickerIds: [stickerId] })
 * }
 * ```
 *
 * @category Messages
 */
export type MessageBody = (
    | MessageContent<AttachmentInput>
    | {
          /** A poll can supply the entire message */
          readonly poll: PollInput
          /** Optional accompanying text */
          readonly content?: string | null
          /** Embeds to send with the poll */
          readonly embeds?: readonly (EmbedInput | EmbedBuilder)[]
          /** New files to send with the poll */
          readonly attachments?: readonly AttachmentInput[]
      }
    | {
          /** Text to send alongside stickers, without trimming, or null for none */
          readonly content?: string | null
          /** Embeds to display alongside stickers, as plain objects or EmbedBuilder instances */
          readonly embeds?: readonly (EmbedInput | EmbedBuilder)[]
          /** New files to upload alongside stickers */
          readonly attachments?: readonly AttachmentInput[]
          /** Stickers that supply the message body when text, embeds and files are absent */
          readonly stickerIds: readonly string[]
      }
) & {
    /** Sticker IDs to send, at most three decimal strings in display order.
     * Omit, use [] or use null for no stickers, and the SDK sends null as given, since Fluxer reads it as none. The SDK copies IDs by index before dispatch without uploading or looking up images.
     * Fluxer checks sticker availability and external-sticker permissions.
     * It refuses a sticker from an age-restricted community outside that community with apiError code missingPermissions whatever the bot's permissions.
     * In a direct message Fluxer first requires its global expressions feature for any custom sticker, so a sender without it gets a validation refusal instead
     */
    readonly stickerIds?: readonly string[] | null
    /** Create a poll in a supported channel. Requires SendPolls in a guild. Poll messages cannot be edited or forwarded */
    readonly poll?: PollInput | null
}

/** Text, embeds and files of a message body, where at least one of content, embeds or attachments is required.
 * A is the accepted attachment type: New uploads when sending, or uploads and references to kept files when editing
 *
 * @category Messages
 */
export type MessageContent<A> =
    | {
          /** Message text without trimming. Fluxer checks its applicable content-length limit. Null means no text in a
           * send and clears the text in an edit, as an empty string does, so a send or an edit without flags then
           * needs an embed, a file or, on a send, a sticker
           */
          readonly content: string | null
          /** Embeds in display order, subject to Fluxer's applicable count limit. An EmbedBuilder is built when the operation reads its input */
          readonly embeds?: readonly (EmbedInput | EmbedBuilder)[]
          /** New uploads when sending or replying, or the complete replacement file list when editing */
          readonly attachments?: readonly A[]
      }
    | {
          /** Optional text. Omit for an embed-only send or to leave existing text unchanged in an edit. Null means
           * no text in a send and clears the text in an edit
           */
          readonly content?: string | null
          /** Embeds to send in display order, or the replacement embed collection in an edit. An EmbedBuilder is built when the operation reads its input */
          readonly embeds: readonly (EmbedInput | EmbedBuilder)[]
          /** New uploads when sending or replying, or the complete replacement file list when editing */
          readonly attachments?: readonly A[]
      }
    | {
          /** Optional text. Omit for a file-only send or to leave existing text unchanged in an edit. Null means no
           * text in a send and clears the text in an edit
           */
          readonly content?: string | null
          /** Optional embeds, as plain objects or EmbedBuilder instances. Omit to leave existing embeds unchanged in an edit */
          readonly embeds?: readonly (EmbedInput | EmbedBuilder)[]
          /** Files to send, or the complete replacement file list in an edit, including IDs of existing files to keep */
          readonly attachments: readonly A[]
      }

/** Input for messages.send, including content and optional delivery settings.
 * Supply visible text, embeds, new files or sticker IDs. Text that is blank or only invisible characters counts as
 * none and fails locally, as Fluxer refuses it. Unknown properties are rejected locally.
 * Notifications are off by default. Use allowedMentions to permit specific existing mentions to notify.
 * An attachment:// embed image or thumbnail must name a new image or video upload in this request by the name Fluxer
 * stores it under, as EmbedInput describes.
 * Each field, including an attachment or allowedMentions field, is read at most once, so the value validated is the value sent.
 * Use messages.forward to copy a source message into an immutable forward
 *
 * @category Messages
 */
export type MessageInput = MessageBody & {
    /** Correlation nonce chosen by the application, or omit for one SDK-generated nonce per send execution.
     * For five minutes after saving a message, Fluxer tries to suppress another send with the same nonce. This does not guarantee exactly-once delivery.
     * A supplied nonce is shared across all channels for this bot account. Use a different nonce for each intended message. While the earlier send is cached, reusing its nonce in another channel fails with a not found error whose provider code is UNKNOWN_MESSAGE
     */
    readonly nonce?: MessageNonce
    /** Existing mentions permitted to notify. Defaults to no mention notifications, including the reply author's */
    readonly allowedMentions?: AllowedMentions
    /** Reply target address, whose channelId must equal the send destination */
    readonly messageReference?: MessageReference
    /** Writable flag set containing only MessageFlags.SuppressEmbeds, MessageFlags.SuppressNotifications and
     * MessageFlags.VoiceMessage. Omit to use Fluxer's default. Server-managed and unsupported bits fail locally before dispatch.
     * VoiceMessage sends a voice note, an uploaded audio file that Fluxer's apps show with a player. It is unrelated to
     * voice channel connections. It needs exactly one new attachment with duration and waveform, and no visible content,
     * embeds or stickers, which the SDK checks before dispatch. Blank or invisible text does not count as content. A forum post's first message and a webhook send accept it too,
     * and a webhook voice note's waveform may hold at most 256 characters
     */
    readonly flags?: number
    /** Ask Fluxer to send the message as text-to-speech. Omit or use false for a normal message.
     * The SDK sends the value unchanged. In a community, a bot without the Send TTS Messages permission gets a normal message and no error, and the returned message's tts field reports false.
     * Fluxer does not store the value: Only the returned message and the messageCreate event report it, and every later read reports false.
     * A non-boolean value fails with reason input before dispatch
     */
    readonly tts?: boolean
}

/** Content and delivery settings for messages.reply.
 * The target argument supplies the reply reference, so do not add messageReference here
 *
 * @category Messages
 */
export type ReplyInput = MessageBody &
    Pick<MessageInput, "allowedMentions" | "flags" | "nonce" | "tts"> & {
        /** The target argument supplies the reply reference, so do not set messageReference here */
        readonly messageReference?: never
    }

/** Input for copying a source message into a new forward.
 * Fluxer captures the source. The SDK does not fetch it, check access beforehand or upload new content.
 * Omit both media selectors to copy source text and media.
 * A nonempty selector copies only selected media and omits source text.
 * Empty selectors behave like omitted selectors. Selector arrays are copied by index when the operation starts
 *
 * @category Messages
 */
export interface ForwardMessageInput {
    /** Application-chosen correlation nonce, or omit for one SDK-generated nonce per messages.forward execution.
     * Webhook forwards send no nonce unless supplied on the message or this source.
     * Fluxer's matching-nonce suppression is best-effort for five minutes after persistence, not guaranteed exactly-once creation
     */
    readonly nonce?: MessageNonce
    /** Source address Fluxer should capture. It may be in another channel, and the SDK does not fetch it beforehand */
    readonly source: MessageReference
    /** Source attachment IDs to copy, at most ten. A nonempty list makes the forward media-only */
    readonly attachmentIds?: readonly string[]
    /** Source embed positions to copy, at most ten, with 0 identifying the first embed. A nonempty list makes the forward media-only */
    readonly embedIndices?: readonly number[]
}

/**
 * Delivery settings that an edit can change alongside or instead of its body
 *
 * @category Messages
 */
export type EditMessageOptions = {
    /** Which mentions Fluxer stores and highlights in the edited message. Edits never notify anyone.
     * Omission leaves the setting out of the request. Without new content or embeds, the stored mentions then stay as they
     * are. With new content or embeds, Fluxer stores every mention in the resulting text that the bot may
     * use, so a mention that the edit adds is highlighted without a notification. A reply keeps its author mention if it had one.
     * AllowedMentions.none removes stored mentions and prevents new ones, for example when the text comes from users.
     * A supplied setting replaces the stored mentions, even on a flags-only edit
     */
    readonly allowedMentions?: AllowedMentions
    /** Replacement writable flags containing only MessageFlags.SuppressEmbeds and MessageFlags.SuppressNotifications.
     * When editing a message authored by the bot, supplied flags replace Fluxer's sendable flag set and clear
     * MessageFlags.VoiceMessage, which an edit cannot set again. On another author's message, Fluxer requires Manage
     * Messages in a community and changes only SuppressEmbeds, preserving the other flags. Omit flags to preserve them.
     * Server-managed and unsupported bits fail locally before dispatch
     */
    readonly flags?: number
}

/** Input for changing an existing message without fetching or merging its old data.
 * Omitted body properties are left unchanged. Each supplied array replaces its corresponding collection.
 * To keep existing files alongside new uploads, include their attachment IDs in attachments.
 * Fluxer checks the edit itself, not the message it leaves: Unless flags are supplied, the edit must contain visible
 * content, an embed or an attachment, or it fails locally with reason input. Content that is empty, blank or only
 * invisible characters counts as none.
 * To clear files, supply attachments: [] together with visible text, embeds or flags.
 * To clear embeds, supply embeds: [] together with visible text, attachments or flags.
 * Empty or null content clears the text, so it needs a nonempty embeds or attachments list, or flags, in the same edit.
 * Fluxer refuses an edit that would leave the message without text, embeds, files and stickers with CANNOT_SEND_EMPTY_MESSAGE.
 * Supplied flags replace the message's writable flags, so to keep its embeds and only clear the text, send
 * `content: ""` with the message's current flags. Fluxer may regenerate link previews when text
 * changes. A flags-only edit is accepted. An empty edit and unknown properties are rejected.
 * Each field is read at most once, so the value validated is the value sent.
 * Edits never notify anyone. Fluxer stores and highlights the mentions in edited text unless allowedMentions limits them
 *
 * @category Messages
 */
export type EditMessageInput =
    | (MessageContent<AttachmentInput | AttachmentReference> & EditMessageOptions)
    | (EditMessageOptions & {
          /** Replacement flags when editing flags alone, without any content, embeds or attachments property */
          readonly flags: number
          /** Omitted in a flags-only edit, which leaves the text unchanged */
          readonly content?: never
          /** Omitted in a flags-only edit, which leaves the embeds unchanged */
          readonly embeds?: never
          /** Omitted in a flags-only edit, which leaves the files unchanged */
          readonly attachments?: never
      })

/** Choose one page for messages.fetchHistory.
 * Omit cursors for the latest visible messages, choose one of before, after and around, or bound the page by both
 * before and after.
 * Results are returned newest first, including pages selected with after.
 * When around is set, Fluxer ignores before and after for the page, as its message service does. In a thread they can
 * still decide whether the page includes the thread's starter message. Unknown properties are rejected locally
 *
 * @category Messages
 */
export type MessageHistoryQuery = {
    /** Maximum messages requested in this page, an integer from 1 through 100, default 50, not a total-history cap */
    readonly limit?: number
} & (
    | {
          /** Fetch the nearest messages older than this decimal ID, excluding the cursor message */
          readonly before?: string
          /** Omitted here. Supply it together with before to bound the page by both IDs */
          readonly after?: never
          /** Omitted here. With around, Fluxer ignores before for the page */
          readonly around?: never
      }
    | {
          /** Omitted here. Supply it together with after to bound the page by both IDs */
          readonly before?: never
          /** Fetch the nearest messages newer than this decimal ID, excluding it. Results still arrive newest first */
          readonly after?: string
          /** Omitted here. With around, Fluxer ignores after for the page */
          readonly around?: never
      }
    | {
          /** Upper bound of the window, a decimal message ID. The page holds the newest messages older than it, up to
           * limit, and excludes the cursor message
           */
          readonly before: string
          /** Lower bound of the window, a decimal message ID. Only messages newer than it are returned, excluding it.
           * A window holding more than limit messages returns the newest of them, so page further with before set to
           * the oldest returned ID. An after ID at or above before returns an empty page. In a thread, Fluxer adds the
           * thread's starter message, whose ID is the thread ID, whenever after is below the thread ID, even when before
           * is at or below it, so stop paging once the starter arrives
           */
          readonly after: string
          /** Omitted here. With around, Fluxer ignores before and after for the page */
          readonly around?: never
      }
    | {
          /** Accepted with around, but Fluxer ignores it for the page. In a thread, a before at or below the thread ID
           * can leave out the thread's starter message unless around names it
           */
          readonly before?: string
          /** Accepted with around, but Fluxer ignores it for the page. In a thread, Fluxer adds the thread's starter
           * message only when after is below the thread ID
           */
          readonly after?: string
          /** Center the page on this decimal message ID, including it only when present and visible.
           * Fluxer does not guarantee a full page or equal numbers of messages on either side
           */
          readonly around: string
      }
)

/** Required confirmation and deadline for deleting this bot's entire authored history in a channel or community.
 * The confirm field must be the literal true, so an accidental call without it fails before any request with reason input
 * and inputValidation path options.confirm
 *
 * @category Options
 */
export interface OwnMessageDeletionOptions extends RequestOptions {
    /** Must be true to acknowledge that the deletion is irreversible and cannot be rolled back */
    readonly confirm: true
}

/** A poll to send. Fluxer applies instance-specific size and duration limits.
 * The SDK sends question and answer text unchanged. Fluxer replaces unavailable custom emoji in that text
 * with `:name:` using the same permissions as message content
 * @category Messages
 */
export interface PollInput {
    /** Nonblank question text, normally up to 300 characters */
    readonly question: string
    /** Choices in display order. Fluxer assigns IDs starting at one and normally accepts one to ten choices */
    readonly answers: readonly {
        /** Nonblank answer text, normally up to 55 characters */
        readonly text: string
        /** Unicode name or custom emoji ID. Fluxer resolves custom emoji names */
        readonly emoji?: {
            /** Custom emoji ID */
            readonly id?: string | null
            /** Unicode emoji or custom emoji name */
            readonly name?: string | null
        } | null
    }[]
    /** Whole hours from creation, default 24 */
    readonly durationHours?: number
    /** Allow more than one choice per voter, default false */
    readonly allowMultiselect?: boolean
    /** Hide voter identities, subject to the channel's moderator policy. Defaults to false and unavailable in one-to-one DMs */
    readonly anonymousVoting?: boolean
    /** Show counts always (0), after voting (1) or after closing (2). Defaults to 2 for anonymous polls and 0 otherwise */
    readonly resultsVisibility?: 0 | 1 | 2
}

/** A poll returned by Fluxer. Hidden counts and identities remain absent
 * @category Messages
 */
export interface MessagePoll {
    /** Question text */
    readonly question: string
    /** Choices in display order, with server-assigned IDs */
    readonly answers: readonly {
        /** Server-assigned answer ID */
        readonly id: number

        /** Answer text */
        readonly text: string

        /** Resolved answer emoji when present */
        readonly emoji?: {
            /** Custom emoji ID or null for Unicode */
            readonly id: string | null
            /** Unicode emoji or custom emoji name */
            readonly name: string
            /** Whether a custom emoji is animated */
            readonly animated?: boolean
        }
    }[]
    /** ISO 8601 closing time, which can precede finalization */
    readonly expiry: string
    /** Whether voters can choose several answers */
    readonly allowMultiselect: boolean
    /** Whether voter identities are hidden from ordinary members */
    readonly anonymousVoting: boolean
    /** Whether authorized moderators can inspect anonymous votes, fixed when the poll was posted */
    readonly moderatorsSeeVotes: boolean
    /** Counts appear always (0), after voting (1) or after closing (2) */
    readonly resultsVisibility: 0 | 1 | 2
    /** Fluxer's layout identifier, currently 1 */
    readonly layoutType: number
    /** Missing counts can mean hidden results. With visible counts Fluxer omits choices with zero votes */
    readonly results?: {
        /** Whether Fluxer has finished tallying the results */
        readonly isFinalized: boolean

        /** Total votes, including when per-answer counts are hidden */
        readonly totalVotes: number

        /** Visible counts for answers that received votes */
        readonly answerCounts?: readonly {
            /** Server-assigned answer ID */
            readonly id: number
            /** Votes for this answer */
            readonly count: number
            /** Whether the viewing account selected this answer, when disclosed */
            readonly meVoted?: boolean
        }[]

        /** Answer IDs selected by the viewing account, when disclosed */
        readonly meAnswerIds?: readonly number[]
    }
}

/** One request for poll voters. Use the last returned user ID to request another page
 * @category Messages
 */
export interface PollVotersQuery {
    /** Maximum returned users, 1 through 100, default 25 */
    readonly limit?: number
    /** Exclusive user ID cursor */
    readonly after?: string
}
