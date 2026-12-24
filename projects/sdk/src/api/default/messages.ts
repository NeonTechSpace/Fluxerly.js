import type { AskFailure, AskResult } from "#sdk/message-prompt"
import type { PollVotersQuery, MessageUser } from "#sdk/messages"
import type {
    MessageSearchContext,
    MessageSearchIterationLimits,
    MessageSearchPage,
    MessageSearchQuery,
} from "#sdk/message-search"
import type { PaginationError, HistoryIterationQuery, UserIterationQuery, PinIterationQuery } from "#sdk/pagination"
import type { ReactionEmojiInput, ReactionUsersQuery, ReactionUsersPage } from "#sdk/reactions"
import type { ResultAsync, Result } from "neverthrow"
import type { MessageBuilder } from "#sdk/builders"
import type { CancelledError, ConfigurationError } from "#sdk/errors"
import type { MessagePinsQuery, MessagePinsPage } from "#sdk/pins"
import type { MessageOperationFailure, SendError } from "#sdk/message-errors"
import type {
    MessageCleanupFailure,
    MessageCleanupPlan,
    MessageCleanupReport,
    MessageCleanupSelection,
} from "#sdk/message-cleanup"
import type {
    EditMessageInput,
    ForwardMessageInput,
    MessageHistoryQuery,
    Message,
    MessageCore,
    MessageReference,
    CrosspostSource,
    MessageInput,
    ReplyInput,
} from "#sdk/messages"
import type { Collector, ReactionCollector, ReactionCollectorOptions, CollectorOptions } from "./collectors.js"
import type { ConfirmFailure, ConfirmResult } from "#sdk/reaction-confirm"
import type { PageInput, PaginateFailure, PaginateResult } from "#sdk/reaction-pages"
import type {
    RequestOptions,
    AuditedRequestOptions,
    MessageCleanupOptions,
    OwnMessageDeletionOptions,
    ReactionRequestOptions,
    ChannelAskOptions,
    ChannelConfirmOptions,
    ChannelPaginateOptions,
} from "./options.js"

/**
 * Read, send and change messages with client.messages, or collect future messages and reactions.
 * HTTP operations and local get lookups do not need a gateway connection.
 * Received messages are frozen copies. They do not update when Fluxer changes.
 * Their fields follow this client's messageFields selection, which defaults to the full Message.
 * That selection also applies to nested messages, callbacks and cached snapshots.
 * The delete, deleteMany, pin and unpin methods accept AuditedRequestOptions.
 * Other message operations reject auditReason
 *
 * @remarks
 * Remote calls start when called and normally return ResultAsync. Await one to get Ok or Err.
 * The default timeoutMs is the client's rest.defaultTimeoutMs, 30,000 unless configured, for the whole call, including queue, rate-limit and retry waits.
 * The SDK waits for request cleanup afterward, so the timeout is not a hard cleanup time limit.
 * By default this client runs four REST or upload requests at once per local shard, up to 64 (rest.concurrency), and four separate attachment downloads (rest.mediaConcurrency).
 * Both pools together allow at most 256 waiting requests or 64 MiB of queued JSON bodies by default.
 * The rest client option changes these limits.
 * These limits apply across the shards assigned to this client
 *
 * Text with a lone surrogate, half of a character such as an emoji left by `slice`, fails locally with reason input, because Fluxer answers it with HTTP 503 and stores nothing. The text.truncate and text.split helpers and `toWellFormed()` clean it
 *
 * The fetch, fetchCrosspostSource, fetchHistory, fetchReactionUsers, fetchHasReaction and fetchPins methods retry transport failures and HTTP 500, 502, 503 or 504 at most twice.
 * The retry delays are 125–250 ms, then 250–500 ms, or a longer valid Retry-After.
 * Retries use the same target and query and never reset the deadline. When a retry could not start before the deadline, the received failure is returned at once.
 * Results can change between attempts.
 * Confirmed HTTP 429 rejections have separate route and global waits and do not consume those two retries.
 * Writes retry only confirmed rate-limit rejections. A write with no clear result may already have succeeded and is not retried.
 * Other rejections and malformed successes are not retried.
 * Successful JSON bodies are limited to 16 MiB before parsing, not total memory usage
 *
 * Expected failures return Err.
 * Unexpected SDK or cleanup failures reject with SdkDefect, or throw from synchronous get.
 * An aborted signal returns CancelledError.
 * Closing the client makes pending and new operations fail with ClientClosedError.
 * After a write is sent, cancellation or closure can leave the change applied, and neither proves rollback.
 * Collectors need a ready gateway connection as described on collect and collectReactions
 *
 * @category Messages
 */

