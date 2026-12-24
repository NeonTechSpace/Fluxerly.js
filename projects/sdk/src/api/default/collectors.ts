/// <reference lib="esnext.disposable" preserve="true" />
import type { ResultAsync } from "neverthrow"
import type { OperationOptions } from "#sdk/client"
import type { CancelledError, ConfigurationError } from "#sdk/errors"
import type { ReactionCollectorResult, CollectorFailure, CollectorResult } from "#sdk/collectors"
import type { Message, MessageCore } from "#sdk/messages"
import type { EventBufferOptions } from "#sdk/events"
import type { MessageReaction, ReactionEmojiInput } from "#sdk/reactions"

/**
 * Wait for the bounded message collection created by messages.collect.
 * Use close to end intake early and result to obtain its final result.
 * On Node.js 24 and newer, use `await using` to close the collector and wait for its cleanup when the enclosing block ends
 *
 * @category Events and collectors
 */
export interface Collector<M extends MessageCore = Message> {
    /**
     * Stop accepting messages now, keeping accepted messages for a successful partial result.
     * Repeated calls preserve whichever terminal outcome was recorded first.
     * Use result to await callback cleanup and read the collection
     *
     * @remarks
     * Returns immediately
     */
    close(): void
    /**
     * Wait for the final frozen collection result after timer, queue, filter, listener and callback cleanup.
     * Idle, timeout or stop can succeed with no messages or a partial collection.
     * Collection cancellation, filter or callback failure, overflow, gateway loss and client closure fail without partial messages.
     * Multiple or later waiters receive the same collection outcome.
     * Cancelling this wait affects only the waiter, not collection.
     * Keeping the handle or successful result keeps its message snapshots in memory
     *
     * @remarks
     * Unexpected SDK failures reject with SdkDefect
     */
    result(
        options?: OperationOptions,
    ): ResultAsync<CollectorResult<M>, CollectorFailure | CancelledError | ConfigurationError>
    /**
     * Close this collector and wait for its cleanup, as `await using` does on Node.js 24 and newer.
     * The collection outcome is not rethrown here. Read it from result when it matters
     */
    [Symbol.asyncDispose](): Promise<void>
}

/**
 * Wait for the reaction-addition collection created by messages.collectReactions.
 * Use close to end intake early and result to obtain the observations.
 * Collected additions are observations, not current votes
 *
 * @category Events and collectors
 */
export interface ReactionCollector {
    /**
     * Stop accepting additions now and keep accepted observations for a successful partial result.
     * Repeated calls preserve the first recorded outcome.
     * Use result to await callback cleanup and read the observations
     *
     * @remarks
     * Returns immediately
     */
    close(): void
    /**
     * Wait for the final frozen reaction result after queue, timer, filter, listener and callback cleanup.
     * Idle, timeout or stop can succeed with empty or partial observations.
     * Collection cancellation, filter or callback failure, overflow, gateway loss and client shutdown fail without partial observations.
     * Multiple or later waiters receive the same outcome.
     * Cancelling this wait affects only the waiter, not collection.
     * Keeping the handle or successful result retains its snapshots in memory
     *
     * @remarks
     * Unexpected failures reject with SdkDefect
     */
    result(
        options?: OperationOptions,
    ): ResultAsync<ReactionCollectorResult, CollectorFailure | CancelledError | ConfigurationError>
    /**
     * Close this collector and wait for its cleanup, as `await using` does on Node.js 24 and newer.
     * The collection outcome is not rethrown here. Read it from result when it matters
     */
    [Symbol.asyncDispose](): Promise<void>
}

/** Choose which new messages to collect in one channel and when to stop.
 * Connect the client before registering. Collection does not read history or connect automatically.
 * Only messageCreate observations are collected, using this client's selected message fields.
 * Each accepted message ID is counted once. Later edits and deletions do not revise the result.
 * Reaching the count or a listening deadline can finish successfully. Filter, handler, budget and connection failures return no partial result.
 * For sharded clients, a shard is one gateway connection assigned to a group of communities
 *
 * An optional callback handles each accepted message, and an optional AbortSignal cancels the whole collection.
 * The Effect entry point instead accepts an Effect handler and owns collection through its registration scope
 *
 * @category Events and collectors
 */
