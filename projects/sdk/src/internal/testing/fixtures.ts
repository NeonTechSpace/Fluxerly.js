/**
 * Testing fixtures: Deterministic Fluxer wire payloads for application tests and the documented fixture token.
 * Invariant: Every builder returns a fresh plain JSON object in the Fluxer wire shape (snake_case), accepted by the SDK's
 * real decoders without overrides, and one fixture set always produces the same IDs in the same call order.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import type { RestRoutes } from "#sdk/rest-routes"
import { buildModelFixtures, type ModelFixtureIds, type ModelFixtures } from "./model-fixtures.js"

export type { ModelFixtureIds, ModelFixtures }

/**
 * A token-shaped value used by test clients by default. It is not a credential, and the fake transport never sends it anywhere
 *
 * @category Testing
 */
export const fixtureToken = "fixture-only-not-a-credential"

/** Fluxer's snowflake epoch, 2015-01-01T00:00:00.000Z */
const snowflakeEpochMs = 1_420_070_400_000n
/** Creation time encoded in every fixture ID and used for fixture timestamps */
const fixtureTimeMs = 1_767_225_600_000n
/** ISO 8601 form of the fixture creation time, 2026-01-01T00:00:00.000Z */
export const fixtureTimestamp = new Date(Number(fixtureTimeMs)).toISOString()

/**
 * Wire-field overrides for a fixture builder. Listed fields keep their wire types, and any other field is copied unchanged,
 * so a test can add fields this SDK version does not model or pass undefined to leave a default field out of the payload
 *
 * @category Testing
 */
export type WireOverrides<T> = { readonly [K in keyof T]?: T[K] | undefined } & { readonly [key: string]: unknown }

/**
 * A public Fluxer account in the wire shape used by message authors, members and user reads
 *
 * @category Testing
 */
export interface WireUser {
    /** Account snowflake ID */
    readonly id: string
    /** Account username */
    readonly username: string
    /** Four-digit discriminator string */
    readonly discriminator: string
    /** Display name, or null when unset */
    readonly global_name: string | null
    /** Avatar hash, or null when unset */
    readonly avatar: string | null
    /** Generated avatar color, or null when unset */
    readonly avatar_color: number | null
    /** Public account flag bits */
    readonly flags: number
    /** Whether the account is a bot, present on bot accounts */
    readonly bot?: boolean
}

/**
 * A community record in the wire shape of guild reads, GUILD_UPDATE and the properties of GUILD_CREATE
 *
 * @category Testing
 */
export interface WireGuild {
    /** Self-assignable sections in display order, when supplied by the instance */
    readonly self_assignable_role_sections?: RestRoutes["GET /guilds/{guild_id}"]["response"]["self_assignable_role_sections"]
    /** Guild snowflake ID */
    readonly id: string
    /** Community name */
    readonly name: string
    /** Icon hash, or null when unset */
    readonly icon: string | null
    /** Banner hash, or null when unset */
    readonly banner: string | null
    /** Invite splash hash, or null when unset */
    readonly splash: string | null
    /** Embed splash hash, or null when unset */
    readonly embed_splash: string | null
    /** Splash card alignment, 0 for center */
    readonly splash_card_alignment: number
    /** Vanity invite code, or null when unset */
    readonly vanity_url_code: string | null
    /** Owner account ID */
    readonly owner_id: string
    /** System message channel ID, or null when unset */
    readonly system_channel_id: string | null
    /** System channel flag bits */
    readonly system_channel_flags: number
    /** Rules channel ID, or null when unset */
    readonly rules_channel_id: string | null
    /** AFK voice channel ID, or null when unset */
    readonly afk_channel_id: string | null
    /** AFK timeout in seconds */
    readonly afk_timeout: number
    /** Participant limit for stage video, default 300 even in communities with stages disabled */
    readonly max_stage_video_channel_users: number
    /** Enabled community feature names */
    readonly features: readonly string[]
    /** Verification level */
    readonly verification_level: number
    /** MFA requirement level */
    readonly mfa_level: number
    /** NSFW classification level */
    readonly nsfw_level: number
    /** Whether the community is marked NSFW */
    readonly nsfw: boolean
    /** Content warning level */
    readonly content_warning_level: number
    /** Content warning text, or null when unset */
    readonly content_warning_text: string | null
    /** Explicit content filter level */
    readonly explicit_content_filter: number
    /** Default notification level */
    readonly default_message_notifications: number
    /** Disabled community operation bits */
    readonly disabled_operations: number
}

/**
 * A community role in the wire shape of role reads and role events
 *
 * @category Testing
 */
export interface WireRole {
    /** Role snowflake ID. The everyone role uses the guild ID */
    readonly id: string
    /** Role name */
    readonly name: string
    /** RGB color as an integer, 0 for none */
    readonly color: number
    /** Position in the role list */
    readonly position: number
    /** Member-list hoist position, or null when unset */
    readonly hoist_position: number | null
    /** Permission bits as a decimal string */
    readonly permissions: string
    /** Whether members are shown separately */
    readonly hoist: boolean
    /** Whether anyone may mention the role */
    readonly mentionable: boolean
    /** Whether Fluxer manages this role for a bot. The role fixture defaults to false */
    readonly managed: boolean
    /** Ownership details for a managed role */
    readonly tags?: {
        /** Decimal ID of the bot this role belongs to, when supplied */
        readonly bot_id?: string
    }
    /** Image icon hash, or null when the role has no image icon */
    readonly icon: string | null
    /** Unicode emoji shown with the role, or null when unset */
    readonly unicode_emoji: string | null
}

/**
 * A community channel in the wire shape of channel reads and channel events
 *
 * @category Testing
 */
export interface WireChannel {
    /** Whether future anonymous polls allow privileged voter lookup */
    readonly moderators_see_anonymous_votes?: boolean
    /** Channel snowflake ID */
    readonly id: string
    /** Guild ID. Private channels omit it */
    readonly guild_id: string
    /** Channel type, 0 for a text channel */
    readonly type: number
    /** Channel name */
    readonly name: string
    /** Topic, or null when unset */
    readonly topic: string | null
    /** Sorting position */
    readonly position: number
    /** Parent category ID, or null when uncategorized */
    readonly parent_id: string | null
    /** Whether the channel is marked NSFW */
    readonly nsfw: boolean
    /** Slow-mode interval in seconds */
    readonly rate_limit_per_user: number
    /** Latest message ID, or null when none is known */
    readonly last_message_id: string | null
    /** Latest pin time, or null when nothing is pinned */
    readonly last_pin_timestamp: string | null
    /** Role and member permission overwrites */
    readonly permission_overwrites: readonly unknown[]
}

