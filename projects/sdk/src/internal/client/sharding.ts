/**
 * Shard coordination: Identify pacing and filtering, automatic shard sizing, 4011 resharding, restored-session cache
 * refill and shard-plan supervision.
 * Invariant: Automatic sharding sizes plans from the current-user community list under its own deadline, a 4011 move to
 * a larger plan releases old guild-scoped observations before adopting the new plan, and restored-session refills pace
 * through the REST scheduler one request at a time.
 * Implements [SDK contracts: Connection and recovery](/docs/SDK-CONTRACTS.md#connection-and-recovery)
 */
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Semaphore from "effect/Semaphore"
import type { CacheSnapshotShardSession, CacheSnapshotSyncOptions } from "#sdk/cache-snapshot"
import type { ChannelOperation, ChannelOperationError } from "#sdk/channels"
import type { RequestOptions } from "#sdk/client"
import {
    AuthenticationError,
    ClientClosedError,
    ConnectionError,
    ConnectionTimeoutError,
    RateLimitError,
    type ConnectError,
    type ConnectionFailure,
} from "#sdk/errors"
import { GuildOperationError, type GuildOperation } from "#sdk/guilds"
import type { ShardReadyEvent } from "#sdk/events"
import type { InputValidationFailure } from "#sdk/input-validation"
import type { MessageCore, MessageField } from "#sdk/messages"
import type { SessionSnapshot, SessionStore } from "#sdk/sharding"
import type { ChannelCache } from "../channel-cache.js"
import type { ChannelRequest } from "../channels.js"
import { nowMs } from "../clock.js"
import type { Configuration } from "../configuration.js"
import type { CountOwner } from "../counts.js"
import { record } from "../decode/primitives.js"
import { failures, keepConvertedFailures, mapFailureCause } from "../effect-failures.js"
import type { EventBus } from "../events.js"
import { AttemptFailure } from "../gateway.js"
import type { IdentifyFields } from "../gateway/commands.js"
import { automaticIgnoredEvents, suppressedRegistrations } from "../gateway/event-dispatches.js"
import type { GuildCache } from "../guild-cache.js"
import { guildList } from "../guild-lifecycle.js"
import type { GuildRequest } from "../guilds.js"
import type { InstanceResolver } from "../instance.js"
import type { ClientLogger } from "../logging.js"
import type { LogicalScheduler } from "../logical-scheduler.js"
import type { MemberChunkOwner } from "../member-chunks.js"
import type { PresenceOwner } from "../presence.js"
import {
    admitReshard,
    automaticShardPlan,
    guildsPerShard,
    guildShardId,
    largerShardPlan,
    type ShardPlan,
} from "../sharding.js"
import type { SocketFactory } from "../transport/index.js"
import { identifySpacingMs, startupBudgetMs } from "./backoff.js"
import { refillRestoredCaches, type ClientCacheStores } from "./caches.js"
import type { ClientCaches } from "./intake.js"
import { formatDuration, superviseShards } from "./lifetime.js"
import type { IdentifyGate } from "./setup.js"
import { runShardLoop, type ShardLoopHost } from "./shard-loop.js"
import { runShardingHook } from "./sharding-hook.js"
import { hydrateClientSnapshot, type HydratedSnapshotRecord } from "./snapshot-lifecycle.js"
import type { ClientState, WorkerRun } from "./state.js"

/** Guild list page size used to count guilds for automatic sharding, the largest Fluxer accepts */
const guildCountPageSize = 200

/** A guild-count page refused by a rate limit whose wait fits the count deadline, so the same page is asked again */
class CountRetry {
    constructor(readonly waitMs: number) {}
}

/** Translate a failed guild-count read into the startup failure that connect and run report */
function automaticPlanFailure(
    error: GuildOperationError | ClientClosedError,
    startupTimeoutMs: number,
): ConnectionFailure {
    // Closure during startup surfaces as ClientClosedError from connect, as for discovery
    if (error instanceof ClientClosedError) return new ConnectionError("discovery", "closed")
    if (error.status === 401) return new AuthenticationError()
    if (error.reason === "rateLimit") return new RateLimitError("http", error.retryAfterMs)
    if (error.reason === "timeout") return new ConnectionTimeoutError(startupTimeoutMs)
    // Every request from a blocked address is refused, so neither the token nor a fixed shard count is the fix
    const blocked = error.apiError?.code === "networkBlocked" ? error.apiError.explanation : undefined
    return new ConnectionError("discovery", error.reason === "response" ? "protocol" : "network", error.status, {
        cause: error,
        details: { detail: blocked ?? "the community count for automatic sharding could not be read" },
        hint:
            blocked === undefined || error.hint === undefined
                ? "Check that the bot token can list the bot's communities, or set sharding.totalShards to a number"
                : error.hint,
    })
}

