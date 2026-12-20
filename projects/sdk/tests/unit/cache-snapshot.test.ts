import { EventEmitter } from "node:events"
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Scope from "effect/Scope"
import * as TestClock from "effect/testing/TestClock"
import { afterEach, expect, test } from "vitest"
import type { EffectIdentifyCoordinator, EffectSessionStore } from "../../src/api/effect/sharding.js"
import {
    createFileCacheSnapshotStore,
    deserializeCacheSnapshot,
    serializeCacheSnapshot,
    type CacheSnapshot,
    type CacheSnapshotScope,
} from "../../src/cache-snapshot.js"
import { ChannelType, type GuildChannel } from "../../src/channels.js"
import { createClient as createEffectClient } from "../../src/effect.js"
import { ConfigurationError } from "../../src/errors.js"
import type { Guild, GuildMember, GuildRole } from "../../src/guilds.js"
import type { MessageCore } from "../../src/messages.js"
import type { WebSocketLike } from "../../src/rest.js"
import type { IdentifyCoordinator, SessionSnapshot, SessionStore } from "../../src/sharding.js"
import type { DirectMessageChannel, User } from "../../src/users.js"
import { bigIntJsonByteLength, BoundedExpiryStore } from "../../src/internal/bounded-expiry-store.js"
import { MessageCache } from "../../src/internal/cache.js"
import {
    cacheSnapshotSyncConfiguration,
    canonicalSnapshotInstanceKey,
    computeClientSnapshotFingerprint,
    exportClientSnapshot,
    importClientSnapshot,
    importClientSnapshotDetailed,
} from "../../src/internal/cache-snapshot.js"
import { ChannelCache } from "../../src/internal/channel-cache.js"
import { refillRestoredCaches, type ClientCacheStores } from "../../src/internal/client/caches.js"
import { connectClient, shutdownClient, type LifecycleHost } from "../../src/internal/client/lifecycle.js"
import { runShardingHook } from "../../src/internal/client/sharding-hook.js"
import {
    hydrateClientSnapshot,
    persistClientSnapshot,
    snapshotStoreTimeoutMs,
} from "../../src/internal/client/snapshot-lifecycle.js"
import { ClientState } from "../../src/internal/client/state.js"
import { GuildCache } from "../../src/internal/guild-cache.js"
import { gatewayUrl } from "../../src/internal/instance.js"
import { loggingConfiguration, type ClientLogger } from "../../src/internal/logging.js"
import { makeLogicalScheduler } from "../../src/internal/logical-scheduler.js"
import { Opcode } from "../../src/internal/protocol/gateway.js"
import { ScheduledTasks } from "../../src/internal/scheduled-tasks.js"
import { UserCache } from "../../src/internal/user-cache.js"
import { hostedDiscoveryDocument } from "../support/hosted-discovery.js"

const tempDirs: string[] = []

afterEach(async () => {
    for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "fluxerly-cache-snapshot-"))
    tempDirs.push(dir)
    return dir
}

function makeMessage(channelId: string, id: string, content: string, guildId = "100"): MessageCore {
    return Object.freeze({
        id,
        channelId,
        guildId,
        type: 0,
        content,
        author: Object.freeze({ id: "50", username: "author", isBot: false }),
    }) as MessageCore
}

function makeGuild(id: string, name: string): Guild {
    return Object.freeze({
        id,
        name,
        icon: null,
        banner: null,
        splash: null,
        ownerId: "1",
        features: Object.freeze([]),
    }) as unknown as Guild
}

function makeRole(guildId: string, id: string, position: number, permissions: bigint): GuildRole {
    return Object.freeze({
        id,
        guildId,
        name: `role-${id}`,
        color: 0,
        position,
        permissions,
        hoist: false,
        mentionable: false,
        managed: false,
    })
}

function makeChannel(guildId: string, id: string, allow: bigint, deny: bigint): GuildChannel {
    return Object.freeze({
        id,
        guildId,
        type: 0,
        name: `ch-${id}`,
        permissionOverwrites: Object.freeze([Object.freeze({ id: "50", type: "role" as const, allow, deny })]),
    }) as unknown as GuildChannel
}

function makeUser(id: string, username: string): User {
    return Object.freeze({
        id,
        username,
        discriminator: "0001",
        displayName: null,
        avatar: null,
        avatarColor: null,
        isBot: false,
        isSystem: false,
        flags: 0,
    })
}

function makeDm(id: string): DirectMessageChannel {
    return Object.freeze({
        id,
        type: "dm",
        recipients: Object.freeze([makeUser("30", "alice")]),
        name: null,
        icon: null,
        ownerId: null,
        nicknames: Object.freeze({}),
        lastMessageId: null,
    })
}

function makeStores(
    now: () => number,
    options: {
        readonly roleMaxEntries?: number
        readonly maxAgeMs?: number | null
    } = {},
): ClientCacheStores<MessageCore> {
    const maxAgeMs = options.maxAgeMs ?? null
    return {
        cache: new MessageCache<MessageCore>({ maxEntries: 100, maxBytes: 1_000_000, maxAgeMs }, () => undefined, now),
        resources: new GuildCache(
            {
                guilds: { maxEntries: 100, maxBytes: 1_000_000, maxAgeMs },
                members: { maxEntries: 100, maxBytes: 1_000_000, maxAgeMs },
                roles: { maxEntries: options.roleMaxEntries ?? 100, maxBytes: 1_000_000, maxAgeMs },
                emojis: { maxEntries: 100, maxBytes: 1_000_000, maxAgeMs },
                stickers: { maxEntries: 100, maxBytes: 1_000_000, maxAgeMs },
            },
            now,
        ),
        channelCache: new ChannelCache({ maxEntries: 100, maxBytes: 1_000_000, maxAgeMs }, now),
        userCache: new UserCache(
            {
                users: { maxEntries: 100, maxBytes: 1_000_000, maxAgeMs },
                directMessages: { maxEntries: 100, maxBytes: 1_000_000, maxAgeMs },
            },
            now,
        ),
    }
}

test("createFileCacheSnapshotStore round-trips BigInt fields atomically with 0700/0600 modes and safe errors", async () => {
    const root = await makeTempDir()
    const snapshotDir = join(root, "snapshots")
    const store = createFileCacheSnapshotStore(snapshotDir)
    const scope: CacheSnapshotScope = { totalShards: 2, shardIds: [0] }

    expect(await store.load(scope)).toBeUndefined()

    let now = 1_000
    const source = makeStores(() => now)
    const bigPerm = (1n << 60n) | 8n
    const allowBits = 1n << 35n
    const denyBits = 1n << 12n

    source.cache!.observe(makeMessage("200", "300", "hello"))
    source.resources!.complete(
        source.resources!.begin({ selection: { kind: "guilds", guildId: "100", id: "100" } }),
        makeGuild("100", "Alpha"),
    )
    source.resources!.complete(
        source.resources!.begin({ selection: { kind: "roles", guildId: "100" }, replace: true }),
        [makeRole("100", "1", 1, bigPerm), makeRole("100", "2", 2, 16n)],
    )
    source.channelCache!.event("guildChannelCreate", makeChannel("100", "200", allowBits, denyBits))
    source.userCache.complete(source.userCache.begin("users", { id: "30" }), [makeUser("30", "alice")])
    source.userCache.complete(source.userCache.begin("directMessages", { id: "40" }), [makeDm("40")])

    const exported = exportClientSnapshot(source, {
        totalShards: 2,
        shardIds: [0],
        messageFields: null,
        closingOrClosed: () => false,
        wallNow: () => 50_000,
    })

    // Direct serialize/deserialize round-trip
    const roundTripped = deserializeCacheSnapshot(serializeCacheSnapshot(exported))
    expect(roundTripped.entries.roles?.[0]?.value.permissions).toBe(bigPerm)
    expect(typeof roundTripped.entries.roles?.[0]?.value.permissions).toBe("bigint")

    await store.save(scope, exported)

    // Verify atomic file creation (no leftover .tmp files) and POSIX modes
    const files = await readdir(snapshotDir)
    expect(files).toEqual(["snapshot-t2-s0.json"])
    if (process.platform !== "win32") {
        expect((await stat(snapshotDir)).mode & 0o777).toBe(0o700)
        expect((await stat(join(snapshotDir, files[0]!))).mode & 0o777).toBe(0o600)
    }

    const loaded = await store.load(scope)
    expect(loaded).toBeDefined()
    expect(loaded!.entries.roles?.find((e) => e.value.id === "1")?.value.permissions).toBe(bigPerm)
    const loadedChannel = loaded!.entries.channels?.[0]?.value as {
        readonly permissionOverwrites: readonly { readonly allow: bigint; readonly deny: bigint }[]
    }
    expect(loadedChannel.permissionOverwrites[0]?.allow).toBe(allowBits)
    expect(loadedChannel.permissionOverwrites[0]?.deny).toBe(denyBits)

    // Hydrate into a fresh client store and verify deep-freeze + completeRoles
    const target = makeStores(() => now)
    const report = importClientSnapshot(
        target,
        {
            totalShards: 2,
            shardIds: [0],
            messageFields: null,
            closingOrClosed: () => false,
            wallNow: () => 50_100,
        },
        loaded,
    )
    expect(report).toEqual({ imported: 7, skipped: 0, rejected: false })
    expect(Object.isFrozen(target.resources!.peek("roles", "100", "1"))).toBe(true)
    expect(target.resources!.peek("roles", "100", "1")?.permissions).toBe(bigPerm)
    expect(target.resources!.hasCompleteRoles("100")).toBe(true)
    expect(target.resources!.getRoles("100")?.map((role) => role.id)).toEqual(["2", "1"])

    // Corrupt JSON produces sanitized Error naming only the file path, not its contents
    const secretMarker = "SENSITIVE_PAYLOAD_MARKER"
    await writeFile(join(snapshotDir, files[0]!), `{invalid ${secretMarker}`, "utf8")
    await expect(store.load(scope)).rejects.toThrow(/snapshot-t2-s0\.json is not valid JSON/)
    await expect(store.load(scope)).rejects.not.toThrow(secretMarker)

    // Invalid directory inputs throw ConfigurationError("snapshotStore")
    expect(() => createFileCacheSnapshotStore("")).toThrow(ConfigurationError)
    expect(() => createFileCacheSnapshotStore(new URL("https://example.test/cache"))).toThrow(ConfigurationError)
})

test("conflict fencing guarantees live writes and deletions always win over hydration unless overwriteExisting is true", () => {
    let now = 1_000
    const source = makeStores(() => now)
    source.cache!.observe(makeMessage("200", "300", "snapshot-msg"))
    source.cache!.observe(makeMessage("200", "301", "snapshot-msg-2"))
    source.resources!.complete(
        source.resources!.begin({ selection: { kind: "guilds", guildId: "100", id: "100" } }),
        makeGuild("100", "SnapshotGuild"),
    )
    source.resources!.complete(
        source.resources!.begin({ selection: { kind: "roles", guildId: "100" }, replace: true }),
        [makeRole("100", "1", 1, 8n), makeRole("100", "2", 2, 16n)],
    )
    source.channelCache!.event("guildChannelCreate", makeChannel("100", "200", 1n, 0n))
    source.userCache.complete(source.userCache.begin("users", { id: "30" }), [makeUser("30", "snapshot-user")])
    source.userCache.complete(source.userCache.begin("users", { id: "31" }), [makeUser("31", "uncontested-user")])

    const snapshot = exportClientSnapshot(source, {
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        closingOrClosed: () => false,
        wallNow: () => 10_000,
    })

    // Target receives live gateway/REST mutations BEFORE snapshot hydration
    const target = makeStores(() => now)
    target.cache!.observe(makeMessage("200", "300", "live-msg"))
    // Live deletion marks key touched even though entry is now absent
    target.resources!.delete("guilds", "100", "100")
    target.resources!.complete(
        target.resources!.begin({ selection: { kind: "roles", guildId: "100", id: "1" } }),
        makeRole("100", "1", 1, 999n),
    )
    target.channelCache!.event("guildChannelCreate", makeChannel("100", "200", 77n, 0n))
    target.userCache.complete(target.userCache.begin("users", { id: "30" }), [makeUser("30", "live-user")])

    const meta = {
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        closingOrClosed: () => false,
        wallNow: () => 10_500,
    }
    const defaultReport = importClientSnapshot(target, meta, snapshot)
    expect(defaultReport.rejected).toBe(false)
    // Live-touched entries kept their live values / deletion, while non-conflicting entries were imported
    expect(target.cache!.get({ channelId: "200", id: "300" })?.content).toBe("live-msg")
    expect(target.cache!.get({ channelId: "200", id: "301" })?.content).toBe("snapshot-msg-2")
    expect(target.resources!.peek("guilds", "100")).toBeUndefined()
    expect(target.resources!.peek("roles", "100", "1")?.permissions).toBe(999n)
    expect(target.resources!.peek("roles", "100", "2")?.permissions).toBe(16n)
    // Because role 1 had a live conflict, completeRoles must NOT be restored from the snapshot
    expect(target.resources!.hasCompleteRoles("100")).toBe(false)
    expect(target.userCache.peek("users", "30")?.username).toBe("live-user")
    expect(target.userCache.peek("users", "31")?.username).toBe("uncontested-user")

    // With overwriteExisting: true, snapshot replaces live entries and restores completeRoles
    const overwriteReport = importClientSnapshot(target, meta, snapshot, { overwriteExisting: true })
    expect(overwriteReport.rejected).toBe(false)
    expect(target.cache!.get({ channelId: "200", id: "300" })?.content).toBe("snapshot-msg")
    expect(target.resources!.peek("guilds", "100")?.name).toBe("SnapshotGuild")
    expect(target.resources!.peek("roles", "100", "1")?.permissions).toBe(8n)
    expect(target.resources!.hasCompleteRoles("100")).toBe(true)
    expect(target.userCache.peek("users", "30")?.username).toBe("snapshot-user")
})

test("envelope rejection, expired entries and completeRoles eviction guard behave strictly", () => {
    let now = 1_000
    const source = makeStores(() => now, { maxAgeMs: 5_000 })
    source.resources!.complete(
        source.resources!.begin({ selection: { kind: "roles", guildId: "100" }, replace: true }),
        [makeRole("100", "1", 1, 8n), makeRole("100", "2", 2, 16n)],
    )
    source.userCache.complete(source.userCache.begin("users", { id: "30" }), [makeUser("30", "expiring")])

    const snapshot = exportClientSnapshot(source, {
        totalShards: 1,
        shardIds: [0],
        messageFields: ["content"],
        closingOrClosed: () => false,
        wallNow: () => 20_000,
    })

    const target = makeStores(() => now, { maxAgeMs: 5_000 })
    const baseMeta = {
        totalShards: 1,
        shardIds: [0],
        messageFields: ["content"] as const,
        closingOrClosed: () => false,
        wallNow: () => 21_000,
    }

    // Reject bad version
    expect(
        importClientSnapshot(target, baseMeta, { ...snapshot, version: 2 } as unknown as CacheSnapshot).rejected,
    ).toBe(true)
    // Reject mismatched totalShards
    expect(importClientSnapshot(target, { ...baseMeta, totalShards: 4 }, snapshot).rejected).toBe(true)
    // Reject incompatible messageFields
    expect(importClientSnapshot(target, { ...baseMeta, messageFields: null }, snapshot).rejected).toBe(true)
    // Reject snapshot older than maxAgeMs
    expect(importClientSnapshot(target, baseMeta, snapshot, { maxAgeMs: 500 }).rejected).toBe(true)
    // Reject on closing/closed client
    expect(importClientSnapshot(target, { ...baseMeta, closingOrClosed: () => true }, snapshot).rejected).toBe(true)
    expect(target.userCache.peek("users", "30")).toBeUndefined()

    // Skip expired entries when wallNow is past expiresAt (exported at 20_000 with 5_000 TTL -> expires at 25_000)
    const expiredReport = importClientSnapshot(target, { ...baseMeta, wallNow: () => 26_000 }, snapshot)
    expect(expiredReport).toEqual({ imported: 0, skipped: 3, rejected: false })
    expect(target.userCache.peek("users", "30")).toBeUndefined()

    // Tight roleMaxEntries: 1 causes role 1 to be evicted when role 2 imports, so completeRoles must NOT be restored
    const tightTarget = makeStores(() => now, { roleMaxEntries: 1, maxAgeMs: 5_000 })
    const tightReport = importClientSnapshotDetailed(tightTarget, baseMeta, snapshot)
    expect(tightReport.report.rejected).toBe(false)
    expect(tightTarget.resources!.hasCompleteRoles("100")).toBe(false)
    expect(tightTarget.resources!.getRoles("100")).toBeUndefined()
})

test("cacheSnapshotSyncConfiguration validates store, intervalMs and maxSnapshotAgeMs", () => {
    const store = { load: async () => undefined, save: async () => undefined }
    expect(cacheSnapshotSyncConfiguration(undefined)).toBeUndefined()
    expect(cacheSnapshotSyncConfiguration(null)).toBeInstanceOf(ConfigurationError)
    expect((cacheSnapshotSyncConfiguration({ store: {} }) as ConfigurationError).field).toBe("snapshotStore")
    expect((cacheSnapshotSyncConfiguration({ store, intervalMs: 0 }) as ConfigurationError).field).toBe("intervalMs")
    expect((cacheSnapshotSyncConfiguration({ store, maxSnapshotAgeMs: -1 }) as ConfigurationError).field).toBe(
        "maxAgeMs",
    )

    const valid = cacheSnapshotSyncConfiguration({ store, intervalMs: 10_000, maxSnapshotAgeMs: 30_000 })
    expect(valid).not.toBeInstanceOf(ConfigurationError)
    expect(valid).toMatchObject({
        hydrateOnConnect: true,
        persistOnShutdown: true,
        intervalMs: 10_000,
        maxSnapshotAgeMs: 30_000,
    })
})

test("snapshot lifecycle helpers fail open with catalogued Warn codes on error or 5s timeout, and resume refill skips hydrated guilds", async () => {
    const records: { readonly code: string; readonly level: string }[] = []
    const logging = loggingConfiguration(
        {
            sink: (record: { readonly code: string; readonly level: string }) =>
                records.push({ code: record.code, level: record.level }),
        },
        false,
    ) as ClientLogger
    const plan = { totalShards: 1, shardIds: [0], identifyShards: false } as const

    // Timeout test using Effect TestClock + LogicalScheduler
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const scope = yield* Scope.Scope
                const logical = yield* makeLogicalScheduler(scope)
                const caches = makeStores(() => logical.now())

                const slowStore = {
                    load: () => new Promise<CacheSnapshot | undefined>(() => {}),
                    save: () => new Promise<void>(() => {}),
                }

                const loadFiber = yield* Effect.forkChild(
                    hydrateClientSnapshot({
                        caches,
                        snapshotSync: { store: slowStore },
                        plan,
                        messageFields: null,
                        closingOrClosed: () => false,
                        logging,
                        logical,
                        onHydrated: () => {},
                    }),
                )
                yield* TestClock.adjust(snapshotStoreTimeoutMs)
                expect(yield* Fiber.join(loadFiber)).toBe(false)

                const snapshot = exportClientSnapshot(caches, {
                    totalShards: 1,
                    shardIds: [0],
                    messageFields: null,
                    closingOrClosed: () => false,
                })
                const saveFiber = yield* Effect.forkChild(
                    persistClientSnapshot({
                        store: slowStore,
                        scope: { totalShards: 1, shardIds: [0] },
                        snapshot,
                        logging,
                        logical,
                        reason: "shutdown",
                    }),
                )
                yield* TestClock.adjust(snapshotStoreTimeoutMs)
                yield* Fiber.join(saveFiber)

                // Resume refill skips freshly hydrated guild "100" while still fetching unhydrated guild "200"
                const fetchedGuilds: string[] = []
                yield* refillRestoredCaches({
                    shards: new Set([0]),
                    plan,
                    resources: caches.resources,
                    channelCache: caches.channelCache,
                    logical,
                    logging,
                    skipGuild: (guildId) => guildId === "100",
                    guild: (operation, build) => {
                        if (operation === "guilds.fetchPage") {
                            return Effect.succeed([makeGuild("100", "Hydrated"), makeGuild("200", "Fresh")] as never)
                        }
                        const request = build()
                        if ("guildId" in request) fetchedGuilds.push(`${operation}:${request.guildId}`)
                        return Effect.succeed(
                            (operation === "roles.fetchAll" ? [] : makeGuild("200", "Fresh")) as never,
                        )
                    },
                    channel: (operation, build) => {
                        const request = build()
                        if ("majorId" in request) fetchedGuilds.push(`${operation}:${request.majorId}`)
                        return Effect.succeed([] as never)
                    },
                })
                expect(fetchedGuilds).toEqual(["guilds.fetch:200", "roles.fetchAll:200", "channels.fetchAll:200"])
            }),
        ).pipe(Effect.provide(TestClock.layer())),
    )

    expect(records.some((r) => r.code === "cache.snapshotLoadFailed" && r.level === "warn")).toBe(true)
    expect(records.some((r) => r.code === "cache.snapshotSaveFailed" && r.level === "warn")).toBe(true)
})

test("runShardingHook executes Effect-native sharding hooks with captured services and falls back cleanly for Promises", async () => {
    class PermitTag extends Context.Service<PermitTag, { readonly label: string }>()("PermitTag") {}
    const creationContext = Context.make(PermitTag, { label: "distributed-lock" }) as unknown as Context.Context<never>

    // Effect-native hook reads captured service from creationContext while keeping live fiber Clock
    const effectResult = await Effect.runPromise(
        Effect.gen(function* () {
            const seen = yield* runShardingHook<string>(
                () =>
                    Effect.gen(function* () {
                        const tag = yield* PermitTag
                        const now = yield* Clock.currentTimeMillis
                        return `${tag.label}:${now}`
                    }),
                creationContext,
            )
            return seen
        }).pipe(Effect.provide(TestClock.layer())),
    )
    expect(effectResult).toBe("distributed-lock:0")

    // Promise hook falls back via Effect.tryPromise and aborts its AbortSignal on interruption
    const aborted = Deferred.makeUnsafe<void>()
    await Effect.runPromise(
        Effect.gen(function* () {
            const fiber = yield* Effect.forkChild(
                runShardingHook<void>(
                    (signal) =>
                        new Promise<void>((_resolve, reject) => {
                            signal.addEventListener("abort", () => {
                                Deferred.doneUnsafe(aborted, Effect.void)
                                reject(new Error("aborted"))
                            })
                        }),
                    creationContext,
                ),
            )
            yield* Effect.yieldNow
            yield* Fiber.interrupt(fiber)
            yield* Deferred.await(aborted)
        }),
    )

    // Synchronous throws and Effect failures surface as typed failures
    const syncExit = await Effect.runPromise(
        Effect.exit(
            runShardingHook<void>(() => {
                throw new Error("sync-boom")
            }),
        ),
    )
    expect(Exit.isFailure(syncExit)).toBe(true)
})

