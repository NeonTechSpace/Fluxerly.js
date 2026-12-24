import type { ResultAsync, Result } from "neverthrow"
import type { GuildThreadChannel, ThreadMember, ChannelOperationFailure } from "#sdk/channels"
import type { CancelledError, ConfigurationError } from "#sdk/errors"
import type { Message, MessageCore, MessageReference } from "#sdk/messages"
import type { PaginationError } from "#sdk/pagination"
import type {
    ArchivedThreadIterationQuery,
    ArchivedThreadPage,
    ArchivedThreadQuery,
    ForumPost,
    ForumPostCreate,
    ForumPostData,
    ThreadCreate,
    ThreadEdit,
    ThreadFromMessageCreate,
    ThreadMemberIterationQuery,
    ThreadMemberPageQuery,
    ThreadMemberQuery,
    ThreadSearchPage,
    ThreadSearchQuery,
} from "#sdk/threads"
import type { RequestOptions, AuditedRequestOptions } from "./options.js"

/**
 * Create threads and forum posts, change, list and search threads, and manage thread members.
 * Every method uses HTTP without a gateway connection. Methods returning ResultAsync start immediately, while
 * iterateArchived and iterateMembers start reading when iteration begins.
 * Bots can use threads in every community where Fluxer enables them, without a capability setting.
 * Read a thread with channels.fetch, delete it with channels.delete and send to it with messages.send and its ID
 *
 * @remarks
 * Supply decimal IDs. Requests share the client's REST slots and queue limits.
 * The default deadline, rest.defaultTimeoutMs (30,000 ms unless configured), includes capacity, rate-limit and retry waits.
 * Eligible reads retry transport and HTTP 500, 502, 503 or 504 failures at most twice.
 * Writes retry only confirmed HTTP 429 rejection, and no write is followed by an automatic confirmation fetch.
 * Manage Threads is an elevated permission.
 * In a community whose mfaLevel is GuildMfaLevels.Elevated, an action that needs it fails with apiError.code twoFactorRequired, unless the bot owns the community or its application owner has two-factor authentication enabled.
 * The create, createFromMessage, createPost and edit methods accept a raw audit reason through
 * AuditedRequestOptions, and the other methods reject auditReason.
 * The fetchActive list enters the enabled channel cache, while archived pages, search results, forum posts, post data
 * and member reads do not.
 * The edit, join, leave, addMember and removeMember methods remove their thread from the enabled channel cache.
 * Inputs are copied when called.
 * Expected failures return ChannelOperationError, whose operation names the threads method, or ClientClosedError.
 * Abort returns CancelledError after cleanup.
 * Unexpected failures reject with SdkDefect
 *
 * @category Channels
 */
