import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Cause, Effect, Exit } from "effect"
import { expect, onTestFinished, test, vi } from "vitest"
import {
    createFileCacheSnapshotStore,
    type CacheSnapshot,
    type CacheSnapshotScope,
    type CacheSnapshotStore,
} from "../../src/cache-snapshot.js"
import { ChannelType, type GuildChannel, type GuildThreadChannel } from "../../src/channels.js"
import { ConfigurationError } from "../../src/errors.js"
import type { VoiceState } from "../../src/events.js"
import type { Guild, GuildRole } from "../../src/guilds.js"
import type { Message } from "../../src/messages.js"
import type { User } from "../../src/users.js"
import { MessageCache } from "../../src/internal/cache.js"
import { cacheSnapshotSyncConfiguration, exportClientSnapshot } from "../../src/internal/cache-snapshot.js"
import { ChannelCache } from "../../src/internal/channel-cache.js"
import { shardIntake } from "../../src/internal/client/intake.js"
import { validateConfiguration } from "../../src/internal/configuration.js"
import { GuildCache } from "../../src/internal/guild-cache.js"
import { PresenceOwner, type GatewayPresenceUpdate, type PresenceTimer } from "../../src/internal/presence.js"
import { UserCache } from "../../src/internal/user-cache.js"
import { VoiceStateCache } from "../../src/internal/voice-cache.js"

const testToken = "fixture-only-not-a-credential"
const MiB = 1_048_576
const minuteMs = 60_000

const roleFixture = (guildId: string, id: string, position: number, name = `role-${id}`): GuildRole =>
    Object.freeze({
        id,
        guildId,
        name,
        color: 0,
        position,
        hoistPosition: null,
        permissions: 0n,
        hoist: false,
        mentionable: false,
        managed: false,
    })

const guildFixture = (id: string, name = `guild-${id}`): Guild =>
    Object.freeze({
        id,
        name,
        icon: null,
        banner: null,
        bannerWidth: null,
        bannerHeight: null,
        splash: null,
        splashWidth: null,
        splashHeight: null,
        splashCardAlignment: 0,
        embedSplash: null,
        embedSplashWidth: null,
        embedSplashHeight: null,
        ownerId: "1",
        permissions: null,
        features: Object.freeze([]),
        verificationLevel: 0,
        mfaLevel: 0,
        nsfwLevel: 0,
        explicitContentFilter: 0,
        defaultMessageNotifications: 0,
        disabledOperations: 0,
        messageHistoryCutoff: null,
        vanityUrlCode: null,
        afkChannelId: null,
        afkTimeout: 300,
        systemChannelId: null,
        systemChannelFlags: 0,
        rulesChannelId: null,
        memberCount: null,
    })

const messageFixture = (id: string, channelId: string, content = `msg-${id}`, guildId = "1"): Message =>
    Object.freeze({
        id,
        channelId,
        guildId,
        type: 0,
        content,
        timestamp: "2026-01-01T00:00:00.000Z",
        editedTimestamp: null,
        author: userFixture("100", "tester"),
        flags: 0,
        pinned: false,
        mentionEveryone: false,
        tts: false,
        mentions: Object.freeze([]),
        mentionRoles: Object.freeze([]),
        embeds: Object.freeze([]),
        attachments: Object.freeze([]),
        stickers: Object.freeze([]),
        reactions: Object.freeze([]),
        call: null,
        messageReference: null,
        messageSnapshots: Object.freeze([]),
        nonce: null,
        referencedMessage: null,
    })

const textChannelFixture = (id: string, guildId = "1", name = `chan-${id}`): GuildChannel =>
    Object.freeze({
        id,
        guildId,
        type: ChannelType.Text,
        name,
        topic: null,
        position: 0,
        parentId: null,
        nsfw: false,
        rateLimitPerUser: 0,
        lastMessageId: null,
        lastPinTimestamp: null,
        permissionOverwrites: Object.freeze([]),
        defaultAutoArchiveDuration: null,
    })

