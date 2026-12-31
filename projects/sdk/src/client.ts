import type { CacheProfile, MessageCacheOptions, ResourceCacheSettings } from "./cache.js"
import type { CacheSnapshotSyncOptions } from "./cache-snapshot.js"
import type { GuildChannel } from "./channels.js"
import type { VoiceState } from "./events.js"
import type { GuildEmoji, GuildSticker } from "./expressions.js"
import type { Guild, GuildMember, GuildRole } from "./guilds.js"
import type { ClientCounters, LoggingOptions } from "./logging.js"
import type { FailureReport } from "./failures.js"
import type { Observer } from "./observer.js"
import type { Message, MessageCore, MessageFields, SelectedMessage } from "./messages.js"
import type { ShardingOptions, ShardState } from "./sharding.js"
import type { DirectMessageChannel, User } from "./users.js"
import type { InstanceOptions } from "./instance.js"
import type { PresenceInput } from "./presence.js"
import type { RestOptions, TransportOptions } from "./rest.js"

/**
 * Object settings for `ClientOptions.cache`, selecting an optional preset profile, combined byte ceiling, per-category
 * bounds and optional snapshot store
 *
 * @category Caching
 */
export interface ClientCacheOptions<F extends MessageFields | undefined = undefined> {
    /**
     * Apply a preset cache bundle as the baseline before applying category overrides.
     * Pass false for a category to disable one enabled by the profile, or pass a settings object to override
     * specific bounds while keeping the profile's remaining defaults for that category
     *
     * - "minimal": Structural community metadata only for constrained hosts (8 MiB accounted total). Enables
     *   guilds (500 entries, 2 MiB, no age expiry), channels (2,000 entries, 4 MiB, no age expiry) and roles
     *   (2,000 entries, 2 MiB, no age expiry)
     * - "balanced": Structural metadata plus bounded volatile caches (30 MiB accounted total). Enables guilds
     *   (1,000 entries, 4 MiB, no age expiry), channels (4,000 entries, 8 MiB, no age expiry), roles (4,000
     *   entries, 4 MiB, no age expiry), members (5,000 entries, 8 MiB, 15-minute age limit), users (5,000 entries,
     *   4 MiB, 15-minute age limit) and voiceStates (2,000 entries, 2 MiB, 15-minute age limit)
     * - "full": All ten categories enabled with age expiry on high-churn caches (88 MiB accounted total). Enables
     *   guilds (2,000 entries, 8 MiB, no age expiry), channels (10,000 entries, 16 MiB, no age expiry), roles
     *   (10,000 entries, 8 MiB, no age expiry), members (10,000 entries, 16 MiB, 30-minute age limit), users
     *   (10,000 entries, 8 MiB, 30-minute age limit), messages (2,000 entries, 16 MiB, 10-minute age limit),
     *   directMessages (1,000 entries, 4 MiB, 30-minute age limit), emojis (2,000 entries, 4 MiB, no age expiry),
     *   stickers (1,000 entries, 4 MiB, no age expiry) and voiceStates (4,000 entries, 4 MiB, 15-minute age limit)
     */
    readonly profile?: CacheProfile
    /**
     * Combined accounted UTF-8 JSON byte ceiling across all enabled cache categories, as a positive safe integer.
     * When the sum of enabled categories' maxBytes exceeds this ceiling, each enabled category's maxBytes is scaled
     * proportionally so the combined budget never exceeds totalMaxBytes. Must be at least the number of enabled
     * categories. When enabled categories already fit within this ceiling, their budgets stay unchanged.
     * As with per-category maxBytes, this bounds accounted snapshot bytes rather than JavaScript heap or process RSS
     */
    readonly totalMaxBytes?: number
    /** Cache public account profiles from explicit reads and complete user events, not partial message authors.
     * A local lookup makes the item less likely to be removed for capacity, but does not extend its age limit.
     * Targeted reads conflict only with later observations of the same account, so unrelated IDs can both populate.
     * Reads without a target ID, lost gateway connections, clear and shutdown can prevent older responses from restoring the whole category
     */
    readonly users?: boolean | ResourceCacheSettings<User>
    /** Cache private conversations from explicit reads, READY private_channels and complete channel events, without automatically listing them.
     * A local lookup makes the item less likely to be removed for capacity, but does not extend its age limit.
     * Targeted reads, mutations and channel events conflict only for the same conversation.
     * Full-list reads, opening by user ID, account updates, connection gaps, clear and shutdown can prevent older responses from restoring the whole category
     */
    readonly directMessages?: boolean | ResourceCacheSettings<DirectMessageChannel>
    /** Cache community details from explicit reads and guild create or update events, without preloading members.
     * Community removal or unavailability clears this community's cached resources, including channels
     */
    readonly guilds?: boolean | ResourceCacheSettings<Guild>
    /** Cache individual memberships from explicit reads, REST pages, member add or update events and the members a guild create
     * event lists, which are the bot's own and those in voice channels. The guild create events sent while a session starts
     * list member accounts by ID only, so only the bot's own member, completed from READY's account, is stored from them.
     * The member that Fluxer attaches to message create and update, reaction add and remove, and typing events refreshes
     * it too, because Fluxer reads that member from the community's current state when it dispatches the event. It is stored
     * whatever messageFields selects. A reaction or typing member that arrives without the user's name is completed from
     * the member already cached before it is stored. When the member of such an event does not decode, or the whole event
     * is rejected as malformed, the account's cached member is removed because the cached copy may now be stale. When a
     * rejected event does not identify the account, the community's cached members are removed, and when it does not
     * identify the community either, every cached member is. A member that fails to decode logs gateway.memberSkipped.
     * A voice state's member is never stored, because it can lag behind role edits.
     * The cache only receives these when Fluxer sends the events, so enabling it requests no extra dispatches
     * and a bot that receives no such events fills it from reads alone.
     * Member removal clears that membership.
     * Successful or uncertain role assignment clears the target
     */
    readonly members?: boolean | ResourceCacheSettings<GuildMember>
    /** Cache role definitions from explicit list, create or edit results and role events.
     * Successful or uncertain creation or reordering clears this community's cached roles.
     * Edits clear their target, or all this community's roles when changing hoistPosition.
     * Role deletion also clears cached memberships because assignments can change without individual member events.
     * A full list removes missing roles only when no conflicting observation overlaps the read.
     * Partial bulk events replace only the roles they supply.
     * A guild create event replaces this community's cached roles with its complete role list.
     * The roles.getAll method returns a community's roles only while that list is known complete, which a full list read
     * establishes only while the community's shard is connected.
     * The entry limit counts the roles of every community together, so complete lists for many communities need a larger maxEntries.
     * The cache counts bigint permission fields as decimal strings when measuring bytes
     */
    readonly roles?: boolean | ResourceCacheSettings<GuildRole>
    /** Cache emoji metadata from REST reads and writes, not image bytes or creator accounts.
     * A guild create event replaces this community's cached emojis with its complete list, and other community expression
     * events clear observations.
     * ResourceCacheSettings controls bounds and expiry, while gaps and shutdown release snapshots
     */
    readonly emojis?: boolean | ResourceCacheSettings<GuildEmoji>
    /** Cache sticker metadata, with the same bounds, expiry and invalidation rules as emojis */
    readonly stickers?: boolean | ResourceCacheSettings<GuildSticker>
    /** Cache community channels and threads from explicit reads and channel and thread events, without automatically listing them.
     * A guild create event replaces this community's cached channels and threads with the channels and active threads the bot can view.
     * Once a channel mutation is dispatched, the SDK removes the cached channels it can affect and prevents pending reads from restoring them.
     * That is the written channel, with its threads when the mutation deletes the channel or converts its type, and with the
     * forum posts that apply a tag it removes, as deleteForumTag and an edit with availableTags can, because Fluxer drops
     * removed tags from posts without a thread update, or this community's channels for a category or a community-wide
     * mutation such as create or reorder, or every cached channel when the cache does not hold the written channel.
     * An operation confined to one thread removes only that thread.
     * Bulk ordering events clear this community's cached channels because permission updates may still be in progress.
     * Category updates or deletions also clear this community's channels because children can inherit changed permissions.
     * Visibility loss clears the affected channel, and for a text, announcement, forum or media channel also its threads,
     * because Fluxer deletes them without thread deletion events.
     * A text or announcement channel update clears that channel's cached threads whose type its type cannot hold, because
     * Fluxer retypes a converted channel's threads without thread events for archived ones. A forum or media channel update
     * clears that channel's cached posts that apply a tag missing from the update, because Fluxer removes a tag through the
     * channel update alone. Either update also stops pending reads from storing that channel's threads. Other pending
     * reads by ID, and reads of other communities, still store what they return, while a pending read of the channel's own
     * community stores nothing, as after any channel update.
     * Thread create and update events store the thread, a thread deletion clears it, and a thread list replaces the cached
     * threads of its community or of its listed parent channels. A change to the bot's own membership of a thread clears
     * that thread, because its membership field is then out of date.
     * A full list removes missing channels, never threads, only when no conflicting observation overlaps the read.
     * These snapshots are not a complete copy of the community's channels or threads
     */
    readonly channels?: boolean | ResourceCacheSettings<GuildChannel>
    /**
     * Cache messages encountered in eligible REST results and gateway events, without automatically requesting history.
     * Omission or false disables this category, while true or an options object enables it.
     * Updates replace snapshots, while deletions and uncertain mutations remove them.
     * A thread deletion removes the thread's messages. Deleting a text, announcement, forum or media channel also deletes its
     * threads without thread events, so it removes the messages of every channel in that community, or without community
     * context, that the channel cache does not hold, and every such message when the channel cache is off.
     * Lost gateway connections clear affected entries even when the session resumes successfully.
     * Overlapping reads and events can cause cache misses.
     * A response that differs from an overlapping event only by lacking its community ID keeps the event snapshot.
     * Shutdown releases this client's references, not messages still held by the application
     */
    readonly messages?: boolean | MessageCacheOptions<NoInfer<SelectedMessage<F>>>
    /** Cache community and private-call voice states keyed by guildId:connectionId (or dm:connectionId for private calls) from guild create or guild sync snapshots, private call events and voice state updates.
     * One user can hold multiple simultaneous connections in the same community or private call, so keys use connectionId rather than userId.
     * Starting a new session on shard 0 clears cached private-call voice states, and starting a new session on any shard clears the communities owned by that shard.
     * Omission or false disables this category
     */
    readonly voiceStates?: boolean | ResourceCacheSettings<VoiceState>
    /** Persist and hydrate enabled local caches across process restarts using a conflict-fenced snapshot store.
     * Live gateway observations and REST writes always override older snapshots unless overwritten explicitly
     */
    readonly snapshotStore?: CacheSnapshotSyncOptions
}