/**
 * A thread in the wire shape of thread reads, thread lists and THREAD_CREATE and THREAD_UPDATE
 *
 * @category Testing
 */
export interface WireThread {
    /** Thread snowflake ID */
    readonly id: string
    /** Guild ID */
    readonly guild_id: string
    /** Thread type: 10 announcement, 11 public or 12 private */
    readonly type: number
    /** ID of the text, announcement, forum or media channel holding the thread */
    readonly parent_id: string
    /** ID of the user or webhook that created the thread */
    readonly owner_id: string
    /** Thread name */
    readonly name: string
    /** Latest message ID, or null when the thread has none */
    readonly last_message_id: string | null
    /** Latest pin time, or null when nothing was pinned */
    readonly last_pin_timestamp: string | null
    /** Slow-mode interval in seconds */
    readonly rate_limit_per_user: number
    /** Channel flag bits, where 2 pins a forum post */
    readonly flags: number
    /** Archive and lock state */
    readonly thread_metadata: {
        /** Whether the thread is archived */
        readonly archived: boolean
        /** Inactivity period in minutes before Fluxer archives the thread */
        readonly auto_archive_duration: number
        /** ISO 8601 time the archive state last changed */
        readonly archive_timestamp: string
        /** Whether only thread moderators can act in the thread */
        readonly locked: boolean
        /** Whether members may invite others, present only on a private thread */
        readonly invitable?: boolean
        /** ISO 8601 creation time */
        readonly create_timestamp: string
    }
    /** Messages in the thread */
    readonly message_count: number
    /** Messages ever sent in the thread */
    readonly total_message_sent: number
    /** Thread member count, capped at 50 */
    readonly member_count: number
    /** IDs of the tags applied to a forum or media post */
    readonly applied_tags?: readonly string[]
    /** The bot's own membership, present when the bot joined the thread */
    readonly member?: {
        /** ISO 8601 time the bot last joined */
        readonly join_timestamp: string
        /** Thread member flag bits */
        readonly flags: number
    }
}

/**
 * A webhook in the wire shape of webhook reads and creation
 *
 * @category Testing
 */
export interface WireWebhook {
    /** Webhook snowflake ID */
    readonly id: string
    /** Webhook type, 1 for an incoming webhook or 2 for one that follows an announcement channel */
    readonly type: number
    /** Guild ID */
    readonly guild_id: string
    /** ID of the channel its messages go to */
    readonly channel_id: string
    /** Display name */
    readonly name: string
    /** Avatar hash, or null when unset */
    readonly avatar: string | null
    /** Token that sends messages as this webhook. A webhook of type 2 has none */
    readonly token?: string
    /** Account that created the webhook. Reads with a webhook token omit it */
    readonly user?: WireUser
}

/**
 * A forum or media channel in the wire shape of channel reads and channel events
 *
 * @category Testing
 */
export interface WireForumChannel {
    /** Channel snowflake ID */
    readonly id: string
    /** Guild ID */
    readonly guild_id: string
    /** Channel type, 15 for a forum channel or 16 for a media channel */
    readonly type: number
    /** Channel name */
    readonly name: string
    /** Posting guidelines, or null when unset */
    readonly topic: string | null
    /** Sorting position */
    readonly position: number
    /** Parent category ID, or null when uncategorized */
    readonly parent_id: string | null
    /** Whether the channel is marked NSFW */
    readonly nsfw: boolean
    /** Delay in seconds between one member's posts */
    readonly rate_limit_per_user: number
    /** Newest post ID, or null when the channel never had one */
    readonly last_message_id: string | null
    /** Latest pin time, or null */
    readonly last_pin_timestamp: string | null
    /** Role and member permission overwrites */
    readonly permission_overwrites: readonly unknown[]
    /** Channel flag bits, where 16 requires a tag on every post */
    readonly flags: number
    /** Tags that posts can carry */
    readonly available_tags: readonly {
        /** Tag snowflake ID */
        readonly id: string
        /** Tag name */
        readonly name: string
        /** Whether only thread moderators can apply the tag */
        readonly moderated: boolean
        /** Custom emoji ID, or null */
        readonly emoji_id: string | null
        /** Unicode emoji, or null */
        readonly emoji_name: string | null
    }[]
    /** Reaction suggested on each post, or null when unset */
    readonly default_reaction_emoji: {
        /** Custom emoji ID, or null for a Unicode emoji */
        readonly emoji_id: string | null
        /** Unicode emoji, or null for a custom emoji */
        readonly emoji_name: string | null
    } | null
    /** Default post order, or null when unset */
    readonly default_sort_order: number | null
    /** Default post layout, present only on a forum channel */
    readonly default_forum_layout?: number
    /** Default tag matching of a post search */
    readonly default_tag_setting: string
    /** Stored default auto-archive period in minutes, or null when unset */
    readonly default_auto_archive_duration: number | null
    /** Slow-mode interval in seconds that new posts copy */
    readonly default_thread_rate_limit_per_user: number
}

/**
 * A community membership in the wire shape of GUILD_MEMBER_ADD and GUILD_MEMBER_UPDATE.
 * Member reads return the same fields without guild_id, and the SDK ignores that extra field there
 *
 * @category Testing
 */
export interface WireMember {
    /** Guild ID carried by member events */
    readonly guild_id: string
    /** Member account */
    readonly user: WireUser
    /** Community nickname, or null when unset */
    readonly nick: string | null
    /** Community avatar hash, or null when unset */
    readonly avatar: string | null
    /** Community banner hash, or null when unset */
    readonly banner: string | null
    /** Community profile accent color, or null when unset */
    readonly accent_color: number | null
    /** Assigned role IDs, excluding the everyone role */
    readonly roles: readonly string[]
    /** ISO 8601 join time */
    readonly joined_at: string
    /** Whether the member is community-muted */
    readonly mute: boolean
    /** Whether the member is community-deafened */
    readonly deaf: boolean
    /** ISO 8601 end of a timeout, or null when not timed out */
    readonly communication_disabled_until: string | null
}