const threadFixture = (id: string, parentId: string, guildId = "1", name = `thread-${id}`): GuildThreadChannel =>
    Object.freeze({
        id,
        guildId,
        parentId,
        type: ChannelType.PublicThread,
        name,
        ownerId: "100",
        position: 0,
        rateLimitPerUser: 0,
        lastMessageId: null,
        lastPinTimestamp: null,
        messageCount: 0,
        memberCount: 1,
        totalMessageSent: 0,
        archived: false,
        locked: false,
        autoArchiveMinutes: 1440,
        archiveTimestamp: "2026-01-01T00:00:00.000Z",
        createdAt: "2026-01-01T00:00:00.000Z",
        invitable: true,
    })

const voiceStateFixture = (
    guildId: string | null,
    channelId: string | null,
    userId: string,
    connectionId: string,
): VoiceState =>
    Object.freeze({
        guildId,
        channelId,
        userId,
        connectionId,
        sessionId: `sess-${connectionId}`,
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
        version: 1,
    })

const userFixture = (id: string, username = `user-${id}`): User =>
    Object.freeze({
        id,
        username,
        displayName: username,
        discriminator: "0001",
        globalName: null,
        avatar: null,
        avatarColor: null,
        isBot: false,
        isSystem: false,
        flags: 0,
    })

test("GuildCache.getRoles caches sorted frozen arrays per guild, invalidates on mutation and preserves LRU promotion", () => {
    let now = 100
    const cache = new GuildCache({ roles: { maxEntries: 4, maxBytes: 1_000_000, maxAgeMs: 1_000 } }, () => now)

    const guardA = cache.begin({ selection: { kind: "roles", guildId: "1" }, replace: true })
    cache.complete(guardA, [roleFixture("1", "10", 1), roleFixture("1", "11", 5)])
    cache.end(guardA, true)

    const guardB = cache.begin({ selection: { kind: "roles", guildId: "2" }, replace: true })
    cache.complete(guardB, [roleFixture("2", "20", 2), roleFixture("2", "21", 8)])
    cache.end(guardB, true)

    const firstReadA = cache.getRoles("1")
    expect(firstReadA?.map((role) => role.id)).toEqual(["11", "10"])
    expect(Object.isFrozen(firstReadA)).toBe(true)
    // Consecutive getRoles returns the exact same cached frozen array reference
    const secondReadA = cache.getRoles("1")
    expect(secondReadA).toBe(firstReadA)

    // Guild 1 was promoted above guild 2 by getRoles("1"), so inserting guild 3's role evicts guild 2's oldest role
    const guardC = cache.begin({ selection: { kind: "roles", guildId: "3" }, replace: true })
    cache.complete(guardC, [roleFixture("3", "30", 1)])
    cache.end(guardC, true)

    expect(cache.getRoles("1")).toBe(firstReadA)
    expect(cache.getRoles("2")).toBeUndefined()

    // Updating a role invalidates guild 1's cached sorted array and returns the updated order
    const updated = roleFixture("1", "10", 10, "promoted")
    cache.event("guildRoleUpdate", updated)
    const afterUpdate = cache.getRoles("1")
    expect(afterUpdate).not.toBe(firstReadA)
    expect(afterUpdate?.map((role) => role.id)).toEqual(["10", "11"])

    // Single-role get resets consecutive-hit optimization so a later getRoles promotes guild 1 ahead of guild 3
    expect(cache.get("roles", "3", "30")?.id).toBe("30")
    expect(cache.getRoles("1")).toBe(afterUpdate)

    // Expiring roles invalidates completeness and returns undefined
    now = 2_000
    expect(cache.getRoles("1")).toBeUndefined()
    cache.close()
})

