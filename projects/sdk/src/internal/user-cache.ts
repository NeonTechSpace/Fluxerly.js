/**
 * Optional user and private-conversation cache with active-guard sets, HTTP 404 missing eviction, stale-completion
 * fences and conflict-fenced snapshot export/import.
 * Invariant: It keeps public snapshots only, bounded per resource. Concurrent reads never clobber each other, transient
 * read failures never evict valid snapshots, HTTP 404 evicts the missing target via missing(), mutations invalidate
 * overlapping guards and snapshots, and live writes or dispatches always win over snapshot hydration by default.
 * Every applied store, removal and whole-kind clear is recorded to the client's change hub, a replacement counting as one store.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import type { ResourceCacheSettings } from "#sdk/cache"
import type { CacheSnapshotEntry } from "#sdk/cache-snapshot"
import type { CacheDiagnostic } from "#sdk/client"
import type { DirectMessageChannel, User } from "#sdk/users"
import type { LogicalScheduler } from "./logical-scheduler.js"
import type { CacheChangeHub } from "./cache-changes.js"
import { retentionAge } from "./retention-age.js"
import {
    BoundedExpiryStore,
    emptyCacheDiagnostic,
    jsonByteLength,
    markBoundedKey,
    resolveHydratedExpiry,
} from "./bounded-expiry-store.js"

export type UserResources = { users: User; directMessages: DirectMessageChannel }
type Kind = keyof UserResources
const kinds: readonly Kind[] = ["users", "directMessages"]
const targetGuardCapacity = 256

export type UserCacheGuard = {
    readonly kind: Kind
    readonly id?: string
    readonly mutation: boolean
    /** Set only for an ID-less write that opens one private conversation and can change only the channel its response names */
    readonly opensConversation: boolean
    readonly replace: boolean
    readonly generation: number
    invalid: boolean
    /** Marked once missing() has run for an HTTP 404 so callers do not evict twice */
    notFoundHandled?: boolean
}

function overlaps(
    left: Pick<UserCacheGuard, "kind" | "id" | "replace">,
    right: Pick<UserCacheGuard, "kind" | "id" | "replace">,
): boolean {
    if (left.kind !== right.kind) return false
    const leftAll = left.id === undefined || left.replace
    const rightAll = right.id === undefined || right.replace
    return leftAll || rightAll || left.id === right.id
}

