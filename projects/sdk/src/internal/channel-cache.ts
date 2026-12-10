/**
 * Optional channel cache: ID-keyed guild-channel and thread observations with client-wide limits and in-flight guards.
 * Invariant: The cache never decides effective permissions. A dispatched mutation invalidates the channel snapshots and
 * pending channel reads it can affect, even when Fluxer rejects it, because a rejected multi-entry reorder does not
 * establish rollback. A mutation confined to one thread affects only that thread, which has no descendants or sibling
 * order. A community-scoped mutation can create, order or move any of the community's channels, and a write to a category
 * can move or re-permission its children, so either affects the whole community. A write to any other channel affects only
 * that channel, plus its threads when the write deletes it or converts its type, and the posts applying a tag it removes,
 * which Fluxer drops from posts on read without a thread update. For the same reasons, a text or announcement channel
 * update takes the cached threads whose type the channel's type cannot hold, and a forum or media channel update takes
 * the cached posts applying a tag the update lacks. Either update also stops the reads in flight from storing the
 * channel's threads, because a read can store the channel's new state before the update arrives. Fluxer gives each
 * new tag a new ID, so a missing ID is a removed tag. A channel's community and whether it is a category never change, so
 * an observation from before the write places it, and a write to a channel the cache cannot place clears every channel,
 * because it can belong to any community.
 * Bulk gateway observations invalidate their guild rather than keeping permissions Fluxer may still be copying, and
 * create or delete events can be visibility changes, not proof of remote creation or deletion. A deleted or hidden channel
 * takes its cached threads, because Fluxer sends no thread deletion for them, and a full channel list never removes
 * threads, which it does not include. Every applied store, removal and whole-cache clear is recorded to the client's change
 * hub, a replacement counting as one store. Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import { isDeepStrictEqual } from "node:util"
import type { ResourceCacheSettings } from "#sdk/cache"
import type { CacheSnapshotEntry } from "#sdk/cache-snapshot"
import type { CacheDiagnostic } from "#sdk/client"
import { ChannelType, isThreadChannel, type GuildChannel, type GuildThreadChannel } from "#sdk/channels"
import type { EventMap, EventName } from "#sdk/events"
import type { LogicalScheduler } from "./logical-scheduler.js"
import type { CacheChangeHub } from "./cache-changes.js"
import { retentionAge } from "./retention-age.js"
import { decodeGuildChannels } from "./channel-decode.js"
import { identifier, record } from "./decode/primitives.js"
import { decodeSnapshotThreads, threadParentTypes } from "./thread-events.js"
import type { DecodedGuildSnapshot } from "./subscription-events.js"
import {
    bigIntJsonByteLength,
    BoundedExpiryStore,
    markBoundedKey,
    resolveHydratedExpiry,
} from "./bounded-expiry-store.js"

export type ChannelCacheRequest = {
    readonly channelId?: string
    readonly guildId?: string
    readonly mutation?: boolean
    /** A complete, authoritative guild list that may reconcile absent channel snapshots */
    readonly replace?: boolean
    /**
     * Marks a mutation confined to the thread named by channelId, or to a new thread when channelId is absent. A thread
     * has no descendants or sibling order, so the change affects no other channel snapshot
     */
    readonly thread?: boolean
    /**
     * Marks a mutation that can change the threads of the channel named by channelId without thread events, as its
     * deletion or a type conversion does
     */
    readonly changesThreads?: boolean
    /**
     * Tells which forum tags a mutation of the forum or media channel named by channelId can remove, so the posts
     * applying one lose it without thread events. Deleting one tag removes that tag, and an edit's availableTags removes
     * every tag it does not list by ID
     */
    readonly removesTag?: (tagId: string) => boolean
}

/** The facts about a channel that a write cannot change, which decide what the write can affect */
type ChannelPlace = Pick<GuildChannel, "guildId" | "type">

export type ChannelCacheGuard = ChannelCacheRequest & {
    /** The target channel's place, observed when a mutation that names one began */
    readonly target?: ChannelPlace
    readonly generation: number
    invalid: boolean
    /** A scoped gateway gap made this read stale, so it must not evict a newer post-gap observation */
    gapped: boolean
    /** The channels whose threads this read must not store, because a change to their threads may postdate its answer */
    stoppedParents?: Set<string>
    success: boolean
}

const categoryType = 4
const emptyChannels: readonly GuildChannel[] = Object.freeze([])
const emptyThreads: readonly GuildThreadChannel[] = Object.freeze([])

const selection = (request: ChannelCacheRequest) => ({
    ...(request.channelId === undefined ? {} : { channelId: request.channelId }),
    ...(request.guildId === undefined ? {} : { guildId: request.guildId }),
})

const overlaps = (left: ChannelCacheRequest, right: ChannelCacheRequest) => {
    if (left.channelId !== undefined && right.channelId !== undefined) return left.channelId === right.channelId
    if (left.guildId !== undefined && right.guildId !== undefined) return left.guildId === right.guildId
    // An ID-only route cannot prove that it belongs to a different guild
    return true
}

const matches = (request: ChannelCacheRequest, channel: GuildChannel) =>
    (request.channelId === undefined || request.channelId === channel.id) &&
    (request.guildId === undefined || request.guildId === channel.guildId)

const notThread = (channel: GuildChannel) => !isThreadChannel(channel)

/** Channel types whose posts Fluxer shows with only the tags the channel still offers */
const forumTypes: ReadonlySet<unknown> = new Set([ChannelType.Forum, ChannelType.Media])

/**
 * The thread types each convertible channel type can hold. Fluxer converts only between text and announcement channels,
 * retyping their public threads to match without thread events for archived ones, and blocks a conversion to an
 * announcement channel while private threads remain
 */
const textThreadTypes = new Map<unknown, ReadonlySet<unknown>>([
    [ChannelType.Text, new Set([ChannelType.PublicThread, ChannelType.PrivateThread])],
    [ChannelType.Announcement, new Set([ChannelType.AnnouncementThread])],
])