export interface CollectorOptions<M extends MessageCore = Message> extends EventBufferOptions {
    /**
     * Community that owns this channel, as a positive decimal ID within the unsigned 64-bit range.
     * The caller must supply the correct community, because the SDK does not fetch the channel to verify membership.
     * Its assigned gateway shard must be connected. Recovery of that shard ends collection, while unrelated shards do not.
     * Events with a different supplied guildId are discarded. Missing community context does not prove the channel is private.
     * Omit this option for unknown or private scope. Then the whole gateway must be connected and any shard recovery ends collection
     */
    readonly guildId?: string
    /** Stop successfully after this many accepted messages and their callbacks. Positive safe integer, default 1 */
    readonly maxMessages?: number
    /** Stop successfully after this many milliseconds from registration, regardless of activity. Integer 1 through 2,147,483,647, default 30,000 */
    readonly timeoutMs?: number
    /**
     * Stop successfully after this many milliseconds without an accepted message. Omit to disable this deadline.
     * Integer 1 through 2,147,483,647. The interval starts at registration and resets before each accepted message's callback.
     * Rejected messages, duplicate IDs and messages still queued do not reset it. Callback time counts as idle time.
     * The earlier idle or total deadline wins. Equal deadlines produce reason timeout
     */
    readonly idleMs?: number
    /** Maximum UTF-8 JSON bytes kept for accepted messages. Positive safe integer, default 4,194,304, not a total memory limit */
    readonly maxBytes?: number
    /**
     * Return true to accept a message, or false to skip it. Omit to accept all messages in the channel, including bots.
     * Runs synchronously in receive order, after channel selection. Do not return a Promise or perform blocking work.
     * Throwing or returning anything except a boolean fails this collector with reason filter. A thrown value is the CollectorError cause.
     * The failure is also reported to the client-level onError with kind filter and the message IDs, or logged at Error.
     * Asynchronous work returned by mistake is neither awaited nor cancelled, and its rejection is discarded.
     * A slow filter blocks other JavaScript work. The collector checks its deadlines again after the filter returns
     */
    readonly filter?: (message: M) => boolean
    /** Process accepted messages one at a time, after filtering and acceptance into the retained-byte budget.
     * Return the asynchronous work so collection can wait for it. If it returns an Err result, collection stops with
     * that error, like a throw. To recover instead, check the Result inside the callback.
     * A throw or rejected Promise fails collection with CollectorError reason handler, whose cause is the thrown value. The callback is not retried.
     * The failure is also reported to the client-level onError with kind collector and the message IDs, or logged at Error.
     * Terminal completion aborts the callback's signal and waits for its returned Promise, including on stop, timeout and shutdown.
     * Work that ignores the signal can hold completion open indefinitely. Do not await this collector's completion here.
     * Awaiting this client's shutdown is safe, also after then, map or another method of its result: Collection fails with
     * ClientClosedError, and closure does not wait for the callback. A callback that starts a shutdown and awaits neither it
     * nor what is chained on it is still waited for. An await in a function that the callback calls counts as its own
     * Requests already dispatched by the callback are not rolled back
     */
    readonly onMessage?: (message: M, signal: AbortSignal) => unknown
    /** Cancel the entire collection. An already-aborted signal rejects registration, a later abort returns CancelledError without partial messages */
    readonly signal?: OperationOptions["signal"]
}

/** Choose which new reaction events to collect on one message and when to stop.
 * By default this listens to single additions and server batches, not existing reactions, removals or current vote totals.
 * Set `includeRemovals: true` to also collect single removals with `action: "add" | "remove"` on each collected item.
 * Repeated user and emoji pairs count as separate observations. No unique-user count is maintained.
 * Connect before registering. Registration does not fetch the message, check existing reactors or connect automatically.
 * A shard is one gateway connection assigned to a group of communities, and guildId can restrict collection to its owning shard
 *
 * The signal option cancels the collection, while the signal passed to onReaction controls its active callback
 *
 * @category Events and collectors
 */
