import type { AskOptions as TextAskOptions, ChannelAskOptions as TextChannelAskOptions } from "#sdk/message-prompt"
import type { AssetQuality } from "#sdk/assets"
import type { AttachmentTransformFormat } from "#sdk/attachments"
import type { OperationOptions } from "#sdk/client"
import type { PageTurners } from "#sdk/reaction-pages"
import type { ReactionEmojiInput } from "#sdk/reactions"
import type { MessageCleanupProgress } from "#sdk/message-cleanup"

/** Settings for one remote operation: Its deadline and an optional AbortSignal.
 * Methods document what their deadline and cancellation cover beyond these rules
 *
 * @category Options
 */
export interface RequestOptions extends OperationOptions {
    /** Total milliseconds for this call, an integer from 1 through 2,147,483,647.
     * For a bot client's REST calls it covers local queueing, rate-limit waits, retries and HTTP, and defaults to the
     * client's rest.defaultTimeoutMs, 30,000 unless configured. Calls outside a bot client's REST settings, such as
     * standalone webhook clients, OAuth, instance discovery and gateway counts, default to 30,000.
     * Owned cleanup is awaited afterward, so the call can finish later than this deadline
     */
    readonly timeoutMs?: number
}

/** Settings for a remote mutation that Fluxer can record in the community audit log: Its deadline, an optional
 * AbortSignal and an optional reason. Aborting cannot roll back a mutation Fluxer already received
 *
 * @category Options
 */
export interface AuditedRequestOptions extends RequestOptions {
    /** Optional audit-log reason, 1–512 UTF-16 code units after U+000C and U+202E removal and trimming, in any language.
     * Fluxer silently drops a reason outside that range, so the SDK fails it locally. The trimmed reason is sent.
     * Sent only as the X-Audit-Log-Reason header, percent-encoded in UTF-8, which Fluxer decodes back to the reason.
     * Control characters, line separators and lone surrogates fail before dispatch. Omission sends no header. Never included in SDK errors or diagnostics.
     * Header delivery does not guarantee that Fluxer stores the reason in an audit entry. Methods name the known paths that do not
     */
    readonly auditReason?: string
}

/** Set how long a member stream can run and how many unread bytes it can hold.
 * The SDK checks and copies these settings when consumption starts, not when the iterator or native Stream is created.
 * One client admits one member stream across its local shards, sharing four request slots with count calls.
 * It sends at most 12 member requests in any 11 seconds, keeping under Fluxer's limit of 12 per account in 10 seconds.
 * The children of one supervisor keep that count together.
 * Ending the stream early releases the SDK's local request slot but cannot stop work Fluxer has already started
 *
 * Aborting the signal releases local intake even while consumption is paused, not remote provider work
 *
 * @category Guilds and members
 */
export interface MemberChunkOptions extends OperationOptions {
    /** Total milliseconds from when the SDK accepts the request until the final batch arrives, including waits for
     * gateway pacing, integer 1–2,147,483,647, default 30,000.
     * Pausing consumption does not pause this deadline or the provider. No timeout applies after the full response arrives
     */
    readonly timeoutMs?: number
    /** Maximum source-JSON bytes counted for unread batches, a positive safe integer, default 4,194,304 (4 MiB).
     * Includes a single batch delivered directly to a waiting reader. Overflow fails rather than dropping batches.
     * This bounds the SDK's batch byte accounting, not total JavaScript heap, decoding overhead or caller-held batches
     */
    readonly maxPendingBytes?: number
}

/**
 * Settings for permissions.fetch: The shared deadline of its reads, and whether enabled caches may replace them
 *
 * Aborting the signal cancels only this call and awaits owned cleanup
 *
 * @category Options
 */
export interface PermissionFetchOptions extends RequestOptions {
    /**
     * Read each observation from an enabled cache before fetching it, such as to decide for every command without a
     * request. Default false, which fetches every observation fresh.
     * The guild, member and channel come from their caches when present, and the roles when the everyone role and every
     * member role are all cached, otherwise one list read replaces all of them. A cached channel without its overwrite
     * list is fetched, and a thread's parent channel is read the same way. Only fetches count toward the deadline.
     * Cached observations reflect the last applied gateway events, so they can differ from Fluxer, and their snapshots can
     * come from different moments.
     * Cached entries stay while a shard can resume and are cleared when a new session starts, after which they are fetched.
     * Use the default right before an action where a stale grant matters. With the caches disabled, the call behaves
     * as it does by default. A value that is not a boolean fails with reason input
     */
    readonly preferCache?: boolean
}