/**
 * Configure a bot client before connecting or making requests.
 * Creation checks and copies these settings without authenticating the token or opening a connection.
 * Settings belong to this client and cannot be changed after creation
 *
 * @category Options
 */
export interface ClientOptions<F extends MessageFields | undefined = undefined> {
    /**
     * Choose which optional message fields the application receives.
     * Omit this setting for full Message output.
     * An empty array keeps id, channelId, content, author, type and guildId, where the last two are kept when the response supplies them
     *
     * Excluded fields are absent, not undefined or empty arrays, in this client's REST, event, cache and collector results
     *
     * Selecting a field includes its nested values.
     * For example, messageSnapshots keeps its own media even when top-level media fields are excluded
     *
     * This reduces the objects the SDK builds locally, not network payloads or data stored by Fluxer.
     * The SDK still rejects malformed recognized response fields, even when they are excluded
     *
     * Unknown field names and non-arrays fail with ConfigurationError whose field is messageFields.
     * Including core field names is allowed and does not change the required core
     *
     * TypeScript knows the exact selection when given a literal tuple. For an array whose contents are unknown, optional fields remain optional.
     * The copied selection lasts for this client's lifetime and does not affect separately created webhook clients or other resource types
     *
     * @example
     * ```ts
     * import { createClient } from "@neontechspace/fluxerly"
     * export function selectedMessagesExample(token: string) {
     *     return createClient({ token, messageFields: ["attachments", "messageReference"] })
     * }
     * ```
     */
    readonly messageFields?: F
    /**
     * Select a self-hosted or other Fluxer instance instead of hosted Fluxer.
     * Creation checks the root URL without a request.
     * The first REST, gateway or instance.resolve operation that needs endpoints reads the unauthenticated discovery document.
     * The client keeps those service addresses until shutdown and sends authenticated requests to them.
     * HTTPS and WSS are required unless allowInsecure explicitly allows HTTP and WS
     */
    readonly instance?: InstanceOptions
    /**
     * Tune how many REST requests this client runs and queues, and the default operation deadline.
     * See RestOptions for each limit and its default
     */
    readonly rest?: RestOptions
    /**
     * Replace the HTTP and WebSocket implementations or the User-Agent this client sends.
     * This is an advanced option for proxies, instrumentation and tests. See TransportOptions
     */
    readonly transport?: TransportOptions
    /** Bound the attachment transfer bytes reserved by queued and active upload operations */
    readonly uploads?: {
        /** Maximum reserved attachment transfer bytes across queued and active operations, as a positive safe integer.
         * Defaults to 104,857,600 (100 MiB), separate from the rest.queuedJsonMaxBytes queued JSON budget (64 MiB by default).
         * The SDK reserves accepted byte-array lengths, file sizes or declared stream sizes before waiting for a request slot.
         * A new operation fails with busy if its reservation would exceed this limit beside the bytes already reserved, and
         * with reason input and inputValidation.path files if its attachments alone are larger than this limit.
         * Reservations remain held across rate-limit retries and release after transport cleanup.
         * This excludes caller buffers, metadata and runtime overhead, so it is not a JavaScript heap or process-memory ceiling
         */
        readonly maxBytes?: number
    }
    /**
     * Configure this client's log output without changing another client.
     * By default the client prints Info and higher records to the console: Startup, shard readiness, connection loss
     * with its close code and next step, rate-limit waits of at least one second, shutdown, and application errors in full.
     * Raise or lower the level, adjust single categories, enable Debug records or send records to an application sink.
     * Creation copies and checks these settings without printing anything.
     * Records mask the bot token and recognized credentials, such as Authorization headers, passwords and cookies. Logging does not consume or replace returned operation failures
     *
     * @example
     * ```ts
     * import { createClient } from "@neontechspace/fluxerly"
     * export function loggingExample(token: string) {
     *     return createClient({
     *         token,
     *         logging: {
     *             level: "info",
     *             categories: { rest: "debug" },
     *             sink: (record) => console.log(JSON.stringify(record)),
     *         },
     *     })
     * }
     * ```
     */
    readonly logging?: LoggingOptions
    /**
     * Receive every failure that has no returned result: Event handler, command, collector callback and filter,
     * cleanup progress and cache-callback failures, subscriptions stopped by overflow, and failed state observers.
     * The report holds the original error and IDs of the message involved. The SDK adds no message content, but the original error can contain some.
     * A subscription's own onError takes precedence for that subscription.
     * Without a hook the SDK logs each failure at Error with its message, stack and cause chain.
     * A failure only queues its report. Reports are delivered one at a time in order. Up to 256 wait while the hook is busy, and later ones are logged instead, with fields.reportOutcome "queueFull", and counted in diagnostics().counters.reportsDropped.
     * A hook that throws or rejects is logged together with the original failure and is never retried.
     * Shutdown does not wait for a pending hook promise. The report it was handling and any queued ones are logged at Error instead,
     * with fields.reportOutcome "interrupted" for the report being handled and "clientClosed" for queued or later reports
     */
    readonly onError?: (report: FailureReport) => unknown
    /**
     * Receive structured measurements of this client's work to export as metrics or traces to any monitoring system:
     * Each REST attempt with its route template, status and duration, the final operation outcome after retries
     * and decoding, rate-limit waits, reconnect attempts, resumed and replacement sessions after outages,
     * and each handler and command invocation with its duration and outcome.
     * The observer runs synchronously when the measured work finishes and is independent of the logging settings.
     * Observations never contain tokens, payloads or message content.
     * An observer that throws is counted in diagnostics().counters.sinkFailures without changing SDK work.
     * The native API calls the same observer, in addition to its Effect metrics and spans.
     * A value that is not a function fails creation with ConfigurationError
     *
     * @example
     * ```ts
     * import { createClient, type Observation } from "@neontechspace/fluxerly"
     * export function observerExample(token: string, record: (observation: Observation) => void) {
     *     return createClient({
     *         token,
     *         observe: (observation) => {
     *             if (observation.type === "rest" || observation.type === "handler") record(observation)
     *         },
     *     })
     * }
     * ```
     */
    readonly observe?: Observer
    /** Gateway protocol handling and the optional fields sent in each new session's Identify */
    readonly gateway?: GatewayOptions
    /** Bot token used to authenticate requests and gateway connections, commonly read from the process environment.
     * Undefined is accepted so an environment value can be passed directly. Creation requires a non-blank string and
     * otherwise fails with ConfigurationError, whose hint names an unset environment variable as the likely cause.
     * Surrounding whitespace and one pair of matching quotes, which .env files often add, are removed.
     * A value that starts with a Bot or Bearer scheme is rejected, since the SDK adds the Bot scheme itself.
     * Only Fluxer can establish whether the token is valid
     */
    readonly token: string | undefined
    /**
     * Keep bounded, memory-only resource snapshots for local lookups.
     * Omit this setting to retain no snapshots, without disabling REST reads or event delivery.
     * Each category has its own client-wide budget shared across this client's shards, not a budget per shard or community.
     * A lost gateway connection clears affected users, direct messages and messages, even after the session resumes.
     * Community, member, role, emoji, sticker, channel and voice-state snapshots stay while the shard resumes, because Fluxer replays the
     * dispatches that change them on Resume, and are cleared whenever the shard starts a new session, including its first, so snapshots read
     * before connecting do not outlast the first READY. Cached threads are the exception:
     * Fluxer does not replay thread list changes, so a resumed shard's threads are cleared.
     * Resume sends no community snapshots, so a process that resumes a session from sharding.sessions refills the enabled
     * community, role and channel caches through REST once every shard is ready, unless sharding.refillCaches is false.
     * When a snapshot lacks enough community context to identify its shard, the SDK clears it conservatively.
     * Enabled message, member, role, channel, community and voice-state caches also give update and delete events the
     * snapshot they replaced, as EventContext.previous.
     * Set profile or pass a preset name ("minimal", "balanced" or "full") directly to apply a preset bundle before
     * category overrides, and optionally set totalMaxBytes to cap the combined accounted bytes across all enabled categories
     */
    readonly cache?: CacheProfile | ClientCacheOptions<F>
    /** Set the startup deadline and retry limit used by both connect and run, and the recovery timing after readiness */
    readonly connection?: {
        /**
         * Total milliseconds allowed for startup, including instance discovery, retries and every local shard becoming ready.
         * Must be an integer from 1 through 2,147,483,647.
         * When this client owns several shards, the SDK spaces their new-session Identify commands by one second and adds
         * one second to this deadline for each shard after the first, so the spacing alone never causes a timeout.
         * A shard waits for its turn before it opens a connection, and the wait is not a startup attempt.
         * The spacing does not coordinate quotas across processes or an IP address. An identify coordinator replaces it, and
         * the coordinator's waits count against this deadline. Automatic sharding reads the shard count Fluxer recommends
         * under a separate deadline of the same length before the shards start.
         * Expiry stops startup work, while completion still waits for the SDK's owned-resource cleanup.
         * When this option is left out, the deadline is 30,000 ms, and the first Identify the shards send extends it once
         * by the 25 seconds Fluxer may take to start a session while its Identify queue is busy, such as during a
         * gateway rollout. Discovery, the handshake and a Resume never get that extension, so a startup that stalls
         * before Identify fails after 30 seconds. A set value is one fixed deadline that Identify does not extend. Under
         * heavier load Fluxer holds an Identify it cannot start yet and retries it every one to two seconds while the
         * connection stays open, with no limit of its own, so a longer deadline lets such a session start instead of
         * queueing again
         * @defaultValue 30000
         */
        readonly startupTimeoutMs?: number
        /**
         * Maximum attempts to start each local shard, including its first attempt, as a positive safe integer.
         * The SDK retries only failures it classifies as transient, and the overall deadline can stop retries sooner.
         * An instance discovery that Fluxer rate-limits with a wait does not count, so startup waits it out until the
         * deadline. This does not limit recovery attempts after a session has become ready
         * @defaultValue 3
         */
        readonly maxStartupAttempts?: number
        /** Retry timing for established-session recovery. See ConnectionRecoveryOptions */
        readonly recovery?: ConnectionRecoveryOptions
    }
    /**
     * Divide community gateway traffic into numbered connections, called shards, and choose which this client owns.
     * Omit this setting for one gateway connection, which moves to automatic sharding when Fluxer requires more shards, as
     * described below. Omit shardIds to assign every shard in totalShards to this client.
     * Explicit IDs are copied in the supplied order and cannot change during this client's lifetime.
     * Use non-overlapping ID lists when another supervisor distributes shards across processes.
     * Shard zero receives direct-message traffic, so a client handling DMs must own ID zero.
     * A total of one uses the single-connection Identify format, without a shard tuple
     *
     * The value "auto", or totalShards "auto", sizes the plan once, at the first connect, and assigns every shard to this
     * client. The SDK uses the shard count Fluxer recommends for the bot, from 1 through 16,384, which it reads from
     * GET /gateway/bot within startupTimeoutMs and which gateway.fetchBot and the fluxerly verify command show too. Fluxer
     * recommends one shard per 1,000 communities and rejects a new session with close code 4011 (sharding required) when one
     * shard holds more than 2,500 (max_guilds_per_shard in fluxer_gateway/src/fluxer_gateway/session/seed.gleam). Community
     * IDs do not split evenly across shards, so the lower number keeps every shard below that ceiling and leaves room to
     * grow. An older self-hosted server recommends one shard per 2,500 communities instead.
     * Until that read completes, client.shards and diagnostics().shards are empty and community routing treats every community
     * as unowned. A failed read fails startup like a connection failure: A rejected token with AuthenticationError, an
     * exhausted rate limit with RateLimitError, the deadline with ConnectionTimeoutError and other failures with
     * ConnectionError whose phase is discovery
     *
     * When the bot grows and Fluxer closes a shard with 4011 while the client runs, the SDK reads the recommended shard count
     * again and moves every shard to a larger plan in the same process: The recommended count or 2.5 times the old total,
     * rounded up, whichever is larger. Every shard then starts a new session under the new total, so events sent during the
     * switch are missed and community-scoped caches refill from the new sessions. The SDK logs lifecycle.resharded at Warn
     * with the old and new totals and keeps running. A failed read during a move ends the client with the same errors as a
     * failed read at startup.
     * After 3 such moves within an hour, or at 16,384 shards, a further 4011 ends the client with a
     * ConnectionError as an explicit total does. Automatic sizing suits one process that owns every shard. Processes
     * that split shards need an explicit total
     *
     * A client without this setting makes the same move from its one shard when Fluxer closes it with 4011, so a bot that
     * outgrows one connection keeps running instead of failing.
     * Once the bot is in more than 2,500 communities, each start first opens a session that Fluxer rejects, which the
     * value "auto" avoids.
     * An explicit total, including totalShards 1, never moves
     */
    readonly sharding?: ShardingOptions | "auto"
}

