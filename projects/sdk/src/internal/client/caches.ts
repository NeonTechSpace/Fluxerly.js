/**
 * Client cache inspection, cache mutation, shard cache invalidation and diagnostics snapshot assembly.
 * Invariant: Cache inspection and mutation validate kinds and keys before touching any store, diagnostics snapshots
 * freeze every nested record, and shard disconnect gaps preserve resumable guild caches until a new session starts.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import * as Effect from "effect/Effect"
import type { ChannelOperation, ChannelOperationError } from "#sdk/channels"
import type {
    CacheDiagnostic,
    CacheEntriesOptions,
    CachedResources,
    CacheKind,
    ClientDiagnostics,
    ConnectionState,
    RequestOptions,
} from "#sdk/client"
import { ClientClosedError, ConfigurationError } from "#sdk/errors"
import type { GuildOperation, GuildOperationError } from "#sdk/guilds"
import type { InputValidationFailure } from "#sdk/input-validation"
import type { MessageCore } from "#sdk/messages"
import type { ShardState } from "#sdk/sharding"
import type { MessageCache } from "../cache.js"
import type { ChannelCache } from "../channel-cache.js"
import { channelList, type ChannelRequest } from "../channels.js"
import type { CountOwner } from "../counts.js"
import { inputId } from "../decode/primitives.js"
import { suspendInput } from "../defects.js"
import type { EventBus } from "../events.js"
import type { GatewayRequestBudget } from "../gateway-requests.js"
import type { GuildCache } from "../guild-cache.js"
import { guildList } from "../guild-lifecycle.js"
import { guildFetch, roleList, type GuildRequest } from "../guilds.js"
import type { ClientLogger } from "../logging.js"
import type { LogicalScheduler } from "../logical-scheduler.js"
import type { MemberChunkOwner } from "../member-chunks.js"
import type { PresenceOwner } from "../presence.js"
import type { RestOwner } from "../rest.js"
import { guildShardId, type ShardPlan } from "../sharding.js"
import { unsupportedKeyHint } from "../suggest.js"
import type { UserCache } from "../user-cache.js"
import { parseVoiceStateCacheKey, type VoiceStateCache } from "../voice-cache.js"
import { clearCaches, type ClientCaches } from "./intake.js"
import { formatDuration } from "./lifetime.js"

const cacheKinds = [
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
] as const satisfies readonly CacheKind[]

const emptyEntries = Object.freeze([])

/** The documented two-part CacheChange key format of each kind that has one */
const cachePairKeys = {
    messages: "channelId:messageId",
    members: "guildId:userId",
    roles: "guildId:id",
    emojis: "guildId:id",
    stickers: "guildId:id",
} as const

/** Build a ConfigurationError for an invalid cache kind with typo suggestions */
function invalidCacheKind(kind: unknown): ConfigurationError {
    return new ConfigurationError(
        "kind",
        typeof kind === "string" && kind.length <= 64
            ? `Unknown cache kind ${JSON.stringify(kind)}`
            : `The cache kind must be one of ${cacheKinds.join(", ")}`,
        {
            hint:
                typeof kind === "string"
                    ? unsupportedKeyHint(kind, cacheKinds, "cache kinds")
                    : `Supported cache kinds are ${cacheKinds.join(", ")}`,
        },
    )
}

/** The cache kind, or ConfigurationError for misuse */
function validCacheKind(kind: unknown): CacheKind {
    if (!(cacheKinds as readonly unknown[]).includes(kind)) throw invalidCacheKind(kind)
    return kind as CacheKind
}

const disabledCacheDiagnostic: CacheDiagnostic = Object.freeze({
    configured: false,
    retainedEntries: 0,
    accountedBytes: 0,
    maxEntries: null,
    maxBytes: null,
    hits: 0,
    misses: 0,
    evictions: Object.freeze({ capacity: 0, expiry: 0 }),
})

