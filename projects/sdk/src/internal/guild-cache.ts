/**
 * Optional guild cache: Guild, member, role and expression observations with limits for each resource across the client.
 * Invariant: REST registers conflict guards before admission waits and keeps them through retries and cleanup, and gateway intake
 * updates or invalidates the cache before delivery, including memberships after role deletion. Connection gaps stop old requests
 * from repopulating snapshots while late writes still invalidate newer observations. Fluxer stays authoritative for membership,
 * permissions and hierarchy, so an earlier observation never suppresses a targeted role request. A guild's role list is complete
 * only from a GUILD_CREATE fill or an uncontested full role read that retained every role while the guild's shard was
 * connected, because only its role events keep the list current. It stays complete while role events add or replace
 * retained roles, and becomes unknown when any of its roles is removed or an observed role is not retained.
 * Every applied store, removal and whole-kind clear is recorded to the client's change hub, a replacement counting as one store.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import { isDeepStrictEqual } from "node:util"
import type { CacheSnapshotEntry } from "#sdk/cache-snapshot"
import type { CacheDiagnostic, CacheKind } from "#sdk/client"
import type { Guild, GuildMember, GuildRole } from "#sdk/guilds"
import type { GuildEmoji, GuildSticker } from "#sdk/expressions"
import type { User } from "#sdk/users"
import type { EventMap, EventName, GuildSnapshotMember } from "#sdk/events"
import type { ResourceCacheSettings } from "#sdk/cache"
import {
    decodeDispatchMember,
    decodeGuild,
    decodeGuildSnapshot,
    decodeMember,
    decodeRoles,
    dispatchMemberTarget,
} from "./guilds.js"
import { expressionItems } from "./expressions.js"
import type { DecodedGuildSnapshot } from "./subscription-events.js"
import type { LogicalScheduler } from "./logical-scheduler.js"
import type { CacheChangeHub } from "./cache-changes.js"
import { retentionAge } from "./retention-age.js"
import { identifier, record } from "./decode/primitives.js"
import { compareRoleHierarchy } from "./role-hierarchy.js"
import {
    bigIntJsonByteLength,
    BoundedExpiryStore,
    emptyCacheDiagnostic,
    markBoundedKey,
    resolveHydratedExpiry,
} from "./bounded-expiry-store.js"

export type ResourceKind = "guilds" | "members" | "roles" | "emojis" | "stickers"
export type Resources = {
    guilds: Guild
    members: GuildMember
    roles: GuildRole
    emojis: GuildEmoji
    stickers: GuildSticker
}
type Snapshot = Resources[ResourceKind]
export type ResourceConfiguration = Partial<Record<ResourceKind, Required<ResourceCacheSettings>>>
type Selection = { kind: ResourceKind; guildId: string; id?: string; removedRoleId?: string }
export type ResourceRequest = {
    selection: Selection
    mutation?: boolean
    /** A write whose response is not a guild snapshot, so it only invalidates */
    evictOnly?: boolean
    replace?: boolean
    /** A role deletion changes assignments and may prune the guild’s self-assignable sections */
    removedRoleId?: string
    batch?: boolean
    wholeGuild?: boolean
}
export type ResourceGuard = ResourceRequest & {
    generation: number
    invalid: boolean
    /** A scoped gateway gap made this read stale, so it must not evict a newer post-gap observation */
    gapped: boolean
    success: boolean
}
const kinds = ["guilds", "members", "roles", "emojis", "stickers"] as const
const emptyRoles: readonly GuildRole[] = Object.freeze([])
const key = (selection: Selection) => `${selection.guildId}:${selection.id ?? selection.guildId}`
/** Public cache change key: The guild ID for guilds, otherwise guildId:id */
const changeKey = (selection: Selection) =>
    selection.kind === "guilds" ? selection.guildId : `${selection.guildId}:${selection.id ?? selection.guildId}`
const overlaps = (a: Selection, b: Selection) =>
    a.kind === b.kind && a.guildId === b.guildId && (a.id === undefined || b.id === undefined || a.id === b.id)

function selectionOf(kind: ResourceKind, value: Snapshot): Selection {
    return {
        kind,
        guildId: "guildId" in value ? value.guildId : value.id,
        id: "userId" in value ? value.userId : value.id,
    }
}

/** Exported guild-resource snapshot collections paired with guilds whose role lists are known complete */
export interface GuildCacheSnapshotData {
    readonly entries: Partial<{ readonly [K in ResourceKind]: readonly CacheSnapshotEntry<Resources[K]>[] }>
    readonly completeRoleGuildIds: readonly string[]
}

function simulateRoleLru(
    prepared: readonly {
        readonly entryKey: string
        readonly selection: Selection
        readonly bytes: number
    }[],
    overflowGuilds: ReadonlySet<string>,
    limits: { readonly maxEntries: number; readonly maxBytes: number },
): ReadonlyMap<string, number> {
    const retained = new Map<string, number>()
    let totalBytes = 0
    for (const item of prepared) {
        if (overflowGuilds.has(item.selection.guildId)) continue
        const existingBytes = retained.get(item.entryKey)
        if (existingBytes !== undefined) {
            retained.delete(item.entryKey)
            totalBytes -= existingBytes
        }
        while (retained.size >= limits.maxEntries || totalBytes > limits.maxBytes - item.bytes) {
            const oldest = retained.entries().next().value
            if (oldest === undefined) break
            retained.delete(oldest[0])
            totalBytes -= oldest[1]
        }
        retained.set(item.entryKey, item.bytes)
        totalBytes += item.bytes
    }
    return retained
}