/**
 * Optional gateway settings: Malformed-dispatch handling and the fields sent in each new session's Identify.
 * Creation validates and copies every value
 *
 * @category Options
 */
export interface GatewayOptions {
    /** What to do when Fluxer sends a known dispatch that fails validation.
     * The default, skip, drops that event, logs gateway.dispatchRejected at Warn with the dispatch type and failing field path,
     * clears cache entries it could have changed and keeps the session running. When the dispatch lacks a usable
     * channel or community ID, the entries it could have changed are found by message ID or cleared more widely.
     * During a drain the warning still appears, but skipped dispatches leave caches and the Resume sequence unchanged.
     * The value terminate ends the shard with a protocol ConnectionError instead, without the new-session retry that
     * other invalid gateway data gets
     */
    readonly onMalformedDispatch?: "skip" | "terminate"
    /**
     * Dispatch types Fluxer should not send to this client's sessions, to save bandwidth and decoding.
     * Omission suppresses nothing. An array lists upper-case dispatch names such as TYPING_START or PRESENCE_UPDATE:
     * Names may use letters, digits and underscores up to 64 characters, are upper-cased and deduplicated, and the list
     * may hold at most 256 names that encode to at most 2,560 bytes, keeping Identify within the 4,096 bytes every Fluxer instance accepts.
     * Creation rejects READY, RESUMED and the request replies GUILD_MEMBERS_CHUNK, RATE_LIMITED, GUILD_COUNTS_UPDATE and
     * CHANNEL_MEMBER_COUNTS_UPDATE, and any type an enabled cache category needs to stay current, with ConfigurationError.
     * Fluxer still delivers MESSAGE_CREATE for a message that directly mentions the bot, @here or @everyone, but not
     * merely for a role mention, a direct message or a message the bot authored. A suppressed dispatch uses no sequence
     * number. MESSAGE_REACTION_ADD_MANY batches are generated from unsuppressed MESSAGE_REACTION_ADD dispatches, so
     * ignoring ADD prevents batches, while ignoring MANY alone does not. Poll vote batches check both their own
     * type and the corresponding single vote type. The list is fixed for each session, so changing
     * an explicit list needs a new client. Resume retains the session's filtering.
     * Registering an event whose source dispatch types are all suppressed receives nothing, apart from the message
     * mention exceptions, and each new session logs gateway.ignoredEventRegistered at Warn for such registrations
     *
     * The value "auto" computes the list at each new-session Identify from the events registered at that moment,
     * through on, onMany, subscribe, waitFor, collectors and command routers: Every dispatch type that delivers no registered
     * event is suppressed, except those enabled cache categories, presence member selection (GUILD_CREATE), cache
     * clearing (GUILD_DELETE), voice signaling (VOICE_SERVER_UPDATE and VOICE_JOIN_QUEUED), opcode 14 subscription replies
     * (GUILD_MEMBER_LIST_UPDATE, THREAD_MEMBER_LIST_UPDATE, STAGE_AUDIENCE_LIST_UPDATE and GUILD_SYNC) and forum unread replies
     * (FORUM_UNREADS) need, READY, RESUMED, request replies and types this SDK version does not decode.
     * VOICE_SERVER_UPDATE and VOICE_JOIN_QUEUED are sent only to a session that explicitly joins voice, opcode 14
     * subscription replies arrive only after updateSubscriptions, and
     * FORUM_UNREADS is sent only in answer to opcode 28, so keeping them adds no idle traffic and lets post-connect
     * voice joins, subscriptions and forum unread requests receive replies without a pre-connect listener. MESSAGE_REACTION_ADD and MESSAGE_REACTION_REMOVE are always kept, because reaction pages started after
     * Identify read clicks from them, so bots in busy guilds save less than the registrations alone suggest. A raw
     * subscriber disables suppression entirely. The tradeoff: A handler registered after a session started does not
     * receive suppressed types until that shard's next new session, which a Resume does not start, so register handlers
     * before connecting. A messageReactionAddMany registration keeps MESSAGE_REACTION_ADD for Fluxer's batch generator.
     * Cache categories keep their dispatch types whether or not an event is registered, so enabled caches reduce the
     * savings
     */
    readonly ignoredEvents?: readonly string[] | "auto"
    /**
     * Optional Identify session flags. The SDK always sets STAGE_CHANNELS (16), and omission enables no optional flags. Creation rejects other keys and non-boolean values
     */
    readonly flags?: {
        /**
         * Ask Fluxer to buffer community and direct-message reaction additions for 650 ms (up to 512 buffered entries),
         * cancelling additions removed within that window, and flush multi-reaction runs on the same message as
         * messageReactionAddMany (MESSAGE_REACTION_ADD_MANY) with optional guildId and per-entry member.
         * A single addition still arrives as messageReactionAdd. Large guilds can also deliver batched poll
         * vote additions and removals, so subscribe to both single and batched vote events. This is Fluxer's DEBOUNCE_MESSAGE_REACTIONS flag,
         * value 2. Defaults to false
         */
        readonly debounceMessageReactions?: boolean
        /**
         * Ask Fluxer for every stage voice state, the audience included, through voiceStateUpdate and
         * voiceStateSnapshot in communities of any size. Fluxer then no longer sends stageCountsUpdate,
         * stageAudienceListUpdate, stageVoiceStatesSync, voiceJoinQueued or guildCreate's stageCounts, so count speakers
         * and listeners from the voice states. A queued stage join waits at Fluxer for up to 60 seconds instead of
         * having to be sent again, so pass voice.joinAndWait a longer timeoutMs than its default of 15 seconds. Fluxer honors the flag only while the instance has its new voice system on, which
         * shardReady reports as stageVoiceStates. This is Fluxer's STAGE_VOICE_STATES flag, value 64. Defaults to false
         */
        readonly stageVoiceStates?: boolean
    }
    /**
     * Initial presence: The status each new session's Identify carries, and the first presence intent, as if
     * presence.set were called with it before connecting. A later presence.set replaces it, and later new sessions
     * then Identify with the latest accepted presence. Because Fluxer may prefer the account's saved status to an
     * Identify presence, the SDK also publishes the intent with a presence update after READY or RESUMED, as for
     * presence.set. Creation validates it like presence.set and fails with ConfigurationError for invalid input.
     * Omission sends no Identify presence, so Fluxer uses the account's saved status
     */
    readonly presence?: PresenceInput
    /**
     * Gateway transport compression. Set to "zstd-stream" to negotiate Fluxer's bidirectional persistent zstd stream
     * (compress=zstd-stream&stream=1) with per-connection stream reset on reconnect and bounded decompression.
     * Defaults to false (uncompressed JSON text frames)
     */
    readonly compress?: "zstd-stream" | false
    /**
     * Advertise end-to-end voice encryption capability in Identify d.properties (e2ee_capable), which lets Fluxer
     * include VoiceServerUpdate.e2eeKey on grants for encrypted channels.
     * It has no effect on Fluxer's new voice system, which bots join with fluxerVoice in client.voice.join.
     * The SDK handles voice signaling only and opens no media or audio connection. Omitted on the wire unless supplied
     */
    readonly e2eeCapable?: boolean
    /** Advertise a mobile client in Identify d.properties (mobile). Omitted on the wire unless supplied */
    readonly mobile?: boolean
    /** Client latitude in degrees (-90 through 90, as a finite number or numeric string of at most 32 characters) sent in Identify d.properties for automatic voice region selection. Must be paired with longitude */
    readonly latitude?: number | string
    /** Client longitude in degrees (-180 through 180, as a finite number or numeric string of at most 32 characters) sent in Identify d.properties for automatic voice region selection. Must be paired with latitude */
    readonly longitude?: number | string
}

