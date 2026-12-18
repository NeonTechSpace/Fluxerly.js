import type {
    DirectMessageChannel,
    DirectMessageCloseOptions,
    DirectMessageGroupEdit,
    DirectMessageLatestMessages,
    UserOperationFailure,
} from "#sdk/users"
import type * as Effect from "effect/Effect"
import type { MessageBuilder } from "#sdk/builders"
import type { SendError } from "#sdk/message-errors"
import type { Message, MessageCore, ReplyInput } from "#sdk/messages"
import type { RequestOptions } from "#sdk/client"

/** Open private conversations, send messages or manage existing groups.
 * Methods return Effects with the client's default deadline (rest.defaultTimeoutMs, 30,000 ms unless configured) and at most two eligible transient read retries.
 * Writes retry only confirmed rate-limit rejection, never an unknown outcome. No gateway connection is required.
 * Cancellation and unexpected faults remain in Cause rather than becoming UserOperationError
 *
 * @category Users and DMs
 */
export interface DirectMessages<M extends MessageCore = Message> {
    /**
     * Open or reopen a one-to-one conversation with a user, then send a message.
     * A plain string sends only that text, as shorthand for `{ content }`, and a ready MessageBuilder can be passed directly.
     * The whole operation uses one deadline, and mentions are disabled by default.
     * Message metadata and data bytes are prepared before opening the conversation.
     * An anonymous poll fails locally before opening a one-to-one conversation.
     * File and stream sources are captured, not copied, and read later when uploads start, using messages.send's size, upload-budget and cleanup rules.
     * An inline multipart 429 does not replay file or stream sources.
     * MessageError with outcome notDispatched does not mean opening the conversation was undone.
     * A send with an unknown outcome is never repeated automatically.
     * The opened conversation is cached under the same conditions as open.
     * Reply references are not accepted here.
     * Use messages.reply with an existing channel and message reference
     *
     * @example
     * ```ts
     * import { Effect } from "effect"
     * import type { Client } from "@neontechspace/fluxerly/effect"
     * export const notifyUserExample = (client: Client, userId: string) => Effect.gen(function* () {
     *     const user = yield* client.users.fetch(userId)
     *     return yield* client.directMessages.send(user.id, { content: `Hello ${user.displayName ?? user.username}` })
     * })
     * ```
     */
    send(
        userId: string,
        input: ReplyInput | MessageBuilder<true> | string,
        options?: RequestOptions,
    ): Effect.Effect<M, SendError>
    /**
     * Look up a private channel in the optional cache using its decimal ID, without a request.
     * A hit may be stale and becomes more recently used without extending its age.
     * A miss produces undefined.
     * An invalid ID is misuse: The default API throws UserOperationError with reason input and the native API dies with it.
     * A closing or closed client has no cache, so the result is undefined
     */
    get(id: string): Effect.Effect<DirectMessageChannel | undefined>
    /**
     * Open or reopen a one-to-one conversation with the selected user.
     * The result is a private channel, not proof a message can be delivered.
     * Privacy checks can still prevent sending after opening succeeds.
     * With the direct-message cache enabled, the channel ID is unknown until the response arrives, so some concurrent direct-message cache changes keep the result out of the cache.
     * Examples are a directMessages.fetch call and a direct-message update event.
     * A successful opening replaces only the returned channel's cached snapshot and keeps other cached private channels.
     * Invalid input and confirmed rejections leave the cache intact. An unknown outcome clears the direct-message
     * cache because the affected channel is unknown
     */
    open(userId: string, options?: RequestOptions): Effect.Effect<DirectMessageChannel, UserOperationFailure>
    /**
     * Create a group direct message with up to 99 other users. An empty array starts a group with only the bot.
     * Pass distinct decimal IDs, excluding the bot. Invalid IDs, duplicates and longer lists fail locally.
     * Fluxer checks that recipients share a community with the bot and allow group invitations.
     * An instance can enforce a lower member limit that counts the bot.
     * The response must be a group conversation. Cache handling follows open, including preserving cached
     * conversations on confirmed rejection and clearing the direct-message cache on an unknown outcome
     */
    openGroup(
        recipientIds: readonly string[],
        options?: RequestOptions,
    ): Effect.Effect<DirectMessageChannel, UserOperationFailure>
    /**
     * Fetch a private channel by decimal ID.
     * A community-channel response is rejected as invalid.
     * With the direct-message cache enabled, a concurrent fetch of another private channel ID does not keep this result from being stored, unless more than 256 private channel IDs are in flight at once
     */
    fetch(id: string, options?: RequestOptions): Effect.Effect<DirectMessageChannel, UserOperationFailure>
    /**
     * Return a private channel from the enabled direct-message cache when present, or fetch it remotely while coalescing
     * concurrent misses for the same channel ID onto one in-flight request.
     * Each caller keeps its own deadline and cancellation boundary. Cancelling one caller detaches only that caller,
     * while cancelling the last waiter cancels the underlying fetch.
     * Invalid input or options fail before joining any in-flight request
     */
    getOrFetch(id: string, options?: RequestOptions): Effect.Effect<DirectMessageChannel, UserOperationFailure>
    /**
     * Fetch this bot's currently open one-to-one and group conversations.
     * Personal notes are excluded.
     * The list is neither an atomic snapshot nor complete message history.
     * Enabled cache replacement is skipped when a later targeted request or channel observation conflicts
     */
    fetchAll(options?: RequestOptions): Effect.Effect<readonly DirectMessageChannel[], UserOperationFailure>
    /**
     * Fetch the latest messages for 1–100 selected, distinct private channel IDs through Fluxer's batch endpoint.
     * IDs are copied by index when execution starts.
     * This does not enumerate conversations or fill a cache.
     * A null entry does not prove an empty channel or denied access.
     * The omittedChannelIds field separately lists requested IDs that Fluxer did not return.
     * Do not treat omission as null, an empty channel or denied access.
     * The batch uses POST and is not retried after a dispatched failure with an unknown outcome, even though it reads data
     */
    fetchLatestMessages(
        channelIds: readonly string[],
        options?: RequestOptions,
    ): Effect.Effect<DirectMessageLatestMessages<M>, UserOperationFailure>
    /**
     * Change supplied settings of an existing group conversation.
     * A null name clears it, and omitted fields remain unchanged.
     * Fluxer enforces member and owner permissions.
     * A failed response does not guarantee rollback.
     * Enabled cache invalidation normally stays scoped to this conversation.
     * A cache-wide conflict check can also prevent older in-flight results from being stored
     */
    editGroup(
        id: string,
        input: DirectMessageGroupEdit,
        options?: RequestOptions,
    ): Effect.Effect<DirectMessageChannel, UserOperationFailure>
    /**
     * Close a one-to-one conversation for this bot, or leave a group conversation.
     * Another recipient's conversation is not erased.
     * If the group owner leaves, ownership may transfer.
     * Pass options.silent true to suppress the leave system message in a group DM, and options.deleteMessages true to
     * also request deletion of messages authored by the caller in that channel and clear cached messages for it.
     * Enabled cache invalidation normally stays scoped to this conversation.
     * A cache-wide conflict check can also prevent older in-flight results from being stored
     */
    close(id: string, options?: DirectMessageCloseOptions): Effect.Effect<void, UserOperationFailure>
    /**
     * Remove a group recipient as owner, or remove the bot itself.
     * Pass options.silent true to suppress the leave system message, and options.deleteMessages true to also request
     * deletion of messages authored by the caller when leaving and clear cached messages for the channel.
     * If the last recipient leaves, Fluxer deletes the group.
     * Enabled cache invalidation normally stays scoped to this conversation.
     * A cache-wide conflict check can also prevent older in-flight results from being stored
     */
    removeRecipient(
        id: string,
        userId: string,
        options?: DirectMessageCloseOptions,
    ): Effect.Effect<void, UserOperationFailure>
}