function freezeCacheDiagnostic(diagnostic: CacheDiagnostic | undefined): CacheDiagnostic {
    return diagnostic === undefined
        ? disabledCacheDiagnostic
        : Object.freeze({
              configured: diagnostic.configured,
              retainedEntries: diagnostic.retainedEntries,
              accountedBytes: diagnostic.accountedBytes,
              maxEntries: diagnostic.maxEntries,
              maxBytes: diagnostic.maxBytes,
              hits: diagnostic.hits,
              misses: diagnostic.misses,
              evictions: Object.freeze({
                  capacity: diagnostic.evictions.capacity,
                  expiry: diagnostic.evictions.expiry,
              }),
          })
}

/** The cache stores owned by one client */
export interface ClientCacheStores<M extends MessageCore> {
    readonly cache: MessageCache<M> | undefined
    readonly resources: GuildCache | undefined
    readonly channelCache: ChannelCache | undefined
    readonly userCache: UserCache
    readonly voiceStates?: VoiceStateCache | undefined
}

/** Caches and gateway-state owners closed or invalidated together on shard gaps and client shutdown */
export interface ClientResourceOwners<M extends MessageCore> extends ClientCacheStores<M> {
    readonly counts: CountOwner
    readonly memberChunks: MemberChunkOwner
    readonly presence: PresenceOwner
}

function readEntries<M extends MessageCore, K extends CacheKind>(
    caches: ClientCacheStores<M>,
    kind: K,
    limit: number,
): readonly CachedResources<M>[K][] {
    switch (kind) {
        case "messages":
            return (caches.cache?.entries(limit) ?? emptyEntries) as readonly CachedResources<M>[K][]
        case "guilds":
        case "members":
        case "roles":
        case "emojis":
        case "stickers":
            return (caches.resources?.entries(kind, limit) ?? emptyEntries) as readonly CachedResources<M>[K][]
        case "channels":
            return (caches.channelCache?.entries(limit) ?? emptyEntries) as readonly CachedResources<M>[K][]
        case "users":
        case "directMessages":
            return caches.userCache.entries(kind, limit) as readonly CachedResources<M>[K][]
        case "voiceStates":
            return (caches.voiceStates?.entries(limit) ?? emptyEntries) as readonly CachedResources<M>[K][]
    }
}

/** Validate options and return up to limit cached entries of kind */
export function readCacheEntries<M extends MessageCore, K extends CacheKind>(
    caches: ClientCacheStores<M>,
    kind: K,
    options?: CacheEntriesOptions,
): Effect.Effect<readonly CachedResources<M>[K][], ConfigurationError> {
    return suspendInput(() => {
        if (!cacheKinds.includes(kind)) return Effect.fail(invalidCacheKind(kind))
        if (options !== undefined && (typeof options !== "object" || options === null || Array.isArray(options)))
            return Effect.fail(new ConfigurationError("limit", "Cache entry options must contain only limit"))
        const unsupported = options && Object.keys(options).find((key) => key !== "limit")
        if (unsupported !== undefined)
            return Effect.fail(
                new ConfigurationError(
                    "limit",
                    `Unsupported option ${JSON.stringify(unsupported)} in the cache entry options`,
                    { hint: unsupportedKeyHint(unsupported, ["limit"]) },
                ),
            )
        // Read limit once, so the validated limit is the one applied
        const limitInput = options?.limit
        const limit = limitInput === undefined ? 100 : limitInput
        if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 1_000)
            return Effect.fail(
                new ConfigurationError("limit", "Cache entry limit must be a safe integer from 1 through 1,000"),
            )
        return Effect.sync(() => readEntries(caches, kind, limit))
    })
}

/** The public cache.clear: Every cache, or one validated kind */
export function clearClientCache<M extends MessageCore>(caches: ClientCaches<M>, kind?: CacheKind): void {
    if (kind === undefined) {
        clearCaches(caches)
        return
    }
    const valid = validCacheKind(kind)
    switch (valid) {
        case "messages":
            return caches.cache?.clear()
        case "guilds":
        case "members":
        case "roles":
        case "emojis":
        case "stickers":
            return caches.resources?.clearKind(valid)
        case "channels":
            return caches.channelCache?.clear()
        case "users":
        case "directMessages":
            return caches.userCache.invalidate(valid)
        case "voiceStates":
            return caches.voiceStates?.clear()
    }
}