/** What the shard coordinator needs from its owning client */
export interface ShardCoordinatorHost<M extends MessageCore> {
    readonly state: ClientState<M>
    readonly logging: ClientLogger
    readonly logical: LogicalScheduler
    readonly events: EventBus<M>
    readonly presence: PresenceOwner
    readonly resources: GuildCache | undefined
    readonly channelCache: ChannelCache | undefined
    readonly caches?: ClientCacheStores<M> | undefined
    readonly snapshotSync?: CacheSnapshotSyncOptions | undefined
    readonly messageFields?: readonly MessageField[] | null | undefined
    readonly clientFingerprint?: string | undefined
    readonly identifyGate: IdentifyGate | undefined
    readonly onReshard?: (() => void) | undefined
    readonly shardHost: () => ShardLoopHost<M>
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
}

/** Coordinates shard planning, Identify pacing, automatic resharding and restored-session refills */
export class ShardCoordinator<M extends MessageCore> {
    readonly #identify = Semaphore.makeUnsafe(1)
    /** Logical time before which the next fresh Identify may not be sent */
    #nextIdentifyAt = 0
    /** Logical times of recent moves to a larger automatic plan, oldest first */
    #reshards: number[] = []
    /** Shards that resumed a session from the session store, whose guild caches wait for a refill */
    readonly #restoredShards = new Set<number>()
    /** Exact session cursors loaded from the session store for each restored shard */
    readonly #restoredSessions = new Map<number, CacheSnapshotShardSession>()
    /** Fresh cache snapshot hydration facts used to skip redundant REST refills on session resume */
    #hydratedSnapshot: HydratedSnapshotRecord | undefined

    constructor(private readonly host: ShardCoordinatorHost<M>) {}

    markRestored(shardId: number, session?: CacheSnapshotShardSession): void {
        this.#restoredShards.add(shardId)
        if (session !== undefined) this.#restoredSessions.set(shardId, session)
        else this.#restoredSessions.delete(shardId)
    }

    /** Record freshly hydrated guilds from startup snapshot hydration so session resume can skip redundant refills */
    recordHydratedSnapshot(record: HydratedSnapshotRecord): void {
        this.#hydratedSnapshot = record
    }

