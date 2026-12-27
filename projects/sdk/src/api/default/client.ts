/// <reference lib="esnext.disposable" preserve="true" />
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Scope from "effect/Scope"
import { ResultAsync } from "neverthrow"
import { causeReasons, defectReason, suspendInput } from "#sdk/internal/defects"
import { shutdownDrainMs } from "#sdk/internal/client/drain"
import { scheduleTiming } from "#sdk/internal/scheduled-tasks"
import { promiseHook, sharedReportQueue, throwIfErr } from "#sdk/internal/failures"
import {
    CallbackRun,
    fiberRejectionScope,
    inRejectionScope,
    releaseAwaitingCollector,
    withoutRejectionScope,
} from "#sdk/internal/rejection-scope"
import { registerClientOwner } from "#sdk/internal/client-registry"
import type {
    ClientDiagnostics,
    ClientState,
    ClientOptions,
    ConnectionState,
    OnReactionAddOptions,
    OperationOptions,
    ScheduleOptions,
    ShutdownOptions,
} from "#sdk/client"
import {
    CancelledError,
    ClientClosedError,
    ConfigurationError,
    SdkDefect,
    type ConnectError,
    type ConnectionFailure,
} from "#sdk/errors"
import { makeClient } from "#sdk/internal/client"
import {
    defaultMiddleware,
    defaultPartitionReady,
    type EventDeliverySource,
    type EventSource,
    waitForEvent,
} from "#sdk/internal/events"
import { type EventWaitFailure } from "#sdk/message-errors"
import type { Message, MessageCore, MessageFields, SelectedMessage } from "#sdk/messages"
import type { EventContext, EventEntry, EventMap, EventName, EventSubscribeOptions } from "#sdk/events"
import type { MessageReaction } from "#sdk/reactions"
import {
    type Subscription,
    type EventSubscription,
    type EventSubscriptionWithContext,
    type EventHandlerOptions,
    type EventMiddleware,
    type MiddlewareRegistration,
    type StateObserver,
    type EventWaitOptions,
} from "./events.js"
import { type Attachments } from "./attachments.js"
import { type Messages } from "./messages.js"
import { type AuditLogs } from "./audit-logs.js"
import { type Invites } from "./invites.js"
import { type Emojis } from "./emojis.js"
import { type Stickers } from "./stickers.js"
import { type Soundboard } from "./soundboard.js"
import { type Discovery } from "./discovery.js"
import { type Guilds } from "./guilds.js"
import { type Channels } from "./channels.js"
import { type Threads } from "./threads.js"
import { type Members } from "./members.js"
import { type PermissionHelpers } from "./permissions.js"
import { type Roles } from "./roles.js"
import { type Webhooks } from "./webhooks.js"
import { type ClientCache } from "./cache.js"
import { type RestRequests } from "./rest.js"
import { type GatewayCommands } from "./gateway.js"
import { type Stages } from "./stages.js"
import { type Voice } from "./voice.js"
import { type ClientLogging } from "./logging.js"
import { type Instance } from "./instance.js"
import { bindDefault, defaultContext } from "#sdk/internal/binding/default"
import { runShutdown } from "#sdk/internal/binding/execute"
import { expandReactionBatch, localValue, parseOnReactionAddOptions } from "#sdk/internal/binding/shared"
import { type Presence } from "./presence.js"
import { type CurrentBotApplication } from "./application.js"
import { type Gifts } from "./gifts.js"
import { type Users } from "./users.js"
import { type DirectMessages } from "./direct-messages.js"

/**
 * Use a bot client for messages, community resources, HTTP requests and gateway events.
 * Call methods directly.
 * Network and other I/O operations start immediately and return ResultAsync. Await it to receive Ok or Err.
 * If isErr() is true, read error.
 * Otherwise, read value, or call orThrow to get the value and throw the error instead.
 * Expected failures are Err values, and an Err returned from a handler is reported like a thrown error.
 * Local registration and cache lookups return their values directly. Invalid registration arguments throw ConfigurationError, and an invalid ID or message target in a cache lookup throws that resource's input error, such as GuildOperationError.
 * Subscriptions and collectors registered after shutdown began, such as from a handler still running, return already-closed handles.
 * Middleware registration on a closing client throws ClientClosedError.
 * Unexpected SDK or cleanup failures reject with SdkDefect.
 * Use run for a connection lifetime controlled by its signal.
 * Alternatively, connect for startup, waitForClose for terminal failure, and shutdown for final cleanup.
 * Call shutdown in a finally block, or use `await using` on Node.js 24 and newer
 *
 * @remarks
 * A malformed options.signal returns ConfigurationError for signal before work starts.
 * A valid aborted signal returns CancelledError.
 * Cleanup failure stops retries and preserves safe details of an accompanying failure or cancellation.
 * Shared REST success JSON is limited to 16 MiB before parsing, not total memory.
 * Upload-plan and completion responses have a separate 1 MiB limit
 *
 * Confirmed HTTP 429 responses with a valid retry delay pause all of this client's API routes when
 * X-RateLimit-Global is true, X-RateLimit-Scope is global, or the bounded JSON body has global: true.
 * A valid global assertion wins over conflicting local metadata. Malformed scope values are ignored.
 * A global header with a valid Retry-After starts the pause before body inspection, including when
 * the body is missing, malformed, oversized or too slow. Body inspection stays bounded to 8 KiB and 100 ms before awaited cleanup.
 * Without global metadata, an identified route limit pauses only its rate-limit group. A 429 that identifies no limiter pauses all API routes on this client, and repeated unidentified limits can lengthen the pause.
 * A 429 with the code RESOURCE_LOCKED means that another change holds the same item, such as one message or channel, so only that request waits and is sent again.
 * Without a usable delay, the rejection fails instead of guessing how long to wait.
 * Waits remain within each call's original deadline. Cancelling a queued call removes only that call, not the shared pause.
 * A call whose known pause outlasts its deadline fails at once with reason rateLimit and the remaining wait as retryAfterMs instead of waiting.
 * Clients under one supervisor share pauses Fluxer declares global. Other clients do not coordinate these waits unless a shared rest.rateLimitCoordinator is configured, and an unidentified limit pauses only its own client.
 * Attachment downloads do not wait for API rate limits.
 * Writes retry only confirmed rate-limit rejection, never an uncertain outcome
 *
 * Valid X-RateLimit-Bucket metadata tells the client which requests share a rate limit, without application configuration.
 * For known Fluxer routes, requests remain grouped by their channel, community, user, webhook or invite resource.
 * Unknown routes reporting the same bucket identifier share one rate-limit group within this client.
 * Initial requests can still receive 429 before the server's grouping is learned.
 * Each client tracks at most 2,048 route aliases and 2,048 rate-limit groups. Unused aliases expire after five minutes unless a pause is still active.
 * An older response cannot replace a newer grouping or lift a rate-limit pause early. Regrouping preserves an existing pause until it expires.
 * When tracking is full, the client discards groups without active pauses first. If active pauses fill capacity or a request cannot be grouped safely,
 * the client waits rather than ignoring a known limit. Closing the client clears this temporary tracking data
 *
 * Each gateway connection accepts complete uncompressed text messages up to 100 MiB (104,857,600 bytes), including fragments combined.
 * The transport enforces this fixed receive ceiling before UTF-8 decoding and JSON parsing. It preserves the previous transport default.
 * This is not a Fluxer server-to-client maximum, an outbound command limit, a subscription budget or a JavaScript heap bound.
 * Larger messages fail with ConnectionError, phase gateway, reason protocol and status 1009. Invalid UTF-8 uses status 1007.
 * Neither failure retries automatically.
 * A failed standalone connect waits for cleanup and allows another explicit connect.
 * A failed managed run or established connection ends the client lifetime.
 * Use waitForClose to observe later failures
 *
 * @category Client and lifecycle
 */
