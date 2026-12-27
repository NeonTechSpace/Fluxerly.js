import type * as Effect from "effect/Effect"
import type { SessionSnapshot, ShardingOptions } from "#sdk/sharding"

/**
 * Effect-native Identify coordinator accepted by the Effect API's sharding.identify option.
 * The permit method may return either an Effect, which runs directly with services captured when createClient
 * executes, or a Promise for compatibility with Promise-based coordinators.
 * Creation binds and freezes the permit function so later mutation of the object has no effect
 *
 * @category Sharding and supervision
 */
export interface EffectIdentifyCoordinator<E = unknown, R = never> {
    /**
     * Complete when the shard may start a new session now. The SDK runs this before it opens the shard's connection and
     * sends Identify as soon as the connection is ready. Return either an Effect or a Promise.
     * Only one permit per client is outstanding at a time. One that has not settled after two minutes counts as failed.
     * Abort promptly when signal aborts or the executing Effect fiber is interrupted.
     * Failures are logged at Error with code lifecycle.identifyPermitFailed and retried like transient connection failures
     *
     * @param shardId The local shard about to start a new session
     * @param totalShards The plan's total shard count
     * @param signal Aborted when the SDK no longer needs this permit
     */
    permit(shardId: number, totalShards: number, signal: AbortSignal): Effect.Effect<void, E, R> | Promise<void>
}

/**
 * Effect-native resumable session store accepted by the Effect API's sharding.sessions option.
 * Both load and save may return either an Effect, which runs directly with services captured when createClient
 * executes, or a Promise such as {@link fileSessionStore}.
 * Creation binds and freezes both methods so later mutation of the object has no effect
 *
 * @category Sharding and supervision
 */
export interface EffectSessionStore<
    LoadError = unknown,
    LoadServices = never,
    SaveError = LoadError,
    SaveServices = LoadServices,
> {
    /**
     * Load the snapshot saved for this shard, or undefined when none exists.
     * Allowed 5,000 ms within the startup deadline, and failures log lifecycle.sessionLoadFailed and start a new session
     *
     * @param shardId The local shard starting up
     */
    load(
        shardId: number,
    ): Effect.Effect<SessionSnapshot | undefined, LoadError, LoadServices> | Promise<SessionSnapshot | undefined>
    /**
     * Save a connected shard's snapshot after its socket closes, or mark a loaded snapshot as used at startup.
     * Dispatches refused during a drain do not advance the saved sequence. Replay depends on Fluxer's retention limits.
     * Allowed 5,000 ms, and failures log lifecycle.sessionSaveFailed without blocking startup or shutdown
     *
     * @param shardId The local shard the snapshot belongs to
     * @param snapshot The frozen resumable state, or at startup the used copy with an empty sessionId
     */
    save(shardId: number, snapshot: SessionSnapshot): Effect.Effect<void, SaveError, SaveServices> | Promise<void>
}

/**
 * Sharding settings for the Effect API, accepting Effect-native or Promise-based identify coordinators and session stores
 *
 * @category Sharding and supervision
 */
export interface EffectShardingOptions<
    IdentifyError = unknown,
    IdentifyServices = never,
    LoadError = IdentifyError,
    LoadServices = IdentifyServices,
    SaveError = LoadError,
    SaveServices = LoadServices,
> extends Omit<ShardingOptions, "identify" | "sessions"> {
    /** Coordinate new-session Identify commands with other processes using an Effect or Promise hook */
    readonly identify?: EffectIdentifyCoordinator<IdentifyError, IdentifyServices>
    /** Persist resumable gateway sessions across restarts using an Effect or Promise store */
    readonly sessions?: EffectSessionStore<LoadError, LoadServices, SaveError, SaveServices>
}