test("MessageCache.deleteChannel removes only the target channel's messages via secondary index and cleans index on overwrite", () => {
    const cache = new MessageCache<Message>(
        { maxEntries: 100, maxBytes: 1_000_000, maxAgeMs: null },
        () => undefined,
        () => 0,
    )

    for (let channelIndex = 1; channelIndex <= 5; channelIndex += 1) {
        for (let msgIndex = 1; msgIndex <= 4; msgIndex += 1) {
            const id = `${channelIndex}00${msgIndex}`
            cache.observe(messageFixture(id, `chan-${channelIndex}`))
        }
    }
    expect(cache.diagnostics().retainedEntries).toBe(20)

    cache.deleteChannel("chan-3")
    expect(cache.diagnostics().retainedEntries).toBe(16)
    for (let msgIndex = 1; msgIndex <= 4; msgIndex += 1) {
        expect(cache.peek({ id: `300${msgIndex}`, channelId: "chan-3" })).toBeUndefined()
        expect(cache.peek({ id: `200${msgIndex}`, channelId: "chan-2" })).toBeDefined()
    }

    // Overwriting an existing ID with a different channelId removes the old channel index entry cleanly
    cache.observe(messageFixture("999", "chan-old"))
    cache.observe(messageFixture("999", "chan-new"))
    cache.deleteChannel("chan-old")
    expect(cache.peek({ id: "999", channelId: "chan-new" })?.channelId).toBe("chan-new")
    cache.deleteChannel("chan-new")
    expect(cache.peek({ id: "999", channelId: "chan-new" })).toBeUndefined()
    cache.close()
})

test("Cache profiles and totalMaxBytes resolve exact documented defaults, overrides and proportional scaling", async () => {
    const resolve = async (cache: unknown) => {
        const exit = await Effect.runPromiseExit(validateConfiguration({ token: testToken, cache }))
        if (Exit.isSuccess(exit)) return { ok: true as const, value: exit.value }
        return { ok: false as const, error: Cause.squash(exit.cause) }
    }

    const minimal = await resolve("minimal")
    expect(minimal.ok).toBe(true)
    if (minimal.ok) {
        expect(minimal.value.cache).toBeUndefined()
        expect(minimal.value.resourceCache).toEqual({
            guilds: { maxEntries: 500, maxBytes: 2 * MiB, maxAgeMs: null },
            roles: { maxEntries: 2_000, maxBytes: 2 * MiB, maxAgeMs: null },
        })
        expect(minimal.value.channelCache).toEqual({ maxEntries: 2_000, maxBytes: 4 * MiB, maxAgeMs: null })
        expect(minimal.value.userCache).toEqual({})
        expect(minimal.value.voiceStateCache).toBeUndefined()
    }

    const balanced = await resolve("balanced")
    expect(balanced.ok).toBe(true)
    if (balanced.ok) {
        expect(balanced.value.cache).toBeUndefined()
        expect(balanced.value.resourceCache).toEqual({
            guilds: { maxEntries: 1_000, maxBytes: 4 * MiB, maxAgeMs: null },
            roles: { maxEntries: 4_000, maxBytes: 4 * MiB, maxAgeMs: null },
            members: { maxEntries: 5_000, maxBytes: 8 * MiB, maxAgeMs: 15 * minuteMs },
        })
        expect(balanced.value.channelCache).toEqual({ maxEntries: 4_000, maxBytes: 8 * MiB, maxAgeMs: null })
        expect(balanced.value.userCache).toEqual({
            users: { maxEntries: 5_000, maxBytes: 4 * MiB, maxAgeMs: 15 * minuteMs },
        })
        expect(balanced.value.voiceStateCache).toEqual({
            maxEntries: 2_000,
            maxBytes: 2 * MiB,
            maxAgeMs: 15 * minuteMs,
        })
    }

    const full = await resolve("full")
    expect(full.ok).toBe(true)
    if (full.ok) {
        expect(full.value.cache).toEqual({ maxEntries: 2_000, maxBytes: 16 * MiB, maxAgeMs: 10 * minuteMs })
        expect(full.value.resourceCache.emojis).toEqual({ maxEntries: 2_000, maxBytes: 4 * MiB, maxAgeMs: null })
        expect(full.value.resourceCache.stickers).toEqual({ maxEntries: 1_000, maxBytes: 4 * MiB, maxAgeMs: null })
        expect(full.value.userCache.directMessages).toEqual({
            maxEntries: 1_000,
            maxBytes: 4 * MiB,
            maxAgeMs: 30 * minuteMs,
        })
        expect(full.value.voiceStateCache).toEqual({
            maxEntries: 4_000,
            maxBytes: 4 * MiB,
            maxAgeMs: 15 * minuteMs,
        })
    }

    // Object form merges category overrides and honors explicit false to disable a profiled category
    const overridden = await resolve({
        profile: "balanced",
        members: false,
        guilds: { maxEntries: 250 },
        messages: true,
    })
    expect(overridden.ok).toBe(true)
    if (overridden.ok) {
        expect(overridden.value.resourceCache.members).toBeUndefined()
        expect(overridden.value.resourceCache.guilds).toEqual({ maxEntries: 250, maxBytes: 4 * MiB, maxAgeMs: null })
        expect(overridden.value.cache).toEqual({ maxEntries: 1_000, maxBytes: 8 * MiB, maxAgeMs: undefined })
    }

    // totalMaxBytes scales proportionally when the combined budget exceeds the ceiling
    const scaled = await resolve({ profile: "minimal", totalMaxBytes: 4 * MiB })
    expect(scaled.ok).toBe(true)
    if (scaled.ok) {
        const gBytes = scaled.value.resourceCache.guilds!.maxBytes
        const rBytes = scaled.value.resourceCache.roles!.maxBytes
        const cBytes = scaled.value.channelCache!.maxBytes
        expect(gBytes + rBytes + cBytes).toBeLessThanOrEqual(4 * MiB)
        expect(cBytes).toBeGreaterThan(gBytes)
        expect(gBytes).toBe(rBytes)
    }

    // totalMaxBytes leaves budgets untouched when already within ceiling
    const unscaled = await resolve({ profile: "minimal", totalMaxBytes: 16 * MiB })
    expect(unscaled.ok).toBe(true)
    if (unscaled.ok) {
        expect(unscaled.value.resourceCache.guilds!.maxBytes).toBe(2 * MiB)
        expect(unscaled.value.channelCache!.maxBytes).toBe(4 * MiB)
    }

    // Rejects invalid profile names and totalMaxBytes smaller than the enabled category count
    const badProfile = await resolve({ profile: "gigantic" })
    expect(badProfile.ok).toBe(false)
    if (!badProfile.ok) expect(badProfile.error).toBeInstanceOf(ConfigurationError)

    const tooSmallCeiling = await resolve({ profile: "minimal", totalMaxBytes: 2 })
    expect(tooSmallCeiling.ok).toBe(false)
    if (!tooSmallCeiling.ok) expect(tooSmallCeiling.error).toBeInstanceOf(ConfigurationError)
})

