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
import type { CacheDiagnostic } from "#sdk/client"
import type { Guild, GuildMember, GuildRole } from "#sdk/guilds"
import type { GuildEmoji, GuildSticker } from "#sdk/expressions"
import type { User } from "#sdk/users"
import type { EventMap, EventName } from "#sdk/events"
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
import type { LogicalScheduler } from "./logical-scheduler.js"
import type { CacheChangeHub } from "./cache-changes.js"
import { retentionAge } from "./retention-age.js"
import { identifier, record } from "./decode/primitives.js"
import { compareRoleHierarchy } from "./role-hierarchy.js"
import { bigIntJsonByteLength, BoundedExpiryStore, emptyCacheDiagnostic } from "./bounded-expiry-store.js"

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
type Selection = { kind: ResourceKind; guildId: string; id?: string }
export type ResourceRequest = {
    selection: Selection
    mutation?: boolean
    /** A write whose response is not a guild snapshot, so it only invalidates */
    evictOnly?: boolean
    replace?: boolean
    members?: boolean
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

/** One client's resource observations. REST owns bounded request admission and this owner retains no historical tombstones */
export class GuildCache {
    readonly #stores: Partial<Record<ResourceKind, BoundedExpiryStore<string, Snapshot>>> = {}
    #requests = new Set<ResourceGuard>()
    /** Guilds whose every role is retained */
    readonly #completeRoles = new Set<string>()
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
    ) {
        for (const kind of kinds) {
            const config = settings[kind]
            if (!config) continue
            const onRemoved = (_entryKey: string, value: Snapshot) => {
                const selection = selectionOf(kind, value)
                if (kind === "roles") this.#completeRoles.delete(selection.guildId)
                this.#changed("delete", selection)
            }
            this.#stores[kind] = new BoundedExpiryStore<string, Snapshot>({
                owner: "guild cache",
                maxSize: config.maxEntries,
                maxBytes: config.maxBytes,
                now,
                logical,
                sizeOf: bigIntJsonByteLength,
                onSet: (_entryKey, value) => this.#changed("set", selectionOf(kind, value)),
                onDelete: onRemoved,
                onEvict: onRemoved,
                onExpire: onRemoved,
                onClear: (hadEntries) => {
                    if (kind === "roles") this.#completeRoles.clear()
                    if (hadEntries && this.changes?.active) this.changes.record(kind, "clear", null)
                },
            })
        }
    }

    get<K extends ResourceKind>(kind: K, guildId: string, id?: string): Resources[K] | undefined {
        const store = this.#stores[kind]
        if (!store) return undefined
        return store.get(key({ kind, guildId, ...(id === undefined ? {} : { id }) })) as Resources[K] | undefined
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
        const roles: GuildRole[] = []
        for (const value of store.values()) {
            const role = value as GuildRole
            if (role.guildId === guildId) roles.push(role)
        }
        for (const role of roles) store.touch(key({ kind: "roles", guildId, id: role.id }))
        return Object.freeze(roles.sort((left, right) => compareRoleHierarchy(right, left) ?? 0))
    }

    diagnostics(kind: ResourceKind): CacheDiagnostic {
        return this.#stores[kind]?.diagnostics() ?? emptyCacheDiagnostic()
    }

    entries<K extends ResourceKind>(kind: K, limit: number): readonly Resources[K][] {
        return (this.#stores[kind]?.entries(limit) ?? Object.freeze([])) as readonly Resources[K][]
    }

    /** Release all retained resource observations and prevent earlier reads from restoring them */
    clear() {
        if (this.#closed) return
        this.gap()
    }

    /** Release one kind's observations and prevent earlier reads of that kind from restoring them */
    clearKind(kind: ResourceKind) {
        if (this.#closed) return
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
        return request.members
            ? [request.selection, { kind: "members", guildId: request.selection.guildId }]
            : [request.selection]
    }

    #invalidate(selection: Selection, except?: ResourceGuard) {
        for (const request of this.#requests)
            if (request !== except && this.#selections(request).some((other) => overlaps(selection, other)))
                request.invalid = true
    }

    #evict(selection: Selection, except?: ResourceGuard) {
        this.#invalidate(selection, except)
        if (selection.kind === "roles") this.#completeRoles.delete(selection.guildId)
        const store = this.#stores[selection.kind]
        if (!store) return
        if (selection.id !== undefined) {
            store.delete(key(selection))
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
        const selection = selectionOf(kind, value)
        this.#invalidate(selection, except)
        const settings = this.settings[kind]
        const store = this.#stores[kind]
        if (!settings || !store) return
        const resolved = retentionAge(settings.maxAgeMs, value, `${kind} cache`, "snapshot")
        if (this.#closed) return
        const entryKey = key(selection)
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
        } else if ((event === "guildRoleCreate" || event === "guildRoleUpdate") && "permissions" in value)
            this.#observe("roles", value)
        else if (event === "guildRoleUpdateBulk" && "roles" in value)
            for (const role of value.roles) this.#observe("roles", role)
        else if (event === "guildRoleDelete") {
            const { guildId } = value as EventMap["guildRoleDelete"]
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
     * startup GUILD_CREATE, which lists member users by ID only
     */
    guildEvent(event: string, value: unknown, self?: User) {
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
        if (event === "GUILD_DELETE") {
            for (const kind of kinds) this.#evict({ kind, guildId: value.id })
        } else {
            const guild = event === "GUILD_CREATE" ? decodeGuildSnapshot(value) : decodeGuild(value)
            if (guild) this.#observe("guilds", guild)
            else this.#evict({ kind: "guilds", guildId: value.id })
            // A snapshot that fills no roles leaves an earlier list unproven
            if (event === "GUILD_CREATE") this.#completeRoles.delete(value.id)
            if (guild && event === "GUILD_CREATE") this.#seed(value.id, value, self)
        }
    }

    /**
     * Replace a guild's roles, emojis and stickers with the complete collections of its GUILD_CREATE snapshot. Its
     * members, the bot's own and those in voice channels, are stored one by one without replacing the guild's others.
     * A startup snapshot strips each member's user to its ID, and READY lists no other users for a bot, so only the
     * bot's own member, completed from self, is stored from it
     */
    #seed(guildId: string, snapshot: Readonly<Record<string, unknown>>, self: User | undefined) {
        const collections = {
            roles: () => decodeRoles(snapshot.roles, guildId),
            emojis: () => expressionItems("emojis", snapshot.emojis, guildId),
            stickers: () => expressionItems("stickers", snapshot.stickers, guildId),
        }
        for (const kind of ["roles", "emojis", "stickers"] as const) {
            this.#evict({ kind, guildId })
            // A malformed collection leaves the category empty for this guild rather than partly seeded
            if (!this.settings[kind]) continue
            const items = collections[kind]()
            for (const item of items ?? []) this.#observe(kind, item)
            if (kind === "roles" && items) this.#markRolesComplete(guildId, items as readonly GuildRole[])
        }
        if (this.settings.members && Array.isArray(snapshot.members))
            for (const item of snapshot.members as readonly unknown[]) {
                const member = decodeMember(withSelfUser(item, self), guildId)
                // allow-silent: A malformed member, or another user's that a startup snapshot stripped to its ID, is only left out
                // of the member cache, and handlers still receive the community
                if (member) this.#observe("members", member)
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
        for (const kind of kinds) this.#stores[kind]?.dispose()
        this.#requests.clear()
    }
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
