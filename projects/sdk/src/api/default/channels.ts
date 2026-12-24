import type { CountOperationFailure, ChannelMemberCountsResult } from "#sdk/counts"
import type { ResultAsync } from "neverthrow"
import type {
    PermissionOverwrite,
    GuildChannel,
    ChannelCreate,
    ChannelEdit,
    ChannelPosition,
    ChannelFollowInput,
    FollowedChannel,
    ChannelFollowerStats,
    ChannelOperationFailure,
    ForumTagInput,
    GuildForumChannel,
    GuildMediaChannel,
    GuildThreadChannel,
} from "#sdk/channels"
import type { CancelledError, ConfigurationError } from "#sdk/errors"
import type { RequestOptions, AuditedRequestOptions, ChannelDeleteOptions } from "./options.js"

/**
 * Read, create and change community channels, with optional local cache lookup.
 * Use directMessages for private conversations instead.
 * Most methods use HTTP without a gateway connection.
 * The fetchMemberCounts method requires a ready gateway
 *
 * @remarks
 * Supply decimal community-channel IDs.
 * ID-based writes do not fetch first to verify channel type.
 * Requests share the client's REST or upload slots across assigned shards, four per local shard by default, up to 64 (rest.concurrency).
 * Attachment-download slots are separate, four by default (rest.mediaConcurrency).
 * Both pools together allow 256 waiting requests or 64 MiB of queued JSON by default (rest.maxQueued and rest.queuedJsonMaxBytes).
 * The default deadline, rest.defaultTimeoutMs (30,000 ms unless configured), includes capacity, rate-limit and retry waits.
 * Eligible reads retry transport and HTTP 500, 502, 503 or 504 failures at most twice
 *
 * Writes retry only confirmed HTTP 429 rejection.
 * Input, permission, not-found and malformed responses do not retry
 *
 * Inputs are copied when called.
 * Permission values use bigint and are sent as decimal JSON strings.
 * Fluxer enforces permissions and restrictions on granting flags.
 * Targeted role and member overwrites require ManageRoles.
 * A dispatched channel change removes the written channel from the enabled channel cache, with its threads when the change deletes the channel or converts its type,
 * and with the forum posts that apply a tag it removes, as deleteForumTag and an edit with availableTags can, because Fluxer drops removed tags from posts without a thread update.
 * A change to a category, or one that names a community, such as create or reorder, removes that community's cached channels.
 * A change to a channel the cache does not hold removes every cached channel, because its community is unknown.
 * Local input failure before dispatch preserves the cache, and a change rejected after dispatch removes the same entries.
 * No write is followed by an automatic confirmation fetch.
 * The follow, create, edit, delete, reorder, permission-overwrite and forum-tag mutations accept a raw audit reason through
 * AuditedRequestOptions. Read operations reject auditReason instead of sending a meaningless header.
 * Expected failures return ChannelOperationError or ClientClosedError.
 * Abort returns CancelledError after cleanup.
 * Unexpected failures reject with SdkDefect
 *
 * @category Channels
 */