/** The tag IDs a channel offers, or undefined when it is not a forum or media channel or its tags are not known */
const tagIds = (channel: GuildChannel | undefined) =>
    channel !== undefined && forumTypes.has(channel.type) && "availableTags" in channel && channel.availableTags
        ? new Set(channel.availableTags.map((tag) => tag.id))
        : undefined

interface SimulatedChannelEntry {
    readonly guildId: string
    readonly isNonThread: boolean
    readonly bytes: number
}

function simulateChannelLru(
    prepared: readonly {
        readonly channel: GuildChannel
        readonly isNonThread: boolean
        readonly bytes: number
    }[],
    overflowGuilds: ReadonlySet<string>,
    limits: { readonly maxEntries: number; readonly maxBytes: number },
): ReadonlyMap<string, SimulatedChannelEntry> {
    const retained = new Map<string, SimulatedChannelEntry>()
    let totalBytes = 0
    for (const item of prepared) {
        if (item.isNonThread && overflowGuilds.has(item.channel.guildId)) continue
        const key = item.channel.id
        const existing = retained.get(key)
        if (existing !== undefined) {
            retained.delete(key)
            totalBytes -= existing.bytes
        }
        while (retained.size >= limits.maxEntries || totalBytes > limits.maxBytes - item.bytes) {
            const oldest = retained.entries().next().value
            if (oldest === undefined) break
            retained.delete(oldest[0])
            totalBytes -= oldest[1].bytes
        }
        retained.set(key, { guildId: item.channel.guildId, isNonThread: item.isNonThread, bytes: item.bytes })
        totalBytes += item.bytes
    }
    return retained
}

function findEvictedChannelGuild(
    activeGuilds: ReadonlySet<string>,
    retained: ReadonlyMap<string, SimulatedChannelEntry>,
    keysByGuild: ReadonlyMap<string, ReadonlyMap<string, number>>,
    lastSeenIndex: ReadonlyMap<string, number>,
): string | undefined {
    let victimGuild: string | undefined
    let earliestEvictedIndex = Number.POSITIVE_INFINITY
    for (const guildId of activeGuilds) {
        const guildKeys = keysByGuild.get(guildId)
        if (guildKeys === undefined) continue
        let guildEarliest = Number.POSITIVE_INFINITY
        for (const entryKey of guildKeys.keys()) {
            const kept = retained.get(entryKey)
            if (kept !== undefined && kept.guildId === guildId && kept.isNonThread) continue
            const index = lastSeenIndex.get(entryKey) ?? Number.POSITIVE_INFINITY
            if (index < guildEarliest) guildEarliest = index
        }
        if (guildEarliest < earliestEvictedIndex) {
            earliestEvictedIndex = guildEarliest
            victimGuild = guildId
        }
    }
    return victimGuild
}

/** One client's bounded guild-channel observations and in-flight guards, never a guild inventory or permission authority */
export class ChannelCache {
    readonly #store: BoundedExpiryStore<string, GuildChannel>
    readonly #now: () => number
    #requests = new Set<ChannelCacheGuard>()
    /** Guilds whose complete non-thread channel list is currently retained */
    readonly #completeGuildIds = new Set<string>()
    /** Cached non-thread channel IDs indexed by guild ID for atomic guild-list reads */
    readonly #nonThreadsByGuild = new Map<string, Set<string>>()
    /** Cached thread IDs indexed by parent channel ID for O(parent threads) lookups and cascade eviction */
    readonly #threadsByParent = new Map<string, Set<string>>()
    readonly #liveTouched = new Set<string>()
    readonly #liveTouchedGuilds = new Set<string>()
    readonly #liveTouchedCompleteGuilds = new Set<string>()
    #liveTouchedAll = false
    #generation = 0
    #closed = false