    /**
     * Pace a fresh Identify across this client's shards, then wait for the supervisor's gate when one is configured.
     * An application identify coordinator replaces the SDK's own spacing, and its permits are requested one at a time.
     * A single unsharded, uncoordinated shard sends immediately
     */
    identifyPermit(shardId: number, send: () => void): Effect.Effect<void, AttemptFailure> {
        const coordinatorSelf = this
        const { state, logging, identifyGate } = this.host
        const plan = state.plan!
        const coordinator = state.activeConfiguration()?.identifyCoordinator
        const permit = coordinator
            ? runShardingHook<void>(
                  (signal) => coordinator.permit(shardId, plan.totalShards, signal),
                  logging.context,
              ).pipe(
                  Effect.asVoid,
                  // The coordinator is application code, so its failures are unknown values and stay as raised
                  mapFailureCause(keepConvertedFailures, (error) => {
                      logging.log({
                          level: "error",
                          category: "lifecycle",
                          code: "lifecycle.identifyPermitFailed",
                          message: `The identify coordinator (sharding.identify) failed to grant shard ${shardId} permission to start a new session, so the SDK retries the connection as after a network failure`,
                          shardId,
                          error,
                          origin: "application",
                      })
                      return new AttemptFailure(
                          new ConnectionError("gateway", "network", null, {
                              cause: error,
                              details: {
                                  detail: "the identify coordinator did not grant permission to start a new session",
                              },
                              hint: "Check the permit function of the sharding.identify coordinator",
                          }),
                          true,
                      )
                  }),
              )
            : Effect.void
        const grant = () =>
            identifyGate
                ? identifyGate
                      .permit(shardId, send)
                      .pipe(mapFailureCause(failures(ConnectionError), (error) => new AttemptFailure(error, true)))
                : Effect.sync(send)
        if (!plan.identifyShards) return permit.pipe(Effect.andThen(Effect.suspend(grant)))
        if (coordinator) return this.#identify.withPermit(permit.pipe(Effect.andThen(Effect.suspend(grant))))
        return this.#identify.withPermit(
            Effect.gen(function* () {
                const clock = yield* Clock.Clock
                const now = () => nowMs(clock)
                // Pace actual Identify sends, including handshakes that finish out of order
                while (coordinatorSelf.#nextIdentifyAt > now())
                    yield* Effect.sleep(coordinatorSelf.#nextIdentifyAt - now())
                yield* grant()
                coordinatorSelf.#nextIdentifyAt = now() + identifySpacingMs
            }),
        )
    }

    /**
     * Identify fields for one new session: The current presence intent, the flags and the ignored dispatch names.
     * Automatic filtering reads the event registrations present now, so later registrations take effect at the next
     * new session only
     */
    identifyFields(configuration: Configuration<M>, shardId: number): IdentifyFields {
        const { events, logging, presence } = this.host
        const gateway = configuration.gateway
        const registered = events.registeredEvents()
        let ignoredEvents: readonly string[]
        if (gateway.ignoredEvents === "auto") {
            ignoredEvents = automaticIgnoredEvents(registered, gateway.automaticNeeds)
        } else {
            ignoredEvents = gateway.ignoredEvents
            const suppressed = suppressedRegistrations(registered, new Set(ignoredEvents))
            if (suppressed.length)
                logging.log({
                    level: "warn",
                    category: "gateway",
                    code: "gateway.ignoredEventRegistered",
                    message: `Handlers for ${suppressed.join(", ")} receive nothing on shard ${shardId}, because gateway.ignoredEvents lists every dispatch type that delivers them${
                        // Fluxer still sends a mentioning MESSAGE_CREATE (fluxer_gateway/src/fluxer_gateway/session/dispatch.gleam:147-160 at 66cede64)
                        suppressed.includes("messageCreate")
                            ? ". The exception is messageCreate, which still receives messages that mention the bot directly, with @here or with @everyone"
                            : ""
                    }`,
                    shardId,
                    fields: { events: suppressed.join(",") },
                })
        }
        if (ignoredEvents.length && logging.enabled("debug", "gateway"))
            logging.log({
                level: "debug",
                category: "gateway",
                code: "gateway.identifyFilter",
                message: `Shard ${shardId} asks Fluxer not to send ${ignoredEvents.length} gateway event type${ignoredEvents.length === 1 ? "" : "s"}`,
                shardId,
                fields: { ignoredEvents: ignoredEvents.join(","), automatic: gateway.ignoredEvents === "auto" },
            })
        return {
            presence: presence.identifyPresence(),
            ignoredEvents,
            flags: gateway.flags,
            ...(gateway.properties ? { properties: gateway.properties } : {}),
        }
    }

    /**
     * Count the bot's guilds by paging the current-user guild list within timeoutMs. Automatic sharding and the
     * supervisor's automatic plan both size their plans from this count. A page that does not move past the previous
     * one fails at once as a discovery ConnectionError, instead of paging until the deadline. A page refused by a rate
     * limit with a wait that ends before the deadline, such as a rate-limited instance discovery, is asked again after
     * that wait. The wait counts toward timeoutMs and is not a startup attempt. A longer or unknown wait fails at once
     * with RateLimitError
     */
    countGuilds(timeoutMs: number): Effect.Effect<number, ConnectionFailure> {
        const { guild } = this.host
        return Effect.gen(function* () {
            const clock = yield* Clock.Clock
            const deadline = nowMs(clock) + timeoutMs
            let guilds = 0
            let after: string | undefined
            while (true) {
                const remaining = Math.floor(deadline - nowMs(clock))
                if (remaining <= 0) return yield* Effect.fail(new ConnectionTimeoutError(timeoutMs))
                const read = yield* guild(
                    "guilds.fetchPage",
                    () => guildList({ limit: guildCountPageSize, ...(after === undefined ? {} : { after }) }),
                    { timeoutMs: remaining },
                ).pipe(
                    mapFailureCause(failures(GuildOperationError, ClientClosedError), (error) => {
                        // Route limits on the page are already waited out by the request itself. A wait that
                        // remains, such as one for instance discovery, is waited here when it fits the deadline
                        const wait = error instanceof GuildOperationError ? error.retryAfterMs : null
                        return error instanceof GuildOperationError &&
                            error.reason === "rateLimit" &&
                            wait !== null &&
                            wait > 0 &&
                            wait < deadline - nowMs(clock)
                            ? new CountRetry(wait)
                            : automaticPlanFailure(error, timeoutMs)
                    }),
                    Effect.result,
                )
                if (read._tag === "Failure") {
                    if (!(read.failure instanceof CountRetry)) return yield* Effect.fail(read.failure)
                    yield* Effect.sleep(read.failure.waitMs)
                    continue
                }
                const page = read.success
                // As in guilds.iterate, a page that repeats or goes back past the cursor would page until the deadline
                const cursor = after
                if (cursor !== undefined && page.some((item) => BigInt(item.id) <= BigInt(cursor)))
                    return yield* Effect.fail(
                        new ConnectionError("discovery", "protocol", null, {
                            details: {
                                detail: "the community list returned a page that did not move past the previous one, so the community count for automatic sharding could not be read",
                            },
                            hint: 'Set sharding.totalShards to a number instead of "auto"',
                        }),
                    )
                guilds += page.length
                if (page.length < guildCountPageSize) return guilds
                after = page.at(-1)!.id
            }
        })
    }

    /**
     * Decide whether a 4011 (sharding required) closure on this shard moves the automatic plan to a larger one: True when
     * it does, otherwise why not. Closures of sibling shards during the same move join it
     */
    acceptReshard(shardId: number): true | string {
        const { state, logical } = this.host
        const run = state.worker?.run
        if (run === undefined) return "the client is no longer running a shard group"
        if (run.reshardShard !== undefined) return true
        const refused = admitReshard(this.#reshards, logical.now(), state.plan!.totalShards)
        if (refused !== undefined) return refused
        run.reshardShard = shardId
        return true
    }

    supervise(configuration: Configuration<M>, startup: Deferred.Deferred<void, ConnectError>, run: WorkerRun) {
        const coordinator = this
        const { state } = this.host
        return Effect.gen(function* () {
            coordinator.#restoredShards.clear()
            coordinator.#restoredSessions.clear()
            const hadPlan = state.plan !== undefined
            // Automatic sizing counts guilds under its own deadline, so the shard group always gets its full budget
            let plan = state.plan ?? (yield* coordinator.#automaticPlan(configuration))
            if (!hadPlan) {
                const clientFingerprint = coordinator.host.clientFingerprint ?? state.clientFingerprint
                yield* hydrateClientSnapshot({
                    caches: coordinator.host.caches,
                    snapshotSync: coordinator.host.snapshotSync,
                    plan,
                    messageFields: coordinator.host.messageFields ?? null,
                    ...(clientFingerprint === undefined ? {} : { clientFingerprint }),
                    closingOrClosed: () => state.closingOrClosed(),
                    logging: coordinator.host.logging,
                    logical: coordinator.host.logical,
                    onHydrated: (record) => coordinator.recordHydratedSnapshot(record),
                })
            }
            // The refill waits for the whole group, and a failed startup ends this worker and the refill with it
            yield* Effect.forkChild(
                Effect.exit(Deferred.await(startup)).pipe(
                    Effect.flatMap((ready) => (Exit.isSuccess(ready) ? coordinator.#refillRestored() : Effect.void)),
                ),
            )
            for (let first = true; ; first = false) {
                // Capture and rethrow defects or interruption while masked, as REST attempts do. Otherwise an interruption that
                // skips this handler discards the plan's typed failure, and one pending at the mask's end discards the whole cause
                const exit = yield* Effect.uninterruptibleMask((restore) =>
                    Effect.exit(
                        restore(coordinator.#runPlan(configuration, startup, { plan, loadSessions: first, run })),
                    ).pipe(
                        Effect.flatMap((result) =>
                            Exit.isFailure(result) && (Cause.hasDies(result.cause) || Cause.hasInterrupts(result.cause))
                                ? Effect.failCause(result.cause)
                                : Effect.succeed(result),
                        ),
                    ),
                )
                const shardId = run.reshardShard
                if (Exit.isSuccess(exit)) return
                if (shardId === undefined || Cause.hasDies(exit.cause)) return yield* Effect.failCause(exit.cause)
                plan = yield* coordinator.#reshard(configuration, plan, shardId, run)
            }
        })
    }

    /**
     * Size the plan from the bot's guild count, read by paging the current-user guild list under the startup deadline.
     * GET /gateway/bot is not used, because it divides by the 2,500-guild hard ceiling instead of keeping per-shard headroom
     */
    #automaticPlan(configuration: Configuration<M>): Effect.Effect<ShardPlan, ConnectionFailure> {
        const coordinator = this
        const { state, logging } = this.host
        return Effect.gen(function* () {
            const guilds = yield* coordinator.countGuilds(configuration.startupTimeoutMs)
            if (state.plan !== undefined) return state.plan
            const plan = automaticShardPlan(guilds)
            state.adoptPlan(plan, "Connecting")
            logging.log({
                level: "info",
                category: "lifecycle",
                code: "lifecycle.automaticSharding",
                message: `Automatic sharding chose ${plan.totalShards} shard${plan.totalShards === 1 ? "" : "s"} for ${guilds} communit${guilds === 1 ? "y" : "ies"}, aiming for at most ${guildsPerShard} communities per shard on average`,
                fields: { guilds, totalShards: plan.totalShards, guildsPerShard },
            })
            return plan
        })
    }

    /**
     * Run every shard of one plan until one fails permanently. Only the first plan offers stored sessions, because a
     * snapshot belongs to the plan it was saved under
     */
    #runPlan(
        configuration: Configuration<M>,
        startup: Deferred.Deferred<void, ConnectError>,
        {
            plan,
            loadSessions,
            run,
        }: { readonly plan: ShardPlan; readonly loadSessions: boolean; readonly run: WorkerRun },
    ) {
        const { state, logging, shardHost } = this.host
        return Effect.gen(function* () {
            const spaced = plan.identifyShards && configuration.identifyCoordinator === undefined
            const startupTimeoutMs = startupBudgetMs(configuration.startupTimeoutMs, spaced ? plan.shardIds.length : 1)
            if (startupTimeoutMs > configuration.startupTimeoutMs)
                logging.log({
                    level: "info",
                    category: "lifecycle",
                    code: "lifecycle.startupDeadline",
                    message: `Startup of ${plan.shardIds.length} shards may take up to ${formatDuration(startupTimeoutMs)}: The configured ${formatDuration(configuration.startupTimeoutMs)} (connection.startupTimeoutMs) plus ${identifySpacingMs / 1_000} s per additional shard, because the SDK starts shard sessions ${identifySpacingMs / 1_000} s apart${configuration.startupIdentifyWaitMs > 0 ? `. Sending Identify adds up to ${formatDuration(configuration.startupIdentifyWaitMs)} while Fluxer starts the session` : ""}`,
                    fields: {
                        startupTimeoutMs,
                        configuredMs: configuration.startupTimeoutMs,
                        shards: plan.shardIds.length,
                        ...(configuration.startupIdentifyWaitMs > 0
                            ? { identifyWaitMs: configuration.startupIdentifyWaitMs }
                            : {}),
                    },
                })
            const host = shardHost()
            return yield* superviseShards({
                shards: [...state.shards.values()],
                startupTimeoutMs,
                identifyWaitMs: configuration.startupIdentifyWaitMs,
                attributeShards: plan.identifyShards,
                startup,
                runShard: (shard, deadline) =>
                    runShardLoop({
                        host,
                        configuration,
                        startup,
                        shard,
                        plan,
                        deadline,
                        established: run.groupReady,
                        loadSessions,
                    }),
            })
        })
    }

    /**
     * Move every local shard to a larger automatic plan after Fluxer closed shardId with 4011, from an automatic plan or
     * the one-shard plan of omitted settings. The old sessions are already closed. Their guild-scoped observations are
     * released under the old routing, the guilds are counted again and the new plan's shards start new sessions.
     * Guild-scoped state observers see the waiting state, because the shard that served their guild is gone
     */
    #reshard(
        configuration: Configuration<M>,
        previous: ShardPlan,
        shardId: number,
        run: WorkerRun,
    ): Effect.Effect<ShardPlan, ConnectionFailure> {
        const coordinator = this
        const { state, presence, logging, onReshard } = this.host
        return Effect.gen(function* () {
            const waiting = run.groupReady ? "Recovering" : "Connecting"
            coordinator.#restoredShards.clear()
            coordinator.#restoredSessions.clear()
            onReshard?.()
            for (const shard of state.shards.values()) {
                state.gapShard(shard.shardId, false)
                shard.state = waiting
                shard.latency = null
                shard.recovery = null
                shard.submit = undefined
            }
            const listeners = [...state.shardListeners.values()]
            state.shardListeners.clear()
            state.setLiveState(waiting)
            for (const set of listeners) for (const listener of set) listener(waiting)
            const guilds = yield* coordinator.countGuilds(configuration.startupTimeoutMs)
            const plan = largerShardPlan(guilds, previous.totalShards)
            run.reshardShard = undefined
            state.adoptPlan(plan, "Connecting")
            presence.reroute()
            // Omitted settings start with this fixed one-shard plan and switch to automatic sharding at the first move
            const switched = previous === configuration.sharding
            logging.log({
                level: "warn",
                category: "lifecycle",
                code: "lifecycle.resharded",
                message: `Fluxer closed shard ${shardId} with close code 4011 (sharding required), so ${switched ? "the client without sharding settings switched to automatic sharding and moved" : "automatic sharding moved"} from ${previous.totalShards} to ${plan.totalShards} shards for ${guilds} communit${guilds === 1 ? "y" : "ies"}. Every shard starts a new session, so events sent during the move are missed${switched ? '. Set sharding to "auto" to start with enough shards next time' : ""}`,
                shardId,
                fields: { guilds, previousTotalShards: previous.totalShards, totalShards: plan.totalShards },
            })
            return plan
        })
    }

    #shouldSkipRefill(guildId: string, restoredSessions: ReadonlyMap<number, CacheSnapshotShardSession>): boolean {
        const hydrated = this.#hydratedSnapshot
        if (hydrated === undefined || hydrated.shardSessions === undefined) return false
        if (Date.now() - hydrated.exportedAt > hydrated.maxSnapshotAgeMs) return false
        const plan = this.host.state.plan
        if (plan === undefined) return false
        const shardId = guildShardId(guildId, plan.totalShards)
        const restoredCursor = restoredSessions.get(shardId)
        const shardKey = String(shardId)
        const snapshotCursor = Object.hasOwn(hydrated.shardSessions, shardKey)
            ? hydrated.shardSessions[shardKey]
            : undefined
        if (
            restoredCursor === undefined ||
            snapshotCursor === undefined ||
            snapshotCursor.id !== restoredCursor.id ||
            snapshotCursor.sequence !== restoredCursor.sequence
        )
            return false
        const resources = this.host.resources
        const channelCache = this.host.channelCache
        const guildsEnabled = resources?.diagnostics("guilds").configured === true
        const rolesEnabled = resources?.diagnostics("roles").configured === true
        const channelsEnabled = channelCache !== undefined
        if (
            guildsEnabled &&
            (!hydrated.hydratedGuildIds.has(guildId) || resources.peek("guilds", guildId) === undefined)
        )
            return false
        if (rolesEnabled && !resources.hasCompleteRoles(guildId)) return false
        if (channelsEnabled && !channelCache.hasCompleteGuild(guildId)) return false
        return guildsEnabled || rolesEnabled || channelsEnabled
    }

    #refillRestored(): Effect.Effect<void> {
        const shards = new Set(this.#restoredShards)
        const restoredSessions = new Map(this.#restoredSessions)
        this.#restoredShards.clear()
        this.#restoredSessions.clear()
        const plan = this.host.state.plan
        if (shards.size === 0 || plan === undefined) return Effect.void
        return refillRestoredCaches({
            shards,
            plan,
            resources: this.host.resources,
            channelCache: this.host.channelCache,
            logical: this.host.logical,
            logging: this.host.logging,
            skipGuild: (guildId) => this.#shouldSkipRefill(guildId, restoredSessions),
            guild: this.host.guild,
            channel: this.host.channel,
        })
    }
}

/** Build the ShardLoopHost adapter connecting shard loops to the client's state, caches and shard coordinator */
export function createShardLoopHost<M extends MessageCore>(options: {
    readonly configuration: Configuration<M>
    readonly logging: ClientLogger
    readonly instance: InstanceResolver
    readonly caches: ClientCaches<M>
    readonly events: EventBus<M>
    readonly presence: PresenceOwner
    readonly counts: CountOwner
    readonly memberChunks: MemberChunkOwner
    readonly sockets: SocketFactory
    readonly state: ClientState<M>
    readonly sharding: ShardCoordinator<M>
    readonly readyUser: (body: unknown, shardId: number, sessionEpoch: number) => ShardReadyEvent | undefined
    readonly onNewSession?: ((shardId: number) => void) | undefined
    readonly onPendingGatewayFrame?: ((delta: 1 | -1) => void) | undefined
}): ShardLoopHost<M> {
    const {
        configuration,
        logging,
        instance,
        caches,
        events,
        presence,
        counts,
        memberChunks,
        sockets,
        state,
        sharding,
        readyUser,
        onNewSession,
        onPendingGatewayFrame,
    } = options
    const loadedSessions = new Map<number, CacheSnapshotShardSession>()
    const recordLoadedSession = (shardId: number, value: unknown): void => {
        if (
            record(value) &&
            typeof value.sessionId === "string" &&
            value.sessionId.length > 0 &&
            typeof value.sequence === "number" &&
            Number.isSafeInteger(value.sequence) &&
            value.sequence >= 0
        ) {
            loadedSessions.set(shardId, Object.freeze({ id: value.sessionId, sequence: value.sequence }))
        } else {
            loadedSessions.delete(shardId)
        }
    }
    const sessions: SessionStore | undefined =
        configuration.sessions === undefined
            ? undefined
            : {
                  load(shardId) {
                      loadedSessions.delete(shardId)
                      const result: unknown = configuration.sessions!.load(shardId)
                      if (Effect.isEffect(result)) {
                          return (result as Effect.Effect<SessionSnapshot | undefined, unknown, never>).pipe(
                              Effect.tap((snapshot) => Effect.sync(() => recordLoadedSession(shardId, snapshot))),
                          ) as unknown as Promise<SessionSnapshot | undefined>
                      }
                      return Promise.resolve(
                          result as SessionSnapshot | undefined | PromiseLike<SessionSnapshot | undefined>,
                      ).then((snapshot) => {
                          recordLoadedSession(shardId, snapshot)
                          return snapshot
                      })
                  },
                  save(shardId, snapshot) {
                      return configuration.sessions!.save(shardId, snapshot)
                  },
              }
    return {
        logging,
        instance,
        caches,
        events,
        presence,
        counts,
        memberChunks,
        sockets,
        state: () => state.connectionState,
        setShardState: (shard, next) => state.setShardState(shard, next),
        newSession: (shardId) => {
            loadedSessions.delete(shardId)
            onNewSession?.(shardId)
            state.clearShardGuilds(shardId)
        },
        nextSessionEpoch: () => state.nextSessionEpoch(),
        identify: (shardId, send) => sharding.identifyPermit(shardId, send),
        identifyFields: (shardId) => sharding.identifyFields(configuration, shardId),
        sessions,
        saveSessionOnClose: (shardId) =>
            configuration.sessions !== undefined &&
            state.lifecycle.kind === "closing" &&
            state.lifecycle.saveOnClose?.has(shardId) === true,
        ...(configuration.reshard ? { reshard: (shardId: number) => sharding.acceptReshard(shardId) } : {}),
        ...(configuration.sessions && configuration.refillCaches
            ? {
                  restored: (shardId: number) => {
                      const cursor = loadedSessions.get(shardId)
                      loadedSessions.delete(shardId)
                      sharding.markRestored(shardId, cursor)
                  },
              }
            : {}),
        // Fluxer replays missed dispatches on Resume except member chunks, member-list updates, guild sync, THREAD_LIST_SYNC
        // and thread member-list updates, so cached threads may be stale
        resumed: (shardId) => caches.channelCache?.dropThreads(state.shardGuilds(shardId)),
        readyUser,
        onPendingGatewayFrame,
    }
}