test("Privacy-safe kinds filter restricts exportClientSnapshot, file store writes and snapshot sync wrapper", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fluxerly-kinds-"))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))

    const now = () => 1_000
    const cache = new MessageCache<Message>(
        { maxEntries: 10, maxBytes: 1_000_000, maxAgeMs: null },
        () => undefined,
        now,
    )
    const resources = new GuildCache(
        {
            guilds: { maxEntries: 10, maxBytes: 1_000_000, maxAgeMs: null },
            roles: { maxEntries: 10, maxBytes: 1_000_000, maxAgeMs: null },
        },
        now,
    )
    const channelCache = new ChannelCache({ maxEntries: 10, maxBytes: 1_000_000, maxAgeMs: null }, now)
    const userCache = new UserCache({ users: { maxEntries: 10, maxBytes: 1_000_000, maxAgeMs: null } }, now)
    const voiceStates = new VoiceStateCache({ maxEntries: 10, maxBytes: 1_000_000, maxAgeMs: null }, now)

    cache.observe(messageFixture("501", "20", "SECRET_PII_MESSAGE_CONTENT"))
    const gGuard = resources.begin({ selection: { kind: "guilds", guildId: "1" } })
    resources.complete(gGuard, guildFixture("1", "Public Guild"))
    resources.end(gGuard, true)
    const rGuard = resources.begin({ selection: { kind: "roles", guildId: "1" }, replace: true })
    resources.complete(rGuard, [roleFixture("1", "30", 1, "Moderator")])
    resources.end(rGuard, true)
    const cGuard = channelCache.begin({ guildId: "1", replace: true })
    channelCache.complete(cGuard, [textChannelFixture("20", "1", "general")])
    channelCache.end(cGuard, true)
    const uGuard = userCache.begin("users", { id: "100" })
    userCache.complete(uGuard, [userFixture("100", "SECRET_PII_USERNAME")])
    voiceStates.upsert(voiceStateFixture("1", "20", "100", "conn-1"))

    const caches = { cache, resources, channelCache, userCache, voiceStates }
    const meta = {
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        clientFingerprint: "0123456789abcdef0123456789abcdef",
        closingOrClosed: () => false,
        wallNow: () => 50_000,
    }

    const safeOnly = exportClientSnapshot(caches, meta, { kinds: ["guilds", "channels", "roles"] })
    expect(Object.keys(safeOnly.entries).sort()).toEqual(["channels", "guilds", "roles"])
    expect(safeOnly.completeRoleGuildIds).toEqual(["1"])
    expect(safeOnly.completeChannelGuildIds).toEqual(["1"])

    // Excluding roles and channels clears completeRoleGuildIds and completeChannelGuildIds
    const guildsOnly = exportClientSnapshot(caches, meta, { kinds: ["guilds"] })
    expect(Object.keys(guildsOnly.entries)).toEqual(["guilds"])
    expect(guildsOnly.completeRoleGuildIds).toEqual([])
    expect(guildsOnly.completeChannelGuildIds).toEqual([])

    // Invalid kinds throw ConfigurationError
    expect(() => exportClientSnapshot(caches, meta, { kinds: ["bogus" as never] })).toThrow(ConfigurationError)

    // File store with kinds filter strips excluded categories before writing to disk
    const fullSnapshot = exportClientSnapshot(caches, meta)
    const scope: CacheSnapshotScope = {
        totalShards: 1,
        shardIds: [0],
        clientFingerprint: meta.clientFingerprint,
    }
    const store = createFileCacheSnapshotStore(dir, { kinds: ["guilds", "channels", "roles"] })
    await store.save(scope, fullSnapshot)
    const files = await readdir(dir)
    expect(files).toHaveLength(1)
    const rawDiskText = await readFile(join(dir, files[0]!), "utf8")
    expect(rawDiskText).not.toContain("SECRET_PII_MESSAGE_CONTENT")
    expect(rawDiskText).not.toContain("SECRET_PII_USERNAME")
    expect(rawDiskText).not.toContain("voiceStates")
    expect(rawDiskText).toContain("Public Guild")
    const reloaded = await store.load(scope)
    expect(Object.keys(reloaded!.entries).sort()).toEqual(["channels", "guilds", "roles"])

    // Snapshot sync configuration wraps both Promise-based and Effect-based stores with the kinds filter
    let savedPromiseSnapshot: CacheSnapshot | undefined
    const promiseStore: CacheSnapshotStore = {
        load: async () => fullSnapshot,
        save: async (_scope, snapshot) => {
            savedPromiseSnapshot = snapshot as CacheSnapshot
        },
    }
    const promiseSync = cacheSnapshotSyncConfiguration({ store: promiseStore, kinds: ["guilds"] })
    expect(promiseSync).not.toBeInstanceOf(ConfigurationError)
    if (promiseSync && !(promiseSync instanceof ConfigurationError)) {
        await promiseSync.store.save(scope, fullSnapshot)
        expect(Object.keys(savedPromiseSnapshot!.entries)).toEqual(["guilds"])
        const loaded = await promiseSync.store.load(scope)
        expect(Object.keys(loaded!.entries)).toEqual(["guilds"])
    }

    let savedEffectSnapshot: CacheSnapshot | undefined
    const effectStore = {
        load: () => Effect.succeed(fullSnapshot),
        save: (_scope: CacheSnapshotScope, snapshot: CacheSnapshot) =>
            Effect.sync(() => {
                savedEffectSnapshot = snapshot
            }),
    }
    const effectSync = cacheSnapshotSyncConfiguration({ store: effectStore as never, kinds: ["roles"] })
    expect(effectSync).not.toBeInstanceOf(ConfigurationError)
    if (effectSync && !(effectSync instanceof ConfigurationError)) {
        await Effect.runPromise(effectSync.store.save(scope, fullSnapshot) as unknown as Effect.Effect<void>)
        expect(Object.keys(savedEffectSnapshot!.entries)).toEqual(["roles"])
        const loaded = await Effect.runPromise(
            effectSync.store.load(scope) as unknown as Effect.Effect<CacheSnapshot | undefined>,
        )
        expect(Object.keys(loaded!.entries)).toEqual(["roles"])
    }

    cache.close()
    resources.close()
    channelCache.close()
    userCache.close()
    voiceStates.close()
})