export interface Channels {
    /**
     * Follow an announcement channel into the supplied community text channel and return frozen source and webhook IDs.
     * The source must be viewable, have type Announcement and belong to a community with announcements enabled.
     * The target must have type Text, with ViewChannel and ManageWebhooks on that channel plus community-level ManageWebhooks.
     * Fluxer enforces webhook capacity and rejects duplicate source-to-target follows
     *
     * An adult source requires an adult target. A content-warning source requires an adult or content-warning target.
     * These settings include inherited category and community restrictions, checked by Fluxer without an SDK prefetch.
     * Success creates a channel-follower webhook and emits Webhooks Update for the target.
     * Fluxer also attempts a ChannelFollowAdd notice in the target, but a notice failure does not fail the follow.
     * Neither gateway delivery nor notice creation is confirmed by this result.
     * Use client.webhooks.delete with the returned webhookId to stop following
     *
     * The auditReason option is consumed by the created webhook's audit entry.
     * A lost or malformed response can leave the follow created and is never resent automatically.
     * Inspect the target's webhooks before retrying an unknown outcome
     */
    follow(
        channelId: string,
        input: ChannelFollowInput,
        options?: AuditedRequestOptions,
    ): ResultAsync<FollowedChannel, ChannelOperationFailure | CancelledError | ConfigurationError>
    /**
     * Fetch frozen channel and distinct community follower counts for a viewable announcement channel.
     * Fluxer can cache these counts for up to 60 seconds, so they need not include the latest follow changes.
     * This does not populate channel caches or subscribe to changes. The auditReason option is not supported
     */
    fetchFollowerStats(
        channelId: string,
        options?: RequestOptions,
    ): ResultAsync<ChannelFollowerStats, ChannelOperationFailure | CancelledError | ConfigurationError>
    /**
     * Request fresh member counts for 1–25 channels in one community over the connected gateway.
     * Use distinct positive decimal channel IDs without leading zeros, no greater than "9223372036854775807".
     * The community ID must satisfy the same bound.
     * The IDs are copied when execution starts
     *
     * The community must have a ready shard assigned to this client, or the call fails with notConnected instead of listing omitted channels.
     * Fluxer requires ViewChannel and ViewChannelMembers.
     * The result has frozen counts and omittedChannelIds in requested order.
     * Omission means unavailable, not zero, and does not explain access or other causes.
     * When the bot is the community owner or holds Administrator, Fluxer's gateway returns memberCount 0 and onlineCount 0 for unknown channel IDs instead of omitting them, while non-administrator bots and thread IDs are omitted
     *
     * The guilds.fetchCounts method's four shared gateway slots, default 30,000 ms deadline and failure rules apply.
     * There is no waiting queue for request slots, implicit connection, REST fallback, cache write or retry.
     * Commands may wait for gateway pacing, and a full internal command queue fails with busy.
     * Only a gap on this community's shard fails the request.
     * Counts are separate visibility-filtered observations, not a subscription or a cross-channel snapshot.
     * Cancellation or deadline expiry withdraws an unsent command and releases local request capacity.
     * Work already sent to Fluxer cannot be withdrawn
     */
    fetchMemberCounts(
        guildId: string,
        channelIds: readonly string[],
        options?: RequestOptions,
    ): ResultAsync<ChannelMemberCountsResult, CountOperationFailure | CancelledError | ConfigurationError>
    /**
     * Look up a community channel in the enabled cache, without an HTTP request or a connection.
     * The result is undefined when caching is disabled or the entry is absent, expired or evicted.
     * The result can be a thread, forum channel or media channel, so compare type or use isThreadChannel before reading
     * fields that only some shapes have.
     * A hit may be stale and becomes more recently used without extending expiry.
     * Use fetch for a remote read.
     * An invalid ID is misuse: The default API throws ChannelOperationError with reason input and the native API dies with it.
     * A closing or closed client has no cache, so the result is undefined
     *
     * @remarks
     * Returns the value synchronously.
     * Unexpected failures throw SdkDefect
     */
    get(channelId: string): GuildChannel | undefined
    /**
     * Look up every unexpired cached thread whose parent channel matches `parentId`, without a request.
     * Returns an empty frozen list when `cache.channels` is disabled, the client is closed, or no cached threads belong
     * to that parent channel.
     * An invalid parent ID is misuse: The default API throws ChannelOperationError with reason input and the native API
     * dies with it
     *
     * @remarks
     * Returns the value synchronously.
     * Unexpected failures throw SdkDefect
     */
    getChildThreads(parentId: string): readonly GuildThreadChannel[]
    /**
     * Fetch a community channel by decimal ID and return a frozen snapshot.
     * The ID can name a thread or a forum post, which returns a thread shape, so compare type or use isThreadChannel
     * before reading fields that only some shapes have. A thread has no permission overwrites of its own.
     * A private-channel response fails with a typed response error.
     * Permission overwrites describe explicit settings, not inherited or effective permissions.
     * This neither connects the gateway nor populates a complete community-channel list
     */
    fetch(
        channelId: string,
        options?: RequestOptions,
    ): ResultAsync<GuildChannel, ChannelOperationFailure | CancelledError | ConfigurationError>
    /**
     * Return a community channel from the enabled channel cache when present, or fetch it remotely while coalescing
     * concurrent misses for the same channelId onto one in-flight request.
     * Each caller keeps its own deadline and cancellation boundary. Cancelling one caller detaches only that caller,
     * while cancelling the last waiter cancels the underlying fetch.
     * Invalid input or options fail before joining any in-flight request
     */
    getOrFetch(
        channelId: string,
        options?: RequestOptions,
    ): ResultAsync<GuildChannel, ChannelOperationFailure | CancelledError | ConfigurationError>
    /**
     * Fetch the community channels currently visible to the bot, without pagination.
     * The returned list is a point-in-time snapshot, not a subscription or completeness guarantee.
     * It never includes threads, which Fluxer lists separately: Use threads.fetchActive for the active ones.
     * No members, roles, private channels or missing overwrite targets are fetched
     */
    fetchAll(
        guildId: string,
        options?: RequestOptions,
    ): ResultAsync<readonly GuildChannel[], ChannelOperationFailure | CancelledError | ConfigurationError>
    /**
     * Return a community's non-thread channels from the enabled channel cache when a complete community channel
     * snapshot is currently cached, or fetch them remotely via `channels.fetchAll` while coalescing concurrent misses
     * for the same community onto one in-flight request.
     * Each caller keeps its own deadline and cancellation boundary. Cancelling one caller detaches only that caller,
     * while cancelling the last waiter cancels the underlying fetch.
     * Invalid input or options fail before joining any in-flight request
     */
    getAllOrFetch(
        guildId: string,
        options?: RequestOptions,
    ): ResultAsync<readonly GuildChannel[], ChannelOperationFailure | CancelledError | ConfigurationError>
    /**
     * Create a supported community channel and return its frozen server snapshot.
     * Fluxer chooses the initial position.
     * Omitting permissionOverwrites inherits the selected parent category's overwrites.
     * An empty [] creates no explicit overwrites, which does not make a channel private.
     * Explicit overwrites use Fluxer's required feature opt-in for ViewChannelMembers.
     * Unless the bot has Administrator, each overwrite can allow only permissions the bot has in the parent category, or
     * in the community when there is no parent, and Fluxer answers missingPermissions otherwise. Denies are not checked.
     * Use permissionBits.refusedGrants to see beforehand which bits Fluxer would refuse.
     * Each allow and deny mask must be from 0n through 9_223_372_036_854_775_807n, and invalid masks fail before dispatch.
     * The example denies ViewChannel to everyone and grants access to the named bot.
     * The application manages the created channel afterward.
     * After an unknown outcome, use fetchAll before deciding whether to create again.
     * The result does not confirm gateway delivery
     *
     * ChannelType.Forum and ChannelType.Media create a channel that holds posts instead of messages. Besides the shared
     * settings, they accept availableTags, defaultReactionEmoji, defaultSortOrder, defaultTagSetting, flags and the two
     * thread defaults, and a forum channel also accepts defaultForumLayout. Text and announcement channels accept only
     * the thread defaults defaultAutoArchiveMinutes and defaultThreadRateLimitPerUser. A setting that the channel type
     * does not accept fails locally.
     * The result of a forum or media creation lists the stored tags, whose IDs Fluxer assigns
     *
     * @example
     * ```ts
     * import { ChannelType, Permissions, type Client } from "@neontechspace/fluxerly"
     * export async function channelExample(client: Client, guildId: string, botId: string) {
     *     const result = await client.channels.create(guildId, {
     *         type: ChannelType.Text,
     *         name: "private-support",
     *         permissionOverwrites: [
     *             { id: guildId, type: "role", allow: 0n, deny: Permissions.ViewChannel },
     *             { id: botId, type: "member", allow: Permissions.ViewChannel | Permissions.SendMessages, deny: 0n },
     *         ],
     *     })
     *     if (result.isErr()) throw result.error
     *     return result.value
     * }
     * ```
     */
    create(
        guildId: string,
        input: ChannelCreate,
        options?: AuditedRequestOptions,
    ): ResultAsync<GuildChannel, ChannelOperationFailure | CancelledError | ConfigurationError>
    /**
     * Change only the supplied channel settings and return the frozen server snapshot.
     * An empty input or unknown field fails locally.
     * Supply parentId to change the parent category, or use reorder for bulk moves and sibling positions. Supply type to convert between Text and Announcement, alone or with other settings.
     * Fluxer requires ManageChannels and rejects converting a text channel that receives follows with CHANNEL_HAS_FOLLOWED_CHANNELS.
     * A thread ID follows Fluxer's thread rules instead, where renaming or archiving another member's thread, changing its
     * slowmode or flags, or any change in a locked thread needs ManageThreads in the parent channel. Prefer threads.edit for threads.
     * Converting Announcement to Text queues asynchronous follower removal.
     * Fluxer emits a complete Channel Update with the new type, which replaces the cached observation before handlers run.
     * This call does not await gateway delivery or follower removal.
     * Omitted permissionOverwrites keeps the old list, and [] clears it.
     * Each replacement allow and deny mask must be from 0n through 9_223_372_036_854_775_807n.
     * Explicit replacement handles setting and clearing ViewChannelMembers through Fluxer's required feature opt-in.
     * Unless the bot has Administrator, each changed overwrite can allow, or stop denying, only permissions the bot has in
     * this channel, and Fluxer answers missingPermissions otherwise.
     * Use permissionBits.refusedGrants to see beforehand which bits Fluxer would refuse.
     * On a category, a permissionOverwrites change also writes each child whose overwrites matched the category's old ones, in separate writes.
     * Fluxer offers no way to leave a child out, and permissionBits.sameOverwrites shows which children match.
     * A failure can leave some children with the old overwrites.
     * A retry may skip them, because Fluxer selects children by comparing with the category's overwrites at the time of that call, so fetch the children again to check.
     * The thread defaults and the forum settings apply to the channel types named on each field. The SDK cannot see the
     * channel's type, so Fluxer ignores a setting that does not belong to it. The availableTags list replaces every tag
     * of a forum or media channel, so channels.createForumTag, editForumTag and deleteForumTag are the safer way to
     * change one tag. Pass a received channel's availableTags back to keep all its tags
     */
    edit(
        channelId: string,
        input: ChannelEdit,
        options?: AuditedRequestOptions,
    ): ResultAsync<GuildChannel, ChannelOperationFailure | CancelledError | ConfigurationError>
    /**
     * Delete a community channel, succeeding with no value after HTTP 204.
     * Pass deleteMessages: true to also request deletion of the authenticated account's messages in the channel.
     * No gateway event is awaited and no prior channel existence is proven.
     * The SDK does not fetch the ID first.
     * Fluxer deletes the channel's invites, webhooks, attachments and messages, and detaches a category's children, before it deletes the channel itself.
     * A channel that still exists after a failure may already have lost any of these.
     * A lost response or timeout after dispatch can leave it deleted.
     * Fluxer can also delete a thread and then answer RESOURCE_LOCKED. The SDK then asks again after the wait, and a
     * notFound failure has the outcome unknown, because the first request may have deleted it
     */
    delete(
        channelId: string,
        options?: ChannelDeleteOptions,
    ): ResultAsync<void, ChannelOperationFailure | CancelledError | ConfigurationError>
    /**
     * Submit community-channel moves, succeeding with no value after HTTP 204.
     * Fluxer takes at most 10,000 moves in one call, and a longer list fails before sending.
     * Fluxer applies moves sequentially and may normalize positions.
     * The syncPermissionsOnMove option copies the destination category's overwrites, and applies only to a move into another category.
     * Fluxer copies them after each move, so a failed copy leaves that channel moved without them.
     * Unless the bot has Administrator, the copied overwrites can allow, or stop denying, only permissions the bot has in
     * the moved channel, and the copy fails with missingPermissions otherwise.
     * Use permissionBits.refusedGrants to see beforehand which bits Fluxer would refuse.
     * A bulk channel event can arrive before that copy finishes.
     * Failures can leave partial movement because this is not a transaction, and the error does not list the moves that finished.
     * Use fetchAll afterward when final order matters, and after a failure to read the actual order and parents before sending moves again.
     * The Communities & permissions guide shows how to keep the failure while reading them.
     * Fluxer currently accepts auditReason on this route without retaining it in an audit entry.
     * No reordered list is invented locally
     */
    reorder(
        guildId: string,
        positions: readonly ChannelPosition[],
        options?: AuditedRequestOptions,
    ): ResultAsync<void, ChannelOperationFailure | CancelledError | ConfigurationError>
    /**
     * Replace one explicit role or member permission overwrite.
     * Supply the target ID and raw bigint allow and deny flags.
     * Each mask must be from 0n through 9_223_372_036_854_775_807n, and larger received masks cannot be written unchanged.
     * HTTP 204 succeeds with no value.
     * Fluxer requires ManageRoles and uses a feature opt-in to set or clear ViewChannelMembers.
     * Unless the bot has Administrator, the overwrite can allow, or stop denying, only permissions the bot has in this
     * channel, and Fluxer answers missingPermissions otherwise.
     * To see beforehand which bits Fluxer would refuse, pass permissionBits.refusedGrants the current overwrite, the new
     * one and the bot's bits in this channel, from permissions.fetch with a channelId or from permissions.fetchChannels.
     * On a category, Fluxer writes the category first and then each child whose overwrites matched the category's old ones, in separate writes.
     * Fluxer offers no way to leave a child out, and permissionBits.sameOverwrites shows which children match.
     * A failure can leave some children with the old overwrites.
     * A retry may skip them, because Fluxer selects children by comparing with the category's overwrites at the time of that call, so fetch the children again to check.
     * No target fetch or inherited-permission calculation is performed
     */
    setPermissionOverwrite(
        channelId: string,
        input: PermissionOverwrite,
        options?: AuditedRequestOptions,
    ): ResultAsync<void, ChannelOperationFailure | CancelledError | ConfigurationError>
    /**
     * Remove one explicit permission overwrite by decimal role or member target ID.
     * Other overwrites remain unchanged.
     * HTTP 204 succeeds with no value.
     * Fluxer requires ManageRoles. Unless the bot has Administrator, it can remove an overwrite only when it has every
     * permission that the overwrite denies in this channel, and Fluxer answers missingPermissions otherwise.
     * To check beforehand, call permissionBits.refusedGrants with the overwrite as current and undefined as next.
     * On a category, Fluxer writes the category first and then each child whose overwrites matched the category's old ones, in separate writes.
     * Fluxer offers no way to leave a child out, and permissionBits.sameOverwrites shows which children match.
     * A failure can leave some children with the old overwrites.
     * A retry may skip them, because Fluxer selects children by comparing with the category's overwrites at the time of that call, so fetch the children again to check.
     * An unknown outcome needs an explicit follow-up read
     */
    removePermissionOverwrite(
        channelId: string,
        targetId: string,
        options?: AuditedRequestOptions,
    ): ResultAsync<void, ChannelOperationFailure | CancelledError | ConfigurationError>
    /**
     * Add one tag to a forum or media channel and return the frozen updated channel.
     * Fluxer requires ManageChannels, assigns the tag's ID, and rejects a tag whose name another tag of the channel
     * already uses, a custom emoji that the community does not have, and a channel that already has 20 tags. Find the new
     * tag by name in the result's availableTags.
     * Fluxer applies the tag like a channel edit, so it emits a Channel Update and an audit-log entry.
     * The SDK reads nothing first, so a channel that is not a forum or media channel fails with Fluxer's rejection.
     * After an unknown outcome, fetch the channel before adding the tag again, because the name is already taken when
     * the first attempt applied
     */
    createForumTag(
        channelId: string,
        input: ForumTagInput,
        options?: AuditedRequestOptions,
    ): ResultAsync<GuildForumChannel | GuildMediaChannel, ChannelOperationFailure | CancelledError | ConfigurationError>
    /**
     * Replace one tag of a forum or media channel and return the frozen updated channel.
     * This is a full replacement: A moderated value or emoji that the input leaves out becomes false or none instead of
     * keeping its old value, so read the tag first to change only one of its settings.
     * The tag keeps its ID and the posts that carry it.
     * Fluxer requires ManageChannels and rejects a tag ID that the channel does not have, a name that another tag
     * already uses, and a change that would leave a channel with ChannelFlags.RequireTag without a tag that is not moderated.
     * The call is otherwise an availableTags edit, as createForumTag describes
     */
    editForumTag(
        channelId: string,
        tagId: string,
        input: ForumTagInput,
        options?: AuditedRequestOptions,
    ): ResultAsync<GuildForumChannel | GuildMediaChannel, ChannelOperationFailure | CancelledError | ConfigurationError>
    /**
     * Delete one tag from a forum or media channel and return the frozen updated channel.
     * Posts that carried the tag stop showing it.
     * Fluxer requires ManageChannels and rejects a tag ID that the channel does not have, which includes a tag that an
     * earlier call already deleted, and the deletion of the last tag that is not moderated while the channel has
     * ChannelFlags.RequireTag.
     * The call is otherwise an availableTags edit, as createForumTag describes
     */
    deleteForumTag(
        channelId: string,
        tagId: string,
        options?: AuditedRequestOptions,
    ): ResultAsync<GuildForumChannel | GuildMediaChannel, ChannelOperationFailure | CancelledError | ConfigurationError>
}