/** Choose whether deleting a community emoji or sticker also requests removal of its image asset.
 * The inherited timeout and auditReason follow AuditedRequestOptions.
 * Removing the image is a separate queued job. Deleting the community entry does not wait for it to finish
 *
 * Deletion starts immediately. Aborting the signal awaits cleanup but cannot undo deletion or queued purging
 *
 * @category Options
 */
export interface ExpressionDeleteOptions extends AuditedRequestOptions {
    /** False/default removes the community entry without asking to purge its image.
     * True additionally requests irreversible queued asset/CDN removal and requires Fluxer's expression-purge feature.
     * HTTP success does not mean the purge job has finished. Failure after dispatch can leave either effect applied
     */
    readonly purge?: boolean
}

/** Limit the bytes and time used by an attachment download.
 * The maxBytes option is required, a positive safe integer. The SDK sets no upper limit of its own, because Fluxer
 * decides how large an attachment may be: A bot can send up to its upload limit, 50 MiB unless the instance raises it,
 * and people up to theirs, as much as 500 MiB by default.
 * This limits returned bytes, not the file size on Fluxer, total JavaScript memory or buffering while the SDK assembles the result.
 * The timeoutMs option covers endpoint discovery, URL validation and the full GET, and defaults to the client's rest.defaultTimeoutMs, 30,000 unless configured.
 * The SDK still waits for cleanup after the deadline.
 * Media discovery and GETs use client-local media slots, separate from the REST/upload slots. The media slots default to four (rest.mediaConcurrency), and the REST slots to four per local shard (rest.concurrency).
 * Both pools share the pending-request budget. Media does not wait for bot API rate limits
 *
 * Aborting the signal cancels this download, not the client or other operations
 *
 * @category Messages
 */
export interface AttachmentDownloadOptions extends OperationOptions {
    /** Maximum bytes to accept, required and a positive safe integer. Exceeding it fails with reason tooLarge rather than
     * truncating. A buffered download holds that many bytes in memory, so use attachments.stream for large files
     */
    readonly maxBytes: number
    /** Total deadline in milliseconds, an integer from 1 through 2,147,483,647, including discovery, any URL refresh and
     * the GET. Defaults to the client's rest.defaultTimeoutMs, 30,000 unless configured. Cleanup is still awaited after expiry
     */
    readonly timeoutMs?: number
    /**
     * Refresh the attachment URL once with `attachments.refreshUrls` when `attachment.expired` is true before the first
     * GET, or when the first GET returns HTTP 401, 403 or 404 before any bytes are emitted.
     * The refreshed URL is revalidated against this instance's trusted attachment paths, then GET is retried once within
     * the original deadline. Defaults to false
     */
    readonly refreshOnExpiry?: boolean
    /** Requested media-proxy width in pixels, an integer from 1 through 8,192. Appended as the width query parameter on GET */
    readonly width?: number
    /** Requested media-proxy height in pixels, an integer from 1 through 8,192. Appended as the height query parameter on GET */
    readonly height?: number
    /** Requested media-proxy output encoding. Appended as the format query parameter on GET */
    readonly format?: AttachmentTransformFormat
    /** Requested media-proxy quality level from AssetQualities. Appended as the quality query parameter on GET */
    readonly quality?: AssetQuality
    /** Request animation preservation or a still frame. Appended as the animated query parameter on GET */
    readonly animated?: boolean
    /** Request Content-Disposition attachment download headers. Appended as the download query parameter on GET */
    readonly download?: boolean
    /** Requested encoder compression effort, an integer from 0 through 9. Appended as the effort query parameter on GET */
    readonly effort?: number
}

/**
 * Request settings for fetching, editing or deleting a message that a webhook client sent
 *
 * Aborting the signal cancels this request, not the webhook client
 *
 * @category Options
 */