function findEvictedRoleGuild(
    activeGuilds: ReadonlySet<string>,
    retained: ReadonlyMap<string, number>,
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
            if (retained.has(entryKey)) continue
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

/** One client's resource observations. REST owns bounded request admission and this owner retains no historical tombstones */
export class GuildCache {
    readonly #stores: Partial<Record<ResourceKind, BoundedExpiryStore<string, Snapshot>>> = {}
    readonly #now: () => number
    #requests = new Set<ResourceGuard>()
    /** Guilds whose every role is retained */
    readonly #completeRoles = new Set<string>()
    /** Cached role entry keys indexed by guild ID for O(1) guild role lookups and eviction */
    readonly #roleKeysByGuild = new Map<string, Set<string>>()
    /** Cached hierarchy-sorted frozen role arrays per guild, invalidated when that guild's roles change */
    readonly #sortedRolesByGuild = new Map<string, readonly GuildRole[]>()
    /** Most recently LRU-promoted role guild for consecutive getRoles hits */
    #lastTouchedRoleGuild: string | undefined
    readonly #liveTouched: Record<ResourceKind, Set<string>> = {
        guilds: new Set(),
        members: new Set(),
        roles: new Set(),
        emojis: new Set(),
        stickers: new Set(),
    }
    readonly #liveTouchedGuilds: Record<ResourceKind, Set<string>> = {
        guilds: new Set(),
        members: new Set(),
        roles: new Set(),
        emojis: new Set(),
        stickers: new Set(),
    }
    #generation = 0
    #closed = false

    constructor(
        private readonly settings: ResourceConfiguration,
        now: () => number,
        logical?: LogicalScheduler,
        readonly changes?: CacheChangeHub,
        private readonly report: (error: unknown) => void = () => undefined,
        /** Whether a guild's shard is connected, so that its role events keep a role list read now current */
        private readonly live: (guildId: string) => boolean = () => true,
        /** Whether live writes and deletions record conflict-fencing keys for snapshot hydration */
        private readonly trackLiveTouched = true,
    ) {
        this.#now = now
        for (const kind of kinds) {
            const config = settings[kind]
            if (!config) continue
            const onRemoved = (entryKey: string, value: Snapshot) => {
                const selection = selectionOf(kind, value)
                if (kind === "roles") {
                    this.#completeRoles.delete(selection.guildId)
                    const roleKeys = this.#roleKeysByGuild.get(selection.guildId)
                    if (roleKeys) {
                        roleKeys.delete(entryKey)
                        if (roleKeys.size === 0) this.#roleKeysByGuild.delete(selection.guildId)
                    }
                    this.#sortedRolesByGuild.delete(selection.guildId)
                    this.#lastTouchedRoleGuild = undefined
                }
                this.#changed("delete", selection)
            }
            this.#stores[kind] = new BoundedExpiryStore<string, Snapshot>({
                owner: "guild cache",
                maxSize: config.maxEntries,
                maxBytes: config.maxBytes,
                now,
                logical,
                sizeOf: bigIntJsonByteLength,
                onSet: (entryKey, value) => {
                    const selection = selectionOf(kind, value)
                    if (kind === "roles") {
                        let roleKeys = this.#roleKeysByGuild.get(selection.guildId)
                        if (!roleKeys) this.#roleKeysByGuild.set(selection.guildId, (roleKeys = new Set()))
                        roleKeys.add(entryKey)
                        this.#sortedRolesByGuild.delete(selection.guildId)
                        this.#lastTouchedRoleGuild = undefined
                    }
                    this.#changed("set", selection)
                },
                onDelete: onRemoved,
                onEvict: onRemoved,
                onExpire: onRemoved,
                onClear: (hadEntries) => {
                    if (kind === "roles") {
                        this.#completeRoles.clear()
                        this.#roleKeysByGuild.clear()
                        this.#sortedRolesByGuild.clear()
                        this.#lastTouchedRoleGuild = undefined
                    }
                    if (hadEntries && this.changes?.active) this.changes.record(kind, "clear", null)
                },
            })
        }
    }

    get<K extends ResourceKind>(kind: K, guildId: string, id?: string): Resources[K] | undefined {
        const store = this.#stores[kind]
        if (!store) return undefined
        const value = store.get(key({ kind, guildId, ...(id === undefined ? {} : { id }) })) as Resources[K] | undefined
        if (kind === "roles" && value !== undefined) this.#lastTouchedRoleGuild = undefined
        return value
    }

    /**
     * The retained snapshot, without counting a lookup or making it more recently used. An expired entry is removed and
     * gives undefined, as a lookup would
     */
    peek<K extends ResourceKind>(kind: K, guildId: string, id?: string): Resources[K] | undefined {
        return this.#stores[kind]?.peek(key({ kind, guildId, ...(id === undefined ? {} : { id }) })) as
            Resources[K] | undefined
    }

    /**
     * Every role of a guild, highest in the hierarchy first as Fluxer lists them, or undefined unless the list is complete.
     * A hit makes the roles more recently used without extending expiry
     */
    getRoles(guildId: string): readonly GuildRole[] | undefined {
        const store = this.#stores.roles
        if (!store) return undefined
        // An expired role removes itself from the list first, which makes the list unknown
        store.purge()
        const complete = this.#completeRoles.has(guildId)
        if (complete) store.recordHit()
        else store.recordMiss()
        if (!complete) return undefined
        const roleKeys = this.#roleKeysByGuild.get(guildId)
        if (!roleKeys || roleKeys.size === 0) return emptyRoles
        if (this.#lastTouchedRoleGuild !== guildId) {
            for (const entryKey of roleKeys) store.touch(entryKey)
            this.#lastTouchedRoleGuild = guildId
        }
        let sorted = this.#sortedRolesByGuild.get(guildId)
        if (sorted === undefined) {
            const roles: GuildRole[] = []
            for (const entryKey of roleKeys) {
                const value = store.peekRaw(entryKey)
                if (value !== undefined) roles.push(value as GuildRole)
            }
            roles.sort((left, right) => compareRoleHierarchy(right, left) ?? 0)
            sorted = Object.freeze(roles)
            this.#sortedRolesByGuild.set(guildId, sorted)
        }
        return sorted
    }

    /** Whether a guild's role list is currently known complete, without counting a lookup or promoting LRU */
    hasCompleteRoles(guildId: string): boolean {
        const store = this.#stores.roles
        if (!store) return false
        store.purge()
        return this.#completeRoles.has(guildId)
    }

    diagnostics(kind: ResourceKind): CacheDiagnostic {
        return this.#stores[kind]?.diagnostics() ?? emptyCacheDiagnostic()
    }

    entries<K extends ResourceKind>(kind: K, limit: number): readonly Resources[K][] {
        return (this.#stores[kind]?.entries(limit) ?? Object.freeze([])) as readonly Resources[K][]
    }

    /** Export unexpired guild-resource entries and complete-role guild IDs without changing LRU order */
    exportEntries(wallNow = Date.now(), allowed?: ReadonlySet<CacheKind>): GuildCacheSnapshotData {
        if (this.#closed) return Object.freeze({ entries: Object.freeze({}), completeRoleGuildIds: Object.freeze([]) })
        const logicalNow = this.#now()
        const entries: Partial<Record<ResourceKind, readonly CacheSnapshotEntry<Snapshot>[]>> = {}
        for (const kind of kinds) {
            if (allowed !== undefined && !allowed.has(kind)) continue
            const store = this.#stores[kind]
            if (!store) continue
            entries[kind] = Object.freeze(
                store.snapshotEntries().map((entry) =>
                    Object.freeze({
                        key: changeKey(selectionOf(kind, entry.value)),
                        value: entry.value,
                        expiresAt:
                            entry.expiresAt === null
                                ? null
                                : wallNow + Math.max(0, Math.round(entry.expiresAt - logicalNow)),
                    }),
                ),
            )
        }
        const includeRoles = allowed === undefined || allowed.has("roles")
        return Object.freeze({
            entries: Object.freeze(entries) as GuildCacheSnapshotData["entries"],
            completeRoleGuildIds: includeRoles ? Object.freeze([...this.#completeRoles]) : Object.freeze([]),
        })
    }

    /**
     * Hydrate guild-resource entries from a snapshot, letting live dispatches and REST writes win unless
     * overwriteExisting is true. Restores completeRoles for a guild only when every exported role for that guild was
     * retained without eviction or conflict
     */
    importEntries(
        snapshot: GuildCacheSnapshotData,
        options: { readonly overwriteExisting?: boolean; readonly wallNow?: number } = {},
    ): { readonly imported: number; readonly skipped: number; readonly hydratedGuildIds: ReadonlySet<string> } {
        const hydratedGuildIds = new Set<string>()
        if (this.#closed) {
            let total = 0
            for (const kind of kinds) total += snapshot.entries[kind]?.length ?? 0
            return { imported: 0, skipped: total, hydratedGuildIds }
        }
        const overwriteExisting = options.overwriteExisting === true
        const wallNow = options.wallNow ?? Date.now()
        const logicalNow = this.#now()
        let imported = 0
        let skipped = 0
        const completeRoleGuildSet = new Set(snapshot.completeRoleGuildIds)
        const roleGuildConflict = new Set<string>()
        const importedRolesByGuild = new Map<string, Map<string, GuildRole>>()
        let rolesCommitNow = logicalNow

        for (const kind of kinds) {
            const list = snapshot.entries[kind]
            if (list === undefined) continue
            const settings = this.settings[kind]
            const store = this.#stores[kind]
            if (!settings || !store || settings.maxAgeMs === 0 || settings.maxEntries === 0) {
                skipped += list.length
                if (kind === "roles") {
                    for (const entry of list) roleGuildConflict.add((entry.value as GuildRole).guildId)
                }
                continue
            }
            const stage = this.#prepareResourceKind(kind, list, roleGuildConflict, {
                settings,
                overwriteExisting,
                wallNow,
                logicalNow,
            })
            if (stage.closed) {
                let total = 0
                for (const resourceKind of kinds) total += snapshot.entries[resourceKind]?.length ?? 0
                return { imported, skipped: Math.max(skipped, total - imported), hydratedGuildIds }
            }
            skipped += stage.skipped
            if (kind === "roles") rolesCommitNow = stage.commitNow
            const overflowCompleteRoleGuilds = this.#replaceCompleteRoles(kind, store, {
                overwriteExisting,
                completeRoleGuildSet,
                roleGuildConflict,
                prepared: stage.prepared,
                validRoleBytesByGuild: stage.validRoleBytesByGuild,
                settings,
            })
            for (const { entryKey, value, selection, logicalExpiresAt } of stage.prepared) {
                if (kind === "roles" && overflowCompleteRoleGuilds.has(selection.guildId)) {
                    skipped++
                    continue
                }
                if (store.hydrateEntry(entryKey, value, logicalExpiresAt, overwriteExisting, stage.commitNow)) {
                    imported++
                    if (kind === "guilds") hydratedGuildIds.add(selection.guildId)
                    if (kind === "roles") {
                        this.#completeRoles.delete(selection.guildId)
                        const role = value as GuildRole
                        let bucket = importedRolesByGuild.get(selection.guildId)
                        if (!bucket) importedRolesByGuild.set(selection.guildId, (bucket = new Map()))
                        bucket.set(role.id, role)
                    }
                } else {
                    skipped++
                    if (kind === "roles") roleGuildConflict.add(selection.guildId)
                }
            }
        }

        if (snapshot.entries.roles !== undefined) {
            this.#restoreCompleteRoles(completeRoleGuildSet, roleGuildConflict, importedRolesByGuild, {
                overwriteExisting,
                commitNow: rolesCommitNow,
            })
        }
        return { imported, skipped, hydratedGuildIds }
    }

    #prepareResourceKind(
        kind: ResourceKind,
        list: readonly CacheSnapshotEntry<Snapshot>[],
        roleGuildConflict: Set<string>,
        options: {
            readonly settings: Required<ResourceCacheSettings>
            readonly overwriteExisting: boolean
            readonly wallNow: number
            readonly logicalNow: number
        },
    ): {
        readonly closed: boolean
        readonly skipped: number
        readonly commitNow: number
        readonly prepared: readonly {
            readonly entryKey: string
            readonly value: Snapshot
            readonly selection: Selection
            readonly bytes: number
            readonly logicalExpiresAt: number | null
        }[]
        readonly validRoleBytesByGuild: ReadonlyMap<string, ReadonlyMap<string, number>>
    } {
        let skipped = 0
        const prevalidated: {
            readonly entryKey: string
            readonly value: Snapshot
            readonly selection: Selection
            readonly bytes: number
            readonly logicalExpiresAt: number | null
        }[] = []
        for (const entry of list) {
            const value = entry.value
            const selection = selectionOf(kind, value)
            const entryKey = key(selection)
            if (
                entry.key !== changeKey(selection) ||
                (!options.overwriteExisting && this.#isLiveBlocked(selection, entryKey))
            ) {
                skipped++
                if (kind === "roles") roleGuildConflict.add(selection.guildId)
                continue
            }
            const resolved = retentionAge(options.settings.maxAgeMs, value, `${kind} cache`, "snapshot")
            if (this.#closed)
                return {
                    closed: true,
                    skipped,
                    commitNow: options.logicalNow,
                    prepared: [],
                    validRoleBytesByGuild: new Map(),
                }
            const logicalExpiresAt =
                "error" in resolved
                    ? "expired"
                    : resolveHydratedExpiry(entry.expiresAt, options.wallNow, options.logicalNow, resolved.age)
            const bytes =
                logicalExpiresAt === "expired" || (logicalExpiresAt !== null && logicalExpiresAt <= options.logicalNow)
                    ? Number.POSITIVE_INFINITY
                    : bigIntJsonByteLength(value)
            if (logicalExpiresAt === "expired" || bytes > options.settings.maxBytes) {
                skipped++
                if (kind === "roles") roleGuildConflict.add(selection.guildId)
                continue
            }
            prevalidated.push({ entryKey, value, selection, bytes, logicalExpiresAt })
        }

        // Re-check expiry after any maxAgeMs callbacks ran, then pin hydration and completeness checks to commitNow
        // so clock advancement cannot expire an entry after deleteWhere
        const commitNow = this.#now()
        const prepared: {
            readonly entryKey: string
            readonly value: Snapshot
            readonly selection: Selection
            readonly bytes: number
            readonly logicalExpiresAt: number | null
        }[] = []
        const validRoleBytesByGuild = new Map<string, Map<string, number>>()
        for (const item of prevalidated) {
            if (item.logicalExpiresAt !== null && item.logicalExpiresAt <= commitNow) {
                skipped++
                if (kind === "roles") roleGuildConflict.add(item.selection.guildId)
                continue
            }
            prepared.push(item)
            if (kind === "roles") {
                const role = item.value as GuildRole
                let guildBytes = validRoleBytesByGuild.get(role.guildId)
                if (!guildBytes) validRoleBytesByGuild.set(role.guildId, (guildBytes = new Map()))
                guildBytes.set(item.entryKey, Math.max(guildBytes.get(item.entryKey) ?? 0, item.bytes))
            }
        }
        return { closed: false, skipped, commitNow, prepared, validRoleBytesByGuild }
    }

    #replaceCompleteRoles(
        kind: ResourceKind,
        store: BoundedExpiryStore<string, Snapshot>,
        options: {
            readonly overwriteExisting: boolean
            readonly completeRoleGuildSet: ReadonlySet<string>
            readonly roleGuildConflict: Set<string>
            readonly prepared: readonly {
                readonly entryKey: string
                readonly selection: Selection
                readonly bytes: number
            }[]
            readonly validRoleBytesByGuild: ReadonlyMap<string, ReadonlyMap<string, number>>
            readonly settings: Required<ResourceCacheSettings>
        },
    ): ReadonlySet<string> {
        if (!options.overwriteExisting || kind !== "roles" || options.completeRoleGuildSet.size === 0) return new Set()
        const { guildsToReplace, overflowGuilds } = this.#partitionCompleteRoleGuilds({
            completeRoleGuildSet: options.completeRoleGuildSet,
            roleGuildConflict: options.roleGuildConflict,
            prepared: options.prepared,
            validRoleBytesByGuild: options.validRoleBytesByGuild,
            settings: options.settings,
        })
        if (guildsToReplace.size > 0) {
            for (const guildId of guildsToReplace) {
                const roleKeys = this.#roleKeysByGuild.get(guildId)
                if (roleKeys && roleKeys.size > 0) store.deleteKeys(Array.from(roleKeys))
                this.#completeRoles.delete(guildId)
            }
        }
        return overflowGuilds
    }

    #isLiveBlocked(selection: Selection, entryKey: string): boolean {
        if (
            this.#liveTouched[selection.kind].has(entryKey) ||
            this.#liveTouchedGuilds[selection.kind].has(selection.guildId)
        )
            return true
        for (const guard of this.#requests) {
            if (guard.mutation && this.#selections(guard).some((other) => overlaps(selection, other))) return true
        }
        return false
    }

    #partitionCompleteRoleGuilds(options: {
        readonly completeRoleGuildSet: ReadonlySet<string>
        readonly roleGuildConflict: Set<string>
        readonly prepared: readonly {
            readonly entryKey: string
            readonly selection: Selection
            readonly bytes: number
        }[]
        readonly validRoleBytesByGuild: ReadonlyMap<string, ReadonlyMap<string, number>>
        readonly settings: Required<ResourceCacheSettings>
    }): { readonly guildsToReplace: ReadonlySet<string>; readonly overflowGuilds: ReadonlySet<string> } {
        const { completeRoleGuildSet, roleGuildConflict, prepared, validRoleBytesByGuild, settings } = options
        const activeGuilds = new Set<string>()
        const overflowGuilds = new Set<string>()
        for (const guildId of completeRoleGuildSet) {
            if (roleGuildConflict.has(guildId)) continue
            const guildBytes = validRoleBytesByGuild.get(guildId)
            if (guildBytes === undefined || guildBytes.size === 0) continue
            let totalBytes = 0
            for (const entryBytes of guildBytes.values()) totalBytes += entryBytes
            if (guildBytes.size > settings.maxEntries || totalBytes > settings.maxBytes) {
                overflowGuilds.add(guildId)
                roleGuildConflict.add(guildId)
                continue
            }
            activeGuilds.add(guildId)
        }
        const lastSeenIndex = new Map<string, number>()
        for (let index = 0; index < prepared.length; index += 1) {
            lastSeenIndex.set(prepared[index]!.entryKey, index)
        }
        const limits = { maxEntries: settings.maxEntries, maxBytes: settings.maxBytes }
        // Simulate exact forward LRU insertion until every remaining replacement guild survives without eviction
        while (activeGuilds.size > 0) {
            const retained = simulateRoleLru(prepared, overflowGuilds, limits)
            const victimGuild = findEvictedRoleGuild(activeGuilds, retained, validRoleBytesByGuild, lastSeenIndex)
            if (victimGuild === undefined) break
            activeGuilds.delete(victimGuild)
            overflowGuilds.add(victimGuild)
            roleGuildConflict.add(victimGuild)
        }
        return { guildsToReplace: activeGuilds, overflowGuilds }
    }

    #restoreCompleteRoles(
        completeRoleGuildSet: ReadonlySet<string>,
        roleGuildConflict: ReadonlySet<string>,
        importedRolesByGuild: ReadonlyMap<string, ReadonlyMap<string, GuildRole>>,
        options: { readonly overwriteExisting: boolean; readonly commitNow: number },
    ): void {
        const rolesSettings = this.settings.roles
        const rolesStore = this.#stores.roles
        if (!rolesSettings || !rolesStore || rolesSettings.maxAgeMs === 0 || rolesSettings.maxEntries === 0) return
        rolesStore.purge(options.commitNow)
        for (const guildId of completeRoleGuildSet) {
            if (roleGuildConflict.has(guildId)) continue
            if (!options.overwriteExisting && this.#isCompleteRolesLiveBlocked(guildId)) continue
            const exportedRoles = importedRolesByGuild.get(guildId)
            // Require at least one retained role, confirm none was evicted by later roles in the same import,
            // and verify no extra pre-existing roles remain cached for this guild outside the exported set
            if (
                exportedRoles !== undefined &&
                exportedRoles.size > 0 &&
                [...exportedRoles.values()].every(
                    (role) => rolesStore.peekRaw(key({ kind: "roles", guildId, id: role.id })) === role,
                ) &&
                this.#roleKeysByGuild.get(guildId)?.size === exportedRoles.size
            ) {
                this.#completeRoles.add(guildId)
            }
        }
    }

    #isCompleteRolesLiveBlocked(guildId: string): boolean {
        if (this.#liveTouchedGuilds.roles.has(guildId)) return true
        const roleSelection: Selection = { kind: "roles", guildId }
        for (const guard of this.#requests) {
            if (guard.mutation && this.#selections(guard).some((other) => overlaps(roleSelection, other))) return true
        }
        return false
    }

    /** Release all retained resource observations and prevent earlier reads from restoring them */
    clear() {
        if (this.#closed) return
        for (const kind of kinds) {
            this.#liveTouched[kind].clear()
            this.#liveTouchedGuilds[kind].clear()
        }
        this.gap()
    }

    /** Release one kind's observations and prevent earlier reads of that kind from restoring them */
    clearKind(kind: ResourceKind) {
        if (this.#closed) return
        this.#liveTouched[kind].clear()
        this.#liveTouchedGuilds[kind].clear()
        for (const request of this.#requests)
            if (this.#selections(request).some((selection) => selection.kind === kind)) request.invalid = true
        if (kind === "roles") this.#completeRoles.clear()
        this.#stores[kind]?.clear()
    }

    /** Remove one observation and prevent overlapping earlier reads from restoring it */
    delete(kind: ResourceKind, guildId: string, id: string) {
        if (this.#closed) return
        this.#evict({ kind, guildId, id })
    }

    #changed(op: "set" | "delete", selection: Selection) {
        if (this.changes?.active) this.changes.record(selection.kind, op, changeKey(selection))
    }

    #selections(request: ResourceRequest): readonly Selection[] {
        if (request.wholeGuild) return kinds.map((kind) => ({ kind, guildId: request.selection.guildId }))
        if (request.removedRoleId !== undefined) {
            const { guildId } = request.selection
            return [
                request.selection,
                { kind: "members", guildId },
                { kind: "guilds", guildId, removedRoleId: request.removedRoleId },
            ]
        }
        return [request.selection]
    }

    #invalidate(selection: Selection, except?: ResourceGuard) {
        for (const request of this.#requests)
            if (request !== except && this.#selections(request).some((other) => overlaps(selection, other)))
                request.invalid = true
    }

    #evict(selection: Selection, except?: ResourceGuard) {
        const store = this.#stores[selection.kind]
        if (!store) return
        if (this.trackLiveTouched) {
            if (selection.id !== undefined) markBoundedKey(this.#liveTouched[selection.kind], key(selection))
            else markBoundedKey(this.#liveTouchedGuilds[selection.kind], selection.guildId)
        }
        if (selection.kind === "roles") {
            if (this.trackLiveTouched) markBoundedKey(this.#liveTouchedGuilds.roles, selection.guildId)
            this.#completeRoles.delete(selection.guildId)
        }
        this.#invalidate(selection, except)
        // Fence in-flight reads even when the last good guild snapshot contains no affected section
        if (selection.kind === "guilds" && selection.removedRoleId !== undefined) {
            const sections = this.peek("guilds", selection.guildId)?.selfAssignableRoleSections
            const id = selection.removedRoleId
            if (
                sections?.some(
                    (section) => section.roles.some((role) => role.id === id) || section.requiredRoleIds.includes(id),
                )
            )
                store.delete(key(selection))
            return
        }
        if (selection.id !== undefined) {
            store.delete(key(selection))
            return
        }
        if (selection.kind === "roles") {
            const roleKeys = this.#roleKeysByGuild.get(selection.guildId)
            if (roleKeys && roleKeys.size > 0) store.deleteKeys(Array.from(roleKeys))
            return
        }
        store.deleteWhere((value) => overlaps(selection, selectionOf(selection.kind, value)))
    }

    begin(request: ResourceRequest): ResourceGuard {
        const guard = { ...request, generation: this.#generation, invalid: false, gapped: false, success: false }
        for (const other of this.#requests) {
            if (!this.#selections(guard).some((a) => this.#selections(other).some((b) => overlaps(a, b)))) continue
            if (guard.mutation) other.invalid = true
            if (other.mutation) guard.invalid = true
        }
        this.#requests.add(guard)
        return guard
    }

    complete(guard: ResourceGuard, result: unknown) {
        if (guard.batch && record(result)) result = result.success
        guard.success = true
        if (this.#closed) return
        if (guard.generation !== this.#generation || (!guard.mutation && guard.gapped)) {
            // A pre-gap write can still affect newer observations, but its response cannot repopulate them
            if (guard.mutation) this.missing(guard)
            return
        }
        // Guild request decoders own the result shape, and void or eviction-only writes never fabricate a snapshot
        const values: readonly Snapshot[] =
            result === undefined || guard.evictOnly ? [] : Array.isArray(result) ? result : [result as Snapshot]
        if (guard.mutation || (guard.replace && !guard.invalid))
            for (const selection of this.#selections(guard)) this.#evict(selection, guard)
        for (const value of values) {
            const selection = selectionOf(guard.selection.kind, value)
            if (guard.invalid) {
                const retained = this.#stores[selection.kind]?.peek(key(selection))
                if (retained && !isDeepStrictEqual(retained, value)) this.#evict(selection, guard)
            } else this.#observe(guard.selection.kind, value, guard)
        }
        // An uncontested full role read proves the list complete once it retained every role, while role events keep it so
        if (
            guard.replace &&
            !guard.invalid &&
            guard.selection.kind === "roles" &&
            guard.selection.id === undefined &&
            this.live(guard.selection.guildId)
        )
            this.#markRolesComplete(guard.selection.guildId, values as readonly GuildRole[])
    }

    #markRolesComplete(guildId: string, roles: readonly GuildRole[]) {
        const store = this.#stores.roles
        if (store && roles.every((role) => store.peekRaw(key({ kind: "roles", guildId, id: role.id })) === role))
            this.#completeRoles.add(guildId)
    }

    missing(guard: ResourceGuard) {
        if (this.#closed || (!guard.mutation && (guard.generation !== this.#generation || guard.gapped))) return
        for (const selection of this.#selections(guard)) this.#evict(selection, guard)
    }

    end(guard: ResourceGuard, uncertain: boolean) {
        if (!guard.success && guard.mutation && uncertain) this.missing(guard)
        this.#requests.delete(guard)
    }

    #observe(kind: ResourceKind, value: Snapshot, except?: ResourceGuard) {
        if (this.#closed) return
        const settings = this.settings[kind]
        const store = this.#stores[kind]
        if (!settings || !store) return
        const selection = selectionOf(kind, value)
        const entryKey = key(selection)
        if (this.trackLiveTouched) markBoundedKey(this.#liveTouched[kind], entryKey)
        this.#invalidate(selection, except)
        const resolved = retentionAge(settings.maxAgeMs, value, `${kind} cache`, "snapshot")
        if (this.#closed) return
        if ("error" in resolved) {
            // A role that is not retained leaves its guild's list incomplete
            if (kind === "roles") this.#completeRoles.delete(selection.guildId)
            store.delete(entryKey)
            this.report(resolved.error)
            return
        }
        if (!store.set(entryKey, value, { maxAgeMs: resolved.age }) && kind === "roles")
            this.#completeRoles.delete(selection.guildId)
    }

    event(event: EventName, value: EventMap[EventName]) {
        if (this.#closed || !event.startsWith("guild")) return
        if ((event === "guildMemberAdd" || event === "guildMemberUpdate") && "roleIds" in value)
            this.#observe("members", value)
        else if (event === "guildMemberRemove" || event === "guildBanAdd" || event === "guildBanRemove") {
            const member = value as EventMap["guildMemberRemove"]
            this.#evict({ kind: "members", guildId: member.guildId, id: member.userId })
        } else if ((event === "guildRoleCreate" || event === "guildRoleUpdate") && "permissions" in value) {
            if (this.trackLiveTouched && this.#stores.roles)
                markBoundedKey(this.#liveTouchedGuilds.roles, value.guildId)
            this.#observe("roles", value)
        } else if (event === "guildRoleUpdateBulk" && "roles" in value && "guildId" in value) {
            if (!this.#stores.roles) return
            if (this.trackLiveTouched) markBoundedKey(this.#liveTouchedGuilds.roles, value.guildId)
            for (const role of value.roles) {
                if (this.trackLiveTouched) markBoundedKey(this.#liveTouchedGuilds.roles, role.guildId)
                this.#observe("roles", role)
            }
        } else if (event === "guildRoleDelete") {
            const { guildId, id } = value as EventMap["guildRoleDelete"]
            this.#evict({ kind: "guilds", guildId, removedRoleId: id })
            this.#evict({ kind: "roles", guildId })
            this.#evict({ kind: "members", guildId })
        }
    }

    /**
     * Store the member that Fluxer attached to a message, reaction or typing dispatch, exactly as a member add or update
     * does. Fluxer reads it from the guild's current state when it dispatches, which is why these dispatches may refresh the
     * cache while a voice state's member, which can lag behind role edits, never does. It is read from the raw body so
     * that the client's message field selection cannot hide it. A member that does not decode is left out of the event, and
     * evicts the account's cached member because the dispatch could have changed it, which this returns true for. A
     * reaction or typing member that Fluxer sends with the user's ID only is completed from the member already held
     */
    decoratedEvent(event: string, value: unknown): boolean {
        if (this.#closed || !this.settings.members) return false
        const target = dispatchMemberTarget(event, value)
        if (!target) return false
        const member = decodeDispatchMember(event, value, (guildId, userId) => this.peek("members", guildId, userId))
        if (member) this.#observe("members", member)
        else this.#evict({ kind: "members", guildId: target.guildId, id: target.userId })
        return member === undefined
    }

    /**
     * Drop what a rejected message, reaction or typing dispatch could have changed in the member cache. Its member is
     * current state that was never read, so the cached copy of the acting account may now be stale. Without a usable
     * account ID the community's members go, and without a usable community ID every member does. A dispatch without a
     * member, and a webhook's message, could not have changed any
     */
    evictRejectedMember(event: string, value: unknown) {
        if (this.#closed || !this.settings.members) return
        if (!record(value) || value.member === undefined || value.member === null) return
        const message = event === "MESSAGE_CREATE" || event === "MESSAGE_UPDATE"
        // Only a webhook ID that decodes proves the author is no member, so a malformed one still evicts
        if (message && identifier(value.webhook_id)) return
        const author = record(value.author) && identifier(value.author.id) ? value.author.id : value.author_id
        const actor = message ? author : value.user_id
        if (!identifier(value.guild_id)) this.clearKind("members")
        else if (identifier(actor)) this.#evict({ kind: "members", guildId: value.guild_id, id: actor })
        else this.#evict({ kind: "members", guildId: value.guild_id })
    }

    /**
     * Apply a raw guild lifecycle or expression dispatch. The bot's own account, from READY, completes its membership in a
     * startup GUILD_CREATE, which lists member users by ID only. When pre-decoded collections are supplied, they are
     * reused directly without decoding the wire arrays a second time
     */
    guildEvent(event: string, value: unknown, self?: User, decoded?: DecodedGuildSnapshot) {
        if (this.#closed) return
        if (event === "GUILD_EMOJIS_UPDATE" || event === "GUILD_STICKERS_UPDATE") {
            if (!record(value) || !identifier(value.guild_id)) this.gap()
            else this.#evict({ kind: event === "GUILD_EMOJIS_UPDATE" ? "emojis" : "stickers", guildId: value.guild_id })
            return
        }
        // Guild removal/unavailability must clear dependent resources, not just the guild's own entry
        if (!record(value) || !identifier(value.id)) {
            this.gap()
            return
        }
        if (event === "GUILD_DELETE" || (event === "GUILD_SYNC" && value.unavailable === true)) {
            for (const kind of kinds) this.#evict({ kind, guildId: value.id })
        } else {
            const isSnapshot = event === "GUILD_CREATE" || event === "GUILD_SYNC"
            const guild = isSnapshot ? decodeGuildSnapshot(value) : decodeGuild(value)
            if (guild) this.#observe("guilds", guild)
            else this.#evict({ kind: "guilds", guildId: value.id })
            // A snapshot that fills no roles leaves an earlier list unproven
            if (isSnapshot) this.#completeRoles.delete(value.id)
            if (guild && isSnapshot) this.#seed(value.id, value, self, decoded)
        }
    }

    /**
     * Replace a guild's roles, emojis and stickers with the complete collections of its GUILD_CREATE or GUILD_SYNC
     * snapshot. Its members, the bot's own and those in voice channels, are stored one by one without replacing the
     * guild's others. A startup snapshot strips each member's user to its ID, and READY lists no other users for a
     * bot, so only the bot's own member, completed from self, is stored from it
     */
    #seed(
        guildId: string,
        snapshot: Readonly<Record<string, unknown>>,
        self: User | undefined,
        decoded?: DecodedGuildSnapshot,
    ) {
        const collections = {
            roles: () => (decoded ? decoded.collections.roles : decodeRoles(snapshot.roles, guildId)),
            emojis: () => (decoded ? decoded.collections.emojis : expressionItems("emojis", snapshot.emojis, guildId)),
            stickers: () =>
                decoded ? decoded.collections.stickers : expressionItems("stickers", snapshot.stickers, guildId),
        }
        for (const kind of ["roles", "emojis", "stickers"] as const) {
            this.#evict({ kind, guildId })
            // A malformed collection leaves the category empty for this guild rather than partly seeded
            if (!this.settings[kind]) continue
            const items = collections[kind]()
            for (const item of items ?? []) this.#observe(kind, item)
            if (kind === "roles" && items) this.#markRolesComplete(guildId, items as readonly GuildRole[])
        }
        if (this.settings.members) {
            if (decoded?.collections.members !== undefined) {
                for (const item of decoded.collections.members) {
                    const member = completeSnapshotMember(item, self)
                    if (member) this.#observe("members", member)
                }
            } else if (Array.isArray(snapshot.members)) {
                for (const item of snapshot.members as readonly unknown[]) {
                    const member = decodeMember(withSelfUser(item, self), guildId)
                    // allow-silent: A malformed member, or another user's that a startup snapshot stripped to its ID, is only left out
                    // of the member cache, and handlers still receive the community
                    if (member) this.#observe("members", member)
                }
            }
        }
    }

    gap(affects?: (guildId: string | null | undefined) => boolean) {
        if (!affects) {
            this.#generation++
            for (const request of this.#requests) request.invalid = true
            this.#completeRoles.clear()
            for (const kind of kinds) this.#stores[kind]?.clear()
        } else {
            this.pause(affects)
            for (const guildId of this.#completeRoles) if (affects(guildId)) this.#completeRoles.delete(guildId)
            for (const kind of kinds)
                this.#stores[kind]?.deleteWhere((value) => affects(selectionOf(kind, value).guildId))
        }
    }

    /**
     * Keep in-flight reads for the affected guilds from storing their responses after the gateway connection was lost,
     * while retained entries stay. A successful Resume replays every missed dispatch that changes those entries, which keeps them current
     */
    pause(affects: (guildId: string | null | undefined) => boolean) {
        for (const request of this.#requests)
            if (affects(request.selection.guildId)) {
                request.invalid = true
                request.gapped = true
            }
    }

    close() {
        this.#closed = true
        this.#generation++
        for (const request of this.#requests) request.invalid = true
        this.#completeRoles.clear()
        this.#roleKeysByGuild.clear()
        this.#sortedRolesByGuild.clear()
        this.#lastTouchedRoleGuild = undefined
        for (const kind of kinds) {
            this.#liveTouched[kind].clear()
            this.#liveTouchedGuilds[kind].clear()
            this.#stores[kind]?.dispose()
        }
        this.#requests.clear()
    }
}

/** Complete a pre-decoded snapshot member for the member cache, filling the bot's own stripped user from self */
function completeSnapshotMember(member: GuildSnapshotMember, self: User | undefined): GuildMember | undefined {
    if (member.username !== undefined) return member as GuildMember
    if (self === undefined || member.userId !== self.id) return undefined
    return Object.freeze({
        ...member,
        username: self.username,
        isBot: member.isBot ?? self.isBot,
    })
}

/** A member whose user is stripped to the bot's own ID, with the user filled from the bot's account, or the member unchanged */
function withSelfUser(member: unknown, self: User | undefined): unknown {
    if (
        self === undefined ||
        !record(member) ||
        !record(member.user) ||
        member.user.id !== self.id ||
        member.user.username !== undefined
    )
        return member
    return { ...member, user: { id: self.id, username: self.username, bot: self.isBot } }
}
