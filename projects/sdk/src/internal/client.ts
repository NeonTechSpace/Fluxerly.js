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
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import type * as Fiber from "effect/Fiber"
import type * as Redacted from "effect/Redacted"
import type * as Scope from "effect/Scope"
import type { BotApplicationOperation } from "#sdk/application"
import type {
    Attachment,
    AttachmentDownloadFailure,
    AttachmentDownloadOptions,
    AttachmentRefreshFailure,
    RefreshedAttachmentUrl,
} from "#sdk/attachments"
import type { MessageBuilder } from "#sdk/builders"
import type { ChannelOperation } from "#sdk/channels"
import type {
    AuditedRequestOptions,
    CacheEntriesOptions,
    CachedResources,
    CacheKind,
    ClientDiagnostics,
    ConnectionState,
    RequestOptions,
} from "#sdk/client"
import { ClientClosedError, type ConfigurationError, type ConnectError, type ConnectionFailure } from "#sdk/errors"
import type { GatewaySendFailure } from "#sdk/gateway"
import type { GuildOperation, MemberReference, RoleReference } from "#sdk/guilds"
import { InputValidationFailure } from "#sdk/input-validation"
import { MessageError, type MessageOperationFailure } from "#sdk/message-errors"
import type { MessageSearchContext, MessageSearchQuery } from "#sdk/message-search"
import type {
    EditMessageInput,
    ForwardMessageInput,
    Message,
    MessageCore,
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
import type { UserOperation } from "#sdk/users"
import type { VoiceFailure, VoiceJoinInput, VoiceStateUpdateInput } from "#sdk/voice"
import type { WebhookOperation } from "#sdk/webhooks"
import type { BotApplicationRequest } from "./application.js"
import type { MessageCache } from "./cache.js"
import { CacheChangeHub } from "./cache-changes.js"
import type { ChannelCache } from "./channel-cache.js"
import type { ChannelRequest } from "./channels.js"
import type { MessageCollector } from "./collector.js"
import type { Configuration } from "./configuration.js"
import type { CountOwner } from "./counts.js"
import { inputId } from "./decode/primitives.js"
import { validateVoiceJoin, validateVoiceLeave, validateVoiceStateUpdate } from "./decode/voice.js"
import { suspendInput } from "./defects.js"
import { EventBus } from "./events.js"
import type { FailureReporter } from "./failures.js"
import { GatewayRequestBudget } from "./gateway-requests.js"
import type { GuildCache, ResourceKind } from "./guild-cache.js"
import { guildDeleteOwnMessages, guildLeave, ownDeletionOptions } from "./guild-lifecycle.js"
import { memberSelf, type GuildRequest } from "./guilds.js"
import type { InstanceResolver } from "./instance.js"
import type { ClientLogger } from "./logging.js"
import type { LogicalScheduler } from "./logical-scheduler.js"
import type { MemberChunkOwner } from "./member-chunks.js"
import { replyInput } from "./message.js"
import type { PresenceOwner } from "./presence.js"
import type { ReactionCollector } from "./reaction-collector.js"
import type { AttachmentDownloadSource, RestOwner } from "./rest.js"
import { closedBeforeSend } from "./rest/closed.js"
import type { ScheduledTasks } from "./scheduled-tasks.js"
import { defaultTransport, type Transport } from "./transport/index.js"
import type { UserCache } from "./user-cache.js"
import { userFetch, type UserRequest } from "./users.js"
import type { WebhookRequest } from "./webhooks.js"
import { buildClientDiagnostics, clearClientCache, deleteClientCacheEntry, readCacheEntries } from "./client/caches.js"
import { BotIdentity } from "./client/identity.js"
import { connectClient, runClient, shutdownClient, type LifecycleHost } from "./client/lifecycle.js"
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
    /** Client-wide cache change notifications, shared by every cache this client owns */
    readonly cacheChanges = new CacheChangeHub()
    readonly #identity = new BotIdentity()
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
        this.instance = wired.instance
        this.rest = wired.rest
        this.#state = wired.state
        this.#sharding = wired.sharding
        this.#operations = wired.operations
        this.#lifecycleHost = wired.lifecycleHost
    }

    setPresence(input: PresenceInput) {
        return ops.setPresenceOperation(this.#operations, input)
    }
    setPresenceMembers(guildId: string, memberIds: readonly string[]) {
        return ops.setPresenceMembersOperation(this.#operations, guildId, memberIds)
    }
    trackMessageCollector(collector: MessageCollector<M>) {
        this.#messageCollectors.add(collector)
        // A collector that ends while the client closes stays until shutdown has collected its cleanup outcome
        return () => void (this.#state.closingOrClosed() || this.#messageCollectors.delete(collector))
    }
    trackReactionCollector(collector: ReactionCollector) {
        this.#reactionCollectors.add(collector)
        return () => void (this.#state.closingOrClosed() || this.#reactionCollectors.delete(collector))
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
    /** The bot account ID for command mention prefixes, kept for the client lifetime */
    selfUserId(): Effect.Effect<string | undefined> {
        return this.#identity.resolveSelfUserId({
            logical: this.logical,
            logging: this.logging,
            fetchSelf: () => this.user("users.fetchSelf", () => userFetch("@me")),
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
    /** Request joining a community voice channel by sending opcode 4 on the community's owning shard */
    voiceJoin(input: VoiceJoinInput, options?: unknown): Effect.Effect<void, VoiceFailure> {
        return ops.sendVoiceState(this.#operations, "voice.join", () => validateVoiceJoin(input), options)
    }
    /** Request leaving voice in a community by sending opcode 4 with channel_id null on the owning shard */
    voiceLeave(guildId: string, options?: unknown): Effect.Effect<void, VoiceFailure> {
        return ops.sendVoiceState(this.#operations, "voice.leave", () => validateVoiceLeave(guildId), options)
    }
    /** Request updating, moving or disconnecting the bot's voice state on the community's owning shard */
    voiceUpdateState(input: VoiceStateUpdateInput, options?: unknown): Effect.Effect<void, VoiceFailure> {
        return ops.sendVoiceState(this.#operations, "voice.updateState", () => validateVoiceStateUpdate(input), options)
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
    leaveGuild(guildId: string, options?: RequestOptions) {
        return this.guild("guilds.leave", () => guildLeave(guildId), options).pipe(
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

    countGuilds(timeoutMs: number): Effect.Effect<number, ConnectionFailure> {
        return this.#sharding.countGuilds(timeoutMs)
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
    run(): Effect.Effect<void, ConnectError> {
        return runClient(this.#lifecycleHost)
    }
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