    constructor(
        private readonly settings: Required<ResourceCacheSettings>,
        now: () => number,
        logical?: LogicalScheduler,
        readonly changes?: CacheChangeHub,
        private readonly report: (error: unknown) => void = () => undefined,
        /** Whether a guild's shard is connected, so that its channel events keep a channel list read now current */
        private readonly live: (guildId: string) => boolean = () => true,
        /** Whether live writes and deletions record conflict-fencing keys for snapshot hydration */
        private readonly trackLiveTouched = true,
    ) {
        this.#now = now
        const indexAdd = (id: string, channel: GuildChannel) => {
            if (isThreadChannel(channel)) {
                let ids = this.#threadsByParent.get(channel.parentId)
                if (!ids) this.#threadsByParent.set(channel.parentId, (ids = new Set()))
                ids.add(id)
                return
            }
            let ids = this.#nonThreadsByGuild.get(channel.guildId)
            if (!ids) this.#nonThreadsByGuild.set(channel.guildId, (ids = new Set()))
            ids.add(id)
        }
        const indexRemove = (id: string, channel: GuildChannel) => {
            if (isThreadChannel(channel)) {
                const ids = this.#threadsByParent.get(channel.parentId)
                if (!ids) return
                ids.delete(id)
                if (ids.size === 0) this.#threadsByParent.delete(channel.parentId)
                return
            }
            const ids = this.#nonThreadsByGuild.get(channel.guildId)
            if (!ids) return
            ids.delete(id)
            if (ids.size === 0) this.#nonThreadsByGuild.delete(channel.guildId)
        }
        const onDeleted = (id: string, channel: GuildChannel) => {
            indexRemove(id, channel)
            if (this.changes?.active) this.changes.record("channels", "delete", id)
        }
        const onLost = (id: string, channel: GuildChannel) => {
            indexRemove(id, channel)
            if (!isThreadChannel(channel)) this.#completeGuildIds.delete(channel.guildId)
            if (this.changes?.active) this.changes.record("channels", "delete", id)
        }
        this.#store = new BoundedExpiryStore<string, GuildChannel>({
            owner: "channel cache",
            maxSize: settings.maxEntries,
            maxBytes: settings.maxBytes,
            now,
            logical,
            sizeOf: bigIntJsonByteLength,
            onSet: (id, channel, previous) => {
                if (previous !== undefined) indexRemove(id, previous)
                indexAdd(id, channel)
                if (this.changes?.active) this.changes.record("channels", "set", id)
            },
            onDelete: onDeleted,
            onEvict: onLost,
            onExpire: onLost,
            onClear: (hadEntries) => {
                this.#nonThreadsByGuild.clear()
                this.#threadsByParent.clear()
                this.#completeGuildIds.clear()
                if (hadEntries && this.changes?.active) this.changes.record("channels", "clear", null)
            },
        })
    }

    get(channelId: string): GuildChannel | undefined {
        return this.#store.get(channelId)
    }

    /** Whether an unexpired observation of this channel is retained, without making it less likely to be removed */
    holds(channelId: string): boolean {
        return this.#store.peek(channelId) !== undefined
    }

    /** The retained channel, without counting a lookup or making it less likely to be removed */
    peek(channelId: string): GuildChannel | undefined {
        return this.#store.peek(channelId)
    }

    /** Return every unexpired cached thread whose parent channel is parentId as a frozen array, without counting a lookup or promoting LRU */
    getChildThreads(parentId: string): readonly GuildThreadChannel[] {
        if (this.#closed) return emptyThreads
        const ids = this.#threadsByParent.get(parentId)
        if (!ids || ids.size === 0) return emptyThreads
        const threads: GuildThreadChannel[] = []
        for (const id of Array.from(ids)) {
            const channel = this.#store.peek(id)
            if (channel !== undefined && isThreadChannel(channel) && channel.parentId === parentId)
                threads.push(channel)
        }
        return threads.length > 0 ? Object.freeze(threads) : emptyThreads
    }

    /**
     * Every non-thread channel of a community when its complete list is currently retained, or undefined otherwise.
     * A hit records one lookup and promotes the guild's retained non-thread channels in LRU order without extending expiry
     */
    getGuild(guildId: string): readonly GuildChannel[] | undefined {
        if (this.#closed) return undefined
        this.#store.purge()
        const complete = this.#completeGuildIds.has(guildId)
        if (complete) this.#store.recordHit()
        else this.#store.recordMiss()
        if (!complete) return undefined
        const ids = this.#nonThreadsByGuild.get(guildId)
        if (!ids || ids.size === 0) return emptyChannels
        const channels: GuildChannel[] = []
        for (const id of ids) {
            const channel = this.#store.peekRaw(id)
            if (channel !== undefined && !isThreadChannel(channel) && channel.guildId === guildId) {
                this.#store.touch(id)
                channels.push(channel)
            }
        }
        return channels.length > 0 ? Object.freeze(channels) : emptyChannels
    }

    /** Whether a guild's non-thread channel list is currently known complete, without counting a lookup or promoting LRU */
    hasCompleteGuild(guildId: string): boolean {
        if (this.#closed) return false
        this.#store.purge()
        return this.#completeGuildIds.has(guildId)
    }

    /** Community IDs whose complete non-thread channel lists are currently retained */
    completeGuildIds(): readonly string[] {
        if (this.#closed) return Object.freeze([])
        this.#store.purge()
        return Object.freeze([...this.#completeGuildIds])
    }

    diagnostics(): CacheDiagnostic {
        return this.#store.diagnostics()
    }

    entries(limit: number): readonly GuildChannel[] {
        return this.#store.entries(limit)
    }

    /** Export unexpired channels with wall-clock expiry timestamps without changing LRU order */
    exportEntries(wallNow = Date.now()): readonly CacheSnapshotEntry<GuildChannel>[] {
        if (this.#closed) return Object.freeze([])
        const logicalNow = this.#now()
        return Object.freeze(
            this.#store.snapshotEntries().map((entry) =>
                Object.freeze({
                    key: entry.key,
                    value: entry.value,
                    expiresAt:
                        entry.expiresAt === null
                            ? null
                            : wallNow + Math.max(0, Math.round(entry.expiresAt - logicalNow)),
                }),
            ),
        )
    }

    /**
     * Hydrate channels from a snapshot, letting live dispatches and REST writes win unless overwriteExisting is true.
     * Restores completeGuildIds for a guild only when every exported non-thread channel for that guild was retained
     * without eviction or conflict
     */
    importEntries(
        entries: readonly CacheSnapshotEntry<GuildChannel>[],
        completeGuildIds: readonly string[] = [],
        options: { readonly overwriteExisting?: boolean; readonly wallNow?: number } = {},
    ): { readonly imported: number; readonly skipped: number; readonly hydratedGuildIds: ReadonlySet<string> } {
        const hydratedGuildIds = new Set<string>()
        if (this.#closed || this.settings.maxAgeMs === 0 || this.settings.maxEntries === 0)
            return { imported: 0, skipped: entries.length, hydratedGuildIds }
        const overwriteExisting = options.overwriteExisting === true
        const wallNow = options.wallNow ?? Date.now()
        const completeGuildSet = new Set(completeGuildIds)
        const guildConflict = new Set<string>()
        const stage = this.#prepareImportEntries(entries, guildConflict, { overwriteExisting, wallNow })
        if (stage.closed) return { imported: 0, skipped: entries.length, hydratedGuildIds }

        let imported = 0
        let skipped = stage.skipped
        const { prepared, validNonThreadBytesByGuild, commitNow } = stage
        const overflowCompleteGuilds = new Set<string>()
        if (overwriteExisting && completeGuildSet.size > 0) {
            const { guildsToReplace, overflowGuilds } = this.#partitionCompleteGuilds({
                completeGuildSet,
                guildConflict,
                prepared,
                validNonThreadBytesByGuild,
            })
            for (const guildId of overflowGuilds) overflowCompleteGuilds.add(guildId)
            if (guildsToReplace.size > 0) {
                this.#store.deleteWhere((channel) => !isThreadChannel(channel) && guildsToReplace.has(channel.guildId))
                for (const guildId of guildsToReplace) this.#completeGuildIds.delete(guildId)
            }
        }

        const importedNonThreadsByGuild = new Map<string, Map<string, GuildChannel>>()
        for (const { channel, isNonThread, logicalExpiresAt } of prepared) {
            if (isNonThread && overflowCompleteGuilds.has(channel.guildId)) {
                skipped++
                continue
            }
            const previous = this.#store.peekRaw(channel.id)
            if (this.#store.hydrateEntry(channel.id, channel, logicalExpiresAt, overwriteExisting, commitNow)) {
                imported++
                hydratedGuildIds.add(channel.guildId)
                if (previous !== undefined && !isThreadChannel(previous))
                    this.#completeGuildIds.delete(previous.guildId)
                if (isNonThread) {
                    this.#completeGuildIds.delete(channel.guildId)
                    let bucket = importedNonThreadsByGuild.get(channel.guildId)
                    if (!bucket) importedNonThreadsByGuild.set(channel.guildId, (bucket = new Map()))
                    bucket.set(channel.id, channel)
                }
            } else {
                skipped++
                if (isNonThread) guildConflict.add(channel.guildId)
            }
        }

        if (completeGuildSet.size > 0) {
            this.#restoreCompleteGuilds(completeGuildSet, guildConflict, importedNonThreadsByGuild, {
                overwriteExisting,
                commitNow,
            })
        }

        return { imported, skipped, hydratedGuildIds }
    }

    #prepareImportEntries(
        entries: readonly CacheSnapshotEntry<GuildChannel>[],
        guildConflict: Set<string>,
        options: { readonly overwriteExisting: boolean; readonly wallNow: number },
    ): {
        readonly closed: boolean
        readonly skipped: number
        readonly commitNow: number
        readonly prepared: readonly {
            readonly channel: GuildChannel
            readonly isNonThread: boolean
            readonly bytes: number
            readonly logicalExpiresAt: number | null
        }[]
        readonly validNonThreadBytesByGuild: ReadonlyMap<string, ReadonlyMap<string, number>>
    } {
        const logicalNow = this.#now()
        this.#store.purge(logicalNow)
        let skipped = 0
        const seenById = new Map<string, { readonly guildId: string; readonly isNonThread: boolean }>()
        const conflictingIds = new Set<string>()
        for (const entry of entries) {
            const channel = entry.value
            const isNonThread = !isThreadChannel(channel)
            if (conflictingIds.has(channel.id)) {
                guildConflict.add(channel.guildId)
                continue
            }
            const previous = seenById.get(channel.id)
            if (previous === undefined) {
                seenById.set(channel.id, { guildId: channel.guildId, isNonThread })
            } else if (previous.guildId !== channel.guildId || previous.isNonThread !== isNonThread) {
                conflictingIds.add(channel.id)
                guildConflict.add(previous.guildId)
                guildConflict.add(channel.guildId)
            }
        }
        const isLiveChannelCollision = (channel: GuildChannel): boolean => {
            const liveExisting = this.#store.peekRaw(channel.id)
            return (
                liveExisting !== undefined &&
                (liveExisting.guildId !== channel.guildId || isThreadChannel(liveExisting) !== isThreadChannel(channel))
            )
        }
        const prevalidated: {
            readonly channel: GuildChannel
            readonly isNonThread: boolean
            readonly bytes: number
            readonly logicalExpiresAt: number | null
        }[] = []
        for (const entry of entries) {
            const channel = entry.value
            const isNonThread = !isThreadChannel(channel)
            const liveCollision = isLiveChannelCollision(channel)
            if (
                entry.key !== channel.id ||
                conflictingIds.has(channel.id) ||
                liveCollision ||
                (!options.overwriteExisting && this.#isLiveBlocked(channel))
            ) {
                skipped++
                if (isNonThread || conflictingIds.has(channel.id) || liveCollision) guildConflict.add(channel.guildId)
                continue
            }
            const resolved = retentionAge(this.settings.maxAgeMs, channel, "channels cache", "snapshot")
            if (this.#closed)
                return {
                    closed: true,
                    skipped: entries.length,
                    commitNow: logicalNow,
                    prepared: [],
                    validNonThreadBytesByGuild: new Map(),
                }
            const logicalExpiresAt =
                "error" in resolved
                    ? "expired"
                    : resolveHydratedExpiry(entry.expiresAt, options.wallNow, logicalNow, resolved.age)
            const bytes =
                logicalExpiresAt === "expired" || (logicalExpiresAt !== null && logicalExpiresAt <= logicalNow)
                    ? Number.POSITIVE_INFINITY
                    : bigIntJsonByteLength(channel)
            if (logicalExpiresAt === "expired" || bytes > this.settings.maxBytes) {
                skipped++
                if (isNonThread) guildConflict.add(channel.guildId)
                continue
            }
            prevalidated.push({ channel, isNonThread, bytes, logicalExpiresAt })
        }

        // Re-check expiry and live collisions after any maxAgeMs callbacks ran, then pin hydration and completeness
        // checks to commitNow so clock advancement cannot expire an entry after deleteWhere
        const commitNow = this.#now()
        this.#store.purge(commitNow)
        const prepared: {
            readonly channel: GuildChannel
            readonly isNonThread: boolean
            readonly bytes: number
            readonly logicalExpiresAt: number | null
        }[] = []
        const validNonThreadBytesByGuild = new Map<string, Map<string, number>>()
        for (const item of prevalidated) {
            if (item.logicalExpiresAt !== null && item.logicalExpiresAt <= commitNow) {
                skipped++
                if (item.isNonThread) guildConflict.add(item.channel.guildId)
                continue
            }
            if (isLiveChannelCollision(item.channel)) {
                skipped++
                guildConflict.add(item.channel.guildId)
                continue
            }
            prepared.push(item)
            if (item.isNonThread) {
                let guildBytes = validNonThreadBytesByGuild.get(item.channel.guildId)
                if (!guildBytes) validNonThreadBytesByGuild.set(item.channel.guildId, (guildBytes = new Map()))
                guildBytes.set(item.channel.id, Math.max(guildBytes.get(item.channel.id) ?? 0, item.bytes))
            }
        }
        return { closed: false, skipped, commitNow, prepared, validNonThreadBytesByGuild }
    }

    #isLiveBlocked(channel: GuildChannel): boolean {
        if (this.#liveTouchedAll || this.#liveTouched.has(channel.id) || this.#liveTouchedGuilds.has(channel.guildId))
            return true
        for (const guard of this.#requests) {
            if (guard.mutation && overlaps({ channelId: channel.id, guildId: channel.guildId }, guard)) return true
        }
        return false
    }

    #partitionCompleteGuilds(options: {
        readonly completeGuildSet: ReadonlySet<string>
        readonly guildConflict: Set<string>
        readonly prepared: readonly {
            readonly channel: GuildChannel
            readonly isNonThread: boolean
            readonly bytes: number
        }[]
        readonly validNonThreadBytesByGuild: ReadonlyMap<string, ReadonlyMap<string, number>>
    }): { readonly guildsToReplace: ReadonlySet<string>; readonly overflowGuilds: ReadonlySet<string> } {
        const { completeGuildSet, guildConflict, prepared, validNonThreadBytesByGuild } = options
        const activeGuilds = new Set<string>()
        const overflowGuilds = new Set<string>()
        for (const guildId of completeGuildSet) {
            if (guildConflict.has(guildId)) continue
            const guildBytes = validNonThreadBytesByGuild.get(guildId)
            if (guildBytes === undefined || guildBytes.size === 0) continue
            let totalBytes = 0
            for (const entryBytes of guildBytes.values()) totalBytes += entryBytes
            if (guildBytes.size > this.settings.maxEntries || totalBytes > this.settings.maxBytes) {
                overflowGuilds.add(guildId)
                guildConflict.add(guildId)
                continue
            }
            activeGuilds.add(guildId)
        }
        const lastSeenIndex = new Map<string, number>()
        for (let index = 0; index < prepared.length; index += 1) {
            const item = prepared[index]!
            if (item.isNonThread) lastSeenIndex.set(item.channel.id, index)
        }
        const limits = { maxEntries: this.settings.maxEntries, maxBytes: this.settings.maxBytes }
        // Simulate exact forward LRU insertion until every remaining replacement guild survives without eviction
        while (activeGuilds.size > 0) {
            const retained = simulateChannelLru(prepared, overflowGuilds, limits)
            const victimGuild = findEvictedChannelGuild(
                activeGuilds,
                retained,
                validNonThreadBytesByGuild,
                lastSeenIndex,
            )
            if (victimGuild === undefined) break
            activeGuilds.delete(victimGuild)
            overflowGuilds.add(victimGuild)
            guildConflict.add(victimGuild)
        }
        return { guildsToReplace: activeGuilds, overflowGuilds }
    }

    #restoreCompleteGuilds(
        completeGuildSet: ReadonlySet<string>,
        guildConflict: ReadonlySet<string>,
        importedNonThreadsByGuild: ReadonlyMap<string, ReadonlyMap<string, GuildChannel>>,
        options: { readonly overwriteExisting: boolean; readonly commitNow: number },
    ): void {
        this.#store.purge(options.commitNow)
        const retainedNonThreadCountByGuild = new Map<string, number>()
        for (const channel of this.#store.values()) {
            if (isThreadChannel(channel)) continue
            retainedNonThreadCountByGuild.set(
                channel.guildId,
                (retainedNonThreadCountByGuild.get(channel.guildId) ?? 0) + 1,
            )
        }
        for (const guildId of completeGuildSet) {
            if (guildConflict.has(guildId)) continue
            if (!options.overwriteExisting && this.#isCompleteGuildLiveBlocked(guildId)) continue
            const exportedChannels = importedNonThreadsByGuild.get(guildId)
            // Require at least one retained non-thread channel, confirm none was evicted by later entries in the
            // same import, and verify no extra pre-existing non-thread channels remain cached for this guild
            if (
                exportedChannels !== undefined &&
                exportedChannels.size > 0 &&
                [...exportedChannels.values()].every((channel) => this.#store.peekRaw(channel.id) === channel) &&
                retainedNonThreadCountByGuild.get(guildId) === exportedChannels.size
            ) {
                this.#completeGuildIds.add(guildId)
            }
        }
    }

    #isCompleteGuildLiveBlocked(guildId: string): boolean {
        if (
            this.#liveTouchedAll ||
            this.#liveTouchedGuilds.has(guildId) ||
            this.#liveTouchedCompleteGuilds.has(guildId)
        )
            return true
        for (const guard of this.#requests) {
            if (guard.mutation && !guard.thread && overlaps({ guildId }, guard)) return true
        }
        return false
    }

    /** Release all retained channels and invalidate requests that could otherwise reintroduce an earlier observation */
    clear() {
        if (this.#closed) return
        this.#liveTouched.clear()
        this.#liveTouchedGuilds.clear()
        this.#liveTouchedCompleteGuilds.clear()
        this.#liveTouchedAll = false
        this.gap()
    }

    /** Remove one channel and invalidate overlapping requests, including ID-only routes that could belong to it */
    delete(channelId: string) {
        if (this.#closed) return
        this.#evict({ channelId })
    }

    begin(request: ChannelCacheRequest): ChannelCacheGuard {
        // A raw read neither expires the entry nor makes it less likely to be removed
        const known =
            request.mutation && !request.thread && request.channelId !== undefined
                ? this.#store.peekRaw(request.channelId)
                : undefined
        const guard: ChannelCacheGuard = {
            ...request,
            ...(known === undefined ? {} : { target: { guildId: known.guildId, type: known.type } }),
            generation: this.#generation,
            invalid: false,
            gapped: false,
            success: false,
        }
        for (const other of this.#requests) {
            if (!overlaps(guard, other)) continue
            if (guard.mutation) other.invalid = true
            if (other.mutation) guard.invalid = true
        }
        this.#requests.add(guard)
        return guard
    }

    complete(guard: ChannelCacheGuard, result: unknown): readonly GuildThreadChannel[] {
        guard.success = true
        if (this.#closed) return emptyThreads
        if (guard.mutation) return this.#mutated(guard)
        if (guard.generation !== this.#generation || guard.gapped) return emptyThreads
        // Request decoders own the result shape and freezing. Void responses never fabricate a snapshot
        const values: readonly GuildChannel[] =
            result === undefined
                ? []
                : Array.isArray(result)
                  ? (result as readonly GuildChannel[])
                  : [result as GuildChannel]
        // Only a conflict-free full guild list can prove absence. CHANNEL_UPDATE_BULK is never passed as replace. Fluxer
        // never lists threads with a guild's channels, so the list proves nothing about them
        if (guard.replace && !guard.invalid) this.#evict(selection(guard), guard, notThread)
        for (const value of values) {
            if (guard.invalid || (isThreadChannel(value) && guard.stoppedParents?.has(value.parentId))) {
                const retained = this.#store.peek(value.id)
                if (retained && !isDeepStrictEqual(retained, value))
                    this.#evict({ channelId: value.id, guildId: value.guildId }, guard)
            } else this.#observe(value, guard)
        }
        // An uncontested full channel read proves the guild's non-thread list complete once every channel is retained
        if (
            guard.replace &&
            !guard.invalid &&
            guard.guildId !== undefined &&
            guard.channelId === undefined &&
            !guard.thread &&
            Array.isArray(result) &&
            this.live(guard.guildId)
        )
            this.#markGuildComplete(guard.guildId, values)
        return emptyThreads
    }

    #markGuildComplete(guildId: string, channels: readonly GuildChannel[]) {
        if (this.settings.maxEntries === 0 || this.settings.maxAgeMs === 0) return
        const nonThreads = channels.filter(notThread)
        if (nonThreads.every((channel) => this.#store.peekRaw(channel.id) === channel))
            this.#completeGuildIds.add(guildId)
    }

    missing(guard: ChannelCacheGuard) {
        if (this.#closed || (!guard.mutation && (guard.generation !== this.#generation || guard.gapped))) return
        this.#evict(selection(guard), guard)
    }

    end(guard: ChannelCacheGuard, dispatched: boolean): readonly GuildThreadChannel[] {
        // A dispatched write can partially apply a category subtree or ordering before a later rejection, so it affects
        // the same channels as a successful one. This deliberately changes only this channel cache and its guards
        const evicted =
            !guard.success && guard.mutation && dispatched && !this.#closed ? this.#mutated(guard) : emptyThreads
        this.#requests.delete(guard)
        return evicted
    }

    event(event: EventName, value: EventMap[EventName]): readonly GuildThreadChannel[] {
        if (this.#closed) return emptyThreads
        if (event === "guildChannelUpdateBulk") {
            // Gateway bulk lists are visibility-trimmed and reordered before permission copying, never a full snapshot
            this.#evict({ guildId: (value as EventMap["guildChannelUpdateBulk"]).guildId })
        } else if (event === "guildChannelCreate" || event === "guildChannelUpdate" || event === "guildChannelDelete") {
            const channel = value as GuildChannel
            if (this.trackLiveTouched && !isThreadChannel(channel))
                markBoundedKey(this.#liveTouchedCompleteGuilds, channel.guildId)
            const held = event === "guildChannelDelete" ? this.#store.peekRaw(channel.id) : undefined
            // A category can change its children's parentage and order. Its own observation is insufficient to retain
            // the rest of the guild, so evict every affected channel rather than caching a partial reconciliation. A
            // synthesized CHANNEL_DELETE omits type, so the cached snapshot reveals when the hidden channel was a category
            if ((channel.type === categoryType || held?.type === categoryType) && event !== "guildChannelCreate")
                this.#evict({ guildId: channel.guildId })
            else if (event === "guildChannelDelete")
                return this.#removeChannel(
                    channel.id,
                    channel.guildId,
                    threadParentTypes.has(channel.type) ||
                        (channel.type === "unknown" && (held === undefined || threadParentTypes.has(held.type))),
                    undefined,
                    true,
                )
            else {
                if (event === "guildChannelUpdate") this.#updated(channel)
                this.#observe(channel)
            }
        } else if (event === "threadCreate") {
            // isNewlyCreated describes the event, not the thread
            const { isNewlyCreated: _isNewlyCreated, ...thread } = value as EventMap["threadCreate"]
            this.#observe(Object.freeze(thread) as GuildThreadChannel)
        } else if (event === "threadUpdate") this.#observe(value as EventMap["threadUpdate"])
        else if (event === "threadDelete") {
            const deletion = value as EventMap["threadDelete"]
            this.#evict({ channelId: deletion.id, guildId: deletion.guildId })
        } else if (event === "threadListSync") {
            const sync = value as EventMap["threadListSync"]
            const parents = sync.parentIds === undefined ? undefined : new Set(sync.parentIds)
            this.#evict(
                { guildId: sync.guildId },
                undefined,
                (candidate) => isThreadChannel(candidate) && (parents === undefined || parents.has(candidate.parentId)),
            )
            for (const thread of sync.threads) this.#observe(thread)
        }
        return emptyThreads
    }

    /** Evict one thread, such as one whose cached membership of the bot is no longer current. An unknown guild matches any */
    evictThread(threadId: string, guildId: string | undefined) {
        if (this.#closed) return
        this.#evict(guildId === undefined ? { channelId: threadId } : { channelId: threadId, guildId })
    }

    /**
     * Evict the cached threads of the affected guilds once a shard resumed. Fluxer does not replay THREAD_LIST_SYNC,
     * so a thread observed before the Resume completed may no longer be visible. Reads in flight for those guilds, and
     * ID-only reads, which can name a thread, cannot store an answer that may predate the Resume
     */
    dropThreads(affects: (guildId: string | null | undefined) => boolean) {
        if (this.#closed) return
        for (const guard of this.#requests)
            if (guard.guildId === undefined || affects(guard.guildId)) guard.invalid = true
        this.#store.deleteWhere((channel) => isThreadChannel(channel) && affects(channel.guildId))
    }

    /**
     * Apply a raw guild lifecycle body. GUILD_CREATE and available GUILD_SYNC replace the guild's channels and threads,
     * reusing pre-decoded collections when supplied or decoding threads one at a time, and return skipped thread field
     * paths for the caller to log
     */
    guildEvent(event: string, value: unknown, decoded?: DecodedGuildSnapshot): readonly string[] {
        if (this.#closed) return []
        if (!record(value) || !identifier(value.id)) {
            this.gap()
            return []
        }
        let skipped: readonly string[] = []
        // Removal or lost guild visibility invalidates observations but does not establish physical deletion
        if (event === "GUILD_DELETE" || (event === "GUILD_SYNC" && value.unavailable === true))
            this.#evict({ guildId: value.id })
        else if (event === "GUILD_CREATE" || event === "GUILD_SYNC") {
            // The snapshot lists every channel and active thread the bot can view, so it replaces this guild's channels
            // and threads. An unavailable guild or a malformed channel list leaves no channels
            this.#evict({ guildId: value.id })
            const channels = decoded ? decoded.collections.channels : decodeGuildChannels(value.channels, value.id)
            if (channels !== undefined) {
                for (const channel of channels) this.#observe(channel)
            }
            const threadSnapshot = decoded ? undefined : decodeSnapshotThreads(value, value.id)
            const threads = decoded ? (decoded.collections.threads ?? []) : threadSnapshot!.threads
            skipped = decoded ? decoded.skippedThreads : threadSnapshot!.skipped
            for (const thread of threads) this.#observe(thread)
            if (channels !== undefined) this.#markGuildComplete(value.id, channels)
        }
        return skipped
    }

    gap(affects?: (guildId: string | null | undefined) => boolean) {
        if (!affects) {
            this.#generation++
            for (const guard of this.#requests) guard.invalid = true
            this.#completeGuildIds.clear()
            this.#store.clear()
        } else {
            this.pause(affects)
            for (const guildId of this.#completeGuildIds) if (affects(guildId)) this.#completeGuildIds.delete(guildId)
            this.#store.deleteWhere((channel) => affects(channel.guildId))
        }
    }

    /**
     * Keep in-flight reads for the affected guilds from storing their responses after the gateway connection was lost,
     * while retained channels stay. A successful Resume replays every missed dispatch that changes them, which keeps them current
     */
    pause(affects: (guildId: string | null | undefined) => boolean) {
        for (const guard of this.#requests)
            if (affects(guard.guildId)) {
                guard.invalid = true
                guard.gapped = true
            }
    }

    close() {
        this.#closed = true
        this.#generation++
        for (const guard of this.#requests) guard.invalid = true
        this.#completeGuildIds.clear()
        this.#nonThreadsByGuild.clear()
        this.#threadsByParent.clear()
        this.#liveTouched.clear()
        this.#liveTouchedGuilds.clear()
        this.#liveTouchedCompleteGuilds.clear()
        this.#liveTouchedAll = false
        this.#store.dispose()
        this.#requests.clear()
    }

    #invalidate(request: ChannelCacheRequest, except?: ChannelCacheGuard) {
        for (const guard of this.#requests) if (guard !== except && overlaps(request, guard)) guard.invalid = true
    }

    /**
     * Apply a dispatched mutation, never to other resource caches. One confined to a thread evicts only that thread, and
     * creating a new thread evicts nothing. A community-scoped one evicts the community's channels. One that names a
     * channel evicts that channel, with its threads when the write can change them, or the community of a category. A
     * channel the cache has not observed can belong to any community, so a write to it clears every channel snapshot
     */
    #mutated(guard: ChannelCacheGuard): readonly GuildThreadChannel[] {
        if (guard.thread) {
            if (guard.channelId !== undefined) this.#evict(selection(guard), guard)
        } else if (guard.channelId === undefined) {
            if (guard.guildId === undefined) {
                this.gap()
                return emptyThreads
            }
            this.#evict({ guildId: guard.guildId }, guard)
        } else {
            const held = this.#store.peekRaw(guard.channelId)
            const place: ChannelPlace | undefined = guard.target ?? held
            if (place === undefined) {
                this.gap()
                return emptyThreads
            }
            if (place.type === categoryType) this.#evict({ guildId: place.guildId }, guard)
            else {
                if (!isThreadChannel(place as GuildChannel)) this.#completeGuildIds.delete(place.guildId)
                const evictedThreads = this.#removeChannel(
                    guard.channelId,
                    place.guildId,
                    guard.changesThreads === true && threadParentTypes.has(place.type),
                    guard,
                )
                if (guard.removesTag !== undefined && !guard.changesThreads && forumTypes.has(place.type)) {
                    const forum = { id: guard.channelId, guildId: place.guildId }
                    const removed = guard.removesTag
                    // No read can store the forum while the write runs, so a newer observation of it comes from an
                    // event or snapshot. Showing every removed tag absent, it shows no removal that reads in flight
                    // could predate, and the event stopped any such read itself
                    const earlier = tagIds(held)
                    if (earlier === undefined || [...earlier].some(removed)) this.#stopThreadReads(forum.id, guard)
                    this.#dropThreads(forum, (post) => "appliedTagIds" in post && post.appliedTagIds?.some(removed))
                }
                return evictedThreads
            }
        }
        return emptyThreads
    }

    /**
     * Apply what a channel update changes about its threads without thread events. A text or announcement channel update
     * takes the cached threads whose type its new type cannot hold, because Fluxer retypes a converted channel's threads
     * and sends no thread update for archived ones. A forum or media channel update takes the cached posts applying a tag
     * the update lacks, because Fluxer removes a tag through this update alone and drops it from posts on read. The
     * earlier observation cannot tell whether reads in flight predate such a change, because it can be absent or a read
     * can already have stored the channel's new state, so every such update stops the reads in flight from storing its
     * threads
     */
    #updated(after: GuildChannel) {
        const fits = textThreadTypes.get(after.type)
        if (fits !== undefined) {
            this.#stopThreadReads(after.id)
            this.#dropThreads(after, (thread) => !fits.has(thread.type))
        } else if (forumTypes.has(after.type)) {
            const current = tagIds(after)
            this.#stopThreadReads(after.id)
            // An update without the tag list cannot show that any tag survived
            this.#dropThreads(
                after,
                (post) =>
                    "appliedTagIds" in post &&
                    post.appliedTagIds?.some((tagId) => current === undefined || !current.has(tagId)),
            )
        }
    }

    /**
     * Stop the reads in flight from storing a thread of one channel, while they still store every other channel. An
     * ID-only read cannot tell before it answers whether it names one of those threads, but a thread never changes its
     * parent channel, so its answer can. A read of the channel itself or of the whole community is stopped as well by
     * the caller's observation or removal of the channel, which overlaps it
     */
    #stopThreadReads(parentId: string, except?: ChannelCacheGuard) {
        for (const guard of this.#requests) if (guard !== except) (guard.stoppedParents ??= new Set()).add(parentId)
    }

    /** Remove the cached threads of one channel that only accepts */
    #dropThreads(parent: Pick<GuildChannel, "id" | "guildId">, only: (thread: GuildThreadChannel) => unknown) {
        const ids = this.#threadsByParent.get(parent.id)
        if (!ids || ids.size === 0) return
        this.#store.deleteKeys(
            Array.from(ids),
            (channel) =>
                isThreadChannel(channel) &&
                channel.parentId === parent.id &&
                channel.guildId === parent.guildId &&
                Boolean(only(channel)),
        )
    }

    /**
     * Remove one non-category channel, and when threads is true also the cached threads it can hold, returning any
     * cascade-evicted unexpired child threads. A deleted or hidden parent takes its threads, and Fluxer sends no
     * THREAD_DELETE for them. The guild-wide invalidation also stops ID-only reads in flight, which can name one of
     * those threads
     */
    // oxlint-disable-next-line max-params -- preserves optional guard and completeness flags on internal removal
    #removeChannel(
        channelId: string,
        guildId: string,
        threads: boolean,
        except?: ChannelCacheGuard,
        preserveCompleteness = false,
    ): readonly GuildThreadChannel[] {
        this.#evict({ channelId, guildId }, except, undefined, preserveCompleteness)
        if (!threads) return emptyThreads
        this.#invalidate({ guildId }, except)
        const threadIds = this.#threadsByParent.get(channelId)
        if (!threadIds || threadIds.size === 0) return emptyThreads
        const evicted: GuildThreadChannel[] = []
        const toDelete: string[] = []
        for (const id of Array.from(threadIds)) {
            const candidate = this.#store.peek(id)
            if (
                candidate !== undefined &&
                isThreadChannel(candidate) &&
                candidate.parentId === channelId &&
                candidate.guildId === guildId
            ) {
                evicted.push(candidate)
                toDelete.push(id)
            }
        }
        if (toDelete.length > 0) this.#store.deleteKeys(toDelete)
        return evicted.length > 0 ? Object.freeze(evicted) : emptyThreads
    }

    /** Remove the retained channels the request selects, narrowed to those that only accepts when it is given */
    #evict(
        request: ChannelCacheRequest,
        except?: ChannelCacheGuard,
        only?: (channel: GuildChannel) => boolean,
        preserveCompleteness = false,
    ) {
        if (this.trackLiveTouched) {
            if (request.channelId !== undefined) markBoundedKey(this.#liveTouched, request.channelId)
            else if (request.guildId !== undefined && only === undefined)
                markBoundedKey(this.#liveTouchedGuilds, request.guildId)
            else if (request.channelId === undefined && request.guildId === undefined && only === undefined)
                this.#liveTouchedAll = true
        }
        this.#invalidate(request, except)
        if (!preserveCompleteness) {
            if (request.channelId === undefined) {
                if (only === undefined || only === notThread) {
                    if (request.guildId !== undefined) this.#completeGuildIds.delete(request.guildId)
                    else this.#completeGuildIds.clear()
                }
            } else {
                const held = this.#store.peekRaw(request.channelId)
                if (
                    held !== undefined &&
                    !isThreadChannel(held) &&
                    matches(request, held) &&
                    (only === undefined || only(held))
                ) {
                    this.#completeGuildIds.delete(held.guildId)
                }
            }
        }
        const selected = (channel: GuildChannel) => matches(request, channel) && (only === undefined || only(channel))
        if (request.channelId !== undefined) {
            this.#store.delete(request.channelId, selected)
            return
        }
        this.#store.deleteWhere(selected)
    }

    #observe(channel: GuildChannel, except?: ChannelCacheGuard) {
        if (this.#closed) return
        if (this.trackLiveTouched) markBoundedKey(this.#liveTouched, channel.id)
        this.#invalidate({ channelId: channel.id, guildId: channel.guildId }, except)
        const resolved = retentionAge(this.settings.maxAgeMs, channel, "channels cache", "snapshot")
        if (this.#closed) return
        if ("error" in resolved) {
            if (!isThreadChannel(channel)) this.#completeGuildIds.delete(channel.guildId)
            this.#store.delete(channel.id)
            this.report(resolved.error)
            return
        }
        if (!this.#store.set(channel.id, channel, { maxAgeMs: resolved.age }) && !isThreadChannel(channel))
            this.#completeGuildIds.delete(channel.guildId)
    }
}
