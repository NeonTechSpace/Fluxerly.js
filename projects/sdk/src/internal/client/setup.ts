/**
 * Client construction helpers: Internal supervisor/test option attachments, failure hooks, logical timer wiring,
 * instance discovery, cache instantiation and subsystem assembly.
 * Invariant: Non-public attachments are consumed once at client creation, discovery domain-migration notices are
 * logged when announced, and each configured cache shares the client's logical clock and change hub.
 * Implements [SDK contracts: Connection and recovery](/docs/SDK-CONTRACTS.md#connection-and-recovery)
 */
import type * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import type * as Fiber from "effect/Fiber"
import * as Redacted from "effect/Redacted"
import * as Scope from "effect/Scope"
import type { ChannelOperation, ChannelOperationError } from "#sdk/channels"
import type { RequestOptions } from "#sdk/client"
import type { ClientClosedError, ConfigurationError, ConnectionError } from "#sdk/errors"
import type { GatewayBotInfo, GatewayOperationError } from "#sdk/gateway"
import type { GuildOperation, GuildOperationError } from "#sdk/guilds"
import type { LinkHelpers } from "#sdk/helpers"
import type { InputValidationFailure } from "#sdk/input-validation"
import type { MessageOperationFailure } from "#sdk/message-errors"
import type { MessageCore, MessageFields, SelectedMessage } from "#sdk/messages"
import { MessageCache } from "../cache.js"
import type { CacheChangeHub } from "../cache-changes.js"
import { canonicalSnapshotInstanceKey, computeClientSnapshotFingerprint } from "../cache-snapshot.js"
import { ChannelCache } from "../channel-cache.js"
import type { ChannelRequest } from "../channels.js"
import type { MessageCollector } from "../collector.js"
import { validateConfiguration, type Configuration } from "../configuration.js"
import { CountOwner } from "../counts.js"
import type { EventBus } from "../events.js"
import {
    FailureReporter,
    messageIds,
    primaryError,
    publicReport,
    throwIfErr,
    type InternalReport,
} from "../failures.js"
import type { GatewayRequestBudget } from "../gateway-requests.js"
import { GuildCache } from "../guild-cache.js"
import type { GuildRequest } from "../guilds.js"
import { InstanceResolver } from "../instance.js"
import type { ClientLogger } from "../logging.js"
import { makeLogicalScheduler, type LogicalScheduler, type LogicalTimer } from "../logical-scheduler.js"
import { MemberChunkOwner, type MemberRequestGate } from "../member-chunks.js"
import { PresenceOwner } from "../presence.js"
import type { ReactionCollector } from "../reaction-collector.js"
import { omitRejectionScope, withoutRejectionScope } from "../rejection-scope.js"
import { RestOwner } from "../rest.js"
import { ScheduledTasks } from "../scheduled-tasks.js"
import { Singleflight } from "../singleflight.js"
import type { Transport } from "../transport/index.js"
import { UserCache } from "../user-cache.js"
import { VoiceStateCache } from "../voice-cache.js"
import type { BotIdentity } from "./identity.js"
import type { ClientCaches } from "./intake.js"
import type { LifecycleHost } from "./lifecycle.js"
import type { ClientOperationHost } from "./operations.js"
import { omitOwnedWorker } from "./ownership.js"
import type { ShardLoopHost } from "./shard-loop.js"
import { createShardLoopHost, ShardCoordinator } from "./sharding.js"
import { ClientState } from "./state.js"

/**
 * Internal coordination of new sessions used only by supervisor.child.run. A shard asks for its permit before it opens a
 * socket, because the parent's queue can take longer than Fluxer keeps a socket without Identify open. The parent expects
 * an answer within seconds of its grant and spaces the next grant from it, so send runs at the grant, and Identify
 * follows as soon as the new socket is ready
 */
export interface IdentifyGate {
    permit(shardId: number, send: () => void): Effect.Effect<void, ConnectionError>
}

const identifyGates = new WeakMap<object, IdentifyGate>()

/** Attach a non-public gateway permit to the helper-owned client configuration object */
export function attachIdentifyGate<T extends object>(options: T, gate: IdentifyGate): T {
    identifyGates.set(options, gate)
    return options
}

/** Internal sharing of Fluxer's account-wide limits with the other children of a supervisor, used only by supervisor.child.run */
export interface AccountLimits {
    /** Pass a global pause this client learned from Fluxer, lasting waitMs from now, to the other children */
    readonly shareGlobalPause: (waitMs: number) => void
    /** Apply global pauses the other children learned. A pause that is still running reaches the listener at once */
    readonly onGlobalPause: (listener: (waitMs: number) => void) => void
    /** The parent's member request window */
    readonly members: MemberRequestGate
}