export interface Client<out M extends MessageCore = Message> extends ClientState, AsyncDisposable {
    /**
     * Find this client's instance endpoints and get pure asset and link URL helpers for that instance
     */
    readonly instance: Instance
    /**
     * Search the public community directory and manage listings, without joining communities or finding instance endpoints
     */
    readonly discovery: Discovery
    /**
     * Set bot status or select member presence updates, restored after gateway reconnects but not stored across process restarts
     */
    readonly presence: Presence
    /**
     * Read documented fields for the authenticated bot's application, or public OAuth2 application metadata with fetchPublic, without exposing bot tokens or management operations
     */
    readonly application: CurrentBotApplication
    /**
     * Inspect gift code metadata without redeeming or caching gift codes
     */
    readonly gifts: Gifts
    /**
     * Fetch public account data or look up an account in the optional local cache
     */
    readonly users: Users
    /**
     * Open and manage one-to-one or group conversations, or send a direct message.
     * Use messages for other content operations once the channel IDs are known
     */
    readonly directMessages: DirectMessages<M>
    /**
     * Manage webhooks with the bot's permissions. Read and list methods return metadata without tokens, while webhooks.create and webhooks.fetchCredentials return redacted token credentials
     */
    readonly webhooks: Webhooks
    /**
     * Manage community roles or look up roles in an explicitly enabled local cache
     */
    readonly roles: Roles
    /**
     * Calculate permission flags locally or from fresh resource reads, without caching decisions
     */
    readonly permissions: PermissionHelpers
    /**
     * Read community data and memberships, or use the optional local community cache
     */
    readonly guilds: Guilds
    /**
     * Inspect, create, list and revoke invite codes, without using them to join or retaining codes
     */
    readonly invites: Invites
    /**
     * Read filtered audit pages or bounded entry scans, without retaining an audit cache
     */
    readonly auditLogs: AuditLogs
    /**
     * Manage custom emoji and optionally look up their cached metadata
     */
    readonly emojis: Emojis
    /**
     * Manage custom stickers and optionally look up their cached metadata
     */
    readonly stickers: Stickers
    /**
     * Manage a community's soundboard sounds and play them in the bot's voice channel, where the instance has its soundboard on
     */
    readonly soundboard: Soundboard
    /**
     * Read or change community channels and optionally look up cached channel data
     */
    readonly channels: Channels
    /**
     * Create threads and forum posts, change, list and search threads, and manage thread members
     */
    readonly threads: Threads<M>
    /**
     * Read, moderate and ban community members and change their assigned roles
     */
    readonly members: Members
    /**
     * Refresh signed attachment URLs explicitly or download from this instance's discovered media path with byte limits
     */
    readonly attachments: Attachments
    /**
     * Read, send, edit and delete messages, use the optional message cache, or collect future messages and reactions
     */
    readonly messages: Messages<M>
    /**
     * Enumerate or release locally cached data.
     * Caching is disabled unless enabled in ClientOptions.cache
     */
    readonly cache: ClientCache<M>
    /**
     * Send requests to Fluxer API routes without an SDK method, through this client's shared request scheduling
     */
    readonly rest: RestRequests
    /**
     * Read live gateway guidance with fetchBot, send typed forum unread or community subscription commands with requestForumUnreads and updateSubscriptions, or send custom gateway commands on this client's ready shards
     */
    readonly gateway: GatewayCommands
    /**
     * Send typed gateway voice signaling commands, await voice server grants, read cached voice states and RTC regions, or manage guild voice states over REST, without opening a media connection
     */
    readonly voice: Voice
    /**
     * Create, read, update and end stage instances in community stage channels
     */
    readonly stages: Stages
    /**
     * Change the log level and per-category levels while the client runs
     */
    readonly logging: ClientLogging
    /**
     * Register a handler for future events of one type, before or after connecting the client.
     * Use the returned Subscription to close it and observe waitForClose.
     * No history is replayed and HTTP operations do not create events locally.
     * Bulk deletion events do not also call messageDelete handlers.
     * Enabled cache updates happen before handlers and do not depend on a subscription succeeding, including its overflow
     *
     * Handlers run one at a time by default, except messageCreate handlers and partitioned handlers, which run up to eight at a time as runBot does.
     * A slow messageCreate callback therefore does not stall later messages, but callbacks can finish out of order.
     * Pass concurrency 1 or a partition such as "channel" to keep related messages in order.
     * Without a partition, increasing concurrency keeps receive-order starts but allows out-of-order completion. A
     * partition keeps receive order within each key, while a later event for another key may start first.
     * Each subscription has its own ordering and queue, with no ordering across event types and no exactly-once delivery.
     * Default pending limits are 256 payloads or 4 MiB of full source JSON, not total process memory.
     * A bulk payload counts once, including all its bytes.
     * A full queue drops its oldest waiting events by default, logs a Warn record and counts the drop, and the
     * subscription keeps running. With a partition, it drops from the longest backlog or the arriving event instead, as
     * the overflow option describes. An event larger than maxPendingBytes that has to wait is itself dropped.
     * Choose overflow stop to close only this subscription instead, observable through the returned handle
     *
     * A failed handler is isolated and not retried.
     * A default API handler fails when it throws, rejects, or returns or resolves an Err result, and a native handler fails when its Effect fails.
     * Its original failure, with the event name, subscription ID and message IDs, goes to this subscription's onError, else the client-level onError, else an Error log record with the full message, stack and cause chain.
     * Observe the subscription's outcome as well as the client's run or waitForClose outcome.
     * Registration misuse, such as an unknown event name, fails with a suggested correction
     *
     * Each invocation also receives an EventContext with the receiving shard, its session epoch, its receipt, the received
     * frame size and, for an event that changes or removes a cached entity, the previous snapshot of the enabled cache.
     * Event middleware registered with use runs around every handler invocation, including those of subscriptions registered earlier
     *
     * @remarks
     * The handler receives the event payload, a signal requesting cancellation on close or shutdown, and the EventContext.
     * Return or await asynchronous handler work. Other return values are ignored.
     * The SDK cannot stop promises that ignore the signal or manage work the handler did not return.
     * Registration returns the Subscription synchronously.
     * Invalid arguments throw ConfigurationError, and unexpected failures throw SdkDefect.
     * Registration after shutdown began, such as from a handler still running during shutdown, is not misuse: It returns
     * an already-closed Subscription whose handler never runs and whose waitForClose succeeds, and writes a Warn log
     * record with code events.registeredAfterShutdown
     *
     * @example
     * ```ts
     * import { describeError, type Client, type Message } from "@neontechspace/fluxerly"
     * export function debugHandlerExample(
     *     client: Client,
     *     handle: (message: Message) => Promise<void>,
     *     inspectFailure: (text: string) => void,
     * ) {
     *     return client.on("messageCreate", (event) => handle(event), {
     *         // The report holds the original error and the message IDs. The SDK adds no message content, but the error can hold some
     *         onError: (report) => inspectFailure(`${report.describe()}\n${describeError(report.error)}`),
     *     })
     * }
     * ```
     */
    on<K extends EventName>(
        event: K,
        handler: (event: EventMap<M>[K], signal: AbortSignal, context: EventContext<K, M>) => unknown,
        options?: EventHandlerOptions<EventMap<M>[K]>,
    ): Subscription
    /**
     * Register one handler for future events of several types on a single shared queue and ordering boundary, before or after connecting the client.
     * Use the returned Subscription to close all listed event listeners atomically and observe waitForClose.
     * Each listed event counts as subscribed for automatic gateway filtering, no history is replayed and HTTP operations do not create events locally.
     * Enabled cache updates happen before the handler runs and do not depend on the subscription succeeding, including its overflow
     *
     * Every event in the list enters the same bounded queue in arrival order.
     * With a partition, events of different types that share a partition key run strictly one at a time in arrival order, while events for other keys can run side by side up to concurrency.
     * A partition function receives the same frozen `{ event, payload }` entry as the handler, while `"guild"` and `"channel"` read each event's own community or channel ID.
     * Handlers run one at a time by default, except when `partition` is set or `events` includes `messageCreate`, which default to concurrency 8.
     * Default pending limits are 256 payloads or 4 MiB of full source JSON across the shared queue, with overflow dropOldest by default
     *
     * A failed handler is isolated and not retried.
     * Its original failure, with the arriving event's name, subscription ID and message IDs, goes to this subscription's onError, else the client-level onError, else an Error log record.
     * Registration misuse, such as an empty array, a duplicate event name or an unknown event name, fails with ConfigurationError
     *
     * Each invocation also receives an EventContext with the receiving shard, its session epoch, its receipt, the received frame size and, for an event that changes or removes a cached entity, the previous snapshot of the enabled cache.
     * Event middleware registered with use runs around every handler invocation with the arriving event's own name and payload
     *
     * @remarks
     * The handler receives the frozen `{ event, payload }` entry, a signal requesting cancellation on close or shutdown, and the EventContext.
     * Return or await asynchronous handler work. Other return values are ignored.
     * The SDK cannot stop promises that ignore the signal or manage work the handler did not return.
     * Registration returns the Subscription synchronously.
     * Invalid arguments throw ConfigurationError, and unexpected failures throw SdkDefect.
     * Registration after shutdown began, such as from a handler still running during shutdown, is not misuse: It returns
     * an already-closed Subscription whose handler never runs and whose waitForClose succeeds, and writes a Warn log
     * record with code events.registeredAfterShutdown
     *
     * @example
     * ```ts
     * import type { Client } from "@neontechspace/fluxerly"
     * export function reactionRoleListener(client: Client, roleId: string) {
     *     return client.onMany(
     *         ["messageReactionAdd", "messageReactionRemove"],
     *         ({ event, payload }, signal) => {
     *             if (!payload.guildId) return
     *             const member = { guildId: payload.guildId, userId: payload.userId }
     *             return event === "messageReactionAdd"
     *                 ? client.members.addRole(member, roleId, { signal })
     *                 : client.members.removeRole(member, roleId, { signal })
     *         },
     *         { partition: ({ payload }) => payload.userId },
     *     )
     * }
     * ```
     */
    onMany<const K extends EventName>(
        events: readonly [K, ...K[]],
        handler: (entry: EventEntry<K, M>, signal: AbortSignal, context: EventContext<K, M>) => unknown,
        options?: EventHandlerOptions<EventEntry<K, M>>,
    ): Subscription
    /**
     * Add event middleware that runs around every later on handler invocation, for every event and subscription, including
     * subscriptions registered before it, command routers and runBot handlers.
     * Middleware runs in registration order, the first registered outermost, and each invocation keeps the middleware registered when it started.
     * It receives the invocation's event name, payload, EventContext and subscription ID, and a next step that runs the rest of the chain and the handler.
     * Not calling next skips the handler for that invocation. Calling next again returns the same completion without running the handler twice,
     * and calling it after the middleware finished reports a ConfigurationError instead of running the handler.
     * The handler slot stays occupied until the middleware and any next it started have finished.
     * The next step completes whether or not the rest of the chain failed and never fails itself, so a handler failure is always reported.
     * A failing middleware is reported like a failed handler, with the event name, subscription ID and message IDs, to the subscription's onError, else the client-level onError, else an Error log record.
     * Middleware does not run for subscribe, waitFor, message collectors or reaction collectors.
     * Registration misuse, such as a middleware that is not a function, fails like other registration misuse
     *
     * @remarks
     * The middleware receives the invocation, a next function returning a promise and the handler's cancellation signal.
     * Registration returns synchronously. The returned registration's close stops applying the middleware to later invocations.
     * A middleware that is not a function throws ConfigurationError, a closing or closed client throws ClientClosedError, and unexpected failures throw SdkDefect
     *
     * @example
     * ```ts
     * import type { Client } from "@neontechspace/fluxerly"
     * export function timingMiddlewareExample(client: Client, record: (event: string, durationMs: number) => void) {
     *     return client.use(async (invocation, next) => {
     *         const startedAt = performance.now()
     *         await next()
     *         record(invocation.event, performance.now() - startedAt)
     *     })
     * }
     * ```
     */
    use(middleware: EventMiddleware<M>): MiddlewareRegistration
    /**
     * Run a task later, once or repeatedly, as part of this client's lifetime instead of an event handler or command.
     * Scheduling returns at once, so a handler or command that schedules a task finishes without waiting for it and does
     * not hold its slot. Without options the task runs once as soon as possible, which suits background work started in
     * runBot setup. The delay and interval follow the Clock of the client's other timers, and the interval counts from the
     * end of each run, so runs never overlap
     *
     * A failed run is reported with its original error to the client-level onError, else an Error log record with code
     * lifecycle.taskFailed. A repeating task keeps its schedule after a failed run, so a passing problem such as a network
     * error does not end it, and a lasting one is reported at every run
     *
     * Shutdown cancels the runs that have not started. A draining shutdown, such as a stop requested from runBot, starts no
     * new run and lets runs in progress finish within its drainMs, and then shutdown cancels what is left.
     * One lifecycle.tasksCancelled Info record counts the tasks that shutdown ended with a run waiting or in progress.
     * Tasks are kept in memory only, so a restart forgets them.
     * Scheduling after shutdown began, including during a drain, is refused with ClientClosedError, and invalid options
     * are misuse with ConfigurationError
     *
     * @remarks
     * The task receives a signal that aborts when shutdown cancels its run. Return or await its asynchronous work: A throw,
     * a rejection, or a returned or resolved Err result fails the run. The SDK cannot stop a promise that ignores the signal.
     * Returns the task's handle synchronously. A task that is not a function and invalid options throw ConfigurationError,
     * scheduling after shutdown began throws ClientClosedError, and an option getter that throws causes SdkDefect.
     * A waiting task keeps Node.js running until it ends or closes, or the client shuts down
     *
     * @example
     * ```ts
     * import type { Client } from "@neontechspace/fluxerly"
     * export function hourlyStatusExample(client: Client, channelId: string) {
     *     return client.schedule((signal) => client.messages.send(channelId, "Still running", { signal }), {
     *         intervalMs: 3_600_000,
     *     })
     * }
     * ```
     */
    schedule(task: (signal: AbortSignal) => unknown, options?: ScheduleOptions): ScheduledTask
    /**
     * Receive future events of one type in receive order through a bounded buffer.
     * No history is replayed and bulk events are not split into individual events.
     * Enabled cache changes happen before delivery and remain independent of this subscription and its overflow.
     * Overflow fails this subscription rather than silently dropping events.
     * Set `includeContext: true` to receive `{ payload, context }` pairs carrying shard, receipt, received bytes and previous cached snapshots.
     * Options govern the source buffer and delivery envelope only
     *
     * @remarks
     * Returns a subscription synchronously.
     * Call next for each item and close when finished, or use `await using` on Node.js 24 and newer.
     * Invalid arguments throw ConfigurationError, and unexpected failures throw SdkDefect.
     * Registration after shutdown began is not misuse: It returns an already-closed subscription whose next returns
     * Ok(null) and whose waitForClose succeeds, and writes a Warn log record with code events.registeredAfterShutdown
     */
    subscribe<K extends EventName>(
        event: K,
        options: EventSubscribeOptions & { readonly includeContext: true },
    ): EventSubscriptionWithContext<K, M>
    /**
     * Receive future events of one type in receive order through a bounded buffer.
     * No history is replayed and bulk events are not split into individual events.
     * Enabled cache changes happen before delivery and remain independent of this subscription and its overflow.
     * Overflow fails this subscription rather than silently dropping events.
     * Set `includeContext: true` to receive `{ payload, context }` pairs carrying shard, receipt, received bytes and previous cached snapshots.
     * Options govern the source buffer and delivery envelope only
     *
     * @remarks
     * Returns a subscription synchronously.
     * Call next for each item and close when finished, or use `await using` on Node.js 24 and newer.
     * Invalid arguments throw ConfigurationError, and unexpected failures throw SdkDefect.
     * Registration after shutdown began is not misuse: It returns an already-closed subscription whose next returns
     * Ok(null) and whose waitForClose succeeds, and writes a Warn log record with code events.registeredAfterShutdown
     */
    subscribe<K extends EventName>(event: K, options?: EventSubscribeOptions): EventSubscription<K, M>
    /**
     * Wait for the first future event of one type that passes the supplied synchronous filter.
     * Observation starts without connecting the client, reading history or cache, or making a remote request
     *
     * The default timeout is 30,000 ms from registration.
     * A timeout, a throwing filter or a non-boolean filter result fails with EventWaitError.
     * A thrown value is kept as the error's cause and can contain application data, while a non-boolean result is not kept.
     * Buffer limits match subscribe.
     * Reconnection can miss events and does not reset the deadline.
     * Overflow, invalid configuration and client closure remain distinct failures
     *
     * Completion or cancellation releases the queue, filter, timer and subscription without shutting down the client.
     * This returns an event, not a registration handle.
     * Use subscribe, a scoped on subscription or a collector to confirm registration before triggering an action
     *
     * @remarks
     * Observation starts when called.
     * Abort returns CancelledError after subscription cleanup.
     * Unexpected SDK or cleanup failures reject with SdkDefect
     *
     * @example
     * ```ts
     * import type { Client } from "@neontechspace/fluxerly"
     * export function eventWaitExample(client: Client, channelId: string, userId: string) {
     *     return client.waitFor("typingStart", {
     *         filter: event => event.channelId === channelId && event.userId === userId,
     *         timeoutMs: 10_000,
     *     })
     * }
     * ```
     */
    waitFor<K extends EventName>(
        event: K,
        options?: EventWaitOptions<K, M>,
    ): ResultAsync<EventMap<M>[K], EventWaitFailure | CancelledError | ConfigurationError>
    /**
     * Read a frozen local report of active work, queues and cache occupancy.
     * No request, telemetry or persistent record is created.
     * The report excludes tokens, raw request paths, resource IDs and payloads. A rate-limit hold may name a method and route template with IDs replaced, such as "POST /channels/:id/messages".
     * Counts cover only this client's assigned shards and local work.
     * The events.accepting flag turns false at the start of a drain, even while the gateway stays Connected.
     * Event counts include open sources, message and reaction collectors and executing subscription handlers, not an enforced client-wide admission quota.
     * Accounted cache and queue bytes are not heap memory, process memory or remote storage.
     * After closure, configured limits remain visible and retained counts show cleanup progress.
     * These values do not prove remote completeness or gateway readiness.
     * This runs immediately and takes no signal
     */
    diagnostics(): ClientDiagnostics
    /**
     * Connect the gateway and complete when every shard assigned to this client has authenticated and received READY.
     * This does not wait for GUILD_CREATE, a full community roster or all resources to load.
     * Use connect when startup must finish separately from the client's lifetime.
     * After success, the connection and automatic recovery continue until shutdown or permanent failure, and waitForClose observes that later outcome
     *
     * The call controls startup only, using the client's connection settings.
     * Cancellation or an expected failure before initial readiness waits for shard cleanup and leaves the client Disconnected, so connect can be tried again.
     * An already-connected client not managed by run succeeds without opening another socket.
     * A competing call fails with ClientBusyError without disturbing active work, and closing clients fail with ClientClosedError.
     * After initial readiness, permanent failure of a required shard in a multi-shard plan closes the client.
     * The waitForClose method retains that failure as ShardConnectionError with shardId and failure
     *
     * @remarks
     * After success, the startup signal no longer affects the session.
     * Unexpected SDK or cleanup failures reject with SdkDefect
     */
    connect(options?: OperationOptions): ResultAsync<void, ConnectError | CancelledError | ConfigurationError>
    /**
     * Start and maintain a gateway connection for the client's whole lifetime, including transient recovery, until shutdown, permanent failure or cancellation.
     * Use run when one owner should control startup, lifetime observation and permanent cleanup together.
     * Once run is accepted, its end always leaves the client Closed after cleanup.
     * Success means normal shutdown, not merely reaching READY.
     * A permanent required-shard failure after readiness closes a multi-shard client with ShardConnectionError
     *
     * The run method requires a Disconnected client with no competing connection work.
     * A rejected or pre-cancelled call does not take over or close the client.
     * Expected connection, busy and closed failures use ConnectError
     *
     * @remarks
     * The returned ResultAsync stays pending while connected or recovering, and one AbortSignal controls the whole lifetime.
     * Cancellation returns CancelledError.
     * Unexpected SDK or cleanup failures reject with SdkDefect, including failures during cancellation cleanup
     *
     * @example
     * ```ts
     * import { createClient } from "@neontechspace/fluxerly"
     *
     * export async function runClient(token: string | undefined, signal: AbortSignal): Promise<void> {
     *     const client = createClient({ token })
     *     try {
     *         const result = await client.run({ signal })
     *         if (result.isErr() && result.error._tag !== "CancelledError") console.error(result.error.message)
     *     } finally {
     *         await client.shutdown()
     *     }
     * }
     * ```
     */
    run(options?: OperationOptions): ResultAsync<void, ConnectError | CancelledError | ConfigurationError>
    /**
     * Wait for this client's final shutdown or permanent connection failure, without starting or owning a connection.
     * Recovery keeps the wait pending.
     * An expected connect failure before initial readiness also leaves this wait pending, because the client can connect again.
     * Multiple or later waiters receive the same retained outcome.
     * Normal shutdown succeeds with no value, and a permanent connection failure fails with ConnectionFailure.
     * After initial readiness, required-shard failure in a multi-shard plan is retained as ShardConnectionError.
     * Cancelling this wait affects only this waiter, not the client or other waiters
     *
     * @remarks
     * Unexpected background or cleanup failures reject with SdkDefect
     */
    waitForClose(options?: OperationOptions): ResultAsync<void, ConnectionFailure | CancelledError | ConfigurationError>
    /**
     * Permanently close this client and wait for startup, recovery, sockets and request cleanup.
     * Shutdown stops credential use and releases cached references, presence intent and expiry timers.
     * Keeping the client or a failure report keeps the token string used to mask logs in memory.
     * Active handlers and message and reaction collector callbacks are cancelled.
     * Pass drainMs to first stop accepting events and let running handlers and REST requests finish for up to that many
     * milliseconds, as runBot does when asked to stop. See ShutdownOptions.
     * Readiness becomes false when event intake stops. With a session store, dispatches refused during the drain
     * remain eligible for replay on restart, subject to Fluxer's retention limits.
     * Events still waiting in a subscription's queue are discarded, with one events.discarded Info record for each
     * subscription that had any, and a drain records the events it refused in one events.refused Info record.
     * Both kinds are counted in diagnostics().counters.eventsDropped.closed.
     * Collector callback cleanup is awaited, so a collector callback that ignores cancellation can delay shutdown.
     * Repeated and concurrent calls share the shutdown outcome.
     * A pending connection call fails with ClientClosedError rather than cancellation.
     * Established sockets get up to 5,000 ms to close gracefully, then are terminated and their close events awaited.
     * Pending handshakes are terminated immediately, and forced termination can discard unsent data.
     * Cleanup cannot be abandoned, and this method never exits the application or undoes remote writes.
     * Create a new client to connect again.
     * A failed cleanup step, such as a socket close that throws or an event handler or collector callback whose cancellation cleanup fails, is also logged at Error in the lifecycle category and counted in diagnostics().counters.cleanupFailures
     *
     * @remarks
     * Handlers and callbacks receive cancellation through their signal, and returned collector callback promises are awaited.
     * A collector callback may await this shutdown of its own client, and shutdown then does not wait for that callback.
     * Application reporter promises are not awaited.
     * No signal is accepted.
     * Invalid options throw ConfigurationError before shutdown starts.
     * Success is Ok(undefined) after cleanup.
     * Unexpected SDK or cleanup failures reject with SdkDefect, whose reasons keep every interruption and fault value
     *
     * @example
     * ```ts
     * import type { Client } from "@neontechspace/fluxerly"
     * export function stopGracefully(client: Client) {
     *     // Let running handlers finish their replies for up to 10 seconds
     *     return client.shutdown({ drainMs: 10_000 })
     * }
     * ```
     */
    shutdown(options?: ShutdownOptions): ResultAsync<void, never>
    /**
     * Shut down this client and wait for cleanup, as `await using` does on Node.js 24 and newer.
     * Unexpected cleanup failures reject with SdkDefect, as shutdown does
     */
    [Symbol.asyncDispose](): Promise<void>
    /**
     * Receive the current connection state, then later state updates.
     * While a subscriber is busy, only the newest pending state is kept.
     * Slow subscribers can miss intermediate states without delaying recovery.
     * Ending the subscription drops pending delivery without stopping the client.
     * Use waitForClose, not state changes, to observe the client's terminal failure
     *
     * @remarks
     * The listener runs asynchronously, one call at a time per subscriber, awaiting a returned promise.
     * A listener that throws, rejects or returns an Err result goes to the client-level onError as an observer failure, or is logged at Error, and does not close the client.
     * The returned observer's close ends delivery, but cannot cancel listener code already running.
     * A listener that is not a function throws ConfigurationError
     */
    observeState(listener: (state: ConnectionState) => unknown): StateObserver
}

