/*
 * Seeded property and adversarial fuzz tests for cache snapshot export, serialization, validation and hydration
 * across ChannelCache, GuildCache, MessageCache, UserCache and VoiceStateCache.
 * Uses pure synchronous manual clocks and a Mulberry32 PRNG with zero mocks, timers or global mutations, verifying
 * atomic envelope rejection, zero uncaught throws or prototype pollution, exact count conservation, exact byte and
 * entry accounting, recursive deep-freezing, cross-guild/thread collision safety, non-destructive overwriteExisting
 * behavior and the exact forward-LRU completeness biconditional against an independent reference oracle.
 *
 * FLUXERLY_MODEL_SEED / FLUXERLY_FUZZ_SEED sets the unsigned 32-bit base seed, default 1.
 * FLUXERLY_FUZZ_ITERATIONS scales trial counts in verify:deep while keeping unit runs fast when unset
 */
import { describe, expect, test } from "vitest"
import {
    deserializeCacheSnapshot,
    serializeCacheSnapshot,
    type CacheSnapshot,
    type CacheSnapshotEntry,
} from "#sdk/cache-snapshot"
import { ChannelType, isThreadChannel, type GuildChannel } from "#sdk/channels"
import type { VoiceState } from "#sdk/events"
import type { GuildEmoji, GuildSticker } from "#sdk/expressions"
import type { Guild, GuildMember, GuildRole } from "#sdk/guilds"
import type { MessageCore } from "#sdk/messages"
import type { DirectMessageChannel, User } from "#sdk/users"
import {
    bigIntJsonByteLength,
    jsonByteLength,
    resolveHydratedExpiry,
} from "../../../src/internal/bounded-expiry-store.js"
import { MessageCache } from "../../../src/internal/cache.js"
import {
    exportClientSnapshot,
    importClientSnapshotDetailed,
    type ClientSnapshotMetadata,
} from "../../../src/internal/cache-snapshot.js"
import { ChannelCache } from "../../../src/internal/channel-cache.js"
import type { ClientCacheStores } from "../../../src/internal/client/caches.js"
import { GuildCache, type ResourceKind } from "../../../src/internal/guild-cache.js"
import { guildShardId } from "../../../src/internal/sharding.js"
import { UserCache } from "../../../src/internal/user-cache.js"
import { VoiceStateCache, voiceStateCacheKey } from "../../../src/internal/voice-cache.js"

const baseSeed = Number(process.env.FLUXERLY_MODEL_SEED ?? process.env.FLUXERLY_FUZZ_SEED ?? 1) >>> 0

function fuzzIterations(fallback: number, cap: number): number {
    const raw = process.env.FLUXERLY_FUZZ_ITERATIONS
    if (raw === undefined || raw === "") return fallback
    const parsed = Number(raw)
    if (!Number.isSafeInteger(parsed) || parsed < 1)
        throw new Error("FLUXERLY_FUZZ_ITERATIONS must be a positive integer")
    return Math.min(parsed, cap)
}

const adversarialTrials = fuzzIterations(20, 400)
const oracleTrials = fuzzIterations(20, 500)
const roundTripTrials = fuzzIterations(20, 400)

/** Deterministic Mulberry32 PRNG */
function prng(seed: number) {
    let state = seed >>> 0
    const next = () => {
        state = (state + 0x6d2b79f5) >>> 0
        let value = state
        value = Math.imul(value ^ (value >>> 15), value | 1)
        value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
        return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296
    }
    const below = (count: number) => Math.floor(next() * count)
    return {
        next,
        below,
        chance: (probability: number) => next() < probability,
        pick: <T>(items: readonly T[]): T => items[below(items.length)]!,
    }
}

type Rng = ReturnType<typeof prng>

const shard0Guilds = ["100", "104", "108"] as const
const shard1Guilds = [String((1n << 22n) + 100n), String((1n << 22n) + 104n)] as const
const allGuilds = [...shard0Guilds, ...shard1Guilds] as const
const entryCategoryKeys = [
    "messages",
    "guilds",
    "members",
    "roles",
    "channels",
    "users",
    "directMessages",
    "emojis",
    "stickers",
    "voiceStates",
] as const
const guildResourceKinds: readonly ResourceKind[] = ["guilds", "members", "roles", "emojis", "stickers"]

function makeMessage(channelId: string, id: string, tag: string, guildId?: string): MessageCore {
    return Object.freeze({
        id,
        channelId,
        ...(guildId === undefined ? {} : { guildId }),
        content: `msg-${tag}`,
        author: Object.freeze({ id: "50", username: "author", isBot: false }),
    }) as MessageCore
}

function makeGuild(id: string, tag: string): Guild {
    return Object.freeze({
        id,
        name: `guild-${id}-${tag}`,
        icon: null,
        banner: null,
        splash: null,
        ownerId: "1",
        features: Object.freeze([]),
    }) as unknown as Guild
}

function makeMember(guildId: string, userId: string, tag: string): GuildMember {
    return Object.freeze({
        guildId,
        userId,
        roleIds: Object.freeze([`role-${tag}`]),
        nick: null,
    }) as unknown as GuildMember
}

function makeRole(guildId: string, id: string, position: number, permissions: bigint, pad = ""): GuildRole {
    return Object.freeze({
        id,
        guildId,
        name: `r-${id}${pad}`,
        color: position % 256,
        position,
        permissions,
        hoist: false,
        mentionable: false,
    }) as unknown as GuildRole
}

function makeEmoji(guildId: string, id: string, tag: string): GuildEmoji {
    return Object.freeze({ id, guildId, name: `e_${tag}` }) as unknown as GuildEmoji
}

function makeSticker(guildId: string, id: string, tag: string): GuildSticker {
    return Object.freeze({ id, guildId, name: `s_${tag}` }) as unknown as GuildSticker
}

function makeChannel(guildId: string, id: string, tag: string, allow = 1n, deny = 0n, pad = ""): GuildChannel {
    return Object.freeze({
        id,
        guildId,
        type: ChannelType.Text,
        name: `ch-${id}-${tag}${pad}`,
        permissionOverwrites: Object.freeze([Object.freeze({ id: "50", type: "role" as const, allow, deny })]),
    }) as unknown as GuildChannel
}

function makeForum(guildId: string, id: string, tag: string): GuildChannel {
    return Object.freeze({
        id,
        guildId,
        type: ChannelType.Forum,
        name: `forum-${id}-${tag}`,
        availableTags: Object.freeze([
            Object.freeze({ id: `t-${id}`, name: "tag", moderated: false, emojiId: null, emojiName: null }),
        ]),
    }) as unknown as GuildChannel
}

function makeThread(guildId: string, id: string, parentId: string, tag: string, privateThread = false): GuildChannel {
    return Object.freeze({
        id,
        guildId,
        type: privateThread ? ChannelType.PrivateThread : ChannelType.PublicThread,
        parentId,
        ownerId: "50",
        name: `th-${id}-${tag}`,
        archived: false,
        locked: false,
        autoArchiveMinutes: 1440,
        archiveTimestamp: "2026-01-01T00:00:00.000Z",
        createdAt: "2026-01-01T00:00:00.000Z",
        ...(privateThread ? { invitable: true } : {}),
        appliedTagIds: Object.freeze([`t-${parentId}`]),
    }) as unknown as GuildChannel
}

function makeUser(id: string, tag: string): User {
    return Object.freeze({
        id,
        username: `u-${id}-${tag}`,
        discriminator: "0001",
        displayName: null,
        avatar: null,
        avatarColor: null,
        isBot: false,
        isSystem: false,
        flags: 0,
    })
}

function makeDm(id: string, tag: string): DirectMessageChannel {
    return Object.freeze({
        id,
        type: "dm",
        recipients: Object.freeze([makeUser("90", tag)]),
        name: null,
        icon: null,
        ownerId: null,
        nicknames: Object.freeze({}),
        lastMessageId: null,
    })
}

function makeVoiceState(guildId: string, connectionId: string, channelId: string | null, userId = "300"): VoiceState {
    return Object.freeze({
        guildId,
        channelId,
        userId,
        connectionId,
        isMuted: false,
        isDeafened: false,
        isSelfMuted: false,
        isSelfDeafened: false,
        isMobile: false,
        isSuppressed: false,
        requestToSpeakTimestamp: null,
        isSelfVideoOn: false,
        isSelfStreaming: false,
        isE2eeCapable: false,
        isPeerToPeer: false,
        isFluxerVoice: false,
        viewerStreamKeys: Object.freeze([]),
    })
}