/** The public cache.delete: One entry by its validated CacheChange key */
export function deleteClientCacheEntry<M extends MessageCore>(
    caches: ClientCacheStores<M>,
    kind: CacheKind,
    key: string,
): void {
    const valid = validCacheKind(kind)
    if (valid === "voiceStates") {
        if (parseVoiceStateCacheKey(key) === undefined)
            throw new ConfigurationError(
                "key",
                "A voiceStates cache key must be guildId:connectionId or dm:connectionId",
            )
        caches.voiceStates?.deleteKey(key)
        return
    }
    const format = cachePairKeys[valid as keyof typeof cachePairKeys] as string | undefined
    const split = typeof key === "string" ? key.split(":") : []
    const parts = split.map(inputId)
    if (parts.length !== (format === undefined ? 1 : 2) || parts.some((part) => part === undefined))
        throw new ConfigurationError("key", `A ${valid} cache key must be ${format ?? "a decimal ID"}`)
    const [first, second] = parts as [string, string | undefined]
    switch (valid) {
        case "messages":
            return caches.cache?.deleteMany(first, [second!])
        case "guilds":
        case "members":
        case "roles":
        case "emojis":
        case "stickers":
            // A community's own key is its ID, which the guild cache stores as both community and resource ID
            return caches.resources?.delete(valid, first, second ?? first)
        case "channels":
            return caches.channelCache?.delete(first)
        case "users":
        case "directMessages":
            return caches.userCache.invalidate(valid, first)
    }
}

/** Assemble a frozen point-in-time diagnostics snapshot for the client */
export function buildClientDiagnostics<M extends MessageCore>(options: {
    readonly state: ConnectionState
    readonly gatewayLatencyMs: number | null
    readonly shards: readonly ShardState[]
    readonly rest: RestOwner<M>
    readonly gatewayRequests: GatewayRequestBudget
    readonly events: EventBus<M>
    readonly caches: ClientCacheStores<M>
    readonly logging: ClientLogger
}): ClientDiagnostics {
    const { state, gatewayLatencyMs, shards, rest: restOwner, gatewayRequests, events, caches, logging } = options
    const rest = restOwner.diagnostics()
    const cacheDiagnostics = Object.freeze({
        messages: freezeCacheDiagnostic(caches.cache?.diagnostics()),
        guilds: freezeCacheDiagnostic(caches.resources?.diagnostics("guilds")),
        members: freezeCacheDiagnostic(caches.resources?.diagnostics("members")),
        roles: freezeCacheDiagnostic(caches.resources?.diagnostics("roles")),
        channels: freezeCacheDiagnostic(caches.channelCache?.diagnostics()),
        users: freezeCacheDiagnostic(caches.userCache.diagnostics("users")),
        directMessages: freezeCacheDiagnostic(caches.userCache.diagnostics("directMessages")),
        emojis: freezeCacheDiagnostic(caches.resources?.diagnostics("emojis")),
        stickers: freezeCacheDiagnostic(caches.resources?.diagnostics("stickers")),
        voiceStates: freezeCacheDiagnostic(caches.voiceStates?.diagnostics()),
    })
    return Object.freeze({
        state,
        gatewayLatencyMs,
        shards,
        rest: Object.freeze({
            activeRequests: rest.activeRequests,
            activeCapacity: rest.activeCapacity,
            queuedRequests: rest.queuedRequests,
            queuedCapacity: rest.queuedCapacity,
            queuedJsonBytes: rest.queuedJsonBytes,
            queuedJsonByteCapacity: rest.queuedJsonByteCapacity,
            rateLimitHold: rest.rateLimitHold,
        }),
        uploads: Object.freeze({ reservedBytes: rest.reservedUploadBytes, byteCapacity: rest.uploadByteCapacity }),
        gatewayRequests: Object.freeze(gatewayRequests.diagnostics()),
        events: Object.freeze(events.diagnostics()),
        caches: cacheDiagnostics,
        counters: logging.counters(),
    })
}

/** Close every cache and gateway-state owner owned by the client */
export function closeClientResources<M extends MessageCore>(owners: ClientResourceOwners<M>): void {
    owners.cache?.close()
    owners.counts.close()
    owners.memberChunks.close()
    owners.resources?.close()
    owners.userCache.close()
    owners.presence.close()
    owners.channelCache?.close()
    owners.voiceStates?.close()
}