/**
 * A task started with client.schedule. It ends by itself after its only run, or when the client shuts down.
 * Use `using` to cancel later runs when the enclosing block ends
 *
 * @category Client and lifecycle
 */
export interface ScheduledTask {
    /**
     * Cancel every later run. A run in progress continues, and a draining shutdown still waits for it.
     * The task can close itself from its own run. Repeated calls do nothing
     */
    close(): void
    /** Cancel later runs, as `using` does at the end of a block */
    [Symbol.dispose](): void
}

/**
 * Create a bot client from a token, initially Disconnected
 *
 * Use `run` or `connect` to receive gateway events. HTTP requests work without connecting.
 * Always finish with `shutdown` unless an accepted `run` already manages the client's full lifetime
 *
 * @remarks
 * **Creation and configuration**
 *
 * Creation validates configuration synchronously without authenticating the token or opening sockets.
 * No timers or process signal handlers are started.
 * Invalid options throw `ConfigurationError` without the rejected value.
 * An unsupported option key, such as a misspelled `logging`, throws with a hint naming the closest supported key.
 * A missing or blank token, such as an unset environment variable, throws `ConfigurationError` with a hint naming that likely cause.
 * Unexpected creation failures throw `SdkDefect`. An option getter that throws produces code `application.defect` with the thrown value as the cause
 *
 * **Instance and caching**
 *
 * Hosted Fluxer is selected by default.
 * For a self-hosted instance, pass its root and let the SDK discover API, gateway and URL endpoints when first needed.
 * HTTPS and WSS are required unless that explicit instance enables allowInsecure for HTTP and WS
 *
 * Caching is disabled by default.
 * Cache settings are copied and validated without calling retention policies or reporters.
 * Unknown cache or message-cache keys fail validation.
 * The messageFields option selects received message fields once for this client's lifetime
 *
 * **Connection and sharding**
 *
 * Gateway startup defaults to 30,000 ms, plus one second for each additional local shard when the SDK spaces Identify commands. With that default, the first Identify adds the 25 seconds Fluxer may take to start a session while its Identify queue is busy.
 * Automatic sharding first reads the shard count Fluxer recommends under a separate deadline of the same length.
 * Each assigned shard allows up to three startup attempts within that budget.
 * An explicit sharding plan fixes this client's assigned IDs for its lifetime, while automatic sharding and a client
 * without sharding settings may move to a larger plan when Fluxer asks for more shards.
 * Shard zero receives direct-message gateway traffic.
 * Request and cache limits still apply across the whole client, not separately to each shard
 *
 * @example
 * ```ts
 * import { createClient } from "@neontechspace/fluxerly"
 *
 * export function shardingExample(token: string) {
 *     return createClient({ token, sharding: { totalShards: 4, shardIds: [0, 2] } })
 * }
 * ```
 *
 * @category Client and lifecycle
 */