test("lifecycle connectClient and shutdownClient hydrate before startup, persist periodically and save before caches close", async () => {
    const timeline: string[] = []
    const savedSnapshots: CacheSnapshot<MessageCore>[] = []

    const seedStores = makeStores(() => 0)
    seedStores.userCache.complete(seedStores.userCache.begin("users", { id: "77" }), [makeUser("77", "hydrated-user")])
    const initialSnapshot = exportClientSnapshot(seedStores, {
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        closingOrClosed: () => false,
    })

    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const scope = yield* Scope.Scope
                const logical = yield* makeLogicalScheduler(scope)
                const logging = loggingConfiguration({ sink: () => {} }, false) as ClientLogger
                const caches = makeStores(() => logical.now())
                const plan = { totalShards: 1, shardIds: [0], identifyShards: false } as const
                const tasks = new ScheduledTasks(
                    logical,
                    { report: () => {}, shutdown: () => Effect.void, owns: () => false } as never,
                    logging,
                )
                const state = new ClientState<MessageCore>({
                    configuration: {
                        instance: { bootstrap: "https://fluxer.com/.well-known/fluxer" },
                        sharding: plan,
                    } as never,
                    resources: {
                        ...caches,
                        counts: { close: () => {}, detach: () => {} },
                        memberChunks: { close: () => {}, detach: () => {} },
                        presence: { close: () => {}, detach: () => {} },
                    } as never,
                    scaleRest: () => {},
                })
                state.adoptPlan(plan, "Disconnected")

                const host: LifecycleHost<MessageCore> = {
                    state,
                    sharding: {
                        recordHydratedSnapshot: () => timeline.push("hydrated"),
                        supervise: (_cfg: unknown, startup: Deferred.Deferred<void, unknown>) =>
                            Effect.gen(function* () {
                                timeline.push(`supervise:${caches.userCache.peek("users", "77")?.username ?? "miss"}`)
                                state.setLiveState("Connected")
                                Deferred.doneUnsafe(startup, Effect.void)
                                return yield* Effect.never
                            }),
                    } as never,
                    identity: { logConnected: () => {} } as never,
                    scope,
                    logical,
                    logging,
                    instance: { shutdown: () => Effect.void } as never,
                    events: {
                        stop: () => {},
                        shutdown: () => Effect.void,
                        ownsHandler: () => false,
                        callbackRuns: {},
                    } as never,
                    tasks,
                    rest: { stop: () => {}, shutdown: () => Effect.void, inFlight: () => [] } as never,
                    failures: { shutdown: () => Effect.void, owns: () => false } as never,
                    messageCollectors: new Set(),
                    reactionCollectors: new Set(),
                    typingClosed: Deferred.makeUnsafe<void>(),
                    typing: new Map(),
                    caches,
                    snapshotSync: {
                        store: {
                            load: async () => {
                                timeline.push("load")
                                return initialSnapshot
                            },
                            save: async (_scope, snapshot) => {
                                timeline.push(`save:${snapshot.entries.users?.length ?? 0}`)
                                savedSnapshots.push(snapshot)
                            },
                        },
                        hydrateOnConnect: true,
                        persistOnShutdown: true,
                        intervalMs: 1_000,
                    },
                    messageFields: null,
                    finish: () => state.finish(() => {}),
                }

                yield* connectClient(host)
                // Add a new live user after startup so periodic & shutdown snapshots capture it
                caches.userCache.complete(caches.userCache.begin("users", { id: "88" }), [makeUser("88", "live-user")])

                // Advance logical clock to trigger one periodic snapshot persist via ScheduledTasks
                yield* TestClock.adjust(1_000)
                yield* Effect.yieldNow

                // Graceful shutdown must capture both users BEFORE enterClosing clears caches
                yield* shutdownClient(host)
                expect(caches.userCache.peek("users", "77")).toBeUndefined()
                expect(caches.userCache.peek("users", "88")).toBeUndefined()
            }),
        ).pipe(Effect.provide(TestClock.layer())),
    )

    expect(timeline.slice(0, 3)).toEqual(["load", "hydrated", "supervise:hydrated-user"])
    expect(savedSnapshots.length).toBeGreaterThanOrEqual(2)
    // Both periodic and shutdown snapshots captured both users (77 + 88) before caches were cleared
    const finalSnapshot = savedSnapshots.at(-1)!
    expect(finalSnapshot.entries.users?.map((entry) => entry.key).sort()).toEqual(["77", "88"])
})

test("Effect-native IdentifyCoordinator and SessionStore hooks execute in Effect with creation services", async () => {
    class ShardEnv extends Context.Service<ShardEnv, { readonly tag: string }>()("ShardEnv") {}
    const events: string[] = []
    let savedSession: SessionSnapshot | undefined

    const effectIdentify: EffectIdentifyCoordinator<never, ShardEnv> = {
        permit: (shardId, totalShards) =>
            Effect.gen(function* () {
                const env = yield* ShardEnv
                events.push(`permit:${env.tag}:${shardId}/${totalShards}`)
            }),
    }
    const effectSessions: EffectSessionStore<never, ShardEnv> = {
        load: (shardId) =>
            Effect.gen(function* () {
                const env = yield* ShardEnv
                events.push(`load:${env.tag}:${shardId}`)
                return undefined
            }),
        save: (shardId, snapshot) =>
            Effect.gen(function* () {
                const env = yield* ShardEnv
                events.push(`save:${env.tag}:${shardId}:${snapshot.sessionId}`)
                savedSession = snapshot
            }),
    }

    const fakeSocket = (): WebSocketLike => {
        const emitter = new EventEmitter()
        const socket: WebSocketLike & { readyState: number } = {
            readyState: 0,
            send(data, callback) {
                callback()
                const text = typeof data === "string" ? data : new TextDecoder().decode(data)
                const frame = JSON.parse(text) as { op: number }
                if (frame.op === Opcode.identify) {
                    queueMicrotask(() => {
                        emitter.emit(
                            "message",
                            JSON.stringify({
                                op: Opcode.dispatch,
                                s: 1,
                                t: "READY",
                                d: {
                                    session_id: "effect-sess-1",
                                    user: { id: "1", username: "bot", discriminator: "0001" },
                                    guilds: [],
                                },
                            }),
                            false,
                        )
                    })
                }
            },
            close(code) {
                socket.readyState = 3
                queueMicrotask(() => emitter.emit("close", code))
            },
            terminate() {
                socket.readyState = 3
                queueMicrotask(() => emitter.emit("close", 1006))
            },
            on: ((event: string, listener: (...args: unknown[]) => void) => {
                emitter.on(event, listener)
                return socket
            }) as WebSocketLike["on"],
            once: ((event: string, listener: (...args: unknown[]) => void) => {
                emitter.once(event, listener)
                return socket
            }) as WebSocketLike["once"],
            off: ((event: string, listener: (...args: unknown[]) => void) => {
                emitter.off(event, listener)
                return socket
            }) as WebSocketLike["off"],
        }
        queueMicrotask(() => {
            socket.readyState = 1
            emitter.emit("message", JSON.stringify({ op: Opcode.hello, d: { heartbeat_interval: 45_000 } }), false)
        })
        return socket
    }

    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const client = yield* createEffectClient({
                    token: "fixture-only-not-a-credential",
                    logging: { sink: () => {} },
                    sharding: {
                        totalShards: 1,
                        identify: effectIdentify as unknown as IdentifyCoordinator,
                        sessions: effectSessions as unknown as SessionStore,
                    },
                    transport: {
                        fetch: async () => Response.json(hostedDiscoveryDocument),
                        webSocket: () => fakeSocket(),
                    },
                })
                yield* client.connect()
                yield* client.shutdown()
            }),
        ).pipe(Effect.provideService(ShardEnv, { tag: "cluster-a" })),
    )

    expect(events).toEqual(["load:cluster-a:0", "permit:cluster-a:0/1", "save:cluster-a:0:effect-sess-1"])
    expect(savedSession?.sessionId).toBe("effect-sess-1")
    expect(savedSession?.totalShards).toBe(1)
})

test("createFileCacheSnapshotStore rejects path traversal and invalid scope values on load and save", async () => {
    const parent = await mkdtemp(join(tmpdir(), "fluxerly-snap-traverse-"))
    tempDirs.push(parent)
    const dir = join(parent, "store")
    const store = createFileCacheSnapshotStore(dir)
    const validSnapshot = exportClientSnapshot(
        makeStores(() => 0),
        {
            totalShards: 1,
            shardIds: [0],
            messageFields: null,
            closingOrClosed: () => false,
        },
    )

    const badScopes: readonly unknown[] = [
        null,
        { totalShards: "../pwn", shardIds: [0] },
        { totalShards: 0, shardIds: [0] },
        { totalShards: -1, shardIds: [0] },
        { totalShards: 1.5, shardIds: [0] },
        { totalShards: 2, shardIds: ["../escape"] },
        { totalShards: 2, shardIds: ["0/../../x"] },
        { totalShards: 2, shardIds: [-1] },
        { totalShards: 2, shardIds: [0.5] },
        { totalShards: 2, shardIds: [] },
        { totalShards: 2, shardIds: new Array(1) },
    ]
    for (const bad of badScopes) {
        await expect(store.load(bad as CacheSnapshotScope)).rejects.toBeInstanceOf(ConfigurationError)
        await expect(store.save(bad as CacheSnapshotScope, validSnapshot)).rejects.toBeInstanceOf(ConfigurationError)
    }
    expect(await readdir(parent)).toEqual([])
})

test("createFileCacheSnapshotStore serializes writes with monotonic sequence across backward clock skew and hashes long shardIds", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fluxerly-snap-order-"))
    tempDirs.push(dir)
    const store = createFileCacheSnapshotStore(dir)
    const scope: CacheSnapshotScope = { totalShards: 1, shardIds: [0] }

    const firstStores = makeStores(() => 0)
    firstStores.userCache.complete(firstStores.userCache.begin("users", { id: "1" }), [makeUser("1", "first")])
    const firstSnapshot = {
        ...exportClientSnapshot(firstStores, {
            totalShards: 1,
            shardIds: [0],
            messageFields: null,
            closingOrClosed: () => false,
        }),
        exportedAt: 2_000,
    }

    const skewedStores = makeStores(() => 0)
    skewedStores.userCache.complete(skewedStores.userCache.begin("users", { id: "1" }), [makeUser("1", "after-ntp")])
    const skewedSnapshot = {
        ...exportClientSnapshot(skewedStores, {
            totalShards: 1,
            shardIds: [0],
            messageFields: null,
            closingOrClosed: () => false,
        }),
        // Earlier wall-clock timestamp simulating a backward NTP adjustment
        exportedAt: 1_000,
    }

    // Concurrent writes serialize in monotonic call order so the later save wins even when exportedAt stepped backward
    await Promise.all([store.save(scope, firstSnapshot), store.save(scope, skewedSnapshot)])
    const loaded = await store.load(scope)
    expect(loaded?.exportedAt).toBe(1_000)
    expect(loaded?.entries.users?.[0]?.value.username).toBe("after-ntp")

    // A later sequential write with an even earlier wall-clock exportedAt is still persisted
    const laterSkewed = { ...skewedSnapshot, exportedAt: 500 }
    await store.save(scope, laterSkewed)
    const loadedAgain = await store.load(scope)
    expect(loadedAgain?.exportedAt).toBe(500)

    // Scopes with > 16 shards hash the filename with SHA-256 so NAME_MAX never triggers ENAMETOOLONG
    const wideShardIds = Array.from({ length: 64 }, (_, index) => index)
    const wideScope: CacheSnapshotScope = { totalShards: 64, shardIds: wideShardIds }
    const wideSnapshot = { ...firstSnapshot, totalShards: 64, shardIds: wideShardIds }
    await store.save(wideScope, wideSnapshot)
    const loadedWide = await store.load(wideScope)
    expect(loadedWide?.shardIds).toEqual(wideShardIds)
    const files = await readdir(dir)
    const wideFile = files.find((name) => name.startsWith("snapshot-t64-"))
    expect(wideFile).toBeDefined()
    expect(wideFile!.length).toBeLessThan(80)
    expect(wideFile).toMatch(/^snapshot-t64-[0-9a-f]{32}\.json$/)
})

test("shutdown waits for an in-flight periodic snapshot save before writing the final shutdown snapshot", async () => {
    const timeline: string[] = []
    const periodicEntered = Promise.withResolvers<void>()
    const releasePeriodic = Promise.withResolvers<void>()
    let saveCalls = 0

    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const scope = yield* Scope.Scope
                const logical = yield* makeLogicalScheduler(scope)
                const logging = loggingConfiguration({ sink: () => {} }, false) as ClientLogger
                const caches = makeStores(() => logical.now())
                const plan = { totalShards: 1, shardIds: [0], identifyShards: false } as const
                const tasks = new ScheduledTasks(
                    logical,
                    { report: () => {}, shutdown: () => Effect.void, owns: () => false } as never,
                    logging,
                )
                const state = new ClientState<MessageCore>({
                    configuration: {
                        instance: { bootstrap: "https://fluxer.com/.well-known/fluxer" },
                        sharding: plan,
                    } as never,
                    resources: {
                        ...caches,
                        counts: { close: () => {}, detach: () => {} },
                        memberChunks: { close: () => {}, detach: () => {} },
                        presence: { close: () => {}, detach: () => {} },
                    } as never,
                    scaleRest: () => {},
                })
                state.adoptPlan(plan, "Disconnected")

                const host: LifecycleHost<MessageCore> = {
                    state,
                    sharding: {
                        recordHydratedSnapshot: () => {},
                        supervise: (_cfg: unknown, startup: Deferred.Deferred<void, unknown>) =>
                            Effect.gen(function* () {
                                state.setLiveState("Connected")
                                Deferred.doneUnsafe(startup, Effect.void)
                                return yield* Effect.never
                            }),
                    } as never,
                    identity: { logConnected: () => {} } as never,
                    scope,
                    logical,
                    logging,
                    instance: { shutdown: () => Effect.void } as never,
                    events: {
                        stop: () => {},
                        shutdown: () => Effect.void,
                        ownsHandler: () => false,
                        callbackRuns: {},
                    } as never,
                    tasks,
                    rest: { stop: () => {}, shutdown: () => Effect.void, inFlight: () => [] } as never,
                    failures: { shutdown: () => Effect.void, owns: () => false } as never,
                    messageCollectors: new Set(),
                    reactionCollectors: new Set(),
                    typingClosed: Deferred.makeUnsafe<void>(),
                    typing: new Map(),
                    caches,
                    snapshotSync: {
                        store: {
                            load: async () => undefined,
                            save: async (_scope, snapshot) => {
                                saveCalls += 1
                                const call = saveCalls
                                const count = snapshot.entries.users?.length ?? 0
                                timeline.push(`start:${call}:${count}`)
                                if (call === 1) {
                                    periodicEntered.resolve()
                                    await releasePeriodic.promise
                                }
                                timeline.push(`end:${call}:${count}`)
                            },
                        },
                        hydrateOnConnect: false,
                        persistOnShutdown: true,
                        intervalMs: 1_000,
                    },
                    messageFields: null,
                    finish: () => state.finish(() => {}),
                }

                yield* connectClient(host)
                caches.userCache.complete(caches.userCache.begin("users", { id: "1" }), [makeUser("1", "one")])

                // Trigger periodic save (in-flight and paused)
                yield* TestClock.adjust(1_000)
                yield* Effect.promise(() => periodicEntered.promise)

                // Mutate cache and begin shutdown while periodic save is still running
                caches.userCache.complete(caches.userCache.begin("users", { id: "2" }), [makeUser("2", "two")])
                const shuttingDown = yield* Effect.forkChild(shutdownClient(host))
                yield* Effect.yieldNow
                // Shutdown save must NOT have started while periodic save is in flight
                expect(timeline).toEqual(["start:1:1"])

                releasePeriodic.resolve()
                yield* Fiber.join(shuttingDown)
            }),
        ).pipe(Effect.provide(TestClock.layer())),
    )

    expect(timeline).toEqual(["start:1:1", "end:1:1", "start:2:2", "end:2:2"])
})

test("malformed role entries, empty role slices and uncached live role mutations guard completeRoles", () => {
    const meta = {
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        closingOrClosed: () => false,
    } as const
    const source = makeStores(() => 0)
    const guild = makeGuild("100", "Guild")
    const r1 = makeRole("100", "1", 1, 0n)
    const r2 = makeRole("100", "2", 2, 0n)
    source.resources!.complete(
        source.resources!.begin({ selection: { kind: "guilds", guildId: "100", id: "100" } }),
        guild,
    )
    source.resources!.complete(
        source.resources!.begin({ selection: { kind: "roles", guildId: "100" }, replace: true }),
        [r1, r2],
    )

    const exported = exportClientSnapshot(source, meta)

    // 1. Corrupting one role entry drops that guild from completeRoleGuildIds
    const corruptedJson = JSON.parse(serializeCacheSnapshot(exported)) as {
        entries: { roles: Array<{ key: string; value: unknown; expiresAt: number | null }> }
    }
    corruptedJson.entries.roles[1] = { key: "100:2", value: { invalid: true }, expiresAt: null }
    const parsedCorrupted = deserializeCacheSnapshot(JSON.stringify(corruptedJson))
    expect(parsedCorrupted).toBeDefined()
    const targetCorrupted = makeStores(() => 0)
    importClientSnapshot(targetCorrupted, meta, parsedCorrupted!)
    expect(targetCorrupted.resources!.hasCompleteRoles("100")).toBe(false)
    expect(targetCorrupted.resources!.peek("roles", "100", "1")?.id).toBe("1")

    // 2. Empty role slice never restores completeRoles even if completeRoleGuildIds lists the guild
    const emptyRolesSnapshot: CacheSnapshot<MessageCore> = {
        ...exported,
        entries: { ...exported.entries, roles: [] },
        completeRoleGuildIds: ["100"],
    }
    const targetEmpty = makeStores(() => 0)
    importClientSnapshot(targetEmpty, meta, emptyRolesSnapshot)
    expect(targetEmpty.resources!.hasCompleteRoles("100")).toBe(false)

    // 3. A live guildRoleCreate for an uncached role marks guild roles live-touched so hydration does not claim completeRoles
    const targetLive = makeStores(() => 0)
    targetLive.resources!.event("guildRoleCreate", makeRole("100", "99", 99, 0n))
    importClientSnapshot(targetLive, meta, exported)
    expect(targetLive.resources!.hasCompleteRoles("100")).toBe(false)
    expect(targetLive.resources!.peek("roles", "100", "99")?.id).toBe("99")
})

test("GuildCache.importEntries handles pre-existing extra roles for completeRoleGuildIds in both overwriteExisting modes", () => {
    const meta = {
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        closingOrClosed: () => false,
    } as const
    const source = makeStores(() => 0)
    const r1 = makeRole("100", "1", 1, 0n)
    const r2 = makeRole("100", "2", 2, 0n)
    source.resources!.complete(
        source.resources!.begin({ selection: { kind: "roles", guildId: "100" }, replace: true }),
        [r1, r2],
    )
    const exported = exportClientSnapshot(source, meta)
    expect(exported.completeRoleGuildIds).toEqual(["100"])

    // Seed an earlier partial snapshot holding an extra stale role "99" (no liveTouchedGuilds mark)
    const staleSource = makeStores(() => 0)
    const staleRole = makeRole("100", "99", 99, 0n)
    staleSource.resources!.complete(
        staleSource.resources!.begin({ selection: { kind: "roles", guildId: "100", id: "99" } }),
        staleRole,
    )
    const staleSnapshot = exportClientSnapshot(staleSource, meta)

    // Mode 1: overwriteExisting: false must NOT mark completeRoles when pre-existing extra role "99" stays cached
    const mergeTarget = makeStores(() => 0)
    importClientSnapshot(mergeTarget, meta, staleSnapshot)
    expect(mergeTarget.resources!.peek("roles", "100", "99")?.id).toBe("99")
    importClientSnapshot(mergeTarget, meta, exported, { overwriteExisting: false })
    expect(mergeTarget.resources!.hasCompleteRoles("100")).toBe(false)
    expect(mergeTarget.resources!.getRoles("100")).toBeUndefined()
    expect(mergeTarget.resources!.peek("roles", "100", "99")?.id).toBe("99")
    expect(mergeTarget.resources!.peek("roles", "100", "1")?.id).toBe("1")
    expect(mergeTarget.resources!.peek("roles", "100", "2")?.id).toBe("2")

    // Mode 2: overwriteExisting: true clears pre-existing extra role "99" and restores completeRoles cleanly
    const overwriteTarget = makeStores(() => 0)
    importClientSnapshot(overwriteTarget, meta, staleSnapshot)
    expect(overwriteTarget.resources!.peek("roles", "100", "99")?.id).toBe("99")
    importClientSnapshot(overwriteTarget, meta, exported, { overwriteExisting: true })
    expect(overwriteTarget.resources!.hasCompleteRoles("100")).toBe(true)
    expect(overwriteTarget.resources!.peek("roles", "100", "99")).toBeUndefined()
    expect(overwriteTarget.resources!.getRoles("100")?.map((role) => role.id)).toEqual(["2", "1"])
})