/**
 * Retry timing for shards that lost an established session. Startup retries keep their own timing within
 * connection.startupTimeoutMs. Each recovery wait is a random delay from zero up to a ceiling that starts at minDelayMs
 * and doubles per consecutive failure up to maxDelayMs, and never shorter than a wait Fluxer requires.
 * Recovery never gives up on transient failures unless a native recovery schedule ends it. Creation validates every
 * value and fails with ConfigurationError for other keys or out-of-range values
 *
 * @category Options
 */
export interface ConnectionRecoveryOptions {
    /** Ceiling for the first recovery retry in milliseconds, an integer from 100 through 2,147,483,647
     * @defaultValue 1000
     */
    readonly minDelayMs?: number
    /** Largest backoff ceiling in milliseconds, an integer from minDelayMs through 2,147,483,647.
     * Defaults to 30,000, or to minDelayMs when that is larger
     * @defaultValue 30000
     */
    readonly maxDelayMs?: number
    /** Time allowed for one recovery attempt in milliseconds, covering discovery, the handshake and Identify or Resume,
     * an integer from 1,000 through 2,147,483,647. An attempt that runs out fails and is retried. When this option is
     * left out, an attempt gets 30,000 ms, and sending Identify extends it by the 25 seconds Fluxer may take to start a
     * session while its Identify queue is busy, so an Identify attempt may take up to 55 seconds. Discovery, the
     * handshake and a Resume never get that extension. A set value is one fixed deadline that Identify does not extend,
     * so a short value gives up on a queued Identify sooner. The time a shard waits for its turn to start a new session,
     * or for an identify coordinator's permit, does not count
     * @defaultValue 30000
     */
    readonly attemptTimeoutMs?: number
    /** Continuous connected time in milliseconds after which the next connection loss restarts the backoff sequence
     * from minDelayMs, an integer from 1,000 through 2,147,483,647. Socket cleanup never counts as connected time
     * @defaultValue 60000
     */
    readonly healthyResetMs?: number
}

