/**
 * Optional voice-state cache: Keyed by `${guildId ?? "dm"}:${connectionId}` so a user's simultaneous voice connections,
 * of which a channel allows 5 by default and 100 at most, remain distinct without overwriting each other.
 * Invariant: Connection IDs are 1..32 well-formed Unicode code points rather than decimal snowflakes. Disconnected
 * voice states (channelId === null) remove the corresponding connection entry rather than keeping tombstones. Every
 * applied store, removal and whole-cache clear is recorded to the client's change hub when active.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import type { ResourceCacheSettings } from "#sdk/cache"
import type { CacheSnapshotEntry } from "#sdk/cache-snapshot"
import type { CacheDiagnostic, CacheKind } from "#sdk/client"
import { ConfigurationError } from "#sdk/errors"
import type { GuildVoiceState, VoiceState } from "#sdk/events"
import { BoundedExpiryStore, jsonByteLength, markBoundedKey, resolveHydratedExpiry } from "./bounded-expiry-store.js"
import type { CacheChangeHub } from "./cache-changes.js"
import { identifier } from "./decode/primitives.js"
import { isValidVoiceCacheConnectionId } from "./decode/voice.js"
import type { LogicalScheduler } from "./logical-scheduler.js"
import { retentionAge } from "./retention-age.js"

/** Scope segment for a voice-state cache key: Community snowflake ID or "dm" for private calls */
const dmVoiceScope = "dm"

function voiceScopeKey(guildId: string | null): string {
    return guildId ?? dmVoiceScope
}

/** Canonical composite key for one voice connection inside a community or private call */
export function voiceStateCacheKey(guildId: string | null, connectionId: string): string {
    return `${voiceScopeKey(guildId)}:${connectionId}`
}

/**
 * Parse and validate one `guildId:connectionId` or `dm:connectionId` voice-state cache key.
 * The scope segment must be "dm" or a canonical decimal snowflake and the connection ID must contain 1 through 32
 * well-formed Unicode code points
 */
export function parseVoiceStateCacheKey(
    key: unknown,
): { readonly guildId: string | null; readonly connectionId: string } | undefined {
    if (typeof key !== "string") return undefined
    const separator = key.indexOf(":")
    if (separator <= 0) return undefined
    const scope = key.slice(0, separator)
    const connectionId = key.slice(separator + 1)
    if (!isValidVoiceCacheConnectionId(connectionId)) return undefined
    if (scope === dmVoiceScope) return { guildId: null, connectionId }
    if (!identifier(scope)) return undefined
    return { guildId: scope, connectionId }
}

/** One client's bounded, opt-in voice-state observations keyed by `${guildId ?? "dm"}:${connectionId}` */
export class VoiceStateCache {
    readonly #store: BoundedExpiryStore<string, VoiceState>
    readonly #byScope = new Map<string, Set<string>>()
    /** Communities whose initial voice-state snapshot has been received in the current gateway session */
    readonly #syncedGuilds = new Set<string>()
    readonly #now: () => number
    readonly #liveTouched = new Set<string>()
    readonly #liveTouchedScopes = new Set<string>()
    readonly #liveTouchedChannels = new Set<string>()
    #liveTouchedAll = false
    #closed = false