test("shutdown persists cache snapshot before Closed emits and waitForClose resolves, closes services once and bounds hung periodic save by drain deadline", async () => {
    const timeline: string[] = []
    let serviceShutdownCalls = 0
    let finishCalls = 0
    const periodicEntered = Promise.withResolvers<void>()

    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const scope = yield* Scope.Scope
                const logical = yield* makeLogicalScheduler(scope)
                const logging = loggingConfiguration({ sink: () => {} }, false) as ClientLogger
                const caches = makeStores(() => logical.now())
                const plan = { totalShards: 1, shardIds: [0], identifyShards: false } as const
                const tasks = new ScheduledTasks(
                    logical,
                    { report: () => {}, shutdown: () => Effect.void, owns: () => false } as never,
                    logging,
                )
                const state = new ClientState<MessageCore>({
                    configuration: {
                        instance: { bootstrap: "https://fluxer.com/.well-known/fluxer" },
                        sharding: plan,
                    } as never,
                    resources: {
                        ...caches,
                        counts: { close: () => {}, detach: () => {} },
                        memberChunks: { close: () => {}, detach: () => {} },
                        presence: { close: () => {}, detach: () => {} },
                    } as never,
                    scaleRest: () => {},
                })
                state.adoptPlan(plan, "Disconnected")

                let saveCalls = 0
                const host: LifecycleHost<MessageCore> = {
                    state,
                    sharding: {
                        recordHydratedSnapshot: () => {},
                        supervise: (_cfg: unknown, startup: Deferred.Deferred<void, unknown>) =>
                            Effect.gen(function* () {
                                state.setLiveState("Connected")
                                Deferred.doneUnsafe(startup, Effect.void)
                                return yield* Effect.never
                            }),
                    } as never,
                    identity: { logConnected: () => {} } as never,
                    scope,
                    logical,
                    logging,
                    instance: { shutdown: () => Effect.void } as never,
                    events: {
                        seal: () => {},
                        drainState: () => ({ running: 0, waiting: 0 }),
                        progress: () => Effect.void,
                        stop: () => {},
                        shutdown: () =>
                            Effect.sync(() => {
                                serviceShutdownCalls += 1
                            }),
                        ownsHandler: () => false,
                        callbackRuns: {},
                    } as never,
                    tasks,
                    rest: { stop: () => {}, shutdown: () => Effect.void, inFlight: () => [] } as never,
                    failures: { shutdown: () => Effect.void, owns: () => false } as never,
                    messageCollectors: new Set(),
                    reactionCollectors: new Set(),
                    typingClosed: Deferred.makeUnsafe<void>(),
                    typing: new Map(),
                    caches,
                    snapshotSync: {
                        store: {
                            load: async () => undefined,
                            save: async () => {
                                saveCalls += 1
                                if (saveCalls === 1) {
                                    // Hung periodic save that never resolves
                                    periodicEntered.resolve()
                                    await new Promise<void>(() => {})
                                }
                                timeline.push(`snapshotSaved:state=${state.connectionState}`)
                            },
                        },
                        hydrateOnConnect: false,
                        persistOnShutdown: true,
                        intervalMs: 1_000,
                    },
                    messageFields: null,
                    finish: () => {
                        finishCalls += 1
                        state.finish(() => {})
                    },
                }

                yield* connectClient(host)
                state.subscribe((next) => {
                    if (next === "Closed") timeline.push("state:Closed")
                })
                const waitForCloseFiber = yield* Effect.forkChild(
                    Deferred.await(state.terminal).pipe(
                        Effect.tap(() => Effect.sync(() => timeline.push("terminal:resolved"))),
                    ),
                )

                caches.userCache.complete(caches.userCache.begin("users", { id: "1" }), [makeUser("1", "one")])
                // Start hung periodic save
                yield* TestClock.adjust(1_000)
                yield* Effect.promise(() => periodicEntered.promise)

                // Draining shutdown with 200 ms drain budget: Once drain expires, shutdown does NOT wait 5_000 ms for the hung periodic save
                const shuttingDown = yield* Effect.forkChild(shutdownClient(host, 200))
                yield* Effect.yieldNow
                expect(timeline).toEqual([])
                yield* TestClock.adjust(200)
                yield* Fiber.join(shuttingDown)
                yield* Fiber.join(waitForCloseFiber)
            }),
        ).pipe(Effect.provide(TestClock.layer())),
    )

    expect(serviceShutdownCalls).toBe(1)
    expect(finishCalls).toBe(1)
    expect(timeline[0]).toBe("snapshotSaved:state=Closing")
    expect(timeline.indexOf("snapshotSaved:state=Closing")).toBeLessThan(timeline.indexOf("state:Closed"))
    expect(timeline.indexOf("snapshotSaved:state=Closing")).toBeLessThan(timeline.indexOf("terminal:resolved"))
})

test("EffectSessionStore runs inside a fresh per-invocation Scope even during outer client Scope finalization", async () => {
    class StoreEnv extends Context.Service<StoreEnv, { readonly label: string }>()("StoreEnv") {}
    const trace: string[] = []
    let savedSession: SessionSnapshot | undefined

    const scopedSessions: EffectSessionStore<never, StoreEnv | Scope.Scope> = {
        load: () =>
            Effect.gen(function* () {
                const env = yield* StoreEnv
                yield* Effect.acquireRelease(
                    Effect.sync(() => trace.push(`load-acquire:${env.label}`)),
                    () => Effect.sync(() => trace.push(`load-release:${env.label}`)),
                )
                return undefined
            }),
        save: (_shardId, snapshot) =>
            Effect.gen(function* () {
                const env = yield* StoreEnv
                yield* Effect.acquireRelease(
                    Effect.sync(() => trace.push(`save-acquire:${env.label}`)),
                    () => Effect.sync(() => trace.push(`save-release:${env.label}`)),
                )
                savedSession = snapshot
            }),
    }

    const fakeSocket = (): WebSocketLike => {
        const emitter = new EventEmitter()
        const socket: WebSocketLike & { readyState: number } = {
            readyState: 0,
            send(data, callback) {
                callback()
                const text = typeof data === "string" ? data : new TextDecoder().decode(data)
                const frame = JSON.parse(text) as { op: number }
                if (frame.op === Opcode.identify) {
                    queueMicrotask(() => {
                        emitter.emit(
                            "message",
                            JSON.stringify({
                                op: Opcode.dispatch,
                                s: 1,
                                t: "READY",
                                d: {
                                    session_id: "scoped-session-1",
                                    user: { id: "1", username: "bot", discriminator: "0001" },
                                    guilds: [],
                                },
                            }),
                            false,
                        )
                    })
                }
            },
            close(code) {
                socket.readyState = 3
                queueMicrotask(() => emitter.emit("close", code))
            },
            terminate() {
                socket.readyState = 3
                queueMicrotask(() => emitter.emit("close", 1006))
            },
            on: ((event: string, listener: (...args: unknown[]) => void) => {
                emitter.on(event, listener)
                return socket
            }) as WebSocketLike["on"],
            once: ((event: string, listener: (...args: unknown[]) => void) => {
                emitter.once(event, listener)
                return socket
            }) as WebSocketLike["once"],
            off: ((event: string, listener: (...args: unknown[]) => void) => {
                emitter.off(event, listener)
                return socket
            }) as WebSocketLike["off"],
        }
        queueMicrotask(() => {
            socket.readyState = 1
            emitter.emit("message", JSON.stringify({ op: Opcode.hello, d: { heartbeat_interval: 45_000 } }), false)
        })
        return socket
    }

    // Do NOT call client.shutdown() manually: Let Effect.scoped's closing outer Scope trigger shutdown and sessions.save
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const client = yield* createEffectClient({
                    token: "fixture-only-not-a-credential",
                    logging: { sink: () => {} },
                    sharding: {
                        totalShards: 1,
                        sessions: scopedSessions as unknown as SessionStore,
                    },
                    transport: {
                        fetch: async () => Response.json(hostedDiscoveryDocument),
                        webSocket: () => fakeSocket(),
                    },
                })
                yield* client.connect()
            }),
        ).pipe(Effect.provideService(StoreEnv, { label: "scoped-store" })),
    )

    expect(savedSession?.sessionId).toBe("scoped-session-1")
    expect(trace).toEqual([
        "load-acquire:scoped-store",
        "load-release:scoped-store",
        "save-acquire:scoped-store",
        "save-release:scoped-store",
    ])
})

test("cache snapshots bind to bot and instance identity, isolate shared directories and reject invalid clientFingerprint", async () => {
    const prodKey = canonicalSnapshotInstanceKey("https://fluxer.com/.well-known/fluxer")
    const stagingKey = canonicalSnapshotInstanceKey("https://staging.example.test")
    const botAProd = computeClientSnapshotFingerprint(prodKey, "bot-a-token-fixture")
    const botBProd = computeClientSnapshotFingerprint(prodKey, "bot-b-token-fixture")
    const botAStaging = computeClientSnapshotFingerprint(stagingKey, "bot-a-token-fixture")

    expect(botAProd).toMatch(/^[0-9a-f]{64}$/)
    expect(botAProd).not.toBe(botBProd)
    expect(botAProd).not.toBe(botAStaging)
    expect(botAProd).not.toContain("bot-a-token-fixture")

    // Invalid and path-traversal clientFingerprint values are rejected by createFileCacheSnapshotStore
    const dir = await makeTempDir()
    const store = createFileCacheSnapshotStore(dir)
    const emptySnapshot = exportClientSnapshot(
        makeStores(() => 0),
        {
            totalShards: 1,
            shardIds: [0],
            messageFields: null,
            closingOrClosed: () => false,
        },
    )
    const badFingerprints: readonly unknown[] = [
        "../escape0123456789",
        "0123456789abcdef/../../x",
        "short",
        "ABCDEF0123456789",
        "0".repeat(65),
        "",
        123,
    ]
    for (const bad of badFingerprints) {
        const scope = { totalShards: 1, shardIds: [0], clientFingerprint: bad } as unknown as CacheSnapshotScope
        await expect(store.load(scope)).rejects.toBeInstanceOf(ConfigurationError)
        await expect(store.save(scope, emptySnapshot)).rejects.toBeInstanceOf(ConfigurationError)
    }
    expect(await readdir(dir)).toEqual([])

    // Separate bots and instances sharing one directory write separate files and reject cross-import
    const sharedDir = join(dir, "shared")
    const sharedStore = createFileCacheSnapshotStore(sharedDir)

    const sourceA = makeStores(() => 0)
    sourceA.userCache.complete(sourceA.userCache.begin("users", { id: "10" }), [makeUser("10", "bot-a-user")])
    const snapA = exportClientSnapshot(sourceA, {
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        clientFingerprint: botAProd,
        closingOrClosed: () => false,
        wallNow: () => 10_000,
    })
    expect(snapA.clientFingerprint).toBe(botAProd)
    expect(serializeCacheSnapshot(snapA)).not.toContain("bot-a-token-fixture")

    const sourceB = makeStores(() => 0)
    sourceB.userCache.complete(sourceB.userCache.begin("users", { id: "20" }), [makeUser("20", "bot-b-user")])
    const snapB = exportClientSnapshot(sourceB, {
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        clientFingerprint: botBProd,
        closingOrClosed: () => false,
        wallNow: () => 10_000,
    })

    await sharedStore.save({ totalShards: 1, shardIds: [0], clientFingerprint: botAProd }, snapA)
    await sharedStore.save({ totalShards: 1, shardIds: [0], clientFingerprint: botBProd }, snapB)
    const files = (await readdir(sharedDir)).sort()
    expect(files).toEqual(
        [`snapshot-${botAProd.slice(0, 16)}-t1-s0.json`, `snapshot-${botBProd.slice(0, 16)}-t1-s0.json`].sort(),
    )

    // Cross-bot and cross-instance importClientSnapshot rejections
    const targetB = makeStores(() => 0)
    const crossBot = importClientSnapshot(
        targetB,
        {
            totalShards: 1,
            shardIds: [0],
            messageFields: null,
            clientFingerprint: botBProd,
            closingOrClosed: () => false,
            wallNow: () => 10_100,
        },
        snapA,
    )
    expect(crossBot.rejected).toBe(true)
    expect(crossBot.reason).toBe("The cache snapshot does not match this client's bot or instance")
    expect(targetB.userCache.peek("users", "10")).toBeUndefined()

    const crossInstance = importClientSnapshot(
        targetB,
        {
            totalShards: 1,
            shardIds: [0],
            messageFields: null,
            clientFingerprint: botAStaging,
            closingOrClosed: () => false,
            wallNow: () => 10_100,
        },
        snapA,
    )
    expect(crossInstance.rejected).toBe(true)
    expect(crossInstance.reason).toBe("The cache snapshot does not match this client's bot or instance")

    // Missing or invalid snapshot clientFingerprint is also rejected when client expects one
    const missingFp = importClientSnapshot(
        targetB,
        {
            totalShards: 1,
            shardIds: [0],
            messageFields: null,
            clientFingerprint: botAProd,
            closingOrClosed: () => false,
            wallNow: () => 10_100,
        },
        emptySnapshot,
    )
    expect(missingFp.rejected).toBe(true)
    expect(missingFp.reason).toBe("The cache snapshot does not match this client's bot or instance")
    expect(
        importClientSnapshot(
            targetB,
            {
                totalShards: 1,
                shardIds: [0],
                messageFields: null,
                closingOrClosed: () => false,
            },
            { ...emptySnapshot, clientFingerprint: "" } as unknown as CacheSnapshot,
        ).rejected,
    ).toBe(true)

    // End-to-end client.cache.exportSnapshot / importSnapshot rejects different bot and different instance
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const clientA = yield* createEffectClient({
                    token: "bot-a-token-fixture",
                    logging: { sink: () => {} },
                    sharding: { totalShards: 1 },
                })
                const clientB = yield* createEffectClient({
                    token: "bot-b-token-fixture",
                    logging: { sink: () => {} },
                    sharding: { totalShards: 1 },
                })
                const clientStaging = yield* createEffectClient({
                    token: "bot-a-token-fixture",
                    instance: { url: "https://staging.example.test" },
                    logging: { sink: () => {} },
                    sharding: { totalShards: 1 },
                })
                const exportedA = clientA.cache.exportSnapshot()
                expect(exportedA.clientFingerprint).toBe(botAProd)
                expect(clientB.cache.importSnapshot(exportedA).rejected).toBe(true)
                expect(clientStaging.cache.importSnapshot(exportedA).rejected).toBe(true)
                expect(clientA.cache.importSnapshot(exportedA).rejected).toBe(false)
            }),
        ),
    )
})

test("partial channel snapshots do not skip resume refill while complete channel snapshots do", async () => {
    const meta = {
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        closingOrClosed: () => false,
        wallNow: () => 10_000,
    } as const

    // 1. ChannelCache completeness unit invariants: partial vs full list, CHANNEL_DELETE vs manual delete, eviction & overwrite
    const partialSource = makeStores(() => 0)
    // Single-channel fetch (replace not set) and single guildChannelCreate never mark guild complete
    partialSource.channelCache!.complete(
        partialSource.channelCache!.begin({ channelId: "201", guildId: "200" }),
        makeChannel("200", "201", 0n, 0n),
    )
    partialSource.channelCache!.event("guildChannelCreate", makeChannel("300", "301", 0n, 0n))
    expect(partialSource.channelCache!.hasCompleteGuild("200")).toBe(false)
    expect(partialSource.channelCache!.hasCompleteGuild("300")).toBe(false)
    const partialSnapshot = exportClientSnapshot(partialSource, meta)
    expect(partialSnapshot.completeChannelGuildIds).toEqual([])

    const fullSource = makeStores(() => 0)
    fullSource.channelCache!.complete(fullSource.channelCache!.begin({ guildId: "100", replace: true }), [
        makeChannel("100", "101", 0n, 0n),
        makeChannel("100", "102", 0n, 0n),
    ])
    expect(fullSource.channelCache!.hasCompleteGuild("100")).toBe(true)
    // Gateway CHANNEL_DELETE removes one channel while keeping the remaining list complete
    fullSource.channelCache!.event("guildChannelDelete", makeChannel("100", "102", 0n, 0n))
    expect(fullSource.channelCache!.hasCompleteGuild("100")).toBe(true)
    expect(fullSource.channelCache!.peek("102")).toBeUndefined()
    expect(fullSource.channelCache!.peek("101")?.id).toBe("101")

    // Restore both channels for export tests
    fullSource.channelCache!.complete(fullSource.channelCache!.begin({ guildId: "100", replace: true }), [
        makeChannel("100", "101", 0n, 0n),
        makeChannel("100", "102", 0n, 0n),
    ])
    const fullSnapshot = exportClientSnapshot(fullSource, meta)
    expect(fullSnapshot.completeChannelGuildIds).toEqual(["100"])

    // Manual cache.delete clears completeness
    fullSource.channelCache!.delete("101")
    expect(fullSource.channelCache!.hasCompleteGuild("100")).toBe(false)

    // Tight channel cache maxEntries evicts channel 101 during import, so completeness is NOT restored
    const tightChannelCache = new ChannelCache({ maxEntries: 1, maxBytes: 1_000_000, maxAgeMs: null }, () => 0)
    tightChannelCache.importEntries(fullSnapshot.entries.channels!, fullSnapshot.completeChannelGuildIds, {
        wallNow: 10_100,
    })
    expect(tightChannelCache.hasCompleteGuild("100")).toBe(false)

    // Pre-existing extra channel blocks completeness on overwriteExisting: false, cleared on overwriteExisting: true
    const extraCache = new ChannelCache({ maxEntries: 10, maxBytes: 1_000_000, maxAgeMs: null }, () => 0)
    extraCache.importEntries([{ key: "199", value: makeChannel("100", "199", 0n, 0n), expiresAt: null }], [], {
        wallNow: 10_000,
    })
    extraCache.importEntries(fullSnapshot.entries.channels!, fullSnapshot.completeChannelGuildIds, {
        overwriteExisting: false,
        wallNow: 10_100,
    })
    expect(extraCache.hasCompleteGuild("100")).toBe(false)
    extraCache.importEntries(fullSnapshot.entries.channels!, fullSnapshot.completeChannelGuildIds, {
        overwriteExisting: true,
        wallNow: 10_100,
    })
    expect(extraCache.hasCompleteGuild("100")).toBe(true)
    expect(extraCache.peek("199")).toBeUndefined()

    // 2. End-to-end resumed session cache refill skips guild "100" (complete channels) and refills guild "200" (partial channel)
    const token = "resume-refill-channel-completeness-token"
    const fingerprint = computeClientSnapshotFingerprint(canonicalSnapshotInstanceKey("https://fluxer.com"), token)
    const seed = makeStores(() => 0)
    seed.resources!.complete(
        seed.resources!.begin({ selection: { kind: "guilds", guildId: "100", id: "100" } }),
        makeGuild("100", "CompleteGuild"),
    )
    seed.resources!.complete(seed.resources!.begin({ selection: { kind: "roles", guildId: "100" }, replace: true }), [
        makeRole("100", "1", 0, 0n),
    ])
    seed.channelCache!.complete(seed.channelCache!.begin({ guildId: "100", replace: true }), [
        makeChannel("100", "101", 0n, 0n),
    ])
    seed.resources!.complete(
        seed.resources!.begin({ selection: { kind: "guilds", guildId: "200", id: "200" } }),
        makeGuild("200", "PartialGuild"),
    )
    seed.resources!.complete(seed.resources!.begin({ selection: { kind: "roles", guildId: "200" }, replace: true }), [
        makeRole("200", "2", 0, 0n),
    ])
    // Only a single channel observation for guild 200 (not complete)
    seed.channelCache!.complete(
        seed.channelCache!.begin({ channelId: "201", guildId: "200" }),
        makeChannel("200", "201", 0n, 0n),
    )
    const hydratedSnapshot = exportClientSnapshot(seed, {
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        clientFingerprint: fingerprint,
        shardSessions: { "0": { id: "resumed-session", sequence: 1 } },
        closingOrClosed: () => false,
    })
    expect(hydratedSnapshot.completeChannelGuildIds).toEqual(["100"])
    expect(hydratedSnapshot.shardSessions).toEqual({ "0": { id: "resumed-session", sequence: 1 } })

    const restPaths: string[] = []
    const refillDone = Deferred.makeUnsafe<void>()
    let refillRecord:
        { readonly level: string; readonly fields?: Readonly<Record<string, unknown>> | undefined } | undefined
    const fakeResumeSocket = (): WebSocketLike => {
        const emitter = new EventEmitter()
        const socket: WebSocketLike & { readyState: number } = {
            readyState: 0,
            send(data, callback) {
                callback()
                const text = typeof data === "string" ? data : new TextDecoder().decode(data)
                const frame = JSON.parse(text) as { op: number }
                if (frame.op === Opcode.resume) {
                    queueMicrotask(() => {
                        emitter.emit(
                            "message",
                            JSON.stringify({ op: Opcode.dispatch, s: 2, t: "RESUMED", d: {} }),
                            false,
                        )
                    })
                }
            },
            close(code) {
                socket.readyState = 3
                queueMicrotask(() => emitter.emit("close", code))
            },
            terminate() {
                socket.readyState = 3
                queueMicrotask(() => emitter.emit("close", 1006))
            },
            on: ((event: string, listener: (...args: unknown[]) => void) => {
                emitter.on(event, listener)
                return socket
            }) as WebSocketLike["on"],
            once: ((event: string, listener: (...args: unknown[]) => void) => {
                emitter.once(event, listener)
                return socket
            }) as WebSocketLike["once"],
            off: ((event: string, listener: (...args: unknown[]) => void) => {
                emitter.off(event, listener)
                return socket
            }) as WebSocketLike["off"],
        }
        queueMicrotask(() => {
            socket.readyState = 1
            emitter.emit("message", JSON.stringify({ op: Opcode.hello, d: { heartbeat_interval: 45_000 } }), false)
        })
        return socket
    }

    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const client = yield* createEffectClient({
                    token,
                    logging: {
                        sink: (record) => {
                            if (record.code === "lifecycle.cacheRefill") {
                                refillRecord = { level: record.level, fields: record.fields }
                                Deferred.doneUnsafe(refillDone, Effect.void)
                            }
                        },
                    },
                    sharding: {
                        totalShards: 1,
                        sessions: {
                            load: async () => ({
                                sessionId: "resumed-session",
                                sequence: 1,
                                resumeUrl: gatewayUrl(hostedDiscoveryDocument.endpoints.gateway, false),
                                savedAt: Date.now(),
                                totalShards: 1,
                            }),
                            save: async () => {},
                        },
                    },
                    gateway: { compress: false },
                    cache: {
                        guilds: true,
                        roles: true,
                        channels: true,
                        snapshotStore: {
                            store: {
                                load: async () => hydratedSnapshot,
                                save: async () => {},
                            },
                            hydrateOnConnect: true,
                            persistOnShutdown: false,
                        },
                    },
                    transport: {
                        fetch: async (target) => {
                            const url = new URL(target)
                            if (url.pathname === "/.well-known/fluxer") return Response.json(hostedDiscoveryDocument)
                            restPaths.push(url.pathname)
                            if (url.pathname === "/api/v1/users/@me/guilds")
                                return Response.json([
                                    { id: "100", name: "CompleteGuild", icon: null, owner_id: "1", features: [] },
                                    { id: "200", name: "PartialGuild", icon: null, owner_id: "1", features: [] },
                                ])
                            if (url.pathname === "/api/v1/guilds/200")
                                return Response.json({
                                    id: "200",
                                    name: "PartialGuild",
                                    icon: null,
                                    owner_id: "1",
                                    features: [],
                                })
                            if (url.pathname === "/api/v1/guilds/200/roles")
                                return Response.json([
                                    {
                                        id: "2",
                                        name: "@everyone",
                                        color: 0,
                                        position: 0,
                                        permissions: "0",
                                        hoist: false,
                                        mentionable: false,
                                        hoist_position: null,
                                        unicode_emoji: null,
                                    },
                                ])
                            if (url.pathname === "/api/v1/guilds/200/channels")
                                return Response.json([
                                    {
                                        id: "201",
                                        guild_id: "200",
                                        type: 0,
                                        name: "ch-201",
                                        position: 0,
                                        parent_id: null,
                                        topic: null,
                                        last_message_id: null,
                                        last_pin_timestamp: null,
                                        rate_limit_per_user: 0,
                                        nsfw: false,
                                        permission_overwrites: [],
                                    },
                                ])
                            return new Response(null, { status: 404 })
                        },
                        webSocket: () => fakeResumeSocket(),
                    },
                })
                yield* client.connect()
                yield* Deferred.await(refillDone)
                yield* client.shutdown()
            }),
        ),
    )

    // Guild 100 was skipped completely, while guild 200 (partial channel cache) was refilled cleanly
    expect(refillRecord).toEqual({
        level: "info",
        fields: { guilds: 1, refilled: 1, failed: 0, shards: 1, skippedHydrated: 1 },
    })
    expect(restPaths).toEqual([
        "/api/v1/users/@me/guilds",
        "/api/v1/guilds/200",
        "/api/v1/guilds/200/roles",
        "/api/v1/guilds/200/channels",
    ])
})