function assertDeepFrozen(value: unknown, context: string, seen = new WeakSet<object>()): void {
    if (typeof value !== "object" || value === null || seen.has(value)) return
    seen.add(value)
    expect(Object.isFrozen(value), `${context}: object must be frozen`).toBe(true)
    if (Array.isArray(value)) {
        for (const item of value) assertDeepFrozen(item, context, seen)
    } else {
        for (const item of Object.values(value as Record<string, unknown>)) assertDeepFrozen(item, context, seen)
    }
}

function assertCleanPrototype(context: string): void {
    expect(Object.keys(Object.prototype), `${context}: Object.prototype keys polluted`).toEqual([])
    const probe = {} as Record<string, unknown>
    expect(probe.polluted, `${context}: Object.prototype.polluted`).toBeUndefined()
    expect(probe.isAdmin, `${context}: Object.prototype.isAdmin`).toBeUndefined()
}

function assertStoreAccounting(stores: ClientCacheStores<MessageCore>, context: string): void {
    if (stores.cache) {
        const diag = stores.cache.diagnostics()
        const retained = stores.cache.entries(10_000)
        expect(diag.retainedEntries, `${context} messages count`).toBe(retained.length)
        if (diag.maxEntries !== null)
            expect(diag.retainedEntries, `${context} messages cap`).toBeLessThanOrEqual(diag.maxEntries)
        const exact = retained.reduce((sum, item) => sum + jsonByteLength(item), 0)
        expect(diag.accountedBytes, `${context} messages bytes`).toBe(exact)
        if (diag.maxBytes !== null)
            expect(diag.accountedBytes, `${context} messages maxBytes`).toBeLessThanOrEqual(diag.maxBytes)
        for (const item of retained) assertDeepFrozen(item, `${context} messages`)
    }
    if (stores.resources) {
        for (const kind of guildResourceKinds) {
            const diag = stores.resources.diagnostics(kind)
            const retained = stores.resources.entries(kind, 10_000)
            expect(diag.retainedEntries, `${context} ${kind} count`).toBe(retained.length)
            if (diag.maxEntries !== null)
                expect(diag.retainedEntries, `${context} ${kind} cap`).toBeLessThanOrEqual(diag.maxEntries)
            const exact = retained.reduce((sum, item) => sum + bigIntJsonByteLength(item), 0)
            expect(diag.accountedBytes, `${context} ${kind} bytes`).toBe(exact)
            if (diag.maxBytes !== null)
                expect(diag.accountedBytes, `${context} ${kind} maxBytes`).toBeLessThanOrEqual(diag.maxBytes)
            for (const item of retained) assertDeepFrozen(item, `${context} ${kind}`)
        }
    }
    if (stores.channelCache) {
        const diag = stores.channelCache.diagnostics()
        const retained = stores.channelCache.entries(10_000)
        expect(diag.retainedEntries, `${context} channels count`).toBe(retained.length)
        if (diag.maxEntries !== null)
            expect(diag.retainedEntries, `${context} channels cap`).toBeLessThanOrEqual(diag.maxEntries)
        const exact = retained.reduce((sum, item) => sum + bigIntJsonByteLength(item), 0)
        expect(diag.accountedBytes, `${context} channels bytes`).toBe(exact)
        if (diag.maxBytes !== null)
            expect(diag.accountedBytes, `${context} channels maxBytes`).toBeLessThanOrEqual(diag.maxBytes)
        for (const item of retained) assertDeepFrozen(item, `${context} channels`)
    }
    for (const kind of ["users", "directMessages"] as const) {
        const diag = stores.userCache.diagnostics(kind)
        const retained = stores.userCache.entries(kind, 10_000)
        expect(diag.retainedEntries, `${context} ${kind} count`).toBe(retained.length)
        if (diag.maxEntries !== null)
            expect(diag.retainedEntries, `${context} ${kind} cap`).toBeLessThanOrEqual(diag.maxEntries)
        const exact = retained.reduce((sum, item) => sum + jsonByteLength(item), 0)
        expect(diag.accountedBytes, `${context} ${kind} bytes`).toBe(exact)
        if (diag.maxBytes !== null)
            expect(diag.accountedBytes, `${context} ${kind} maxBytes`).toBeLessThanOrEqual(diag.maxBytes)
        for (const item of retained) assertDeepFrozen(item, `${context} ${kind}`)
    }
    if (stores.voiceStates) {
        const diag = stores.voiceStates.diagnostics()
        const retained = stores.voiceStates.entries(10_000)
        expect(diag.retainedEntries, `${context} voiceStates count`).toBe(retained.length)
        if (diag.maxEntries !== null)
            expect(diag.retainedEntries, `${context} voiceStates cap`).toBeLessThanOrEqual(diag.maxEntries)
        const exact = retained.reduce((sum, item) => sum + jsonByteLength(item), 0)
        expect(diag.accountedBytes, `${context} voiceStates bytes`).toBe(exact)
        if (diag.maxBytes !== null)
            expect(diag.accountedBytes, `${context} voiceStates maxBytes`).toBeLessThanOrEqual(diag.maxBytes)
        for (const item of retained) assertDeepFrozen(item, `${context} voiceStates`)
    }
}

function countRawSnapshotItems(entries: Record<string, unknown>): number {
    let total = 0
    for (const key of entryCategoryKeys) {
        const list = entries[key]
        if (list === undefined) continue
        total += Array.isArray(list) ? list.length : 1
    }
    return total
}

function makeAdversarialChannelEntry(rng: Rng, wallNow: number, seq: number): unknown {
    const guildId = rng.pick(allGuilds)
    const id = `c-${rng.below(8)}`
    const expiresAt = rng.chance(0.15)
        ? wallNow - 50
        : rng.chance(0.1)
          ? Number.NaN
          : rng.chance(0.4)
            ? wallNow + 500
            : null
    const kind = rng.below(12)
    if (kind === 0) return { key: id, value: makeChannel(guildId, id, `s${seq}`, BigInt(seq), 0n), expiresAt }
    if (kind === 1) return { key: id, value: makeForum(guildId, id, `f${seq}`), expiresAt }
    if (kind === 2)
        return { key: id, value: makeThread(guildId, id, `p-${rng.below(3)}`, `t${seq}`, rng.chance(0.5)), expiresAt }
    if (kind === 3) {
        // Mismatched key !== value.id
        return { key: `c-${(rng.below(7) + 1) % 8}`, value: makeChannel(guildId, id, `mis${seq}`), expiresAt }
    }
    if (kind === 4) {
        // Malformed permissionOverwrites (negative or > uint64 bigint or wrong type)
        return {
            key: id,
            value: {
                id,
                guildId,
                type: ChannelType.Text,
                name: "bad-ow",
                permissionOverwrites: [{ id: "50", type: "role", allow: -1n, deny: 0n }],
            },
            expiresAt,
        }
    }
    if (kind === 5) {
        // Malformed forum availableTags
        return {
            key: id,
            value: {
                id,
                guildId,
                type: ChannelType.Forum,
                name: "bad-tags",
                availableTags: [{ id: "t1", name: "x", moderated: "nope", emojiId: null, emojiName: null }],
            },
            expiresAt,
        }
    }
    if (kind === 6) {
        // Malformed thread missing required fields or invalid timestamp
        return {
            key: id,
            value: {
                id,
                guildId,
                type: ChannelType.PublicThread,
                parentId: "p-1",
                ownerId: "50",
                name: "bad-thread",
                archived: false,
                locked: false,
                autoArchiveMinutes: 60.5,
                archiveTimestamp: "not-a-timestamp",
                createdAt: "2026-01-01T00:00:00.000Z",
            },
            expiresAt,
        }
    }
    if (kind === 7) {
        // Malformed private thread missing invitable
        return {
            key: id,
            value: {
                id,
                guildId,
                type: ChannelType.PrivateThread,
                parentId: "p-1",
                ownerId: "50",
                name: "bad-priv",
                archived: false,
                locked: false,
                autoArchiveMinutes: 60,
                archiveTimestamp: "2026-01-01T00:00:00.000Z",
                createdAt: "2026-01-01T00:00:00.000Z",
            },
            expiresAt,
        }
    }
    if (kind === 8) {
        // Malformed appliedTagIds
        return {
            key: id,
            value: {
                id,
                guildId,
                type: ChannelType.PublicThread,
                parentId: "p-1",
                ownerId: "50",
                name: "bad-applied",
                archived: false,
                locked: false,
                autoArchiveMinutes: 60,
                archiveTimestamp: "2026-01-01T00:00:00.000Z",
                createdAt: "2026-01-01T00:00:00.000Z",
                appliedTagIds: ["ok", ""],
            },
            expiresAt,
        }
    }
    if (kind === 9) {
        // Prototype pollution keys parsed cleanly from JSON
        return JSON.parse(
            `{"key":${JSON.stringify(id)},"expiresAt":null,"__proto__":{"polluted":true},"value":{"id":${JSON.stringify(id)},"guildId":${JSON.stringify(guildId)},"type":0,"name":"proto","__proto__":{"isAdmin":true}}}`,
        )
    }
    if (kind === 10) return { key: id, value: { id, guildId, type: "bogus" }, expiresAt }
    return rng.pick([null, 42, "not-an-entry", { key: "", value: makeChannel(guildId, id, "empty-key"), expiresAt }])
}