/**
 * A complete GUILD_CREATE dispatch body: The community ready object with its roles, channels, threads and members
 *
 * @category Testing
 */
export interface WireGuildCreate {
    /** Guild snowflake ID, equal to properties.id */
    readonly id: string
    /** The community record */
    readonly properties: WireGuild
    /** Every role, including the everyone role */
    readonly roles: readonly WireRole[]
    /** Channels the bot can view, including forum and media channels */
    readonly channels: readonly (WireChannel | WireForumChannel)[]
    /** Active threads the bot can view, each with member when the bot joined it */
    readonly threads: readonly WireThread[]
    /** Community emojis */
    readonly emojis: readonly unknown[]
    /** Community stickers */
    readonly stickers: readonly unknown[]
    /** Members sent with the community, without guild_id */
    readonly members: readonly unknown[]
    /** Total member count */
    readonly member_count: number
    /** Online member count */
    readonly online_count: number
    /** Always empty. Presences arrive as separate dispatches */
    readonly presences: readonly unknown[]
    /** Voice states in visible channels */
    readonly voice_states: readonly unknown[]
    /** ISO 8601 time the bot joined, or null */
    readonly joined_at: string | null
    /** False in the startup burst after READY. Leave it out to describe a community the bot has just joined */
    readonly unavailable?: boolean
}

/**
 * A message in the wire shape of message reads, MESSAGE_CREATE and MESSAGE_UPDATE
 *
 * @category Testing
 */
export interface WireMessage {
    /** Poll snapshot in the shape returned by Fluxer, including any visible results */
    readonly poll?: RestRoutes["POST /channels/{channel_id}/messages"]["response"]["poll"]
    /** Message snowflake ID */
    readonly id: string
    /** Channel ID */
    readonly channel_id: string
    /** Guild ID. Direct messages omit it */
    readonly guild_id?: string
    /** Message author */
    readonly author: WireUser
    /** ID of the webhook that sent the message, null or omitted for a message from an account */
    readonly webhook_id?: string | null
    /** Message type, 0 for a default message */
    readonly type: number
    /** Message flag bits */
    readonly flags: number
    /** Text content */
    readonly content: string
    /** ISO 8601 creation time */
    readonly timestamp: string
    /** ISO 8601 edit time, or null when never edited */
    readonly edited_timestamp: string | null
    /** Whether the message is pinned */
    readonly pinned: boolean
    /** Whether the message mentions everyone */
    readonly mention_everyone: boolean
    /** Whether the message was sent as text-to-speech */
    readonly tts: boolean
    /** Mentioned accounts */
    readonly mentions: readonly WireUser[]
    /** Mentioned role IDs */
    readonly mention_roles: readonly string[]
    /** Rich embeds */
    readonly embeds: readonly unknown[]
    /** Attachments */
    readonly attachments: readonly unknown[]
    /** Stickers */
    readonly stickers: readonly unknown[]
    /**
     * The author's community membership as MESSAGE_CREATE and MESSAGE_UPDATE carry it, without a user and guild ID because
     * the author and guild_id of the message supply them. The default message has none, so pass the result of
     * fixtures.member() without its user and guild_id to emit a decorated event. REST reads never carry it
     */
    readonly member?: Omit<WireMember, "guild_id" | "user">
    /**
     * Fluxer's numeric type of the channel, which only MESSAGE_CREATE carries. The default message has none, so pass 0 for
     * a community text channel, 1 for a direct message or 3 for a group direct message to emit a created message in full
     */
    readonly channel_type?: number
    /** Group direct message nicknames keyed by user ID, which only MESSAGE_CREATE carries and Fluxer omits when empty */
    readonly nicks?: Readonly<Record<string, string>>
    /** Whether the message mentions here, which only MESSAGE_CREATE carries and Fluxer sends only as true */
    readonly mention_here?: boolean
    /** What a reply (type 0) or forward (type 1) points at. A notice about a channel or thread names no message */
    readonly message_reference?: {
        /** ID of the channel holding the referenced message */
        readonly channel_id: string
        /** ID of the referenced message */
        readonly message_id?: string | null
        /** Community of the referenced message, omitted for direct messages */
        readonly guild_id?: string | null
        /** Reference type, 0 for a reply and 1 for a forward. Omitted means a reply */
        readonly type?: number
    } | null
    /**
     * The message replied to, or null once it is gone. Fluxer omits the field on a message that is not a reply, and a
     * nested message carries neither its own reply target nor reactions
     */
    readonly referenced_message?: WireMessage | null
    /** Copies of forwarded messages */
    readonly message_snapshots?: readonly unknown[] | null
    /** Reaction totals of a REST read. Fluxer omits the field without reactions, and gateway events never carry it */
    readonly reactions?:
        | readonly {
              /** Emoji of this total */
              readonly emoji: {
                  /** Unicode character or custom emoji name */
                  readonly name: string
                  /** Custom emoji snowflake ID, null or omitted for a Unicode emoji */
                  readonly id?: string | null
                  /** Whether a custom emoji is animated */
                  readonly animated?: boolean | null
              }
              /** Number of accounts that reacted with the emoji */
              readonly count: number
              /** Whether the bot is one of them */
              readonly me?: boolean | null
          }[]
        | null
    /** The nonce of a send, which only the response to it and its MESSAGE_CREATE carry */
    readonly nonce?: string | null
    /** Mentioned channels that everyone in the community can see */
    readonly mention_channels?:
        | readonly {
              /** Channel ID */
              readonly id: string
              /** Channel name */
              readonly name: string
              /** Channel type */
              readonly type: number
          }[]
        | null
    /** Accounts the text names without mentioning them, such as in an embed */
    readonly users?: readonly WireUser[] | null
    /** The thread started from this message, which REST reads carry while it exists */
    readonly thread?: WireThread
}

/**
 * An ICE server entry in the wire shape of VOICE_SERVER_UPDATE
 *
 * @category Testing
 */