/**
 * The client's current gateway connection state, not a history of events.
 * Disconnected permits startup. Connecting includes startup retries until every shard owned by this client is ready at the same time.
 * Connected means every local shard is ready.
 * Recovering means an established shard lost readiness and lasts until all shards owned by this client are ready again.
 * Other ready shards can continue work during Recovering.
 * Closing means permanent cleanup is underway, and Closed requires a new client to connect again
 *
 * @category Client and lifecycle
 */
export type ConnectionState = "Disconnected" | "Connecting" | "Connected" | "Recovering" | "Closing" | "Closed"

/**
 * The resource category to inspect or clear in the client's local cache, not a remote resource identifier
 *
 * @category Caching
 */
export type CacheKind =
    | "messages"
    | "guilds"
    | "members"
    | "roles"
    | "channels"
    | "users"
    | "directMessages"
    | "emojis"
    | "stickers"
    | "voiceStates"

/** Maps each cache category to the snapshot returned by its local lookup and enumeration methods.
 * Message snapshots use this client's selected message fields
 *
 * @category Caching
 */
export interface CachedResources<M extends MessageCore = Message> {
    /** Messages encountered by eligible REST calls or gateway events */
    readonly messages: M
    /** Community identity and settings, without a preloaded member or role list */
    readonly guilds: Guild
    /** Individual community memberships */
    readonly members: GuildMember
    /** Community role definitions */
    readonly roles: GuildRole
    /** Community channels, distinct from private conversations */
    readonly channels: GuildChannel
    /** Public account profiles, not partial message authors */
    readonly users: User
    /** Direct-message and group direct-message conversations */
    readonly directMessages: DirectMessageChannel
    /** Community emoji metadata, not image bytes */
    readonly emojis: GuildEmoji
    /** Community sticker metadata, not image bytes */
    readonly stickers: GuildSticker
    /** Community voice states keyed by guildId:connectionId */
    readonly voiceStates: VoiceState
}

