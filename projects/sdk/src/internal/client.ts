/**
 * Client owner: Configuration, caches, REST, instance discovery, shard state and the one client lifetime, split into
 * [setup](/projects/sdk/src/internal/client/setup.ts), [caches](/projects/sdk/src/internal/client/caches.ts),
 * [identity](/projects/sdk/src/internal/client/identity.ts), [state](/projects/sdk/src/internal/client/state.ts),
 * [sharding](/projects/sdk/src/internal/client/sharding.ts), [lifecycle](/projects/sdk/src/internal/client/lifecycle.ts),
 * [operations](/projects/sdk/src/internal/client/operations.ts), [shard loop](/projects/sdk/src/internal/client/shard-loop.ts),
 * [intake](/projects/sdk/src/internal/client/intake.ts), [backoff](/projects/sdk/src/internal/client/backoff.ts),
 * [drain](/projects/sdk/src/internal/client/drain.ts) and [lifetime](/projects/sdk/src/internal/client/lifetime.ts).
 * Invariant: The client manages its assigned sessions as one lifetime, spaces out Identify sends, coordinates initial state
 * delivery with subscription setup and retains one lifetime outcome. Implements [SDK contracts: Connection and recovery](/docs/SDK-CONTRACTS.md#connection-and-recovery)
 */
import type { PollVotersQuery } from "#sdk/messages"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import type * as Fiber from "effect/Fiber"
import type * as Redacted from "effect/Redacted"
import type * as Scope from "effect/Scope"
import type { BotApplicationOperation } from "#sdk/application"
import type { GiftOperation } from "#sdk/gifts"
import type {
    Attachment,
    AttachmentDownloadFailure,
    AttachmentDownloadOptions,
    AttachmentRefreshFailure,
    RefreshedAttachmentUrl,
} from "#sdk/attachments"
import type { MessageBuilder } from "#sdk/builders"
import type {
    CacheSnapshot,
    CacheSnapshotExportOptions,
    CacheSnapshotImportOptions,
    CacheSnapshotImportReport,
} from "#sdk/cache-snapshot"
import { ChannelOperationError, type ChannelOperation, type GuildChannel } from "#sdk/channels"
import type {
    AuditedRequestOptions,
    AuthoritySnapshot,
    AuthoritySnapshotInput,
    CacheEntriesOptions,
    CachedResources,
    CacheKind,
    CanManageBothInput,
    CanManageBothResult,
    ClientDiagnostics,
    ConnectionState,
    PresenceSetOptions,
    RequestOptions,
} from "#sdk/client"
import { ClientClosedError, ConfigurationError, type ConnectError, type ConnectionFailure } from "#sdk/errors"
import type { ForumUnreadsRequest, GatewayReadyInfo, GatewaySendFailure, GuildSubscriptionsInput } from "#sdk/gateway"
import {
    GuildOperationError,
    type Guild,
    type GuildLeaveOptions,
    type GuildMember,
    type GuildOperation,
    type GuildRole,
    type MemberReference,
    type RoleReference,
} from "#sdk/guilds"
import { InputValidationFailure } from "#sdk/input-validation"
import { MessageError, MessageOperationError, type MessageOperationFailure } from "#sdk/message-errors"
import type { MessageSearchContext, MessageSearchQuery } from "#sdk/message-search"
import type {
    EditMessageInput,
    ForwardMessageInput,
    Message,
    MessageCore,
    MessageField,
    MessageFields,
    MessageHistoryQuery,
    MessageInput,
    MessageReference,
    SelectedMessage,
} from "#sdk/messages"
import type { MessagePinsQuery } from "#sdk/pins"
import type { PresenceInput } from "#sdk/presence"
import type { ReactionEmojiInput, ReactionUsersQuery } from "#sdk/reactions"
import type { RestRequest as DefaultRestRequest } from "#sdk/api/default/rest"
import type { RestRequest, RestRequestFailure, RestResponse } from "#sdk/rest"
import type { ShardState } from "#sdk/sharding"
import { UserOperationError, type DirectMessageChannel, type User, type UserOperation } from "#sdk/users"
import type { VoiceFailure, VoiceJoinInput, VoiceStateUpdateInput } from "#sdk/voice"
import type { WebhookOperation } from "#sdk/webhooks"
import type { BotApplicationRequest } from "./application.js"
import type { GiftRequest } from "./gifts.js"
import type { MessageCache } from "./cache.js"
import { CacheChangeHub } from "./cache-changes.js"
import { exportClientSnapshot, importClientSnapshot } from "./cache-snapshot.js"
import type { ChannelCache } from "./channel-cache.js"
import { channelFetch, channelList, type ChannelRequest } from "./channels.js"
import type { MessageCollector } from "./collector.js"
import { clientServices } from "./client-registry.js"
import type { Configuration } from "./configuration.js"
import type { CountOwner } from "./counts.js"
import { inputId } from "./decode/primitives.js"
import {
    validateVoiceJoin,
    validateVoiceLeave,
    validateVoiceLeaveCall,
    validateVoiceStateUpdate,
} from "./decode/voice.js"
import { suspendInput } from "./defects.js"
import { failures, mapFailureCause, withDeadline } from "./effect-failures.js"
import { EventBus } from "./events.js"
import type { FailureReporter } from "./failures.js"
import { GatewayRequestBudget } from "./gateway-requests.js"
import { requestForumUnreadsOperation, updateSubscriptionsOperation } from "./gateway-workflow.js"
import type { GuildCache, ResourceKind } from "./guild-cache.js"
import { guildDeleteOwnMessages, guildLeave, ownDeletionOptions } from "./guild-lifecycle.js"
import { guildFetch, memberFetch, memberSelf, roleList, type GuildRequest } from "./guilds.js"
import type { InstanceResolver } from "./instance.js"
import type { ClientLogger } from "./logging.js"
import type { LogicalScheduler } from "./logical-scheduler.js"
import type { MemberChunkOwner } from "./member-chunks.js"
import { replyInput, snapshotReference } from "./message.js"
import type { PresenceOwner } from "./presence.js"
import type { ReactionCollector } from "./reaction-collector.js"
import { validateRequestOptions } from "./request-options.js"
import { linkRejectionError } from "./rejection-scope.js"
import type { AttachmentDownloadSource, RestOwner } from "./rest.js"
import { closedBeforeSend } from "./rest/closed.js"
import type { ScheduledTasks } from "./scheduled-tasks.js"
import { singleflightKey, type Singleflight } from "./singleflight.js"
import { defaultTransport, type Transport } from "./transport/index.js"
import type { UserCache } from "./user-cache.js"
import { directMessageFetch, userFetch, userFetchSelf, type UserRequest } from "./users.js"
import type { VoiceStateCache } from "./voice-cache.js"
import {
    getCachedChannelVoiceStates,
    getCachedGuildVoiceStates,
    getCachedUserVoiceStates,
    getCachedVoiceState,
    getVoiceRegions,
    joinVoiceAndWait,
} from "./voice-workflow.js"
import type { WebhookRequest } from "./webhooks.js"
import { buildClientDiagnostics, clearClientCache, deleteClientCacheEntry, readCacheEntries } from "./client/caches.js"
import { BotIdentity } from "./client/identity.js"
import {
    captureShardSessions,
    connectClient,
    runClient,
    shutdownClient,
    type LifecycleHost,
} from "./client/lifecycle.js"
import * as ops from "./client/operations.js"
import {
    prepareClientCreation,
    takeCreationClock,
    wireClientSubsystems,
    type AccountLimits,
    type IdentifyGate,
} from "./client/setup.js"
import type { ShardCoordinator } from "./client/sharding.js"
import type { ClientState } from "./client/state.js"