export interface WireVoiceIceServer {
    /** ICE server URLs, such as stun: addresses */
    readonly urls: readonly string[]
    /** Optional ICE authentication username */
    readonly username?: string
    /** Optional ICE authentication credential */
    readonly credential?: string
}

/**
 * A voice connection grant in the wire shape of VOICE_SERVER_UPDATE
 *
 * @category Testing
 */
export interface WireVoiceServerUpdate {
    /** Voice connection ID the grant belongs to */
    readonly connection_id: string
    /** Voice or call channel ID */
    readonly channel_id: string
    /** Community ID, omitted for a private call */
    readonly guild_id?: string
    /** Media server WebSocket URL on a server-relayed grant, or null when a server of the new voice system is gone */
    readonly endpoint?: string | null
    /** Media server access token on a server-relayed grant */
    readonly token?: string
    /** True on a peer-to-peer grant */
    readonly p2p?: boolean
    /** STUN or ICE server entries on a peer-to-peer grant */
    readonly ice_servers?: readonly WireVoiceIceServer[]
    /** Server-issued room key when encrypted call media is enabled */
    readonly e2ee_key?: string
    /** True on a grant for Fluxer's new voice system */
    readonly fluxer_voice?: boolean
    /** Voice region of the server on a grant for Fluxer's new voice system */
    readonly region_id?: string
    /** Direct media addresses on a grant for Fluxer's new voice system */
    readonly media_transport?: Readonly<Record<string, unknown>>
}

/**
 * A peer-to-peer voice signaling message in the wire shape of VOICE_SIGNAL
 *
 * @category Testing
 */
export interface WireVoiceSignal {
    /** Community ID, omitted for a private call */
    readonly guild_id?: string
    /** Voice or call channel ID */
    readonly channel_id: string
    /** Sender's voice connection ID */
    readonly from: string
    /** Sender's account snowflake ID */
    readonly user_id: string
    /** Signaling payload object relayed from the sender */
    readonly data: Readonly<Record<string, unknown>>
}

/**
 * A direct-message or group direct-message channel in the wire shape of DM reads and channel events
 *
 * @category Testing
 */
export interface WireDmChannel {
    /** Channel snowflake ID */
    readonly id: string
    /** Channel type: 1 for a direct message or 3 for a group direct message */
    readonly type: 1 | 3
    /** Participating recipient accounts */
    readonly recipients: readonly WireUser[]
    /** Channel name, null for a one-to-one direct message */
    readonly name: string | null
    /** Icon hash, or null when unset */
    readonly icon: string | null
    /** Group owner account ID, or null for a one-to-one direct message */
    readonly owner_id: string | null
    /** Latest message ID, or null when none is known */
    readonly last_message_id: string | null
    /** Optional per-user nicknames for a group direct message */
    readonly nicks?: Readonly<Record<string, string>>
}

/**
 * A channel role or member permission overwrite in the wire shape of channel payloads
 *
 * @category Testing
 */
export interface WirePermissionOverwrite {
    /** Target role or member snowflake ID */
    readonly id: string
    /** Target kind: 0 for a role or 1 for a member */
    readonly type: 0 | 1
    /** Explicitly granted permission bits as a decimal string */
    readonly allow: string
    /** Explicitly denied permission bits as a decimal string */
    readonly deny: string
}

/**
 * One field diff inside a wire audit-log entry
 *
 * @category Testing
 */
export interface WireAuditLogChange {
    /** Provider field name */
    readonly key: string
    /** Recorded value before the change */
    readonly old_value?: unknown
    /** Recorded value after the change */
    readonly new_value?: unknown
}

/**
 * An audit-log record in the wire shape of GET /guilds/:id/audit-logs and GUILD_AUDIT_LOG_ENTRY_CREATE
 *
 * @category Testing
 */
export interface WireAuditLogEntry {
    /** Audit entry snowflake ID */
    readonly id: string
    /** Numeric Fluxer audit-log action type */
    readonly action_type: number
    /** Acting account ID, or null when unset */
    readonly user_id?: string | null
    /** Affected entity ID or invite code, or null when unset */
    readonly target_id?: string | null
    /** Recorded audit reason when present */
    readonly reason?: string
    /** Optional action-specific context fields */
    readonly options?: Readonly<Record<string, unknown>>
    /** Optional changed field diffs */
    readonly changes?: readonly WireAuditLogChange[]
}

/**
 * A voice connection state in the wire shape of VOICE_STATE_UPDATE and voice-state reads
 *
 * @category Testing
 */
export interface WireVoiceState {
    /** Community ID, or null for a private call */
    readonly guild_id?: string | null
    /** Voice or stage channel ID, or null when disconnected */
    readonly channel_id: string | null
    /** Participating account snowflake ID */
    readonly user_id: string
    /** Voice connection identifier */
    readonly connection_id: string
    /** Optional voice session identifier */
    readonly session_id?: string | null
    /** Whether the member is community-deafened */
    readonly deaf: boolean
    /** Whether the member is community-muted */
    readonly mute: boolean
    /** Whether the participant self-deafened */
    readonly self_deaf: boolean
    /** Whether the participant self-muted */
    readonly self_mute: boolean
    /** Whether the participant is connected from a mobile client */
    readonly is_mobile: boolean
    /** Whether the participant is suppressed from speaking */
    readonly suppress: boolean
    /** ISO 8601 timestamp when the participant requested to speak, or null */
    readonly request_to_speak_timestamp?: string | null
    /** Whether camera video is enabled */
    readonly self_video?: boolean
    /** Whether screen streaming is enabled */
    readonly self_stream?: boolean
    /** Whether the connection supports encrypted media */
    readonly e2ee_capable?: boolean
    /** Whether the connection uses peer-to-peer routing */
    readonly p2p?: boolean
    /** Whether the connection is on Fluxer's new voice system */
    readonly fluxer_voice?: boolean
    /** Monotonic state version */
    readonly version?: number
    /** Screen-share stream keys watched by this participant */
    readonly viewer_stream_keys?: readonly string[]
    /** Optional community membership attached to guild voice states */
    readonly member?: Omit<WireMember, "guild_id"> | WireMember | null
}

/**
 * A live stage instance in the wire shape of stage REST routes and STAGE_INSTANCE_* dispatches
 *
 * @category Testing
 */