export interface WebhookMessageOperationOptions extends RequestOptions {
    /** Decimal ID of the thread that holds the message, sent as the thread_id query parameter. Set it for a message in
     * a thread, because Fluxer looks in the webhook's channel otherwise and answers that the message is unknown.
     * Fluxer rejects a thread that belongs to another channel
     */
    readonly threadId?: string
}

/**
 * Settings for members.fetchCanManage and roles.fetchCanManage: Whose rank to check, whether enabled caches may
 * replace remote reads and the shared deadline of any remote reads
 *
 * Aborting the signal cancels only this call and awaits owned cleanup
 *
 * @category Options
 */
export interface CanManageOptions extends RequestOptions {
    /** User ID of the member whose rank is checked against the target, such as the moderator who ran a command.
     * Omit to check the bot itself. The actor must be a member of the target's community, or the read fails with notFound
     */
    readonly actorUserId?: string
    /**
     * Read each observation from an enabled cache before fetching it. Default false, which fetches every observation fresh.
     * The guild and member snapshots come from their caches when present, and roles come from cache when every needed
     * role (the target role and every explicit role of the checked members) is cached, otherwise one list read replaces
     * all of them. Only remote fetches count toward the deadline.
     * Cached observations reflect the last applied gateway events, so they can differ from Fluxer, and snapshots can
     * come from different moments.
     * With the caches disabled, the call behaves as it does by default. A value that is not a boolean fails with reason input
     */
    readonly preferCache?: boolean
}

/**
 * Timeout-only request settings. A timeoutReason is provider audit metadata, not a stored GuildMember field
 *
 * Timeout changes begin immediately. Aborting the signal waits for owned cleanup but cannot roll back a dispatched timeout change
 *
 * @category Options
 */
export interface TimeoutOptions extends AuditedRequestOptions {
    /** Optional timeout audit metadata. Null or omission sends no meaningful reason. A string must contain 1–512
     * UTF-16 code units after U+000C and U+202E removal and surrounding-whitespace trimming. The original string is sent unchanged
     */
    readonly timeoutReason?: string | null
}

/** Choose who may turn reaction pages and how long they listen.
 * The bot adds ◀ and ▶ reactions, and each click on one shows the previous or next page, wrapping around at the ends.
 * By default, adding or removing an arrow counts as one click, so the bot needs only Add Reactions and Read Message
 * History. Registration needs a connected gateway, like messages.collectReactions
 *
 * Aborting the signal stops listening, removes the bot's arrows and returns CancelledError, leaving the current page shown
 *
 * @category Messages
 */
export interface PaginateOptions extends OperationOptions {
    /**
     * Who may turn pages.
     * Required by messages.paginate, while a command context defaults to the command's author
     */
    readonly users?: PageTurners
    /** Stop after this many milliseconds without an accepted click. Integer 1 through 2,147,483,647, default 60,000 */
    readonly idleMs?: number
    /** Stop after this many milliseconds from registration, regardless of clicks. Integer 1 through 2,147,483,647, default 300,000 */
    readonly timeoutMs?: number
    /** Count only added arrows, and remove the clicker's arrow after each turn so the next click is another addition.
     * The bot then needs Manage Messages. Default false, where adding and removing an arrow both turn the page
     */
    readonly removeClicks?: boolean
}

/** Reaction page settings for messages.paginate, where no message identifies an asker, so users is required
 *
 * @category Messages
 */
export interface ChannelPaginateOptions extends PaginateOptions {
    /** Who may turn pages, such as `[userId]`, or `() => true` for anyone */
    readonly users: PageTurners
}

/** Choose who may confirm or cancel a reaction prompt, which emoji represent each choice and how long it listens.
 * The bot sends the prompt, adds both emoji as the bot, waits for the first allowed reaction addition, and removes both
 * of its own reactions once listening ends. Sending and observing the prompt requires View Channel, Send Messages
 * (or Send Messages in Threads), Add Reactions and Read Message History.
 * Registration needs a connected gateway, like messages.collectReactions
 *
 * Aborting the signal stops listening, removes the bot's reactions and returns CancelledError, leaving the prompt shown
 *
 * @category Messages
 */