/** Release a shard's guild-scoped entries when its next connection starts a new session, which replays nothing */
export function clearShardGuildResources<M extends MessageCore>(
    owners: Pick<ClientResourceOwners<M>, "resources" | "channelCache" | "voiceStates">,
    affects: (guildId: string | null | undefined) => boolean,
): void {
    owners.resources?.gap(affects)
    owners.channelCache?.gap(affects)
    owners.voiceStates?.clearShardGuilds(affects)
}

/**
 * Invalidate a shard's cached observations when its connection is lost. Guild-scoped entries stay while the shard can
 * still resume, because Fluxer's Resume replays every missed dispatch that changes them or refuses the session, and
 * clearShardGuildResources releases them once a new session is needed. Messages and users are cleared at once
 */
export function gapShardResources<M extends MessageCore>(options: {
    readonly owners: ClientResourceOwners<M>
    readonly shardId: number
    readonly affects: (guildId: string | null | undefined) => boolean
    readonly resumable: boolean
}): void {
    const { owners, shardId, affects, resumable } = options
    owners.cache?.gap(affects)
    if (resumable) {
        owners.resources?.pause(affects)
        owners.channelCache?.pause(affects)
    } else clearShardGuildResources(owners, affects)
    owners.userCache.gap(affects)
    owners.counts.detach(shardId)
    owners.memberChunks.detach(shardId)
    owners.presence.detach(shardId)
}

/** Guild list page size used when listing communities for restored-session cache refills */
const refillGuildPageSize = 200
/** Communities whose cache refill may fail before the refill stops */
const refillFailureLimit = 10
/** Upper bound on concurrent guild refills so restored caches warm up quickly without starving live REST traffic */
const maxRefillConcurrency = 4

class RefillStop {
    readonly _tag = "RefillStop"
}

/**
 * Refill the enabled guild, role and channel caches for the guilds of shards that resumed a stored session, since a
 * resumed session receives no guild data. Guilds are fetched with bounded concurrency (at most four guilds at a time)
 * through the REST scheduler so refill work waits out rate limits and yields promptly on cancellation or closure. It
 * stops after refillFailureLimit failed guilds, when a guild-list page does not move past the previous one and when
 * the client closes
 */