test("persistOnShutdown does not overwrite a warm disk snapshot when a client closes before READY", async () => {
    const dir = await makeTempDir()
    const store = createFileCacheSnapshotStore(dir)
    const token = "warm-snapshot-preserve-token"
    const fingerprint = computeClientSnapshotFingerprint(canonicalSnapshotInstanceKey("https://fluxer.com"), token)
    const scope: CacheSnapshotScope = { totalShards: 1, shardIds: [0], clientFingerprint: fingerprint }

    const warmStores = makeStores(() => 0)
    warmStores.userCache.complete(warmStores.userCache.begin("users", { id: "55" }), [makeUser("55", "warm-user")])
    const warmSnapshot = exportClientSnapshot(warmStores, {
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        clientFingerprint: fingerprint,
        closingOrClosed: () => false,
    })
    await store.save(scope, warmSnapshot)

    // 1. Closing an unused Scope without connecting must leave the warm snapshot intact
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                yield* createEffectClient({
                    token,
                    logging: { sink: () => {} },
                    sharding: { totalShards: 1 },
                    cache: {
                        users: true,
                        snapshotStore: { store, hydrateOnConnect: true, persistOnShutdown: true },
                    },
                })
            }),
        ),
    )
    expect((await store.load(scope))?.entries.users?.map((entry) => entry.key)).toEqual(["55"])

    // 2. A startup failure before READY (4004 auth close) must also leave the warm snapshot intact
    const authFailSocket = (): WebSocketLike => {
        const emitter = new EventEmitter()
        const socket: WebSocketLike & { readyState: number } = {
            readyState: 0,
            send(_data, callback) {
                callback()
                queueMicrotask(() => {
                    socket.readyState = 3
                    emitter.emit("close", 4004)
                })
            },
            close(code) {
                socket.readyState = 3
                queueMicrotask(() => emitter.emit("close", code))
            },
            terminate() {
                socket.readyState = 3
                queueMicrotask(() => emitter.emit("close", 1006))
            },
            on: ((event: string, listener: (...args: unknown[]) => void) => {
                emitter.on(event, listener)
                return socket
            }) as WebSocketLike["on"],
            once: ((event: string, listener: (...args: unknown[]) => void) => {
                emitter.once(event, listener)
                return socket
            }) as WebSocketLike["once"],
            off: ((event: string, listener: (...args: unknown[]) => void) => {
                emitter.off(event, listener)
                return socket
            }) as WebSocketLike["off"],
        }
        queueMicrotask(() => {
            socket.readyState = 1
            emitter.emit("message", JSON.stringify({ op: Opcode.hello, d: { heartbeat_interval: 45_000 } }), false)
        })
        return socket
    }

    const connectExit = await Effect.runPromiseExit(
        Effect.scoped(
            Effect.gen(function* () {
                const client = yield* createEffectClient({
                    token,
                    logging: { sink: () => {} },
                    sharding: { totalShards: 1 },
                    cache: {
                        users: true,
                        snapshotStore: { store, hydrateOnConnect: false, persistOnShutdown: true },
                    },
                    transport: {
                        fetch: async () => Response.json(hostedDiscoveryDocument),
                        webSocket: () => authFailSocket(),
                    },
                })
                yield* client.connect()
            }),
        ),
    )
    expect(Exit.isFailure(connectExit)).toBe(true)
    // Warm snapshot on disk was NOT overwritten with empty caches
    expect((await store.load(scope))?.entries.users?.map((entry) => entry.key)).toEqual(["55"])
})

test("runShardingHook and EffectSessionStore.save prefer services captured at client creation over shutdown fiber services", async () => {
    class ShardEnv extends Context.Service<ShardEnv, { readonly tag: string }>()("ShardEnvPriority") {}
    const creationContext = Context.make(ShardEnv, { tag: "from-creation" }) as unknown as Context.Context<never>

    // Direct runShardingHook: captured service beats calling fiber's service while preserving calling fiber's TestClock
    const directResult = await Effect.runPromise(
        Effect.gen(function* () {
            yield* TestClock.adjust(250)
            return yield* runShardingHook<string>(
                () =>
                    Effect.gen(function* () {
                        const env = yield* ShardEnv
                        const now = yield* Clock.currentTimeMillis
                        return `${env.tag}:${now}`
                    }),
                creationContext,
            )
        }).pipe(Effect.provideService(ShardEnv, { tag: "from-caller" }), Effect.provide(TestClock.layer())),
    )
    expect(directResult).toBe("from-creation:250")

    // End-to-end client: sessions.save uses creation ShardEnv even when client.shutdown() runs under another ShardEnv
    const seenTags: string[] = []
    const effectSessions: EffectSessionStore<never, ShardEnv> = {
        load: () =>
            Effect.gen(function* () {
                const env = yield* ShardEnv
                seenTags.push(`load:${env.tag}`)
                return undefined
            }),
        save: () =>
            Effect.gen(function* () {
                const env = yield* ShardEnv
                seenTags.push(`save:${env.tag}`)
            }),
    }

    const fakeSocket = (): WebSocketLike => {
        const emitter = new EventEmitter()
        const socket: WebSocketLike & { readyState: number } = {
            readyState: 0,
            send(data, callback) {
                callback()
                const text = typeof data === "string" ? data : new TextDecoder().decode(data)
                const frame = JSON.parse(text) as { op: number }
                if (frame.op === Opcode.identify) {
                    queueMicrotask(() => {
                        emitter.emit(
                            "message",
                            JSON.stringify({
                                op: Opcode.dispatch,
                                s: 1,
                                t: "READY",
                                d: {
                                    session_id: "priority-session-1",
                                    user: { id: "1", username: "bot", discriminator: "0001" },
                                    guilds: [],
                                },
                            }),
                            false,
                        )
                    })
                }
            },
            close(code) {
                socket.readyState = 3
                queueMicrotask(() => emitter.emit("close", code))
            },
            terminate() {
                socket.readyState = 3
                queueMicrotask(() => emitter.emit("close", 1006))
            },
            on: ((event: string, listener: (...args: unknown[]) => void) => {
                emitter.on(event, listener)
                return socket
            }) as WebSocketLike["on"],
            once: ((event: string, listener: (...args: unknown[]) => void) => {
                emitter.once(event, listener)
                return socket
            }) as WebSocketLike["once"],
            off: ((event: string, listener: (...args: unknown[]) => void) => {
                emitter.off(event, listener)
                return socket
            }) as WebSocketLike["off"],
        }
        queueMicrotask(() => {
            socket.readyState = 1
            emitter.emit("message", JSON.stringify({ op: Opcode.hello, d: { heartbeat_interval: 45_000 } }), false)
        })
        return socket
    }

    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const client = yield* createEffectClient({
                    token: "fixture-only-not-a-credential",
                    logging: { sink: () => {} },
                    sharding: {
                        totalShards: 1,
                        sessions: effectSessions as unknown as SessionStore,
                    },
                    transport: {
                        fetch: async () => Response.json(hostedDiscoveryDocument),
                        webSocket: () => fakeSocket(),
                    },
                }).pipe(Effect.provideService(ShardEnv, { tag: "creation-service" }))
                yield* client.connect()
                // Call shutdown under a DIFFERENT ShardEnv instance
                yield* client.shutdown().pipe(Effect.provideService(ShardEnv, { tag: "shutdown-override" }))
            }),
        ),
    )

    expect(seenTags).toEqual(["load:creation-service", "save:creation-service"])
})

test("resume refill runs whenever snapshot shardSessions are missing or mismatch the restored session cursor, and skips when they match", async () => {
    const token = "resume-cursor-match-token"
    const fingerprint = computeClientSnapshotFingerprint(canonicalSnapshotInstanceKey("https://fluxer.com"), token)

    // 1. Envelope validation rejects malformed shardSessions and preserves frozen valid cursors
    const validTarget = makeStores(() => 0)
    const baseMeta = {
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        clientFingerprint: fingerprint,
        closingOrClosed: () => false,
    } as const
    const validSnap = exportClientSnapshot(
        makeStores(() => 0),
        {
            ...baseMeta,
            shardSessions: { "0": { id: "session-a", sequence: 10 } },
        },
    )
    expect(Object.isFrozen(validSnap.shardSessions)).toBe(true)
    expect(Object.isFrozen(validSnap.shardSessions?.["0"])).toBe(true)
    const validImport = importClientSnapshotDetailed(validTarget, baseMeta, validSnap)
    expect(validImport.report.rejected).toBe(false)
    expect(validImport.shardSessions).toEqual({ "0": { id: "session-a", sequence: 10 } })
    expect(Object.isFrozen(validImport.shardSessions)).toBe(true)
    expect(Object.isFrozen(validImport.shardSessions?.["0"])).toBe(true)

    const malformedShardSessions: readonly unknown[] = [
        null,
        [],
        "0",
        { "-1": { id: "session-a", sequence: 10 } },
        { shard0: { id: "session-a", sequence: 10 } },
        { "0": null },
        { "0": { id: "", sequence: 10 } },
        { "0": { id: 123, sequence: 10 } },
        { "0": { id: "session-a", sequence: -1 } },
        { "0": { id: "session-a", sequence: 1.5 } },
        { "0": { id: "session-a", sequence: "10" } },
    ]
    for (const bad of malformedShardSessions) {
        const result = importClientSnapshotDetailed(validTarget, baseMeta, { ...validSnap, shardSessions: bad })
        expect(result.report.rejected).toBe(true)
        expect(result.report.reason).toBe("Invalid cache snapshot shardSessions")
    }

    // 2. End-to-end resume refill helper testing mismatched sequence, mismatched session ID, missing cursor and matching cursor
    const runResumeCase = async (
        snapshotSessions: Readonly<Record<string, { readonly id: string; readonly sequence: number }>> | undefined,
        restoredSession: { readonly sessionId: string; readonly sequence: number },
    ) => {
        const seed = makeStores(() => 0)
        seed.resources!.complete(
            seed.resources!.begin({ selection: { kind: "guilds", guildId: "100", id: "100" } }),
            makeGuild("100", "CursorGuild"),
        )
        seed.resources!.complete(
            seed.resources!.begin({ selection: { kind: "roles", guildId: "100" }, replace: true }),
            [makeRole("100", "1", 0, 0n)],
        )
        seed.channelCache!.complete(seed.channelCache!.begin({ guildId: "100", replace: true }), [
            makeChannel("100", "101", 0n, 0n),
        ])
        const hydratedSnapshot = exportClientSnapshot(seed, {
            totalShards: 1,
            shardIds: [0],
            messageFields: null,
            clientFingerprint: fingerprint,
            ...(snapshotSessions === undefined ? {} : { shardSessions: snapshotSessions }),
            closingOrClosed: () => false,
        })

        const restPaths: string[] = []
        const refillDone = Deferred.makeUnsafe<void>()
        let refillFields: Readonly<Record<string, unknown>> | undefined
        const resumeSocket = (): WebSocketLike => {
            const emitter = new EventEmitter()
            const socket: WebSocketLike & { readyState: number } = {
                readyState: 0,
                send(data, callback) {
                    callback()
                    const text = typeof data === "string" ? data : new TextDecoder().decode(data)
                    const frame = JSON.parse(text) as { op: number }
                    if (frame.op === Opcode.resume) {
                        queueMicrotask(() => {
                            // Advance sequence on RESUMED to confirm matching compares against the restored cursor
                            emitter.emit(
                                "message",
                                JSON.stringify({
                                    op: Opcode.dispatch,
                                    s: restoredSession.sequence + 1,
                                    t: "RESUMED",
                                    d: {},
                                }),
                                false,
                            )
                        })
                    }
                },
                close(code) {
                    socket.readyState = 3
                    queueMicrotask(() => emitter.emit("close", code))
                },
                terminate() {
                    socket.readyState = 3
                    queueMicrotask(() => emitter.emit("close", 1006))
                },
                on: ((event: string, listener: (...args: unknown[]) => void) => {
                    emitter.on(event, listener)
                    return socket
                }) as WebSocketLike["on"],
                once: ((event: string, listener: (...args: unknown[]) => void) => {
                    emitter.once(event, listener)
                    return socket
                }) as WebSocketLike["once"],
                off: ((event: string, listener: (...args: unknown[]) => void) => {
                    emitter.off(event, listener)
                    return socket
                }) as WebSocketLike["off"],
            }
            queueMicrotask(() => {
                socket.readyState = 1
                emitter.emit("message", JSON.stringify({ op: Opcode.hello, d: { heartbeat_interval: 45_000 } }), false)
            })
            return socket
        }

        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const client = yield* createEffectClient({
                        token,
                        logging: {
                            sink: (record) => {
                                if (record.code === "lifecycle.cacheRefill") {
                                    refillFields = record.fields
                                    Deferred.doneUnsafe(refillDone, Effect.void)
                                }
                            },
                        },
                        sharding: {
                            totalShards: 1,
                            sessions: {
                                load: async () => ({
                                    sessionId: restoredSession.sessionId,
                                    sequence: restoredSession.sequence,
                                    resumeUrl: gatewayUrl(hostedDiscoveryDocument.endpoints.gateway, false),
                                    savedAt: Date.now(),
                                    totalShards: 1,
                                }),
                                save: async () => {},
                            },
                        },
                        gateway: { compress: false },
                        cache: {
                            guilds: true,
                            roles: true,
                            channels: true,
                            snapshotStore: {
                                store: {
                                    load: async () => hydratedSnapshot,
                                    save: async () => {},
                                },
                                hydrateOnConnect: true,
                                persistOnShutdown: false,
                            },
                        },
                        transport: {
                            fetch: async (target) => {
                                const url = new URL(target)
                                if (url.pathname === "/.well-known/fluxer")
                                    return Response.json(hostedDiscoveryDocument)
                                restPaths.push(url.pathname)
                                if (url.pathname === "/api/v1/users/@me/guilds")
                                    return Response.json([
                                        { id: "100", name: "CursorGuild", icon: null, owner_id: "1", features: [] },
                                    ])
                                if (url.pathname === "/api/v1/guilds/100")
                                    return Response.json({
                                        id: "100",
                                        name: "CursorGuild",
                                        icon: null,
                                        owner_id: "1",
                                        features: [],
                                    })
                                if (url.pathname === "/api/v1/guilds/100/roles")
                                    return Response.json([
                                        {
                                            id: "1",
                                            name: "@everyone",
                                            color: 0,
                                            position: 0,
                                            permissions: "0",
                                            hoist: false,
                                            mentionable: false,
                                            hoist_position: null,
                                            unicode_emoji: null,
                                        },
                                    ])
                                if (url.pathname === "/api/v1/guilds/100/channels")
                                    return Response.json([
                                        {
                                            id: "101",
                                            guild_id: "100",
                                            type: 0,
                                            name: "ch-101",
                                            position: 0,
                                            parent_id: null,
                                            topic: null,
                                            last_message_id: null,
                                            last_pin_timestamp: null,
                                            rate_limit_per_user: 0,
                                            nsfw: false,
                                            permission_overwrites: [],
                                        },
                                    ])
                                return new Response(null, { status: 404 })
                            },
                            webSocket: () => resumeSocket(),
                        },
                    })
                    yield* client.connect()
                    yield* Deferred.await(refillDone)
                    // Connected export stamps the live shard session cursor (advanced by RESUMED)
                    const exportedLive = client.cache.exportSnapshot()
                    expect(exportedLive.shardSessions).toEqual({
                        "0": { id: restoredSession.sessionId, sequence: restoredSession.sequence + 1 },
                    })
                    yield* client.shutdown()
                }),
            ),
        )
        return { restPaths, refillFields }
    }

    // Failed shutdown cache save: older snapshot at sequence 10 while SessionStore resumed sequence 25 -> must refill
    const staleSequence = await runResumeCase(
        { "0": { id: "session-live", sequence: 10 } },
        { sessionId: "session-live", sequence: 25 },
    )
    expect(staleSequence.restPaths).toEqual([
        "/api/v1/users/@me/guilds",
        "/api/v1/guilds/100",
        "/api/v1/guilds/100/roles",
        "/api/v1/guilds/100/channels",
    ])
    expect(staleSequence.refillFields).toEqual({ guilds: 1, refilled: 1, failed: 0, shards: 1 })

    // Different session ID at the same sequence -> must refill
    const differentSession = await runResumeCase(
        { "0": { id: "session-old", sequence: 25 } },
        { sessionId: "session-live", sequence: 25 },
    )
    expect(differentSession.restPaths).toEqual([
        "/api/v1/users/@me/guilds",
        "/api/v1/guilds/100",
        "/api/v1/guilds/100/roles",
        "/api/v1/guilds/100/channels",
    ])
    expect(differentSession.refillFields).toEqual({ guilds: 1, refilled: 1, failed: 0, shards: 1 })

    // Snapshot without shardSessions -> must refill
    const missingCursor = await runResumeCase(undefined, { sessionId: "session-live", sequence: 25 })
    expect(missingCursor.restPaths).toEqual([
        "/api/v1/users/@me/guilds",
        "/api/v1/guilds/100",
        "/api/v1/guilds/100/roles",
        "/api/v1/guilds/100/channels",
    ])

    // Exact matching { id, sequence } -> skips REST refill for guild 100
    const matchingCursor = await runResumeCase(
        { "0": { id: "session-live", sequence: 25 } },
        { sessionId: "session-live", sequence: 25 },
    )
    expect(matchingCursor.restPaths).toEqual(["/api/v1/users/@me/guilds"])
    expect(matchingCursor.refillFields).toEqual({ guilds: 0, refilled: 0, failed: 0, shards: 1, skippedHydrated: 1 })
})