    // oxlint-disable-next-line max-params -- matches sibling cache constructors with optional live-touch tracking flag
    constructor(
        private readonly settings: Required<ResourceCacheSettings>,
        now: () => number,
        logical?: LogicalScheduler,
        readonly changes?: CacheChangeHub,
        private readonly report: (error: unknown) => void = () => undefined,
        private readonly trackLiveTouched = true,
    ) {
        this.#now = now
        const indexAdd = (key: string, state: VoiceState) => {
            const scope = voiceScopeKey(state.guildId)
            let keys = this.#byScope.get(scope)
            if (!keys) this.#byScope.set(scope, (keys = new Set()))
            keys.add(key)
        }
        const indexRemove = (key: string, state: VoiceState) => {
            const scope = voiceScopeKey(state.guildId)
            const keys = this.#byScope.get(scope)
            if (!keys) return
            keys.delete(key)
            if (keys.size === 0) this.#byScope.delete(scope)
        }
        const onDeleted = (key: string, state: VoiceState) => {
            indexRemove(key, state)
            if (this.changes?.active) this.changes.record("voiceStates" as CacheKind, "delete", key)
        }
        const onLost = (key: string, state: VoiceState) => {
            indexRemove(key, state)
            if (state.guildId !== null) this.#syncedGuilds.delete(state.guildId)
            if (this.changes?.active) this.changes.record("voiceStates" as CacheKind, "delete", key)
        }
        this.#store = new BoundedExpiryStore<string, VoiceState>({
            owner: "voiceStates cache",
            maxSize: settings.maxEntries,
            maxBytes: settings.maxBytes,
            now,
            logical,
            sizeOf: jsonByteLength,
            onSet: (key, state) => {
                indexAdd(key, state)
                if (this.changes?.active) this.changes.record("voiceStates" as CacheKind, "set", key)
            },
            onDelete: onDeleted,
            onEvict: onLost,
            onExpire: onLost,
            onClear: (hadEntries) => {
                this.#byScope.clear()
                this.#syncedGuilds.clear()
                if (hadEntries && this.changes?.active) this.changes.record("voiceStates" as CacheKind, "clear", null)
            },
        })
    }

    /** Record that one community's initial voice-state snapshot has been synced for the active session */
    markGuildSynced(guildId: string): void {
        if (this.#closed) return
        this.#syncedGuilds.add(guildId)
    }

    /** Clear voice-sync readiness for one community, such as on community removal or unavailability */
    clearGuildSync(guildId: string): void {
        this.#syncedGuilds.delete(guildId)
    }

    /** Whether one community's initial voice-state snapshot has been synced in the active session */
    isGuildSynced(guildId: string): boolean {
        if (this.#closed) return false
        this.#store.purge()
        return this.#syncedGuilds.has(guildId)
    }

    /** Replace every retained voice connection for one community from a GUILD_CREATE or GUILD_SYNC voiceStateSnapshot */
    replaceGuild(guildId: string, states: readonly VoiceState[], _now?: number): void {
        if (this.#closed) return
        if (this.trackLiveTouched) markBoundedKey(this.#liveTouchedScopes, guildId)
        this.#syncedGuilds.delete(guildId)
        this.#deleteScopeEntries(guildId)
        const expected = new Map<string, VoiceState>()
        let allStored = true
        for (const state of states) {
            if (state.guildId !== guildId || state.channelId === null) continue
            expected.set(voiceStateCacheKey(guildId, state.connectionId), state)
            if (!this.#storeState(state)) allStored = false
            if (this.#closed) return
        }
        this.#store.purge()
        if (
            allStored &&
            this.settings.maxEntries > 0 &&
            this.settings.maxAgeMs !== 0 &&
            [...expected.entries()].every(([key, state]) => this.#store.peekRaw(key) === state)
        ) {
            this.#syncedGuilds.add(guildId)
        }
    }

    /**
     * Replace retained voice connections in one community stage channel (STAGE_VOICE_STATES_SYNC) or private call
     * channel (CALL_CREATE / CALL_UPDATE).
     * Connections owned by selfUserId in that channel are preserved when selfUserId is supplied, and connections in
     * other channels are untouched
     */
    // oxlint-disable-next-line max-params -- matches replaceGuild's optional clock parameter alongside channel and self filters
    replaceChannel(
        guildId: string | null,
        channelId: string,
        states: readonly VoiceState[],
        selfUserId?: string,
        _now?: number,
    ): void {
        if (this.#closed) return
        const scope = voiceScopeKey(guildId)
        if (this.trackLiveTouched) markBoundedKey(this.#liveTouchedChannels, `${scope}:${channelId}`)
        const keys = this.#byScope.get(scope)
        if (keys && keys.size > 0) {
            for (const key of Array.from(keys)) {
                const existing = this.#store.peek(key)
                if (existing === undefined || existing.channelId !== channelId) continue
                if (selfUserId !== undefined && existing.userId === selfUserId) continue
                if (this.trackLiveTouched) markBoundedKey(this.#liveTouched, key)
                this.#store.delete(key)
            }
        }
        for (const state of states) {
            if (state.guildId !== guildId || state.channelId !== channelId) continue
            if (this.trackLiveTouched)
                markBoundedKey(this.#liveTouched, voiceStateCacheKey(state.guildId, state.connectionId))
            this.#storeState(state)
        }
    }

    /** Apply one VOICE_STATE_UPDATE observation, removing the connection when channelId is null */
    upsert(state: VoiceState, _now?: number): void {
        if (this.#closed) return
        const key = voiceStateCacheKey(state.guildId, state.connectionId)
        if (this.trackLiveTouched) markBoundedKey(this.#liveTouched, key)
        if (state.channelId === null) {
            this.#store.delete(key)
            return
        }
        this.#storeState(state)
    }

    /** Remove one cached voice connection by community ID (or null for a private call) and connection ID */
    delete(guildId: string | null, connectionId: string, _now?: number): boolean {
        if (this.#closed) return false
        const key = voiceStateCacheKey(guildId, connectionId)
        if (this.trackLiveTouched) markBoundedKey(this.#liveTouched, key)
        const removed = this.#store.delete(key)
        if (removed && guildId !== null) this.#syncedGuilds.delete(guildId)
        return removed
    }

    /** Validate a `guildId:connectionId` or `dm:connectionId` cache key and remove its retained entry */
    deleteKey(key: string): boolean {
        const parsed = parseVoiceStateCacheKey(key)
        if (parsed === undefined)
            throw new ConfigurationError(
                "key",
                "A voiceStates cache key must be guildId:connectionId or dm:connectionId with a decimal guild ID or dm and a 1 to 32 code-point connection ID",
            )
        return this.delete(parsed.guildId, parsed.connectionId)
    }

    /** Remove every cached voice connection for one community, such as on GUILD_DELETE or unavailable GUILD_SYNC */
    clearGuild(guildId: string, _now?: number): void {
        if (this.#closed) return
        if (this.trackLiveTouched) markBoundedKey(this.#liveTouchedScopes, guildId)
        this.#syncedGuilds.delete(guildId)
        this.#deleteScopeEntries(guildId)
    }

    /** Remove every cached private-call voice connection, such as when shard 0 starts a new session */
    clearDm(): void {
        if (this.#closed) return
        if (this.trackLiveTouched) markBoundedKey(this.#liveTouchedScopes, dmVoiceScope)
        this.#deleteScopeEntries(dmVoiceScope)
    }

    /** Remove every cached voice connection in one deleted community channel or private call channel */
    clearChannel(guildId: string | null, channelId: string): void {
        if (this.#closed) return
        const scope = voiceScopeKey(guildId)
        if (this.trackLiveTouched) markBoundedKey(this.#liveTouchedChannels, `${scope}:${channelId}`)
        const keys = this.#byScope.get(scope)
        if (!keys || keys.size === 0) return
        for (const key of Array.from(keys)) {
            const existing = this.#store.peek(key)
            if (existing === undefined || existing.channelId !== channelId) continue
            if (this.trackLiveTouched) markBoundedKey(this.#liveTouched, key)
            this.#store.delete(key)
        }
    }

    /** Remove every cached voice connection in a channel whose scope is unknown, such as a malformed CHANNEL_DELETE */
    deleteChannel(channelId: string): void {
        if (this.#closed) return
        if (this.trackLiveTouched) markBoundedKey(this.#liveTouchedChannels, channelId)
        for (const keys of Array.from(this.#byScope.values())) {
            for (const key of Array.from(keys)) {
                const existing = this.#store.peek(key)
                if (existing === undefined || existing.channelId !== channelId) continue
                if (this.trackLiveTouched) markBoundedKey(this.#liveTouched, key)
                if (existing.guildId !== null) this.#syncedGuilds.delete(existing.guildId)
                this.#store.delete(key)
            }
        }
    }

    /** Remove every cached voice connection belonging to communities (and private calls on shard 0) owned by a shard that lost its session */
    clearShardGuilds(affects: (guildId: string | null | undefined) => boolean): void {
        if (this.#closed) return
        for (const guildId of Array.from(this.#syncedGuilds)) {
            if (affects(guildId)) this.#syncedGuilds.delete(guildId)
        }
        const scopes: string[] = []
        for (const scope of this.#byScope.keys()) {
            const guildId = scope === dmVoiceScope ? null : scope
            if (affects(guildId)) scopes.push(scope)
        }
        for (const scope of scopes) {
            if (scope === dmVoiceScope) this.clearDm()
            else this.clearGuild(scope)
        }
    }

    /** Look up one cached voice connection by community ID (or null for a private call) and connection ID */
    get(guildId: string | null, connectionId: string): VoiceState | undefined {
        if (this.#closed) return undefined
        return this.#store.get(voiceStateCacheKey(guildId, connectionId))
    }

    /** Read one cached voice connection without counting a lookup or changing LRU order */
    peek(guildId: string | null, connectionId: string): VoiceState | undefined {
        if (this.#closed) return undefined
        return this.#store.peek(voiceStateCacheKey(guildId, connectionId))
    }

    /** Return every unexpired cached voice connection in one community as a frozen array */
    getGuild(guildId: string): readonly GuildVoiceState[] {
        if (this.#closed) return Object.freeze([])
        const keys = this.#byScope.get(guildId)
        if (!keys || keys.size === 0) return Object.freeze([])
        const states: GuildVoiceState[] = []
        for (const key of Array.from(keys)) {
            const state = this.#store.peek(key)
            if (state !== undefined && state.guildId === guildId) states.push(state as GuildVoiceState)
        }
        return Object.freeze(states)
    }

    /** Return every unexpired cached voice connection currently in one voice channel or private call as a frozen array */
    getChannel(guildId: string | null, channelId: string): readonly VoiceState[] {
        if (this.#closed) return Object.freeze([])
        const keys = this.#byScope.get(voiceScopeKey(guildId))
        if (!keys || keys.size === 0) return Object.freeze([])
        const states: VoiceState[] = []
        for (const key of Array.from(keys)) {
            const state = this.#store.peek(key)
            if (state !== undefined && state.channelId === channelId) states.push(state)
        }
        return Object.freeze(states)
    }

    /** Return every unexpired cached voice connection held by one user in one community or across private calls as a frozen array */
    getUser(guildId: string | null, userId: string): readonly VoiceState[] {
        if (this.#closed) return Object.freeze([])
        const keys = this.#byScope.get(voiceScopeKey(guildId))
        if (!keys || keys.size === 0) return Object.freeze([])
        const states: VoiceState[] = []
        for (const key of Array.from(keys)) {
            const state = this.#store.peek(key)
            if (state !== undefined && state.userId === userId) states.push(state)
        }
        return Object.freeze(states)
    }

    /** Return up to limit unexpired cached voice states in LRU order */
    entries(limit: number): readonly VoiceState[] {
        if (this.#closed) return Object.freeze([])
        return this.#store.entries(limit)
    }

    /** Drop every retained voice state after a malformed or unscoped dispatch while preserving live-touch fences */
    gap(): void {
        if (this.#closed) return
        if (this.trackLiveTouched) this.#liveTouchedAll = true
        this.#syncedGuilds.clear()
        this.#store.clear()
    }

    /** Remove every retained voice state and reset live-touch fences so later snapshot imports can hydrate */
    clear(): void {
        if (this.#closed) return
        this.#syncedGuilds.clear()
        this.#liveTouched.clear()
        this.#liveTouchedScopes.clear()
        this.#liveTouchedChannels.clear()
        this.#liveTouchedAll = false
        this.#store.clear()
    }

    /** Stop expiry timers and release retained voice states on client shutdown */
    close(): void {
        if (this.#closed) return
        this.#closed = true
        this.#syncedGuilds.clear()
        this.#liveTouched.clear()
        this.#liveTouchedScopes.clear()
        this.#liveTouchedChannels.clear()
        this.#liveTouchedAll = false
        this.#store.dispose()
        this.#byScope.clear()
    }

    /** Point-in-time capacity, hit, miss and eviction diagnostics */
    diagnostics(): CacheDiagnostic {
        return this.#store.diagnostics()
    }

    /** Export unexpired voice states with wall-clock expiry timestamps without changing LRU order */
    exportEntries(wallNow = Date.now()): readonly CacheSnapshotEntry<VoiceState>[] {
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

    /** Hydrate voice states from a snapshot, letting live dispatches win unless overwriteExisting is true */
    importEntries(
        entries: readonly CacheSnapshotEntry<VoiceState>[],
        options: { readonly overwriteExisting?: boolean; readonly wallNow?: number } = {},
    ): { readonly imported: number; readonly skipped: number; readonly hydratedGuildIds: ReadonlySet<string> } {
        const hydratedGuildIds = new Set<string>()
        if (this.#closed) return { imported: 0, skipped: entries.length, hydratedGuildIds }
        const overwriteExisting = options.overwriteExisting === true
        const wallNow = options.wallNow ?? Date.now()
        const logicalNow = this.#now()
        let imported = 0
        let skipped = 0
        for (const entry of entries) {
            const state = entry.value
            const scope = voiceScopeKey(state.guildId)
            const key = voiceStateCacheKey(state.guildId, state.connectionId)
            if (
                entry.key !== key ||
                typeof state.channelId !== "string" ||
                state.channelId.length === 0 ||
                parseVoiceStateCacheKey(key) === undefined
            ) {
                skipped++
                continue
            }
            if (!overwriteExisting) {
                if (
                    this.#liveTouchedAll ||
                    this.#liveTouched.has(key) ||
                    this.#liveTouchedScopes.has(scope) ||
                    this.#liveTouchedChannels.has(`${scope}:${state.channelId}`) ||
                    this.#liveTouchedChannels.has(state.channelId)
                ) {
                    skipped++
                    continue
                }
            }
            const resolved = retentionAge(this.settings.maxAgeMs, state, "voiceStates cache", "snapshot")
            if ("error" in resolved) {
                skipped++
                continue
            }
            const logicalExpiresAt = resolveHydratedExpiry(entry.expiresAt, wallNow, logicalNow, resolved.age)
            if (logicalExpiresAt === "expired") {
                skipped++
                continue
            }
            if (this.#store.hydrateEntry(key, state, logicalExpiresAt, overwriteExisting)) {
                imported++
                if (state.guildId !== null) {
                    this.#syncedGuilds.delete(state.guildId)
                    hydratedGuildIds.add(state.guildId)
                }
            } else {
                skipped++
            }
        }
        return { imported, skipped, hydratedGuildIds }
    }

    #deleteScopeEntries(scope: string): void {
        const keys = this.#byScope.get(scope)
        if (!keys || keys.size === 0) return
        for (const key of Array.from(keys)) this.#store.delete(key)
    }

    #storeState(state: VoiceState): boolean {
        const key = voiceStateCacheKey(state.guildId, state.connectionId)
        const resolved = retentionAge(this.settings.maxAgeMs, state, "voiceStates cache", "gateway")
        if (this.#closed) return false
        if ("error" in resolved) {
            if (state.guildId !== null) this.#syncedGuilds.delete(state.guildId)
            this.#store.delete(key)
            this.report(resolved.error)
            return false
        }
        const stored = this.#store.set(key, state, { maxAgeMs: resolved.age })
        if (!stored && state.guildId !== null) this.#syncedGuilds.delete(state.guildId)
        return stored
    }
}
