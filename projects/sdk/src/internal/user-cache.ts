/**
 * Optional user and private-conversation cache with collection and per-resource stale-completion fences.
 * Invariant: It keeps public snapshots only, bounded per resource, and a stale completion never repopulates invalidated data.
 * Every applied store, removal and whole-kind clear is recorded to the client's change hub, a replacement counting as one store.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import type { ResourceCacheSettings } from "#sdk/cache"
import type { CacheDiagnostic } from "#sdk/client"
import type { DirectMessageChannel, User } from "#sdk/users"
import type { LogicalScheduler } from "./logical-scheduler.js"
import type { CacheChangeHub } from "./cache-changes.js"
import { retentionAge } from "./retention-age.js"
import { BoundedExpiryStore, emptyCacheDiagnostic, jsonByteLength } from "./bounded-expiry-store.js"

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
    readonly collectionEpoch: object
    readonly targetEpoch: object
}

/** Optional client-owned public snapshots with collection and per-resource stale-completion fences */
export class UserCache {
    readonly #stores: Partial<Record<Kind, BoundedExpiryStore<string, User | DirectMessageChannel>>> = {}
    #collectionEpoch = { users: {}, directMessages: {} }
    #targetEpoch = { users: {}, directMessages: {} }
    // Keep only the latest active guard per ID, with a conservative collection fence if callers exceed the bound
    #targets = {
        users: new Map<string, UserCacheGuard>(),
        directMessages: new Map<string, UserCacheGuard>(),
    }
    #closed = false

    constructor(
        private readonly settings: Partial<Record<Kind, Required<ResourceCacheSettings>>>,
        now: () => number,
        logical?: LogicalScheduler,
        readonly changes?: CacheChangeHub,
        private readonly report: (error: unknown) => void = () => undefined,
    ) {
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
        const collection = options.id === undefined || replace
        if (collection) this.#advanceCollection(kind)
        else {
            this.#targetEpoch[kind] = {}
            const targets = this.#targets[kind]
            if (!targets.has(options.id!) && targets.size >= targetGuardCapacity) this.#advanceCollection(kind)
        }
        const guard: UserCacheGuard = {
            kind,
            ...(options.id === undefined ? {} : { id: options.id }),
            mutation,
            opensConversation,
            replace,
            collectionEpoch: this.#collectionEpoch[kind],
            targetEpoch: this.#targetEpoch[kind],
        }
        if (!collection && !this.#closed) this.#targets[kind].set(options.id!, guard)
        // Opening a private conversation can change only the one channel the response names, so retained snapshots of
        // other channels stay until then, while the collection fence above covers overlapping reads.
        // Any other mutation without an ID can change unknown resources, so it clears the whole kind
        if (mutation && !opensConversation) {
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
        if (!this.#current(guard)) {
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
                if (guard.id === undefined) store?.clear()
                else store?.delete(guard.id)
            }
        } else if (guard.replace) store?.clear()
        if (settings && store && settings.maxAgeMs !== 0 && settings.maxEntries !== 0) {
            store.purge()
            for (const value of values) this.#observe(guard.kind, value, settings, store)
        }
        this.#finish(guard)
    }

    get<K extends Kind>(kind: K, id: string): UserResources[K] | undefined {
        return this.#stores[kind]?.get(id) as UserResources[K] | undefined
    }

    diagnostics(kind: Kind): CacheDiagnostic {
        return this.#stores[kind]?.diagnostics() ?? emptyCacheDiagnostic()
    }

    entries<K extends Kind>(kind: K, limit: number): readonly UserResources[K][] {
        return (this.#stores[kind]?.entries(limit) ?? Object.freeze([])) as readonly UserResources[K][]
    }

    /** Release retained account/conversation observations and make reads begun earlier ineligible to restore them */
    clear() {
        if (this.#closed) return
        this.gap()
    }

    invalidate(kind: Kind, id?: string) {
        if (this.#closed) return
        if (id === undefined) {
            this.#advanceCollection(kind)
            this.#stores[kind]?.clear()
        } else {
            this.#targetEpoch[kind] = {}
            this.#targets[kind].delete(id)
            this.#stores[kind]?.delete(id)
        }
    }

    failed(guard: UserCacheGuard) {
        if (this.#closed) {
            this.#finish(guard)
            return
        }
        // A failed opening has no channel ID to evict, so its unknown outcome clears the whole kind
        if (guard.mutation || this.#current(guard)) this.invalidate(guard.kind, guard.id)
        this.#finish(guard)
    }

    gap(affects?: (guildId: string | null | undefined) => boolean) {
        if (!affects || affects(undefined)) {
            this.#advanceCollection("users")
            this.#stores.users?.clear()
        }
        if (!affects || affects(null)) {
            this.#advanceCollection("directMessages")
            this.#stores.directMessages?.clear()
        }
    }

    close() {
        if (this.#closed) return
        this.#closed = true
        for (const kind of kinds) {
            this.#advanceCollection(kind)
            this.#stores[kind]?.dispose()
        }
    }

    #advanceCollection(kind: Kind) {
        this.#collectionEpoch[kind] = {}
        this.#targets[kind].clear()
    }

    #current(guard: UserCacheGuard) {
        if (guard.collectionEpoch !== this.#collectionEpoch[guard.kind]) return false
        return guard.id === undefined || guard.replace
            ? guard.targetEpoch === this.#targetEpoch[guard.kind]
            : this.#targets[guard.kind].get(guard.id) === guard
    }

    #finish(guard: UserCacheGuard) {
        if (guard.id !== undefined && !guard.replace && this.#targets[guard.kind].get(guard.id) === guard)
            this.#targets[guard.kind].delete(guard.id)
    }

    #observe(
        kind: Kind,
        value: User | DirectMessageChannel,
        settings: Required<ResourceCacheSettings>,
        store: BoundedExpiryStore<string, User | DirectMessageChannel>,
    ) {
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