test("overwriteExisting pre-validates entries so expired channels and roles never delete live cached state", () => {
    const wallNow = 50_000
    const meta = {
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        closingOrClosed: () => false,
        wallNow: () => wallNow,
    } as const

    // 1. ChannelCache: expired entry under overwriteExisting: true keeps live channel intact and reports { imported: 0, skipped: 1 }
    const channelTarget = makeStores(() => 0)
    const liveChannel = makeChannel("100", "101", 8n, 0n)
    channelTarget.channelCache!.complete(channelTarget.channelCache!.begin({ guildId: "100", replace: true }), [
        liveChannel,
    ])
    expect(channelTarget.channelCache!.hasCompleteGuild("100")).toBe(true)

    const expiredChannelSnapshot: CacheSnapshot<MessageCore> = {
        version: 1,
        exportedAt: wallNow - 10_000,
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        completeRoleGuildIds: [],
        completeChannelGuildIds: ["100"],
        entries: {
            channels: [{ key: "101", value: makeChannel("100", "101", 1n, 0n), expiresAt: wallNow - 1 }],
        },
    }
    const channelReport = importClientSnapshot(channelTarget, meta, expiredChannelSnapshot, { overwriteExisting: true })
    expect(channelReport).toEqual({ imported: 0, skipped: 1, rejected: false })
    expect(channelTarget.channelCache!.peek("101")).toBe(liveChannel)
    expect(channelTarget.channelCache!.hasCompleteGuild("100")).toBe(true)

    // Mixed valid + expired channel entries for the same complete guild must not wipe another live channel
    const liveChannel2 = makeChannel("100", "102", 4n, 0n)
    channelTarget.channelCache!.complete(channelTarget.channelCache!.begin({ guildId: "100", replace: true }), [
        liveChannel,
        liveChannel2,
    ])
    const mixedChannelSnapshot: CacheSnapshot<MessageCore> = {
        version: 1,
        exportedAt: wallNow - 1_000,
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        completeRoleGuildIds: [],
        completeChannelGuildIds: ["100"],
        entries: {
            channels: [
                { key: "101", value: makeChannel("100", "101", 99n, 0n), expiresAt: wallNow + 60_000 },
                { key: "102", value: makeChannel("100", "102", 0n, 0n), expiresAt: wallNow - 1 },
            ],
        },
    }
    const mixedChannelReport = importClientSnapshot(channelTarget, meta, mixedChannelSnapshot, {
        overwriteExisting: true,
    })
    expect(mixedChannelReport).toEqual({ imported: 1, skipped: 1, rejected: false })
    expect(channelTarget.channelCache!.peek("102")).toBe(liveChannel2)

    // 2. GuildCache roles: expired entry under overwriteExisting: true keeps live role intact and reports { imported: 0, skipped: 1 }
    const roleTarget = makeStores(() => 0)
    const liveRole = makeRole("100", "1", 1, 64n)
    roleTarget.resources!.complete(
        roleTarget.resources!.begin({ selection: { kind: "roles", guildId: "100" }, replace: true }),
        [liveRole],
    )
    expect(roleTarget.resources!.hasCompleteRoles("100")).toBe(true)

    const expiredRoleSnapshot: CacheSnapshot<MessageCore> = {
        version: 1,
        exportedAt: wallNow - 10_000,
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        completeRoleGuildIds: ["100"],
        completeChannelGuildIds: [],
        entries: {
            roles: [{ key: "100:1", value: makeRole("100", "1", 1, 2n), expiresAt: wallNow - 1 }],
        },
    }
    const roleReport = importClientSnapshot(roleTarget, meta, expiredRoleSnapshot, { overwriteExisting: true })
    expect(roleReport).toEqual({ imported: 0, skipped: 1, rejected: false })
    expect(roleTarget.resources!.peek("roles", "100", "1")).toBe(liveRole)
    expect(roleTarget.resources!.hasCompleteRoles("100")).toBe(true)

    // Mixed valid + expired role entries for the same complete guild must not wipe another live role
    const liveRole2 = makeRole("100", "2", 2, 128n)
    roleTarget.resources!.complete(
        roleTarget.resources!.begin({ selection: { kind: "roles", guildId: "100" }, replace: true }),
        [liveRole, liveRole2],
    )
    const mixedRoleSnapshot: CacheSnapshot<MessageCore> = {
        version: 1,
        exportedAt: wallNow - 1_000,
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        completeRoleGuildIds: ["100"],
        completeChannelGuildIds: [],
        entries: {
            roles: [
                { key: "100:1", value: makeRole("100", "1", 1, 512n), expiresAt: wallNow + 60_000 },
                { key: "100:2", value: makeRole("100", "2", 2, 0n), expiresAt: wallNow - 1 },
            ],
        },
    }
    const mixedRoleReport = importClientSnapshot(roleTarget, meta, mixedRoleSnapshot, { overwriteExisting: true })
    expect(mixedRoleReport).toEqual({ imported: 1, skipped: 1, rejected: false })
    expect(roleTarget.resources!.peek("roles", "100", "2")).toBe(liveRole2)
})

test("partial multi-shard startup keeps everConnected false and does not overwrite a warm disk snapshot on shutdown", async () => {
    const dir = await makeTempDir()
    const store = createFileCacheSnapshotStore(dir)
    const token = "partial-multi-shard-warm-token"
    const fingerprint = computeClientSnapshotFingerprint(canonicalSnapshotInstanceKey("https://fluxer.com"), token)
    const plan = { totalShards: 2, shardIds: [0, 1], identifyShards: true } as const
    const scope: CacheSnapshotScope = { totalShards: 2, shardIds: [0, 1], clientFingerprint: fingerprint }

    const warmStores = makeStores(() => 0)
    warmStores.userCache.complete(warmStores.userCache.begin("users", { id: "90" }), [makeUser("90", "warm-multi")])
    const warmSnapshot = exportClientSnapshot(warmStores, {
        totalShards: 2,
        shardIds: [0, 1],
        messageFields: null,
        clientFingerprint: fingerprint,
        closingOrClosed: () => false,
    })
    await store.save(scope, warmSnapshot)

    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const scopeRef = yield* Scope.Scope
                const logical = yield* makeLogicalScheduler(scopeRef)
                const logging = loggingConfiguration({ sink: () => {} }, false) as ClientLogger
                const caches = makeStores(() => logical.now())
                const tasks = new ScheduledTasks(
                    logical,
                    { report: () => {}, shutdown: () => Effect.void, owns: () => false } as never,
                    logging,
                )
                const state = new ClientState<MessageCore>({
                    configuration: {
                        instance: { bootstrap: "https://fluxer.com/.well-known/fluxer" },
                        sharding: plan,
                    } as never,
                    resources: {
                        ...caches,
                        counts: { close: () => {}, detach: () => {} },
                        memberChunks: { close: () => {}, detach: () => {} },
                        presence: { close: () => {}, detach: () => {} },
                    } as never,
                    scaleRest: () => {},
                    clientFingerprint: fingerprint,
                })
                state.adoptPlan(plan, "Disconnected")

                const shard0Ready = Deferred.makeUnsafe<void>()
                const host: LifecycleHost<MessageCore> = {
                    state,
                    sharding: {
                        recordHydratedSnapshot: () => {},
                        supervise: () =>
                            Effect.gen(function* () {
                                // Only shard 0 reaches Connected while shard 1 remains Connecting
                                const shard0 = state.shards.get(0)!
                                shard0.session = { id: "partial-s0", sequence: 3 }
                                state.setShardState(shard0, "Connected")
                                Deferred.doneUnsafe(shard0Ready, Effect.void)
                                return yield* Effect.never
                            }),
                    } as never,
                    identity: { logConnected: () => {} } as never,
                    scope: scopeRef,
                    logical,
                    logging,
                    instance: { shutdown: () => Effect.void } as never,
                    events: {
                        stop: () => {},
                        shutdown: () => Effect.void,
                        ownsHandler: () => false,
                        callbackRuns: {},
                    } as never,
                    tasks,
                    rest: { stop: () => {}, shutdown: () => Effect.void, inFlight: () => [] } as never,
                    failures: { shutdown: () => Effect.void, owns: () => false } as never,
                    messageCollectors: new Set(),
                    reactionCollectors: new Set(),
                    typingClosed: Deferred.makeUnsafe<void>(),
                    typing: new Map(),
                    caches,
                    snapshotSync: {
                        store,
                        hydrateOnConnect: false,
                        persistOnShutdown: true,
                    },
                    messageFields: null,
                    clientFingerprint: fingerprint,
                    finish: () => state.finish(() => {}),
                }

                const connecting = yield* Effect.forkChild(connectClient(host))
                yield* Deferred.await(shard0Ready)

                // Shard 0 is Connected, shard 1 is Connecting -> aggregate state is Connecting and everConnected stays false
                expect(state.shards.get(0)?.state).toBe("Connected")
                expect(state.shards.get(1)?.state).toBe("Connecting")
                expect(state.connectionState).toBe("Connecting")
                expect(state.everConnected).toBe(false)

                // Shutting down mid-startup must keep everConnected false and leave the warm disk snapshot untouched
                yield* shutdownClient(host)
                yield* Effect.exit(Fiber.await(connecting))
                expect(state.everConnected).toBe(false)
            }),
        ).pipe(Effect.provide(TestClock.layer())),
    )

    expect((await store.load(scope))?.entries.users?.map((entry) => entry.key)).toEqual(["90"])

    // Once every shard in the plan reaches Connected, everConnected transitions to true
    const fullState = new ClientState<MessageCore>({
        configuration: {
            instance: { bootstrap: "https://fluxer.com/.well-known/fluxer" },
            sharding: plan,
        } as never,
        resources: {
            ...makeStores(() => 0),
            counts: { close: () => {}, detach: () => {} },
            memberChunks: { close: () => {}, detach: () => {} },
            presence: { close: () => {}, detach: () => {} },
        } as never,
        scaleRest: () => {},
        clientFingerprint: fingerprint,
    })
    fullState.adoptPlan(plan, "Connecting")
    fullState.setShardState(fullState.shards.get(0)!, "Connected")
    expect(fullState.everConnected).toBe(false)
    fullState.setShardState(fullState.shards.get(1)!, "Connected")
    expect(fullState.connectionState).toBe("Connected")
    expect(fullState.everConnected).toBe(true)
})

test("overwriteExisting rejects invalid channel and role shapes without erasing live state or marking guilds complete", () => {
    const wallNow = 60_000
    const meta = {
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        closingOrClosed: () => false,
        wallNow: () => wallNow,
    } as const

    // 1. Invalid channel shapes (missing type, bogus type, invalid unknown rawType, non-string name)
    const channelTarget = makeStores(() => 0)
    const liveChannel1 = makeChannel("100", "101", 8n, 0n)
    const liveChannel2 = makeChannel("100", "102", 16n, 0n)
    // Seed as incomplete (single-channel creates) so we also verify invalid snapshots never mark the guild complete
    channelTarget.channelCache!.event("guildChannelCreate", liveChannel1)
    channelTarget.channelCache!.event("guildChannelCreate", liveChannel2)
    expect(channelTarget.channelCache!.hasCompleteGuild("100")).toBe(false)

    const invalidChannelsSnapshot: CacheSnapshot<MessageCore> = {
        version: 1,
        exportedAt: wallNow - 1_000,
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        completeRoleGuildIds: [],
        completeChannelGuildIds: ["100"],
        entries: {
            channels: [
                {
                    key: "101",
                    value: { id: "101", guildId: "100", name: "missing-type" } as unknown as GuildChannel,
                    expiresAt: null,
                },
                {
                    key: "102",
                    value: { id: "102", guildId: "100", type: "bogus", name: "bad-type" } as unknown as GuildChannel,
                    expiresAt: null,
                },
                {
                    key: "103",
                    value: { id: "103", guildId: "100", type: "unknown", rawType: "nope" } as unknown as GuildChannel,
                    expiresAt: null,
                },
                {
                    key: "104",
                    value: { id: "104", guildId: "100", type: 0, name: 123 } as unknown as GuildChannel,
                    expiresAt: null,
                },
            ],
        },
    }
    const invalidChannelReport = importClientSnapshot(channelTarget, meta, invalidChannelsSnapshot, {
        overwriteExisting: true,
    })
    expect(invalidChannelReport).toEqual({ imported: 0, skipped: 4, rejected: false })
    expect(channelTarget.channelCache!.peek("101")).toBe(liveChannel1)
    expect(channelTarget.channelCache!.peek("102")).toBe(liveChannel2)
    expect(channelTarget.channelCache!.hasCompleteGuild("100")).toBe(false)

    // Mixed valid + invalid channel shapes in a complete guild must not wipe another live channel or mark guild complete
    const mixedChannelShapeSnapshot: CacheSnapshot<MessageCore> = {
        ...invalidChannelsSnapshot,
        entries: {
            channels: [
                { key: "101", value: makeChannel("100", "101", 99n, 0n), expiresAt: null },
                {
                    key: "103",
                    value: { id: "103", guildId: "100", type: "bogus" } as unknown as GuildChannel,
                    expiresAt: null,
                },
            ],
        },
    }
    const mixedChannelShapeReport = importClientSnapshot(channelTarget, meta, mixedChannelShapeSnapshot, {
        overwriteExisting: true,
    })
    expect(mixedChannelShapeReport).toEqual({ imported: 1, skipped: 1, rejected: false })
    expect(channelTarget.channelCache!.peek("102")).toBe(liveChannel2)
    expect(channelTarget.channelCache!.hasCompleteGuild("100")).toBe(false)

    // Valid GuildUnknownChannel with null or safe-integer rawType is accepted
    const unknownTarget = makeStores(() => 0)
    const unknownChannelSnapshot: CacheSnapshot<MessageCore> = {
        ...invalidChannelsSnapshot,
        entries: {
            channels: [
                {
                    key: "105",
                    value: { id: "105", guildId: "100", type: "unknown", rawType: null } as unknown as GuildChannel,
                    expiresAt: null,
                },
                {
                    key: "106",
                    value: {
                        id: "106",
                        guildId: "100",
                        type: "unknown",
                        rawType: 999,
                        name: "future",
                    } as unknown as GuildChannel,
                    expiresAt: null,
                },
            ],
        },
    }
    expect(importClientSnapshot(unknownTarget, meta, unknownChannelSnapshot, { overwriteExisting: true })).toEqual({
        imported: 2,
        skipped: 0,
        rejected: false,
    })
    expect(unknownTarget.channelCache!.hasCompleteGuild("100")).toBe(true)

    // 2. Invalid role shapes (missing permissions bigint, missing name, missing/NaN position, non-boolean flags)
    const roleTarget = makeStores(() => 0)
    const liveRole1 = makeRole("100", "1", 1, 64n)
    const liveRole2 = makeRole("100", "2", 2, 128n)
    roleTarget.resources!.event("guildRoleCreate", liveRole1)
    roleTarget.resources!.event("guildRoleCreate", liveRole2)
    expect(roleTarget.resources!.hasCompleteRoles("100")).toBe(false)

    const invalidRolesSnapshot: CacheSnapshot<MessageCore> = {
        version: 1,
        exportedAt: wallNow - 1_000,
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        completeRoleGuildIds: ["100"],
        completeChannelGuildIds: [],
        entries: {
            roles: [
                {
                    key: "100:1",
                    value: {
                        id: "1",
                        guildId: "100",
                        name: "no-bigint",
                        color: 0,
                        position: 1,
                        permissions: "8",
                        hoist: false,
                        mentionable: false,
                    } as unknown as GuildRole,
                    expiresAt: null,
                },
                {
                    key: "100:2",
                    value: {
                        id: "2",
                        guildId: "100",
                        color: 0,
                        position: 2,
                        permissions: 8n,
                        hoist: false,
                        mentionable: false,
                    } as unknown as GuildRole,
                    expiresAt: null,
                },
                {
                    key: "100:3",
                    value: {
                        id: "3",
                        guildId: "100",
                        name: "bad-pos",
                        color: 0,
                        position: Number.NaN,
                        permissions: 8n,
                        hoist: false,
                        mentionable: false,
                    } as unknown as GuildRole,
                    expiresAt: null,
                },
            ],
        },
    }
    const invalidRoleReport = importClientSnapshot(roleTarget, meta, invalidRolesSnapshot, {
        overwriteExisting: true,
    })
    expect(invalidRoleReport).toEqual({ imported: 0, skipped: 3, rejected: false })
    expect(roleTarget.resources!.peek("roles", "100", "1")).toBe(liveRole1)
    expect(roleTarget.resources!.peek("roles", "100", "2")).toBe(liveRole2)
    expect(roleTarget.resources!.hasCompleteRoles("100")).toBe(false)

    // Mixed valid + invalid role shapes in a complete guild must not wipe another live role or mark guild complete
    const mixedRoleShapeSnapshot: CacheSnapshot<MessageCore> = {
        ...invalidRolesSnapshot,
        entries: {
            roles: [
                { key: "100:1", value: makeRole("100", "1", 1, 512n), expiresAt: null },
                {
                    key: "100:3",
                    value: {
                        id: "3",
                        guildId: "100",
                        name: "missing-perms",
                        color: 0,
                        position: 3,
                        hoist: false,
                        mentionable: false,
                    } as unknown as GuildRole,
                    expiresAt: null,
                },
            ],
        },
    }
    const mixedRoleShapeReport = importClientSnapshot(roleTarget, meta, mixedRoleShapeSnapshot, {
        overwriteExisting: true,
    })
    expect(mixedRoleShapeReport).toEqual({ imported: 1, skipped: 1, rejected: false })
    expect(roleTarget.resources!.peek("roles", "100", "2")).toBe(liveRole2)
    expect(roleTarget.resources!.hasCompleteRoles("100")).toBe(false)
})

test("overwriteExisting handles mid-import logical clock advancement without erasing live channels or roles", () => {
    const wallNow = 50_000

    // 1. Direct BoundedExpiryStore.hydrateEntry pins evaluation and deadline to explicit logicalNow even after clock advances
    let storeClock = 1_000
    const directStore = new BoundedExpiryStore<string, string>({
        owner: "clock-drift test store",
        maxSize: 5,
        now: () => storeClock,
    })
    storeClock = 1_005
    expect(directStore.hydrateEntry("k1", "v1", 1_002, true, 1_000)).toBe(true)
    expect(directStore.peekRaw("k1")).toBe("v1")
    expect(directStore.hydrateEntry("k2", "v2", 1_002, true)).toBe(false)
    directStore.dispose()

    // 2. Per-call incrementing clock: entry with 1 ms remaining expires before deleteWhere, keeping live channel & role intact
    let channelTick = 1_000
    const tickingChannelCache = new ChannelCache(
        { maxEntries: 10, maxBytes: 1_000_000, maxAgeMs: null },
        () => channelTick++,
    )
    const liveTickChannel = makeChannel("100", "101", 8n, 0n)
    tickingChannelCache.complete(tickingChannelCache.begin({ guildId: "100", replace: true }), [liveTickChannel])
    const tickChannelResult = tickingChannelCache.importEntries(
        [{ key: "101", value: makeChannel("100", "101", 99n, 0n), expiresAt: wallNow + 1 }],
        ["100"],
        { overwriteExisting: true, wallNow },
    )
    expect(tickChannelResult.imported).toBe(0)
    expect(tickChannelResult.skipped).toBe(1)
    expect(tickingChannelCache.peek("101")).toBe(liveTickChannel)
    expect(tickingChannelCache.hasCompleteGuild("100")).toBe(true)

    let roleTick = 1_000
    const tickingRoleCache = new GuildCache(
        { roles: { maxEntries: 10, maxBytes: 1_000_000, maxAgeMs: null } },
        () => roleTick++,
    )
    const liveTickRole = makeRole("100", "1", 1, 8n)
    tickingRoleCache.complete(tickingRoleCache.begin({ selection: { kind: "roles", guildId: "100" }, replace: true }), [
        liveTickRole,
    ])
    const tickRoleResult = tickingRoleCache.importEntries(
        {
            entries: { roles: [{ key: "100:1", value: makeRole("100", "1", 1, 99n), expiresAt: wallNow + 1 }] },
            completeRoleGuildIds: ["100"],
        },
        { overwriteExisting: true, wallNow },
    )
    expect(tickRoleResult.imported).toBe(0)
    expect(tickRoleResult.skipped).toBe(1)
    expect(tickingRoleCache.peek("roles", "100", "1")).toBe(liveTickRole)
    expect(tickingRoleCache.hasCompleteRoles("100")).toBe(true)

    // 3. maxAgeMs callback advances clock past entry expiry during pre-validation: live channel & role stay intact
    let cbChannelNow = 1_000
    let bumpChannelClock = false
    const cbChannelCache = new ChannelCache(
        {
            maxEntries: 10,
            maxBytes: 1_000_000,
            maxAgeMs: () => {
                if (bumpChannelClock) cbChannelNow += 50
                return 60_000
            },
        },
        () => cbChannelNow,
    )
    const liveCbChannel = makeChannel("100", "101", 4n, 0n)
    cbChannelCache.complete(cbChannelCache.begin({ guildId: "100", replace: true }), [liveCbChannel])
    bumpChannelClock = true
    const cbChannelResult = cbChannelCache.importEntries(
        [{ key: "101", value: makeChannel("100", "101", 77n, 0n), expiresAt: wallNow + 10 }],
        ["100"],
        { overwriteExisting: true, wallNow },
    )
    expect(cbChannelResult.imported).toBe(0)
    expect(cbChannelResult.skipped).toBe(1)
    expect(cbChannelCache.peek("101")).toBe(liveCbChannel)
    expect(cbChannelCache.hasCompleteGuild("100")).toBe(true)

    // When the entry still has remaining TTL after the callback advances the clock, atomic replacement succeeds
    bumpChannelClock = false
    const replacementChannel = makeChannel("100", "101", 88n, 0n)
    const cbChannelAtomic = cbChannelCache.importEntries(
        [{ key: "101", value: replacementChannel, expiresAt: wallNow + 100 }],
        ["100"],
        { overwriteExisting: true, wallNow },
    )
    expect(cbChannelAtomic.imported).toBe(1)
    expect(cbChannelAtomic.skipped).toBe(0)
    expect(cbChannelCache.peek("101")).toBe(replacementChannel)
    expect(cbChannelCache.hasCompleteGuild("100")).toBe(true)

    let cbRoleNow = 1_000
    let bumpRoleClock = false
    const cbRoleCache = new GuildCache(
        {
            roles: {
                maxEntries: 10,
                maxBytes: 1_000_000,
                maxAgeMs: () => {
                    if (bumpRoleClock) cbRoleNow += 50
                    return 60_000
                },
            },
        },
        () => cbRoleNow,
    )
    const liveCbRole = makeRole("100", "1", 1, 4n)
    cbRoleCache.complete(cbRoleCache.begin({ selection: { kind: "roles", guildId: "100" }, replace: true }), [
        liveCbRole,
    ])
    bumpRoleClock = true
    const cbRoleResult = cbRoleCache.importEntries(
        {
            entries: { roles: [{ key: "100:1", value: makeRole("100", "1", 1, 77n), expiresAt: wallNow + 10 }] },
            completeRoleGuildIds: ["100"],
        },
        { overwriteExisting: true, wallNow },
    )
    expect(cbRoleResult.imported).toBe(0)
    expect(cbRoleResult.skipped).toBe(1)
    expect(cbRoleCache.peek("roles", "100", "1")).toBe(liveCbRole)
    expect(cbRoleCache.hasCompleteRoles("100")).toBe(true)

    // 4. Clock jumps between deleteWhere (via ExpiryTimer.set) and hydrateEntry: pinned commitNow preserves atomic hydration
    let postDeleteNow = 1_000
    let jumpAfterCommit = false
    let postDeleteCalls = 0
    const postDeleteChannelCache = new ChannelCache({ maxEntries: 10, maxBytes: 1_000_000, maxAgeMs: 60_000 }, () => {
        if (jumpAfterCommit) {
            postDeleteCalls++
            if (postDeleteCalls >= 3) postDeleteNow = 1_050
        }
        return postDeleteNow
    })
    // Seed guild 100 with an earlier deadline and guild 200 with a later deadline so deleteWhere reschedules ExpiryTimer
    postDeleteChannelCache.complete(postDeleteChannelCache.begin({ guildId: "100", replace: true }), [
        makeChannel("100", "101", 1n, 0n),
    ])
    postDeleteNow = 1_500
    postDeleteChannelCache.complete(postDeleteChannelCache.begin({ guildId: "200", replace: true }), [
        makeChannel("200", "201", 1n, 0n),
    ])
    postDeleteNow = 1_000
    jumpAfterCommit = true
    const atomicResult = postDeleteChannelCache.importEntries(
        [{ key: "101", value: makeChannel("100", "101", 55n, 0n), expiresAt: wallNow + 10 }],
        ["100"],
        { overwriteExisting: true, wallNow },
    )
    // Even though clock jumped to 1_050 during deleteWhere's timer reschedule, hydrateEntry stayed pinned to commitNow (1_000)
    expect(atomicResult.imported).toBe(1)
    expect(atomicResult.skipped).toBe(0)
    postDeleteChannelCache.close()
    cbChannelCache.close()
    cbRoleCache.close()
    tickingChannelCache.close()
    tickingRoleCache.close()
})