function makeAdversarialRoleEntry(rng: Rng, wallNow: number, seq: number): unknown {
    const guildId = rng.pick(allGuilds)
    const id = `r-${rng.below(6)}`
    const key = `${guildId}:${id}`
    const expiresAt = rng.chance(0.15) ? wallNow - 10 : rng.chance(0.4) ? wallNow + 500 : null
    const kind = rng.below(6)
    if (kind < 3) return { key, value: makeRole(guildId, id, seq % 10, BigInt(seq)), expiresAt }
    if (kind === 3) return { key: `${guildId}:wrong`, value: makeRole(guildId, id, 1, 8n), expiresAt }
    if (kind === 4) {
        return {
            key,
            value: {
                id,
                guildId,
                name: "bad-perm",
                color: 0,
                position: 1,
                permissions: -5n,
                hoist: false,
                mentionable: false,
            },
            expiresAt,
        }
    }
    return rng.pick([null, { key, value: { id, guildId, name: 123 }, expiresAt }])
}

/**
 * Independent forward-LRU reference oracle for ChannelCache.importEntries, derived directly from the snapshot
 * completeness contract rather than invoking production helper internals
 */
function oracleChannelImport(input: {
    readonly liveEntries: ReadonlyMap<string, { readonly channel: GuildChannel; readonly expiresAt: number | null }>
    readonly liveCompleteGuilds: ReadonlySet<string>
    readonly liveTouched: ReadonlySet<string>
    readonly liveTouchedGuilds: ReadonlySet<string>
    readonly liveTouchedCompleteGuilds: ReadonlySet<string>
    readonly snapshotEntries: readonly CacheSnapshotEntry<GuildChannel>[]
    readonly completeGuildIds: readonly string[]
    readonly overwriteExisting: boolean
    readonly maxEntries: number
    readonly maxBytes: number
    readonly maxAgeMs: number | null
    readonly logicalNow: number
    readonly commitNow: number
    readonly wallNow: number
}) {
    const store = new Map<
        string,
        { readonly channel: GuildChannel; readonly bytes: number; readonly expiresAt: number | null }
    >()
    const completeGuilds = new Set(input.liveCompleteGuilds)
    const purge = (now: number) => {
        for (const [key, item] of [...store.entries()]) {
            if (item.expiresAt !== null && item.expiresAt <= now) {
                store.delete(key)
                if (!isThreadChannel(item.channel)) completeGuilds.delete(item.channel.guildId)
            }
        }
    }
    for (const [key, item] of input.liveEntries) {
        store.set(key, { channel: item.channel, bytes: bigIntJsonByteLength(item.channel), expiresAt: item.expiresAt })
    }
    purge(input.logicalNow)

    // 1. Detect snapshot-internal ID conflicts (cross-guild or thread/non-thread)
    const guildConflict = new Set<string>()
    const seen = new Map<string, { readonly guildId: string; readonly isNonThread: boolean }>()
    const conflictingIds = new Set<string>()
    for (const entry of input.snapshotEntries) {
        const ch = entry.value
        const isNonThread = !isThreadChannel(ch)
        if (conflictingIds.has(ch.id)) {
            guildConflict.add(ch.guildId)
            continue
        }
        const prev = seen.get(ch.id)
        if (prev === undefined) seen.set(ch.id, { guildId: ch.guildId, isNonThread })
        else if (prev.guildId !== ch.guildId || prev.isNonThread !== isNonThread) {
            conflictingIds.add(ch.id)
            guildConflict.add(prev.guildId)
            guildConflict.add(ch.guildId)
        }
    }

    const isLiveCollision = (ch: GuildChannel) => {
        const live = store.get(ch.id)?.channel
        return live !== undefined && (live.guildId !== ch.guildId || isThreadChannel(live) !== isThreadChannel(ch))
    }

    // 2. Prevalidate at logicalNow, then re-validate at commitNow
    let skipped = 0
    const prevalidated: {
        readonly channel: GuildChannel
        readonly isNonThread: boolean
        readonly bytes: number
        readonly logicalExpiresAt: number | null
    }[] = []
    for (const entry of input.snapshotEntries) {
        const ch = entry.value
        const isNonThread = !isThreadChannel(ch)
        const liveCol = isLiveCollision(ch)
        const liveBlocked =
            !input.overwriteExisting && (input.liveTouched.has(ch.id) || input.liveTouchedGuilds.has(ch.guildId))
        if (entry.key !== ch.id || conflictingIds.has(ch.id) || liveCol || liveBlocked) {
            skipped++
            if (isNonThread || conflictingIds.has(ch.id) || liveCol) guildConflict.add(ch.guildId)
            continue
        }
        const logicalExpiresAt = resolveHydratedExpiry(entry.expiresAt, input.wallNow, input.logicalNow, input.maxAgeMs)
        const bytes =
            logicalExpiresAt === "expired" || (logicalExpiresAt !== null && logicalExpiresAt <= input.logicalNow)
                ? Number.POSITIVE_INFINITY
                : bigIntJsonByteLength(ch)
        if (logicalExpiresAt === "expired" || bytes > input.maxBytes) {
            skipped++
            if (isNonThread) guildConflict.add(ch.guildId)
            continue
        }
        prevalidated.push({ channel: ch, isNonThread, bytes, logicalExpiresAt })
    }

    purge(input.commitNow)
    const prepared: typeof prevalidated = []
    const validNonThreadByGuild = new Map<string, Map<string, number>>()
    for (const item of prevalidated) {
        if (
            (item.logicalExpiresAt !== null && item.logicalExpiresAt <= input.commitNow) ||
            isLiveCollision(item.channel)
        ) {
            skipped++
            if (item.isNonThread || isLiveCollision(item.channel)) guildConflict.add(item.channel.guildId)
            continue
        }
        prepared.push(item)
        if (item.isNonThread) {
            let map = validNonThreadByGuild.get(item.channel.guildId)
            if (!map) validNonThreadByGuild.set(item.channel.guildId, (map = new Map()))
            map.set(item.channel.id, Math.max(map.get(item.channel.id) ?? 0, item.bytes))
        }
    }

    // 3. Forward-LRU fixed point for overwriteExisting replacement guilds
    const completeSet = new Set(input.completeGuildIds)
    const guildsToReplace = new Set<string>()
    const overflowGuilds = new Set<string>()
    if (input.overwriteExisting && completeSet.size > 0) {
        for (const guildId of completeSet) {
            if (guildConflict.has(guildId)) continue
            const map = validNonThreadByGuild.get(guildId)
            if (!map || map.size === 0) continue
            const totalBytes = [...map.values()].reduce((sum, b) => sum + b, 0)
            if (map.size > input.maxEntries || totalBytes > input.maxBytes) {
                overflowGuilds.add(guildId)
                guildConflict.add(guildId)
            } else {
                guildsToReplace.add(guildId)
            }
        }
        const lastIndex = new Map<string, number>()
        prepared.forEach((item, index) => {
            if (item.isNonThread) lastIndex.set(item.channel.id, index)
        })
        while (guildsToReplace.size > 0) {
            const sim = new Map<
                string,
                { readonly guildId: string; readonly isNonThread: boolean; readonly bytes: number }
            >()
            let simBytes = 0
            for (const item of prepared) {
                if (item.isNonThread && overflowGuilds.has(item.channel.guildId)) continue
                const existing = sim.get(item.channel.id)
                if (existing) {
                    sim.delete(item.channel.id)
                    simBytes -= existing.bytes
                }
                while (sim.size >= input.maxEntries || simBytes > input.maxBytes - item.bytes) {
                    const oldest = sim.entries().next().value
                    if (!oldest) break
                    sim.delete(oldest[0])
                    simBytes -= oldest[1].bytes
                }
                sim.set(item.channel.id, {
                    guildId: item.channel.guildId,
                    isNonThread: item.isNonThread,
                    bytes: item.bytes,
                })
                simBytes += item.bytes
            }
            let victim: string | undefined
            let earliest = Number.POSITIVE_INFINITY
            for (const guildId of guildsToReplace) {
                let guildEarliest = Number.POSITIVE_INFINITY
                for (const id of validNonThreadByGuild.get(guildId)!.keys()) {
                    const kept = sim.get(id)
                    if (kept && kept.guildId === guildId && kept.isNonThread) continue
                    guildEarliest = Math.min(guildEarliest, lastIndex.get(id) ?? Number.POSITIVE_INFINITY)
                }
                if (guildEarliest < earliest) {
                    earliest = guildEarliest
                    victim = guildId
                }
            }
            if (victim === undefined) break
            guildsToReplace.delete(victim)
            overflowGuilds.add(victim)
            guildConflict.add(victim)
        }
        for (const [key, item] of [...store.entries()]) {
            if (!isThreadChannel(item.channel) && guildsToReplace.has(item.channel.guildId)) store.delete(key)
        }
        for (const guildId of guildsToReplace) completeGuilds.delete(guildId)
    }

    // 4. Commit surviving entries with LRU eviction
    let imported = 0
    const importedNonThreadsByGuild = new Map<string, Map<string, GuildChannel>>()
    let storeBytes = [...store.values()].reduce((sum, item) => sum + item.bytes, 0)
    for (const item of prepared) {
        if (item.isNonThread && overflowGuilds.has(item.channel.guildId)) {
            skipped++
            continue
        }
        const existing = store.get(item.channel.id)
        if (
            !input.overwriteExisting &&
            existing !== undefined &&
            (existing.expiresAt === null || existing.expiresAt > input.commitNow)
        ) {
            skipped++
            if (item.isNonThread) guildConflict.add(item.channel.guildId)
            continue
        }
        if (existing !== undefined) {
            store.delete(item.channel.id)
            storeBytes -= existing.bytes
            if (!isThreadChannel(existing.channel)) completeGuilds.delete(existing.channel.guildId)
        }
        while (store.size >= input.maxEntries || storeBytes > input.maxBytes - item.bytes) {
            const oldest = store.entries().next().value!
            store.delete(oldest[0])
            storeBytes -= oldest[1].bytes
            if (!isThreadChannel(oldest[1].channel)) completeGuilds.delete(oldest[1].channel.guildId)
        }
        const remaining =
            item.logicalExpiresAt === null ? null : Math.max(1, Math.ceil(item.logicalExpiresAt - input.commitNow))
        store.set(item.channel.id, {
            channel: item.channel,
            bytes: item.bytes,
            expiresAt: remaining === null ? null : input.commitNow + remaining,
        })
        storeBytes += item.bytes
        imported++
        if (item.isNonThread) {
            completeGuilds.delete(item.channel.guildId)
            let bucket = importedNonThreadsByGuild.get(item.channel.guildId)
            if (!bucket) importedNonThreadsByGuild.set(item.channel.guildId, (bucket = new Map()))
            bucket.set(item.channel.id, item.channel)
        }
    }

    // 5. Restore completeness for qualifying guilds
    const retainedCountByGuild = new Map<string, number>()
    for (const item of store.values()) {
        if (!isThreadChannel(item.channel)) {
            retainedCountByGuild.set(item.channel.guildId, (retainedCountByGuild.get(item.channel.guildId) ?? 0) + 1)
        }
    }
    for (const guildId of completeSet) {
        if (guildConflict.has(guildId)) continue
        if (
            !input.overwriteExisting &&
            (input.liveTouchedGuilds.has(guildId) || input.liveTouchedCompleteGuilds.has(guildId))
        )
            continue
        const exported = importedNonThreadsByGuild.get(guildId)
        if (
            exported !== undefined &&
            exported.size > 0 &&
            [...exported.values()].every((ch) => store.get(ch.id)?.channel === ch) &&
            retainedCountByGuild.get(guildId) === exported.size
        ) {
            completeGuilds.add(guildId)
        }
    }

    return { imported, skipped, store, completeGuilds, guildsToReplace, overflowGuilds }
}