export interface Threads<M extends MessageCore = Message> {
    /**
     * Create a thread that is not attached to a message in a text or announcement channel, and return its frozen
     * snapshot. The bot becomes the thread's first member, and Fluxer posts a ThreadCreated notice in the parent channel
     * for a public or announcement thread.
     * Fluxer requires Create Public Threads, or Create Private Threads for a private thread.
     * Use createPost in a forum or media channel.
     * A lost response can leave the thread created, and the SDK never resends it
     *
     * @example
     * ```ts
     * import { ChannelType, ThreadAutoArchiveMinutes, type Client } from "@neontechspace/fluxerly"
     * export async function threadExample(client: Client, channelId: string) {
     *     const thread = await client.threads.create(channelId, {
     *         name: "Release planning",
     *         type: ChannelType.PrivateThread,
     *         autoArchiveMinutes: ThreadAutoArchiveMinutes.OneDay,
     *     })
     *     if (thread.isErr()) throw thread.error
     *     return client.messages.send(thread.value.id, "Planning starts here")
     * }
     * ```
     */
    create(
        channelId: string,
        input: ThreadCreate,
        options?: AuditedRequestOptions,
    ): ResultAsync<GuildThreadChannel, ChannelOperationFailure | CancelledError | ConfigurationError>
    /**
     * Start a public thread on an existing message and return its frozen snapshot.
     * The thread takes the message's ID, and the message gains MessageFlags.HasThread.
     * Only a default message or a reply in a text or announcement channel can start a thread, and only one.
     * In an announcement channel the thread is an announcement thread.
     * Fluxer posts a ThreadCreated notice in the parent channel unless the message is among its five newest messages.
     * Fluxer requires Create Public Threads and Read Message History.
     * A lost response can leave the thread created, and the SDK never resends it.
     * Fluxer can also answer RESOURCE_LOCKED after it created the thread. The SDK then asks again after the wait, and
     * a refusal such as threadAlreadyCreated has the outcome unknown, because the first request may have created it.
     * After an unknown outcome, channels.fetch(message.id) shows whether the thread exists
     */
    createFromMessage(
        message: MessageReference,
        input: ThreadFromMessageCreate,
        options?: AuditedRequestOptions,
    ): ResultAsync<GuildThreadChannel, ChannelOperationFailure | CancelledError | ConfigurationError>
    /**
     * Create a post in a forum or media channel, a public thread with its first message, and return both frozen.
     * Files in the message are sent inline as multipart form data in the same request, never through presigned uploads,
     * under messages.send's attachment rules and the client's upload budget.
     * Fluxer requires Send Messages in the channel plus the permissions the message content needs, and applies the
     * channel's tag rules. When the first message fails, Fluxer removes the new post again.
     * A lost response can leave the post created, and the SDK never resends it
     */
    createPost(
        channelId: string,
        input: ForumPostCreate,
        options?: AuditedRequestOptions,
    ): ResultAsync<ForumPost<M>, ChannelOperationFailure | CancelledError | ConfigurationError>
    /**
     * Change only the supplied thread settings and return the frozen thread.
     * It uses the route and rate limit of channels.edit. ThreadEdit describes which changes the thread's creator may
     * make and which need Manage Threads
     */
    edit(
        threadId: string,
        input: ThreadEdit,
        options?: AuditedRequestOptions,
    ): ResultAsync<GuildThreadChannel, ChannelOperationFailure | CancelledError | ConfigurationError>
    /**
     * Fetch every active thread the bot can view in a community, newest first, as one frozen list.
     * A private thread appears when the bot joined it or can manage threads in its parent channel.
     * Each thread the bot joined has membership set
     */
    fetchActive(
        guildId: string,
        options?: RequestOptions,
    ): ResultAsync<readonly GuildThreadChannel[], ChannelOperationFailure | CancelledError | ConfigurationError>
    /**
     * Fetch one frozen page of archived threads of a text, announcement, forum or media channel, as ArchivedThreadQuery
     * selects. Scopes "public" and "private" list the most recently archived first, and "joinedPrivate" lists the newest
     * threads first. Each thread the bot joined has membership set.
     * Fluxer requires Read Message History, plus Manage Threads for scope "private"
     */
    fetchArchived(
        channelId: string,
        query?: ArchivedThreadQuery,
        options?: RequestOptions,
    ): ResultAsync<ArchivedThreadPage, ChannelOperationFailure | CancelledError | ConfigurationError>
    /**
     * Read archived threads of a text, announcement, forum or media channel across pages, as threads.fetchArchived
     * lists them for the chosen scope, buffering one page and never prefetching.
     * The maxItems option is required. The pageSize option defaults to 50 and accepts 2–100, maxPages defaults to the
     * pages maxItems needs at pageSize plus 100, and timeoutMs applies to each page.
     * The SDK chooses each next cursor from the page's last thread: Its archive time for "public" and "private", with
     * the handling of threads archived in the same millisecond that ArchivedThreadIterationQuery describes, or its ID for
     * "joinedPrivate". A page whose hasMore is false, or reaching maxItems, ends the scan.
     * Each thread the bot joined has membership set, and the threads do not enter the channel cache.
     * Invalid traversal input, a stalled cursor or reaching the page budget fails with PaginationError, and remote
     * failures keep threads.fetchArchived's errors, such as a missing Manage Threads permission for scope "private".
     * Each consumption is independent, and client closure releases the page and fails the next pull
     *
     * @example
     * ```ts
     * import type { Client } from "@neontechspace/fluxerly"
     *
     * export async function archivedThreadNames(client: Client, channelId: string) {
     *     const names: string[] = []
     *     for await (const result of client.threads.iterateArchived(channelId, { maxItems: 500 })) {
     *         if (result.isErr()) throw result.error
     *         names.push(result.value.name)
     *     }
     *     return names
     * }
     * ```
     *
     * @remarks
     * Consume the iterable with a for await loop, which starts the first request.
     * An expected failure yields one Err and ends iteration.
     * Breaking the loop releases the buffered page.
     * Abort interrupts pending request work and waits for cleanup
     */
    iterateArchived(
        channelId: string,
        query: ArchivedThreadIterationQuery,
        options?: RequestOptions,
    ): AsyncIterable<
        Result<GuildThreadChannel, ChannelOperationFailure | PaginationError | CancelledError | ConfigurationError>
    >
    /**
     * Search the threads of a text, announcement, forum or media channel by name, tags and state, and return one frozen
     * page. Fluxer requires Read Message History.
     * A search at offset zero can start a background check for missing threads and still omit archived posts.
     * Use threads.fetchArchived or threads.iterateArchived to list archived posts without relying on the search index.
     * While Fluxer builds the community's search index it answers HTTP 202 with code SEARCH_INDEX_NOT_READY, which this
     * method returns as an indexing page without retrying. Any other HTTP 202 answer fails with reason response.
     * While Fluxer's search service is turned off, the call fails with reason rejected and apiError.providerCode
     * FEATURE_TEMPORARILY_DISABLED
     */
    search(
        channelId: string,
        query?: ThreadSearchQuery,
        options?: RequestOptions,
    ): ResultAsync<ThreadSearchPage<M>, ChannelOperationFailure | CancelledError | ConfigurationError>
    /**
     * Read the creator and first message of up to 100 posts in a forum or media channel, as one frozen list in the
     * order of threadIds. Fluxer requires Read Message History.
     * An ID that is not a post in the channel gives an entry whose owner and firstMessage are null.
     * Each owner is decoded with the channel's community, which comes from the channel cache when the channel is cached
     * there, otherwise from one extra channel read that shares the deadline and whose failure fails this read.
     * It sends a POST that only reads, so it retries transport failures and HTTP 500, 502, 503 or 504 like a read.
     * An empty list, more than 100 IDs or an ID that is not a decimal string fails with reason input and outcome
     * notDispatched, without sending anything
     */
    fetchPostData(
        channelId: string,
        threadIds: readonly string[],
        options?: RequestOptions,
    ): ResultAsync<readonly ForumPostData<M>[], ChannelOperationFailure | CancelledError | ConfigurationError>
    /**
     * Add the bot to a thread, succeeding with no value after HTTP 204. Joining a thread the bot already belongs to also
     * succeeds. An archived thread cannot be joined, and a locked one needs Manage Threads
     */
    join(
        threadId: string,
        options?: RequestOptions,
    ): ResultAsync<void, ChannelOperationFailure | CancelledError | ConfigurationError>
    /**
     * Remove the bot from a thread, succeeding with no value after HTTP 204.
     * An archived thread cannot be left, and Fluxer rejects a bot that is not a member with UNKNOWN_THREAD_MEMBER
     */
    leave(
        threadId: string,
        options?: RequestOptions,
    ): ResultAsync<void, ChannelOperationFailure | CancelledError | ConfigurationError>
    /**
     * Add a community member who can view the parent channel to a thread, succeeding with no value after HTTP 204.
     * Adding a current member also succeeds, and otherwise Fluxer posts a RecipientAdd notice in the thread.
     * Fluxer requires Send Messages In Threads, plus Manage Threads in a locked thread and in a private thread that is
     * not invitable, unless the added member can manage threads. An archived thread accepts no new members
     */
    addMember(
        threadId: string,
        userId: string,
        options?: RequestOptions,
    ): ResultAsync<void, ChannelOperationFailure | CancelledError | ConfigurationError>
    /**
     * Remove a member from a thread, succeeding with no value after HTTP 204, and Fluxer posts a RecipientRemove notice
     * in the thread. Removing the bot's own ID works like leave.
     * Fluxer requires Manage Threads unless the bot created the private thread. A user who is not a member fails with
     * UNKNOWN_THREAD_MEMBER, and an archived thread cannot change
     */
    removeMember(
        threadId: string,
        userId: string,
        options?: RequestOptions,
    ): ResultAsync<void, ChannelOperationFailure | CancelledError | ConfigurationError>
    /**
     * Fetch one thread member as a frozen ThreadMember. A user who is not a member fails with UNKNOWN_THREAD_MEMBER.
     * With withMember, member holds the user's community membership while the user has one. Its community comes from
     * the channel cache when the thread is cached there, otherwise from one extra channel read that shares the deadline
     * and whose failure fails this call
     */
    fetchMember(
        threadId: string,
        userId: string,
        query?: ThreadMemberQuery,
        options?: RequestOptions,
    ): ResultAsync<ThreadMember, ChannelOperationFailure | CancelledError | ConfigurationError>
    /**
     * Fetch one page of thread members in ascending user ID order, as frozen ThreadMember values.
     * With withMember, each member holds the user's community membership while the user has one, with the community
     * resolved as fetchMember describes
     */
    fetchMembers(
        threadId: string,
        query?: ThreadMemberPageQuery,
        options?: RequestOptions,
    ): ResultAsync<readonly ThreadMember[], ChannelOperationFailure | CancelledError | ConfigurationError>
    /**
     * Read thread members in ascending user ID order, buffering one page and never prefetching.
     * The maxItems option is required. The pageSize option defaults to 100 and accepts 1–100, maxPages defaults to the pages maxItems needs at pageSize plus 100,
     * and timeoutMs applies to each page. An empty page or maxItems ends the scan.
     * Invalid traversal input, a stalled cursor or reaching the page budget fails with PaginationError, and remote
     * failures keep threads.fetchMembers's errors.
     * With withMember, one consumption resolves the thread's community once, as fetchMember describes.
     * Each consumption is independent, and client closure releases the page and fails the next pull
     *
     * @remarks
     * Consume the iterable with a for await loop, which starts the first request.
     * An expected failure yields one Err and ends iteration.
     * Breaking the loop releases the buffered page.
     * Abort interrupts pending request work and waits for cleanup
     */
    iterateMembers(
        threadId: string,
        query: ThreadMemberIterationQuery,
        options?: RequestOptions,
    ): AsyncIterable<
        Result<ThreadMember, ChannelOperationFailure | PaginationError | CancelledError | ConfigurationError>
    >
}