export interface WireStageInstance {
    /** Stage instance snowflake ID */
    readonly id: string
    /** Owning community snowflake ID */
    readonly guild_id: string
    /** Stage channel snowflake ID */
    readonly channel_id: string
    /** Stage topic text */
    readonly topic: string
    /** Privacy level: 1 for public or 2 for guild only */
    readonly privacy_level: number
    /** Whether discovery is disabled for this stage */
    readonly discoverable_disabled: boolean
    /** Linked scheduled event ID, or null when unset */
    readonly guild_scheduled_event_id: string | null
}

/**
 * Embedded channel summary inside a wire invite payload
 *
 * @category Testing
 */
export interface WireInviteChannel {
    /** Channel snowflake ID */
    readonly id: string
    /** Numeric channel type */
    readonly type: number
    /** Channel name, or null when unset */
    readonly name: string | null
}

/**
 * Embedded community summary inside a wire guild invite payload
 *
 * @category Testing
 */
export interface WireInviteGuild {
    /** Guild snowflake ID */
    readonly id: string
    /** Community name */
    readonly name: string
    /** Icon hash, or null when unset */
    readonly icon: string | null
    /** Enabled community feature names */
    readonly features: readonly string[]
}

/**
 * An invite record in the wire shape of invite reads, creations and INVITE_CREATE dispatches
 *
 * @category Testing
 */
export interface WireInvite {
    /** Invite code string */
    readonly code: string
    /** Invite type: 0 for guild or 1 for group */
    readonly type: 0 | 1
    /** Community summary for guild invites */
    readonly guild?: WireInviteGuild
    /** Destination channel summary */
    readonly channel: WireInviteChannel
    /** Inviting account, or null when unavailable */
    readonly inviter?: WireUser | null
    /** Approximate community or group member count */
    readonly member_count: number
    /** Approximate online count for guild invites */
    readonly presence_count?: number
    /** Whether joining grants temporary membership */
    readonly temporary: boolean
    /** ISO 8601 expiry time, or null when permanent */
    readonly expires_at: string | null
    /** ISO 8601 creation time */
    readonly created_at: string
    /** Times the invite has been used */
    readonly uses: number
    /** Maximum allowed uses, 0 for unlimited */
    readonly max_uses: number
    /** Maximum lifetime in seconds for guild invites, 0 for unlimited */
    readonly max_age?: number
}

/**
 * A GUILD_MEMBERS_CHUNK dispatch payload answering opcode 8 Request Guild Members
 *
 * @category Testing
 */
export interface WireMemberChunk {
    /** Community snowflake ID */
    readonly guild_id: string
    /** Members delivered in this chunk, without guild_id */
    readonly members: readonly Omit<WireMember, "guild_id">[]
    /** Zero-based index of this chunk */
    readonly chunk_index: number
    /** Total number of chunks for this request */
    readonly chunk_count: number
    /** Optional presence snapshots when presences were requested */
    readonly presences?: readonly unknown[]
    /** Optional correlation nonce echoed from the opcode 8 command */
    readonly nonce?: string
}

/**
 * A message attachment in the wire shape of received message payloads
 *
 * @category Testing
 */
export interface WireAttachment {
    /** Attachment snowflake ID */
    readonly id: string
    /** Original file name */
    readonly filename: string
    /** File size in bytes */
    readonly size: number
    /** Attachment flag bits */
    readonly flags: number
    /** Optional media MIME type */
    readonly content_type?: string
    /** Optional media CDN download URL */
    readonly url?: string
    /** Optional media proxy URL */
    readonly proxy_url?: string
    /** Optional image or video width in pixels */
    readonly width?: number | null
    /** Optional image or video height in pixels */
    readonly height?: number | null
    /** Optional audio duration in seconds */
    readonly duration?: number | null
    /** Optional voice-note waveform string */
    readonly waveform?: string | null
    /** Optional attachment description */
    readonly description?: string | null
    /** Optional attachment title */
    readonly title?: string | null
    /** Whether the attachment is flagged NSFW */
    readonly nsfw?: boolean
}

/**
 * Emoji identity inside a wire reaction dispatch
 *
 * @category Testing
 */
export interface WireReactionEmoji {
    /** Unicode character or custom emoji name */
    readonly name: string
    /** Custom emoji snowflake ID, omitted for Unicode emoji */
    readonly id?: string
    /** Whether a custom emoji is animated */
    readonly animated?: boolean
}

/**
 * A MESSAGE_REACTION_ADD dispatch payload in Fluxer wire shape
 *
 * @category Testing
 */
export interface WireReactionAdd {
    /** Reacting account snowflake ID */
    readonly user_id: string
    /** Target channel snowflake ID */
    readonly channel_id: string
    /** Target message snowflake ID */
    readonly message_id: string
    /** Community snowflake ID, omitted in direct messages */
    readonly guild_id?: string
    /** Emoji added by the reaction */
    readonly emoji: WireReactionEmoji
    /** Optional reacting member snapshot in a community */
    readonly member?: WireMember
    /** Optional gateway session identifier */
    readonly session_id?: string
}

/**
 * Overrides for a GUILD_CREATE fixture. The guild field merges into the default community record, and the other fields
 * replace the default body fields
 *
 * @category Testing
 */
export type WireGuildCreateOverrides = WireOverrides<Omit<WireGuildCreate, "properties">> & {
    /** Community record fields merged into the default community, whose ID also becomes the body ID */
    readonly guild?: WireOverrides<WireGuild>
}

/**
 * A set of wire payload builders sharing one deterministic ID sequence.
 * Each builder returns a fresh object whose unspecified fields take sensible defaults linked to one default community,
 * channel and author, so payloads from one set refer to each other without extra setup.
 * IDs come from a counter over a fixed 2026-01-01 creation time, so the same calls in the same order always produce
 * the same IDs and timestamps
 *
 * @category Testing
 */