/** Optional client-owned public snapshots with active-guard sets and stale-completion fences */
export class UserCache {
    readonly #stores: Partial<Record<Kind, BoundedExpiryStore<string, User | DirectMessageChannel>>> = {}
    readonly #now: () => number
    readonly #requests: Record<Kind, Set<UserCacheGuard>> = {
        users: new Set(),
        directMessages: new Set(),
    }
    readonly #generation: Record<Kind, number> = { users: 0, directMessages: 0 }
    readonly #liveTouched: Record<Kind, Set<string>> = {
        users: new Set(),
        directMessages: new Set(),
    }
    readonly #liveTouchedAll: Record<Kind, boolean> = { users: false, directMessages: false }
    #closed = false

    constructor(
        private readonly settings: Partial<Record<Kind, Required<ResourceCacheSettings>>>,
        now: () => number,
        logical?: LogicalScheduler,
        readonly changes?: CacheChangeHub,
        private readonly report: (error: unknown) => void = () => undefined,
    ) {
        this.#now = now
        for (const kind of kinds) {
            const config = settings[kind]
            if (!config) continue
            const onRemoved = (id: string) => {
                if (this.changes?.active) this.changes.record(kind, "delete", id)
            }
            this.#stores[kind] = new BoundedExpiryStore<string, User | DirectMessageChannel>({
                owner: "user cache",
                maxSize: config.maxEntries,
                maxBytes: config.maxBytes,
                now,
                logical,
                sizeOf: jsonByteLength,
                onSet: (id) => {
                    if (this.changes?.active) this.changes.record(kind, "set", id)
                },
                onDelete: onRemoved,
                onEvict: onRemoved,
                onExpire: onRemoved,
                onClear: (hadEntries) => {
                    if (hadEntries && this.changes?.active) this.changes.record(kind, "clear", null)
                },
            })
        }
    }

    begin(
        kind: Kind,
        options: { id?: string; mutation?: boolean; opensConversation?: boolean; replace?: boolean } = {},
    ): UserCacheGuard {
        const mutation = options.mutation === true
        const opensConversation =
            mutation && kind === "directMessages" && options.id === undefined && options.opensConversation === true
        const replace = options.replace === true
        const active = this.#requests[kind]
        if (active.size >= targetGuardCapacity) this.#advanceGeneration(kind)
        const guard: UserCacheGuard = {
            kind,
            ...(options.id === undefined ? {} : { id: options.id }),
            mutation,
            opensConversation,
            replace,
            generation: this.#generation[kind],
            invalid: false,
        }
        for (const other of active) {
            if (!overlaps(guard, other)) continue
            if (guard.mutation) other.invalid = true
            if (other.mutation) {
                guard.invalid = true
                other.invalid = true
            }
        }
        if (!this.#closed) active.add(guard)
        // Opening a private conversation can change only the one channel the response names, so retained snapshots of
        // other channels stay until then, while overlapping guards above are still fenced.
        // Any other mutation without an ID can change unknown resources, so it clears the whole kind
        if (mutation && !opensConversation) {
            this.#markLiveTouched(kind, options.id)
            if (options.id === undefined) this.#stores[kind]?.clear()
            else this.#stores[kind]?.delete(options.id)
        }
        return guard
    }

    complete(guard: UserCacheGuard, values: readonly (User | DirectMessageChannel)[]) {
        if (this.#closed) {
            this.#finish(guard)
            return
        }
        const currentGeneration = guard.generation === this.#generation[guard.kind]
        if (!currentGeneration || guard.invalid) {
            // A stale write can still have changed Fluxer state, so evict only the resource it could affect.
            // For an opening without an ID, that is each channel the response names
            if (guard.mutation) {
                if (guard.opensConversation) for (const value of values) this.invalidate(guard.kind, value.id)
                else this.invalidate(guard.kind, guard.id)
            }
            this.#finish(guard)
            return
        }
        const settings = this.settings[guard.kind]
        const store = this.#stores[guard.kind]
        // An opening's returned channels replace their own snapshots below, and no other snapshot changed
        if (guard.mutation) {
            if (!guard.opensConversation) {
                this.#markLiveTouched(guard.kind, guard.id)
                this.#invalidateGuards(guard.kind, guard.id, guard)
                if (guard.id === undefined) store?.clear()
                else store?.delete(guard.id)
            }
        } else if (guard.replace) {
            this.#invalidateGuards(guard.kind, undefined, guard)
            store?.clear()
        }
        if (settings && store && settings.maxAgeMs !== 0 && settings.maxEntries !== 0) {
            store.purge()
            for (const value of values) this.#observe(guard.kind, value, settings, store, guard)
        } else {
            for (const value of values) {
                this.#markLiveTouched(guard.kind, value.id)
                this.#invalidateGuards(guard.kind, value.id, guard)
            }
        }
        this.#finish(guard)
    }

    get<K extends Kind>(kind: K, id: string): UserResources[K] | undefined {
        return this.#stores[kind]?.get(id) as UserResources[K] | undefined
    }

    /** The retained snapshot, without counting a lookup or making it more recently used */
    peek<K extends Kind>(kind: K, id: string): UserResources[K] | undefined {
        return this.#stores[kind]?.peek(id) as UserResources[K] | undefined
    }

    diagnostics(kind: Kind): CacheDiagnostic {
        return this.#stores[kind]?.diagnostics() ?? emptyCacheDiagnostic()
    }

    entries<K extends Kind>(kind: K, limit: number): readonly UserResources[K][] {
        return (this.#stores[kind]?.entries(limit) ?? Object.freeze([])) as readonly UserResources[K][]
    }

    /** Export unexpired entries of one kind with wall-clock expiry timestamps without changing LRU order */
    exportEntries<K extends Kind>(kind: K, wallNow = Date.now()): readonly CacheSnapshotEntry<UserResources[K]>[] {
        if (this.#closed) return Object.freeze([])
        const store = this.#stores[kind]
        if (!store) return Object.freeze([])
        const logicalNow = this.#now()
        return Object.freeze(
            store.snapshotEntries().map((entry) =>
                Object.freeze({
                    key: entry.key,
                    value: entry.value as UserResources[K],
                    expiresAt:
                        entry.expiresAt === null
                            ? null
                            : wallNow + Math.max(0, Math.round(entry.expiresAt - logicalNow)),
                }),
            ),
        )
    }

    /** Hydrate entries of one kind from a snapshot, letting live-touched entries win unless overwriteExisting is true */
    importEntries<K extends Kind>(
        kind: K,
        entries: readonly CacheSnapshotEntry<UserResources[K]>[],
        options: { readonly overwriteExisting?: boolean; readonly wallNow?: number } = {},
    ): { readonly imported: number; readonly skipped: number } {
        if (this.#closed) return { imported: 0, skipped: entries.length }
        const settings = this.settings[kind]
        const store = this.#stores[kind]
        if (!settings || !store || settings.maxAgeMs === 0 || settings.maxEntries === 0)
            return { imported: 0, skipped: entries.length }
        const overwriteExisting = options.overwriteExisting === true
        const wallNow = options.wallNow ?? Date.now()
        const logicalNow = this.#now()
        let imported = 0
        let skipped = 0
        for (const entry of entries) {
            if (entry.key !== entry.value.id) {
                skipped++
                continue
            }
            if (!overwriteExisting) {
                if (this.#liveTouchedAll[kind] || this.#liveTouched[kind].has(entry.key)) {
                    skipped++
                    continue
                }
                let activeMutation = false
                for (const guard of this.#requests[kind]) {
                    if (guard.mutation && (guard.id === undefined || guard.id === entry.key)) {
                        activeMutation = true
                        break
                    }
                }
                if (activeMutation) {
                    skipped++
                    continue
                }
            }
            const resolved = retentionAge(settings.maxAgeMs, entry.value, `${kind} cache`, "snapshot")
            if ("error" in resolved) {
                skipped++
                continue
            }
            const logicalExpiresAt = resolveHydratedExpiry(entry.expiresAt, wallNow, logicalNow, resolved.age)
            if (logicalExpiresAt === "expired") {
                skipped++
                continue
            }
            if (store.hydrateEntry(entry.key, entry.value, logicalExpiresAt, overwriteExisting)) imported++
            else skipped++
        }
        return { imported, skipped }
    }

    /** Release retained account/conversation observations and make reads begun earlier ineligible to restore them */
    clear() {
        if (this.#closed) return
        for (const kind of kinds) {
            this.#liveTouched[kind].clear()
            this.#liveTouchedAll[kind] = false
        }
        this.gap()
    }

    invalidate(kind: Kind, id?: string) {
        if (this.#closed) return
        this.#markLiveTouched(kind, id)
        if (id === undefined) {
            this.#advanceGeneration(kind)
            this.#stores[kind]?.clear()
        } else {
            this.#invalidateGuards(kind, id)
            this.#stores[kind]?.delete(id)
        }
    }

    /** Evict a targeted snapshot only when Fluxer confirmed HTTP 404 */
    missing(guard: UserCacheGuard) {
        guard.notFoundHandled = true
        if (this.#closed) {
            this.#finish(guard)
            return
        }
        if (!guard.mutation && (guard.invalid || guard.generation !== this.#generation[guard.kind])) {
            this.#finish(guard)
            return
        }
        if (guard.id !== undefined) {
            this.#markLiveTouched(guard.kind, guard.id)
            this.#invalidateGuards(guard.kind, guard.id, guard)
            this.#stores[guard.kind]?.delete(guard.id)
        } else if (guard.mutation && !guard.opensConversation) {
            this.invalidate(guard.kind)
        }
        this.#finish(guard)
    }

    failed(guard: UserCacheGuard, options?: { readonly rejected?: boolean; readonly unchanged?: boolean }) {
        if (this.#closed) {
            this.#finish(guard)
            return
        }
        // Only mutations can have changed Fluxer state before failing, so transient read failures must not wipe valid cache entries.
        // A confirmed 4xx rejection or local pre-dispatch failure on an ID-less opening changed nothing on Fluxer, while an ambiguous failure clears the DM cache
        if (guard.mutation && !(guard.opensConversation && (options?.rejected || options?.unchanged)))
            this.invalidate(guard.kind, guard.id)
        this.#finish(guard)
    }

    gap(affects?: (guildId: string | null | undefined) => boolean) {
        if (!affects || affects(undefined)) {
            this.#advanceGeneration("users")
            this.#stores.users?.clear()
        }
        if (!affects || affects(null)) {
            this.#advanceGeneration("directMessages")
            this.#stores.directMessages?.clear()
        }
    }

    close() {
        if (this.#closed) return
        this.#closed = true
        for (const kind of kinds) {
            this.#advanceGeneration(kind)
            this.#liveTouched[kind].clear()
            this.#liveTouchedAll[kind] = false
            this.#stores[kind]?.dispose()
        }
    }

    #advanceGeneration(kind: Kind) {
        this.#generation[kind]++
        for (const guard of this.#requests[kind]) guard.invalid = true
        this.#requests[kind].clear()
    }

    #invalidateGuards(kind: Kind, id: string | undefined, except?: UserCacheGuard) {
        const probe = id === undefined ? { kind, replace: true } : { kind, id, replace: false }
        for (const guard of this.#requests[kind]) {
            if (guard !== except && overlaps(probe, guard)) guard.invalid = true
        }
    }

    #markLiveTouched(kind: Kind, id: string | undefined) {
        if (id === undefined) this.#liveTouchedAll[kind] = true
        else markBoundedKey(this.#liveTouched[kind], id)
    }

    #finish(guard: UserCacheGuard) {
        guard.invalid = true
        this.#requests[guard.kind].delete(guard)
    }

    #observe(
        kind: Kind,
        value: User | DirectMessageChannel,
        settings: Required<ResourceCacheSettings>,
        store: BoundedExpiryStore<string, User | DirectMessageChannel>,
        except?: UserCacheGuard,
    ) {
        this.#markLiveTouched(kind, value.id)
        this.#invalidateGuards(kind, value.id, except)
        const resolved = retentionAge(settings.maxAgeMs, value, `${kind} cache`, "snapshot")
        if (this.#closed) return
        if ("error" in resolved) {
            store.delete(value.id)
            this.report(resolved.error)
            return
        }
        store.set(value.id, value, { maxAgeMs: resolved.age })
    }
}