test("overwriteExisting leaves live channels and roles intact when a complete guild exceeds maxEntries or maxBytes", () => {
    const wallNow = 50_000
    const meta = {
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        closingOrClosed: () => false,
        wallNow: () => wallNow,
    } as const

    // 1. ChannelCache maxEntries overflow
    const liveCh = makeChannel("100", "101", 8n, 0n)
    const snapCh1 = makeChannel("100", "201", 1n, 0n)
    const snapCh2 = makeChannel("100", "202", 2n, 0n)
    const maxEntryChannelTarget: ClientCacheStores<MessageCore> = {
        cache: undefined,
        resources: undefined,
        channelCache: new ChannelCache({ maxEntries: 1, maxBytes: 1_000_000, maxAgeMs: null }, () => 0),
        userCache: new UserCache({}, () => 0),
    }
    maxEntryChannelTarget.channelCache!.complete(
        maxEntryChannelTarget.channelCache!.begin({ guildId: "100", replace: true }),
        [liveCh],
    )
    const overflowingChannelSnapshot: CacheSnapshot<MessageCore> = {
        version: 1,
        exportedAt: wallNow - 1_000,
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        completeRoleGuildIds: [],
        completeChannelGuildIds: ["100"],
        entries: {
            channels: [
                { key: "201", value: snapCh1, expiresAt: null },
                { key: "202", value: snapCh2, expiresAt: null },
            ],
        },
    }
    expect(
        importClientSnapshot(maxEntryChannelTarget, meta, overflowingChannelSnapshot, { overwriteExisting: true }),
    ).toEqual({ imported: 0, skipped: 2, rejected: false })
    expect(maxEntryChannelTarget.channelCache!.peek("101")).toBe(liveCh)
    expect(maxEntryChannelTarget.channelCache!.hasCompleteGuild("100")).toBe(true)

    // 2. ChannelCache maxBytes overflow (each channel fits individually, but combined bytes exceed maxBytes)
    const singleChannelBytes = Math.max(
        bigIntJsonByteLength(liveCh),
        bigIntJsonByteLength(snapCh1),
        bigIntJsonByteLength(snapCh2),
    )
    const maxBytesChannelLimit = singleChannelBytes + 10
    expect(bigIntJsonByteLength(snapCh1) + bigIntJsonByteLength(snapCh2)).toBeGreaterThan(maxBytesChannelLimit)
    const maxBytesChannelTarget: ClientCacheStores<MessageCore> = {
        cache: undefined,
        resources: undefined,
        channelCache: new ChannelCache({ maxEntries: 10, maxBytes: maxBytesChannelLimit, maxAgeMs: null }, () => 0),
        userCache: new UserCache({}, () => 0),
    }
    maxBytesChannelTarget.channelCache!.complete(
        maxBytesChannelTarget.channelCache!.begin({ guildId: "100", replace: true }),
        [liveCh],
    )
    expect(
        importClientSnapshot(maxBytesChannelTarget, meta, overflowingChannelSnapshot, { overwriteExisting: true }),
    ).toEqual({ imported: 0, skipped: 2, rejected: false })
    expect(maxBytesChannelTarget.channelCache!.peek("101")).toBe(liveCh)
    expect(maxBytesChannelTarget.channelCache!.hasCompleteGuild("100")).toBe(true)

    // 3. GuildCache roles maxEntries overflow
    const liveRole = makeRole("100", "1", 1, 64n)
    const snapRole1 = makeRole("100", "10", 1, 1n)
    const snapRole2 = makeRole("100", "11", 2, 2n)
    const maxEntryRoleTarget: ClientCacheStores<MessageCore> = {
        cache: undefined,
        resources: new GuildCache({ roles: { maxEntries: 1, maxBytes: 1_000_000, maxAgeMs: null } }, () => 0),
        channelCache: undefined,
        userCache: new UserCache({}, () => 0),
    }
    maxEntryRoleTarget.resources!.complete(
        maxEntryRoleTarget.resources!.begin({ selection: { kind: "roles", guildId: "100" }, replace: true }),
        [liveRole],
    )
    const overflowingRoleSnapshot: CacheSnapshot<MessageCore> = {
        version: 1,
        exportedAt: wallNow - 1_000,
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        completeRoleGuildIds: ["100"],
        completeChannelGuildIds: [],
        entries: {
            roles: [
                { key: "100:10", value: snapRole1, expiresAt: null },
                { key: "100:11", value: snapRole2, expiresAt: null },
            ],
        },
    }
    expect(
        importClientSnapshot(maxEntryRoleTarget, meta, overflowingRoleSnapshot, { overwriteExisting: true }),
    ).toEqual({ imported: 0, skipped: 2, rejected: false })
    expect(maxEntryRoleTarget.resources!.peek("roles", "100", "1")).toBe(liveRole)
    expect(maxEntryRoleTarget.resources!.hasCompleteRoles("100")).toBe(true)

    // 4. GuildCache roles maxBytes overflow (each role fits individually, but combined bytes exceed maxBytes)
    const singleRoleBytes = Math.max(
        bigIntJsonByteLength(liveRole),
        bigIntJsonByteLength(snapRole1),
        bigIntJsonByteLength(snapRole2),
    )
    const maxBytesRoleLimit = singleRoleBytes + 10
    expect(bigIntJsonByteLength(snapRole1) + bigIntJsonByteLength(snapRole2)).toBeGreaterThan(maxBytesRoleLimit)
    const maxBytesRoleTarget: ClientCacheStores<MessageCore> = {
        cache: undefined,
        resources: new GuildCache({ roles: { maxEntries: 10, maxBytes: maxBytesRoleLimit, maxAgeMs: null } }, () => 0),
        channelCache: undefined,
        userCache: new UserCache({}, () => 0),
    }
    maxBytesRoleTarget.resources!.complete(
        maxBytesRoleTarget.resources!.begin({ selection: { kind: "roles", guildId: "100" }, replace: true }),
        [liveRole],
    )
    expect(
        importClientSnapshot(maxBytesRoleTarget, meta, overflowingRoleSnapshot, { overwriteExisting: true }),
    ).toEqual({ imported: 0, skipped: 2, rejected: false })
    expect(maxBytesRoleTarget.resources!.peek("roles", "100", "1")).toBe(liveRole)
    expect(maxBytesRoleTarget.resources!.hasCompleteRoles("100")).toBe(true)
})

test("overwriteExisting rejects malformed channel permissionOverwrites and enforces shared multi-guild capacity limits", () => {
    const wallNow = 1_750_000_000_000
    const meta = {
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        closingOrClosed: () => false,
        wallNow: () => wallNow,
    }

    // 1. Malformed permissionOverwrites (non-bigint allow or non-array) must NOT replace a live channel or mark complete
    const liveChannel = makeChannel("100", "101", 8n, 0n)
    const badOverwriteTarget = makeStores(() => 0)
    badOverwriteTarget.channelCache!.complete(
        badOverwriteTarget.channelCache!.begin({ guildId: "100", replace: true }),
        [liveChannel],
    )
    const badOverwriteSnapshot = {
        version: 1,
        exportedAt: wallNow - 1_000,
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        completeRoleGuildIds: [],
        completeChannelGuildIds: ["100"],
        entries: {
            channels: [
                {
                    key: "101",
                    value: {
                        id: "101",
                        guildId: "100",
                        type: 0,
                        name: "corrupt-ow",
                        permissionOverwrites: [{ id: "50", type: "role", allow: "8", deny: 0n }],
                    },
                    expiresAt: null,
                },
            ],
        },
    }
    expect(importClientSnapshot(badOverwriteTarget, meta, badOverwriteSnapshot, { overwriteExisting: true })).toEqual({
        imported: 0,
        skipped: 1,
        rejected: false,
    })
    expect(badOverwriteTarget.channelCache!.peek("101")).toBe(liveChannel)
    expect(badOverwriteTarget.channelCache!.hasCompleteGuild("100")).toBe(true)

    // 2. Two complete channel guilds fit individually (3 <= 4) but exceed shared maxEntries (6 > 4):
    //    MRU guild B replaces cleanly with all 3 channels retained; guild A is skipped instead of deleted then evicted
    const sharedChannelTarget: ClientCacheStores<MessageCore> = {
        cache: undefined,
        resources: undefined,
        channelCache: new ChannelCache({ maxEntries: 4, maxBytes: 1_000_000, maxAgeMs: null }, () => 0),
        userCache: new UserCache({}, () => 0),
    }
    const liveA1 = makeChannel("100", "a-live", 1n, 0n)
    const liveB1 = makeChannel("200", "b-live", 1n, 0n)
    sharedChannelTarget.channelCache!.complete(
        sharedChannelTarget.channelCache!.begin({ guildId: "100", replace: true }),
        [liveA1],
    )
    sharedChannelTarget.channelCache!.complete(
        sharedChannelTarget.channelCache!.begin({ guildId: "200", replace: true }),
        [liveB1],
    )
    const multiGuildChannelSnapshot: CacheSnapshot<MessageCore> = {
        version: 1,
        exportedAt: wallNow - 1_000,
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        completeRoleGuildIds: [],
        completeChannelGuildIds: ["100", "200"],
        entries: {
            channels: [
                { key: "a1", value: makeChannel("100", "a1", 1n, 0n), expiresAt: null },
                { key: "a2", value: makeChannel("100", "a2", 1n, 0n), expiresAt: null },
                { key: "a3", value: makeChannel("100", "a3", 1n, 0n), expiresAt: null },
                { key: "b1", value: makeChannel("200", "b1", 1n, 0n), expiresAt: null },
                { key: "b2", value: makeChannel("200", "b2", 1n, 0n), expiresAt: null },
                { key: "b3", value: makeChannel("200", "b3", 1n, 0n), expiresAt: null },
            ],
        },
    }
    expect(
        importClientSnapshot(sharedChannelTarget, meta, multiGuildChannelSnapshot, { overwriteExisting: true }),
    ).toEqual({ imported: 3, skipped: 3, rejected: false })
    expect(sharedChannelTarget.channelCache!.peek("a-live")).toBe(liveA1)
    expect(sharedChannelTarget.channelCache!.peek("b-live")).toBeUndefined()
    expect(sharedChannelTarget.channelCache!.peek("b1")?.id).toBe("b1")
    expect(sharedChannelTarget.channelCache!.peek("b2")?.id).toBe("b2")
    expect(sharedChannelTarget.channelCache!.peek("b3")?.id).toBe("b3")
    expect(sharedChannelTarget.channelCache!.hasCompleteGuild("200")).toBe(true)

    // 3. Same shared maxEntries check for two complete role guilds (3 + 3 > 4)
    const sharedRoleTarget: ClientCacheStores<MessageCore> = {
        cache: undefined,
        resources: new GuildCache({ roles: { maxEntries: 4, maxBytes: 1_000_000, maxAgeMs: null } }, () => 0),
        channelCache: undefined,
        userCache: new UserCache({}, () => 0),
    }
    const liveRoleA = makeRole("100", "ra-live", 1, 1n)
    const liveRoleB = makeRole("200", "rb-live", 1, 1n)
    sharedRoleTarget.resources!.complete(
        sharedRoleTarget.resources!.begin({ selection: { kind: "roles", guildId: "100" }, replace: true }),
        [liveRoleA],
    )
    sharedRoleTarget.resources!.complete(
        sharedRoleTarget.resources!.begin({ selection: { kind: "roles", guildId: "200" }, replace: true }),
        [liveRoleB],
    )
    const multiGuildRoleSnapshot: CacheSnapshot<MessageCore> = {
        version: 1,
        exportedAt: wallNow - 1_000,
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        completeRoleGuildIds: ["100", "200"],
        completeChannelGuildIds: [],
        entries: {
            roles: [
                { key: "100:ra1", value: makeRole("100", "ra1", 1, 1n), expiresAt: null },
                { key: "100:ra2", value: makeRole("100", "ra2", 2, 1n), expiresAt: null },
                { key: "100:ra3", value: makeRole("100", "ra3", 3, 1n), expiresAt: null },
                { key: "200:rb1", value: makeRole("200", "rb1", 1, 1n), expiresAt: null },
                { key: "200:rb2", value: makeRole("200", "rb2", 2, 1n), expiresAt: null },
                { key: "200:rb3", value: makeRole("200", "rb3", 3, 1n), expiresAt: null },
            ],
        },
    }
    expect(importClientSnapshot(sharedRoleTarget, meta, multiGuildRoleSnapshot, { overwriteExisting: true })).toEqual({
        imported: 3,
        skipped: 3,
        rejected: false,
    })
    expect(sharedRoleTarget.resources!.peek("roles", "100", "ra-live")).toBe(liveRoleA)
    expect(sharedRoleTarget.resources!.peek("roles", "200", "rb-live")).toBeUndefined()
    expect(sharedRoleTarget.resources!.peek("roles", "200", "rb1")?.id).toBe("rb1")
    expect(sharedRoleTarget.resources!.peek("roles", "200", "rb2")?.id).toBe("rb2")
    expect(sharedRoleTarget.resources!.peek("roles", "200", "rb3")?.id).toBe("rb3")
    expect(sharedRoleTarget.resources!.hasCompleteRoles("200")).toBe(true)
})

test("role snapshots preserve managed ownership, upgrade older roles and drop invalid ownership data", () => {
    const target = makeStores(() => 0)
    const meta = { totalShards: 1, shardIds: [0], messageFields: null, closingOrClosed: () => false } as const
    const { managed: _, ...legacy } = makeRole("100", "1", 1, 0n)
    const values = [
        legacy,
        { ...makeRole("100", "2", 2, 0n), managed: true, tags: { botId: "50" } },
        { ...makeRole("200", "3", 3, 0n), managed: "false" },
        { ...makeRole("200", "4", 4, 0n), tags: { botId: 50 } },
    ]
    const snapshot = {
        ...exportClientSnapshot(target, meta),
        completeRoleGuildIds: ["100", "200"],
        entries: { roles: values.map((value) => ({ key: value.guildId + ":" + value.id, value, expiresAt: null })) },
    }
    expect(importClientSnapshot(target, meta, snapshot)).toEqual({ imported: 2, skipped: 2, rejected: false })
    expect(target.resources!.peek("roles", "100", "1")).toMatchObject({ managed: false })
    expect(legacy).not.toHaveProperty("managed")
    const owned = target.resources!.peek("roles", "100", "2")
    expect(owned).toMatchObject({ managed: true, tags: { botId: "50" } })
    expect(Object.isFrozen(owned?.tags)).toBe(true)
    expect(target.resources!.hasCompleteRoles("100")).toBe(true)
    expect(target.resources!.hasCompleteRoles("200")).toBe(false)
})

test("rejects out-of-range uint64 permissions, malformed member.roleIds and threads missing parentId", () => {
    const wallNow = 1_750_000_000_000
    const maxUint64 = (1n << 64n) - 1n
    const meta = {
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        closingOrClosed: () => false,
        wallNow: () => wallNow,
    } as const

    const target = makeStores(() => 0)
    const snapshot: CacheSnapshot<MessageCore> = {
        version: 1,
        exportedAt: wallNow - 1_000,
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        completeRoleGuildIds: ["100", "101"],
        completeChannelGuildIds: ["100", "101"],
        entries: {
            roles: [
                { key: "100:r-neg", value: makeRole("100", "r-neg", 1, -1n), expiresAt: null },
                { key: "100:r-over", value: makeRole("100", "r-over", 2, maxUint64 + 1n), expiresAt: null },
                { key: "101:r-zero", value: makeRole("101", "r-zero", 1, 0n), expiresAt: null },
                { key: "101:r-max", value: makeRole("101", "r-max", 2, maxUint64), expiresAt: null },
            ],
            channels: [
                { key: "ch-neg-allow", value: makeChannel("100", "ch-neg-allow", -1n, 0n), expiresAt: null },
                {
                    key: "ch-over-allow",
                    value: makeChannel("100", "ch-over-allow", maxUint64 + 1n, 0n),
                    expiresAt: null,
                },
                { key: "ch-neg-deny", value: makeChannel("100", "ch-neg-deny", 0n, -5n), expiresAt: null },
                { key: "ch-over-deny", value: makeChannel("100", "ch-over-deny", 0n, maxUint64 + 1n), expiresAt: null },
                {
                    key: "th-no-parent",
                    value: {
                        id: "th-no-parent",
                        guildId: "100",
                        type: ChannelType.PublicThread,
                        ownerId: "50",
                        name: "orphan",
                        archived: false,
                        locked: false,
                        autoArchiveMinutes: 1440,
                        archiveTimestamp: "2026-01-01T00:00:00.000Z",
                        createdAt: "2026-01-01T00:00:00.000Z",
                    } as unknown as GuildChannel,
                    expiresAt: null,
                },
                {
                    key: "th-null-parent",
                    value: {
                        id: "th-null-parent",
                        guildId: "100",
                        type: ChannelType.PrivateThread,
                        parentId: null,
                        ownerId: "50",
                        name: "null-parent",
                        archived: false,
                        locked: false,
                        autoArchiveMinutes: 1440,
                        archiveTimestamp: "2026-01-01T00:00:00.000Z",
                        createdAt: "2026-01-01T00:00:00.000Z",
                        invitable: true,
                    } as unknown as GuildChannel,
                    expiresAt: null,
                },
                {
                    key: "th-empty-parent",
                    value: {
                        id: "th-empty-parent",
                        guildId: "100",
                        type: ChannelType.AnnouncementThread,
                        parentId: "",
                        ownerId: "50",
                        name: "empty-parent",
                        archived: false,
                        locked: false,
                        autoArchiveMinutes: 1440,
                        archiveTimestamp: "2026-01-01T00:00:00.000Z",
                        createdAt: "2026-01-01T00:00:00.000Z",
                    } as unknown as GuildChannel,
                    expiresAt: null,
                },
                { key: "ch-ok", value: makeChannel("101", "ch-ok", maxUint64, 0n), expiresAt: null },
                {
                    key: "th-ok",
                    value: {
                        id: "th-ok",
                        guildId: "101",
                        type: ChannelType.PublicThread,
                        parentId: "ch-ok",
                        ownerId: "50",
                        name: "valid-thread",
                        archived: false,
                        locked: false,
                        autoArchiveMinutes: 1440,
                        archiveTimestamp: "2026-01-01T00:00:00.000Z",
                        createdAt: "2026-01-01T00:00:00.000Z",
                    } as unknown as GuildChannel,
                    expiresAt: null,
                },
            ],
            members: [
                {
                    key: "100:m-missing-roles",
                    value: { guildId: "100", userId: "m-missing-roles" } as unknown as GuildMember,
                    expiresAt: null,
                },
                {
                    key: "100:m-bad-roles-type",
                    value: { guildId: "100", userId: "m-bad-roles-type", roleIds: "1" } as unknown as GuildMember,
                    expiresAt: null,
                },
                {
                    key: "100:m-empty-role-id",
                    value: { guildId: "100", userId: "m-empty-role-id", roleIds: ["1", ""] } as unknown as GuildMember,
                    expiresAt: null,
                },
                {
                    key: "101:m-ok",
                    value: { guildId: "101", userId: "m-ok", roleIds: ["r-zero", "r-max"] } as unknown as GuildMember,
                    expiresAt: null,
                },
            ],
        },
    }

    const report = importClientSnapshot(target, meta, snapshot)
    expect(report).toEqual({ imported: 5, skipped: 12, rejected: false })
    expect(target.resources!.peek("roles", "100", "r-neg")).toBeUndefined()
    expect(target.resources!.peek("roles", "100", "r-over")).toBeUndefined()
    expect(target.resources!.peek("roles", "101", "r-zero")?.permissions).toBe(0n)
    expect(target.resources!.peek("roles", "101", "r-max")?.permissions).toBe(maxUint64)
    expect(target.resources!.hasCompleteRoles("100")).toBe(false)
    expect(target.resources!.hasCompleteRoles("101")).toBe(true)

    expect(target.channelCache!.peek("ch-neg-allow")).toBeUndefined()
    expect(target.channelCache!.peek("ch-over-allow")).toBeUndefined()
    expect(target.channelCache!.peek("ch-neg-deny")).toBeUndefined()
    expect(target.channelCache!.peek("ch-over-deny")).toBeUndefined()
    expect(target.channelCache!.peek("th-no-parent")).toBeUndefined()
    expect(target.channelCache!.peek("th-null-parent")).toBeUndefined()
    expect(target.channelCache!.peek("th-empty-parent")).toBeUndefined()
    expect(target.channelCache!.peek("ch-ok")?.id).toBe("ch-ok")
    expect(target.channelCache!.peek("th-ok")?.id).toBe("th-ok")
    expect(target.channelCache!.hasCompleteGuild("100")).toBe(false)
    expect(target.channelCache!.hasCompleteGuild("101")).toBe(true)

    expect(target.resources!.peek("members", "100", "m-missing-roles")).toBeUndefined()
    expect(target.resources!.peek("members", "100", "m-bad-roles-type")).toBeUndefined()
    expect(target.resources!.peek("members", "100", "m-empty-role-id")).toBeUndefined()
    expect(target.resources!.peek("members", "101", "m-ok")?.roleIds).toEqual(["r-zero", "r-max"])
})