/**
 * Limit the snapshots returned by one local cache enumeration, without fetching missing resources
 *
 * @category Caching
 */
export interface CacheEntriesOptions {
    /** Maximum snapshots to return, from 1 through 1,000, default 100 */
    readonly limit?: number
}

/** Current snapshot count and accounted bytes for one local cache category, with running lookup and eviction totals since the client was created.
 * These values measure SDK retention, not how many resources exist remotely or how much process memory is used.
 * A disabled category reports zero for every total
 *
 * @category Caching
 */
export interface CacheDiagnostic {
    /** Whether this category was configured when the client was created. A Closing/Closed client accepts no further snapshots */
    readonly configured: boolean
    /** Snapshots still held by the SDK after expired entries are removed */
    readonly retainedEntries: number
    /** Accounted UTF-8 JSON bytes of retained snapshots, excluding JavaScript overhead and caller-held copies */
    readonly accountedBytes: number
    /** Configured client-wide entry bound, or null when this category was disabled */
    readonly maxEntries: number | null
    /** Configured client-wide accounted-byte bound, or null when this category was disabled */
    readonly maxBytes: number | null
    /** Local lookups, such as client.messages.get, that returned a snapshot, including lookups the SDK makes itself */
    readonly hits: number
    /** Local lookups that found no snapshot, including one that had just expired */
    readonly misses: number
    /** Snapshots this category removed on its own, by reason.
     * Removal by events, writes, cache.delete, clears, connection gaps and shutdown is not counted
     */
    readonly evictions: {
        /** Least recently used snapshots removed to make room within maxEntries or maxBytes */
        readonly capacity: number
        /** Snapshots removed because their maxAgeMs passed */
        readonly expiry: number
    }
}

/**
 * Queued HTTP requests that wait for a rate limit, as diagnostics().rest.rateLimitHold reports them at the moment of the call.
 * Once a hold lasts a second, the client also logs it once with code ratelimit.queueHeld, at most once a minute per reason.
 * Requests that wait only for a free slot or a retry backoff are not counted
 *
 * @category Logging and diagnostics
 */
export interface RestRateLimitHold {
    /** Why they wait: "global" for a global limit Fluxer declared, which a supervisor shares with its other children,
     * "client" for a pause of this client after a 429 that named no limit, such as one from a proxy, including the wait
     * for the one request that shows whether it has passed and the slower pace after it, and "route" when only learned
     * route limits hold them
     */
    readonly reason: "global" | "client" | "route"
    /** Queued requests that wait for any rate limit, including route limits during a global or client pause */
    readonly requests: number
    /** Milliseconds until the longest known wait among them ends, rounded up. 0 while they wait only for the request
     * that tests a client pause
     */
    readonly waitMs: number
    /** Method and route template with IDs replaced, such as "POST /channels/:id/messages", of the route with the most
     * requests waiting for its own limit, or null when none waits for a route limit
     */
    readonly route: string | null
}

/** Inspect this client's current connection state, occupied request slots and cache usage.
 * These local values do not describe other processes or guarantee that a later request can start or the gateway will stay ready.
 * Diagnostics include no token, raw request path, resource ID or cached payload. A rate-limit hold may name a method and route template with IDs replaced
 *
 * @category Logging and diagnostics
 */
export interface ClientDiagnostics {
    /** Current aggregate client lifecycle state, not an event history or a readiness promise */
    readonly state: ConnectionState
    /** Slowest current shard heartbeat round-trip time in milliseconds, or null under ClientState.gatewayLatencyMs availability rules */
    readonly gatewayLatencyMs: number | null
    /** Current locally owned shard state only, in configured local order.
     * Empty for an automatically sized client until its first connect has chosen the plan
     */
    readonly shards: readonly ShardState[]
    /** HTTP requests running or waiting for a slot in this client.
     * Active values combine the rest.concurrency REST or upload slots, four per local shard by default, with the separate rest.mediaConcurrency media-download slots, four by default.
     * Queued JSON bytes exclude attachment transfers and do not measure heap or process memory
     */
    readonly rest: {
        /** Requests currently using either the REST/upload pool or the media-download pool */
        readonly activeRequests: number
        /** Combined active-request capacity of those two pools */
        readonly activeCapacity: number
        /** Requests waiting for a local request slot */
        readonly queuedRequests: number
        /** Maximum queued requests shared by both pools */
        readonly queuedCapacity: number
        /** Accounted JSON-body bytes of queued requests, excluding attachment transfer bytes */
        readonly queuedJsonBytes: number
        /** Maximum accounted JSON-body bytes allowed in the shared queue */
        readonly queuedJsonByteCapacity: number
        /** Why queued requests wait for a rate limit at this moment, or null when none does */
        readonly rateLimitHold: RestRateLimitHold | null
    }
    /** Attachment transfer reservations across queued and active uploads, not caller buffers or remote temporary storage */
    readonly uploads: {
        /** Attachment transfer bytes currently reserved by queued and active work */
        readonly reservedBytes: number
        /** Configured maximum transfer-byte reservation for this client */
        readonly byteCapacity: number
    }
    /** Local request slots shared by fresh counts and member streams, not provider worker occupancy or a cross-process quota */
    readonly gatewayRequests: {
        /** Logical count requests and member streams currently holding shared local slots */
        readonly activeRequests: number
        /** Maximum logical requests allowed concurrently by this client */
        readonly activeCapacity: number
    }
    /** Current event sources, collectors and running callbacks owned by this client, not process memory or a shared quota.
     * Counts exclude other clients and application tasks outside SDK event handlers
     */
    readonly events: {
        /**
         * Whether event intake is open. False as soon as shutdown stops accepting events, even while the gateway
         * stays Connected during a drain. Older diagnostics sources may omit this flag
         */
        readonly accepting?: boolean
        /** Open event sources, including subscriptions, event streams and single-event waits */
        readonly subscriptions: number
        /** Registered message collectors, including collectors waiting for matching messages */
        readonly messageCollectors: number
        /** Registered reaction collectors, including collectors waiting for matching reactions */
        readonly reactionCollectors: number
        /** Subscription callbacks currently executing, excluding idle subscriptions and collector filters */
        readonly activeHandlers: number
        /** Events currently buffered across all open event sources waiting to be read or handled */
        readonly queuedEvents: number
        /** Accounted bytes currently buffered across all open event sources */
        readonly queuedBytes: number
    }
    /** Accounting for each local cache category.
     * Closure releases retained snapshots but leaves configured capacity values available for inspection
     */
    readonly caches: Readonly<Record<CacheKind, CacheDiagnostic>>
    /** Running totals of failures, drops, retries, waits and reconnects since creation, including work the logs summarized or suppressed */
    readonly counters: ClientCounters
}