const accountLimits = new WeakMap<object, AccountLimits>()

/** Attach non-public account limit sharing to the helper-owned client configuration object */
export function attachAccountLimits<T extends object>(options: T, limits: AccountLimits): T {
    accountLimits.set(options, limits)
    return options
}

const creationClocks = new WeakMap<object, Clock.Clock>()

/**
 * Attach a non-public Clock that client creation provides in place of the caller's, used only by the default test
 * client's manual clock. Every SDK timer captured at creation then follows it, and so does the default-API work the
 * client's logger provides
 */
export function attachCreationClock<T extends object>(options: T, clock: Clock.Clock): T {
    creationClocks.set(options, clock)
    return options
}

/** Take and clear a non-public creation clock attached to the client options object, if any */
export function takeCreationClock(options: unknown): Clock.Clock | undefined {
    if (typeof options !== "object" || options === null) return undefined
    const clock = creationClocks.get(options)
    if (clock !== undefined) creationClocks.delete(options)
    return clock
}

/** Take and clear non-public supervisor attachments from the client options object */
function takeCreationAttachments(options: unknown): {
    readonly identifyGate: IdentifyGate | undefined
    readonly limits: AccountLimits | undefined
} {
    if (typeof options !== "object" || options === null) return { identifyGate: undefined, limits: undefined }
    const identifyGate = identifyGates.get(options)
    const limits = accountLimits.get(options)
    identifyGates.delete(options)
    accountLimits.delete(options)
    return { identifyGate, limits }
}

/** Build the internal onError reporter hook for native Effect or default API callbacks */
function createErrorHook(
    callback: ((report: unknown) => unknown) | undefined,
    native: boolean,
): ((report: InternalReport) => Effect.Effect<unknown, unknown>) | undefined {
    if (!callback) return undefined
    return (report: InternalReport): Effect.Effect<unknown, unknown> =>
        native
            ? Effect.suspend(() => {
                  const result = callback(report)
                  // The report worker supplies the captured creation context, including the hook's services
                  return Effect.isEffect(result)
                      ? (result as Effect.Effect<unknown, unknown>)
                      : Effect.die(new TypeError("An onError hook in the native Effect API must return an Effect"))
              })
            : // @effect-diagnostics-next-line unknownInEffectCatch:off
              Effect.tryPromise({
                  try: () =>
                      withoutRejectionScope(() => Promise.resolve(callback(publicReport(report))).then(throwIfErr)),
                  catch: (error) => error,
              })
}

/** Create the client's logical timer scheduler with timer failure logging */
function createClientLogicalScheduler(scope: Scope.Scope, logging: ClientLogger) {
    return makeLogicalScheduler(scope, (owner, cause) =>
        logging.log({
            level: "error",
            category: owner.includes("cache") ? "cache" : "sdk",
            code: "sdk.timerFailed",
            message: `The ${owner} timer callback failed`,
            error: primaryError(cause),
            cause,
        }),
    )
}

/** Validate client options, configure logging context and initialize failure reporting and logical timers */
export function prepareClientCreation<F extends MessageFields | undefined = undefined>(options: {
    readonly raw: unknown
    readonly scope: Scope.Scope
    readonly native: boolean
    readonly clock: Clock.Clock | undefined
}): Effect.Effect<
    {
        readonly configuration: Configuration<SelectedMessage<F>>
        readonly failures: FailureReporter
        readonly logical: LogicalScheduler
        readonly identifyGate: IdentifyGate | undefined
        readonly limits: AccountLimits | undefined
    },
    ConfigurationError
> {
    const { raw, scope, native, clock } = options
    return Effect.gen(function* () {
        const { identifyGate, limits } = takeCreationAttachments(raw)
        const configuration = yield* validateConfiguration<F>(raw, native)
        return yield* configuration.logging.provide(
            Effect.gen(function* () {
                const context = omitRejectionScope(
                    omitOwnedWorker(Context.omit(Scope.Scope)(yield* Effect.context<never>())),
                )
                if (native) configuration.logging.context = context
                else if (clock !== undefined) configuration.logging.clock = clock
                const hook = createErrorHook(
                    configuration.onError as ((report: unknown) => unknown) | undefined,
                    native,
                )
                const failures = new FailureReporter(configuration.logging, hook, () => context)
                const logical = yield* createClientLogicalScheduler(scope, configuration.logging)
                return { configuration, failures, logical, identifyGate, limits }
            }),
        )
    })
}