export {
    attachAccountLimits,
    attachCreationClock,
    attachIdentifyGate,
    type AccountLimits,
    type IdentifyGate,
} from "./client/setup.js"

type GuildBuild<A> = () => GuildRequest<A> | InputValidationFailure

const messageFetchFailures = failures(MessageOperationError, ClientClosedError)

/** Marks a JSON encoding failure that this module detected itself, so it is not mistaken for a caller throw */
class CommandDataUnencodable {
    constructor(readonly cause: unknown) {}
}

/**
 * Encode gateway command data as JSON. A circular structure, a BigInt or nesting too deep for the stack returns the
 * encoding failure. Any other throw comes from caller code run while encoding, such as a getter, a proxy trap or a
 * toJSON method, and propagates unchanged
 */
function encodeCommandData(data: unknown): { readonly json: string | undefined } | { readonly failure: unknown } {
    // Objects on the path from the root to the value being encoded, the same path JSON.stringify checks for cycles
    const path: unknown[] = []
    try {
        const json = JSON.stringify(data, function (this: unknown, _key, value: unknown) {
            path.length = path.lastIndexOf(this) + 1
            if (typeof value === "bigint")
                throw new CommandDataUnencodable(new TypeError("BigInt values cannot be encoded as JSON"))
            if (typeof value === "object" && value !== null) {
                if (path.includes(value))
                    throw new CommandDataUnencodable(new TypeError("Circular structures cannot be encoded as JSON"))
                path.push(value)
            }
            return value
        })
        return { json }
    } catch (error) {
        if (error instanceof CommandDataUnencodable) return { failure: error.cause }
        if (error instanceof RangeError) return { failure: error }
        throw error
    }
}

export class ClientOwner<M extends MessageCore = Message> {
    readonly presence: PresenceOwner
    readonly #gatewayRequests = new GatewayRequestBudget()
    /** SDK-private owner for fresh correlated gateway-count replies, with no count cache */
    readonly counts: CountOwner
    readonly memberChunks: MemberChunkOwner
    readonly #messageCollectors = new Set<MessageCollector<M>>()
    readonly #reactionCollectors = new Set<ReactionCollector>()
    readonly logging: ClientLogger
    /** Client-wide failure reports, delivered to onError or logged */
    readonly failures: FailureReporter
    /** Tasks started with client.schedule, which end with this client */
    readonly tasks: ScheduledTasks
    readonly events = new EventBus<M>(
        () => this.logging,
        () => this.failures,
    )
    readonly decodeMessage: Configuration<M>["decodeMessage"]
    readonly rest: RestOwner<M>
    /** One owner-scoped immutable discovery result, independent of credentials and REST admission state */
    readonly instance: InstanceResolver
    readonly cache: MessageCache<M> | undefined
    readonly resources: GuildCache | undefined
    readonly channelCache: ChannelCache | undefined
    readonly userCache: UserCache
    readonly voiceStates: VoiceStateCache | undefined
    /** Client-wide cache change notifications, shared by every cache this client owns */
    readonly cacheChanges = new CacheChangeHub()
    readonly #identity = new BotIdentity()
    readonly #singleflight: Singleflight
    #selfUserCacheId: string | undefined
    readonly #messageFields: readonly MessageField[] | null
    readonly #clientFingerprint: string
    #defaultShutdownDrainMs = 0
    #pendingGatewayFrames = 0
    readonly #state: ClientState<M>
    readonly #sharding: ShardCoordinator<M>
    readonly #typingClosed = Deferred.makeUnsafe<void>()
    readonly #typing = new Map<symbol, Fiber.Fiber<never, MessageOperationFailure>>()
    readonly #operations: ops.ClientOperationHost<M>
    readonly #lifecycleHost: LifecycleHost<M>

    constructor(
        configuration: Configuration<M>,
        readonly scope: Scope.Scope,
        failures: FailureReporter,
        readonly logical: LogicalScheduler,
        identifyGate: IdentifyGate | undefined,
        /** Account limits shared with a supervisor's other children, only in a supervised child */
        limits: AccountLimits | undefined,
        /** Network implementations for REST, discovery and the gateway */
        readonly transport: Transport = defaultTransport,
    ) {
        this.decodeMessage = configuration.decodeMessage
        this.logging = configuration.logging
        this.failures = failures
        const wired = wireClientSubsystems({
            configuration,
            scope,
            failures,
            logical,
            identifyGate,
            limits,
            transport,
            gatewayRequests: this.#gatewayRequests,
            events: this.events,
            cacheChanges: this.cacheChanges,
            identity: this.#identity,
            messageCollectors: this.#messageCollectors,
            reactionCollectors: this.#reactionCollectors,
            typingClosed: this.#typingClosed,
            typing: this.#typing,
            cachesView: this,
            shardIdForGuild: (guildId) => this.shardIdForGuild(guildId),
            isGuildConnected: (guildId) => this.gatewayState(guildId) === "Connected",
            defaultShutdownDrainMs: () => this.#defaultShutdownDrainMs,
            onPendingGatewayFrame: (delta) => {
                this.#pendingGatewayFrames += delta
            },
            gatewayBot: (options) => this.gatewayBot(options),
            guild: (operation, build, options) => this.guild(operation, build, options),
            channel: (operation, build, options) => this.channel(operation, build, options),
        })
        this.tasks = wired.tasks
        this.presence = wired.presence
        this.counts = wired.counts
        this.memberChunks = wired.memberChunks
        this.cache = wired.cache
        this.resources = wired.resources
        this.channelCache = wired.channelCache
        this.userCache = wired.userCache
        this.voiceStates = wired.voiceStates
        this.#singleflight = wired.singleflight
        this.#messageFields = configuration.messageFields
        this.#clientFingerprint = wired.clientFingerprint
        this.instance = wired.instance
        this.rest = wired.rest
        this.#state = wired.state
        this.#sharding = wired.sharding
        this.#operations = wired.operations
        this.#lifecycleHost = wired.lifecycleHost
    }

