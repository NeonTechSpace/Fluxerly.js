/**
 * Optional message cache: Retained message observations, in-flight request guards and connection-gap invalidation.
 * Invariant: Fluxer is the source of truth. Intake updates stored data from REST responses and gateway events before subscribers
 * see them, retained data and conflict metadata stay bounded, and pre-gap observations are cleared even after session resumption.
 * A gap on a guild with a known shard invalidates only that shard's data, private-conversation data belongs to shard zero, and
 * unknown ownership stays conservative, including channel-only in-flight reads, without an unbounded channel-to-guild index.
 * A deleted thread parent removes the messages of every channel in its guild that the channel cache cannot place, because
 * Fluxer deletes the parent's threads without thread deletion events and messages do not record their thread's parent.
 * Pre-gap requests neither repopulate invalid snapshots nor evict healthy post-gap observations on late completion. A callback
 * that throws or returns an invalid value is reported with kind cache and the message IDs, and neither retention nor reporting
 * failure changes a successful REST result or event delivery. Every applied store, removal and whole-cache clear is recorded
 * to the client's change hub after it is applied, a replacement counting as one store. Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import { isDeepStrictEqual } from "node:util"
import type { CacheSnapshotEntry } from "#sdk/cache-snapshot"
import type { CacheDiagnostic } from "#sdk/client"
import type { Message, MessageCore, MessageReference } from "#sdk/messages"
import type { CacheConfiguration } from "./configuration.js"
import { retentionAge } from "./retention-age.js"
import type { LogicalScheduler } from "./logical-scheduler.js"
import type { CacheChangeHub } from "./cache-changes.js"
import {
    BoundedExpiryStore,
    emptyCacheDiagnostic,
    jsonByteLength,
    resolveHydratedExpiry,
} from "./bounded-expiry-store.js"

export type CacheRequest = {
    readonly channel: string
    readonly id: string | undefined
    readonly mutation: boolean
    readonly generation: number
    invalid: boolean
}

/**
 * Whether an overlapping response describes the same message state as the retained snapshot.
 * Fluxer omits guild_id from message HTTP responses while gateway events include it, so a guild ID present on only
 * one side is unknown context rather than a conflicting change
 */
function sameObservation<M extends MessageCore>(retained: M, incoming: M) {
    if (isDeepStrictEqual(retained, incoming)) return true
    if ((retained.guildId === undefined) === (incoming.guildId === undefined)) return false
    const { guildId: _retainedGuild, ...retainedState } = retained
    const { guildId: _incomingGuild, ...incomingState } = incoming
    return isDeepStrictEqual(retainedState, incomingState)
}

/** A message's cache change key: Its channel and message IDs */
const changeKey = (message: MessageReference) => `${message.channelId}:${message.id}`

const maxConflictKeys = 16_384

/** One client's retained observations and bounded in-flight guards, never a server-state replica */
export class MessageCache<M extends MessageCore = Message> {
    readonly #store: BoundedExpiryStore<string, M> | undefined
    /** Cached message IDs indexed by channel ID so channel deletion avoids scanning unrelated channels */
    readonly #byChannel = new Map<string, Set<string>>()
    readonly #now: () => number
    #requests = new Set<CacheRequest>()
    readonly #liveTouched = new Set<string>()
    readonly #liveTouchedChannels = new Set<string>()
    readonly #liveTouchedAuthors = new Set<string>()
    readonly #liveTouchedGuilds = new Set<string>()
    #liveTouchedAll = false
    #generation = 0
    #closed = false
    #disabledMisses = 0