export interface ReactionCollectorOptions extends EventBufferOptions {
    /**
     * Community that owns the target channel, as a positive decimal ID within the unsigned 64-bit range.
     * The caller must supply the correct community, because no channel lookup verifies it.
     * Its assigned gateway shard must be connected. Recovery of that shard ends collection, while unrelated shard recovery does not.
     * Events with a different supplied guildId are discarded. Missing community context does not prove private scope.
     * Omit for private or unknown scope, requiring a connected whole gateway and ending collection on any shard recovery
     */
    readonly guildId?: string
    /** Collect only one emoji or any emoji in a nonempty array, or omit to accept any emoji.
     * Use any ReactionEmojiInput, including Unicode, custom markup and parsed or received emoji, or a nonempty array of them.
     * The SDK normalizes and copies the selector at registration.
     * Unicode text matches after Fluxer's normalization, which removes U+000C and U+202E and trims whitespace. Skin tone counts, but the variation selector U+FE0F does not, so `"❤"` and `"❤️"` select the same reactions. Custom emoji match by ID even after renaming.
     * A custom input still needs a valid name. An empty array or invalid entry fails registration with ConfigurationError field emoji, without a request.
     * Matching runs before filter and onReaction, but after the event enters the queue, so other emoji can still fill the pending queue
     */
    readonly emoji?: ReactionEmojiInput | readonly ReactionEmojiInput[]
    /** Also collect single reaction removals alongside additions. Default false, which collects only additions and omits `action`.
     * When true, every collected MessageReaction (including single additions, batch entries and single removals) carries
     * `action: "add"` or `"remove"`, and removals count toward maxReactions, maxBytes and idleMs just like additions.
     * Bulk clears (messageReactionRemoveAll and messageReactionRemoveEmoji) are never collected
     */
    readonly includeRemovals?: boolean
    /** Stop successfully after this many accepted additions and their callbacks. Repeated pairs count, positive safe integer, default 1 */
    readonly maxReactions?: number
    /** Stop successfully after this many milliseconds from registration. Activity does not extend it, integer 1 through 2,147,483,647, default 30,000 */
    readonly timeoutMs?: number
    /**
     * Stop successfully after this many milliseconds without an accepted addition. Omit to disable.
     * Integer 1 through 2,147,483,647. Starts at registration and resets before each accepted addition's callback.
     * Excluded emoji, rejected additions and unprocessed queue or batch entries do not reset it. Callback time counts as idle time.
     * Repeated pairs reset the interval when accepted. The earlier idle or total deadline wins, with timeout winning ties
     */
    readonly idleMs?: number
    /** Maximum UTF-8 JSON bytes kept for accepted MessageReaction values. Positive safe integer, default 4,194,304, not a total memory limit */
    readonly maxBytes?: number
    /**
     * Return true to accept an addition, or false to skip it. Runs after target and optional emoji matching.
     * With both emoji and filter supplied, both must match. Omission accepts every addition passing the emoji selector.
     * Runs synchronously in receive order, then batch order. A throw or non-boolean return fails only this collector with reason filter,
     * and is reported to the client-level onError with kind filter and the message IDs, or logged at Error.
     * Do not return a Promise. Mistaken asynchronous work is not awaited or cancelled, and its rejection is discarded.
     * Slow code blocks JavaScript. Deadlines are checked after the filter returns
     */
    readonly filter?: (reaction: MessageReaction) => boolean
    /** Process accepted additions sequentially before accepting the next addition.
     * Return asynchronous work so collection can await it. If it returns an Err result, collection stops with that
     * error, like a throw. To recover instead, check the Result inside the callback.
     * Throws and rejected Promises fail with CollectorError reason handler, whose cause is the thrown value, without retrying the callback.
     * The failure is also reported to the client-level onError with kind collector and the message IDs, or logged at Error.
     * Stop, deadlines, cancellation, recovery and shutdown abort the callback signal and wait for its returned Promise.
     * Ignoring the signal can delay completion indefinitely. Do not await collection completion here.
     * Awaiting this client's shutdown is safe, also after then, map or another method of its result: Collection fails with
     * ClientClosedError, and closure does not wait for the callback. A callback that starts a shutdown and awaits neither it
     * nor what is chained on it is still waited for. An await in a function that the callback calls counts as its own
     * Callback requests already dispatched are not rolled back
     */
    readonly onReaction?: (reaction: MessageReaction, signal: AbortSignal) => unknown
    /** Cancel the whole collection. Already-aborted signals reject registration, later abort returns CancelledError without partial additions */
    readonly signal?: OperationOptions["signal"]
}