function createInstanceResolver<M extends MessageCore>(options: {
    readonly configuration: Configuration<M>
    readonly scope: Scope.Scope
    readonly logical: LogicalScheduler
    readonly transport: Transport
    readonly logging: ClientLogger
    readonly onLinks: (links: LinkHelpers) => void
}): InstanceResolver {
    const { configuration, scope, logical, transport, logging, onLinks } = options
    return new InstanceResolver(configuration.instance, scope, {
        http: transport.http,
        now: () => logical.now(),
        onDiscovered: (resolved) => {
            onLinks(resolved.links)
            const migration = resolved.domainMigration
            if (!migration) return
            const webapp = new URL(resolved.endpoints.webapp).host
            logging.log({
                level: migration.enabled ? "info" : "debug",
                category: "lifecycle",
                code: "lifecycle.domainMigration",
                message: migration.enabled
                    ? `The Fluxer instance announced a web domain migration, so links and OAuth URLs use the web app at ${webapp}`
                    : "The Fluxer instance announced a web domain migration that is switched off, so links and OAuth URLs are unchanged",
                fields: {
                    enabled: migration.enabled,
                    webapp,
                    anonymousRolloutBasisPoints: migration.anonymousRolloutBasisPoints,
                },
            })
        },
    })
}

function createClientCaches<M extends MessageCore>(options: {
    readonly configuration: Configuration<M>
    readonly logical: LogicalScheduler
    readonly cacheChanges: CacheChangeHub
    readonly failures: FailureReporter
    readonly isGuildConnected: (guildId: string) => boolean
}) {
    const { configuration, logical, cacheChanges, failures, isGuildConnected } = options
    const reportCache = (error: unknown) => failures.report({ kind: "cache", error })
    const cache = configuration.cache
        ? new MessageCache(
              configuration.cache,
              (error, message) => failures.report({ kind: "cache", error, message: messageIds(message) }),
              () => logical.now(),
              logical,
              cacheChanges,
          )
        : undefined
    const resources = Object.keys(configuration.resourceCache).length
        ? new GuildCache(
              configuration.resourceCache,
              () => logical.now(),
              logical,
              cacheChanges,
              reportCache,
              isGuildConnected,
          )
        : undefined
    const channelCache = configuration.channelCache
        ? new ChannelCache(
              configuration.channelCache,
              () => logical.now(),
              logical,
              cacheChanges,
              reportCache,
              isGuildConnected,
          )
        : undefined
    const userCache = new UserCache(configuration.userCache, () => logical.now(), logical, cacheChanges, reportCache)
    const voiceStates = configuration.voiceStateCache
        ? new VoiceStateCache(configuration.voiceStateCache, () => logical.now(), logical, cacheChanges, reportCache)
        : undefined
    return { cache, resources, channelCache, userCache, voiceStates }
}