/** Observe a client's current gateway state in either API without starting a connection */
export interface ClientState {
    /** Current connection state, controlled by the SDK rather than the consumer */
    readonly state: ConnectionState
    /**
     * The receipt of the most recently accepted event, as EventContext.receipt numbers events, or 0 before the first.
     * It is read live, counts every event the client accepted whether or not a handler receives it, and is not reset
     * by reconnects. Events refused during a draining shutdown get no receipt.
     * Work that is not an event, such as a timer or a command's follow-up, can use it to find its place in the event
     * order: Record it when the work starts, and treat any event whose receipt is larger as newer than the work, such as
     * a later edit that makes the work's result stale.
     * Under a supervisor each child process numbers its own events, so values from different processes cannot be
     * compared
     *
     * @example
     * ```ts
     * import type { Client } from "@neontechspace/fluxerly"
     * const edited = new Map<string, number>()
     * export function trackEdits(client: Client) {
     *     return client.on("messageUpdate", (message, _signal, context) => void edited.set(message.id, context.receipt))
     * }
     * export async function summarize(client: Client, messageId: string, work: () => Promise<string>) {
     *     const startedAt = client.lastReceipt
     *     const summary = await work()
     *     // An edit accepted after the work started makes the summary stale
     *     return (edited.get(messageId) ?? 0) > startedAt ? undefined : summary
     * }
     * ```
     */
    readonly lastReceipt: number
    /**
     * The slowest current heartbeat round-trip time in milliseconds across this client's gateway shards.
     * Null unless the client is Connected and every local shard has a current heartbeat acknowledgement.
     * Connection loss, recovery and shutdown clear the affected shard's measurement until its new connection receives an acknowledgement.
     * Zero is a valid measurement, not a marker for unavailable data
     */
    readonly gatewayLatencyMs: number | null
    /**
     * Frozen connection state and heartbeat measurements for this client's shards, in configured local ID order.
     * An unsharded client contains only shard ID zero until it moves to automatic sharding, and an automatically sized
     * client contains none until its first connect has chosen the plan. Both contain the new plan's shards after a move.
     * Inspect this to identify a recovering shard even while other shards remain ready.
     * It excludes shards owned by other processes and does not establish whole-bot state or cross-process ordering
     */
    readonly shards: readonly ShardState[]
    /**
     * Return the ID of this client's shard that receives a community's gateway events, or undefined when another
     * process owns that shard. Fluxer calls a community a guild, so the argument is a guild ID.
     * An automatically sized client returns undefined until its first connect has chosen the plan, and the answer can
     * change when automatic sharding moves to a larger plan, including the first move of a client without sharding
     * settings.
     * The snowflakes.shardFor helper computes the same routing for any plan.
     * Throws ConfigurationError when the ID is not a decimal string
     */
    shardIdForGuild(guildId: string): number | undefined
}

/**
 * Choose how shutdown treats work that is still running, in both entry points
 *
 * @category Client and lifecycle
 */
export interface ShutdownOptions {
    /**
     * Milliseconds to let running work finish before shutdown cancels it, an integer from 0 through 2,147,483,647.
     * The default 0 cancels running handlers at once. The runBot function drains for 5,000 ms by default when asked to stop
     *
     * During the drain the client accepts no new events. New subscriptions and event waits start closed, as after shutdown.
     * Running handlers and commands continue, events already waiting in on handler queues still run, and REST requests
     * continue, including new ones that handlers send. Scheduled task runs in progress continue, while tasks start no new
     * run and new tasks are refused. The gateway may remain Connected, but diagnostics().events.accepting and
     * health probe readiness become false immediately. Liveness stays true until Closed.
     * Dispatches refused during the drain leave gateway caches and the saved Resume sequence unchanged.
     * A restart with a session store can receive them only if Fluxer still retains and replays them.
     * Work already accepted is not retried, even when it runs out of time.
     * The drain ends as soon as no handler or scheduled task is running, no event is waiting and no REST request is in
     * progress, logging lifecycle.drained, or when the time runs out. Then shutdown continues as usual and cancels what is
     * left, logging how many handlers, events, tasks and requests it cut off as a lifecycle.drainTimedOut Warn record.
     * Collectors and subscribe subscriptions receive no events during the drain and end with the shutdown.
     * A shutdown call while another is in progress shares that shutdown and its drain
     *
     * A default API handler or scheduled task that awaits a draining shutdown of its own client keeps the drain waiting
     * until the time runs out, so start the shutdown without awaiting it there. A drain does not wait for a default API
     * collector callback, which may await it. A native handler, collector callback or scheduled task that calls shutdown
     * ends at once, and the drain continues for the other work.
     * An invalid value throws ConfigurationError in the default API and dies with it in the Effect API, before shutdown starts
     */
    readonly drainMs?: number
}

/**
 * Choose when client.schedule runs a task, in both entry points. Without options the task runs once, as soon as possible
 *
 * @category Client and lifecycle
 */
export interface ScheduleOptions {
    /**
     * Milliseconds before the first run, an integer from 0 through 2,147,483,647.
     * A repeating task waits intervalMs by default, like an interval timer, and a task that runs once waits 0
     */
    readonly delayMs?: number
    /**
     * Repeat the task, waiting this many milliseconds after each run ends before the next one starts, an integer from 1
     * through 2,147,483,647. Runs therefore never overlap. Without it the task runs once
     */
    readonly intervalMs?: number
    /**
     * Name of the task, 1 through 100 characters without control characters. A failed run's lifecycle.taskFailed record
     * names it in its message and fields.task, and its FailureReport in taskName, so failures of different tasks stay
     * apart. Without it a failed run is reported as an unnamed task
     */
    readonly name?: string
}

/** Settings for one remote operation: Its deadline. Methods document what their deadline covers beyond these rules.
 * Effect operations are cancelled by interrupting their fiber
 *
 * @category Options
 */