export interface Fixtures {
    /** The IDs that builders use by default: One community, one text channel, one human author and the test bot account */
    readonly ids: {
        /** Default guild ID for guild, channel, member, message and GUILD_CREATE payloads */
        readonly guild: string
        /** Default text channel ID for channel and message payloads, also the community's system channel */
        readonly channel: string
        /** Default human account ID for user, member and message author payloads, also the community owner */
        readonly user: string
        /** The test bot account ID, reported in READY by test clients */
        readonly bot: string
    }
    /** Return the next unused snowflake ID from this set's sequence. Each call returns a new, larger ID */
    nextId(): string
    /** Build a human account, by default the default author */
    user(overrides?: WireOverrides<WireUser>): WireUser
    /** Build the test bot account, the user that test clients report in READY */
    botUser(overrides?: WireOverrides<WireUser>): WireUser
    /** Build a community record, by default the default community owned by the default author */
    guild(overrides?: WireOverrides<WireGuild>): WireGuild
    /**
     * Build a GUILD_CREATE body for the default community, as sent after READY once the session is running.
     * By default it holds the everyone role, the default text channel and the bot's own membership with a full user.
     * The startup burst after READY lists member users by ID only, so it differs: Override members to describe it
     */
    guildCreate(overrides?: WireGuildCreateOverrides): WireGuildCreate
    /** Build a community text channel, by default the default channel in the default community */
    channel(overrides?: WireOverrides<WireChannel>): WireChannel
    /**
     * Build a public thread with a new ID in the default channel, started by the default author, active and without
     * the bot's membership. Pass type 12 for a private thread, whose default metadata then includes invitable, or a
     * member field to describe the bot's membership
     */
    thread(overrides?: WireOverrides<WireThread>): WireThread
    /**
     * Build a forum channel with a new ID in the default community, without tags. Pass type 16 for a media channel,
     * which then leaves out default_forum_layout as Fluxer does
     */
    forumChannel(overrides?: WireOverrides<WireForumChannel>): WireForumChannel
    /**
     * Build an incoming webhook with a new ID in the default channel, created by the default author. Its token has the
     * shape of a real one, differs for each ID and opens nothing. Pass type 2 for a webhook that follows an
     * announcement channel, which has no token
     */
    webhook(overrides?: WireOverrides<WireWebhook>): WireWebhook
    /** Build a role with a new ID in the default community's role list, without permissions */
    role(overrides?: WireOverrides<WireRole>): WireRole
    /** Build a membership of the default author in the default community, carrying guild_id as member events do */
    member(overrides?: WireOverrides<WireMember>): WireMember
    /** Build a message with a new ID from the default author in the default channel and community */
    message(overrides?: WireOverrides<WireMessage>): WireMessage
    /** Build a VOICE_SERVER_UPDATE grant for the default channel and community, defaulting to a server-relayed grant */
    voiceServerUpdate(overrides?: WireOverrides<WireVoiceServerUpdate>): WireVoiceServerUpdate
    /** Build a VOICE_SIGNAL relay from the default author in the default channel and community */
    voiceSignal(overrides?: WireOverrides<WireVoiceSignal>): WireVoiceSignal
    /** Build a direct-message channel with a new ID and the default author as recipient */
    dmChannel(overrides?: WireOverrides<WireDmChannel>): WireDmChannel
    /** Build a channel permission overwrite targeting the default community everyone role */
    overwrite(overrides?: WireOverrides<WirePermissionOverwrite>): WirePermissionOverwrite
    /** Build an audit-log entry with a new ID acted by the default author on the default community */
    auditLogEntry(overrides?: WireOverrides<WireAuditLogEntry>): WireAuditLogEntry
    /** Build a VOICE_STATE_UPDATE payload for the default author in the default channel and community */
    voiceState(overrides?: WireOverrides<WireVoiceState>): WireVoiceState
    /** Build a live stage instance with a new ID in the default channel and community */
    stageInstance(overrides?: WireOverrides<WireStageInstance>): WireStageInstance
    /** Build a guild invite with metadata targeting the default channel and community */
    invite(overrides?: WireOverrides<WireInvite>): WireInvite
    /** Build a GUILD_MEMBERS_CHUNK payload for the default community containing the default author */
    memberChunk(overrides?: WireOverrides<WireMemberChunk>): WireMemberChunk
    /** Build a received message attachment with a new ID */
    attachment(overrides?: WireOverrides<WireAttachment>): WireAttachment
    /** Build a MESSAGE_REACTION_ADD payload from the default author in the default channel and community */
    reactionAdd(overrides?: WireOverrides<WireReactionAdd>): WireReactionAdd
    /** Decoded camelCase SDK model fixture builders sharing this set's deterministic ID sequence */
    readonly decoded: ModelFixtures
}

function validateOverrides(overrides: unknown): void {
    if (overrides !== undefined && (typeof overrides !== "object" || overrides === null || Array.isArray(overrides)))
        throw new TypeError("Fixture overrides must be a plain object of wire fields")
}

function merge<T>(defaults: T, overrides: WireOverrides<T> | undefined): T {
    validateOverrides(overrides)
    if (overrides === undefined) return defaults
    return { ...defaults, ...overrides } as T
}

/**
 * Create an independent fixture set whose ID sequence starts from the beginning.
 * Use one set per test, or the fixtures property of a test client, when IDs must not depend on other tests
 *
 * @example
 * ```ts
 * import { createFixtures } from "@neontechspace/fluxerly/testing"
 * const fixtures = createFixtures()
 * export const command = fixtures.message({ content: "!ping" })
 * ```
 *
 * @category Testing
 */