/** Wire all client-owned subsystems, state, shard coordinator and host adapters for one ClientOwner */
export function wireClientSubsystems<M extends MessageCore>(options: {
    readonly configuration: Configuration<M>
    readonly scope: Scope.Scope
    readonly failures: FailureReporter
    readonly logical: LogicalScheduler
    readonly identifyGate: IdentifyGate | undefined
    readonly limits: AccountLimits | undefined
    readonly transport: Transport
    readonly gatewayRequests: GatewayRequestBudget
    readonly events: EventBus<M>
    readonly cacheChanges: CacheChangeHub
    readonly identity: BotIdentity
    readonly messageCollectors: Set<MessageCollector<M>>
    readonly reactionCollectors: Set<ReactionCollector>
    readonly typingClosed: Deferred.Deferred<void>
    readonly typing: Map<symbol, Fiber.Fiber<never, MessageOperationFailure>>
    readonly cachesView: ClientCaches<M>
    readonly shardIdForGuild: (guildId: string) => number | undefined
    readonly isGuildConnected: (guildId: string) => boolean
    readonly defaultShutdownDrainMs?: () => number
    readonly onPendingGatewayFrame?: ((delta: 1 | -1) => void) | undefined
    readonly gatewayBot: (
        options?: RequestOptions,
    ) => Effect.Effect<GatewayBotInfo, GatewayOperationError | ClientClosedError>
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
}) {
    const {
        configuration,
        scope,
        failures,
        logical,
        identifyGate,
        limits,
        transport,
        gatewayRequests,
        events,
        cacheChanges,
        identity,
        messageCollectors,
        reactionCollectors,
        typingClosed,
        typing,
        cachesView,
        shardIdForGuild,
        isGuildConnected,
        defaultShutdownDrainMs,
        onPendingGatewayFrame,
        gatewayBot,
        guild,
        channel,
    } = options
    const logging = configuration.logging
    const clientFingerprint = computeClientSnapshotFingerprint(
        canonicalSnapshotInstanceKey(configuration.instance.bootstrap),
        Redacted.value(configuration.token),
    )
    const tasks = new ScheduledTasks(logical, failures, logging)
    const presence = new PresenceOwner(
        {
            now: () => logical.now(),
            set: (callback, delay) => logical.set(callback, delay, "presence"),
            clear: (timer) => logical.clear(timer as LogicalTimer),
        },
        shardIdForGuild,
    )
    const counts = new CountOwner(gatewayRequests, shardIdForGuild)
    const memberChunks = new MemberChunkOwner(gatewayRequests, logical, shardIdForGuild, limits?.members, logging)
    const { cache, resources, channelCache, userCache, voiceStates } = createClientCaches({
        configuration,
        logical,
        cacheChanges,
        failures,
        isGuildConnected,
    })
    const singleflight = new Singleflight(scope)
    const caches = { cache, resources, channelCache, userCache, voiceStates }
    const instance = createInstanceResolver({
        configuration,
        scope,
        logical,
        transport,
        logging,
        onLinks: (links) => identity.setInstanceLinks(links),
    })
    const rest = new RestOwner({
        cache,
        uploadMaxBytes: configuration.uploadMaxBytes,
        resources,
        channels: channelCache,
        users: userCache,
        resolveInstance: () => instance.resolve(),
        decodeMessage: configuration.decodeMessage,
        logical,
        logging,
        http: transport.http,
        settings: configuration.rest,
        shareGlobalPause: limits?.shareGlobalPause,
    })
    // Fluxer pauses every request of the account, so a pause another child learned holds this client's requests too
    limits?.onGlobalPause((waitMs) => rest.pauseGlobal(waitMs))
    const state = new ClientState({
        configuration,
        resources: { cache, resources, channelCache, userCache, voiceStates, counts, memberChunks, presence },
        scaleRest: (shardCount) => rest.scaleConcurrency(shardCount),
        clientFingerprint,
    })
    // The configured initial presence is the first presence intent: Identify carries it and READY publishes it
    if (configuration.gateway.presence !== undefined) presence.set(configuration.gateway.presence)
    if (configuration.sharding !== "auto") state.adoptPlan(configuration.sharding, "Disconnected")
    let shardHost!: ShardLoopHost<M>
    const sharding = new ShardCoordinator({
        state,
        logging,
        logical,
        events,
        presence,
        resources,
        channelCache,
        caches,
        snapshotSync: configuration.cacheSnapshot,
        messageFields: configuration.messageFields,
        clientFingerprint,
        identifyGate,
        onReshard: () => identity.clearReadyInfo(),
        shardHost: () => shardHost,
        gatewayBot,
        guild,
        channel,
    })
    shardHost = createShardLoopHost({
        configuration,
        logging,
        instance,
        caches: cachesView,
        events,
        presence,
        counts,
        memberChunks,
        sockets: transport.sockets,
        state,
        sharding,
        onNewSession: (shardId) => identity.clearShardReadyInfo(shardId),
        readyUser: (body, shardId, sessionEpoch) => {
            const ready = identity.observeReady(body, shardId, sessionEpoch)
            if (configuration.userCache.directMessages !== undefined) {
                for (const channel of ready.privateChannels) {
                    const guard = userCache.begin("directMessages", { id: channel.id })
                    userCache.complete(guard, [channel])
                }
            }
            return ready
        },
        onPendingGatewayFrame,
    })
    const operations: ClientOperationHost<M> = {
        state,
        events,
        logical,
        logging,
        rest,
        cache,
        resources,
        channelCache,
        userCache,
        memberChunks,
        presence,
        typingClosed,
        typing,
    }
    const lifecycleHost: LifecycleHost<M> = {
        state,
        sharding,
        identity,
        scope,
        logical,
        logging,
        instance,
        events,
        tasks,
        rest,
        failures,
        messageCollectors,
        reactionCollectors,
        typingClosed,
        typing,
        caches,
        snapshotSync: configuration.cacheSnapshot,
        messageFields: configuration.messageFields,
        clientFingerprint,
        ...(defaultShutdownDrainMs === undefined ? {} : { defaultShutdownDrainMs }),
        singleflight,
        finish: () =>
            state.finish(() => {
                identity.clearReadyInfo()
                Deferred.doneUnsafe(typingClosed, Effect.void)
                events.stop()
                rest.stop()
            }),
    }
    return {
        tasks,
        presence,
        counts,
        memberChunks,
        cache,
        resources,
        channelCache,
        userCache,
        voiceStates,
        singleflight,
        clientFingerprint,
        instance,
        rest,
        state,
        sharding,
        operations,
        lifecycleHost,
    }
}