/** Independent forward-LRU reference oracle for GuildCache roles importEntries */
function oracleRolesImport(input: {
    readonly liveEntries: ReadonlyMap<string, { readonly role: GuildRole; readonly expiresAt: number | null }>
    readonly liveCompleteRoles: ReadonlySet<string>
    readonly liveTouchedRoles: ReadonlySet<string>
    readonly liveTouchedRoleGuilds: ReadonlySet<string>
    readonly snapshotEntries: readonly CacheSnapshotEntry<GuildRole>[]
    readonly completeRoleGuildIds: readonly string[]
    readonly overwriteExisting: boolean
    readonly maxEntries: number
    readonly maxBytes: number
    readonly maxAgeMs: number | null
    readonly logicalNow: number
    readonly commitNow: number
    readonly wallNow: number
}) {
    const store = new Map<
        string,
        { readonly role: GuildRole; readonly bytes: number; readonly expiresAt: number | null }
    >()
    const completeRoles = new Set(input.liveCompleteRoles)
    const purge = (now: number) => {
        for (const [key, item] of [...store.entries()]) {
            if (item.expiresAt !== null && item.expiresAt <= now) {
                store.delete(key)
                completeRoles.delete(item.role.guildId)
            }
        }
    }
    for (const [key, item] of input.liveEntries) {
        store.set(key, { role: item.role, bytes: bigIntJsonByteLength(item.role), expiresAt: item.expiresAt })
    }
    purge(input.logicalNow)

    const roleGuildConflict = new Set<string>()
    let skipped = 0
    const prevalidated: {
        readonly entryKey: string
        readonly role: GuildRole
        readonly bytes: number
        readonly logicalExpiresAt: number | null
    }[] = []
    for (const entry of input.snapshotEntries) {
        const role = entry.value
        const entryKey = `${role.guildId}:${role.id}`
        const liveBlocked =
            !input.overwriteExisting &&
            (input.liveTouchedRoles.has(entryKey) || input.liveTouchedRoleGuilds.has(role.guildId))
        if (entry.key !== entryKey || liveBlocked) {
            skipped++
            roleGuildConflict.add(role.guildId)
            continue
        }
        const logicalExpiresAt = resolveHydratedExpiry(entry.expiresAt, input.wallNow, input.logicalNow, input.maxAgeMs)
        const bytes =
            logicalExpiresAt === "expired" || (logicalExpiresAt !== null && logicalExpiresAt <= input.logicalNow)
                ? Number.POSITIVE_INFINITY
                : bigIntJsonByteLength(role)
        if (logicalExpiresAt === "expired" || bytes > input.maxBytes) {
            skipped++
            roleGuildConflict.add(role.guildId)
            continue
        }
        prevalidated.push({ entryKey, role, bytes, logicalExpiresAt })
    }

    const prepared: typeof prevalidated = []
    const validByGuild = new Map<string, Map<string, number>>()
    for (const item of prevalidated) {
        if (item.logicalExpiresAt !== null && item.logicalExpiresAt <= input.commitNow) {
            skipped++
            roleGuildConflict.add(item.role.guildId)
            continue
        }
        prepared.push(item)
        let map = validByGuild.get(item.role.guildId)
        if (!map) validByGuild.set(item.role.guildId, (map = new Map()))
        map.set(item.entryKey, Math.max(map.get(item.entryKey) ?? 0, item.bytes))
    }

    const completeSet = new Set(input.completeRoleGuildIds)
    const guildsToReplace = new Set<string>()
    const overflowGuilds = new Set<string>()
    if (input.overwriteExisting && completeSet.size > 0) {
        for (const guildId of completeSet) {
            if (roleGuildConflict.has(guildId)) continue
            const map = validByGuild.get(guildId)
            if (!map || map.size === 0) continue
            const totalBytes = [...map.values()].reduce((sum, b) => sum + b, 0)
            if (map.size > input.maxEntries || totalBytes > input.maxBytes) {
                overflowGuilds.add(guildId)
                roleGuildConflict.add(guildId)
            } else {
                guildsToReplace.add(guildId)
            }
        }
        const lastIndex = new Map<string, number>()
        prepared.forEach((item, index) => lastIndex.set(item.entryKey, index))
        while (guildsToReplace.size > 0) {
            const sim = new Map<string, number>()
            let simBytes = 0
            for (const item of prepared) {
                if (overflowGuilds.has(item.role.guildId)) continue
                const existingBytes = sim.get(item.entryKey)
                if (existingBytes !== undefined) {
                    sim.delete(item.entryKey)
                    simBytes -= existingBytes
                }
                while (sim.size >= input.maxEntries || simBytes > input.maxBytes - item.bytes) {
                    const oldest = sim.entries().next().value
                    if (!oldest) break
                    sim.delete(oldest[0])
                    simBytes -= oldest[1]
                }
                sim.set(item.entryKey, item.bytes)
                simBytes += item.bytes
            }
            let victim: string | undefined
            let earliest = Number.POSITIVE_INFINITY
            for (const guildId of guildsToReplace) {
                let guildEarliest = Number.POSITIVE_INFINITY
                for (const key of validByGuild.get(guildId)!.keys()) {
                    if (sim.has(key)) continue
                    guildEarliest = Math.min(guildEarliest, lastIndex.get(key) ?? Number.POSITIVE_INFINITY)
                }
                if (guildEarliest < earliest) {
                    earliest = guildEarliest
                    victim = guildId
                }
            }
            if (victim === undefined) break
            guildsToReplace.delete(victim)
            overflowGuilds.add(victim)
            roleGuildConflict.add(victim)
        }
        for (const [key, item] of [...store.entries()]) {
            if (guildsToReplace.has(item.role.guildId)) store.delete(key)
        }
        for (const guildId of guildsToReplace) completeRoles.delete(guildId)
    }

    let imported = 0
    const importedByGuild = new Map<string, Map<string, GuildRole>>()
    purge(input.commitNow)
    let storeBytes = [...store.values()].reduce((sum, item) => sum + item.bytes, 0)
    for (const item of prepared) {
        if (overflowGuilds.has(item.role.guildId)) {
            skipped++
            continue
        }
        const existing = store.get(item.entryKey)
        if (
            !input.overwriteExisting &&
            existing !== undefined &&
            (existing.expiresAt === null || existing.expiresAt > input.commitNow)
        ) {
            skipped++
            roleGuildConflict.add(item.role.guildId)
            continue
        }
        if (existing !== undefined) {
            store.delete(item.entryKey)
            storeBytes -= existing.bytes
        }
        while (store.size >= input.maxEntries || storeBytes > input.maxBytes - item.bytes) {
            const oldest = store.entries().next().value!
            store.delete(oldest[0])
            storeBytes -= oldest[1].bytes
            completeRoles.delete(oldest[1].role.guildId)
        }
        const remaining =
            item.logicalExpiresAt === null ? null : Math.max(1, Math.ceil(item.logicalExpiresAt - input.commitNow))
        store.set(item.entryKey, {
            role: item.role,
            bytes: item.bytes,
            expiresAt: remaining === null ? null : input.commitNow + remaining,
        })
        storeBytes += item.bytes
        imported++
        completeRoles.delete(item.role.guildId)
        let bucket = importedByGuild.get(item.role.guildId)
        if (!bucket) importedByGuild.set(item.role.guildId, (bucket = new Map()))
        bucket.set(item.role.id, item.role)
    }

    const retainedCountByGuild = new Map<string, number>()
    for (const item of store.values()) {
        retainedCountByGuild.set(item.role.guildId, (retainedCountByGuild.get(item.role.guildId) ?? 0) + 1)
    }
    for (const guildId of completeSet) {
        if (roleGuildConflict.has(guildId)) continue
        if (!input.overwriteExisting && input.liveTouchedRoleGuilds.has(guildId)) continue
        const exported = importedByGuild.get(guildId)
        if (
            exported !== undefined &&
            exported.size > 0 &&
            [...exported.values()].every((role) => store.get(`${guildId}:${role.id}`)?.role === role) &&
            retainedCountByGuild.get(guildId) === exported.size
        ) {
            completeRoles.add(guildId)
        }
    }

    return { imported, skipped, store, completeRoles, guildsToReplace, overflowGuilds }
}