export interface ConfirmOptions extends OperationOptions {
    /**
     * Who may confirm or cancel.
     * Required by messages.confirm, while a command context defaults to the command's author
     */
    readonly users?: PageTurners
    /** Emoji that confirms the prompt, default `"✅"`. Accepts any ReactionEmojiInput, must differ from cancelEmoji */
    readonly approveEmoji?: ReactionEmojiInput
    /** Emoji that cancels the prompt, default `"❌"`. Accepts any ReactionEmojiInput, must differ from approveEmoji */
    readonly cancelEmoji?: ReactionEmojiInput
    /** Stop with reason timeout after this many milliseconds from registration. Integer 1 through 2,147,483,647, default 60,000 */
    readonly timeoutMs?: number
}

/** Reaction confirmation settings for messages.confirm, where no message identifies an asker, so users is required
 *
 * @category Messages
 */
export interface ChannelConfirmOptions extends ConfirmOptions {
    /** Who may confirm or cancel, such as `[userId]`, or `() => true` for anyone */
    readonly users: PageTurners
}

/** Settings for a command's text question. Aborting the signal stops listening and cannot undo a sent prompt
 *
 * @category Messages
 */
export type AskOptions<A = string> = TextAskOptions<A> & OperationOptions

/** Settings for messages.ask, where the caller identifies the one person who may answer
 *
 * @category Messages
 */
export type ChannelAskOptions<A = string> = TextChannelAskOptions<A> & OperationOptions

/** Settings for cleanup's batch submissions.
 * One timeoutMs deadline covers the entire cleanup execution, including rate-limit waits between batches.
 * Preview has its own separate per-call deadline and does not accept onProgress
 *
 * Aborting the signal returns CancelledError rather than a partial report. Earlier requests may already have been submitted.
 * Use progress observations for application-owned reconciliation
 *
 * @category Messages
 */
export interface MessageCleanupOptions extends RequestOptions {
    /** Observe submitting, submitted and failed batches synchronously.
     * Return values are not awaited, and the callback does not schedule retries or recovery.
     * A throw, a rejected asynchronous return or a returned or resolved Err result goes to the client-level onError as a
     * progress FailureReport with the thrown, rejected or Err error, or is logged at Error, and cleanup continues.
     * The callback runs synchronously in both entry points, so a returned Effect is not run. It is reported as a progress
     * FailureReport with a TypeError instead of being ignored
     */
    readonly onProgress?: (progress: MessageCleanupProgress) => unknown
}

/** Required confirmation and deadline for deleting this bot's entire authored history in a channel or community.
 * The confirm field must be the literal true, so an accidental call without it fails before any request with reason input
 * and inputValidation path options.confirm
 *
 * Aborting the signal cannot undo a dispatched deletion
 *
 * @category Options
 */
export interface OwnMessageDeletionOptions extends RequestOptions {
    /** Must be true to acknowledge that the deletion is irreversible and cannot be rolled back */
    readonly confirm: true
}

/**
 * Add an optional AbortSignal to the stream limits. Aborting stops this stream's consumption, not the client or other operations
 *
 * @category Messages
 */
export interface AttachmentStreamOptions extends OperationOptions {
    /** Maximum bytes to accept, required and a positive safe integer with no upper limit of the SDK's own. Exceeding it
     * fails with reason tooLarge rather than truncating
     */
    readonly maxBytes: number
    /** Total deadline in milliseconds, an integer from 1 through 2,147,483,647, including discovery, any URL refresh and
     * the GET. Defaults to the client's rest.defaultTimeoutMs, 30,000 unless configured. Cleanup is still awaited after expiry
     */
    readonly timeoutMs?: number
    /**
     * Refresh the attachment URL once with `attachments.refreshUrls` when `attachment.expired` is true before the first
     * GET, or when the first GET returns HTTP 401, 403 or 404 before any bytes are emitted.
     * The refreshed URL is revalidated against this instance's trusted attachment paths, then GET is retried once within
     * the original deadline. Defaults to false
     */
    readonly refreshOnExpiry?: boolean
    /** Requested media-proxy width in pixels, an integer from 1 through 8,192. Appended as the width query parameter on GET */
    readonly width?: number
    /** Requested media-proxy height in pixels, an integer from 1 through 8,192. Appended as the height query parameter on GET */
    readonly height?: number
    /** Requested media-proxy output encoding. Appended as the format query parameter on GET */
    readonly format?: AttachmentTransformFormat
    /** Requested media-proxy quality level from AssetQualities. Appended as the quality query parameter on GET */
    readonly quality?: AssetQuality
    /** Request animation preservation or a still frame. Appended as the animated query parameter on GET */
    readonly animated?: boolean
    /** Request Content-Disposition attachment download headers. Appended as the download query parameter on GET */
    readonly download?: boolean
    /** Requested encoder compression effort, an integer from 0 through 9. Appended as the effort query parameter on GET */
    readonly effort?: number
}