test("mixed valid and malformed import into a live-complete guild clears completeness for both channels and roles", () => {
    const wallNow = 1_750_000_000_000
    const meta = {
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        closingOrClosed: () => false,
        wallNow: () => wallNow,
    } as const

    // 1. Live-complete channel guild receives 1 valid + 1 malformed channel under overwriteExisting: true
    const channelTarget = makeStores(() => 0)
    const liveCh1 = makeChannel("100", "101", 8n, 0n)
    const liveCh2 = makeChannel("100", "102", 16n, 0n)
    channelTarget.channelCache!.complete(channelTarget.channelCache!.begin({ guildId: "100", replace: true }), [
        liveCh1,
        liveCh2,
    ])
    expect(channelTarget.channelCache!.hasCompleteGuild("100")).toBe(true)

    const mixedChannelSnapshot: CacheSnapshot<MessageCore> = {
        version: 1,
        exportedAt: wallNow - 1_000,
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        completeRoleGuildIds: [],
        completeChannelGuildIds: ["100"],
        entries: {
            channels: [
                { key: "101", value: makeChannel("100", "101", 99n, 0n), expiresAt: null },
                {
                    key: "103",
                    value: { id: "103", guildId: "100", type: "bogus" } as unknown as GuildChannel,
                    expiresAt: null,
                },
            ],
        },
    }
    expect(importClientSnapshot(channelTarget, meta, mixedChannelSnapshot, { overwriteExisting: true })).toEqual({
        imported: 1,
        skipped: 1,
        rejected: false,
    })
    expect(channelTarget.channelCache!.peek("102")).toBe(liveCh2)
    expect(channelTarget.channelCache!.hasCompleteGuild("100")).toBe(false)

    // 2. Live-complete role guild receives 1 valid + 1 malformed role under overwriteExisting: true
    const roleTarget = makeStores(() => 0)
    const liveRole1 = makeRole("100", "1", 1, 8n)
    const liveRole2 = makeRole("100", "2", 2, 16n)
    roleTarget.resources!.complete(
        roleTarget.resources!.begin({ selection: { kind: "roles", guildId: "100" }, replace: true }),
        [liveRole1, liveRole2],
    )
    expect(roleTarget.resources!.hasCompleteRoles("100")).toBe(true)

    const mixedRoleSnapshot: CacheSnapshot<MessageCore> = {
        version: 1,
        exportedAt: wallNow - 1_000,
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        completeRoleGuildIds: ["100"],
        completeChannelGuildIds: [],
        entries: {
            roles: [
                { key: "100:1", value: makeRole("100", "1", 1, 99n), expiresAt: null },
                { key: "100:3", value: makeRole("100", "3", 3, -1n), expiresAt: null },
            ],
        },
    }
    expect(importClientSnapshot(roleTarget, meta, mixedRoleSnapshot, { overwriteExisting: true })).toEqual({
        imported: 1,
        skipped: 1,
        rejected: false,
    })
    expect(roleTarget.resources!.peek("roles", "100", "2")).toBe(liveRole2)
    expect(roleTarget.resources!.hasCompleteRoles("100")).toBe(false)
})

test("exact forward LRU simulation prevents deleting live guilds whose interleaved replacements would be evicted", () => {
    const wallNow = 1_750_000_000_000
    const meta = {
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        closingOrClosed: () => false,
        wallNow: () => wallNow,
    } as const
    const makeThread = (guildId: string, id: string, parentId: string): GuildChannel =>
        Object.freeze({
            id,
            guildId,
            type: ChannelType.PublicThread,
            parentId,
            ownerId: "50",
            name: `th-${id}`,
            archived: false,
            locked: false,
            autoArchiveMinutes: 1440,
            archiveTimestamp: "2026-01-01T00:00:00.000Z",
            createdAt: "2026-01-01T00:00:00.000Z",
        }) as unknown as GuildChannel

    // 1. Channels [a1, t1, t2, a2] under maxEntries: 3 -> guild A must NOT be deleted only to evict a1
    const chCase1: ClientCacheStores<MessageCore> = {
        cache: undefined,
        resources: undefined,
        channelCache: new ChannelCache({ maxEntries: 3, maxBytes: 1_000_000, maxAgeMs: null }, () => 0),
        userCache: new UserCache({}, () => 0),
    }
    const chCase1LiveA = makeChannel("100", "a-live", 1n, 0n)
    chCase1.channelCache!.complete(chCase1.channelCache!.begin({ guildId: "100", replace: true }), [chCase1LiveA])
    const chCase1Snap: CacheSnapshot<MessageCore> = {
        version: 1,
        exportedAt: wallNow - 1_000,
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        completeRoleGuildIds: [],
        completeChannelGuildIds: ["100"],
        entries: {
            channels: [
                { key: "a1", value: makeChannel("100", "a1", 1n, 0n), expiresAt: null },
                { key: "t1", value: makeThread("300", "t1", "p1"), expiresAt: null },
                { key: "t2", value: makeThread("300", "t2", "p1"), expiresAt: null },
                { key: "a2", value: makeChannel("100", "a2", 1n, 0n), expiresAt: null },
            ],
        },
    }
    expect(importClientSnapshot(chCase1, meta, chCase1Snap, { overwriteExisting: true })).toEqual({
        imported: 2,
        skipped: 2,
        rejected: false,
    })
    expect(chCase1.channelCache!.peek("a-live")).toBe(chCase1LiveA)
    expect(chCase1.channelCache!.hasCompleteGuild("100")).toBe(true)
    expect(chCase1.channelCache!.peek("t1")?.id).toBe("t1")
    expect(chCase1.channelCache!.peek("t2")?.id).toBe("t2")

    // 2. Channels [a1, c1, b1, b2, a2] under maxEntries: 4 -> guild B replaces cleanly, guild A stays live
    const chCase2: ClientCacheStores<MessageCore> = {
        cache: undefined,
        resources: undefined,
        channelCache: new ChannelCache({ maxEntries: 4, maxBytes: 1_000_000, maxAgeMs: null }, () => 0),
        userCache: new UserCache({}, () => 0),
    }
    const chCase2LiveA = makeChannel("100", "a-live", 1n, 0n)
    const chCase2LiveB = makeChannel("200", "b-live", 1n, 0n)
    chCase2.channelCache!.complete(chCase2.channelCache!.begin({ guildId: "100", replace: true }), [chCase2LiveA])
    chCase2.channelCache!.complete(chCase2.channelCache!.begin({ guildId: "200", replace: true }), [chCase2LiveB])
    const chCase2Snap: CacheSnapshot<MessageCore> = {
        version: 1,
        exportedAt: wallNow - 1_000,
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        completeRoleGuildIds: [],
        completeChannelGuildIds: ["100", "200"],
        entries: {
            channels: [
                { key: "a1", value: makeChannel("100", "a1", 1n, 0n), expiresAt: null },
                { key: "c1", value: makeChannel("300", "c1", 1n, 0n), expiresAt: null },
                { key: "b1", value: makeChannel("200", "b1", 1n, 0n), expiresAt: null },
                { key: "b2", value: makeChannel("200", "b2", 1n, 0n), expiresAt: null },
                { key: "a2", value: makeChannel("100", "a2", 1n, 0n), expiresAt: null },
            ],
        },
    }
    expect(importClientSnapshot(chCase2, meta, chCase2Snap, { overwriteExisting: true })).toEqual({
        imported: 3,
        skipped: 2,
        rejected: false,
    })
    expect(chCase2.channelCache!.peek("a-live")).toBe(chCase2LiveA)
    expect(chCase2.channelCache!.hasCompleteGuild("100")).toBe(true)
    expect(chCase2.channelCache!.peek("b-live")).toBeUndefined()
    expect(chCase2.channelCache!.peek("b1")?.id).toBe("b1")
    expect(chCase2.channelCache!.peek("b2")?.id).toBe("b2")
    expect(chCase2.channelCache!.hasCompleteGuild("200")).toBe(true)
    expect(chCase2.channelCache!.peek("c1")?.id).toBe("c1")

    // 3. Channels interleaved maxBytes overflow [a1, b1, b2, a2] (3 channels fit in maxBytes, 4 do not)
    const chBytesA1 = makeChannel("100", "a1", 1n, 0n)
    const chBytesA2 = makeChannel("100", "a2", 1n, 0n)
    const chBytesB1 = makeChannel("200", "b1", 1n, 0n)
    const chBytesB2 = makeChannel("200", "b2", 1n, 0n)
    const chBytesLiveA = makeChannel("100", "al", 1n, 0n)
    const chBytesLiveB = makeChannel("200", "bl", 1n, 0n)
    const chByteLimit =
        bigIntJsonByteLength(chBytesLiveA) + bigIntJsonByteLength(chBytesB1) + bigIntJsonByteLength(chBytesB2)
    expect(
        bigIntJsonByteLength(chBytesA1) +
            bigIntJsonByteLength(chBytesB1) +
            bigIntJsonByteLength(chBytesB2) +
            bigIntJsonByteLength(chBytesA2),
    ).toBeGreaterThan(chByteLimit)
    const chCase3: ClientCacheStores<MessageCore> = {
        cache: undefined,
        resources: undefined,
        channelCache: new ChannelCache({ maxEntries: 10, maxBytes: chByteLimit, maxAgeMs: null }, () => 0),
        userCache: new UserCache({}, () => 0),
    }
    chCase3.channelCache!.complete(chCase3.channelCache!.begin({ guildId: "100", replace: true }), [chBytesLiveA])
    chCase3.channelCache!.complete(chCase3.channelCache!.begin({ guildId: "200", replace: true }), [chBytesLiveB])
    const chCase3Snap: CacheSnapshot<MessageCore> = {
        version: 1,
        exportedAt: wallNow - 1_000,
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        completeRoleGuildIds: [],
        completeChannelGuildIds: ["100", "200"],
        entries: {
            channels: [
                { key: "a1", value: chBytesA1, expiresAt: null },
                { key: "b1", value: chBytesB1, expiresAt: null },
                { key: "b2", value: chBytesB2, expiresAt: null },
                { key: "a2", value: chBytesA2, expiresAt: null },
            ],
        },
    }
    expect(importClientSnapshot(chCase3, meta, chCase3Snap, { overwriteExisting: true })).toEqual({
        imported: 2,
        skipped: 2,
        rejected: false,
    })
    expect(chCase3.channelCache!.peek("al")).toBe(chBytesLiveA)
    expect(chCase3.channelCache!.hasCompleteGuild("100")).toBe(true)
    expect(chCase3.channelCache!.peek("bl")).toBeUndefined()
    expect(chCase3.channelCache!.peek("b1")?.id).toBe("b1")
    expect(chCase3.channelCache!.peek("b2")?.id).toBe("b2")
    expect(chCase3.channelCache!.hasCompleteGuild("200")).toBe(true)

    // 4. Roles [a1, t1, t2, a2] under maxEntries: 3 (non-complete guild 300 entries interleaved with complete guild 100)
    const roleCase1: ClientCacheStores<MessageCore> = {
        cache: undefined,
        resources: new GuildCache({ roles: { maxEntries: 3, maxBytes: 1_000_000, maxAgeMs: null } }, () => 0),
        channelCache: undefined,
        userCache: new UserCache({}, () => 0),
    }
    const roleCase1LiveA = makeRole("100", "a-live", 1, 1n)
    roleCase1.resources!.complete(
        roleCase1.resources!.begin({ selection: { kind: "roles", guildId: "100" }, replace: true }),
        [roleCase1LiveA],
    )
    const roleCase1Snap: CacheSnapshot<MessageCore> = {
        version: 1,
        exportedAt: wallNow - 1_000,
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        completeRoleGuildIds: ["100"],
        completeChannelGuildIds: [],
        entries: {
            roles: [
                { key: "100:a1", value: makeRole("100", "a1", 1, 1n), expiresAt: null },
                { key: "300:t1", value: makeRole("300", "t1", 1, 1n), expiresAt: null },
                { key: "300:t2", value: makeRole("300", "t2", 2, 1n), expiresAt: null },
                { key: "100:a2", value: makeRole("100", "a2", 2, 1n), expiresAt: null },
            ],
        },
    }
    expect(importClientSnapshot(roleCase1, meta, roleCase1Snap, { overwriteExisting: true })).toEqual({
        imported: 2,
        skipped: 2,
        rejected: false,
    })
    expect(roleCase1.resources!.peek("roles", "100", "a-live")).toBe(roleCase1LiveA)
    expect(roleCase1.resources!.hasCompleteRoles("100")).toBe(true)
    expect(roleCase1.resources!.peek("roles", "300", "t1")?.id).toBe("t1")
    expect(roleCase1.resources!.peek("roles", "300", "t2")?.id).toBe("t2")

    // 5. Roles [a1, c1, b1, b2, a2] under maxEntries: 4 -> guild B replaces cleanly, guild A stays live
    const roleCase2: ClientCacheStores<MessageCore> = {
        cache: undefined,
        resources: new GuildCache({ roles: { maxEntries: 4, maxBytes: 1_000_000, maxAgeMs: null } }, () => 0),
        channelCache: undefined,
        userCache: new UserCache({}, () => 0),
    }
    const roleCase2LiveA = makeRole("100", "a-live", 1, 1n)
    const roleCase2LiveB = makeRole("200", "b-live", 1, 1n)
    roleCase2.resources!.complete(
        roleCase2.resources!.begin({ selection: { kind: "roles", guildId: "100" }, replace: true }),
        [roleCase2LiveA],
    )
    roleCase2.resources!.complete(
        roleCase2.resources!.begin({ selection: { kind: "roles", guildId: "200" }, replace: true }),
        [roleCase2LiveB],
    )
    const roleCase2Snap: CacheSnapshot<MessageCore> = {
        version: 1,
        exportedAt: wallNow - 1_000,
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        completeRoleGuildIds: ["100", "200"],
        completeChannelGuildIds: [],
        entries: {
            roles: [
                { key: "100:a1", value: makeRole("100", "a1", 1, 1n), expiresAt: null },
                { key: "300:c1", value: makeRole("300", "c1", 1, 1n), expiresAt: null },
                { key: "200:b1", value: makeRole("200", "b1", 1, 1n), expiresAt: null },
                { key: "200:b2", value: makeRole("200", "b2", 2, 1n), expiresAt: null },
                { key: "100:a2", value: makeRole("100", "a2", 2, 1n), expiresAt: null },
            ],
        },
    }
    expect(importClientSnapshot(roleCase2, meta, roleCase2Snap, { overwriteExisting: true })).toEqual({
        imported: 3,
        skipped: 2,
        rejected: false,
    })
    expect(roleCase2.resources!.peek("roles", "100", "a-live")).toBe(roleCase2LiveA)
    expect(roleCase2.resources!.hasCompleteRoles("100")).toBe(true)
    expect(roleCase2.resources!.peek("roles", "200", "b-live")).toBeUndefined()
    expect(roleCase2.resources!.peek("roles", "200", "b1")?.id).toBe("b1")
    expect(roleCase2.resources!.peek("roles", "200", "b2")?.id).toBe("b2")
    expect(roleCase2.resources!.hasCompleteRoles("200")).toBe(true)
    expect(roleCase2.resources!.peek("roles", "300", "c1")?.id).toBe("c1")

    // 6. Roles interleaved maxBytes overflow [a1, b1, b2, a2] (3 roles fit in maxBytes, 4 do not)
    const roleBytesA1 = makeRole("100", "a1", 1, 1n)
    const roleBytesA2 = makeRole("100", "a2", 2, 1n)
    const roleBytesB1 = makeRole("200", "b1", 1, 1n)
    const roleBytesB2 = makeRole("200", "b2", 2, 1n)
    const roleBytesLiveA = makeRole("100", "al", 1, 1n)
    const roleBytesLiveB = makeRole("200", "bl", 1, 1n)
    const roleByteLimit =
        bigIntJsonByteLength(roleBytesLiveA) + bigIntJsonByteLength(roleBytesB1) + bigIntJsonByteLength(roleBytesB2)
    expect(
        bigIntJsonByteLength(roleBytesA1) +
            bigIntJsonByteLength(roleBytesB1) +
            bigIntJsonByteLength(roleBytesB2) +
            bigIntJsonByteLength(roleBytesA2),
    ).toBeGreaterThan(roleByteLimit)
    const roleCase3: ClientCacheStores<MessageCore> = {
        cache: undefined,
        resources: new GuildCache({ roles: { maxEntries: 10, maxBytes: roleByteLimit, maxAgeMs: null } }, () => 0),
        channelCache: undefined,
        userCache: new UserCache({}, () => 0),
    }
    roleCase3.resources!.complete(
        roleCase3.resources!.begin({ selection: { kind: "roles", guildId: "100" }, replace: true }),
        [roleBytesLiveA],
    )
    roleCase3.resources!.complete(
        roleCase3.resources!.begin({ selection: { kind: "roles", guildId: "200" }, replace: true }),
        [roleBytesLiveB],
    )
    const roleCase3Snap: CacheSnapshot<MessageCore> = {
        version: 1,
        exportedAt: wallNow - 1_000,
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        completeRoleGuildIds: ["100", "200"],
        completeChannelGuildIds: [],
        entries: {
            roles: [
                { key: "100:a1", value: roleBytesA1, expiresAt: null },
                { key: "200:b1", value: roleBytesB1, expiresAt: null },
                { key: "200:b2", value: roleBytesB2, expiresAt: null },
                { key: "100:a2", value: roleBytesA2, expiresAt: null },
            ],
        },
    }
    expect(importClientSnapshot(roleCase3, meta, roleCase3Snap, { overwriteExisting: true })).toEqual({
        imported: 2,
        skipped: 2,
        rejected: false,
    })
    expect(roleCase3.resources!.peek("roles", "100", "al")).toBe(roleBytesLiveA)
    expect(roleCase3.resources!.hasCompleteRoles("100")).toBe(true)
    expect(roleCase3.resources!.peek("roles", "200", "bl")).toBeUndefined()
    expect(roleCase3.resources!.peek("roles", "200", "b1")?.id).toBe("b1")
    expect(roleCase3.resources!.peek("roles", "200", "b2")?.id).toBe("b2")
    expect(roleCase3.resources!.hasCompleteRoles("200")).toBe(true)
})

test("cross-guild and thread-vs-non-thread duplicate channel IDs never delete live complete guilds or leave stale completeness", () => {
    const wallNow = 1_750_000_000_000
    const meta = {
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        closingOrClosed: () => false,
        wallNow: () => wallNow,
    } as const
    const makeThread = (guildId: string, id: string, parentId: string): GuildChannel =>
        Object.freeze({
            id,
            guildId,
            type: ChannelType.PublicThread,
            parentId,
            ownerId: "50",
            name: `th-${id}`,
            archived: false,
            locked: false,
            autoArchiveMinutes: 1440,
            archiveTimestamp: "2026-01-01T00:00:00.000Z",
            createdAt: "2026-01-01T00:00:00.000Z",
        }) as unknown as GuildChannel

    // 1. Duplicate channel.id across two guilds under overwriteExisting: true does not delete live complete guild
    // channels and does not mark either partial guild complete
    const crossGuildTarget = makeStores(() => 0)
    const liveA = makeChannel("100", "a-live", 1n, 0n)
    const liveB = makeChannel("200", "b-live", 1n, 0n)
    crossGuildTarget.channelCache!.complete(crossGuildTarget.channelCache!.begin({ guildId: "100", replace: true }), [
        liveA,
    ])
    crossGuildTarget.channelCache!.complete(crossGuildTarget.channelCache!.begin({ guildId: "200", replace: true }), [
        liveB,
    ])
    const crossGuildSnapshot: CacheSnapshot<MessageCore> = {
        version: 1,
        exportedAt: wallNow - 1_000,
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        completeRoleGuildIds: [],
        completeChannelGuildIds: ["100", "200"],
        entries: {
            channels: [
                { key: "shared", value: makeChannel("100", "shared", 1n, 0n), expiresAt: null },
                { key: "a2", value: makeChannel("100", "a2", 1n, 0n), expiresAt: null },
                { key: "shared", value: makeChannel("200", "shared", 2n, 0n), expiresAt: null },
                { key: "b2", value: makeChannel("200", "b2", 2n, 0n), expiresAt: null },
            ],
        },
    }
    expect(importClientSnapshot(crossGuildTarget, meta, crossGuildSnapshot, { overwriteExisting: true })).toEqual({
        imported: 2,
        skipped: 2,
        rejected: false,
    })
    expect(crossGuildTarget.channelCache!.peek("a-live")).toBe(liveA)
    expect(crossGuildTarget.channelCache!.peek("b-live")).toBe(liveB)
    expect(crossGuildTarget.channelCache!.peek("shared")).toBeUndefined()
    expect(crossGuildTarget.channelCache!.peek("a2")?.guildId).toBe("100")
    expect(crossGuildTarget.channelCache!.peek("b2")?.guildId).toBe("200")
    expect(crossGuildTarget.channelCache!.hasCompleteGuild("100")).toBe(false)
    expect(crossGuildTarget.channelCache!.hasCompleteGuild("200")).toBe(false)

    // 2. Duplicate channel.id between a non-thread channel and a thread in the same guild skips both entries without
    // deleting live complete guild channels
    const threadVsChannelTarget = makeStores(() => 0)
    const liveOnly = makeChannel("100", "only-live", 1n, 0n)
    threadVsChannelTarget.channelCache!.complete(
        threadVsChannelTarget.channelCache!.begin({ guildId: "100", replace: true }),
        [liveOnly],
    )
    const threadVsChannelSnapshot: CacheSnapshot<MessageCore> = {
        version: 1,
        exportedAt: wallNow - 1_000,
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        completeRoleGuildIds: [],
        completeChannelGuildIds: ["100"],
        entries: {
            channels: [
                { key: "dup", value: makeChannel("100", "dup", 1n, 0n), expiresAt: null },
                { key: "dup", value: makeThread("100", "dup", "only-live"), expiresAt: null },
            ],
        },
    }
    expect(
        importClientSnapshot(threadVsChannelTarget, meta, threadVsChannelSnapshot, { overwriteExisting: true }),
    ).toEqual({
        imported: 0,
        skipped: 2,
        rejected: false,
    })
    expect(threadVsChannelTarget.channelCache!.peek("only-live")).toBe(liveOnly)
    expect(threadVsChannelTarget.channelCache!.peek("dup")).toBeUndefined()
    expect(threadVsChannelTarget.channelCache!.hasCompleteGuild("100")).toBe(true)

    // 3. Snapshot importing an existing live channel ID under another guild is rejected as a live cross-guild collision
    // without overwriting guild 100's channel or deleting guild 200's live complete list
    const overwriteOtherGuildTarget = makeStores(() => 0)
    const liveCh1 = makeChannel("100", "ch1", 1n, 0n)
    const liveCh2 = makeChannel("100", "ch2", 1n, 0n)
    const liveG2 = makeChannel("200", "g2-live", 2n, 0n)
    overwriteOtherGuildTarget.channelCache!.complete(
        overwriteOtherGuildTarget.channelCache!.begin({ guildId: "100", replace: true }),
        [liveCh1, liveCh2],
    )
    overwriteOtherGuildTarget.channelCache!.complete(
        overwriteOtherGuildTarget.channelCache!.begin({ guildId: "200", replace: true }),
        [liveG2],
    )
    expect(overwriteOtherGuildTarget.channelCache!.hasCompleteGuild("100")).toBe(true)
    expect(overwriteOtherGuildTarget.channelCache!.hasCompleteGuild("200")).toBe(true)

    const overwriteOtherGuildSnapshot: CacheSnapshot<MessageCore> = {
        version: 1,
        exportedAt: wallNow - 1_000,
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        completeRoleGuildIds: [],
        completeChannelGuildIds: ["200"],
        entries: {
            channels: [{ key: "ch1", value: makeChannel("200", "ch1", 5n, 0n), expiresAt: null }],
        },
    }
    expect(
        importClientSnapshot(overwriteOtherGuildTarget, meta, overwriteOtherGuildSnapshot, { overwriteExisting: true }),
    ).toEqual({
        imported: 0,
        skipped: 1,
        rejected: false,
    })
    expect(overwriteOtherGuildTarget.channelCache!.peek("ch1")).toBe(liveCh1)
    expect(overwriteOtherGuildTarget.channelCache!.peek("g2-live")).toBe(liveG2)
    expect(overwriteOtherGuildTarget.channelCache!.hasCompleteGuild("100")).toBe(true)
    expect(overwriteOtherGuildTarget.channelCache!.hasCompleteGuild("200")).toBe(true)

    // 4. Snapshot importing a thread with the same ID as a live cached non-thread channel is rejected without
    // overwriting the live channel or erasing guild 100's live complete list
    const overwriteWithThreadTarget = makeStores(() => 0)
    overwriteWithThreadTarget.channelCache!.complete(
        overwriteWithThreadTarget.channelCache!.begin({ guildId: "100", replace: true }),
        [liveCh1, liveCh2],
    )
    expect(overwriteWithThreadTarget.channelCache!.hasCompleteGuild("100")).toBe(true)

    const overwriteWithThreadSnapshot: CacheSnapshot<MessageCore> = {
        version: 1,
        exportedAt: wallNow - 1_000,
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        completeRoleGuildIds: [],
        completeChannelGuildIds: ["100"],
        entries: {
            channels: [{ key: "ch1", value: makeThread("100", "ch1", "ch2"), expiresAt: null }],
        },
    }
    expect(
        importClientSnapshot(overwriteWithThreadTarget, meta, overwriteWithThreadSnapshot, { overwriteExisting: true }),
    ).toEqual({
        imported: 0,
        skipped: 1,
        rejected: false,
    })
    expect(overwriteWithThreadTarget.channelCache!.peek("ch1")).toBe(liveCh1)
    expect(overwriteWithThreadTarget.channelCache!.hasCompleteGuild("100")).toBe(true)
})