export function createClient<const F extends MessageFields | undefined = undefined>(
    options: ClientOptions<F>,
): Client<SelectedMessage<F>> {
    type M = SelectedMessage<F>
    const scope = Scope.makeUnsafe()
    const exit = Effect.runSyncExit(makeClient<F>(options, scope))
    if (Exit.isFailure(exit)) {
        if (Cause.hasDies(exit.cause)) throw new SdkDefect("createClient", causeReasons(exit.cause))
        const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail")
        if (failure?._tag === "Fail") {
            // The configuration error was created inside validation, so its stack starts at the caller's line instead
            Error.captureStackTrace(failure.error, createClient)
            throw failure.error
        }
        throw new SdkDefect("createClient", causeReasons(exit.cause))
    }
    const owner = exit.value
    const context = defaultContext(owner)
    const { execute } = context
    const subscription = (source: Pick<EventSource, "stop" | "closed" | "id">): Subscription => {
        const waitForClose = (options?: OperationOptions) =>
            execute(Deferred.await(source.closed), "subscription.waitForClose", options)
        return Object.freeze({
            id: source.id,
            close: () => source.stop(),
            waitForClose,
            [Symbol.asyncDispose]: async () => {
                source.stop()
                // The overflow outcome stays readable through waitForClose, so disposal only awaits cleanup
                await waitForClose()
            },
        })
    }
    // Registration misuse throws its ConfigurationError, as other local misuse does. A closing client is not misuse: The
    // event bus returns an already-closed source for it
    const register = <A, E>(effect: Effect.Effect<A, E>, operation: "on" | "onMany" | "subscribe"): A =>
        localValue(owner.logging.provide(effect), operation)
    /** An operation that settles only once this client has closed, which one of its own collector callbacks may await */
    const awaitsClosure = <A, E>(result: ResultAsync<A, E>): ResultAsync<A, E> =>
        new ResultAsync(releaseAwaitingCollector((async () => await result)(), owner, () => !owner.events.accepting))
    const shutdown = (options?: ShutdownOptions) => {
        let drainMs: number | ConfigurationError
        try {
            drainMs = shutdownDrainMs(options)
        } catch (error) {
            // A throwing option getter is an application fault, reported like other default-API input faults
            throw new SdkDefect("shutdown", [defectReason(error, "application")])
        }
        if (drainMs instanceof ConfigurationError) {
            Error.captureStackTrace(drainMs, shutdown)
            throw drainMs
        }
        return awaitsClosure(
            runShutdown(
                owner.logging.provide(owner.shutdown(drainMs).pipe(Effect.ensuring(Scope.close(scope, Exit.void)))),
            ),
        )
    }
    const schedule = (task: (signal: AbortSignal) => unknown, options?: ScheduleOptions): ScheduledTask => {
        if (typeof task !== "function") throw new ConfigurationError("task", "The scheduled task must be a function")
        let timing: ReturnType<typeof scheduleTiming>
        try {
            timing = scheduleTiming(options)
        } catch (error) {
            // A throwing option getter is an application fault, reported like other default-API input faults
            throw new SdkDefect("schedule", [defectReason(error, "application")])
        }
        if (timing instanceof ConfigurationError) {
            Error.captureStackTrace(timing, schedule)
            throw timing
        }
        // @effect-diagnostics-next-line unknownInEffectCatch:off
        const run = Effect.tryPromise({
            try: (signal) => {
                // Each run's code is a callback run, whose SDK calls a manual test clock can see
                const callback = new CallbackRun()
                const untrack = owner.tasks.callbackRuns.track(callback)
                return new Promise((resolve) => resolve(inRejectionScope(callback, () => task(signal))))
                    .finally(untrack)
                    .then(throwIfErr)
            },
            // Keep the thrown or rejected value itself for the failure report
            catch: (error) => error,
        })
        const close = owner.tasks.start(run, timing, Effect.runSync(owner.logging.provide(Effect.context<never>())))
        return Object.freeze({ close, [Symbol.dispose]: close })
    }
    const onMany = <const K extends EventName>(
        events: readonly [K, ...K[]],
        handler: (entry: EventEntry<K, M>, signal: AbortSignal, context: EventContext<K, M>) => unknown,
        options?: EventHandlerOptions<EventEntry<K, M>>,
    ): Subscription => {
        return register(
            suspendInput(() => {
                if (typeof handler !== "function")
                    return Effect.fail(new ConfigurationError("handler", "The event handler must be a function"))
                const reporter = options?.onError
                if (reporter !== undefined && typeof reporter !== "function")
                    return Effect.fail(new ConfigurationError("onError", 'The option "onError" must be a function'))
                const partitionReady = options?.partitionReady
                if (partitionReady !== undefined && typeof partitionReady !== "function")
                    return Effect.fail(
                        new ConfigurationError("partitionReady", 'The option "partitionReady" must be a function'),
                    )
                return owner.events
                    .onMany<K, unknown, never, unknown, never, unknown, never>(events, {
                        handler: (entry, context) =>
                            Effect.withFiber((fiber) => {
                                const rejections = fiberRejectionScope(fiber.context)
                                // @effect-diagnostics-next-line unknownInEffectCatch:off
                                return Effect.tryPromise({
                                    try: (signal) =>
                                        Promise.resolve(
                                            inRejectionScope(rejections, () => handler(entry, signal, context)),
                                        ).then(throwIfErr),
                                    catch: (error) => error,
                                })
                            }),
                        options,
                        onError: reporter ? promiseHook(reporter) : undefined,
                        scope,
                        partitionReady: partitionReady ? defaultPartitionReady(partitionReady) : undefined,
                        reports: sharedReportQueue(options),
                    })
                    .pipe(Effect.map(subscription))
            }),
            "onMany",
        )
    }
    const subscribe = (event: EventName, options?: EventSubscribeOptions) =>
        register<unknown, unknown>(
            suspendInput((): Effect.Effect<unknown, unknown> => {
                const includeContext =
                    options !== undefined && typeof options === "object" && options !== null
                        ? (options as Record<string, unknown>).includeContext
                        : undefined
                if (includeContext === true)
                    return (
                        owner.events.openDelivery(event, options) as unknown as Effect.Effect<
                            EventDeliverySource<unknown>,
                            unknown
                        >
                    ).pipe(
                        Effect.map((source) =>
                            Object.freeze({
                                ...subscription(source.source),
                                next: (nextOptions?: OperationOptions) => execute(source.next(), "next", nextOptions),
                            }),
                        ),
                    )
                return owner.events.open(event, options).pipe(
                    Effect.map((source) =>
                        Object.freeze({
                            ...subscription(source),
                            next: (nextOptions?: OperationOptions) => execute(source.next(), "next", nextOptions),
                        }),
                    ),
                )
            }),
            "subscribe",
        )
    const waitFor = <K extends EventName>(
        event: K,
        options?: EventWaitOptions<K, M>,
    ): ResultAsync<EventMap<M>[K], EventWaitFailure | CancelledError | ConfigurationError> =>
        execute(waitForEvent<K, M>(owner.events, event, options, true), "waitFor", options)
    const namespaces = bindDefault(context)
    const client: Client<M> = {
        // Listing namespaces instead of spreading them keeps the accessors below in declaration order
        instance: namespaces.instance,
        presence: namespaces.presence,
        cache: namespaces.cache,
        application: namespaces.application,
        gifts: namespaces.gifts,
        users: namespaces.users,
        directMessages: namespaces.directMessages,
        webhooks: namespaces.webhooks,
        emojis: namespaces.emojis,
        stickers: namespaces.stickers,
        soundboard: namespaces.soundboard,
        auditLogs: namespaces.auditLogs,
        invites: namespaces.invites,
        discovery: namespaces.discovery,
        guilds: namespaces.guilds,
        channels: namespaces.channels,
        threads: namespaces.threads,
        members: namespaces.members,
        permissions: namespaces.permissions,
        roles: namespaces.roles,
        attachments: namespaces.attachments,
        messages: namespaces.messages,
        rest: namespaces.rest,
        gateway: namespaces.gateway,
        voice: namespaces.voice,
        stages: namespaces.stages,
        logging: namespaces.logging,
        on: <K extends EventName>(
            event: K,
            handler: (event: EventMap<M>[K], signal: AbortSignal, context: EventContext<K, M>) => unknown,
            options?: EventHandlerOptions<EventMap<M>[K]>,
        ): Subscription => {
            return register(
                suspendInput(() => {
                    if (typeof handler !== "function")
                        return Effect.fail(new ConfigurationError("handler", "The event handler must be a function"))
                    const reporter = options?.onError
                    if (reporter !== undefined && typeof reporter !== "function")
                        return Effect.fail(new ConfigurationError("onError", 'The option "onError" must be a function'))
                    const partitionReady = options?.partitionReady
                    if (partitionReady !== undefined && typeof partitionReady !== "function")
                        return Effect.fail(
                            new ConfigurationError("partitionReady", 'The option "partitionReady" must be a function'),
                        )
                    return owner.events
                        .on<K, unknown, never, unknown, never, unknown, never>(event, {
                            handler: (message, context) =>
                                Effect.withFiber((fiber) => {
                                    // Operations the handler starts hold their rejection records for its outcome
                                    const rejections = fiberRejectionScope(fiber.context)
                                    // @effect-diagnostics-next-line unknownInEffectCatch:off
                                    return Effect.tryPromise({
                                        try: (signal) =>
                                            Promise.resolve(
                                                inRejectionScope(rejections, () => handler(message, signal, context)),
                                            ).then(throwIfErr),
                                        // Keep the thrown or rejected value itself for the failure report
                                        catch: (error) => error,
                                    })
                                }),
                            options,
                            onError: reporter ? promiseHook(reporter) : undefined,
                            scope,
                            partitionReady: partitionReady ? defaultPartitionReady(partitionReady) : undefined,
                            reports: sharedReportQueue(options),
                        })
                        .pipe(Effect.map(subscription))
                }),
                "on",
            )
        },
        // Avoid structural variance probing of EventEntryOf when checking the generic method signature against Client
        onMany: onMany as unknown as Client<M>["onMany"],
        use: (middleware: EventMiddleware<M>): MiddlewareRegistration => {
            if (typeof middleware !== "function")
                throw new ConfigurationError("middleware", "Event middleware must be a function")
            if (owner.events.closed) throw new ClientClosedError()
            const remove = owner.events.addMiddleware(defaultMiddleware(middleware as never))
            return Object.freeze({ close: remove, [Symbol.dispose]: remove })
        },
        schedule,
        // Avoid structural variance probing of EventSubscription and EventWaitOptions across EventMap[K]
        subscribe: subscribe as unknown as Client<M>["subscribe"],
        waitFor: waitFor as unknown as Client<M>["waitFor"],
        diagnostics: () => owner.diagnostics(),
        get state() {
            return owner.state
        },
        get lastReceipt() {
            return owner.events.lastReceipt
        },
        get gatewayLatencyMs() {
            return owner.gatewayLatencyMs
        },
        get shards() {
            return owner.shards
        },
        shardIdForGuild: (guildId: string) => owner.ownedShardForGuild(guildId),
        connect: (options?: OperationOptions) => execute(owner.connect(), "connect", options),
        run: (options?: OperationOptions) => awaitsClosure(execute(owner.run(), "run", options)),
        waitForClose: (options?: OperationOptions) =>
            awaitsClosure(execute(owner.waitForClose(), "waitForClose", options)),
        shutdown,
        [Symbol.asyncDispose]: async () => {
            await shutdown()
        },
        observeState: (listener: (state: ConnectionState) => unknown) => {
            if (typeof listener !== "function")
                throw new ConfigurationError("listener", "The state listener must be a function")
            let active = true
            let busy = false
            let pending: ConnectionState | undefined
            const deliver = (state: ConnectionState) => {
                if (!active) return
                if (busy) {
                    if (pending !== undefined)
                        owner.logging.log({
                            level: "debug",
                            category: "lifecycle",
                            code: "lifecycle.observerCoalesced",
                            message: `A state observer was still running, so it skips the ${pending} state and receives ${state} next`,
                            fields: { skipped: pending, next: state },
                        })
                    pending = state
                    return
                }
                busy = true
                withoutRejectionScope(() => {
                    void Promise.resolve()
                        .then(() => (active ? listener(state) : undefined))
                        .then(throwIfErr)
                        .catch((error: unknown) => {
                            // The report goes to onError or the log, never back into this observer
                            owner.failures.report({ kind: "observer", error })
                        })
                        .finally(() => {
                            busy = false
                            if (pending !== undefined) {
                                const next = pending
                                pending = undefined
                                deliver(next)
                            }
                        })
                })
            }
            const unsubscribe = owner.subscribe(deliver)
            const close = () => {
                active = false
                pending = undefined
                unsubscribe()
            }
            return Object.freeze({ close, [Symbol.dispose]: close })
        },
    }
    Object.freeze(client)
    return registerClientOwner(client, owner)
}