/**
 * Options for ending a live stage instance through client.stages.delete: Deadline, optional AbortSignal, optional
 * audit reason and whether to disconnect everyone currently in the stage channel
 *
 * @category Options
 */
export interface StageInstanceDeleteOptions extends AuditedRequestOptions {
    /** Whether to disconnect everyone currently in the stage channel when ending the stage. Requires MoveMembers. Defaults to false */
    readonly disconnectAll?: boolean
}

/**
 * Wait deadline and optional AbortSignal for client.voice.joinAndWait.
 * Concurrent calls on the same shard are serialized, and waiting for the shard queue counts toward timeoutMs.
 * Defaults to 15,000 ms when timeoutMs is omitted
 *
 * @category Client and lifecycle
 */
export interface VoiceJoinWaitOptions extends OperationOptions {
    /**
     * Maximum milliseconds to wait for the matching VoiceServerUpdate grant or opcode 12 refusal, including any time
     * spent queued behind an earlier joinAndWait call on the same shard, an integer from 1 through 2,147,483,647,
     * default 15,000
     */
    readonly timeoutMs?: number
}

/**
 * Target shard selection and optional AbortSignal for client.voice.disconnectAll.
 * Omit shardId to send the disconnect command on every ready local shard
 *
 * @category Client and lifecycle
 */
export interface VoiceDisconnectAllOptions extends OperationOptions {
    /** Local shard ID to disconnect, as a non-negative integer. Omit to send the disconnect command on every ready local shard */
    readonly shardId?: number
}

/**
 * Request options for client.instance.fetchExperiments, adding conditional ETag validation and an optional AbortSignal
 *
 * @category Options
 */
export interface ExperimentFetchOptions extends RequestOptions {
    /** Previously returned ETag header value, sent as If-None-Match so Fluxer may answer HTTP 304 when unchanged */
    readonly etag?: string
}

/**
 * Request options for deleting a community channel, adding whether to also delete messages authored by the caller
 *
 * @category Options
 */
export interface ChannelDeleteOptions extends AuditedRequestOptions {
    /** Whether to also delete messages authored by the caller in the channel when supported. Defaults to false */
    readonly deleteMessages?: boolean
}

/**
 * Request options for closing a private conversation or removing a group DM recipient
 *
 * @category Options
 */
export interface DirectMessageCloseOptions extends RequestOptions {
    /** Whether to suppress the system message when leaving a group DM. Defaults to false */
    readonly silent?: boolean
    /** Whether to also delete all messages the caller authored in the group DM before leaving. Defaults to false */
    readonly deleteMessages?: boolean
}

/**
 * Request options for leaving a community with client.guilds.leave
 *
 * @category Options
 */
export interface GuildLeaveOptions extends RequestOptions {
    /** Whether to also delete every message the caller authored in the community before leaving. Defaults to false */
    readonly deleteMessages?: boolean
}

/**
 * Request options for sending a message with WebhookClient.send
 *
 * @category Options
 */
export interface WebhookSendOptions extends RequestOptions {
    /** Whether Fluxer should wait and return the created Message (true, default) or return HTTP 204 with no body (false) */
    readonly wait?: boolean
}

/**
 * Request options for adding or removing a message reaction with an optional gateway session synchronization ID
 *
 * @category Options
 */
export interface ReactionRequestOptions extends RequestOptions {
    /** Optional gateway session identifier (1 through 64 characters) sent as the session_id query parameter */
    readonly sessionId?: string
}