export interface RequestOptions {
    /** Total milliseconds for this call, an integer from 1 through 2,147,483,647.
     * For a bot client's REST calls it covers local queueing, rate-limit waits, retries and HTTP, and defaults to the
     * client's rest.defaultTimeoutMs, 30,000 unless configured. Calls outside a bot client's REST settings, such as
     * standalone webhook clients, OAuth, instance discovery and gateway counts, default to 30,000.
     * Owned cleanup is awaited afterward, so the call can finish later than this deadline
     */
    readonly timeoutMs?: number
}

/** Settings for a remote mutation that Fluxer can record in the community audit log: Its deadline and an optional reason
 *
 * @category Options
 */
export interface AuditedRequestOptions extends RequestOptions {
    /** Optional audit-log reason, 1–512 UTF-16 code units after U+000C and U+202E removal and trimming, in any language.
     * Fluxer silently drops a reason outside that range, so the SDK fails it locally. The trimmed reason is sent.
     * Sent only as the X-Audit-Log-Reason header, percent-encoded in UTF-8, which Fluxer decodes back to the reason.
     * Control characters, line separators and lone surrogates fail before dispatch. Omission sends no header. Never included in SDK errors or diagnostics.
     * Header delivery does not guarantee that Fluxer stores the reason in an audit entry. Methods name the known paths that do not
     */
    readonly auditReason?: string
}

/** Add cancellation to a default-API operation with an AbortController's signal.
 * Aborting affects this operation's owned work, not unrelated calls
 *
 * @category Options
 */
export interface OperationOptions {
    /**
     * Pass an AbortController's signal to cancel this operation and await its required cleanup.
     * An already-aborted signal cancels before the operation takes ownership.
     * For connect it controls startup only, so aborting after READY does not close the established connection.
     * For an accepted run it controls the full client lifetime, but waitForClose cancels only that observer.
     * Cancellation cannot undo a dispatched server mutation, and a later abort cannot undo completed work.
     * A malformed signal returns ConfigurationError with field signal before work starts, or on a lazy iterator's first next.
     * Throwing signal accessors or listener methods are application faults rather than typed input failures, rejected as
     * SdkDefect with code application.defect and the thrown value as its cause.
     * Shutdown does not accept a signal
     */
    readonly signal?: OperationSignal
}

/** The AbortSignal members used by default-API operations.
 * A standard AbortController provides this shape without requiring DOM types in the TypeScript project
 *
 * @category Options
 */
export interface OperationSignal {
    /** Whether cancellation has already been requested */
    readonly aborted: boolean
    /** Register the callback that requests operation cancellation when the signal aborts */
    addEventListener(
        type: "abort",
        listener: () => void,
        options?: {
            /** Remove this listener automatically after its first abort event */
            once?: boolean
        },
    ): void
    /** Remove the operation's callback when its observation ends */
    removeEventListener(type: "abort", listener: () => void): void
}

/**
 * Options for `client.presence.set` controlling whether an identical outgoing presence payload is resent
 *
 * @category Client and lifecycle
 */
export interface PresenceSetOptions {
    /**
     * Send the gateway presence update even when it matches the last requested status and custom status.
     * Defaults to false, which skips redundant gateway frames when the requested payload is unchanged
     */
    readonly force?: boolean
}

/**
 * Input selecting the community, acting member and optional target member or channel for `permissions.fetchSnapshot`
 *
 * @category Roles and permissions
 */
export interface AuthoritySnapshotInput {
    /** Decimal community ID to inspect */
    readonly guildId: string
    /** Decimal user ID of the acting member, such as the command author */
    readonly actorId: string
    /** Optional decimal user ID of a target member to evaluate permissions and role hierarchy against */
    readonly targetId?: string
    /** Optional decimal channel or thread ID to evaluate channel-scoped permission bits in */
    readonly channelId?: string
    /**
     * Read guild, member, role and channel snapshots from enabled caches before fetching missing observations remotely.
     * When cached roles omit any role held by the actor, bot or target member, the loader refreshes the community role
     * list once. Defaults to false, which fetches every required snapshot fresh
     */
    readonly preferCache?: boolean
}

/**
 * Frozen single-pass authority snapshot returned by `permissions.fetchSnapshot`, combining guild, role, member and
 * optional channel snapshots with computed permission bits and optional role-hierarchy verdicts
 *
 * @category Roles and permissions
 */
export interface AuthoritySnapshot {
    /** Community snapshot used for ownership and permission calculations */
    readonly guild: Guild
    /** Frozen community role list used for permission and hierarchy calculations */
    readonly roles: readonly GuildRole[]
    /** Acting member snapshot */
    readonly actor: GuildMember
    /** Bot member snapshot in this community */
    readonly bot: GuildMember
    /** Target member snapshot when `targetId` was supplied */
    readonly target?: GuildMember
    /** Channel or thread snapshot when `channelId` was supplied */
    readonly channel?: GuildChannel
    /** Parent channel snapshot when `channel` is a thread */
    readonly parentChannel?: GuildChannel
    /** Calculated permission flags for `actor`, scoped to `channel` when supplied */
    readonly actorBits: bigint
    /** Calculated permission flags for `bot`, scoped to `channel` when supplied */
    readonly botBits: bigint
    /** Calculated permission flags for `target` when `targetId` was supplied */
    readonly targetBits?: bigint
    /** Whether `actor` outranks `target` in role hierarchy when `targetId` was supplied */
    readonly actorCanManageTarget?: boolean
    /** Whether `bot` outranks `target` in role hierarchy when `targetId` was supplied */
    readonly botCanManageTarget?: boolean
}

/**
 * Input for `members.fetchCanManageBoth`, checking both an acting member and the bot against a target member under one
 * shared set of guild, role and member reads
 *
 * @category Guilds and members
 */
export interface CanManageBothInput {
    /** Decimal community ID containing the actor, bot and target members */
    readonly guildId: string
    /** Decimal user ID of the acting member, such as the moderator who ran a command */
    readonly actorId: string
    /** Decimal user ID of the target member */
    readonly targetId: string
    /**
     * Read guild, member and role snapshots from enabled caches before fetching missing observations remotely.
     * Defaults to false, which fetches every observation fresh
     */
    readonly preferCache?: boolean
}

/**
 * Combined actor and bot role-hierarchy results returned by `members.fetchCanManageBoth`
 *
 * @category Guilds and members
 */
export interface CanManageBothResult {
    /** Whether the acting member outranks the target member in community role hierarchy */
    readonly actorCanManage: boolean
    /** Whether the bot member outranks the target member in community role hierarchy */
    readonly botCanManage: boolean
}

/**
 * Options for the unified reaction addition helper `onReactionAdd`
 *
 * @category Events and collectors
 */
export interface OnReactionAddOptions {
    /**
     * Skip reaction additions authored by this bot once the bot's own account ID is known from READY.
     * Defaults to false
     */
    readonly ignoreSelf?: boolean
}