test("VoiceStateCache tracks guild sync readiness across intake, empty guilds and shard session resets", () => {
    const voiceStates = new VoiceStateCache({ maxEntries: 50, maxBytes: 1_000_000, maxAgeMs: null }, () => 0)
    const userCache = new UserCache({}, () => 0)
    const logging = { log: () => undefined } as never
    const userBeginSpy = vi.spyOn(userCache, "begin")
    const userInvalidateSpy = vi.spyOn(userCache, "invalidate")

    expect(voiceStates.isGuildSynced("1")).toBe(false)
    voiceStates.markGuildSynced("1")
    expect(voiceStates.isGuildSynced("1")).toBe(true)

    // clearShardGuilds clears synced state even for guilds with zero active voice states
    voiceStates.clearShardGuilds((guildId) => guildId === "1")
    expect(voiceStates.isGuildSynced("1")).toBe(false)

    // replaceGuild marks synced; clearGuildSync and clearGuild clear it
    voiceStates.replaceGuild("2", [])
    expect(voiceStates.isGuildSynced("2")).toBe(true)
    voiceStates.clearGuildSync("2")
    expect(voiceStates.isGuildSynced("2")).toBe(false)

    voiceStates.replaceGuild("3", [voiceStateFixture("3", "20", "100", "conn-1")])
    expect(voiceStates.isGuildSynced("3")).toBe(true)
    voiceStates.clearGuild("3")
    expect(voiceStates.isGuildSynced("3")).toBe(false)

    // shardIntake clears sync on GUILD_CREATE / GUILD_SYNC without voice_states, marks synced on voiceStateSnapshot, and clears on GUILD_DELETE
    const intake = shardIntake({
        cache: undefined,
        resources: undefined,
        channelCache: undefined,
        userCache,
        voiceStates,
        logging,
        botUserId: "1",
        botUser: undefined,
    })
    voiceStates.markGuildSynced("42")
    intake.guild?.("GUILD_CREATE", { id: "42", name: "Unsynced Guild" })
    expect(voiceStates.isGuildSynced("42")).toBe(false)
    intake.guild?.("GUILD_CREATE", { id: "42", name: "Synced Guild", voice_states: [] })
    intake.event("voiceStateSnapshot", { guildId: "42", voiceStates: Object.freeze([]) })
    expect(voiceStates.isGuildSynced("42")).toBe(true)
    intake.guild?.("GUILD_DELETE", { id: "42" })
    expect(voiceStates.isGuildSynced("42")).toBe(false)
    intake.guild?.("GUILD_SYNC", { id: "42", unavailable: false, voice_states: [] })
    intake.event("voiceStateSnapshot", { guildId: "42", voiceStates: Object.freeze([]) })
    expect(voiceStates.isGuildSynced("42")).toBe(true)
    intake.guild?.("GUILD_SYNC", { id: "42", unavailable: false })
    expect(voiceStates.isGuildSynced("42")).toBe(false)
    intake.event("voiceStateSnapshot", { guildId: "42", voiceStates: Object.freeze([]) })
    expect(voiceStates.isGuildSynced("42")).toBe(true)
    intake.guild?.("GUILD_SYNC", { id: "42", unavailable: true })
    expect(voiceStates.isGuildSynced("42")).toBe(false)

    // Disabled UserCache skips begin/invalidate work on userUpdate dispatches
    intake.event("userUpdate", userFixture("500", "nobody"))
    expect(userBeginSpy).not.toHaveBeenCalled()
    expect(userInvalidateSpy).not.toHaveBeenCalled()

    // Message intake retains the exact frozen message object without copying when no gateway-only fields are present
    const messageCache = new MessageCache<Message>(
        { maxEntries: 10, maxBytes: 1_000_000, maxAgeMs: null },
        () => undefined,
        () => 0,
    )
    const msgIntake = shardIntake({
        cache: messageCache,
        resources: undefined,
        channelCache: undefined,
        userCache,
        voiceStates,
        logging,
        botUserId: "1",
        botUser: undefined,
    })
    const cleanMessage = messageFixture("777", "20", "clean")
    msgIntake.event("messageCreate", cleanMessage)
    expect(messageCache.peek({ id: "777", channelId: "20" })).toBe(cleanMessage)
    const decoratedMessage = Object.freeze({ ...messageFixture("778", "20", "decorated"), member: { roles: [] } })
    msgIntake.event("messageCreate", decoratedMessage as unknown as Message)
    const cachedDecorated = messageCache.peek({ id: "778", channelId: "20" })
    expect(cachedDecorated).toBeDefined()
    expect(cachedDecorated).not.toBe(decoratedMessage)
    expect("member" in cachedDecorated!).toBe(false)
    messageCache.close()

    voiceStates.markGuildSynced("99")
    voiceStates.gap()
    expect(voiceStates.isGuildSynced("99")).toBe(false)

    voiceStates.markGuildSynced("100")
    voiceStates.close()
    expect(voiceStates.isGuildSynced("100")).toBe(false)
    userCache.close()
})

