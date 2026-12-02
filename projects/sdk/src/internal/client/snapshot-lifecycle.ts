/**
 * Startup hydration and periodic or shutdown persistence for a client's optional CacheSnapshotStore.
 * Invariant: Snapshot load and save operations are bounded to 5,000 ms on the client's logical clock and fail open
 * with cache.snapshotLoadFailed or cache.snapshotSaveFailed Warn records so storage faults never block startup or
 * shutdown.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import * as Clock from "effect/Clock"
import type * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import type {
    CacheSnapshot,
    CacheSnapshotScope,
    CacheSnapshotShardSession,
    CacheSnapshotStore,
    CacheSnapshotSyncOptions,
} from "#sdk/cache-snapshot"
import type { MessageCore, MessageField } from "#sdk/messages"
import { importClientSnapshotDetailed } from "../cache-snapshot.js"
import type { ClientLogger } from "../logging.js"
import type { LogicalScheduler } from "../logical-scheduler.js"
import type { ShardPlan } from "../sharding.js"
import type { ClientCacheStores } from "./caches.js"
import { formatDuration } from "./lifetime.js"
import { runShardingHook } from "./sharding-hook.js"

/** Time allowed for one cache snapshot store load or save call */
export const snapshotStoreTimeoutMs = 5_000

/** Default maximum snapshot age used to skip redundant REST refills on session resume */
const defaultResumeHydrationMaxAgeMs = 60_000

/** Snapshot hydration facts retained for resumed-session cache-refill skipping */
export interface HydratedSnapshotRecord {
    readonly hydratedGuildIds: ReadonlySet<string>
    readonly hydratedChannelGuildIds: ReadonlySet<string>
    readonly exportedAt: number
    readonly maxSnapshotAgeMs: number
    readonly shardSessions?: Readonly<Record<string, CacheSnapshotShardSession>>
}

/** Build an immutable CacheSnapshotScope from an active ShardPlan and optional client identity fingerprint */
export function snapshotScopeForPlan(plan: ShardPlan, clientFingerprint?: string): CacheSnapshotScope {
    return Object.freeze({
        totalShards: plan.totalShards,
        shardIds: Object.freeze([...plan.shardIds]),
        ...(clientFingerprint === undefined ? {} : { clientFingerprint }),
    })
}

/**
 * Load and hydrate a cache snapshot before gateway connections open, bounded by snapshotStoreTimeoutMs.
 * Store errors and timeouts fail open with a cache.snapshotLoadFailed Warn record
 */
export function hydrateClientSnapshot<M extends MessageCore>(options: {
    readonly caches: ClientCacheStores<M> | undefined
    readonly snapshotSync: CacheSnapshotSyncOptions | undefined
    readonly plan: ShardPlan | undefined
    readonly messageFields: readonly MessageField[] | null
    readonly clientFingerprint?: string | undefined
    readonly closingOrClosed: () => boolean
    readonly logging: ClientLogger
    readonly logical: LogicalScheduler
    readonly context?: Context.Context<never>
    readonly wallNow?: () => number
    readonly onHydrated: (record: HydratedSnapshotRecord) => void
}): Effect.Effect<boolean> {
    const {
        caches,
        snapshotSync,
        plan,
        messageFields,
        clientFingerprint,
        closingOrClosed,
        logging,
        logical,
        context,
        wallNow,
        onHydrated,
    } = options
    if (
        snapshotSync === undefined ||
        snapshotSync.hydrateOnConnect === false ||
        caches === undefined ||
        plan === undefined ||
        closingOrClosed()
    )
        return Effect.succeed(false)
    const scope = snapshotScopeForPlan(plan, clientFingerprint)
    return runShardingHook<CacheSnapshot<M> | undefined>(() => snapshotSync.store.load(scope), logging.context).pipe(
        Effect.timeoutOrElse({
            duration: snapshotStoreTimeoutMs,
            orElse: () =>
                Effect.fail(
                    // @effect-diagnostics-next-line globalErrorInEffectFailure:off
                    new Error(
                        `The cache snapshot store's load did not finish within ${formatDuration(snapshotStoreTimeoutMs)}`,
                    ),
                ),
        }),
        Effect.provideService(Clock.Clock, logical.clock),
        Effect.map((loaded) => {
            if (loaded === undefined || closingOrClosed()) return false
            const result = importClientSnapshotDetailed(
                caches,
                {
                    totalShards: plan.totalShards,
                    shardIds: plan.shardIds,
                    messageFields,
                    ...(clientFingerprint === undefined ? {} : { clientFingerprint }),
                    closingOrClosed,
                    ...(wallNow === undefined ? {} : { wallNow }),
                },
                loaded,
                snapshotSync.maxSnapshotAgeMs === undefined ? undefined : { maxAgeMs: snapshotSync.maxSnapshotAgeMs },
            )
            if (result.report.rejected || result.exportedAt === undefined) return false
            onHydrated({
                hydratedGuildIds: result.hydratedGuildIds,
                hydratedChannelGuildIds: result.hydratedChannelGuildIds,
                exportedAt: result.exportedAt,
                maxSnapshotAgeMs: snapshotSync.maxSnapshotAgeMs ?? defaultResumeHydrationMaxAgeMs,
                ...(result.shardSessions === undefined ? {} : { shardSessions: result.shardSessions }),
            })
            return true
        }),
        Effect.catch((error) =>
            Effect.sync(() => {
                logging.log(
                    {
                        level: "warn",
                        category: "cache",
                        code: "cache.snapshotLoadFailed",
                        message:
                            "The cache snapshot store failed to load before startup, so the client starts with empty caches",
                        error,
                        origin: "application",
                    },
                    context,
                )
                return false
            }),
        ),
    )
}

/**
 * Persist one exported cache snapshot to the configured store, bounded by snapshotStoreTimeoutMs.
 * Store errors and timeouts fail open with a cache.snapshotSaveFailed Warn record
 */
export function persistClientSnapshot<M extends MessageCore>(options: {
    readonly store: CacheSnapshotStore
    readonly scope: CacheSnapshotScope
    readonly snapshot: CacheSnapshot<M>
    readonly logging: ClientLogger
    readonly logical: LogicalScheduler
    readonly context?: Context.Context<never>
    readonly reason: "periodic" | "shutdown"
}): Effect.Effect<void> {
    const { store, scope, snapshot, logging, logical, context, reason } = options
    return runShardingHook<void>(() => store.save(scope, snapshot), logging.context).pipe(
        Effect.timeoutOrElse({
            duration: snapshotStoreTimeoutMs,
            orElse: () =>
                Effect.fail(
                    // @effect-diagnostics-next-line globalErrorInEffectFailure:off
                    new Error(
                        `The cache snapshot store's save did not finish within ${formatDuration(snapshotStoreTimeoutMs)}`,
                    ),
                ),
        }),
        Effect.provideService(Clock.Clock, logical.clock),
        Effect.asVoid,
        Effect.catch((error) =>
            Effect.sync(() => {
                logging.log(
                    {
                        level: "warn",
                        category: "cache",
                        code: "cache.snapshotSaveFailed",
                        message:
                            reason === "shutdown"
                                ? "The cache snapshot store failed to save during shutdown, so the next start may begin with empty caches"
                                : "The cache snapshot store failed to save a periodic snapshot, so the previous stored snapshot remains",
                        error,
                        origin: "application",
                    },
                    context,
                )
            }),
        ),
    )
}