    constructor(
        private settings: CacheConfiguration<M> | undefined,
        private report: (error: unknown, message: MessageCore) => void,
        now: () => number,
        logical?: LogicalScheduler,
        readonly changes?: CacheChangeHub,
        private readonly trackLiveTouched = true,
    ) {
        this.#now = now
        if (settings) {
            const onRemoved = (id: string, message: M) => {
                const channelIds = this.#byChannel.get(message.channelId)
                if (channelIds) {
                    channelIds.delete(id)
                    if (channelIds.size === 0) this.#byChannel.delete(message.channelId)
                }
                if (this.changes?.active) this.changes.record("messages", "delete", changeKey(message))
            }
            this.#store = new BoundedExpiryStore<string, M>({
                owner: "message cache",
                maxSize: settings.maxEntries,
                maxBytes: settings.maxBytes,
                now,
                logical,
                sizeOf: jsonByteLength,
                onSet: (id, message, previous) => {
                    if (previous !== undefined && previous.channelId !== message.channelId) {
                        const previousIds = this.#byChannel.get(previous.channelId)
                        if (previousIds) {
                            previousIds.delete(id)
                            if (previousIds.size === 0) this.#byChannel.delete(previous.channelId)
                        }
                    }
                    let channelIds = this.#byChannel.get(message.channelId)
                    if (!channelIds) this.#byChannel.set(message.channelId, (channelIds = new Set()))
                    channelIds.add(id)
                    if (this.changes?.active) this.changes.record("messages", "set", changeKey(message))
                },
                onDelete: onRemoved,
                onEvict: onRemoved,
                onExpire: onRemoved,
                onClear: (hadEntries) => {
                    this.#byChannel.clear()
                    if (hadEntries && this.changes?.active) this.changes.record("messages", "clear", null)
                },
            })
        }
    }

    get generation() {
        return this.#generation
    }

    diagnostics(): CacheDiagnostic {
        return (
            this.#store?.diagnostics() ??
            emptyCacheDiagnostic({ hits: 0, misses: this.#disabledMisses, evictions: { capacity: 0, expiry: 0 } })
        )
    }

    entries(limit: number): readonly M[] {
        return this.#store?.entries(limit) ?? Object.freeze([])
    }

    /** Export unexpired retained messages with wall-clock expiry timestamps without changing LRU order */
    exportEntries(wallNow = Date.now()): readonly CacheSnapshotEntry<M>[] {
        if (this.#closed || !this.#store) return Object.freeze([])
        const logicalNow = this.#now()
        return Object.freeze(
            this.#store.snapshotEntries().map((entry) =>
                Object.freeze({
                    key: changeKey(entry.value),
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
     * Never forget an earlier deletion to make room for a new ID. Once exact message IDs fill up, track additional
     * conflicts by channel. If a broader set fills up or the channel is unknown, skip all default message imports
     * until clear. Live reads and events can still populate the cache
     */
    #markTouched(keys: Set<string>, key: string, channelId?: string) {
        if (!this.trackLiveTouched || !this.#store || this.#liveTouchedAll || keys.has(key)) return
        if (keys.size < maxConflictKeys) keys.add(key)
        else if (channelId !== undefined) this.#markTouched(this.#liveTouchedChannels, channelId)
        else this.#liveTouchedAll = true
    }

    /** Hydrate messages from a snapshot, letting live dispatches and REST observations win unless overwriteExisting is true */
    importEntries(
        entries: readonly CacheSnapshotEntry<M>[],
        options: { readonly overwriteExisting?: boolean; readonly wallNow?: number } = {},
    ): { readonly imported: number; readonly skipped: number } {
        if (this.#closed || !this.settings || !this.#store) return { imported: 0, skipped: entries.length }
        const overwriteExisting = options.overwriteExisting === true
        const wallNow = options.wallNow ?? Date.now()
        const logicalNow = this.#now()
        let imported = 0
        let skipped = 0
        for (const entry of entries) {
            const message = entry.value
            if (!overwriteExisting) {
                if (
                    this.#liveTouchedAll ||
                    this.#liveTouched.has(message.id) ||
                    this.#liveTouchedChannels.has(message.channelId) ||
                    this.#liveTouchedAuthors.has(message.author.id) ||
                    (message.guildId === undefined
                        ? this.#liveTouchedGuilds.size > 0
                        : this.#liveTouchedGuilds.has(message.guildId))
                ) {
                    skipped++
                    continue
                }
                let activeMutation = false
                for (const request of this.#requests) {
                    if (
                        request.mutation &&
                        request.channel === message.channelId &&
                        (request.id === undefined || request.id === message.id)
                    ) {
                        activeMutation = true
                        break
                    }
                }
                if (activeMutation) {
                    skipped++
                    continue
                }
            }
            const resolved = retentionAge(this.settings.maxAgeMs ?? null, message, "message cache", "message")
            if ("error" in resolved) {
                skipped++
                continue
            }
            const logicalExpiresAt = resolveHydratedExpiry(entry.expiresAt, wallNow, logicalNow, resolved.age)
            if (logicalExpiresAt === "expired") {
                skipped++
                continue
            }
            if (this.#store.hydrateEntry(message.id, message, logicalExpiresAt, overwriteExisting)) imported++
            else skipped++
        }
        return { imported, skipped }
    }

    /** Release only this client's retained snapshots and block reads that began before this point from refilling them */
    clear() {
        if (this.#closed) return
        this.#liveTouched.clear()
        this.#liveTouchedChannels.clear()
        this.#liveTouchedAuthors.clear()
        this.#liveTouchedGuilds.clear()
        this.#liveTouchedAll = false
        this.gap()
    }

    get(target: MessageReference): M | undefined {
        if (!this.#store) {
            this.#disabledMisses++
            return undefined
        }
        return this.#store.get(target.id, (message) => message.channelId === target.channelId)
    }

    /** The retained message, without counting a lookup or making it more recently used */
    peek(target: MessageReference): M | undefined {
        return this.#store?.peek(target.id, (message) => message.channelId === target.channelId)
    }

    #invalidate(target: MessageReference, except?: CacheRequest) {
        for (const request of this.#requests)
            if (
                request !== except &&
                request.channel === target.channelId &&
                (request.id === undefined || request.id === target.id)
            )
                request.invalid = true
    }

    begin(channel: string, id: string | undefined, mutation: boolean, generation: number): CacheRequest {
        const request = { channel, id, mutation, generation, invalid: generation !== this.#generation }
        for (const other of this.#requests) {
            if (other.channel !== channel || (id !== undefined && other.id !== undefined && id !== other.id)) continue
            if (mutation) other.invalid = true
            if (other.mutation) request.invalid = true
        }
        this.#requests.add(request)
        return request
    }

    end(request: CacheRequest) {
        this.#requests.delete(request)
    }

    /** A targeted GET returned HTTP 404. Leave any message observed since this attempt began in place */
    missing(request: CacheRequest) {
        if (request.id === undefined || request.invalid || request.generation !== this.#generation) return
        this.delete({ channelId: request.channel, id: request.id }, request)
    }

    complete(request: CacheRequest, messages: readonly M[]) {
        if (this.#closed || request.generation !== this.#generation) return
        // Admit a history page oldest first so its newest members survive tight capacity limits
        for (let index = messages.length - 1; index >= 0; index--) {
            const message = messages[index]!
            if (request.invalid) {
                const retained = this.peek(message)
                if (retained && !sameObservation(retained, message)) {
                    this.#store?.delete(message.id, (entry) => entry.channelId === message.channelId)
                    this.#invalidate(message, request)
                }
            } else this.observe(message, request)
        }
    }

    observe(message: M, request?: CacheRequest) {
        if (this.#closed || !this.settings || !this.#store) return
        this.#markTouched(this.#liveTouched, message.id, message.channelId)
        this.#invalidate(message, request)
        const resolved = retentionAge(this.settings.maxAgeMs ?? null, message, "message cache", "message")
        if ("error" in resolved) {
            this.#store.delete(message.id, (entry) => entry.channelId === message.channelId)
            this.report(resolved.error, message)
            return
        }
        if (this.#closed || !this.settings) return
        this.#store.set(message.id, message, { maxAgeMs: resolved.age })
    }

    delete(target: MessageReference, except?: CacheRequest) {
        if (this.#closed) return
        this.#markTouched(this.#liveTouched, target.id, target.channelId)
        this.#invalidate(target, except)
        this.#store?.delete(target.id, (entry) => entry.channelId === target.channelId)
    }

    /** Remove one message by ID when its channel is unknown, and block reads already in flight from restoring it */
    deleteId(id: string) {
        if (this.#closed) return
        this.#markTouched(this.#liveTouched, id)
        this.#generation++
        for (const request of this.#requests) if (request.id === undefined || request.id === id) request.invalid = true
        this.#store?.delete(id)
    }

    deleteMany(channelId: string, ids: readonly string[]) {
        if (this.#closed) return
        // Also block queued reads that have not registered their request guard yet
        this.#generation++
        for (const id of ids) this.delete({ channelId, id })
    }

    deleteAuthor(userId: string) {
        if (this.#closed || !this.#store) return
        this.#markTouched(this.#liveTouchedAuthors, userId)
        this.#generation++
        for (const message of this.#store.values()) if (message.author.id === userId) this.delete(message)
    }

    deleteChannel(channelId: string) {
        if (this.#closed) return
        this.#markTouched(this.#liveTouchedChannels, channelId)
        // Queued REST calls have captured this generation but may not have registered a per-request guard yet
        // Preserve other channel snapshots while conservatively blocking admission of pre-deletion responses
        this.#generation++
        for (const request of this.#requests) if (request.channel === channelId) request.invalid = true
        const store = this.#store
        if (!store) return
        const ids = this.#byChannel.get(channelId)
        if (!ids || ids.size === 0) return
        this.#byChannel.delete(channelId)
        store.deleteKeys(ids, (message) => message.channelId === channelId)
    }

    /** A removed or unavailable guild invalidates both known and unplaced messages, including later snapshot imports */
    deleteGuild(guildId: string) {
        if (this.#closed) return
        this.#markTouched(this.#liveTouchedGuilds, guildId)
        this.gap((candidate) => candidate === undefined || candidate === guildId)
    }

    /**
     * Remove the messages a deleted thread parent can have taken with its threads: Those in this guild, or without guild
     * context, whose channel held does not place. Reads of such channels already in flight cannot restore them
     */
    deleteUnplaced(guildId: string, held: (channelId: string) => boolean) {
        if (this.#closed) return
        this.#markTouched(this.#liveTouchedGuilds, guildId)
        // Queued REST calls have captured this generation but may not have registered a per-request guard yet
        this.#generation++
        for (const request of this.#requests) if (!held(request.channel)) request.invalid = true
        this.#store?.deleteWhere(
            (message) => (message.guildId === undefined || message.guildId === guildId) && !held(message.channelId),
        )
    }

    gap(affects?: (guildId: string | null | undefined) => boolean) {
        // Channel-only requests capture this generation before admission and retain it across retries
        if (!affects || affects(undefined)) {
            this.#generation++
            for (const request of this.#requests) request.invalid = true
        }
        if (!affects) this.#store?.clear()
        else this.#store?.deleteWhere((message) => affects(message.guildId))
    }

    close() {
        this.#closed = true
        this.#generation++
        for (const request of this.#requests) request.invalid = true
        this.#byChannel.clear()
        this.#liveTouched.clear()
        this.#liveTouchedChannels.clear()
        this.#liveTouchedAuthors.clear()
        this.#liveTouchedGuilds.clear()
        this.#store?.dispose()
        this.#requests.clear()
        this.settings = undefined
        this.report = () => {}
    }
}