export function createFixtures(): Fixtures {
    let sequence = 0n
    const nextId = () => String(((fixtureTimeMs - snowflakeEpochMs) << 22n) + ++sequence)
    const ids = Object.freeze({ guild: nextId(), channel: nextId(), user: nextId(), bot: nextId() })
    const user = (overrides?: WireOverrides<WireUser>): WireUser =>
        merge<WireUser>(
            {
                id: ids.user,
                username: "fixture-user",
                discriminator: "0001",
                global_name: null,
                avatar: null,
                avatar_color: null,
                flags: 0,
            },
            overrides,
        )
    const botUser = (overrides?: WireOverrides<WireUser>): WireUser =>
        merge<WireUser>(user({ id: ids.bot, username: "fixture-bot", discriminator: "0000", bot: true }), overrides)
    const guild = (overrides?: WireOverrides<WireGuild>): WireGuild =>
        merge<WireGuild>(
            {
                id: ids.guild,
                name: "Fixture Guild",
                icon: null,
                banner: null,
                splash: null,
                embed_splash: null,
                splash_card_alignment: 0,
                vanity_url_code: null,
                owner_id: ids.user,
                system_channel_id: ids.channel,
                system_channel_flags: 0,
                rules_channel_id: null,
                afk_channel_id: null,
                afk_timeout: 300,
                max_stage_video_channel_users: 300,
                features: [],
                verification_level: 0,
                mfa_level: 0,
                nsfw_level: 0,
                nsfw: false,
                content_warning_level: 0,
                content_warning_text: null,
                explicit_content_filter: 0,
                default_message_notifications: 0,
                disabled_operations: 0,
            },
            overrides,
        )
    const channel = (overrides?: WireOverrides<WireChannel>): WireChannel =>
        merge<WireChannel>(
            {
                id: ids.channel,
                guild_id: ids.guild,
                type: 0,
                name: "general",
                topic: null,
                position: 0,
                parent_id: null,
                nsfw: false,
                rate_limit_per_user: 0,
                last_message_id: null,
                last_pin_timestamp: null,
                permission_overwrites: [],
            },
            overrides,
        )
    const resolveId = (overrides: { readonly id?: string | undefined } | undefined): string => {
        validateOverrides(overrides)
        return overrides !== undefined && Object.hasOwn(overrides, "id") ? (overrides.id as string) : nextId()
    }
    const thread = (overrides?: WireOverrides<WireThread>): WireThread => {
        const id = resolveId(overrides)
        const isPrivate = overrides?.type === 12
        return merge<WireThread>(
            {
                id,
                guild_id: ids.guild,
                type: 11,
                parent_id: ids.channel,
                owner_id: ids.user,
                name: "fixture-thread",
                last_message_id: null,
                last_pin_timestamp: null,
                rate_limit_per_user: 0,
                flags: 0,
                thread_metadata: {
                    archived: false,
                    auto_archive_duration: 4320,
                    archive_timestamp: fixtureTimestamp,
                    locked: false,
                    ...(isPrivate ? { invitable: true } : {}),
                    create_timestamp: fixtureTimestamp,
                },
                message_count: 0,
                total_message_sent: 0,
                member_count: 1,
            },
            overrides,
        )
    }
    const forumChannel = (overrides?: WireOverrides<WireForumChannel>): WireForumChannel =>
        merge<WireForumChannel>(
            {
                id: resolveId(overrides),
                guild_id: ids.guild,
                type: 15,
                name: "fixture-forum",
                topic: null,
                position: 1,
                parent_id: null,
                nsfw: false,
                rate_limit_per_user: 0,
                last_message_id: null,
                last_pin_timestamp: null,
                permission_overwrites: [],
                flags: 0,
                available_tags: [],
                default_reaction_emoji: null,
                default_sort_order: null,
                ...(overrides?.type === 16 ? {} : { default_forum_layout: 0 }),
                default_tag_setting: "match_some",
                default_auto_archive_duration: null,
                default_thread_rate_limit_per_user: 0,
            },
            overrides,
        )
    const webhook = (overrides?: WireOverrides<WireWebhook>): WireWebhook => {
        const id = resolveId(overrides)
        return merge<WireWebhook>(
            {
                id,
                type: 1,
                guild_id: ids.guild,
                channel_id: ids.channel,
                name: "fixture-webhook",
                avatar: null,
                ...(overrides?.type === 2 ? {} : { token: `fixtureWebhookToken${id.padStart(45, "0")}` }),
                user: user(),
            },
            overrides,
        )
    }
    const role = (overrides?: WireOverrides<WireRole>): WireRole =>
        merge<WireRole>(
            {
                id: resolveId(overrides),
                name: "fixture-role",
                color: 0,
                position: 1,
                hoist_position: null,
                permissions: "0",
                hoist: false,
                mentionable: false,
                managed: false,
                icon: null,
                unicode_emoji: null,
            },
            overrides,
        )
    const member = (overrides?: WireOverrides<WireMember>): WireMember =>
        merge<WireMember>(
            {
                guild_id: ids.guild,
                user: user(),
                nick: null,
                avatar: null,
                banner: null,
                accent_color: null,
                roles: [],
                joined_at: fixtureTimestamp,
                mute: false,
                deaf: false,
                communication_disabled_until: null,
            },
            overrides,
        )
    const guildCreate = (overrides?: WireGuildCreateOverrides): WireGuildCreate => {
        const { guild: guildOverrides, ...body } = overrides ?? {}
        const properties = guild(guildOverrides)
        const { guild_id: _, ...botMember } = member({ guild_id: properties.id, user: botUser() })
        return merge<WireGuildCreate>(
            {
                id: properties.id,
                properties,
                roles: [role({ id: properties.id, name: "@everyone", position: 0 })],
                channels: [channel({ guild_id: properties.id })],
                threads: [],
                emojis: [],
                stickers: [],
                members: [botMember],
                member_count: 2,
                online_count: 1,
                presences: [],
                voice_states: [],
                joined_at: fixtureTimestamp,
                unavailable: false,
            },
            body,
        )
    }
    const message = (overrides?: WireOverrides<WireMessage>): WireMessage =>
        merge<WireMessage>(
            {
                id: resolveId(overrides),
                channel_id: ids.channel,
                guild_id: ids.guild,
                author: user(),
                type: 0,
                flags: 0,
                content: "fixture message",
                timestamp: fixtureTimestamp,
                edited_timestamp: null,
                pinned: false,
                mention_everyone: false,
                tts: false,
                mentions: [],
                mention_roles: [],
                embeds: [],
                attachments: [],
                stickers: [],
            },
            overrides,
        )
    const voiceServerUpdate = (overrides?: WireOverrides<WireVoiceServerUpdate>): WireVoiceServerUpdate =>
        merge<WireVoiceServerUpdate>(
            {
                connection_id: "fixture-voice-connection",
                channel_id: ids.channel,
                guild_id: ids.guild,
                endpoint: "wss://voice.example.test",
                token: "fixture-only-voice-token",
            },
            overrides,
        )
    const voiceSignal = (overrides?: WireOverrides<WireVoiceSignal>): WireVoiceSignal =>
        merge<WireVoiceSignal>(
            {
                guild_id: ids.guild,
                channel_id: ids.channel,
                from: "fixture-peer-connection",
                user_id: ids.user,
                data: { type: "offer", sdp: "v=0" },
            },
            overrides,
        )
    const dmChannel = (overrides?: WireOverrides<WireDmChannel>): WireDmChannel =>
        merge<WireDmChannel>(
            {
                id: resolveId(overrides),
                type: 1,
                recipients: [user()],
                name: null,
                icon: null,
                owner_id: null,
                last_message_id: null,
            },
            overrides,
        )
    const overwrite = (overrides?: WireOverrides<WirePermissionOverwrite>): WirePermissionOverwrite =>
        merge<WirePermissionOverwrite>(
            {
                id: ids.guild,
                type: 0,
                allow: "0",
                deny: "0",
            },
            overrides,
        )
    const auditLogEntry = (overrides?: WireOverrides<WireAuditLogEntry>): WireAuditLogEntry =>
        merge<WireAuditLogEntry>(
            {
                id: resolveId(overrides),
                action_type: 1,
                user_id: ids.user,
                target_id: ids.guild,
            },
            overrides,
        )
    const voiceState = (overrides?: WireOverrides<WireVoiceState>): WireVoiceState =>
        merge<WireVoiceState>(
            {
                guild_id: ids.guild,
                channel_id: ids.channel,
                user_id: ids.user,
                connection_id: "fixture-voice-connection",
                session_id: "fixture-voice-session",
                deaf: false,
                mute: false,
                self_deaf: false,
                self_mute: false,
                is_mobile: false,
                suppress: false,
                request_to_speak_timestamp: null,
                self_video: false,
                self_stream: false,
                e2ee_capable: false,
                p2p: false,
                version: 0,
                viewer_stream_keys: [],
            },
            overrides,
        )
    const stageInstance = (overrides?: WireOverrides<WireStageInstance>): WireStageInstance =>
        merge<WireStageInstance>(
            {
                id: resolveId(overrides),
                guild_id: ids.guild,
                channel_id: ids.channel,
                topic: "Fixture Stage",
                privacy_level: 2,
                discoverable_disabled: false,
                guild_scheduled_event_id: null,
            },
            overrides,
        )
    const invite = (overrides?: WireOverrides<WireInvite>): WireInvite =>
        merge<WireInvite>(
            {
                code: "fixture-invite",
                type: 0,
                guild: {
                    id: ids.guild,
                    name: "Fixture Guild",
                    icon: null,
                    features: [],
                },
                channel: {
                    id: ids.channel,
                    type: 0,
                    name: "general",
                },
                inviter: user(),
                member_count: 2,
                presence_count: 1,
                temporary: false,
                expires_at: null,
                created_at: fixtureTimestamp,
                uses: 0,
                max_uses: 0,
                max_age: 86_400,
            },
            overrides,
        )
    const memberChunk = (overrides?: WireOverrides<WireMemberChunk>): WireMemberChunk => {
        const { guild_id: _, ...chunkMember } = member()
        return merge<WireMemberChunk>(
            {
                guild_id: ids.guild,
                members: [chunkMember],
                chunk_index: 0,
                chunk_count: 1,
            },
            overrides,
        )
    }
    const attachment = (overrides?: WireOverrides<WireAttachment>): WireAttachment => {
        const id = resolveId(overrides)
        const hasId = typeof id === "string" && id.length > 0
        return merge<WireAttachment>(
            {
                id,
                filename: "fixture.txt",
                size: 12,
                flags: 0,
                content_type: "text/plain",
                ...(hasId
                    ? {
                          url: `https://fluxerusercontent.com/attachments/${ids.channel}/${id}/fixture.txt`,
                          proxy_url: `https://fluxerusercontent.com/attachments/${ids.channel}/${id}/fixture.txt`,
                      }
                    : {}),
            },
            overrides,
        )
    }
    const reactionAdd = (overrides?: WireOverrides<WireReactionAdd>): WireReactionAdd => {
        validateOverrides(overrides)
        return merge<WireReactionAdd>(
            {
                user_id: ids.user,
                channel_id: ids.channel,
                message_id:
                    overrides !== undefined && Object.hasOwn(overrides, "message_id")
                        ? (overrides.message_id as string)
                        : nextId(),
                guild_id: ids.guild,
                emoji: { name: "👍" },
            },
            overrides,
        )
    }
    const decoded = buildModelFixtures({ ids, nextId, timestamp: fixtureTimestamp })
    return Object.freeze({
        ids,
        nextId,
        user,
        botUser,
        guild,
        guildCreate,
        channel,
        thread,
        forumChannel,
        webhook,
        role,
        member,
        message,
        voiceServerUpdate,
        voiceSignal,
        dmChannel,
        overwrite,
        auditLogEntry,
        voiceState,
        stageInstance,
        invite,
        memberChunk,
        attachment,
        reactionAdd,
        decoded,
    })
}

