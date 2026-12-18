import type * as Effect from "effect/Effect"
import type * as Scope from "effect/Scope"
import type { CacheChange, CacheObserverOptions } from "#sdk/cache"
import type {
    CacheSnapshot,
    CacheSnapshotExportOptions,
    CacheSnapshotImportOptions,
    CacheSnapshotImportReport,
} from "#sdk/cache-snapshot"
import type { CacheEntriesOptions, CachedResources, CacheKind } from "#sdk/client"
import type { Message, MessageCore } from "#sdk/messages"

/**
 * Stop receiving cache changes from client.cache.onChange before its registration Scope closes
 *
 * @category Caching
 */
export interface CacheObserver {
    /** Identifier of this observer, such as cacheChange#3, used in its log records and failure reports */
    readonly id: string
    /** Stop delivering changes, including changes recorded or waiting but not yet delivered, and interrupt running listener work without waiting for it. Repeated calls do nothing */
    close(): Effect.Effect<void>
}

/** Inspect, clear or remove entries of this client's optional in-memory caches.
 * These controls do not request fresh data or change remote resources. Cache change listeners retain the Effect
 * services available at registration
 *
 * @category Caching
 */
export interface ClientCache<M extends MessageCore = Message> {
    /**
     * Return frozen snapshots from one configured cache category, ordered least to most recently used.
     * The limit option defaults to 100 and accepts a positive safe integer from 1 through 1,000. It is read once, so the
     * validated limit is the one applied.
     * Expired entries are released first.
     * Enumeration neither refreshes them nor changes eviction order, while local lookups do promote recency.
     * Unlike diagnostics, the array contains actual cached resource data, and no network request or remote completeness claim is made.
     * It may be partial because cache limits, expiry, conflicts, gateway gaps, clear or shutdown can discard entries.
     * A closed client produces an empty array.
     * Invalid kind or limit is misuse: The default API throws ConfigurationError without exposing the rejected value, and the native API dies with it
     *
     * @remarks
     * Captures no service or scope.
     * Interruption before execution leaves cache state unchanged, and once started it completes synchronously
     */
    entries<K extends CacheKind>(
        kind: K,
        options?: CacheEntriesOptions,
    ): Effect.Effect<readonly CachedResources<M>[K][]>
    /**
     * Release data held by this client's caches without changing which caches are enabled.
     * Pass a kind to release only that category, or omit it to release every category.
     * Objects already returned to the caller, requests and remote resources stay unchanged.
     * Older in-flight reads cannot refill the cleared entries and may skip caching their results, while later reads can cache normally.
     * Existing write-related invalidation remains in effect.
     * Clearing messages also resets the history used to skip conflicting message snapshot imports.
     * Each category that held entries reports one clear change to cache.onChange listeners, and a disabled category is left as is.
     * This runs immediately, takes no signal and can be repeated, including after closure.
     * An invalid kind is misuse: Both APIs throw ConfigurationError without exposing the rejected value
     */
    clear(kind?: CacheKind): void
    /**
     * Remove one entry from a cache category by its key, without fetching, refreshing or changing the remote resource.
     * The key uses the format described on CacheChange: `channelId:messageId` for messages, `guildId:userId` for members,
     * `guildId:id` for roles, emojis and stickers, `guildId:connectionId` for voiceStates, and the resource ID alone for communities, channels, users and direct messages.
     * Each ID in the key may carry surrounding whitespace, which is trimmed, as for every ID the SDK accepts.
     * Objects already returned to the caller stay unchanged.
     * Reads of this category already in flight cannot restore the removed entry and some may skip caching their other results,
     * while later reads and events can cache it again.
     * A removed entry reports one delete change to cache.onChange listeners. A missing entry or disabled category reports no change.
     * With message caching enabled, deleting a message also blocks default snapshot imports of that message even when absent.
     * This runs immediately, takes no signal and can be repeated, including after closure.
     * An invalid kind or key is misuse: Both APIs throw ConfigurationError without exposing the rejected value
     *
     * @example
     * ```ts
     * import { Effect } from "effect"
     * import type { Client } from "@neontechspace/fluxerly/effect"
     * export function forgetMember(client: Client, guildId: string, userId: string) {
     *     return Effect.sync(() => client.cache.delete("members", `${guildId}:${userId}`))
     * }
     * ```
     */
    delete(kind: CacheKind, key: string): void
    /**
     * Observe every later change to this client's local caches: Stored or replaced entries, removed entries and whole-category clears.
     * Changes are delivered in the order they were applied, from a microtask after the cache work that produced them, so a listener never runs inside a cache operation and can read or clear the cache itself.
     * Lookups, enumeration and diagnostics are not changes, and a clear is reported only for a category that held at least one entry.
     * No change is recorded while no listener is registered, and a new listener receives no earlier changes or current contents.
     * Delivery has no ordering relative to event handlers, and listener work never changes a cache result, a REST outcome or event delivery.
     * A failing listener is reported as a cache failure to the client-level onError, or logged at Error, and keeps receiving later changes.
     * Client shutdown records its final clears, then closes every observer without waiting for unfinished listener calls.
     * A listener with a free call receives those clears, and changes still waiting for a busy listener are dropped with a cache.changesDropped Warn.
     * Registering after shutdown returns an observer that never receives a change.
     * A listener that is not a function, or invalid options, is misuse: The default API throws ConfigurationError, and the native API dies with it
     *
     * @remarks
     * Registration runs when this Effect executes and lasts until observer close, client shutdown or the closing of the executing Scope.
     * Each change starts the listener's Effect in its own fiber with the services available at registration, without awaiting it,
     * so asynchronous listener work overlaps, up to options.concurrency running fibers, 256 by default. Synchronous Effects finish before the next change starts.
     * Later changes then wait in order, up to options.maxPendingChanges, 256 by default, and a change arriving at that limit
     * drops the oldest waiting change with a cache.changesDropped Warn.
     * A failed or defective listener Effect is reported with its full Cause. Closing the observer interrupts listener fibers still running and discards waiting changes.
     * A throwing options getter dies with the thrown value
     *
     * @example
     * ```ts
     * import { Effect } from "effect"
     * import type { Client } from "@neontechspace/fluxerly/effect"
     * export function cacheChangesExample(client: Client) {
     *     return client.cache.onChange((change) => Effect.logDebug(`${change.kind} ${change.op}`))
     * }
     * ```
     */
    onChange<E = never, R = never>(
        listener: (change: CacheChange) => Effect.Effect<unknown, E, R>,
        options?: CacheObserverOptions,
    ): Effect.Effect<CacheObserver, never, R | Scope.Scope>
    /**
     * Export a frozen point-in-time snapshot of configured cache categories for persistence or warm restarts.
     * Pass `options.kinds` to export only a subset of categories, or omit options to export every configured category.
     * Each exported snapshot stamps a fingerprint derived from the Fluxer instance and bot token so another bot or
     * instance cannot import it, and rotating the bot token changes the fingerprint and invalidates prior snapshots.
     * Expired entries are omitted, and export neither refreshes entries nor changes eviction order.
     * No network request is made, and a closed client returns an empty snapshot.
     * This runs immediately, takes no signal and can be repeated, including after closure.
     * Invalid options are misuse: Both APIs throw ConfigurationError without exposing the rejected value
     */
    exportSnapshot(options?: CacheSnapshotExportOptions): CacheSnapshot<M>
    /**
     * Hydrate enabled local caches from a previously exported snapshot without making network requests.
     * Incompatible envelopes, such as a mismatched version, shard count or message field selection, a missing or
     * mismatched instance-and-token fingerprint (including after bot token rotation), or a snapshot older than
     * options.maxAgeMs, are rejected without modifying any cache.
     * By default, existing entries and conflicts with gateway events or REST observations are skipped.
     * A community removal or loss of availability also blocks messages from that community and messages without a community ID.
     * When the bounded message history fills, imports can skip entire channels or all messages until the message cache is cleared.
     * Pass overwriteExisting true to allow replacement, including recovery of deleted messages. Channel entries that collide with a live entry
     * from another community or between a thread and a non-thread channel are still skipped.
     * A closed client rejects the import without modifying any cache.
     * This runs immediately, takes no signal and can be repeated, including after closure.
     * Invalid options are misuse: Both APIs throw ConfigurationError without exposing the rejected value
     */
    importSnapshot(snapshot: CacheSnapshot<M>, options?: CacheSnapshotImportOptions): CacheSnapshotImportReport
}