test("rejects malformed forum appliedTagIds and availableTags so subsequent forum CHANNEL_UPDATE succeeds", () => {
    const wallNow = 1_750_000_000_000
    const meta = {
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        closingOrClosed: () => false,
        wallNow: () => wallNow,
    } as const

    const target = makeStores(() => 0)
    const validForum = Object.freeze({
        id: "f-ok",
        guildId: "101",
        type: ChannelType.Forum,
        name: "support",
        availableTags: Object.freeze([
            Object.freeze({ id: "tag-1", name: "Bug", moderated: false, emojiId: null, emojiName: "🐛" }),
            Object.freeze({ id: "tag-2", name: "Docs", moderated: true, emojiId: "900", emojiName: null }),
        ]),
    }) as unknown as GuildChannel
    const validPost = Object.freeze({
        id: "p-ok",
        guildId: "101",
        type: ChannelType.PublicThread,
        parentId: "f-ok",
        ownerId: "50",
        name: "bug-report",
        archived: false,
        locked: false,
        autoArchiveMinutes: 1440,
        archiveTimestamp: "2026-01-01T00:00:00.000Z",
        createdAt: "2026-01-01T00:00:00.000Z",
        appliedTagIds: Object.freeze(["tag-1"]),
    }) as unknown as GuildChannel

    const cleanForum = Object.freeze({
        id: "f-clean",
        guildId: "102",
        type: ChannelType.Forum,
        name: "clean-forum",
        availableTags: Object.freeze([
            Object.freeze({ id: "tag-3", name: "Info", moderated: false, emojiId: null, emojiName: null }),
        ]),
    }) as unknown as GuildChannel

    const snapshot: CacheSnapshot<MessageCore> = {
        version: 1,
        exportedAt: wallNow - 1_000,
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        completeRoleGuildIds: [],
        completeChannelGuildIds: ["100", "101", "102"],
        entries: {
            channels: [
                {
                    key: "p-bad-string",
                    value: {
                        id: "p-bad-string",
                        guildId: "101",
                        type: ChannelType.PublicThread,
                        parentId: "f-ok",
                        ownerId: "50",
                        name: "bad-post",
                        archived: false,
                        locked: false,
                        autoArchiveMinutes: 1440,
                        archiveTimestamp: "2026-01-01T00:00:00.000Z",
                        createdAt: "2026-01-01T00:00:00.000Z",
                        appliedTagIds: "not-an-array",
                    } as unknown as GuildChannel,
                    expiresAt: null,
                },
                {
                    key: "p-bad-empty",
                    value: {
                        id: "p-bad-empty",
                        guildId: "101",
                        type: ChannelType.PublicThread,
                        parentId: "f-ok",
                        ownerId: "50",
                        name: "empty-tag-post",
                        archived: false,
                        locked: false,
                        autoArchiveMinutes: 1440,
                        archiveTimestamp: "2026-01-01T00:00:00.000Z",
                        createdAt: "2026-01-01T00:00:00.000Z",
                        appliedTagIds: ["tag-1", ""],
                    } as unknown as GuildChannel,
                    expiresAt: null,
                },
                {
                    key: "f-bad-string",
                    value: {
                        id: "f-bad-string",
                        guildId: "100",
                        type: ChannelType.Forum,
                        name: "bad-forum-string",
                        availableTags: "bad",
                    } as unknown as GuildChannel,
                    expiresAt: null,
                },
                {
                    key: "f-bad-null-item",
                    value: {
                        id: "f-bad-null-item",
                        guildId: "100",
                        type: ChannelType.Forum,
                        name: "bad-forum-null",
                        availableTags: [null],
                    } as unknown as GuildChannel,
                    expiresAt: null,
                },
                {
                    key: "f-bad-tag-shape",
                    value: {
                        id: "f-bad-tag-shape",
                        guildId: "100",
                        type: ChannelType.Forum,
                        name: "bad-forum-shape",
                        availableTags: [{ id: "t1", name: "Bug", moderated: "nope", emojiId: null, emojiName: null }],
                    } as unknown as GuildChannel,
                    expiresAt: null,
                },
                { key: "f-ok", value: validForum, expiresAt: null },
                { key: "p-ok", value: validPost, expiresAt: null },
                { key: "f-clean", value: cleanForum, expiresAt: null },
            ],
        },
    }

    expect(importClientSnapshot(target, meta, snapshot)).toEqual({
        imported: 3,
        skipped: 5,
        rejected: false,
    })
    expect(target.channelCache!.peek("p-bad-string")).toBeUndefined()
    expect(target.channelCache!.peek("p-bad-empty")).toBeUndefined()
    expect(target.channelCache!.peek("f-bad-string")).toBeUndefined()
    expect(target.channelCache!.peek("f-bad-null-item")).toBeUndefined()
    expect(target.channelCache!.peek("f-bad-tag-shape")).toBeUndefined()
    expect(target.channelCache!.peek("f-ok")).toEqual(validForum)
    expect(target.channelCache!.peek("p-ok")).toEqual(validPost)
    expect(target.channelCache!.peek("f-clean")).toEqual(cleanForum)
    expect(target.channelCache!.hasCompleteGuild("100")).toBe(false)
    expect(target.channelCache!.hasCompleteGuild("101")).toBe(false)
    expect(target.channelCache!.hasCompleteGuild("102")).toBe(true)

    // Subsequent valid forum CHANNEL_UPDATE removing tag-1 succeeds without throwing and evicts the post applying tag-1
    const updatedForum = Object.freeze({
        id: "f-ok",
        guildId: "101",
        type: ChannelType.Forum,
        name: "support",
        availableTags: Object.freeze([
            Object.freeze({ id: "tag-2", name: "Docs", moderated: true, emojiId: "900", emojiName: null }),
        ]),
    }) as unknown as GuildChannel
    expect(() => target.channelCache!.event("guildChannelUpdate", updatedForum)).not.toThrow()
    expect(target.channelCache!.peek("f-ok")).toEqual(updatedForum)
    expect(target.channelCache!.peek("p-ok")).toBeUndefined()
})

test("rejects malformed/unowned duplicate channel IDs and live cross-guild collisions without erasing live guild lists", () => {
    const wallNow = 1_750_000_000_000
    const meta = {
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        closingOrClosed: () => false,
        wallNow: () => wallNow,
    } as const

    // 1. Malformed entry for c1 under g1 + valid entry for c1 under g2 (overwriteExisting: true, completeChannelGuildIds: [g2])
    const malformedDupTarget = makeStores(() => 0)
    const liveG1C1 = makeChannel("100", "c1", 1n, 0n)
    const liveG2Existing = makeChannel("200", "g2-live", 2n, 0n)
    malformedDupTarget.channelCache!.complete(
        malformedDupTarget.channelCache!.begin({ guildId: "100", replace: true }),
        [liveG1C1],
    )
    malformedDupTarget.channelCache!.complete(
        malformedDupTarget.channelCache!.begin({ guildId: "200", replace: true }),
        [liveG2Existing],
    )
    const malformedDupSnap: CacheSnapshot<MessageCore> = {
        version: 1,
        exportedAt: wallNow - 1_000,
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        completeRoleGuildIds: [],
        completeChannelGuildIds: ["200"],
        entries: {
            channels: [
                {
                    key: "c1",
                    value: { id: "c1", guildId: "100", type: "bogus" } as unknown as GuildChannel,
                    expiresAt: null,
                },
                { key: "c1", value: makeChannel("200", "c1", 9n, 0n), expiresAt: null },
            ],
        },
    }
    expect(importClientSnapshot(malformedDupTarget, meta, malformedDupSnap, { overwriteExisting: true })).toEqual({
        imported: 0,
        skipped: 2,
        rejected: false,
    })
    expect(malformedDupTarget.channelCache!.peek("c1")).toBe(liveG1C1)
    expect(malformedDupTarget.channelCache!.peek("g2-live")).toBe(liveG2Existing)
    expect(malformedDupTarget.channelCache!.hasCompleteGuild("100")).toBe(true)
    expect(malformedDupTarget.channelCache!.hasCompleteGuild("200")).toBe(true)

    // 2. Unowned-shard valid entry for c1 + owned-shard valid entry for c1 (2-shard client owning shard 0 only)
    const shard0Guild = "100"
    const shard1Guild = String(1n << 22n)
    const shardedMeta = {
        totalShards: 2,
        shardIds: [0],
        messageFields: null,
        closingOrClosed: () => false,
        wallNow: () => wallNow,
    } as const
    const shardedTarget = makeStores(() => 0)
    const liveOwned = makeChannel(shard0Guild, "owned-live", 1n, 0n)
    shardedTarget.channelCache!.complete(shardedTarget.channelCache!.begin({ guildId: shard0Guild, replace: true }), [
        liveOwned,
    ])
    const unownedDupSnap: CacheSnapshot<MessageCore> = {
        version: 1,
        exportedAt: wallNow - 1_000,
        totalShards: 2,
        shardIds: [0, 1],
        messageFields: null,
        completeRoleGuildIds: [],
        completeChannelGuildIds: [shard0Guild],
        entries: {
            channels: [
                { key: "c1", value: makeChannel(shard1Guild, "c1", 1n, 0n), expiresAt: null },
                { key: "c1", value: makeChannel(shard0Guild, "c1", 2n, 0n), expiresAt: null },
            ],
        },
    }
    expect(importClientSnapshot(shardedTarget, shardedMeta, unownedDupSnap, { overwriteExisting: true })).toEqual({
        imported: 0,
        skipped: 2,
        rejected: false,
    })
    expect(shardedTarget.channelCache!.peek("owned-live")).toBe(liveOwned)
    expect(shardedTarget.channelCache!.peek("c1")).toBeUndefined()
    expect(shardedTarget.channelCache!.hasCompleteGuild(shard0Guild)).toBe(true)

    // 3. Mismatched key !== value.id marks both channel IDs conflicting and prevents replacing either guild
    const mismatchTarget = makeStores(() => 0)
    const liveM200 = makeChannel("200", "m200-live", 1n, 0n)
    mismatchTarget.channelCache!.complete(mismatchTarget.channelCache!.begin({ guildId: "200", replace: true }), [
        liveM200,
    ])
    const mismatchSnap: CacheSnapshot<MessageCore> = {
        version: 1,
        exportedAt: wallNow - 1_000,
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        completeRoleGuildIds: [],
        completeChannelGuildIds: ["200"],
        entries: {
            channels: [
                { key: "c1", value: makeChannel("100", "c2", 1n, 0n), expiresAt: null },
                { key: "c1", value: makeChannel("200", "c1", 2n, 0n), expiresAt: null },
            ],
        },
    }
    expect(importClientSnapshot(mismatchTarget, meta, mismatchSnap, { overwriteExisting: true })).toEqual({
        imported: 0,
        skipped: 2,
        rejected: false,
    })
    expect(mismatchTarget.channelCache!.peek("m200-live")).toBe(liveM200)
    expect(mismatchTarget.channelCache!.peek("c1")).toBeUndefined()
    expect(mismatchTarget.channelCache!.hasCompleteGuild("200")).toBe(true)

    // 4. Snapshot containing ONLY valid c1 under g2 + g2-new when live cache already holds c1 under g1 -> c1 is
    // rejected as a live cross-guild collision, g1 stays intact & complete, g2's live channels are NOT erased, and g2
    // is NOT marked complete
    const liveCollisionTarget = makeStores(() => 0)
    const liveC1 = makeChannel("100", "c1", 1n, 0n)
    const liveG2 = makeChannel("200", "g2-live", 2n, 0n)
    liveCollisionTarget.channelCache!.complete(
        liveCollisionTarget.channelCache!.begin({ guildId: "100", replace: true }),
        [liveC1],
    )
    liveCollisionTarget.channelCache!.complete(
        liveCollisionTarget.channelCache!.begin({ guildId: "200", replace: true }),
        [liveG2],
    )
    const liveCollisionSnap: CacheSnapshot<MessageCore> = {
        version: 1,
        exportedAt: wallNow - 1_000,
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        completeRoleGuildIds: [],
        completeChannelGuildIds: ["200"],
        entries: {
            channels: [
                { key: "c1", value: makeChannel("200", "c1", 5n, 0n), expiresAt: null },
                { key: "g2-new", value: makeChannel("200", "g2-new", 6n, 0n), expiresAt: null },
            ],
        },
    }
    expect(importClientSnapshot(liveCollisionTarget, meta, liveCollisionSnap, { overwriteExisting: true })).toEqual({
        imported: 1,
        skipped: 1,
        rejected: false,
    })
    expect(liveCollisionTarget.channelCache!.peek("c1")).toBe(liveC1)
    expect(liveCollisionTarget.channelCache!.hasCompleteGuild("100")).toBe(true)
    expect(liveCollisionTarget.channelCache!.peek("g2-live")).toBe(liveG2)
    expect(liveCollisionTarget.channelCache!.peek("g2-new")?.guildId).toBe("200")
    expect(liveCollisionTarget.channelCache!.hasCompleteGuild("200")).toBe(false)
})

test("rejects snapshot thread channels missing required GuildThreadChannel fields or malformed membership", () => {
    const wallNow = 1_750_000_000_000
    const meta = {
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        closingOrClosed: () => false,
        wallNow: () => wallNow,
    } as const

    const baseThread = {
        guildId: "100",
        type: ChannelType.PublicThread,
        parentId: "p-1",
        ownerId: "50",
        name: "thread",
        archived: false,
        locked: false,
        autoArchiveMinutes: 1440,
        archiveTimestamp: "2026-01-01T00:00:00.000Z",
        createdAt: "2026-01-01T00:00:00.000Z",
    } as const

    const validPrivateThread = Object.freeze({
        ...baseThread,
        id: "th-private-ok",
        guildId: "101",
        type: ChannelType.PrivateThread,
        invitable: false,
        membership: Object.freeze({ joinedAt: "2026-01-01T00:05:00.000Z", flags: 0 }),
    }) as unknown as GuildChannel

    const target = makeStores(() => 0)
    const snapshot: CacheSnapshot<MessageCore> = {
        version: 1,
        exportedAt: wallNow - 1_000,
        totalShards: 1,
        shardIds: [0],
        messageFields: null,
        completeRoleGuildIds: [],
        completeChannelGuildIds: [],
        entries: {
            channels: [
                {
                    key: "th-no-owner",
                    value: { ...baseThread, id: "th-no-owner", ownerId: undefined } as unknown as GuildChannel,
                    expiresAt: null,
                },
                {
                    key: "th-no-name",
                    value: { ...baseThread, id: "th-no-name", name: undefined } as unknown as GuildChannel,
                    expiresAt: null,
                },
                {
                    key: "th-bad-archived",
                    value: { ...baseThread, id: "th-bad-archived", archived: "no" } as unknown as GuildChannel,
                    expiresAt: null,
                },
                {
                    key: "th-bad-locked",
                    value: { ...baseThread, id: "th-bad-locked", locked: 0 } as unknown as GuildChannel,
                    expiresAt: null,
                },
                {
                    key: "th-bad-auto-archive",
                    value: {
                        ...baseThread,
                        id: "th-bad-auto-archive",
                        autoArchiveMinutes: Number.NaN,
                    } as unknown as GuildChannel,
                    expiresAt: null,
                },
                {
                    key: "th-no-archive-ts",
                    value: {
                        ...baseThread,
                        id: "th-no-archive-ts",
                        archiveTimestamp: undefined,
                    } as unknown as GuildChannel,
                    expiresAt: null,
                },
                {
                    key: "th-no-created-at",
                    value: { ...baseThread, id: "th-no-created-at", createdAt: "" } as unknown as GuildChannel,
                    expiresAt: null,
                },
                {
                    key: "th-private-no-invitable",
                    value: {
                        ...baseThread,
                        id: "th-private-no-invitable",
                        type: ChannelType.PrivateThread,
                    } as unknown as GuildChannel,
                    expiresAt: null,
                },
                {
                    key: "th-bad-membership-ts",
                    value: {
                        ...baseThread,
                        id: "th-bad-membership-ts",
                        membership: { joinedAt: "", flags: 0 },
                    } as unknown as GuildChannel,
                    expiresAt: null,
                },
                {
                    key: "th-bad-membership-flags",
                    value: {
                        ...baseThread,
                        id: "th-bad-membership-flags",
                        membership: { joinedAt: "2026-01-01T00:05:00.000Z", flags: Number.POSITIVE_INFINITY },
                    } as unknown as GuildChannel,
                    expiresAt: null,
                },
                {
                    key: "th-invalid-archive-ts",
                    value: {
                        ...baseThread,
                        id: "th-invalid-archive-ts",
                        archiveTimestamp: "not-a-timestamp",
                    } as unknown as GuildChannel,
                    expiresAt: null,
                },
                {
                    key: "th-invalid-created-ts",
                    value: {
                        ...baseThread,
                        id: "th-invalid-created-ts",
                        createdAt: "invalid-date",
                    } as unknown as GuildChannel,
                    expiresAt: null,
                },
                {
                    key: "th-fractional-membership-flags",
                    value: {
                        ...baseThread,
                        id: "th-fractional-membership-flags",
                        membership: { joinedAt: "2026-01-01T00:05:00.000Z", flags: 1.5 },
                    } as unknown as GuildChannel,
                    expiresAt: null,
                },
                {
                    key: "th-string-message-count",
                    value: {
                        ...baseThread,
                        id: "th-string-message-count",
                        messageCount: "12",
                    } as unknown as GuildChannel,
                    expiresAt: null,
                },
                {
                    key: "th-fractional-auto-archive",
                    value: {
                        ...baseThread,
                        id: "th-fractional-auto-archive",
                        autoArchiveMinutes: 60.5,
                    } as unknown as GuildChannel,
                    expiresAt: null,
                },
                { key: "th-private-ok", value: validPrivateThread, expiresAt: null },
            ],
        },
    }

    expect(importClientSnapshot(target, meta, snapshot)).toEqual({
        imported: 1,
        skipped: 15,
        rejected: false,
    })
    expect(target.channelCache!.peek("th-no-owner")).toBeUndefined()
    expect(target.channelCache!.peek("th-no-name")).toBeUndefined()
    expect(target.channelCache!.peek("th-bad-archived")).toBeUndefined()
    expect(target.channelCache!.peek("th-bad-locked")).toBeUndefined()
    expect(target.channelCache!.peek("th-bad-auto-archive")).toBeUndefined()
    expect(target.channelCache!.peek("th-no-archive-ts")).toBeUndefined()
    expect(target.channelCache!.peek("th-no-created-at")).toBeUndefined()
    expect(target.channelCache!.peek("th-private-no-invitable")).toBeUndefined()
    expect(target.channelCache!.peek("th-bad-membership-ts")).toBeUndefined()
    expect(target.channelCache!.peek("th-bad-membership-flags")).toBeUndefined()
    expect(target.channelCache!.peek("th-invalid-archive-ts")).toBeUndefined()
    expect(target.channelCache!.peek("th-invalid-created-ts")).toBeUndefined()
    expect(target.channelCache!.peek("th-fractional-membership-flags")).toBeUndefined()
    expect(target.channelCache!.peek("th-string-message-count")).toBeUndefined()
    expect(target.channelCache!.peek("th-fractional-auto-archive")).toBeUndefined()
    expect(target.channelCache!.peek("th-private-ok")).toEqual(validPrivateThread)
})