/**
 * Create a set of typed decoded camelCase SDK model fixture builders (User, Guild, GuildChannel, GuildThreadChannel,
 * GuildRole, GuildMember, Message and GuildVoiceState) so unit tests need no type casts.
 * Pass an existing {@link Fixtures} set to share its deterministic snowflake IDs, or omit it to start a fresh sequence
 *
 * @example
 * ```ts
 * import { createModelFixtures } from "@neontechspace/fluxerly/testing"
 * const models = createModelFixtures()
 * export const member = models.member({ nickname: "Moderator" })
 * ```
 *
 * @category Testing
 */
export function createModelFixtures(base?: Fixtures): ModelFixtures {
    if (base !== undefined) {
        if (typeof base !== "object" || base === null || !("decoded" in base))
            throw new TypeError("Base fixtures must be created with createFixtures()")
        return base.decoded
    }
    return createFixtures().decoded
}

/**
 * A shared fixture set for quick payloads. Its ID sequence continues across every caller in the process, so prefer
 * createFixtures or a test client's fixtures when a test compares exact message or role IDs
 *
 * @example
 * ```ts
 * import { fixtures } from "@neontechspace/fluxerly/testing"
 * export const ping = fixtures.message({ content: "!ping" })
 * ```
 *
 * @category Testing
 */
export const fixtures: Fixtures = createFixtures()