export interface Messages<M extends MessageCore = Message> {
    /** End an active poll sent by this bot and return the updated message. Final counts may arrive later.
     * Fluxer rejects expired polls and other authors' messages. Cancellation cannot undo a completed change
     */
    endPoll(
        target: MessageReference,
        options?: RequestOptions,
    ): ResultAsync<M, MessageOperationFailure | CancelledError | ConfigurationError>
    /** Read one uncached page of voters for a positive answer ID. Defaults to 25 users, at most 100.
     * Use the last user ID as after to continue. Hidden counts prevent access. Anonymous polls require
     * moderator visibility at creation and SeeVotesOnAnonymousPolls. Bots cannot vote
     */
    fetchPollVoters(
        target: MessageReference,
        answerId: number,
        query?: PollVotersQuery,
        options?: RequestOptions,
    ): ResultAsync<readonly MessageUser[], MessageOperationFailure | CancelledError | ConfigurationError>
    /**
     * Publish an ordinary source message from an announcement channel and return its frozen updated snapshot.
     * Fluxer requires announcements and message sending enabled, SendMessages, and ManageMessages for another author's message.
     * Replies, system messages, already published messages, published copies and forwarded messages cannot be published.
     * Fluxer enforces moderation and a shared per-channel publication budget of 10 messages per hour
     *
     * Success means publication was accepted and follower delivery was queued, not that every target received a copy.
     * Fluxer sets Crossposted, visible in flags when this client's messageFields selection retains flags.
     * A successful response updates the enabled source-message cache without inserting guessed follower copies.
     * An unknown outcome evicts the cached source. A lost or malformed response is never resent automatically.
     * Cancellation after dispatch cannot establish rollback. No gateway event is awaited and auditReason is not supported
     */
    publish(
        target: MessageReference,
        options?: RequestOptions,
    ): ResultAsync<M, MessageOperationFailure | CancelledError | ConfigurationError>
    /**
     * Fetch frozen public source-community metadata for a published copy or a ChannelFollowAdd notice.
     * Fluxer applies ordinary message access checks and returns UNKNOWN_MESSAGE for other targets, including a published source.
     * The profile reflects the community when fetched, not when the original message was published.
     * It preserves public badge feature strings, including unknown values, and unavailable approximate counts as null, never zero.
     * Counts can be cached upstream for up to 60 seconds
     *
     * This is not a complete Guild and never populates community or message caches.
     * No original-message fetch, gateway connection or subscription is required. The auditReason option is not supported
     */
    fetchCrosspostSource(
        target: MessageReference,
        options?: RequestOptions,
    ): ResultAsync<CrosspostSource, MessageOperationFailure | CancelledError | ConfigurationError>
    /**
     * Read older messages newest first, without connecting the gateway.
     * The maxItems option is required, and pageSize and maxPages use the limits and defaults in PaginationQuery.
     * Creating the result makes no request.
     * Each consumption copies the inputs and has independent progress.
     * The SDK keeps one page at a time and fetches the next only when needed.
     * Items are frozen message snapshots.
     * The timeoutMs option applies to each page, not to the whole scan.
     * Remote errors identify fetchHistory, and PaginationError reports invalid input, cursorStalled or pageLimit.
     * An empty page or maxItems ends the scan, while a short page does not, and pages are not a consistent snapshot.
     * If message caching is enabled, page reads can populate it as fetchHistory does.
     * Client closure releases the buffer and fails the next pull.
     * Messages already delivered to the caller are not rolled back, and caller processing is not retried
     *
     * @remarks
     * Consume the iterable with a for await loop, which starts the first request.
     * An expected failure yields one Err and ends iteration.
     * Breaking the loop releases the buffered page.
     * Abort interrupts pending request work and waits for cleanup.
     * Completion and early exit leave no listener registered.
     * Unexpected SDK failures, or an operation failure combined with a cleanup failure, reject with SdkDefect
     *
     * @example
     * ```ts
     * import type { Client } from "@neontechspace/fluxerly"
     * export async function paginationHistoryExample(client: Client, channelId: string) {
     *     for await (const result of client.messages.iterateHistory(channelId, { maxItems: 500 })) {
     *         if (result.isErr()) return result
     *         if (result.value.content === "stop") break
     *     }
     * }
     * ```
     */
    iterateHistory(
        channelId: string,
        query: HistoryIterationQuery,
        options?: RequestOptions,
    ): AsyncIterable<Result<M, MessageOperationFailure | PaginationError | CancelledError | ConfigurationError>>
    /**
     * Search messages in one explicit community or channel and return one page from Fluxer's search index.
     * The SDK always sends the current search scope (`scope: "current"`).
     * It neither connects the gateway nor reads or fills a cache
     *
     * The result is a frozen page or an indexing state.
     * The indexing result means Fluxer accepted the search but is not ready, and the SDK never polls.
     * The caller decides whether and when to search again.
     * Use page numbers from 1 through 400 for numbered pages, or pass the returned cursor on later community search
     * requests when the backend supplies one (keeping limit unchanged, and never combining page and cursor)
     *
     * Recognized query fields, including inherited and nonenumerable fields, are read and their arrays copied when execution starts.
     * The results and their channel context can change and are not a stable snapshot.
     * Invalid input, POST failure or malformed success fails with MessageOperationError operation search.
     * Search does not use the transient read retries described for this namespace, but confirmed rate-limit handling still applies within the deadline.
     * Cancellation releases only this request
     *
     * @example
     * ```ts
     * import type { Client } from "@neontechspace/fluxerly"
     * export async function messageSearchPageExample(client: Client, channelId: string) {
     *     const page = await client.messages.search({ channelId }, { content: "release notes" })
     *     return page.isOk() && !page.value.indexing ? page.value.messages : page
     * }
     * ```
     */
    search(
        context: MessageSearchContext,
        query?: MessageSearchQuery,
        options?: RequestOptions,
    ): ResultAsync<MessageSearchPage<M>, MessageOperationFailure | CancelledError | ConfigurationError>
    /**
     * Read indexed search hits from the supplied community or channel context, following numbered pages up to page 400
     * and switching to returned search cursors past page 400 when the backend provides them, without polling,
     * prefetching or cache population.
     * The maxItems option is required, pageSize accepts 1–25, and maxPages defaults to the pages maxItems needs at pageSize plus 100.
     * Each consumption copies the filters, including recognized inherited and nonenumerable fields and their arrays, and holds one page at a time.
     * Request capacity stays at the smaller of pageSize and maxItems throughout the scan, and at most maxItems hits are delivered.
     * Reaching maxPages, or reaching page 400 with more matches when the backend supplies no cursor (such as single-channel search or Meilisearch), fails with PaginationError pageLimit.
     * An unexpected echoed page number, capacity or repeated cursor fails with cursorStalled, and index changes can still skip or repeat observations.
     * An indexing response fails with PaginationError indexing rather than polling or claiming an empty result.
     * Search hits do not trigger full-message fetches.
     * Delivered hits remain with the caller after a later failure.
     * The timeoutMs option applies separately to each page request, not to the whole traversal
     *
     * @remarks
     * Consume the iterable with a for await loop, which starts the first request.
     * An expected failure yields one Err and ends iteration.
     * Breaking the loop releases the buffered page.
     * Abort interrupts pending request work and waits for cleanup
     *
     * @example
     * ```ts
     * import type { Client } from "@neontechspace/fluxerly"
     * export async function messageSearchTraversalExample(client: Client, guildId: string) {
     *     for await (const hit of client.messages.iterateSearch({ guildId }, { content: "todo" }, { maxItems: 100 })) {
     *         if (hit.isErr()) return hit
     *     }
     * }
     * ```
     */
    iterateSearch(
        context: MessageSearchContext,
        filters: Omit<MessageSearchQuery, "limit" | "page" | "cursor"> & {
            /** Use limits.pageSize instead of filters.limit when iterating search results */
            readonly limit?: never
            /** Traversal manages page numbers automatically, so do not set filters.page */
            readonly page?: never
            /** Traversal manages search cursors automatically, so do not set filters.cursor */
            readonly cursor?: never
        },
        limits: MessageSearchIterationLimits,
        options?: RequestOptions,
    ): AsyncIterable<Result<M, MessageOperationFailure | PaginationError | CancelledError | ConfigurationError>>
    /**
     * Read users who reacted with one selected emoji, in ascending user-ID order.
     * Pass a literal Unicode emoji or custom emoji input, plus maxItems to bound the scan.
     * Like iterateHistory, this is lazy and keeps bounded results.
     * The timeoutMs option applies to each fetchReactionUsers page, and remote errors identify that operation.
     * The scan ends at maxItems or hasMore false, without caching reactors or fetching members.
     * Reactions may change during the scan.
     * Not finding a user within the bound does not prove the user never reacted
     *
     * @remarks
     * Consume the iterable with a for await loop, which starts the first request.
     * An expected failure yields one Err and ends iteration.
     * Breaking the loop releases the buffered page.
     * Abort interrupts pending request work and waits for cleanup
     *
     * @example
     * ```ts
     * import type { Client, MessageReference } from "@neontechspace/fluxerly"
     * export async function paginationReactionExample(client: Client, message: MessageReference, userId: string) {
     *     for await (const result of client.messages.iterateReactionUsers(message, "👍", { maxItems: 500 })) {
     *         if (result.isErr()) return result
     *         if (result.value.id === userId) return result
     *     }
     *     return undefined
     * }
     * ```
     */
    iterateReactionUsers(
        message: MessageReference,
        emoji: ReactionEmojiInput,
        query: UserIterationQuery,
        options?: RequestOptions,
    ): AsyncIterable<
        Result<
            import("#sdk/reactions").ReactionUser,
            MessageOperationFailure | PaginationError | CancelledError | ConfigurationError
        >
    >
    /**
     * Read pinned messages newest pin first, without adding message cache entries.
     * Pass maxItems to bound the scan, and PinIterationQuery defines the remaining limits.
     * Like iterateHistory, this is lazy, with timeoutMs applying to each fetchPins page, and remote errors identify that operation.
     * At most maxItems IDs are kept to skip duplicates.
     * Valid items on a stalled page can be delivered before cursorStalled on the next pull.
     * The scan stops at maxItems or hasMore false.
     * Cursor progress uses the full fractional timestamp precision and compares equivalent timezone offsets as the same instant.
     * Pins with equal timestamps can prevent a complete scan even without concurrent edits
     *
     * @remarks
     * Consume the iterable with a for await loop, which starts the first request.
     * An expected failure yields one Err and ends iteration.
     * Breaking the loop releases the buffered page.
     * Abort interrupts pending request work and waits for cleanup
     *
     * @example
     * ```ts
     * import type { Client } from "@neontechspace/fluxerly"
     * export async function paginationPinsExample(client: Client, channelId: string) {
     *     const ids: string[] = []
     *     for await (const result of client.messages.iteratePins(channelId, { maxItems: 20 })) {
     *         if (result.isErr()) return result
     *         ids.push(result.value.message.id)
     *     }
     *     return ids
     * }
     * ```
     */
    iteratePins(
        channelId: string,
        query: PinIterationQuery,
        options?: RequestOptions,
    ): AsyncIterable<
        Result<
            import("#sdk/pins").MessagePin<M>,
            MessageOperationFailure | PaginationError | CancelledError | ConfigurationError
        >
    >
    /**
     * Pin a message using its decimal id and channelId.
     * Success follows HTTP 204, not gateway notification.
     * No gateway connection is required
     *
     * The auditReason option supplies an optional community audit-log explanation.
     * Fluxer checks channel access and PIN_MESSAGES for community pins.
     * A new pin creates a system message and notifications.
     * An already-pinned message stays unchanged.
     * The pin, unpin and fetchPins methods share the per-channel pins rate limit and the client's request limits.
     * The default deadline is the client's rest.defaultTimeoutMs, 30,000 ms unless configured, and only confirmed HTTP 429 rejections are retried
     *
     * Expected failures use MessageOperationError operation pin, or ClientClosedError after shutdown.
     * Invalid local input fails with outcome notDispatched.
     * Cancellation or a lost response after sending the request can leave the pin applied.
     * Successful writes and writes with unknown outcomes remove the cached target without guessing its new pinned status.
     * The SDK does not fetch to confirm, create events itself, unpin automatically or roll back the change.
     * The example's steps are separate operations, not a transaction
     *
     * @example
     * ```ts
     * import type { Client, MessageReference } from "@neontechspace/fluxerly"
     *
     * export async function pinsExample(client: Client, message: MessageReference) {
     *     const pinned = await client.messages.pin(message)
     *     if (pinned.isErr()) throw pinned.error
     *     const page = await client.messages.fetchPins(message.channelId, { limit: 25 })
     *     if (page.isErr()) throw page.error
     *     const unpinned = await client.messages.unpin(message)
     *     if (unpinned.isErr()) throw unpinned.error
     *     return page.value
     * }
     * ```
     */
    pin(
        message: MessageReference,
        options?: AuditedRequestOptions,
    ): ResultAsync<void, MessageOperationFailure | CancelledError | ConfigurationError>
    /**
     * Remove a pin without deleting the message or its pin-created system message.
     * Supply a decimal message id and channelId.
     * Fluxer checks the same permissions as pin.
     * Success follows HTTP 204, including when the message is already unpinned.
     * The last-pin timestamp is not reset.
     * The auditReason option supplies an optional community audit-log explanation.
     * The pin method's request limits, deadline, rate-limit retries, cancellation and cache removal also apply.
     * Expected failures identify operation unpin, and client closure fails with ClientClosedError.
     * No gateway connection, confirmation fetch, event synthesis or automatic rollback is performed
     */
    unpin(
        message: MessageReference,
        options?: AuditedRequestOptions,
    ): ResultAsync<void, MessageOperationFailure | CancelledError | ConfigurationError>
    /**
     * Fetch one frozen page of pinned messages in descending pin-time order.
     * Use a decimal channel ID.
     * The limit option defaults to 50 and accepts 1–50.
     * The before option is an ISO timestamp. Omit it to start with the newest visible pins
     *
     * Use nextBefore for the next page and pinnedAt for each pin's time.
     * Page ordering and the before bound use every fractional digit and normalize timezone offsets, while equal instants remain valid.
     * Equal timestamps can repeat messages, so skip duplicate IDs and stop if the cursor does not advance.
     * This call neither traverses further pages nor reads or populates the message cache.
     * Visibility and history permissions can limit the page, so an empty page does not prove there are no pins.
     * Returned messages are snapshots, not live state
     *
     * The call uses the pins rate limit, the client's default deadline (rest.defaultTimeoutMs, 30,000 ms unless configured) and the namespace's bounded read retries.
     * Invalid input or malformed responses fail with MessageOperationError operation fetchPins, not a partial page.
     * Client closure fails with ClientClosedError, and cancellation affects this request only
     */
    fetchPins(
        channelId: string,
        query?: MessagePinsQuery,
        options?: RequestOptions,
    ): ResultAsync<MessagePinsPage<M>, MessageOperationFailure | CancelledError | ConfigurationError>
    /**
     * Remove one user's reaction for one emoji, leaving other users and emoji groups unchanged.
     * The userId input is required as a decimal string, and the bot's own ID removes its reaction.
     * Accepts the same ReactionEmojiInput forms as addReaction
     *
     * Fluxer checks visibility and history access. Without Read Message History, it answers HTTP 404 as for a missing message.
     * Removing another user's reaction requires ManageMessages in a community channel, even when the bot authored the message.
     * This moderation is unavailable in private conversations.
     * Success follows HTTP 204, whether the reaction was present or already absent, without waiting for or synthesizing events.
     * The call uses addReaction's request limits, deadline, confirmed rate-limit retries and cancellation rules.
     * Expected failures identify removeUserReaction.
     * No reaction cache is changed or retained
     *
     * After dispatch, cancellation or a lost response can leave the reaction removed, and an unknown outcome is not replayed.
     * The bot cannot restore another user's reaction as that user, and no restoration is attempted
     *
     * @example
     * ```ts
     * import type { Client, MessageReference } from "@neontechspace/fluxerly"
     * export async function reactionModerationExample(client: Client, message: MessageReference, userId: string) {
     *     const removed = await client.messages.removeUserReaction(message, "👍", userId)
     *     if (removed.isErr()) return removed
     *     const cleared = await client.messages.clearReaction(message, "👍")
     *     if (cleared.isErr()) return cleared
     *     return client.messages.clearReactions(message)
     * }
     * ```
     */
    removeUserReaction(
        message: MessageReference,
        emoji: ReactionEmojiInput,
        userId: string,
        options?: ReactionRequestOptions,
    ): ResultAsync<void, MessageOperationFailure | CancelledError | ConfigurationError>
    /**
     * Remove all users' reactions for one emoji on the message.
     * Other emoji groups remain.
     * Success follows HTTP 204, even if no matching reactions existed.
     * Requires ManageMessages in a community channel, even when the bot authored the message.
     * The removeUserReaction method's request limits, deadline, failure and cleanup rules apply.
     * Expected failures identify clearReaction.
     * Fluxer emits a clear-emoji event, not individual removals, and the SDK does not create or wait for that event.
     * Other users' reactions cannot be restored by the bot as those users
     */
    clearReaction(
        message: MessageReference,
        emoji: ReactionEmojiInput,
        options?: RequestOptions,
    ): ResultAsync<void, MessageOperationFailure | CancelledError | ConfigurationError>
    /**
     * Remove all users' reactions for all emoji on the message, without deleting the message.
     * No emoji selector is needed.
     * Success follows HTTP 204, whether reactions existed or not.
     * Requires ManageMessages in a community channel, even when the bot authored the message.
     * The clearReaction method's request limits, deadline, failure and cleanup rules apply.
     * Expected failures identify clearReactions.
     * Fluxer emits one clear-all event, and the SDK does not create per-emoji or per-user events or wait for notification.
     * Other users' reactions cannot be restored by the bot as those users
     */
    clearReactions(
        message: MessageReference,
        options?: RequestOptions,
    ): ResultAsync<void, MessageOperationFailure | CancelledError | ConfigurationError>
    /**
     * Fetch one page of users who currently have a selected reaction on the message.
     * Accepts the same ReactionEmojiInput forms as addReaction.
     * The limit option defaults to 25 and accepts 1–100.
     * The after option is an exclusive user-ID cursor.
     * Users are ordered by ascending ID, not reaction time.
     * Use nextAfter for another page
     *
     * An empty reaction produces an empty terminal page.
     * No automatic page traversal, user cache or message cache update is performed.
     * Pages can change between requests, so they are not a stable voter list.
     * This call shares the channel reaction rate limit and the client's default deadline (rest.defaultTimeoutMs, 30,000 ms unless configured), which timeoutMs overrides.
     * The namespace's bounded read retries apply within the original deadline
     *
     * Invalid input, malformed pages, HTTP failures and timeout fail with MessageOperationError for fetchReactionUsers.
     * HTTP 404 is notFound.
     * Fluxer decides visibility and history access. Without Read Message History, it answers HTTP 404 as for a missing message.
     * No gateway connection is needed, and cancellation waits for request cleanup
     *
     * @example
     * ```ts
     * import type { Client, MessageReference } from "@neontechspace/fluxerly"
     * export async function reactionUsersExample(client: Client, message: MessageReference) {
     *     const result = await client.messages.fetchReactionUsers(message, "👍", { limit: 25 })
     *     if (result.isErr() || result.value.nextAfter === null) return result
     *     return client.messages.fetchReactionUsers(message, "👍", { after: result.value.nextAfter })
     * }
     * ```
     */
    fetchReactionUsers(
        message: MessageReference,
        emoji: ReactionEmojiInput,
        query?: ReactionUsersQuery,
        options?: RequestOptions,
    ): ResultAsync<ReactionUsersPage, MessageOperationFailure | CancelledError | ConfigurationError>
    /**
     * Check whether one user currently has a given reaction on a message, with one request and no cache.
     * The answer can change right after the request. A deleted or unavailable message fails instead of answering false.
     * This call shares the channel reaction rate limit and the client's default deadline (rest.defaultTimeoutMs, 30,000 ms unless configured), which timeoutMs overrides.
     * The namespace's bounded read retries apply within the original deadline
     *
     * Invalid input, malformed pages, HTTP failures and timeout fail with MessageOperationError for fetchHasReaction.
     * HTTP 404 is notFound.
     * No gateway connection is needed, and cancellation waits for request cleanup
     *
     * @example
     * ```ts
     * import type { Client, MessageReference } from "@neontechspace/fluxerly"
     * export const hasReactionExample = (client: Client, message: MessageReference, userId: string) =>
     *     client.messages.fetchHasReaction(message, "✅", userId)
     * ```
     */
    fetchHasReaction(
        message: MessageReference,
        emoji: ReactionEmojiInput,
        userId: string,
        options?: RequestOptions,
    ): ResultAsync<boolean, MessageOperationFailure | CancelledError | ConfigurationError>
    /**
     * Add the bot's own reaction to a message.
     * Pass Unicode such as "👍", custom markup such as "<a:party:123>", a parsed custom emoji, or a received emoji snapshot.
     * ReactionEmojiInput defines accepted identities and local validation, and custom emoji are encoded as name:id.
     * Fluxer decides emoji availability and permissions.
     * It refuses a new reaction with a custom emoji from an age-restricted community outside that community with apiError code missingPermissions whatever the bot's permissions.
     * Adding the same own reaction again leaves it present.
     * Success follows HTTP 204, without waiting for or synthesizing a gateway event, and no gateway connection is required.
     * The request uses a per-channel reaction rate limit separate from message operations, the client's request limits and the client's default deadline (rest.defaultTimeoutMs, 30,000 ms unless configured).
     * Only confirmed rate-limit rejections retry, and unknown outcomes are never retried.
     * Cancellation after dispatch cannot undo the reaction.
     * Expected failures use MessageOperationError, or ClientClosedError after closure.
     * The SDK does not retain reaction state, counts or reactor lists
     *
     * @example
     * ```ts
     * import type { Client, MessageReference } from "@neontechspace/fluxerly"
     * export async function reactionExample(client: Client, message: MessageReference) {
     *     const added = await client.messages.addReaction(message, "👍")
     *     if (added.isErr()) return added
     *     return client.messages.removeReaction(message, "👍")
     * }
     * ```
     */
    addReaction(
        message: MessageReference,
        emoji: ReactionEmojiInput,
        options?: ReactionRequestOptions,
    ): ResultAsync<void, MessageOperationFailure | CancelledError | ConfigurationError>
    /**
     * Remove only the bot's own reaction for the selected emoji.
     * Other users' reactions stay unchanged.
     * Success follows HTTP 204, even if the bot had not reacted, so it does not prove the reaction existed.
     * The addReaction method's emoji inputs, request limits, deadline, retry, failure and cancellation rules apply.
     * Neither this operation nor gateway reaction events change the message cache
     */
    removeReaction(
        message: MessageReference,
        emoji: ReactionEmojiInput,
        options?: ReactionRequestOptions,
    ): ResultAsync<void, MessageOperationFailure | CancelledError | ConfigurationError>
    /**
     * Collect a bounded set of future messageCreate events from one channel.
     * Register before sending a prompt.
     * It does not fetch history, read the cache, connect the client or match replies to a prompt automatically.
     * With guildId, only that community's ready shard assigned to this client can feed the collector, and events with a known conflicting community are discarded without a channel lookup.
     * Without guildId, the client must be Connected, and any gateway gap ends collection because the community is unknown.
     * A gap fails with CollectorError connectionLost, even if the client later resumes, and collection is not restarted
     *
     * Defaults are one accepted message, a 30,000 ms lifetime and 4 MiB of retained selected-message JSON.
     * After channel selection and before filtering, the pending queue allows 256 payloads or 4 MiB of source JSON.
     * Options are copied at registration.
     * Budgets must be positive safe integers, and timeoutMs and optional idleMs must be at most 2,147,483,647 ms
     *
     * The total timeout starts at registration and never resets.
     * The idleMs timer also starts at registration, then resets after each newly accepted message ID, before its callback.
     * Rejected, queued or duplicate messages do not reset idleMs.
     * Callback time counts toward both deadlines.
     * The earlier deadline wins, with timeout winning ties.
     * Messages processed at or after the deadline are excluded, including slow filter returns.
     * Each accepted ID counts once, and later edits and deletions do not change collected snapshots
     *
     * The synchronous filter decides acceptance.
     * Filter failure or queue or retained-byte overflow ends this collector with a failure, without partial messages.
     * A slow synchronous filter blocks JavaScript and cannot be preempted.
     * Optional onMessage runs sequentially after filtering, duplicate removal and the retained-byte check.
     * Reaching maxMessages waits for the final callback, and later messages are ignored while it completes.
     * Idle, timeout or stop can retain a message whose callback was cancelled.
     * Pending budgets exclude the active message.
     * Callback failure ends collection with CollectorError reason handler.
     * Callbacks are not retried and their effects are not undone.
     * Filter the bot out when callbacks send acknowledgements, to avoid collecting those acknowledgements
     *
     * Invalid options are misuse: The default API throws ConfigurationError and the native API dies with it.
     * A client that is not ready returns a collector whose result is CollectorError notConnected, and a client that began
     * shutting down, such as when a handler still running during shutdown registers, returns one whose result is
     * ClientClosedError.
     * A timeout can succeed with no messages.
     * The application still manages the client's lifetime
     *
     * @remarks
     * Returns a ready Collector handle synchronously.
     * Return or await callback work, and closure waits for the callback promise. A callback that returns or resolves an Err result fails like a throw.
     * The options.signal value controls the collection itself: Aborting it makes result return CancelledError, and a pre-aborted signal starts no collection.
     * Call close to stop early and await result to finish cleanup.
     * Unexpected registration failures throw SdkDefect
     *
     * @example
     * ```ts
     * import { orThrow, type Client } from "@neontechspace/fluxerly"
     *
     * export async function askName(client: Client, channelId: string, userId: string) {
     *     const collector = client.messages.collect(channelId, { filter: message => message.author.id === userId })
     *     try {
     *         orThrow(await client.messages.send(channelId, { content: "What name should the bot use?" }))
     *         return orThrow(await collector.result())
     *     } finally {
     *         await collector[Symbol.asyncDispose]()
     *     }
     * }
     * ```
     *
     * @example
     * ```ts
     * import type { Client } from "@neontechspace/fluxerly"
     *
     * export async function messageCollectorProgressExample(client: Client, channelId: string, userId: string) {
     *     const collector = client.messages.collect(channelId, {
     *         filter: message => message.author.id === userId,
     *         maxMessages: 3,
     *         idleMs: 5_000,
     *         // A failed reply is returned as an Err, which ends collection like a throw
     *         onMessage: (message, signal) => client.messages.reply(message, { content: "Reply received" }, { signal }),
     *     })
     *     return await collector.result()
     * }
     * ```
     */
    collect(channelId: string, options?: CollectorOptions<M>): Collector<M>
    /**
     * Collect future reaction additions for one message.
     * Use decimal id and channelId, and register before the expected reaction.
     * This does not fetch existing reactors, verify the message remotely, read the cache or connect the client.
     * With guildId, only that community's ready shard assigned to this client feeds the collector, and known conflicting event communities are discarded without a membership lookup.
     * Without guildId, the client must be Connected and any gateway gap ends collection with connectionLost, without restarting it
     *
     * Defaults are one accepted observation, a 30,000 ms lifetime and 4 MiB of retained reaction JSON.
     * The target and options are copied at registration.
     * After message selection, the pending queue allows 256 payloads or 4 MiB of full source JSON.
     * Optional emoji accepts a single ReactionEmojiInput or a nonempty array of them and is checked after queueing, before the synchronous filter.
     * Unicode emoji match the exact text left by Fluxer's normalization without a custom ID, and custom emoji match by ID, ignoring name changes.
     * An empty array or invalid emoji selector fails with ConfigurationError for emoji
     *
     * Single events and batch entries follow receive order.
     * A batch uses one pending slot and its entries count individually.
     * Repeated user and emoji pairs count again, and no batching flag is enabled.
     * By default only additions are collected, and removals, clears and message deletion neither undo additions nor stop collection, so this is not a vote tally.
     * Set `includeRemovals: true` to also collect single reaction removals, tagging every collected observation with `action: "add" | "remove"`. Bulk clears are never collected
     *
     * The total timeout starts at registration and never resets, and excludes additions processed at or after it, including slow filter returns.
     * Optional idleMs starts then too and resets after each accepted addition, before its callback.
     * Rejected, queued and unprocessed batch entries do not reset it.
     * Callback time counts, and the earlier deadline wins, with timeout winning ties.
     * The timeoutMs and idleMs values must be integers from 1 through 2,147,483,647 ms
     *
     * Optional onReaction runs sequentially after acceptance and the retained-byte check.
     * Limit completion waits for the final callback.
     * Idle, timeout or stop can retain an addition whose callback was cancelled.
     * Pending budgets exclude the active payload and its unprocessed batch entries.
     * Callback failure ends collection with CollectorError reason handler, and no callback is retried or earlier effect undone.
     * Filter or overflow failure ends with CollectorError without partial results.
     * An invalid target or options are misuse: The default API throws ConfigurationError and the native API dies with it.
     * A client that is not ready returns a collector whose result is CollectorError notConnected, and a client that began
     * shutting down, such as when a handler still running during shutdown registers, returns one whose result is
     * ClientClosedError.
     * The example needs a connected client and an existing message, and idle or timeout may succeed with no reactions
     *
     * @remarks
     * Returns a ready ReactionCollector synchronously.
     * Closure waits for the callback's returned promise. A callback that returns or resolves an Err result fails like a throw.
     * The options.signal value controls collection: Aborting it makes result return CancelledError, and a pre-aborted signal starts nothing.
     * Call close to stop early and await result to finish cleanup.
     * Unexpected registration failures throw SdkDefect
     *
     * @example
     * ```ts
     * import { orThrow, type Client, type MessageReference } from "@neontechspace/fluxerly"
     *
     * export async function reactionCollectorExample(client: Client, message: MessageReference, userId: string) {
     *     let count = 0
     *     const collector = client.messages.collectReactions(message, {
     *         maxReactions: 3,
     *         idleMs: 5_000,
     *         emoji: "✅",
     *         filter: reaction => reaction.userId === userId,
     *         onReaction: (_reaction, signal) =>
     *             client.messages.edit(message, { content: `Accepted additions: ${++count}` }, { signal }),
     *     })
     *     return orThrow(await collector.result())
     * }
     * ```
     */
    collectReactions(message: MessageReference, options?: ReactionCollectorOptions): ReactionCollector
    /**
     * Show several pages in one message that people flip with ◀ and ▶ reactions, because Fluxer has no buttons.
     * Sends the first page, adds both arrows as the bot, then shows the previous or next page on each click, wrapping
     * around at the ends. A single page is only sent, with reason singlePage and without arrows or listening.
     * Pages and options are copied when the operation starts, but embed objects stay shared with the caller. Invalid
     * page-list shapes and options fail with ConfigurationError before the first send. Page bodies are validated when
     * sent or shown, so an invalid later page can fail after the first message and arrows have been sent
     *
     * The users option is required here, because no message identifies an asker. Pass account IDs, or a check such as `() => true` to let anyone flip.
     * A command context's paginate defaults to the command's author instead.
     * Adding or removing an arrow counts as one click, so only Add Reactions and Read Message History are needed.
     * With removeClicks, only additions count and the bot removes the clicker's arrow after each change, which needs Manage Messages.
     * Clicks are handled one at a time through messages.collectReactions machinery, with its connection requirement, pending-event budget and gateway-loss behavior
     *
     * Listening stops after idleMs without a click, 60,000 ms by default, and at most timeoutMs after registration, 300,000 ms by default.
     * Cancellation also stops it, as described in the remarks.
     * However it stops, the bot then removes only its own arrows, and the current page stays shown.
     * Each send, edit and reaction request uses the client's default deadline, rate limits and retry rules, and is never replayed after an unknown outcome
     *
     * A failed page change, arrow or click removal stops listening and returns that failure after the arrows are removed.
     * A users check that throws or returns a non-boolean fails with CollectorError reason filter and is reported to the client-level onError.
     * A failure to remove the arrows is returned after an otherwise normal end, while an earlier failure or cancellation wins over it
     *
     * @remarks
     * Aborting options.signal stops listening and returns CancelledError once the arrows are removed.
     * The ResultAsync settles only after that cleanup. Unexpected SDK failures reject with SdkDefect
     *
     * @example
     * ```ts
     * import type { Client } from "@neontechspace/fluxerly"
     * export function pagesExample(client: Client, channelId: string, userId: string) {
     *     return client.messages.paginate(channelId, ["First page", "Second page"], { users: [userId], idleMs: 30_000 })
     * }
     * ```
     */
    paginate(
        channelId: string,
        pages: readonly PageInput[],
        options: ChannelPaginateOptions,
    ): ResultAsync<PaginateResult<M>, PaginateFailure | CancelledError>
    /**
     * Send text, a ready MessageBuilder or a MessageInput and wait for the first direct reply from userId in this channel.
     * Listening starts before the send, so a reply can arrive before the send response. Ordinary messages, forwards,
     * bots and replies to other prompts do not count. Matching works even when messageFields omits messageReference.
     * A command's ask supplies the command author's ID. Keep MESSAGE_CREATE enabled, registering commands or a
     * messageCreate handler before connecting when gateway.ignoredEvents is "auto"
     *
     * The client must be connected and able to send and receive messages in the channel. The usual send deadline
     * and failures apply. The question's own timeoutMs (default 60,000) includes sending and ends with reason timeout.
     * A gateway gap, shutdown or overflow fails as for messages.collect. While sending, up to 256 possible replies
     * totaling at most 4 MiB of UTF-8 snapshot JSON can wait for the prompt ID, separate from the collector's queue
     *
     * The optional synchronous parse callback receives the original reply text. Returning undefined ends with
     * reason invalid. Without parse the answer is the original text. A Promise or Effect return fails with ConfigurationError.
     * Every exit stops listening and cancels any pending send without deleting or rolling back a posted prompt
     *
     * @remarks
     * A throw rejects with SdkDefect. Aborting options.signal returns CancelledError
     *
     * @example
     * ```ts
     * import type { Client } from "@neontechspace/fluxerly"
     * export function askExample(client: Client, channelId: string, userId: string) {
     *     return client.messages.ask(channelId, "Reply with a preferred name", { userId })
     * }
     * ```
     */
    ask<A = string>(
        channelId: string,
        input: MessageInput | MessageBuilder<true> | string,
        options: ChannelAskOptions<A>,
    ): ResultAsync<AskResult<M, A>, AskFailure | CancelledError>
    /**
     * Send a prompt message and wait for an allowed user to confirm or cancel it with reactions, because Fluxer has no buttons.
     * Validates options and gateway readiness before sending, posts the prompt, registers a reaction collector before adding
     * approveEmoji (default `"✅"`) and cancelEmoji (default `"❌"`), and resolves on the first matching reaction addition
     * from an allowed user or when timeoutMs expires (default 60,000 ms).
     * A plain string sends text content, a ready MessageBuilder is built automatically, and MessageInput supports full send options
     *
     * The users option is required here, because no message identifies an asker. Pass account IDs, or a check such as `() => true` to let anyone answer.
     * A command context's confirm defaults to the command's author instead.
     * Reactions by the bot itself are ignored. Sending and observing the prompt requires View Channel, Send Messages (or Send Messages in Threads), Add Reactions and Read Message History.
     * Listening uses messages.collectReactions machinery, with its connection requirement, pending-event budget and gateway-loss behavior
     *
     * However listening ends, the bot removes both of its own reactions and leaves the prompt message in place.
     * A failed reaction addition stops listening and returns that failure after both bot reactions are removed.
     * A users check that throws or returns a non-boolean fails with CollectorError reason filter and is reported to the client-level onError.
     * A failure to remove the bot's reactions is returned after an otherwise normal end, while an earlier failure or cancellation wins over it
     *
     * @remarks
     * Aborting options.signal stops listening and returns CancelledError once the bot's reactions are removed.
     * The ResultAsync settles only after that cleanup. Unexpected SDK failures reject with SdkDefect
     *
     * @example
     * ```ts
     * import type { Client } from "@neontechspace/fluxerly"
     * export function confirmExample(client: Client, channelId: string, userId: string) {
     *     return client.messages.confirm(channelId, "Delete every draft?", { users: [userId], timeoutMs: 30_000 })
     * }
     * ```
     */
    confirm(
        channelId: string,
        input: MessageInput | MessageBuilder<true> | string,
        options: ChannelConfirmOptions,
    ): ResultAsync<ConfirmResult<M>, ConfirmFailure | CancelledError>
    /**
     * Look up a message in this client's cache, without an HTTP request.
     * Pass decimal id and channelId, or an existing message with those fields.
     * The result is undefined when caching is disabled or the entry is absent, expired, evicted or in a different channel.
     * It does not mean Fluxer has no such message, so use fetch for a remote read.
     * A hit is a frozen snapshot that can be stale.
     * Lookup makes it more recently used without extending its age.
     * An invalid reference is misuse: The default API throws MessageOperationError with operation messages.get and reason input, and the native API dies with it.
     * A closing or closed client has no cache, so the result is undefined
     *
     * @remarks
     * Returns the value synchronously.
     * Unexpected failures throw SdkDefect
     */
    get(message: MessageReference): M | undefined
    /**
     * Send text, embeds, files or stickers to a channel and return the created message.
     * A plain string sends only that text, as shorthand for `{ content }`, a ready MessageBuilder can be passed directly, and embeds accept plain objects or EmbedBuilder instances.
     * Success follows the decoded HTTP response, not gateway notification or recipient acknowledgement, and no gateway connection is needed.
     * Mentions are disabled by default, and allowedMentions opts in.
     * Embed image and thumbnail URLs can use attachment://filename for a matching new image or video upload.
     * The flags input accepts MessageFlags.SuppressEmbeds and MessageFlags.SuppressNotifications, plus MessageFlags.VoiceMessage for a voice note with exactly one audio attachment carrying duration and waveform.
     * Server-managed flags, including the crosspost flags, fail locally before dispatch.
     * Suppressing previews is different from omitting embeds
     *
     * Each attachment uses exactly one source: Bytes in data, a sized Blob or File source, or a finite stream with its exact byte count.
     * Data bytes are copied when execution starts, before any wait.
     * File and stream bytes are read when uploading starts, after upload planning, without copying or spooling.
     * Keep a file source stable while it is read.
     * A finite stream is consumed at most once and must match its declared size.
     * A path string or URL alone is not accepted, and the SDK owns only the readers it acquires
     *
     * All sources share the client uploads.maxBytes reservation budget.
     * A full upload or request queue fails with busy before copying or reading.
     * Fluxer decides how large each file may be: A bot gets the lower of the instance's attachment limit and its bot attachment limit, which is 50 MiB unless the instance raises it for that bot or community.
     * A larger file fails with reason rejected and an apiError with code fileSizeTooLarge, and no message is created.
     * With an inline multipart upload more than 64 MiB over that limit, Fluxer may close the connection instead, which fails with reason network.
     * Uploads use presigned planning or an inline multipart fallback.
     * Upload-plan and completion responses have their own 1 MiB limit, and neither response limit caps total memory use.
     * Cleanup releases copied bytes and cancels and releases acquired readers on failure.
     * Failed uploads can leave temporary server data, without a guarantee of physical erasure.
     * Eligible created messages can enter an enabled cache, independently of send completion
     *
     * The default total deadline, rest.defaultTimeoutMs (30,000 ms unless configured), includes waiting for request capacity and rate limits.
     * The request uses the shared limits and failure rules of this namespace.
     * By default one client admits four REST and upload requests per local shard, up to 64, plus four independent attachment downloads, and both pools share at most 256 pending requests or 64 MiB of pending JSON.
     * The rest client option changes these limits.
     * Only confirmed rate-limit rejections can retry automatically, and sends with unknown outcomes never retry.
     * With inline multipart uploads, a confirmed HTTP 429 can replay copied data bytes only, while file and stream inputs fail with rateLimit instead of being read again
     *
     * The nonce input can be a 1–32 character string or a nonnegative safe integer.
     * If omitted, the SDK creates one nonce per send execution, and the same nonce is reused for confirmed rate-limit retries.
     * A supplied nonce is shared across all channels for this bot account, as MessageInput.nonce explains.
     * Fluxer tries to suppress duplicate sends for five minutes after saving a message.
     * This does not guarantee that a repeated or concurrent send posts only one message.
     * A lost response or cancellation after dispatch can leave a message posted, and the SDK neither retries nor rolls it back.
     * Check MessageError.outcome before sending again
     */
    send(
        channelId: string,
        input: MessageInput | MessageBuilder<true> | string,
        options?: RequestOptions,
    ): ResultAsync<M, SendError | CancelledError | ConfigurationError>
    /**
     * Copy an accessible source message into the destination channel and return the new message.
     * Pass the source reference in input.source.
     * No source fetch or cache lookup is performed, and no gateway connection is required.
     * Optional media selections must belong to the source.
     * Extra content, files, mentions and flags are rejected.
     * The result's messageSnapshots are frozen copies, not live views of later source edits
     *
     * Fluxer checks source access and destination permissions.
     * This uses send's shared request limits, the client's default deadline (rest.defaultTimeoutMs, 30,000 ms unless configured) and optional destination-message caching.
     * The nonce input follows send's accepted values, generated default, reuse on confirmed rate-limit retries and account-wide scope.
     * Fluxer's five-minute duplicate suppression is best effort, not exactly-once delivery.
     * Success follows HTTP, not recipient acknowledgement.
     * A lost response or cancellation can leave the forward posted.
     * Only confirmed rate-limit rejection retries, and no write with an unknown outcome is replayed or rolled back.
     * Expected failures are MessageError or ClientClosedError
     *
     * @example
     * ```ts
     * import type { Client, MessageReference } from "@neontechspace/fluxerly"
     * export function forwardExample(client: Client, destinationId: string, source: MessageReference) {
     *     return client.messages.forward(destinationId, { source })
     * }
     * ```
     */
    forward(
        channelId: string,
        input: ForwardMessageInput,
        options?: RequestOptions,
    ): ResultAsync<M, SendError | CancelledError | ConfigurationError>
    /**
     * Show this bot's temporary typing indicator in a channel.
     * Pass a decimal channel ID.
     * Success follows HTTP 204, without waiting for another client to see it.
     * No gateway connection, cache entry, local typing state or presence change is made.
     * Fluxer decides delivery and when the indicator expires.
     * This uses the client's request limits, a dedicated per-channel typing rate limit and the client's default deadline (rest.defaultTimeoutMs, 30,000 ms unless configured).
     * Only confirmed rate-limit rejection retries.
     * A lost response, timeout or cancellation can leave the indicator shown.
     * Input, capacity and HTTP failures use MessageOperationError operation typing, and client closure fails with ClientClosedError.
     * Cancellation waits for request cleanup
     */
    typing(
        channelId: string,
        options?: RequestOptions,
    ): ResultAsync<void, MessageOperationFailure | CancelledError | ConfigurationError>
    /**
     * Keep the bot's typing indicator active while a task runs, returning the task's value.
     * The first typing request must succeed before the task starts, and an initial failure prevents the task from running.
     * Refreshes run no sooner than every 8,000 ms until the task settles, below Fluxer's documented limit of 20 requests per 10 seconds per channel.
     * A later typing or client-close failure stops refreshes without interrupting the task, and never changes the result, which is the task's own.
     * Only a typing failure other than client closure is logged, once at Warn with code rest.typingRefreshStopped.
     * Client shutdown stops and waits for the helper's refresh work, not arbitrary application work.
     * No detached refresh loop, cache entry, presence change or gateway state change is created
     *
     * @remarks
     * The task is an async function that receives a signal aborted on caller cancellation or helper cleanup.
     * The task must cooperate with that signal, because a promise that ignores it can delay cancellation.
     * A thrown or rejected task rejects with SdkDefect rather than returning an expected Err.
     * A defect in the refresh work also rejects with SdkDefect, which retains safe details for both when the task rejected too
     *
     * @example
     * ```ts
     * import type { Client } from "@neontechspace/fluxerly"
     * export async function typingExample(client: Client, channelId: string) {
     *     return await client.messages.keepTyping(channelId, async signal => {
     *         if (signal.aborted) throw new Error("work cancelled")
     *         return "prepared"
     *     })
     * }
     * ```
     */
    keepTyping<A>(
        channelId: string,
        task: (signal: AbortSignal) => PromiseLike<A>,
        options?: RequestOptions,
    ): ResultAsync<A, MessageOperationFailure | CancelledError | ConfigurationError>
    /**
     * Send a reply that references an existing message and return the new reply.
     * A plain string replies with only that text, as shorthand for `{ content }`, and a ready MessageBuilder can be passed directly.
     * Pass the target's id and channelId, plus the reply content or files.
     * A missing target fails instead of silently sending an unreferenced message. Without Read Message History, Fluxer
     * treats every target as missing, or every target older than the community's history cutoff.
     * An invalid target, or input with its own messageReference, fails before the client-closure check.
     * The body is then validated as send validates it.
     * Author notifications are off by default.
     * The send method's mention defaults, attachment source handling, size limits, deadline, nonce and retry rules apply, and inline multipart 429 responses do not replay file or stream sources.
     * Eligible replies can enter the message cache.
     * A lost response can leave the reply posted, and the SDK does not replay a send with an unknown outcome
     */
    reply(
        message: MessageReference,
        input: ReplyInput | MessageBuilder<true> | string,
        options?: RequestOptions,
    ): ResultAsync<M, SendError | CancelledError | ConfigurationError>
    /**
     * Fetch one message from Fluxer, rather than reading the cache.
     * Pass a reference with id and channelId, or an existing Message.
     * The result is a frozen snapshot after response decoding and target-ID checks.
     * A missing target fails with MessageOperationError reason notFound, and so does one the bot cannot read without Read
     * Message History.
     * HTTP 404 removes the cached target unless a newer observation or overlapping operation invalidated the read.
     * An enabled cache can retain eligible results, but a full cache does not prevent the read from succeeding.
     * The namespace's bounded read retries apply, so no caller retry loop is needed for eligible transient failures.
     * Cancellation stops this request only and waits for cleanup
     *
     * @example
     * ```ts
     * import type { Client, MessageReference } from "@neontechspace/fluxerly"
     * export async function readExample(client: Client, message: MessageReference) {
     *     const result = await client.messages.fetch(message, { timeoutMs: 2_000 })
     *     if (result.isErr()) throw result.error
     *     return result.value.content
     * }
     * ```
     */
    fetch(
        message: MessageReference,
        options?: RequestOptions,
    ): ResultAsync<M, MessageOperationFailure | CancelledError | ConfigurationError>
    /**
     * Return a message from the enabled message cache when present, or fetch it remotely while coalescing concurrent
     * misses for the same channelId and id onto one in-flight request.
     * A remote miss follows the same HTTP 404 and cache rules as fetch.
     * Each caller keeps its own deadline and cancellation boundary. Cancelling one caller detaches only that caller,
     * while cancelling the last waiter cancels the underlying fetch.
     * Invalid input or options fail before joining any in-flight request
     */
    getOrFetch(
        message: MessageReference,
        options?: RequestOptions,
    ): ResultAsync<M, MessageOperationFailure | CancelledError | ConfigurationError>
    /**
     * Fetch one page of channel messages from Fluxer, newest first.
     * Pass a decimal channel ID.
     * With no query, this reads the latest 50 messages.
     * The limit option accepts 1–100.
     * Choose one before, after or around message-ID cursor, or both before and after to read the newest messages
     * between them. When around is set, Fluxer ignores before and after for the page.
     * Use the oldest returned ID as before to request an older page
     *
     * The entire page is validated before returning a frozen array of frozen snapshots.
     * No gateway connection, cache read, automatic traversal or prefetch is required.
     * An empty or short page describes currently accessible results, not necessarily complete history. Without Read Message
     * History, Fluxer answers with an empty page instead of an error, or with only the messages after the community's
     * history cutoff.
     * Pages are separate observations, not a consistent point-in-time snapshot.
     * An enabled cache receives eligible messages oldest first, so tight limits keep the newest
     *
     * Invalid input, malformed pages or HTTP failures fail with MessageOperationError for fetchHistory, and HTTP 404 remains notFound.
     * The namespace's shared limits, default deadline and bounded read retries apply.
     * Cancellation affects only this request and waits for cleanup, and client closure fails with ClientClosedError
     */
    fetchHistory(
        channelId: string,
        query?: MessageHistoryQuery,
        options?: RequestOptions,
    ): ResultAsync<readonly M[], MessageOperationFailure | CancelledError | ConfigurationError>
    /**
     * Preview a bounded message-deletion selection without deleting anything.
     * Pass authorId, a synchronous filter, or both.
     * When both are supplied, a message must match both.
     * The maxScanned and maxSelected values are required integers from 1 through 10,000.
     * History is scanned newest first until an empty page or either bound, without prefetch, and a short page does not end the scan.
     * History reads can populate an enabled message cache
     *
     * The result is an in-memory plan with frozen selected messages, usable once by this client only.
     * It cannot be reconstructed from JSON or given to another client.
     * A thrown filter, non-boolean return or promise-like return fails with MessageCleanupError before deletion.
     * A blocking synchronous filter cannot be interrupted.
     * One default deadline, rest.defaultTimeoutMs (30,000 ms unless configured), covers the history scan.
     * Cancellation submits no deletion.
     * No gateway connection or cache reread is needed
     */
    previewCleanup(
        channelId: string,
        selection: MessageCleanupSelection<M>,
        options?: RequestOptions,
    ): ResultAsync<MessageCleanupPlan<M>, MessageCleanupFailure | CancelledError | ConfigurationError>
    /**
     * Delete the exact IDs in a plan returned by previewCleanup, in sequential batches of at most 100.
     * No history reread or filter rerun is performed.
     * Each batch has the ManageMessages and two-factor authentication requirements of deleteMany.
     * A plan is single-use even when cleanup fails or is cancelled, preventing accidental replay.
     * To resolve an unknown outcome, preview again or call deleteMany with separately recorded IDs
     *
     * One default deadline, rest.defaultTimeoutMs (30,000 ms unless configured), covers all batch submissions.
     * The submittedBatches field records only earlier HTTP-success submissions, in the report or MessageCleanupError.
     * The rejected or unknown terminal batch is reported separately.
     * These records do not prove each deletion, a deletion count, atomicity or that retrying is safe
     *
     * The onProgress callback runs synchronously and cleanup continues after it fails.
     * A throw, a rejected promise or a returned or resolved Err result goes to the client-level onError as a progress
     * FailureReport, or is logged at Error.
     * A returned Effect is not run and is reported the same way as a TypeError, so run Effect work explicitly inside the callback.
     * Cancellation can leave the batch being submitted with an unknown outcome.
     * Batches retry only confirmed rate-limit rejections as deleteMany does, never an unknown outcome
     *
     * @example
     * ```ts
     * import type { Client } from "@neontechspace/fluxerly"
     * export async function cleanupWorkflowExample(client: Client, channelId: string, authorId: string) {
     *     const preview = await client.messages.previewCleanup(channelId, {
     *         authorId,
     *         filter: message => message.attachments.length > 0,
     *         maxScanned: 500,
     *         maxSelected: 200,
     *     })
     *     return preview.isErr() ? preview : client.messages.cleanup(preview.value)
     * }
     * ```
     */
    cleanup(
        plan: MessageCleanupPlan<M>,
        options?: MessageCleanupOptions,
    ): ResultAsync<MessageCleanupReport, MessageCleanupFailure | CancelledError | ConfigurationError>
    /**
     * Change a message's supplied fields and return its frozen updated snapshot after HTTP, without waiting for a gateway event.
     * A plain string replaces only the text, as shorthand for `{ content }`.
     * Omitted fields remain unchanged.
     * No hidden fetch or cache merge is performed.
     * Edits never notify anyone. Fluxer stores and highlights the mentions in edited text unless allowedMentions limits
     * them, and an edit without new content or embeds leaves the stored mentions alone.
     * Existing stickers are preserved and cannot be replaced here.
     * Unless flags are supplied, the edit itself must contain visible content, an embed or an attachment, as Fluxer
     * checks the edit rather than the message it leaves, or it fails locally with reason input.
     * Empty or null content clears the text, so it needs a nonempty embeds or attachments list, or flags, in the same
     * edit. Supplied flags replace the writable flags, so send the message's current flags to keep them.
     * To remove embeds, send visible content, attachments or flags with embeds: [].
     * Omitted rich embeds remain, but link previews may be regenerated
     *
     * To keep existing files while adding new uploads, include their IDs in attachments.
     * The supplied list replaces the old one.
     * An empty list clears files when the edit also has visible text, embeds or flags.
     * Retained file title or description can be replaced or cleared with null.
     * Unknown IDs may be ignored, and a stale list can remove concurrent additions.
     * An attachment:// image or thumbnail URL must match a new image or video upload when attachments is supplied, not a retained attachment.
     * When the edit omits attachments, it may name an image or video file the message already has, which Fluxer moves into the embed and checks remotely.
     * New uploads use send's copying, attachment source, size, budget and cleanup rules, and inline multipart 429 responses do not replay file or stream sources.
     * Failed edits may leave temporary server data, without physical-erasure guarantees.
     * A flags-only edit is allowed.
     * Edits accept only MessageFlags.SuppressEmbeds and MessageFlags.SuppressNotifications.
     * When editing a message authored by the bot, supplied flags, including 0, replace Fluxer's sendable flag set and clear MessageFlags.VoiceMessage, which an edit cannot set again.
     * On another author's message, Fluxer requires Manage Messages in a community and changes only SuppressEmbeds, preserving the other flags.
     * Omit flags to preserve them, including the voice-note flag.
     * Server-managed flags, including the crosspost flags, fail locally before dispatch
     *
     * Eligible responses can enter the cache.
     * A dispatched edit with an unknown outcome removes the old cached copy.
     * A missing message fails with notFound.
     * A lost response, timeout, cancellation or closure can leave the edit applied.
     * The SDK does not automatically retry edits with unknown outcomes
     */
    edit(
        message: MessageReference,
        input: EditMessageInput | string,
        options?: RequestOptions,
    ): ResultAsync<M, MessageOperationFailure | CancelledError | ConfigurationError>
    /**
     * Delete one message, succeeding with no value after HTTP 204.
     * Deleting another author's message requires ManageMessages, and Fluxer rejects that deletion with HTTP 400 and apiError.code twoFactorRequired in a community whose mfaLevel is GuildMfaLevels.Elevated, unless the bot owns the community or its application owner has two-factor authentication enabled.
     * No gateway notification is awaited.
     * A missing message fails with MessageOperationError reason notFound, including a repeated delete.
     * The auditReason option supplies an optional community audit-log explanation.
     * Successful deletions and deletions with unknown outcomes remove the cached message.
     * A lost response, timeout, cancellation or closure can leave the deletion applied.
     * Request cleanup is awaited, but the deletion cannot be undone.
     * Deletes with unknown outcomes are never retried automatically
     */
    delete(
        message: MessageReference,
        options?: AuditedRequestOptions,
    ): ResultAsync<void, MessageOperationFailure | CancelledError | ConfigurationError>
    /**
     * Delete one attachment by its decimal ID from a message authored by this bot.
     * The target is copied when execution starts, and the attachment list is neither fetched nor replaced.
     * No gateway connection is needed.
     * Success follows HTTP 204, without waiting for an event.
     * If the last attachment is removed, Fluxer can also delete a message it considers otherwise empty.
     * Successful deletions and deletions with unknown outcomes remove this message's cached copy, and no events are created locally.
     * A notFound failure can mean the attachment is missing without proving the message is absent.
     * Message request limits and deadlines apply, and only confirmed HTTP 429 rejection retries.
     * Storage removal and message updates are separate changes, so a lost response can leave either applied.
     * Cancellation waits for cleanup but cannot undo deletion or guarantee physical erasure
     *
     * @example
     * ```ts
     * import type { Client, MessageReference } from "@neontechspace/fluxerly"
     * export function attachmentDeleteExample(client: Client, message: MessageReference, attachmentId: string) {
     *     return client.messages.deleteAttachment(message, attachmentId)
     * }
     * ```
     */
    deleteAttachment(
        message: MessageReference,
        attachmentId: string,
        options?: RequestOptions,
    ): ResultAsync<void, MessageOperationFailure | CancelledError | ConfigurationError>
    /**
     * Delete 1–100 distinct decimal message IDs from one community channel.
     * Fluxer requires ManageMessages, even for the bot's own messages.
     * Fluxer rejects the request with HTTP 400 and apiError.code twoFactorRequired in a community whose mfaLevel is GuildMfaLevels.Elevated, unless the bot owns the community or its application owner has two-factor authentication enabled.
     * IDs are copied once when execution starts, and that copy is validated and sent, so an entry that changes between reads
     * cannot pass validation with one value and be sent with another.
     * Success follows HTTP 204, not a deletion count or proof that each ID existed, and missing messages are ignored.
     * No gateway connection, automatic selection, chunking or age filter is added.
     * The auditReason option supplies an optional community audit-log explanation.
     * Dispatched requests remove selected cache entries even on rejection, because partial deletion is possible.
     * Only confirmed rate-limit rejection retries.
     * A lost response, timeout, cancellation or closure can leave deletions applied.
     * Input, capacity and HTTP failures use MessageOperationError, and cancellation waits for request cleanup
     *
     * @example
     * ```ts
     * import type { Client } from "@neontechspace/fluxerly"
     * async function cleanupExample(client: Client, channelId: string, selectedIds: readonly string[]) {
     *     return await client.messages.deleteMany(channelId, selectedIds)
     * }
     * ```
     */
    deleteMany(
        channelId: string,
        messageIds: readonly string[],
        options?: AuditedRequestOptions,
    ): ResultAsync<void, MessageOperationFailure | CancelledError | ConfigurationError>
    /**
     * Irreversibly delete this bot's entire authored message history in one channel and in every thread under it, active or archived.
     * Use a decimal channel ID. A thread ID clears only that thread, and for a forum or media channel the deleted messages are the ones in its posts.
     * Other authors' messages are preserved, and no gateway connection, community leave or role change is performed
     *
     * Success follows Fluxer's empty HTTP 202 response.
     * It is not a completed-job report, deletion count, gateway event or proof the channel is empty.
     * Deletion can be partial and can leave new or concurrent messages.
     * There is no recovery token, automatic reconciliation or atomicity guarantee
     *
     * Bot credentials satisfy Fluxer's extra authentication checks, called sudo checks, and no extra sudo input is accepted.
     * Fluxer handles attachment removal without guaranteeing physical provider-storage or CDN erasure.
     * The default deadline, rest.defaultTimeoutMs (30,000 ms unless configured), includes capacity and rate-limit waits.
     * Only confirmed HTTP 429 rejection retries, and a 5xx or lost response never causes a replay.
     * After dispatch, the entire enabled message cache is cleared and older pending reads cannot restore it.
     * No gateway events are created locally.
     * Cancellation or closure waits for request cleanup but cannot undo deletion.
     * Options must include confirm: true. Without it, the call fails before any request with reason input and path options.confirm.
     * Input, capacity and HTTP failures use MessageOperationError for deleteOwnMessages
     */
    deleteOwnMessages(
        channelId: string,
        options: OwnMessageDeletionOptions,
    ): ResultAsync<void, MessageOperationFailure | CancelledError | ConfigurationError>
}