test("ChannelCache.getChildThreads returns unexpired child threads without LRU mutation and parent deletion returns cascade-evicted threads", () => {
    let now = 0
    const cache = new ChannelCache({ maxEntries: 20, maxBytes: 1_000_000, maxAgeMs: 1_000 }, () => now)

    const parentA = textChannelFixture("10", "1", "general")
    const parentB = textChannelFixture("11", "1", "random")
    const threadA1 = threadFixture("101", "10", "1", "t-a1")
    const threadA2 = threadFixture("102", "10", "1", "t-a2")
    const threadB1 = threadFixture("201", "11", "1", "t-b1")

    for (const channel of [parentA, parentB, threadA1, threadA2, threadB1]) {
        const guard = cache.begin({ channelId: channel.id, guildId: channel.guildId })
        cache.complete(guard, channel)
        cache.end(guard, true)
    }

    const beforeDiagnostics = cache.diagnostics()
    const childThreadsA = cache.getChildThreads("10")
    expect(Object.isFrozen(childThreadsA)).toBe(true)
    expect(childThreadsA.map((thread) => thread.id)).toEqual(["101", "102"])
    expect(cache.getChildThreads("11").map((thread) => thread.id)).toEqual(["201"])
    expect(cache.getChildThreads("missing")).toEqual([])
    // getChildThreads does not increment lookup hits or misses
    expect(cache.diagnostics().hits).toBe(beforeDiagnostics.hits)
    expect(cache.diagnostics().misses).toBe(beforeDiagnostics.misses)

    // Deleting parentA via guildChannelDelete returns cascade-evicted child threads and removes them from cache
    const evictedFromEvent = cache.event("guildChannelDelete", parentA)
    expect(Object.isFrozen(evictedFromEvent)).toBe(true)
    expect(evictedFromEvent.map((thread) => thread.id)).toEqual(["101", "102"])
    expect(cache.getChildThreads("10")).toEqual([])
    expect(cache.holds("101")).toBe(false)
    expect(cache.holds("102")).toBe(false)
    expect(cache.holds("201")).toBe(true)

    // Deleting parentB via a mutation guard with changesThreads returns cascade-evicted child threads
    const mutationGuard = cache.begin({ channelId: "11", guildId: "1", mutation: true, changesThreads: true })
    const evictedFromMutation = cache.complete(mutationGuard, undefined)
    cache.end(mutationGuard, true)
    expect(Object.isFrozen(evictedFromMutation)).toBe(true)
    expect(evictedFromMutation.map((thread) => thread.id)).toEqual(["201"])
    expect(cache.getChildThreads("11")).toEqual([])

    // Expiry removes expired threads from getChildThreads
    const threadC = threadFixture("301", "12", "1", "t-c1")
    const guardC = cache.begin({ channelId: threadC.id, guildId: "1" })
    cache.complete(guardC, threadC)
    cache.end(guardC, true)
    now = 2_000
    expect(cache.getChildThreads("12")).toEqual([])
    cache.close()
})