describe("cache snapshot seeded property and adversarial fuzzing", () => {
    test("adversarial envelopes, malformed entries, collisions, mid-import callbacks and sharding preserve all snapshot invariants", () => {
        for (let trial = 0; trial < adversarialTrials; trial++) {
            const seed = (baseSeed + trial * 193) >>> 0
            const rng = prng(seed)
            const context = `adversarial seed=${seed} trial=${trial}`
            let logicalNow = 10_000
            const wallNow = 1_750_000_000_000
            const maxEntries = 2 + rng.below(7)
            const maxBytes = 600 + rng.below(2_400)
            const totalShards = rng.chance(0.5) ? 2 : 1
            const shardIds = [0] as const
            const overwriteExisting = rng.chance(0.5)
            const callbackMode = rng.below(10) // 0: advance clock mid-import, 1: close channel cache mid-import, else fixed/null
            let channelCacheRef: ChannelCache | undefined
            let callbackCalls = 0
            const channelMaxAge =
                callbackMode === 0
                    ? () => {
                          if (++callbackCalls === 2) logicalNow += 300
                          return 400
                      }
                    : callbackMode === 1
                      ? () => {
                            if (++callbackCalls === 2) channelCacheRef?.close()
                            return 400
                        }
                      : rng.chance(0.5)
                        ? 400
                        : null

            const stores: ClientCacheStores<MessageCore> = {
                cache: new MessageCache<MessageCore>(
                    { maxEntries, maxBytes, maxAgeMs: rng.chance(0.5) ? 400 : null },
                    () => undefined,
                    () => logicalNow,
                ),
                resources: new GuildCache(
                    {
                        guilds: { maxEntries, maxBytes, maxAgeMs: 400 },
                        members: { maxEntries, maxBytes, maxAgeMs: 400 },
                        roles: { maxEntries, maxBytes, maxAgeMs: 400 },
                        emojis: { maxEntries, maxBytes, maxAgeMs: 400 },
                        stickers: { maxEntries, maxBytes, maxAgeMs: 400 },
                    },
                    () => logicalNow,
                ),
                channelCache: new ChannelCache({ maxEntries, maxBytes, maxAgeMs: channelMaxAge }, () => logicalNow),
                userCache: new UserCache(
                    {
                        users: { maxEntries, maxBytes, maxAgeMs: 400 },
                        directMessages: { maxEntries, maxBytes, maxAgeMs: 400 },
                    },
                    () => logicalNow,
                ),
                voiceStates: new VoiceStateCache({ maxEntries, maxBytes, maxAgeMs: 400 }, () => logicalNow),
            }
            channelCacheRef = stores.channelCache

            // Seed randomized live pre-existing state
            const liveChannelSnapshot = new Map<
                string,
                { readonly ref: GuildChannel; readonly guildId: string; readonly isThread: boolean }
            >()
            const liveGuildCount = 1 + rng.below(2)
            for (let g = 0; g < liveGuildCount; g++) {
                const guildId = shard0Guilds[g]!
                const liveChannels = Array.from({ length: 1 + rng.below(2) }, (_, idx) =>
                    makeChannel(guildId, `c-${g * 3 + idx}`, `live-${trial}`, 1n, 0n),
                )
                if (rng.chance(0.6)) {
                    const guard = stores.channelCache!.begin({ guildId, replace: true })
                    stores.channelCache!.complete(guard, liveChannels)
                    stores.channelCache!.end(guard, false)
                } else {
                    for (const ch of liveChannels) stores.channelCache!.event("guildChannelCreate", ch)
                }
                if (rng.chance(0.4)) {
                    const liveThread = makeThread(guildId, `c-${6 + g}`, liveChannels[0]!.id, `live-th-${trial}`)
                    stores.channelCache!.event("threadCreate", liveThread)
                }
                const liveRoles = Array.from({ length: 1 + rng.below(2) }, (_, idx) =>
                    makeRole(guildId, `r-${idx}`, idx, BigInt(idx + 1)),
                )
                const roleGuard = stores.resources!.begin({ selection: { kind: "roles", guildId }, replace: true })
                stores.resources!.complete(roleGuard, liveRoles)
                stores.resources!.end(roleGuard, false)
            }
            stores.cache!.observe(makeMessage("c-0", "m-0", `live-${trial}`, shard0Guilds[0]))
            stores.userCache.complete(stores.userCache.begin("users", { id: "u-0" }), [
                makeUser("u-0", `live-${trial}`),
            ])
            stores.voiceStates!.upsert(makeVoiceState(shard0Guilds[0], "conn-0", "c-0"))

            // Reset callback counter so mid-import callback fires during import, not setup
            callbackCalls = 0
            for (const ch of stores.channelCache!.entries(100)) {
                liveChannelSnapshot.set(ch.id, { ref: ch, guildId: ch.guildId, isThread: isThreadChannel(ch) })
            }

            const baseMeta: ClientSnapshotMetadata = {
                totalShards,
                shardIds,
                messageFields: null,
                clientFingerprint: "a".repeat(32),
                closingOrClosed: () => false,
                wallNow: () => wallNow,
            }
            const beforeExport = serializeCacheSnapshot(exportClientSnapshot(stores, baseMeta))

            if (rng.chance(0.25)) {
                // Corrupt or incompatible envelope -> must reject atomically leaving every store unchanged
                const badKind = rng.below(12)
                const validBase = exportClientSnapshot(stores, baseMeta)
                let badSnapshot: unknown = validBase
                let meta = baseMeta
                let importOptions: { readonly overwriteExisting?: boolean; readonly maxAgeMs?: number } = {
                    overwriteExisting,
                }
                if (badKind === 0) badSnapshot = rng.pick([null, undefined, 123, "snap", []])
                else if (badKind === 1) badSnapshot = { ...validBase, version: 2 }
                else if (badKind === 2) badSnapshot = { ...validBase, exportedAt: rng.pick([-1, 1.5, Number.NaN]) }
                else if (badKind === 3) {
                    badSnapshot = { ...validBase, exportedAt: wallNow - 5_000 }
                    importOptions = { overwriteExisting, maxAgeMs: 1_000 }
                } else if (badKind === 4) badSnapshot = { ...validBase, totalShards: totalShards + 1 }
                else if (badKind === 5) badSnapshot = { ...validBase, shardIds: [-1] }
                else if (badKind === 6) badSnapshot = { ...validBase, messageFields: ["content"] }
                else if (badKind === 7) badSnapshot = { ...validBase, clientFingerprint: "b".repeat(32) }
                else if (badKind === 8) badSnapshot = { ...validBase, shardSessions: { bad: { id: "s", sequence: 1 } } }
                else if (badKind === 9) badSnapshot = { ...validBase, completeRoleGuildIds: [123] }
                else if (badKind === 10) badSnapshot = { ...validBase, completeChannelGuildIds: "bad" }
                else if (badKind === 11) {
                    meta = { ...baseMeta, closingOrClosed: () => true }
                }

                const result = importClientSnapshotDetailed(stores, meta, badSnapshot, importOptions)
                expect(result.report.rejected, `${context} badKind=${badKind}: must reject`).toBe(true)
                expect(result.report.imported, `${context} badKind=${badKind}: imported=0`).toBe(0)
                expect(result.report.skipped, `${context} badKind=${badKind}: skipped=0`).toBe(0)
                expect(typeof result.report.reason, `${context} badKind=${badKind}: reason`).toBe("string")
                expect(
                    serializeCacheSnapshot(exportClientSnapshot(stores, baseMeta)),
                    `${context}: atomic rejection`,
                ).toBe(beforeExport)
            } else {
                // Valid envelope with adversarial entries across all categories
                const channelEntries = Array.from({ length: 1 + rng.below(10) }, (_, idx) =>
                    makeAdversarialChannelEntry(rng, wallNow, trial * 100 + idx),
                )
                const roleEntries = Array.from({ length: rng.below(8) }, (_, idx) =>
                    makeAdversarialRoleEntry(rng, wallNow, trial * 100 + idx),
                )
                const entries: Record<string, unknown> = {
                    messages: rng.chance(0.1)
                        ? "not-an-array"
                        : [
                              {
                                  key: "c-0:m-0",
                                  value: makeMessage("c-0", "m-0", `snap-${trial}`, shard0Guilds[0]),
                                  expiresAt: wallNow + 500,
                              },
                              {
                                  key: "c-1:m-1",
                                  value: makeMessage("c-1", "m-1", `snap-${trial}`, rng.pick(allGuilds)),
                                  expiresAt: rng.chance(0.2) ? wallNow - 5 : null,
                              },
                              { key: "bad", value: { id: "", channelId: "c-0" }, expiresAt: null },
                          ],
                    guilds: [
                        { key: shard0Guilds[0], value: makeGuild(shard0Guilds[0], `s${trial}`), expiresAt: null },
                        { key: shard1Guilds[0], value: makeGuild(shard1Guilds[0], `s${trial}`), expiresAt: null },
                    ],
                    members: [
                        {
                            key: `${shard0Guilds[0]}:u-1`,
                            value: makeMember(shard0Guilds[0], "u-1", `s${trial}`),
                            expiresAt: null,
                        },
                        {
                            key: "bad",
                            value: { guildId: shard0Guilds[0], userId: "u-2", roleIds: [123] },
                            expiresAt: null,
                        },
                    ],
                    roles: rng.chance(0.1) ? 999 : roleEntries,
                    channels: rng.chance(0.08) ? { not: "array" } : channelEntries,
                    users: [
                        { key: "u-0", value: makeUser("u-0", `snap-${trial}`), expiresAt: null },
                        { key: "u-1", value: makeUser("u-1", `snap-${trial}`), expiresAt: wallNow + 500 },
                    ],
                    directMessages: [{ key: "dm-0", value: makeDm("dm-0", `snap-${trial}`), expiresAt: null }],
                    emojis: [
                        {
                            key: `${shard0Guilds[0]}:e-1`,
                            value: makeEmoji(shard0Guilds[0], "e-1", `s${trial}`),
                            expiresAt: null,
                        },
                    ],
                    stickers: [
                        {
                            key: `${shard0Guilds[0]}:st-1`,
                            value: makeSticker(shard0Guilds[0], "st-1", `s${trial}`),
                            expiresAt: null,
                        },
                    ],
                    voiceStates: [
                        {
                            key: voiceStateCacheKey(shard0Guilds[0], "conn-0"),
                            value: makeVoiceState(shard0Guilds[0], "conn-0", "c-0"),
                            expiresAt: null,
                        },
                        {
                            key: voiceStateCacheKey(shard0Guilds[0], "conn-null"),
                            value: makeVoiceState(shard0Guilds[0], "conn-null", null),
                            expiresAt: null,
                        },
                        {
                            key: voiceStateCacheKey(shard1Guilds[0], "conn-s1"),
                            value: makeVoiceState(shard1Guilds[0], "conn-s1", "c-1"),
                            expiresAt: null,
                        },
                    ],
                }
                const rawSnapshot: Record<string, unknown> = {
                    version: 1,
                    exportedAt: wallNow - 100,
                    totalShards,
                    shardIds: totalShards === 2 ? [0, 1] : [0],
                    messageFields: null,
                    clientFingerprint: "a".repeat(32),
                    completeRoleGuildIds: rng.chance(0.7) ? [...allGuilds] : [shard0Guilds[0]],
                    completeChannelGuildIds: rng.chance(0.7) ? [...allGuilds] : [shard0Guilds[0]],
                    entries,
                }
                const expectedTotal = countRawSnapshotItems(entries)
                const detailed = importClientSnapshotDetailed(stores, baseMeta, rawSnapshot, { overwriteExisting })
                expect(detailed.report.rejected, `${context}: valid envelope should not reject`).toBe(false)
                // Exact count conservation across all 10 categories
                expect(detailed.report.imported + detailed.report.skipped, `${context}: count conservation`).toBe(
                    expectedTotal,
                )

                // Live cross-guild and thread/non-thread collisions must NEVER overwrite a live entry with a different
                // guildId or thread-ness
                for (const [id, live] of liveChannelSnapshot) {
                    const current = stores.channelCache!.peek(id)
                    if (current !== undefined) {
                        expect(current.guildId, `${context}: live channel ${id} changed guildId`).toBe(live.guildId)
                        expect(isThreadChannel(current), `${context}: live channel ${id} flipped thread-ness`).toBe(
                            live.isThread,
                        )
                    }
                }

                // Unowned shard isolation when totalShards === 2 and shardIds === [0]
                if (totalShards === 2) {
                    for (const ch of stores.channelCache!.entries(100)) {
                        expect(guildShardId(ch.guildId, 2), `${context}: unowned channel hydrated`).toBe(0)
                    }
                    for (const role of stores.resources!.entries("roles", 100)) {
                        expect(guildShardId(role.guildId, 2), `${context}: unowned role hydrated`).toBe(0)
                    }
                    for (const vs of stores.voiceStates!.entries(100)) {
                        expect(
                            vs.guildId === null ? 0 : guildShardId(vs.guildId, 2),
                            `${context}: unowned voiceState hydrated`,
                        ).toBe(0)
                    }
                }
            }

            assertStoreAccounting(stores, context)
            assertCleanPrototype(context)
            stores.cache!.close()
            stores.resources!.close()
            stores.channelCache!.close()
            stores.userCache.close()
            stores.voiceStates!.close()
        }
    })

    test("ChannelCache and GuildCache roles match the independent forward-LRU completeness biconditional oracle", () => {
        for (let trial = 0; trial < oracleTrials; trial++) {
            const seed = (baseSeed + 20_000 + trial * 239) >>> 0
            const rng = prng(seed)
            const overwriteExisting = trial % 2 === 1
            const maxEntries = 2 + rng.below(6)
            const maxBytes = 420 + rng.below(1_100)
            const maxAgeMs = rng.chance(0.5) ? 500 : null
            const wallNow = 1_750_000_000_000
            const guilds = ["100", "200", "300"] as const
            const context = `oracle seed=${seed} trial=${trial} overwrite=${overwriteExisting} maxEntries=${maxEntries} maxBytes=${maxBytes}`

            // --- Part A: ChannelCache independent oracle ---
            {
                let logicalNow = 1_000
                const advanceDuringCallback = rng.chance(0.25) && maxAgeMs !== null
                let callbackTick = 0
                const effectiveMaxAge = advanceDuringCallback
                    ? () => {
                          if (++callbackTick === 2) logicalNow += 250
                          return maxAgeMs
                      }
                    : maxAgeMs
                const cache = new ChannelCache({ maxEntries, maxBytes, maxAgeMs: effectiveMaxAge }, () => logicalNow)

                const liveEntries = new Map<
                    string,
                    { readonly channel: GuildChannel; readonly expiresAt: number | null }
                >()
                const liveTouched = new Set<string>()
                const liveTouchedGuilds = new Set<string>()
                const liveTouchedCompleteGuilds = new Set<string>()

                // Seed 0..2 live guilds (complete or partial) before import
                for (let g = 0; g < 2; g++) {
                    if (!rng.chance(0.75)) continue
                    const guildId = guilds[g]!
                    const count = 1 + rng.below(2)
                    const batch = Array.from({ length: count }, (_, idx) =>
                        makeChannel(guildId, `c-${g * 3 + idx}`, `live`, 1n, 0n, "x".repeat(rng.below(25))),
                    )
                    if (rng.chance(0.6)) {
                        const guard = cache.begin({ guildId, replace: true })
                        cache.complete(guard, batch)
                        cache.end(guard, false)
                    } else {
                        for (const ch of batch) {
                            cache.event("guildChannelCreate", ch)
                            liveTouchedCompleteGuilds.add(guildId)
                        }
                    }
                    for (const ch of batch) liveTouched.add(ch.id)
                }
                // Snapshot exact live entries and surviving complete guilds after seeding
                const exportedLive = cache.exportEntries(wallNow)
                for (const item of exportedLive) {
                    liveEntries.set(item.key, {
                        channel: item.value,
                        expiresAt: item.expiresAt === null ? null : logicalNow + (item.expiresAt - wallNow),
                    })
                }
                const liveCompleteGuilds = new Set(cache.completeGuildIds())

                // Build interleaved multi-guild channel snapshot
                const snapshotEntries: CacheSnapshotEntry<GuildChannel>[] = []
                const snapCount = 2 + rng.below(10)
                for (let idx = 0; idx < snapCount; idx++) {
                    const guildId = rng.pick(guilds)
                    const id = `c-${rng.below(9)}`
                    const isThread = rng.chance(0.2)
                    const value = isThread
                        ? makeThread(guildId, id, "p-0", `s${idx}`)
                        : makeChannel(guildId, id, `s${idx}`, BigInt(idx), 0n, "p".repeat(rng.below(40)))
                    const ttlChoice = rng.below(5)
                    const expiresAt =
                        ttlChoice === 0
                            ? wallNow - 10
                            : ttlChoice === 1
                              ? wallNow + 150
                              : ttlChoice === 2
                                ? wallNow + 450
                                : null
                    snapshotEntries.push(
                        Object.freeze({
                            key: rng.chance(0.08) ? "wrong-key" : id,
                            value,
                            expiresAt,
                        }),
                    )
                }
                const completeGuildIds = guilds.filter(() => rng.chance(0.75))

                callbackTick = 0
                const startLogicalNow = logicalNow
                const actual = cache.importEntries(snapshotEntries, completeGuildIds, { overwriteExisting, wallNow })
                const commitNow = logicalNow

                const oracle = oracleChannelImport({
                    liveEntries,
                    liveCompleteGuilds,
                    liveTouched,
                    liveTouchedGuilds,
                    liveTouchedCompleteGuilds,
                    snapshotEntries,
                    completeGuildIds,
                    overwriteExisting,
                    maxEntries,
                    maxBytes,
                    maxAgeMs,
                    logicalNow: startLogicalNow,
                    commitNow,
                    wallNow,
                })

                expect(actual.imported, `${context} ch imported`).toBe(oracle.imported)
                expect(actual.skipped, `${context} ch skipped`).toBe(oracle.skipped)
                for (const guildId of guilds) {
                    expect(cache.hasCompleteGuild(guildId), `${context} ch complete(${guildId})`).toBe(
                        oracle.completeGuilds.has(guildId),
                    )
                }
                expect(
                    cache.entries(100).map((ch) => [ch.id, ch.guildId, ch.name]),
                    `${context} ch retained LRU order`,
                ).toEqual(
                    [...oracle.store.values()].map((item) => [
                        item.channel.id,
                        item.channel.guildId,
                        item.channel.name,
                    ]),
                )

                // Non-destructive overwriteExisting: true check for guilds NOT replaced
                if (overwriteExisting) {
                    for (const guildId of guilds) {
                        if (!oracle.guildsToReplace.has(guildId) && liveCompleteGuilds.has(guildId)) {
                            const liveIds = [...liveEntries.values()]
                                .filter((e) => !isThreadChannel(e.channel) && e.channel.guildId === guildId)
                                .map((e) => e.channel.id)
                            const retainedGuildNonThreads = cache
                                .entries(100)
                                .filter((ch) => !isThreadChannel(ch) && ch.guildId === guildId)
                            const unchanged =
                                retainedGuildNonThreads.length === liveIds.length &&
                                liveIds.every((id) => cache.peek(id) === liveEntries.get(id)?.channel)
                            if (unchanged && liveIds.length > 0) {
                                expect(
                                    cache.hasCompleteGuild(guildId),
                                    `${context} non-replaced live complete guild ${guildId} lost completeness`,
                                ).toBe(true)
                            }
                        }
                    }
                }
                cache.close()
            }

            // --- Part B: GuildCache roles independent oracle ---
            {
                let logicalNow = 1_000
                const advanceDuringCallback = rng.chance(0.25) && maxAgeMs !== null
                let callbackTick = 0
                const effectiveMaxAge = advanceDuringCallback
                    ? () => {
                          if (++callbackTick === 2) logicalNow += 250
                          return maxAgeMs
                      }
                    : maxAgeMs
                const cache = new GuildCache(
                    { roles: { maxEntries, maxBytes, maxAgeMs: effectiveMaxAge } },
                    () => logicalNow,
                )

                const liveEntries = new Map<string, { readonly role: GuildRole; readonly expiresAt: number | null }>()
                const liveTouchedRoles = new Set<string>()
                const liveTouchedRoleGuilds = new Set<string>()

                for (let g = 0; g < 2; g++) {
                    if (!rng.chance(0.75)) continue
                    const guildId = guilds[g]!
                    const count = 1 + rng.below(2)
                    const batch = Array.from({ length: count }, (_, idx) =>
                        makeRole(guildId, `r-${idx}`, idx, BigInt(idx + 1), "x".repeat(rng.below(25))),
                    )
                    if (rng.chance(0.6)) {
                        const guard = cache.begin({ selection: { kind: "roles", guildId }, replace: true })
                        cache.complete(guard, batch)
                        cache.end(guard, false)
                    } else {
                        for (const role of batch) {
                            cache.event("guildRoleCreate", role)
                        }
                    }
                    // Both replace-complete and guildRoleCreate mark the guild's roles live-touched in GuildCache
                    liveTouchedRoleGuilds.add(guildId)
                    for (const role of batch) liveTouchedRoles.add(`${guildId}:${role.id}`)
                }
                const exportedLive = cache.exportEntries(wallNow)
                for (const item of exportedLive.entries.roles ?? []) {
                    liveEntries.set(item.key, {
                        role: item.value,
                        expiresAt: item.expiresAt === null ? null : logicalNow + (item.expiresAt - wallNow),
                    })
                }
                const liveCompleteRoles = new Set(exportedLive.completeRoleGuildIds)

                const snapshotEntries: CacheSnapshotEntry<GuildRole>[] = []
                const snapCount = 2 + rng.below(10)
                for (let idx = 0; idx < snapCount; idx++) {
                    const guildId = rng.pick(guilds)
                    const id = `r-${rng.below(5)}`
                    const value = makeRole(guildId, id, idx % 10, BigInt(idx + 1), "p".repeat(rng.below(40)))
                    const ttlChoice = rng.below(5)
                    const expiresAt =
                        ttlChoice === 0
                            ? wallNow - 10
                            : ttlChoice === 1
                              ? wallNow + 150
                              : ttlChoice === 2
                                ? wallNow + 450
                                : null
                    snapshotEntries.push(
                        Object.freeze({
                            key: rng.chance(0.08) ? `${guildId}:bad-key` : `${guildId}:${id}`,
                            value,
                            expiresAt,
                        }),
                    )
                }
                const completeRoleGuildIds = guilds.filter(() => rng.chance(0.75))

                callbackTick = 0
                const startLogicalNow = logicalNow
                const actual = cache.importEntries(
                    { entries: { roles: snapshotEntries }, completeRoleGuildIds },
                    { overwriteExisting, wallNow },
                )
                const commitNow = logicalNow

                const oracle = oracleRolesImport({
                    liveEntries,
                    liveCompleteRoles,
                    liveTouchedRoles,
                    liveTouchedRoleGuilds,
                    snapshotEntries,
                    completeRoleGuildIds,
                    overwriteExisting,
                    maxEntries,
                    maxBytes,
                    maxAgeMs,
                    logicalNow: startLogicalNow,
                    commitNow,
                    wallNow,
                })

                expect(actual.imported, `${context} roles imported`).toBe(oracle.imported)
                expect(actual.skipped, `${context} roles skipped`).toBe(oracle.skipped)
                for (const guildId of guilds) {
                    expect(cache.hasCompleteRoles(guildId), `${context} roles complete(${guildId})`).toBe(
                        oracle.completeRoles.has(guildId),
                    )
                }
                expect(
                    cache.entries("roles", 100).map((r) => [`${r.guildId}:${r.id}`, r.name]),
                    `${context} roles retained LRU order`,
                ).toEqual(
                    [...oracle.store.values()].map((item) => [`${item.role.guildId}:${item.role.id}`, item.role.name]),
                )
                // Non-destructive overwriteExisting: true check for role guilds NOT replaced
                if (overwriteExisting) {
                    for (const guildId of guilds) {
                        if (!oracle.guildsToReplace.has(guildId) && liveCompleteRoles.has(guildId)) {
                            const liveGuildRoles = [...liveEntries.values()].filter((e) => e.role.guildId === guildId)
                            const retainedGuildRoles = cache
                                .entries("roles", 100)
                                .filter((role) => role.guildId === guildId)
                            const unchanged =
                                retainedGuildRoles.length === liveGuildRoles.length &&
                                liveGuildRoles.every((e) => cache.peek("roles", guildId, e.role.id) === e.role)
                            if (unchanged && liveGuildRoles.length > 0) {
                                expect(
                                    cache.hasCompleteRoles(guildId),
                                    `${context} non-replaced live complete role guild ${guildId} lost completeness`,
                                ).toBe(true)
                            }
                        }
                    }
                }
                cache.close()
            }
        }
    })

    test("serializeCacheSnapshot and deserializeCacheSnapshot preserve uint64 BigInts and hydrate identically", () => {
        const edgeBigInts = [0n, 1n, 8n, (1n << 32n) - 1n, 1n << 53n, (1n << 63n) - 1n, (1n << 64n) - 1n] as const
        for (let trial = 0; trial < roundTripTrials; trial++) {
            const seed = (baseSeed + 80_000 + trial * 157) >>> 0
            const rng = prng(seed)
            const now = 5_000
            const wallNow = 1_750_000_000_000
            const source: ClientCacheStores<MessageCore> = {
                cache: new MessageCache<MessageCore>(
                    { maxEntries: 50, maxBytes: 100_000, maxAgeMs: 60_000 },
                    () => undefined,
                    () => now,
                ),
                resources: new GuildCache(
                    {
                        guilds: { maxEntries: 50, maxBytes: 100_000, maxAgeMs: 60_000 },
                        members: { maxEntries: 50, maxBytes: 100_000, maxAgeMs: 60_000 },
                        roles: { maxEntries: 50, maxBytes: 100_000, maxAgeMs: 60_000 },
                        emojis: { maxEntries: 50, maxBytes: 100_000, maxAgeMs: 60_000 },
                        stickers: { maxEntries: 50, maxBytes: 100_000, maxAgeMs: 60_000 },
                    },
                    () => now,
                ),
                channelCache: new ChannelCache({ maxEntries: 50, maxBytes: 100_000, maxAgeMs: 60_000 }, () => now),
                userCache: new UserCache(
                    {
                        users: { maxEntries: 50, maxBytes: 100_000, maxAgeMs: 60_000 },
                        directMessages: { maxEntries: 50, maxBytes: 100_000, maxAgeMs: 60_000 },
                    },
                    () => now,
                ),
                voiceStates: new VoiceStateCache({ maxEntries: 50, maxBytes: 100_000, maxAgeMs: 60_000 }, () => now),
            }

            const rolePerm = rng.pick(edgeBigInts)
            const allowBits = rng.pick(edgeBigInts)
            const denyBits = rng.pick(edgeBigInts)
            const guildId = shard0Guilds[0]

            source.cache!.observe(makeMessage("c-1", "m-1", `rt-${trial}`, guildId))
            const roleGuard = source.resources!.begin({ selection: { kind: "roles", guildId }, replace: true })
            source.resources!.complete(roleGuard, [makeRole(guildId, "r-1", 1, rolePerm)])
            source.resources!.end(roleGuard, false)
            const chGuard = source.channelCache!.begin({ guildId, replace: true })
            source.channelCache!.complete(chGuard, [makeChannel(guildId, "c-1", `rt-${trial}`, allowBits, denyBits)])
            source.channelCache!.end(chGuard, false)
            source.channelCache!.event(
                "threadCreate",
                makeThread(guildId, "th-1", "c-1", `rt-${trial}`, rng.chance(0.5)),
            )
            source.userCache.complete(source.userCache.begin("users", { id: "u-1" }), [makeUser("u-1", `rt-${trial}`)])
            source.voiceStates!.upsert(makeVoiceState(guildId, "conn-1", "c-1"))

            const meta: ClientSnapshotMetadata = {
                totalShards: 1,
                shardIds: [0],
                messageFields: null,
                clientFingerprint: "f".repeat(32),
                closingOrClosed: () => false,
                wallNow: () => wallNow,
            }
            const exported = exportClientSnapshot(source, meta)
            const wire = serializeCacheSnapshot(exported)
            const restoredSnapshot: CacheSnapshot<MessageCore> = deserializeCacheSnapshot(wire)

            const target: ClientCacheStores<MessageCore> = {
                cache: new MessageCache<MessageCore>(
                    { maxEntries: 50, maxBytes: 100_000, maxAgeMs: 60_000 },
                    () => undefined,
                    () => now,
                ),
                resources: new GuildCache(
                    {
                        guilds: { maxEntries: 50, maxBytes: 100_000, maxAgeMs: 60_000 },
                        members: { maxEntries: 50, maxBytes: 100_000, maxAgeMs: 60_000 },
                        roles: { maxEntries: 50, maxBytes: 100_000, maxAgeMs: 60_000 },
                        emojis: { maxEntries: 50, maxBytes: 100_000, maxAgeMs: 60_000 },
                        stickers: { maxEntries: 50, maxBytes: 100_000, maxAgeMs: 60_000 },
                    },
                    () => now,
                ),
                channelCache: new ChannelCache({ maxEntries: 50, maxBytes: 100_000, maxAgeMs: 60_000 }, () => now),
                userCache: new UserCache(
                    {
                        users: { maxEntries: 50, maxBytes: 100_000, maxAgeMs: 60_000 },
                        directMessages: { maxEntries: 50, maxBytes: 100_000, maxAgeMs: 60_000 },
                    },
                    () => now,
                ),
                voiceStates: new VoiceStateCache({ maxEntries: 50, maxBytes: 100_000, maxAgeMs: 60_000 }, () => now),
            }

            const result = importClientSnapshotDetailed(
                target,
                { ...meta, wallNow: () => wallNow + 10 },
                restoredSnapshot,
            )
            expect(result.report).toEqual({ imported: 6, skipped: 0, rejected: false })
            expect(target.resources!.peek("roles", guildId, "r-1")?.permissions).toBe(rolePerm)
            const hydratedCh = target.channelCache!.peek("c-1") as {
                readonly permissionOverwrites: readonly { readonly allow: bigint; readonly deny: bigint }[]
            }
            expect(hydratedCh.permissionOverwrites[0]?.allow).toBe(allowBits)
            expect(hydratedCh.permissionOverwrites[0]?.deny).toBe(denyBits)
            expect(target.resources!.hasCompleteRoles(guildId)).toBe(true)
            expect(target.channelCache!.hasCompleteGuild(guildId)).toBe(true)
            assertStoreAccounting(target, `roundTrip trial=${trial}`)

            source.cache!.close()
            source.resources!.close()
            source.channelCache!.close()
            source.userCache.close()
            source.voiceStates!.close()
            target.cache!.close()
            target.resources!.close()
            target.channelCache!.close()
            target.userCache.close()
            target.voiceStates!.close()
        }
    })
})