export function refillRestoredCaches(options: {
    readonly shards: ReadonlySet<number>
    readonly plan: ShardPlan
    readonly resources: GuildCache | undefined
    readonly channelCache: ChannelCache | undefined
    readonly logical: LogicalScheduler
    readonly logging: ClientLogger
    readonly concurrency?: number | undefined
    readonly skipGuild?: ((guildId: string) => boolean) | undefined
    readonly guild: <A>(
        operation: GuildOperation,
        build: () => GuildRequest<A> | InputValidationFailure,
        options?: RequestOptions,
    ) => Effect.Effect<A, GuildOperationError | ClientClosedError>
    readonly channel: <A>(
        operation: ChannelOperation,
        build: () => ChannelRequest<A> | InputValidationFailure,
        options?: RequestOptions,
    ) => Effect.Effect<A, ChannelOperationError | ClientClosedError>
}): Effect.Effect<void> {
    const { shards, plan, resources, channelCache, logical, logging, concurrency, skipGuild, guild, channel } = options
    const guildsEnabled = resources?.diagnostics("guilds").configured === true
    const rolesEnabled = resources?.diagnostics("roles").configured === true
    const channelsEnabled = channelCache !== undefined
    if (shards.size === 0 || (!guildsEnabled && !rolesEnabled && !channelsEnabled)) return Effect.void
    const maxWorkers = Math.min(maxRefillConcurrency, Math.max(1, Math.floor(concurrency ?? maxRefillConcurrency)))
    return Effect.gen(function* () {
        const startedAt = logical.now()
        const guildIds: string[] = []
        let after: string | undefined
        let failed = 0
        let firstError: unknown
        let stopped: string | undefined
        let skippedHydrated = 0
        while (true) {
            const page = yield* Effect.result(
                guild("guilds.fetchPage", () =>
                    guildList({ limit: refillGuildPageSize, ...(after === undefined ? {} : { after }) }),
                ),
            )
            if (page._tag === "Failure") {
                if (page.failure instanceof ClientClosedError) return
                firstError = page.failure
                stopped = "the bot's community list could not be read"
                break
            }
            // As in guilds.iterate, a page that repeats or goes back past the cursor would page forever
            const cursor = after
            if (cursor !== undefined && page.success.some((item) => BigInt(item.id) <= BigInt(cursor))) {
                stopped = "the bot's community list returned a page that did not move past the previous one"
                break
            }
            for (const item of page.success) {
                if (!shards.has(guildShardId(item.id, plan.totalShards))) continue
                if (skipGuild?.(item.id) === true) {
                    skippedHydrated += 1
                    continue
                }
                guildIds.push(item.id)
            }
            if (page.success.length < refillGuildPageSize) break
            after = page.success.at(-1)!.id
        }
        let refilled = 0
        let closed = false
        if (stopped === undefined && guildIds.length > 0) {
            let nextIndex = 0
            const workerCount = Math.min(maxWorkers, guildIds.length)
            const worker: Effect.Effect<void, RefillStop> = Effect.gen(function* () {
                while (!closed && stopped === undefined && nextIndex < guildIds.length) {
                    const guildId = guildIds[nextIndex++]!
                    const reads: Effect.Effect<unknown, unknown>[] = [
                        ...(guildsEnabled ? [guild("guilds.fetch", () => guildFetch(guildId))] : []),
                        ...(rolesEnabled ? [guild("roles.fetchAll", () => roleList(guildId))] : []),
                        ...(channelsEnabled ? [channel("channels.fetchAll", () => channelList(guildId))] : []),
                    ]
                    let failure: unknown
                    for (const read of reads) {
                        if (closed || stopped !== undefined) return
                        const result = yield* Effect.result(read)
                        if (result._tag === "Success") continue
                        if (result.failure instanceof ClientClosedError) {
                            closed = true
                            return yield* Effect.fail(new RefillStop())
                        }
                        failure ??= result.failure
                    }
                    if (closed) return yield* Effect.fail(new RefillStop())
                    if (failure === undefined) {
                        refilled += 1
                        continue
                    }
                    failed += 1
                    firstError ??= failure
                    if (failed >= refillFailureLimit && stopped === undefined) {
                        stopped = `${failed} communities failed`
                        return yield* Effect.fail(new RefillStop())
                    }
                }
            })
            yield* Effect.all(
                Array.from({ length: workerCount }, () => worker),
                { concurrency: workerCount, discard: true },
            ).pipe(
                Effect.catch(() => {
                    // allow-silent: RefillStop only aborts sibling refill workers after ClientClosedError or refillFailureLimit is recorded above
                    return Effect.void
                }),
            )
            if (closed) return
        }
        const durationMs = Math.round(logical.now() - startedAt)
        const shardText = `${shards.size} shard${shards.size === 1 ? "" : "s"}`
        logging.log({
            level: failed > 0 || stopped !== undefined ? "warn" : "info",
            category: "lifecycle",
            code: "lifecycle.cacheRefill",
            message:
                stopped !== undefined
                    ? `The cache refill after ${shardText} resumed saved sessions stopped after ${refilled} of ${guildIds.length} communities, because ${stopped}. The remaining cache entries fill as events and requests arrive`
                    : failed > 0
                      ? `Refilled the caches of ${refilled} of ${guildIds.length} communities after ${shardText} resumed saved sessions. The others failed, so their cache entries fill as events and requests arrive`
                      : `Refilled the caches of ${refilled} communit${refilled === 1 ? "y" : "ies"} after ${shardText} resumed saved sessions, in ${formatDuration(durationMs)}`,
            durationMs,
            ...(firstError === undefined ? {} : { error: firstError }),
            fields: {
                guilds: guildIds.length,
                refilled,
                failed,
                shards: shards.size,
                ...(skippedHydrated > 0 ? { skippedHydrated } : {}),
            },
        })
    })
}