test("PresenceOwner.set deduplicates identical normalized presence payloads unless force is true", () => {
    let now = 0
    const timers = new Map<number, { readonly callback: () => void; readonly at: number }>()
    let nextTimerId = 1
    const timer: PresenceTimer = {
        now: () => now,
        set: (callback, delay) => {
            const id = nextTimerId++
            timers.set(id, { callback, at: now + delay })
            return id
        },
        clear: (handle) => {
            timers.delete(handle as number)
        },
    }
    const advanceTo = (targetMs: number) => {
        now = targetMs
        for (const [id, entry] of [...timers]) {
            if (entry.at <= now) {
                timers.delete(id)
                entry.callback()
            }
        }
    }

    const owner = new PresenceOwner(timer)
    const sent: GatewayPresenceUpdate[] = []
    owner.attach((update) => {
        sent.push(update)
        return undefined
    })

    // First set sends immediately
    expect(owner.set({ status: "online" })).toBeUndefined()
    advanceTo(0)
    expect(sent).toEqual([{ status: "online", afk: false, mobile: false }])

    // Equivalent normalized payload (explicit default afk/mobile) is a clean no-op
    expect(owner.set({ status: "online", afk: false, mobile: false })).toBeUndefined()
    advanceTo(10_000)
    expect(sent).toHaveLength(1)

    // Explicit customStatus: null differs from omitted customStatus (clears account status on Fluxer)
    expect(owner.set({ status: "online", customStatus: null })).toBeUndefined()
    advanceTo(10_000)
    expect(sent).toHaveLength(2)
    expect(sent[1]).toEqual({ status: "online", afk: false, mobile: false, custom_status: null })

    // Repeating customStatus: null dedupes
    expect(owner.set({ status: "online", customStatus: null })).toBeUndefined()
    advanceTo(20_000)
    expect(sent).toHaveLength(2)

    // Setting a custom status sends once, and omitting customStatus (inheriting it) dedupes
    expect(owner.set({ status: "dnd", customStatus: { text: "building" } })).toBeUndefined()
    advanceTo(20_000)
    expect(sent).toHaveLength(3)
    expect(owner.set({ status: "dnd" })).toBeUndefined()
    advanceTo(30_000)
    expect(sent).toHaveLength(3)

    // Passing { force: true } sends even when normalized payload matches
    expect(owner.set({ status: "dnd" }, { force: true })).toBeUndefined()
    advanceTo(30_000)
    expect(sent).toHaveLength(4)
    expect(sent[3]).toEqual({ status: "dnd", afk: false, mobile: false, custom_status: { text: "building" } })

    // A new shard attaching after deduped calls still receives the latest presence intent
    const sentShard1: GatewayPresenceUpdate[] = []
    owner.attach(
        (update) => {
            sentShard1.push(update)
            return undefined
        },
        undefined,
        "identify",
        1,
    )
    advanceTo(30_000)
    expect(sentShard1).toEqual([{ status: "dnd", afk: false, mobile: false, custom_status: { text: "building" } }])
    owner.close()
})