/**
 * Subscribe to both single (`messageReactionAdd`) and batched (`messageReactionAddMany`) reaction additions through
 * one handler that always receives individual frozen `MessageReaction` snapshots in received order.
 * Pass `{ ignoreSelf: true }` to skip additions authored by the bot once its account ID is known from READY.
 * Invalid arguments throw `ConfigurationError` synchronously
 *
 * @category Events and collectors
 */
export function onReactionAdd<M extends MessageCore = Message>(
    client: Client<M>,
    handler: (
        reaction: MessageReaction,
        signal: AbortSignal,
        context: EventContext<"messageReactionAdd" | "messageReactionAddMany", M>,
    ) => unknown,
    options?: OnReactionAddOptions,
): Subscription {
    if (
        typeof client !== "object" ||
        client === null ||
        typeof client.onMany !== "function" ||
        typeof client.users?.getSelf !== "function"
    )
        throw new ConfigurationError("configuration", "The reaction listener client must be a Fluxerly client")
    if (typeof handler !== "function")
        throw new ConfigurationError("handler", "The reaction handler must be a function")
    let parsed: ReturnType<typeof parseOnReactionAddOptions>
    try {
        parsed = parseOnReactionAddOptions(options)
    } catch (error) {
        throw new SdkDefect("onMany", [defectReason(error, "application")])
    }
    if (parsed instanceof ConfigurationError) {
        Error.captureStackTrace(parsed, onReactionAdd)
        throw parsed
    }
    const { ignoreSelf } = parsed
    return client.onMany(["messageReactionAdd", "messageReactionAddMany"], (entry, signal, context) => {
        const selfId = ignoreSelf ? client.users.getSelf()?.id : undefined
        if (entry.event === "messageReactionAdd") {
            if (selfId !== undefined && entry.payload.userId === selfId) return
            return handler(entry.payload, signal, context)
        }
        return (async () => {
            for (const reaction of expandReactionBatch(entry.payload)) {
                if (signal.aborted) return
                if (selfId !== undefined && reaction.userId === selfId) continue
                throwIfErr(await handler(reaction, signal, context))
            }
        })()
    })
}