    setPresence(input: PresenceInput, options?: PresenceSetOptions) {
        return ops.setPresenceOperation(this.#operations, input, options)
    }
    setPresenceMembers(guildId: string, memberIds: readonly string[]) {
        return ops.setPresenceMembersOperation(this.#operations, guildId, memberIds)
    }
    trackMessageCollector(collector: MessageCollector<M>) {
        this.#messageCollectors.add(collector)
        // A collector that ends while the client closes stays until shutdown has collected its cleanup outcome
        return () => {
            if (!this.#state.closingOrClosed()) this.#messageCollectors.delete(collector)
        }
    }
    trackReactionCollector(collector: ReactionCollector) {
        this.#reactionCollectors.add(collector)
        return () => {
            if (!this.#state.closingOrClosed()) this.#reactionCollectors.delete(collector)
        }
    }

    get state(): ConnectionState {
        return this.#state.connectionState
    }
    /** Default deadline for multi-step REST workflows, from rest.defaultTimeoutMs */
    get defaultTimeoutMs(): number {
        return this.rest.defaultTimeoutMs
    }
    get gatewayLatencyMs(): number | null {
        return this.#state.gatewayLatencyMs
    }
    get shards(): readonly ShardState[] {
        return this.#state.shardStates()
    }
    diagnostics(): ClientDiagnostics {
        return buildClientDiagnostics({
            state: this.state,
            gatewayLatencyMs: this.gatewayLatencyMs,
            shards: this.shards,
            rest: this.rest,
            gatewayRequests: this.#gatewayRequests,
            events: this.events,
            caches: this,
            logging: this.logging,
        })
    }
    cacheEntries<K extends CacheKind>(
        kind: K,
        options?: CacheEntriesOptions,
    ): Effect.Effect<readonly CachedResources<M>[K][], ConfigurationError> {
        return readCacheEntries(this, kind, options)
    }
    /** The public cache.clear: Every cache, or one validated kind */
    clearCache(kind?: CacheKind) {
        clearClientCache(this, kind)
    }
    /** The public cache.delete: One entry by its validated CacheChange key */
    deleteCacheEntry(kind: CacheKind, key: string) {
        deleteClientCacheEntry(this, kind, key)
    }
    /** Export a frozen conflict-fenced snapshot of every enabled cache, or only the selected kinds */
    exportCacheSnapshot(options?: CacheSnapshotExportOptions): CacheSnapshot<M> {
        const shardSessions = captureShardSessions(this.#state)
        return exportClientSnapshot(
            this,
            {
                totalShards: this.#state.plan?.totalShards ?? null,
                shardIds: this.#state.plan?.shardIds ?? [],
                messageFields: this.#messageFields,
                clientFingerprint: this.#clientFingerprint,
                ...(shardSessions === undefined ? {} : { shardSessions }),
                closingOrClosed: () => this.#state.closingOrClosed(),
            },
            options,
        )
    }
    /** Hydrate enabled caches from a conflict-fenced snapshot */
    importCacheSnapshot(snapshot: CacheSnapshot<M>, options?: CacheSnapshotImportOptions): CacheSnapshotImportReport {
        return importClientSnapshot(
            this,
            {
                totalShards: this.#state.plan?.totalShards ?? null,
                shardIds: this.#state.plan?.shardIds ?? [],
                messageFields: this.#messageFields,
                clientFingerprint: this.#clientFingerprint,
                closingOrClosed: () => this.#state.closingOrClosed(),
            },
            snapshot,
            options,
        )
    }
    shardIdForGuild(guildId: string): number | undefined {
        return this.#state.shardIdForGuild(guildId)
    }
    /** The public client.shardIdForGuild: shardIdForGuild after checking the caller's ID */
    ownedShardForGuild(guildId: unknown): number | undefined {
        return this.#state.ownedShardForGuild(guildId)
    }
    gatewayState(guildId?: string): ConnectionState {
        return this.#state.gatewayState(guildId)
    }
    subscribeGateway(guildId: string | undefined, listener: (state: ConnectionState) => void) {
        return this.#state.subscribeGateway(guildId, listener)
    }
    subscribe(listener: (state: ConnectionState) => void) {
        return this.#state.subscribe(listener)
    }
    observeState() {
        return this.#state.observeState()
    }

    /** The bot account ID once READY or a self read supplied it, without starting a read, for gateway cache intake */
    get botUserId() {
        return this.#identity.botUserId
    }
    /** The bot's own account for gateway cache intake, which completes its startup community memberships */
    get botUser() {
        return this.#identity.botUser
    }
    /** The bot's own public account from the latest READY, kept for the client lifetime. It never fails */
    getSelf() {
        return this.#identity.getSelf()
    }
    /** Pending asynchronous gateway frame operations (such as zstd compression or decompression) */
    pendingGatewayFrames(): number {
        return this.#pendingGatewayFrames
    }
    /** The bot account ID for command mention prefixes, kept for the client lifetime */
    selfUserId(): Effect.Effect<string | undefined> {
        return this.#identity.resolveSelfUserId({
            logical: this.logical,
            logging: this.logging,
            fetchSelf: () => this.user("users.fetchSelf", () => userFetchSelf()),
        })
    }

    /** Run one REST delegation with the bot token, or fail before sending when the client is closing or closed */
    #open<A, E, R>(
        send: (token: Redacted.Redacted<string>) => Effect.Effect<A, E, R>,
        closed: () => ClientClosedError = closedBeforeSend,
    ) {
        return Effect.suspend((): Effect.Effect<A, E | ClientClosedError, R> => {
            const configuration = this.#state.activeConfiguration()
            return configuration ? send(configuration.token) : Effect.fail(closed())
        })
    }

    user<A>(operation: UserOperation, build: () => UserRequest<A> | InputValidationFailure, options?: RequestOptions) {
        return ops.executeUserOperation(this.#operations, operation, build, options)
    }
    application<A>(
        operation: BotApplicationOperation,
        build: () => BotApplicationRequest<A> | InputValidationFailure,
        options?: RequestOptions,
    ) {
        return this.#open((token) => this.rest.application(token, operation, build, options))
    }
    gift<A>(operation: GiftOperation, build: () => GiftRequest<A> | InputValidationFailure, options?: RequestOptions) {
        return this.#open((token) => this.rest.gift(token, operation, build, options))
    }
    gatewayBot(options?: RequestOptions) {
        return this.#open((token) => this.rest.gatewayBot(token, options))
    }
    getUserResource<K extends "users" | "directMessages">(kind: K, rawId: string) {
        return ops.getCachedUserResource(this.#operations, kind, rawId)
    }
    /** Send one caller-described request through this client's REST scheduler */
    request<T>(input: RestRequest | DefaultRestRequest): Effect.Effect<RestResponse<T>, RestRequestFailure> {
        return this.#open((token) => this.rest.request<T>(token, input))
    }
    /** Send one request for a typed route of Fluxer's API description through this client's REST scheduler */
    call<T>(route: unknown, input: unknown): Effect.Effect<RestResponse<T>, RestRequestFailure> {
        return this.#open((token) => this.rest.call<T>(token, route, input))
    }
    /**
     * Send one application command on a ready local shard through that socket's paced path.
     * Validation happens before anything is queued. The data is copied through JSON so later caller changes cannot
     * alter the frame, and a frame above the 16,384-byte gateway limit is rejected rather than closing the connection
     */
    gatewaySend(shardId: number, op: number, d: unknown, options?: unknown): Effect.Effect<void, GatewaySendFailure> {
        return ops.submitGatewayCommand(this.#operations, { shardId, op, options, encode: () => encodeCommandData(d) })
    }
    /** Request forum thread unread counts over opcode 28 on the community's owning shard */
    gatewayRequestForumUnreads(
        input: ForumUnreadsRequest,
        options?: unknown,
        allowSignal = false,
    ): Effect.Effect<void, GatewaySendFailure> {
        return requestForumUnreadsOperation({ state: this.#state }, input, options, allowSignal)
    }
    /** Send full opcode 14 guild subscriptions across owning shards */
    gatewayUpdateSubscriptions(
        subscriptions: GuildSubscriptionsInput,
        options?: unknown,
        allowSignal = false,
    ): Effect.Effect<void, GatewaySendFailure> {
        return updateSubscriptionsOperation({ state: this.#state }, subscriptions, options, allowSignal)
    }
    #resolveLocalShardId(shardId: number | undefined): number | undefined | ConfigurationError {
        if (shardId !== undefined) {
            if (typeof shardId !== "number" || !Number.isSafeInteger(shardId) || shardId < 0)
                return new ConfigurationError("shardId", "Shard IDs must be non-negative integers")
            return shardId
        }
        if (this.#state.shards.has(0)) return 0
        if (this.#state.shards.size === 1) return this.#state.shards.keys().next().value
        return 0
    }
    /** Read the frozen READY metadata snapshot for a local shard, or undefined before READY or when closed */
    gatewayGetReadyInfo(shardId?: number): Effect.Effect<GatewayReadyInfo | undefined, ConfigurationError> {
        return Effect.suspend(() => {
            const resolved = this.#resolveLocalShardId(shardId)
            if (resolved instanceof ConfigurationError) return Effect.fail(resolved)
            if (this.#state.closingOrClosed() || resolved === undefined) return Effect.succeed(undefined)
            return Effect.succeed(this.#identity.getReadyInfo(resolved))
        })
    }
    /** Read the current gateway session ID for a local shard, or undefined before READY or when closed */
    gatewayGetSessionId(shardId?: number): Effect.Effect<string | undefined, ConfigurationError> {
        return Effect.suspend(() => {
            const resolved = this.#resolveLocalShardId(shardId)
            if (resolved instanceof ConfigurationError) return Effect.fail(resolved)
            if (this.#state.closingOrClosed() || resolved === undefined) return Effect.succeed(undefined)
            return Effect.succeed(this.#state.shards.get(resolved)?.session.id)
        })
    }
    /** Request joining a community voice channel or private call by sending opcode 4 on the target shard */
    voiceJoin(input: VoiceJoinInput, options?: unknown): Effect.Effect<void, VoiceFailure> {
        return ops.sendVoiceState(this.#operations, "voice.join", () => validateVoiceJoin(input), options)
    }
    /** Join a community voice channel or private call and await Fluxer's matching voiceServerUpdate grant or refusal */
    voiceJoinAndWait(input: VoiceJoinInput, options?: unknown, allowSignal = false) {
        return joinVoiceAndWait({ state: this.#state, events: this.events }, input, options, allowSignal)
    }
    /** Read the frozen RTC region list from the latest READY payload */
    voiceGetRegions() {
        return getVoiceRegions({
            state: this.#state,
            voiceStates: this.voiceStates,
            getRtcRegions: () => this.#identity.getRtcRegions(),
        })
    }
    /** Look up one cached voice state by guildId (or null for private calls) and connectionId */
    voiceGetState(guildId: string | null, connectionId: string) {
        return getCachedVoiceState({ state: this.#state, voiceStates: this.voiceStates }, guildId, connectionId)
    }
    /** Look up all cached voice states for a community */
    voiceGetGuildStates(guildId: string) {
        return getCachedGuildVoiceStates({ state: this.#state, voiceStates: this.voiceStates }, guildId)
    }
    /** Look up all cached voice states for a community voice channel or private call channel */
    voiceGetChannelStates(guildId: string | null, channelId: string) {
        return getCachedChannelVoiceStates({ state: this.#state, voiceStates: this.voiceStates }, guildId, channelId)
    }
    /** Look up all cached voice states for a user in a community or in private calls */
    voiceGetUserStates(guildId: string | null, userId: string) {
        return getCachedUserVoiceStates({ state: this.#state, voiceStates: this.voiceStates }, guildId, userId)
    }
    /** Return whether a community's voice states have been synced into the enabled cache */
    voiceIsGuildSynced(guildId: string) {
        return ops.voiceIsGuildSyncedOperation(this.#state, this.voiceStates, guildId)
    }
    /** Request leaving voice in a community by sending opcode 4 with channel_id null on the owning shard */
    voiceLeave(guildId: string, options?: unknown): Effect.Effect<void, VoiceFailure> {
        return ops.sendVoiceState(this.#operations, "voice.leave", () => validateVoiceLeave(guildId), options)
    }
    /** Request leaving one private call connection by sending opcode 4 with guild_id null and channel_id null on shard 0 */
    voiceLeaveCall(connectionId: string, options?: unknown): Effect.Effect<void, VoiceFailure> {
        return ops.sendVoiceState(
            this.#operations,
            "voice.leaveCall",
            () => validateVoiceLeaveCall(connectionId),
            options,
        )
    }
    /** Request disconnecting every voice connection on one shard or across all ready local shards */
    voiceDisconnectAll(options?: unknown, allowSignal = false): Effect.Effect<void, VoiceFailure> {
        return ops.disconnectAllVoiceOperation(this.#operations, options, allowSignal)
    }
    /** Request updating, moving or disconnecting the bot's voice state on the target shard */
    voiceUpdateState(input: VoiceStateUpdateInput, options?: unknown): Effect.Effect<void, VoiceFailure> {
        return ops.sendVoiceState(this.#operations, "voice.updateState", () => validateVoiceStateUpdate(input), options)
    }

    /** Coalesce concurrent cache misses onto one shared read while preserving each waiter's own deadline */
    #coalesceRead<A, E>(
        kind: string,
        canonicalKey: string,
        options: RequestOptions | undefined,
        invalidInput: (failure: InputValidationFailure) => E,
        timeoutError: () => E,
        cached: () => A | undefined,
        remote: (options: RequestOptions) => Effect.Effect<A, E | ClientClosedError>,
    ): Effect.Effect<A, E | ClientClosedError> {
        return suspendInput(() => {
            const validOptions = validateRequestOptions(options, {
                keys: ["timeoutMs", "signal"],
                validateSignal: true,
                label: "the request options",
                objectMessage: "Request options must be an object",
                timeoutMessage: "Request timeoutMs must be an integer from 1 through 2,147,483,647 milliseconds",
                signalMessage: "Request signal must be an AbortSignal",
            })
            if (validOptions instanceof InputValidationFailure) return Effect.fail(invalidInput(validOptions))
            if (this.#state.closingOrClosed()) return Effect.fail(closedBeforeSend())
            const hit = cached()
            if (hit !== undefined) return Effect.succeed(hit)
            const requestedTimeoutMs = validOptions.timeoutMs
            const callerTimeoutMs = requestedTimeoutMs ?? this.defaultTimeoutMs
            const effectiveRemoteTimeoutMs = Math.max(this.defaultTimeoutMs, callerTimeoutMs)
            const flightKey = singleflightKey(kind, canonicalKey)
            const callerDeadline = this.logical.now() + callerTimeoutMs
            let startedOwnFlight = false
            let deadlineFired = false
            const boundRemaining = <X, Y>(effect: Effect.Effect<X, Y>): Effect.Effect<X, Y | E> =>
                Effect.suspend(() => {
                    const remainingMs = Math.floor(callerDeadline - this.logical.now())
                    if (remainingMs <= 0) {
                        deadlineFired = true
                        return Effect.fail(timeoutError())
                    }
                    return effect.pipe(
                        withDeadline(remainingMs, () => {
                            deadlineFired = true
                            return timeoutError()
                        }),
                        Effect.provideService(Clock.Clock, this.logical.clock),
                    )
                })
            const runShared = (remoteTimeoutMs: number, trackOwned = false): Effect.Effect<A, E | ClientClosedError> =>
                this.#singleflight.run(
                    flightKey,
                    () => {
                        if (trackOwned) startedOwnFlight = true
                        return remote({ timeoutMs: remoteTimeoutMs })
                    },
                    requestedTimeoutMs === undefined ? { boundJoined: boundRemaining } : undefined,
                )
            const shared = runShared(effectiveRemoteTimeoutMs, true).pipe(
                Effect.catchIf(
                    (error) =>
                        !startedOwnFlight &&
                        !deadlineFired &&
                        typeof error === "object" &&
                        error !== null &&
                        "reason" in error &&
                        (error as { readonly reason?: unknown }).reason === "timeout",
                    (error) => {
                        if (this.#state.closingOrClosed()) return Effect.fail(closedBeforeSend())
                        const remainingMs = Math.floor(callerDeadline - this.logical.now())
                        if (remainingMs <= 0) return Effect.fail(error)
                        const retry = runShared(
                            requestedTimeoutMs === undefined
                                ? remainingMs
                                : Math.max(this.defaultTimeoutMs, remainingMs),
                        )
                        return requestedTimeoutMs === undefined ? boundRemaining(retry) : retry
                    },
                ),
            )
            return requestedTimeoutMs === undefined
                ? shared
                : shared.pipe(
                      withDeadline(requestedTimeoutMs, timeoutError),
                      Effect.provideService(Clock.Clock, this.logical.clock),
                  )
        })
    }

    getOrFetchGuild(
        guildId: string,
        options?: RequestOptions,
    ): Effect.Effect<Guild, GuildOperationError | ClientClosedError> {
        return suspendInput(() => {
            const request = guildFetch(guildId)
            if (request instanceof InputValidationFailure)
                return Effect.fail(
                    new GuildOperationError({
                        operation: "guilds.getOrFetch",
                        reason: "input",
                        outcome: "notDispatched",
                        inputValidation: request.detail,
                    }),
                )
            const id = inputId(guildId)!
            return this.#coalesceRead(
                "guild",
                id,
                options,
                (failure) =>
                    new GuildOperationError({
                        operation: "guilds.getOrFetch",
                        reason: "input",
                        outcome: "notDispatched",
                        inputValidation: failure.detail,
                    }),
                () =>
                    new GuildOperationError({
                        operation: "guilds.getOrFetch",
                        reason: "timeout",
                        outcome: "notDispatched",
                    }),
                () => this.resources?.get("guilds", id, id),
                (remoteOptions) => this.guild("guilds.getOrFetch", () => request, remoteOptions),
            )
        })
    }

    getOrFetchChannel(
        channelId: string,
        options?: RequestOptions,
    ): Effect.Effect<GuildChannel, ChannelOperationError | ClientClosedError> {
        return suspendInput(() => {
            const request = channelFetch(channelId)
            if (request instanceof InputValidationFailure)
                return Effect.fail(
                    new ChannelOperationError({
                        operation: "channels.getOrFetch",
                        reason: "input",
                        outcome: "notDispatched",
                        inputValidation: request.detail,
                    }),
                )
            const id = inputId(channelId)!
            return this.#coalesceRead(
                "channel",
                id,
                options,
                (failure) =>
                    new ChannelOperationError({
                        operation: "channels.getOrFetch",
                        reason: "input",
                        outcome: "notDispatched",
                        inputValidation: failure.detail,
                    }),
                () =>
                    new ChannelOperationError({
                        operation: "channels.getOrFetch",
                        reason: "timeout",
                        outcome: "notDispatched",
                    }),
                () => this.channelCache?.get(id),
                (remoteOptions) => this.channel("channels.getOrFetch", () => request, remoteOptions),
            )
        })
    }

    getAllOrFetchChannels(
        guildId: string,
        options?: RequestOptions,
    ): Effect.Effect<readonly GuildChannel[], ChannelOperationError | ClientClosedError> {
        return suspendInput(() => {
            const request = channelList(guildId)
            if (request instanceof InputValidationFailure)
                return Effect.fail(
                    new ChannelOperationError({
                        operation: "channels.fetchAll",
                        reason: "input",
                        outcome: "notDispatched",
                        inputValidation: request.detail,
                    }),
                )
            const id = inputId(guildId)!
            return this.#coalesceRead(
                "channels",
                id,
                options,
                (failure) =>
                    new ChannelOperationError({
                        operation: "channels.fetchAll",
                        reason: "input",
                        outcome: "notDispatched",
                        inputValidation: failure.detail,
                    }),
                () =>
                    new ChannelOperationError({
                        operation: "channels.fetchAll",
                        reason: "timeout",
                        outcome: "notDispatched",
                    }),
                () => this.channelCache?.getGuild(id),
                (remoteOptions) => this.channel("channels.fetchAll", () => request, remoteOptions),
            )
        })
    }

    getOrFetchMember(
        member: MemberReference,
        options?: RequestOptions,
    ): Effect.Effect<GuildMember, GuildOperationError | ClientClosedError> {
        return suspendInput(() => {
            const request = memberFetch(member)
            if (request instanceof InputValidationFailure)
                return Effect.fail(
                    new GuildOperationError({
                        operation: "members.getOrFetch",
                        reason: "input",
                        outcome: "notDispatched",
                        inputValidation: request.detail,
                    }),
                )
            const selection = request.cache?.selection
            const guildId = selection?.guildId ?? inputId(member.guildId)!
            const userId = selection?.id ?? inputId(member.userId)!
            return this.#coalesceRead(
                "member",
                `${guildId}:${userId}`,
                options,
                (failure) =>
                    new GuildOperationError({
                        operation: "members.getOrFetch",
                        reason: "input",
                        outcome: "notDispatched",
                        inputValidation: failure.detail,
                    }),
                () =>
                    new GuildOperationError({
                        operation: "members.getOrFetch",
                        reason: "timeout",
                        outcome: "notDispatched",
                    }),
                () => this.resources?.get("members", guildId, userId),
                (remoteOptions) => this.guild("members.getOrFetch", () => request, remoteOptions),
            )
        })
    }

    getOrFetchSelfMember(
        guildId: string,
        options?: RequestOptions,
    ): Effect.Effect<GuildMember, GuildOperationError | ClientClosedError> {
        return suspendInput(() => {
            const request = memberSelf(guildId)
            if (request instanceof InputValidationFailure)
                return Effect.fail(
                    new GuildOperationError({
                        operation: "members.fetchSelf",
                        reason: "input",
                        outcome: "notDispatched",
                        inputValidation: request.detail,
                    }),
                )
            const id = inputId(guildId)!
            return this.#coalesceRead(
                "memberSelf",
                id,
                options,
                (failure) =>
                    new GuildOperationError({
                        operation: "members.fetchSelf",
                        reason: "input",
                        outcome: "notDispatched",
                        inputValidation: failure.detail,
                    }),
                () =>
                    new GuildOperationError({
                        operation: "members.fetchSelf",
                        reason: "timeout",
                        outcome: "notDispatched",
                    }),
                () => {
                    const self = this.#identity.selfMemberUserId
                    return self === undefined ? undefined : this.resources?.get("members", id, self)
                },
                (remoteOptions) => this.fetchSelfMember(id, remoteOptions),
            )
        })
    }

    getAllOrFetchRoles(
        guildId: string,
        options?: RequestOptions,
    ): Effect.Effect<readonly GuildRole[], GuildOperationError | ClientClosedError> {
        return suspendInput(() => {
            const request = roleList(guildId)
            if (request instanceof InputValidationFailure)
                return Effect.fail(
                    new GuildOperationError({
                        operation: "roles.getAllOrFetch",
                        reason: "input",
                        outcome: "notDispatched",
                        inputValidation: request.detail,
                    }),
                )
            const id = inputId(guildId)!
            return this.#coalesceRead(
                "roles",
                id,
                options,
                (failure) =>
                    new GuildOperationError({
                        operation: "roles.getAllOrFetch",
                        reason: "input",
                        outcome: "notDispatched",
                        inputValidation: failure.detail,
                    }),
                () =>
                    new GuildOperationError({
                        operation: "roles.getAllOrFetch",
                        reason: "timeout",
                        outcome: "notDispatched",
                    }),
                () => this.resources?.getRoles(id),
                (remoteOptions) => this.guild("roles.getAllOrFetch", () => request, remoteOptions),
            )
        })
    }

    getOrFetchUser(
        userId: string,
        options?: RequestOptions,
    ): Effect.Effect<User, UserOperationError | ClientClosedError> {
        return suspendInput(() => {
            const request = userFetch(userId)
            if (request instanceof InputValidationFailure)
                return Effect.fail(
                    new UserOperationError({
                        operation: "users.getOrFetch",
                        reason: "input",
                        outcome: "notDispatched",
                        inputValidation: request.detail,
                    }),
                )
            const id = inputId(userId)
            const isSelf = id === undefined
            const canonicalKey = isSelf ? "@me" : id
            return this.#coalesceRead(
                "user",
                canonicalKey,
                options,
                (failure) =>
                    new UserOperationError({
                        operation: "users.getOrFetch",
                        reason: "input",
                        outcome: "notDispatched",
                        inputValidation: failure.detail,
                    }),
                () =>
                    new UserOperationError({
                        operation: "users.getOrFetch",
                        reason: "timeout",
                        outcome: "notDispatched",
                    }),
                () => {
                    if (!isSelf) return this.userCache.get("users", id)
                    const selfId = this.#identity.botUserId ?? this.#selfUserCacheId
                    return selfId === undefined ? undefined : this.userCache.get("users", selfId)
                },
                (remoteOptions) => {
                    const read = this.user("users.getOrFetch", () => request, remoteOptions)
                    return isSelf
                        ? read.pipe(
                              Effect.tap((user) =>
                                  Effect.sync(() => {
                                      this.#selfUserCacheId = user.id
                                  }),
                              ),
                          )
                        : read
                },
            )
        })
    }

    getOrFetchSelfUser(options?: RequestOptions): Effect.Effect<User, UserOperationError | ClientClosedError> {
        return this.#coalesceRead(
            "user",
            "@me",
            options,
            (failure) =>
                new UserOperationError({
                    operation: "users.fetchSelf",
                    reason: "input",
                    outcome: "notDispatched",
                    inputValidation: failure.detail,
                }),
            () =>
                new UserOperationError({
                    operation: "users.fetchSelf",
                    reason: "timeout",
                    outcome: "notDispatched",
                }),
            () => {
                const selfId = this.#identity.botUserId ?? this.#selfUserCacheId
                return (
                    (selfId === undefined ? undefined : this.userCache.get("users", selfId)) ?? this.#identity.botUser
                )
            },
            (remoteOptions) =>
                this.user("users.fetchSelf", () => userFetchSelf(), remoteOptions).pipe(
                    Effect.tap((user) =>
                        Effect.sync(() => {
                            this.#selfUserCacheId = user.id
                        }),
                    ),
                ),
        )
    }

    getOrFetchDirectMessage(
        channelId: string,
        options?: RequestOptions,
    ): Effect.Effect<DirectMessageChannel, UserOperationError | ClientClosedError> {
        return suspendInput(() => {
            const request = directMessageFetch(channelId)
            if (request instanceof InputValidationFailure)
                return Effect.fail(
                    new UserOperationError({
                        operation: "directMessages.getOrFetch",
                        reason: "input",
                        outcome: "notDispatched",
                        inputValidation: request.detail,
                    }),
                )
            const id = inputId(channelId)!
            return this.#coalesceRead(
                "directMessage",
                id,
                options,
                (failure) =>
                    new UserOperationError({
                        operation: "directMessages.getOrFetch",
                        reason: "input",
                        outcome: "notDispatched",
                        inputValidation: failure.detail,
                    }),
                () =>
                    new UserOperationError({
                        operation: "directMessages.getOrFetch",
                        reason: "timeout",
                        outcome: "notDispatched",
                    }),
                () => this.userCache.get("directMessages", id),
                (remoteOptions) => this.user("directMessages.getOrFetch", () => request, remoteOptions),
            )
        })
    }

    getOrFetchMessage(target: MessageReference, options?: RequestOptions): Effect.Effect<M, MessageOperationFailure> {
        return suspendInput(() => {
            const reference = snapshotReference(target)
            if (reference === undefined)
                return Effect.fail(
                    new MessageOperationError({
                        operation: "messages.getOrFetch",
                        reason: "input",
                        outcome: "notDispatched",
                        inputValidation: {
                            path: "target",
                            constraint: "format",
                            explanation: "Message target requires decimal id and channelId strings",
                        },
                    }),
                )
            return this.#coalesceRead(
                "message",
                `${reference.channelId}:${reference.id}`,
                options,
                (failure) =>
                    new MessageOperationError({
                        operation: "messages.getOrFetch",
                        reason: "input",
                        outcome: "notDispatched",
                        inputValidation: failure.detail,
                    }),
                () =>
                    new MessageOperationError({
                        operation: "messages.getOrFetch",
                        reason: "timeout",
                        outcome: "notDispatched",
                    }),
                () => this.cache?.get(reference),
                (remoteOptions) =>
                    this.fetch(reference, remoteOptions).pipe(
                        mapFailureCause(messageFetchFailures, (error) =>
                            error instanceof MessageOperationError
                                ? linkRejectionError(
                                      new MessageOperationError({
                                          operation: "messages.getOrFetch",
                                          reason: error.reason,
                                          outcome: error.outcome,
                                          status: error.status,
                                          retryAfterMs: error.retryAfterMs,
                                          apiError: error.apiError,
                                          inputValidation: error.inputValidation,
                                          ...(typeof error.details.providerCode === "string"
                                              ? { providerCode: error.details.providerCode }
                                              : {}),
                                          ...(typeof error.details.responseField === "string"
                                              ? { responseField: error.details.responseField }
                                              : {}),
                                          ...(error.details.read === true ? { read: true } : {}),
                                          ...(error.details.streamUsed === true ? { streamUsed: true } : {}),
                                          ...(error.details.uploadSlotsBusy === true ? { uploadSlotsBusy: true } : {}),
                                          ...(error.cause === undefined ? {} : { cause: error.cause }),
                                      }),
                                      error,
                                  )
                                : error,
                        ),
                    ),
            )
        })
    }

    webhook<A>(
        operation: WebhookOperation,
        build: () => WebhookRequest<A> | InputValidationFailure,
        options?: AuditedRequestOptions,
    ) {
        return this.#open((token) => this.rest.webhook(token, operation, build, options))
    }
    guild<A>(operation: GuildOperation, build: GuildBuild<A>, options?: RequestOptions) {
        return this.#open((token) => this.rest.guild(token, operation, build, options))
    }
    /** Read the bot's own member of a community, keeping its account ID for members.getSelf */
    fetchSelfMember(guildId: string, options?: RequestOptions) {
        return this.guild("members.fetchSelf", () => memberSelf(guildId), options).pipe(
            Effect.tap((member) => Effect.sync(() => this.#identity.recordSelfMemberUserId(member.userId))),
        )
    }
    leaveGuild(guildId: string, options?: GuildLeaveOptions) {
        return this.guild("guilds.leave", () => guildLeave(guildId, options), options).pipe(
            Effect.tap(() => Effect.sync(() => this.presence.forgetMembers(inputId(guildId) ?? guildId))),
        )
    }
    deleteOwnGuildMessages(guildId: string, options: unknown) {
        return suspendInput(() => {
            const checked = ownDeletionOptions<RequestOptions>(options)
            return checked instanceof InputValidationFailure
                ? this.guild<void>("guilds.deleteOwnMessages", () => checked)
                : this.guild("guilds.deleteOwnMessages", () => guildDeleteOwnMessages(guildId), checked)
        })
    }
    channel<A>(
        operation: ChannelOperation,
        build: () => ChannelRequest<A> | InputValidationFailure,
        options?: RequestOptions,
    ) {
        return this.#open((token) => this.rest.channel(token, operation, build, options))
    }
    getChannel(rawId: string) {
        return ops.getCachedChannel(this.#operations, rawId)
    }
    getChildThreads(parentId: string) {
        return ops.getCachedChildThreads(this.#operations, parentId)
    }
    fetchPermissionSnapshot(
        input: AuthoritySnapshotInput,
        options?: RequestOptions,
    ): Effect.Effect<AuthoritySnapshot, GuildOperationError | ChannelOperationError | ClientClosedError> {
        return ops.fetchAuthoritySnapshot(this, input, options)
    }
    fetchCanManageBoth(
        input: CanManageBothInput,
        options?: RequestOptions,
    ): Effect.Effect<CanManageBothResult, GuildOperationError | ClientClosedError> {
        return ops.fetchCanManageBothOperation(this, input, options)
    }
    getResource<K extends ResourceKind>(kind: K, target: string | MemberReference | RoleReference) {
        return ops.getCachedGuildResource(this.#operations, kind, target)
    }
    /** A guild's cached role list for roles.getAll, when it is known complete */
    getRoleList(guildId: string) {
        return ops.guildCacheLookup(this.#operations, "roles.getAll", guildId, (id) => this.resources?.getRoles(id))
    }
    /** The bot's own cached member for members.getSelf, once READY or members.fetchSelf supplied the bot's account ID */
    getSelfMember(guildId: string) {
        return ops.guildCacheLookup(this.#operations, "members.getSelf", guildId, (id) => {
            const self = this.#identity.selfMemberUserId
            return self === undefined ? undefined : this.resources?.get("members", id, self)
        })
    }

    reply(target: MessageReference, input: MessageInput | MessageBuilder<true> | string, options?: RequestOptions) {
        return suspendInput(() => {
            const request = replyInput(target, input)
            if (request instanceof MessageError) return Effect.fail(request)
            return this.#open((token) => this.rest.reply(token, request.target, request.input, options))
        })
    }
    send(channelId: string, input: MessageInput | MessageBuilder<true> | string, options?: RequestOptions) {
        return this.#open((token) => this.rest.send(token, channelId, input, options))
    }
    refreshAttachmentUrls(
        urls: readonly string[],
        options?: RequestOptions,
    ): Effect.Effect<readonly RefreshedAttachmentUrl[], AttachmentRefreshFailure> {
        return this.#open((token) => this.rest.refreshAttachmentUrls(token, urls, options))
    }
    downloadAttachment(
        attachment: Attachment,
        options?: AttachmentDownloadOptions,
    ): Effect.Effect<Uint8Array, AttachmentDownloadFailure> {
        return this.#open(
            (token) => this.rest.download(token, attachment, options),
            () => new ClientClosedError(),
        )
    }
    streamAttachment(
        attachment: Attachment,
        options?: AttachmentDownloadOptions,
        scope?: Scope.Scope,
    ): Effect.Effect<AttachmentDownloadSource, AttachmentDownloadFailure> {
        return this.#open(
            (token) => this.rest.openDownload(token, attachment, options, scope),
            () => new ClientClosedError(),
        )
    }
    forward(channelId: string, input: ForwardMessageInput, options?: RequestOptions) {
        return this.#open((token) => this.rest.forward(token, channelId, input, options))
    }
    sendDirectMessage(
        rawUserId: string,
        input: MessageInput | MessageBuilder<true> | string,
        options?: RequestOptions,
    ) {
        return ops.sendDirectMessageOperation(this.#operations, rawUserId, input, options)
    }
    fetchPollVoters(target: MessageReference, answerId: number, query?: PollVotersQuery, options?: RequestOptions) {
        return this.#open((token) => this.rest.fetchPollVoters(token, target, answerId, query, options))
    }
    endPoll(target: MessageReference, options?: RequestOptions) {
        return this.#open((token) => this.rest.endPoll(token, target, options))
    }
    fetchReactionUsers(
        target: MessageReference,
        emoji: ReactionEmojiInput,
        query?: ReactionUsersQuery,
        options?: RequestOptions,
    ) {
        return this.#open((token) => this.rest.fetchReactionUsers(token, target, emoji, query, options))
    }
    fetchHasReaction(target: MessageReference, emoji: ReactionEmojiInput, userId: string, options?: RequestOptions) {
        return this.#open((token) => this.rest.fetchHasReaction(token, target, emoji, userId, options))
    }
    reaction(
        operation: "addReaction" | "removeReaction" | "removeUserReaction" | "clearReaction" | "clearReactions",
        target: MessageReference,
        emoji: ReactionEmojiInput | undefined,
        options?: RequestOptions,
        userId?: string,
    ) {
        return this.#open((token) => this.rest.reaction(token, operation, target, emoji, options, userId))
    }
    fetch(target: MessageReference, options?: RequestOptions) {
        return this.#open((token) => this.rest.fetch(token, target, options))
    }
    publish(target: MessageReference, options?: RequestOptions) {
        return this.#open((token) => this.rest.publish(token, target, options))
    }
    fetchCrosspostSource(target: MessageReference, options?: RequestOptions) {
        return this.#open((token) => this.rest.fetchCrosspostSource(token, target, options))
    }
    typing(channelId: string, options?: RequestOptions) {
        return this.#open((token) => this.rest.typing(token, channelId, options))
    }
    keepTyping<A, E, R>(
        rawChannelId: string,
        task: Effect.Effect<A, E, R>,
        options?: RequestOptions,
    ): Effect.Effect<A, E | MessageOperationFailure, R> {
        return ops.keepTypingOperation(
            this.#operations,
            (channelId, requestOptions) => this.typing(channelId, requestOptions),
            rawChannelId,
            task,
            options,
        )
    }
    pin(operation: "pin" | "unpin", target: MessageReference, options?: RequestOptions) {
        return this.#open((token) => this.rest.pin(token, operation, target, options))
    }
    fetchPins(channel: string, query?: MessagePinsQuery, options?: RequestOptions) {
        return this.#open((token) => this.rest.fetchPins(token, channel, query, options))
    }
    fetchHistory(channelId: string, query?: MessageHistoryQuery, options?: RequestOptions) {
        return this.#open((token) => this.rest.fetchHistory(token, channelId, query, options))
    }
    searchMessages(context: MessageSearchContext, query?: MessageSearchQuery, options?: RequestOptions) {
        return this.#open((token) => this.rest.search(token, context, query, options))
    }
    edit(target: MessageReference, input: EditMessageInput | string, options?: RequestOptions) {
        return this.#open((token) => this.rest.edit(token, target, input, options))
    }
    delete(target: MessageReference, options?: RequestOptions) {
        return this.#open((token) => this.rest.delete(token, target, options))
    }
    deleteAttachment(target: MessageReference, attachmentId: string, options?: RequestOptions) {
        return this.#open((token) => this.rest.deleteAttachment(token, target, attachmentId, options))
    }
    deleteMany(channelId: string, ids: readonly string[], options?: RequestOptions) {
        return this.#open((token) => this.rest.deleteMany(token, channelId, ids, options))
    }
    deleteOwnMessages(channelId: string, options: unknown) {
        return ops.deleteOwnMessagesOperation(this.#operations, channelId, options)
    }
    get(target: MessageReference) {
        return ops.getCachedMessage(this.#operations, target)
    }

    recommendedShards(timeoutMs: number): Effect.Effect<number, ConnectionFailure> {
        return this.#sharding.recommendedShards(timeoutMs)
    }
    connect(): Effect.Effect<void, ConnectError> {
        return connectClient(this.#lifecycleHost)
    }
    waitForClose(): Effect.Effect<void, ConnectionFailure> {
        return Deferred.await(this.#state.terminal)
    }
    /**
     * Shut down once. A positive drainMs first stops event intake and lets running work finish until that deadline, while
     * the state and REST admission stay as they were
     */
    shutdown(drainMs = 0): Effect.Effect<void> {
        return shutdownClient(this.#lifecycleHost, drainMs)
    }
    /** Set the default shutdown drain budget applied when run() exits */
    setDefaultShutdownDrainMs(drainMs: number): void {
        this.#defaultShutdownDrainMs = drainMs
    }
    run(): Effect.Effect<void, ConnectError> {
        return runClient(this.#lifecycleHost)
    }
}

/** Configure the default run() shutdown drain budget for a created client without changing its public shape */
export function setClientDefaultShutdownDrainMs(client: unknown, drainMs: number): void {
    const services = clientServices(client)
    if (services instanceof ClientOwner) services.setDefaultShutdownDrainMs(drainMs)
}

export function makeClient<F extends MessageFields | undefined = undefined>(
    options: unknown,
    scope: Scope.Scope,
    native = false,
): Effect.Effect<ClientOwner<SelectedMessage<F>>, ConfigurationError> {
    const clock = takeCreationClock(options)
    const create = prepareClientCreation<F>({ raw: options, scope, native, clock }).pipe(
        Effect.map(
            ({ configuration, failures, logical, identifyGate, limits }) =>
                new ClientOwner(configuration, scope, failures, logical, identifyGate, limits, configuration.transport),
        ),
    )
    return clock === undefined ? create : create.pipe(Effect.provideService(Clock.Clock, clock))
}
