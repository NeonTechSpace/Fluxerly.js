/**
 * Public types of the testing entry points, shared by the default and native test clients.
 * Invariant: This module declares types only and imports nothing that needs Node.js or Effect declarations, so both
 * testing entry points compile in consumers that lack those type packages, as their main entry points do.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import type { GatewayErrorData } from "../../gateway-payloads.js"
import type { RestOperationObservation } from "../../observer.js"
import type { TransportOptions } from "../../rest.js"
import type {
    Fixtures,
    WireAuditLogEntry,
    WireChannel,
    WireDmChannel,
    WireGuild,
    WireGuildCreate,
    WireMember,
    WireMessage,
    WireOverrides,
    WirePermissionOverwrite,
    WireRole,
    WireThread,
    WireUser,
    WireWebhook,
} from "./fixtures.js"

/**
 * Settings that only test clients accept, alongside the usual client options
 *
 * @category Testing
 */
export interface TestSettings {
    /** Token passed to the client, default the fixture token. The fake transport never sends it anywhere */
    readonly token?: string
    /** Bot account the test gateway reports in READY, default the test client's fixtures.botUser() */
    readonly user?: WireUser
    /**
     * Heartbeat interval in milliseconds sent in HELLO, default 41,250 as on hosted Fluxer.
     * The client heartbeats on its own timer, which shutdown stops
     */
    readonly heartbeatIntervalMs?: number
    /**
     * Seeded in-memory community attached to this test client, default omitted so unmatched REST requests keep
     * returning HTTP 404. Pass true for the default seeded world, a {@link TestWorldOptions} object to customize it,
     * or an existing {@link TestWorld} created with createTestWorld(). When supplied, the test client shares the
     * world's fixtures and bot account unless options.user overrides it, installs the world's REST routes and exposes
     * the attached world on test.world
     */
    readonly world?: boolean | TestWorld | TestWorldOptions
}

/**
 * Choose the shard that receives an emitted dispatch or Gateway Error frame
 *
 * @category Testing
 */
export interface TestEmitOptions {
    /**
     * Local shard ID that receives the dispatch or Gateway Error frame.
     * By default a payload with a guild_id, or a guild create, update or delete payload, goes to the shard Fluxer routes
     * that community to, (guild_id >> 22) % totalShards, and any other payload goes to shard 0, which receives
     * direct-message traffic. ENTRANCE_SOUND_PLAY and VOICE_CHANNEL_EFFECT_SEND with a guild_id go to every connected
     * shard, because Fluxer sends them to the bot's account. The client delivers entranceSoundPlay and
     * voiceChannelEffectSend once, on the community's shard, while raw receives every copy.
     * A Gateway Error frame goes to shard 0
     */
    readonly shardId?: number
}

/**
 * Choose how the test gateway ends one shard's connection
 *
 * @category Testing
 */
export interface TestDisconnectOptions {
    /** Local shard ID whose connection closes, default 0 */
    readonly shardId?: number
    /**
     * WebSocket or gateway close code the client receives, default 4000 (unknown error), after which the SDK reconnects
     * and resumes. Every recoverable code resumes the same session, including 4007 (invalid sequence), so the shard's
     * sessionEpoch stays the same. Use endSession to start a new session. A fatal code such as 4004 ends the client's
     * connection lifetime instead
     */
    readonly code?: number
    /**
     * Whether the test gateway forgets the shard's session before it closes the connection, default false.
     * The client's Resume then gets Invalid Session, as when Fluxer no longer holds the session, so the client identifies a
     * new session. The shard's sessionEpoch increases, the next event's context shows the higher value, and the SDK runs
     * the same cache release and new-session handling as after a real session loss.
     * A value that is not a boolean throws ConfigurationError. A fatal code still ends the client's connection
     * lifetime, so combine this option with a recoverable code
     */
    readonly endSession?: boolean
}

/**
 * One gateway command a client sent to the test gateway, in send order.
 * Identify and Resume carry "[redacted]" in place of the token
 *
 * @category Testing
 */
export interface TestGatewayCommand {
    /** Shard that sent the command, or null when it came before the socket identified or resumed */
    readonly shardId: number | null
    /** Gateway opcode, such as 2 for Identify, 3 for Presence Update or 8 for Request Guild Members */
    readonly op: number
    /** Command data as sent, parsed from JSON */
    readonly d: unknown
}

/**
 * Select the client gateway commands a registered test gateway route matches.
 * A number matches commands with that gateway opcode, such as 8 for Request Guild Members or 15 for Request Guild
 * Counts, and a function decides from the whole recorded command
 *
 * @category Testing
 */
export type TestGatewayCommandMatcher = number | ((command: TestGatewayCommand) => boolean)

/**
 * Controls passed to a test gateway command handler to answer a client gateway command with dispatches or Gateway Error
 * frames. Both methods default options.shardId to the shard that sent the command when that shard is known
 *
 * @category Testing
 */
export interface TestGatewayCommandControls {
    /**
     * Deliver one gateway dispatch to the command's shard (or options.shardId when supplied), with the next sequence
     * number
     */
    emit(type: string, payload: unknown, options?: TestEmitOptions): void
    /**
     * Deliver one opcode 12 Gateway Error frame to the command's shard (or options.shardId when supplied, falling back
     * to shard 0 before a shard is identified)
     */
    emitGatewayError(data: GatewayErrorData, options?: TestEmitOptions): void
}

/**
 * Respond to a matched client gateway command. Invoked in a microtask after the command is recorded.
 * A returned promise is tracked so idle and say wait for it to finish. A synchronous throw or rejected promise is
 * logged under code testing.commandHandlerFailed
 *
 * @category Testing
 */
export type TestGatewayCommandHandler = (
    command: TestGatewayCommand,
    controls: TestGatewayCommandControls,
) => void | Promise<void>

/**
 * One registered gateway command route. Registrations are searched newest first, so a later registration overrides an
 * earlier one for commands both match
 *
 * @category Testing
 */
export interface TestGatewayRoute {
    /** Commands this registration matched so far, in order */
    commands(): readonly TestGatewayCommand[]
    /**
     * Resolve with the next command this registration matches. Each call returns a different command, in order, so a
     * command that arrived before the call is returned at once.
     * Without timeoutMs the wait has no SDK deadline, so it can run forever unless the test runner stops the test.
     * With timeoutMs the promise rejects with TestTimeoutError when no matching command arrives in time.
     * It rejects with ClientClosedError when the test client shuts down first. Invalid options throw ConfigurationError
     */
    next(options?: TestWaitOptions): Promise<TestGatewayCommand>
    /** Stop matching commands. Earlier matching registrations apply again */
    remove(): void
}

/**
 * Intercept and observe client gateway commands on a test client, such as Request Guild Members (opcode 8), Request
 * Guild Counts (opcode 15) or Voice State Update (opcode 4)
 *
 * @category Testing
 */
export interface TestGateway {
    /**
     * Register a route matching client gateway commands by opcode or predicate, with an optional handler to emit
     * response dispatches or Gateway Error frames. The newest active matching registration wins for each command.
     * Passing no handler records matched commands for commands() and next() without replying.
     * Invalid matchers or handlers throw ConfigurationError
     */
    onCommand(matcher: TestGatewayCommandMatcher, handler?: TestGatewayCommandHandler): TestGatewayRoute
}

/**
 * One attachment part of a recorded multipart request
 *
 * @category Testing
 */
export interface TestRequestFile {
    /** Form field name, such as files[0] */
    readonly field: string
    /** Uploaded file name */
    readonly filename: string
    /** Declared content type */
    readonly contentType: string
    /** Size in bytes */
    readonly size: number
    /** Return a fresh copy of the uploaded attachment bytes */
    bytes(): Uint8Array
    /** Decode the uploaded attachment bytes as UTF-8 text */
    text(): string
}

/**
 * One HTTP request a test client sent, as recorded by the test transport and passed to response handlers.
 * The record never contains the Authorization header, and a webhook token in the path reads "[redacted]".
 * Inspect the non-enumerable response fields after the operation settles. They are absent on matcher inputs and
 * dry-run writes. Test clients and bots keep a separate record for each attempt, including retries
 *
 * @category Testing
 */
export interface TestRequest {
    /** Upper-case HTTP method */
    readonly method: string
    /** Absolute request URL, including the query string */
    readonly url: string
    /**
     * Fluxer API path after the /v1 prefix and without the query string, such as /channels/1/messages.
     * Requests to other origins, such as media downloads, use the absolute URL without its query string
     */
    readonly path: string
    /** Query parameters. A repeated parameter keeps its last value */
    readonly query: Readonly<Record<string, string>>
    /** Request headers with lower-case names, without authorization */
    readonly headers: Readonly<Record<string, string>>
    /**
     * Request body: Parsed JSON for JSON requests, the parsed payload_json part of a multipart upload, the text of any
     * other body, or undefined when the request has none
     */
    readonly body: unknown
    /** Attachment parts of a multipart upload, empty for other requests */
    readonly files: readonly TestRequestFile[]
    /**
     * Whether a registered response answered the request. False means the test transport answered it itself, with the
     * automatic reply to a message send, a message edit or GET /gateway/bot, or otherwise with the default 404
     */
    readonly matched: boolean
    /** HTTP status before decoding, undefined when no response arrived */
    readonly responseStatus?: number
    /** REST outcome after decoding and cleanup. An unreadable 2xx response to a typed message send yields "unknown" */
    readonly outcome?: RestOperationObservation["outcome"]
    /** Top-level decimal ID of a successful JSON response, when present */
    readonly responseId?: string
    /** Confirmed channel message at creation, retained even after a later edit or deletion */
    readonly sentMessage?: WireMessage
    /** Confirmed channel message returned by an edit, before any subsequent changes */
    readonly editedMessage?: WireMessage
}

/**
 * Select the requests a registered response answers.
 * A string is "METHOD /path" or "/path" for any method, where a :name segment matches any single path segment, such as
 * "POST /channels/:id/messages". A string starting with http matches an absolute URL on another origin.
 * A RegExp is tested against the path. An object combines an optional method with a string or RegExp path,
 * and a function decides from the whole request
 *
 * @category Testing
 */
export type TestRequestMatcher =
    | string
    | RegExp
    | {
          /** HTTP method to match, case-insensitive. Omit it to match every method */
          readonly method?: string
          /** Path pattern with the string or RegExp rules above */
          readonly path: string | RegExp
      }
    | ((request: TestRequest) => boolean)

/**
 * A response description. Omitted fields default to status 200 with a JSON body, or status 204 when body is omitted.
 * A Response object is used unchanged for bodies that are not JSON
 *
 * @category Testing
 */
export type TestResponse =
    | {
          /** HTTP status from 200 through 599 */
          readonly status?: number
          /** Response headers, such as Retry-After or X-RateLimit-Bucket */
          readonly headers?: Readonly<Record<string, string>>
          /** Value sent as the JSON response body, usually a wire fixture. Omit it for an empty body */
          readonly body?: unknown
      }
    | Response

/**
 * Compute a response from the recorded request. A returned promise may settle later, and a handler that throws or
 * rejects makes the request fail as a network error, which the client reports like any transport failure.
 * That does not always fail the test, so check request contents with next() or requests() after the call instead
 *
 * @category Testing
 */
export type TestResponder = (request: TestRequest) => TestResponse | Promise<TestResponse>

/**
 * One registered response. Registrations are searched newest first, so a later registration overrides an earlier one
 * for the requests both match
 *
 * @category Testing
 */
export interface TestRoute {
    /** Requests this registration answered so far, in order */
    requests(): readonly TestRequest[]
    /**
     * Wait for the next request this registration answers. Each invocation returns a different request, in order, so a
     * request that arrived earlier is returned at once.
     * Without timeoutMs the wait has no SDK deadline, so it can run forever unless the test runner stops the test
     *
     * @remarks
     * With timeoutMs the promise rejects with TestTimeoutError when no request arrives in time.
     * Rejects with ClientClosedError when the test client shuts down first. Invalid options throw ConfigurationError
     */
    next(options?: TestWaitOptions): Promise<TestRequest>
    /** Stop answering requests. Earlier matching registrations apply again. Without a match, message sends and edits
     * receive automatic message replies, GET /gateway/bot recommends one shard, and other requests receive the default 404
     */
    remove(): void
}

/**
 * The HTTP side of a test client for other clients that a bot opens itself, such as a webhook client.
 * Pass it as their transport option, or its fetch function to an Edge client. Their requests get the answers of the
 * attached world and of registered responses, appear in requests() and end when the test client shuts down
 *
 * @category Testing
 */
export type TestTransport = Required<Pick<TransportOptions, "fetch">>

/**
 * Limit how long a test wait, such as TestRoute.next, idle, say or react, may take
 *
 * @category Testing
 */
export interface TestWaitOptions {
    /**
     * Milliseconds before the wait fails with TestTimeoutError, an integer from 1 through 2,147,483,647.
     * Omit it to wait without an SDK deadline, which can run forever unless the test runner stops the test.
     * The timeout uses real timers, so it still fires when a test fakes timers.
     * Any other key, such as a misspelled timeoutMs, throws ConfigurationError
     */
    readonly timeoutMs?: number
}

/**
 * A one-shot request gate returned by TestRest.hold, suspending one matching HTTP request until the test releases or
 * rejects it
 *
 * @category Testing
 */
export interface TestHold {
    /** Promise resolving with the intercepted request once it arrives, or rejecting with ClientClosedError on shutdown */
    readonly request: Promise<TestRequest>
    /** Answer the held request with a response description or Response, defaulting to HTTP 204 */
    release(response?: TestResponse): void
    /** Fail the held request with a network error */
    reject(error?: unknown): void
    /** Stop waiting for a request before one matches. Does nothing after a request has been held */
    remove(): void
}

/**
 * Options for waitForHandled: Optional event predicate and real-time timeout
 *
 * @category Testing
 */
export interface TestWaitForHandledOptions<A = unknown> extends TestWaitOptions {
    /** Optional predicate selecting which occurrence of the event to wait for */
    readonly filter?: (event: A) => boolean
}

/**
 * One entry in a recorded or scrubbed gateway dispatch tape passed to replay().
 * Accepts Fluxerly's capture shape (`{ event, payload }`), `{ type, payload }` or raw gateway frames (`{ t, d }`),
 * with optional deterministic clock spacing via delayMs or atMs
 *
 * @category Testing
 */
export interface TestReplayEvent {
    /** Fluxer wire dispatch name, such as MESSAGE_CREATE (as in scrubbed gateway capture fixtures) */
    readonly event?: string
    /** Alias for event naming the Fluxer wire dispatch type */
    readonly type?: string
    /** Wire dispatch name alias matching raw gateway frames */
    readonly t?: string
    /** Wire dispatch body */
    readonly payload?: unknown
    /** Wire dispatch body alias matching raw gateway frames */
    readonly d?: unknown
    /** Relative delay in milliseconds to advance before delivering this event */
    readonly delayMs?: number
    /** Absolute offset in milliseconds from replay start before delivering this event */
    readonly atMs?: number
    /** Optional target shard ID for this dispatch */
    readonly shardId?: number
}

/**
 * Options controlling deterministic gateway tape replay on a test client
 *
 * @category Testing
 */
export interface TestReplayOptions extends TestWaitOptions {
    /** Default delay in milliseconds applied before each event after the first when an entry omits delayMs and atMs */
    readonly intervalMs?: number
    /** Whether to wait for the client to settle after each emitted event before advancing to the next, default true */
    readonly settleEach?: boolean
    /** Skip dispatches suppressed by the session's gateway.ignoredEvents instead of failing with ConfigurationError, default false */
    readonly skipIgnored?: boolean
}

/**
 * Built-in actor personas seeded in a {@link TestWorld}: Community owner, moderator, regular member and a
 * direct-message conversation with the owner
 *
 * @category Testing
 */
export type TestPersonaName = "owner" | "moderator" | "member" | "dm"

/**
 * One seeded actor in a {@link TestWorld}, pairing an account, optional guild membership and default channel
 *
 * @category Testing
 */
export interface TestPersona {
    /** Persona identifier, either a built-in name or a custom name configured in TestWorldOptions.personas */
    readonly name: string
    /** Account record for this persona */
    readonly user: WireUser
    /** Community membership for guild personas, omitted for direct-message personas */
    readonly member?: WireMember
    /** Default channel ID where this persona speaks */
    readonly channelId: string
    /** Community ID for guild personas, omitted for direct-message personas */
    readonly guildId?: string
}

/**
 * Choose the message a test bot's say or turn delivers and how long it waits for the bot to settle
 *
 * @category Testing
 */
export interface TestSayOptions extends TestWaitOptions {
    /**
     * Wire fields that replace the defaults of the delivered MESSAGE_CREATE payload, as in fixtures.message.
     * By default the message comes from the fixture set's human author in its default channel and community, or from
     * the selected world persona when persona is set. With an attached world, the mention fields come from the text as
     * on Fluxer, and everyone counts only when the persona has Mention Everyone. A message_reference makes the message
     * a reply to a stored one. Mention fields, type and referenced_message set here replace those results
     */
    readonly message?: WireOverrides<WireMessage>
    /**
     * World persona speaking this message: "owner", "moderator", "member", "dm" or any custom persona name configured
     * in TestWorldOptions.personas. Requires an attached world on the test bot and throws ConfigurationError in the
     * default API, or dies with it in the Effect API, when none is attached. Explicit fields in options.message
     * override the persona defaults
     */
    readonly persona?: TestPersonaName | (string & {})
}

/**
 * Identifies the message a test bot's react control targets: A message ID string, a wire message (such as one returned
 * by say), or an object with a message id and optional channel and guild IDs in camelCase or snake_case
 *
 * @category Testing
 */
export type TestReactionTarget =
    | string
    | Pick<WireMessage, "id" | "channel_id" | "guild_id">
    | {
          /** Message snowflake ID */
          readonly id: string
          /** Channel snowflake ID in camelCase, as on decoded Message objects */
          readonly channelId?: string
          /** Channel snowflake ID in snake_case, as on WireMessage objects */
          readonly channel_id?: string
          /** Guild snowflake ID in camelCase */
          readonly guildId?: string
          /** Guild snowflake ID in snake_case */
          readonly guild_id?: string
      }

/**
 * Choose who reacts, whether a reaction is added or removed, and how long react waits for the bot to settle
 *
 * @category Testing
 */
export interface TestReactOptions extends TestWaitOptions {
    /** Whether to add or remove the reaction, default "add" */
    readonly action?: "add" | "remove"
    /**
     * World persona reacting to the message: "owner", "moderator", "member", "dm" or any custom persona name
     * configured in TestWorldOptions.personas. Requires an attached world on the test bot and throws ConfigurationError
     * in the default API, or dies with it in the Effect API, when none is attached
     */
    readonly persona?: TestPersonaName | (string & {})
    /** Explicit reacting account ID, overriding the persona or default human author */
    readonly userId?: string
    /** Explicit channel ID, overriding the target's channel and the persona or default channel */
    readonly channelId?: string
    /** Explicit community ID, overriding the target's community and the persona or default community */
    readonly guildId?: string
    /** Explicit reacting member payload attached to a guild reaction dispatch */
    readonly member?: WireMember
}

/**
 * Register fake Fluxer HTTP API responses for a test client.
 * Without a registration, message sends (POST /channels/:id/messages) and edits (PATCH /channels/:id/messages/:id)
 * receive an automatic reply: A message by the bot account that echoes the request's content, embeds, flags and tts,
 * with a new fixture ID for a send and the edited ID for an edit. GET /gateway/bot, which sizes automatic sharding,
 * recommends one shard. Other unmatched requests receive a Fluxer-shaped 404.
 * The echoed content is normalized as Fluxer stores it, without form feed (U+000C) or U+202E and with surrounding
 * whitespace trimmed. Decimal embed colors are returned as numbers, defaulting to zero. Invalid colors receive HTTP 400
 *
 * @category Testing
 */
export interface TestRest {
    /**
     * Answer matching requests with a fixed response or a handler's response until the registration is removed.
     * The newest matching registration wins, including over the automatic message replies.
     * Invalid matchers or responses throw ConfigurationError
     *
     * @example
     * ```ts
     * import { createTestClient } from "@neontechspace/fluxerly/testing"
     * export function respondExample() {
     *     const test = createTestClient()
     *     test.rest.respond("GET /users/@me", { body: test.fixtures.botUser() })
     *     return test.rest.respond("POST /channels/:id/messages", (request) => ({
     *         body: test.fixtures.message({ content: String((request.body as { content?: unknown }).content) }),
     *     }))
     * }
     * ```
     */
    respond(matcher: TestRequestMatcher, response: TestResponse | TestResponder): TestRoute
    /**
     * Answer the next single matching request with a fixed response or a handler's response, then disarm synchronously
     * before invoking any response handler so concurrent matching requests cannot double-match.
     * The newest matching registration wins, including over earlier routes and automatic message replies.
     * Invalid matchers or responses throw ConfigurationError
     */
    respondOnce(matcher: TestRequestMatcher, response: TestResponse | TestResponder): TestRoute
    /**
     * Intercept and suspend the next single matching request until release() or reject() is called on the returned
     * handle. The route disarms synchronously on its first match. Invalid matchers throw ConfigurationError
     */
    hold(matcher: TestRequestMatcher): TestHold
}

/**
 * One message deletion observed during a test bot turn
 *
 * @category Testing
 */
export interface TestTurnDeletion {
    /** Channel snowflake ID containing the deleted message */
    readonly channelId: string
    /** Deleted message snowflake ID */
    readonly messageId: string
}

/**
 * One reaction mutation observed during a test bot turn
 *
 * @category Testing
 */
export interface TestTurnReaction {
    /** Target channel snowflake ID */
    readonly channelId: string
    /** Target message snowflake ID */
    readonly messageId: string
    /** Canonical emoji key (Unicode or "name:id"), empty string when clearing every reaction */
    readonly emoji: string
    /** Reaction mutation kind: Add, remove one user, clear one emoji or clear all reactions */
    readonly action: "add" | "remove" | "clear" | "clearAll"
    /** Target user ID for single-user reaction operations, or "@me" for the bot's own reaction */
    readonly userId?: string
}

/**
 * One member role change observed during a test bot turn
 *
 * @category Testing
 */
export interface TestTurnRoleChange {
    /** Community snowflake ID */
    readonly guildId: string
    /** Affected member account ID */
    readonly userId: string
    /** Role ID added or removed on single-role routes */
    readonly roleId?: string
    /** Complete replacement role ID list when updated via PATCH /guilds/:id/members/:userId */
    readonly roleIds?: readonly string[]
    /** Role mutation kind: Add one role, remove one role or replace the member's role set */
    readonly action: "add" | "remove" | "set"
}

/**
 * One channel edit or permission-overwrite change observed during a test bot turn
 *
 * @category Testing
 */
export interface TestTurnChannelEdit {
    /** Affected channel snowflake ID */
    readonly channelId: string
    /** Channel mutation kind: Channel settings edit, overwrite upsert or overwrite removal */
    readonly action: "edit" | "setOverwrite" | "removeOverwrite"
    /** Parsed request body for edits and overwrite upserts */
    readonly body?: unknown
    /** Target role or member snowflake ID for overwrite mutations */
    readonly overwriteId?: string
}

/**
 * One ban or unban observed during a test bot turn
 *
 * @category Testing
 */
export interface TestTurnBan {
    /** Community snowflake ID */
    readonly guildId: string
    /** Affected account snowflake ID */
    readonly userId: string
    /** Moderation action kind: Ban or unban */
    readonly action: "ban" | "unban"
    /** Optional reason taken from the request body or X-Audit-Log-Reason header */
    readonly reason?: string
}

/**
 * One member kick observed during a test bot turn
 *
 * @category Testing
 */
export interface TestTurnKick {
    /** Community snowflake ID */
    readonly guildId: string
    /** Kicked member account snowflake ID */
    readonly userId: string
    /** Optional reason taken from the X-Audit-Log-Reason header */
    readonly reason?: string
}

/**
 * High-level summary returned by TestBot.turn(), grouping the incoming message and every successful bot reply, edit,
 * deletion, reaction, role change, channel edit, ban and kick recorded while the turn settled
 *
 * @category Testing
 */
export interface TestTurnResult {
    /** Incoming human message delivered to the bot during this turn */
    readonly message: WireMessage
    /** Confirmed message sends during this turn, in request order. Inspect requests() for rejected or uncertain attempts */
    readonly replies: readonly WireMessage[]
    /** Confirmed message edits during this turn, in request order */
    readonly edits: readonly WireMessage[]
    /** Message deletions performed during this turn (2xx single and bulk deletes), in order */
    readonly deletions: readonly TestTurnDeletion[]
    /** Reaction additions, removals and clears performed during this turn, in order */
    readonly reactions: readonly TestTurnReaction[]
    /** Member role additions, removals and replacements performed during this turn, in order */
    readonly roleChanges: readonly TestTurnRoleChange[]
    /** Channel settings edits and permission-overwrite updates performed during this turn, in order */
    readonly channelEdits: readonly TestTurnChannelEdit[]
    /** Bans and unbans performed during this turn, in order */
    readonly bans: readonly TestTurnBan[]
    /** Kicks performed during this turn, in order */
    readonly kicks: readonly TestTurnKick[]
}

/**
 * The seeded one-to-one conversation in a test world
 *
 * @category Testing
 */
export interface TestWorldDmChannel {
    /** Channel snowflake ID */
    readonly id: string
    /** Channel type, 1 for a direct message */
    readonly type: 1
    /** Other participant accounts in the direct message */
    readonly recipients: readonly WireUser[]
    /** Channel name, null for a direct message */
    readonly name: string | null
    /** Icon hash, null for a direct message */
    readonly icon: string | null
    /** Owner ID, null for a direct message */
    readonly owner_id: string | null
    /** Latest message ID, or null when none is known */
    readonly last_message_id: string | null
}

/**
 * Current bot application metadata in the wire shape of GET /oauth2/applications/@me
 *
 * @category Testing
 */
export interface TestWorldApplication {
    /** Application snowflake ID */
    readonly id: string
    /** Application name */
    readonly name: string
    /** Application icon hash, or null when unset */
    readonly icon: string | null
    /** Application description, or null when unset */
    readonly description: string | null
    /** Whether anyone may invite the bot */
    readonly bot_public: boolean
    /** Whether installation requires an OAuth2 code grant */
    readonly bot_require_code_grant: boolean
    /** Public verification key reported by Fluxer */
    readonly verify_key: string
    /** Account that owns the application */
    readonly owner: WireUser
}

/**
 * Snapshot of one emoji's reactions on a message in a {@link TestWorld}
 *
 * @category Testing
 */
export interface TestWorldReactionState {
    /** Canonical reaction emoji key, such as a Unicode string or "name:id" for a custom emoji */
    readonly emoji: string
    /** Total number of accounts reacting with this emoji */
    readonly count: number
    /** Whether the bot account currently holds this reaction */
    readonly byBot: boolean
    /** IDs of all accounts reacting with this emoji, in ascending snowflake order */
    readonly userIds: readonly string[]
}

/**
 * Observation emitted after a {@link TestWorld} REST route answers a request
 *
 * @category Testing
 */
export interface TestWorldHandledEvent {
    /** The recorded HTTP request the world route answered */
    readonly request: TestRequest
    /** HTTP status code returned by the world route */
    readonly status: number
    /** JSON response body returned by the world route, omitted for 204 responses */
    readonly body?: unknown
    /** Message created by a stateful POST /channels/:id/messages route */
    readonly sentMessage?: WireMessage
    /** Message updated by a stateful PATCH /channels/:id/messages/:id route */
    readonly editedMessage?: WireMessage
    /** Message ID removed by a DELETE /channels/:id/messages/:id route */
    readonly deletedMessageId?: string
    /** Recorded capability violation when enforceCapabilities flagged this write */
    readonly capabilityViolation?: TestWorldCapabilityViolation
}

/**
 * Declarative channel permission overwrite accepted by TestWorldOptions and TestWorldGuildOptions.
 * Accepts either wire values (type 0/1 with decimal string bitfields) or ergonomic SDK values (type "role"/"member"
 * with bigint bitfields). Passing "@everyone" as id resolves to the community's everyone role ID
 *
 * @category Testing
 */
export interface TestWorldChannelOverwrite {
    /** Target role or member snowflake ID, or "@everyone" for the community's default role */
    readonly id: string
    /** Overwrite target kind: 0 or "role" for a role, 1 or "member" for a member */
    readonly type: 0 | 1 | "role" | "member"
    /** Explicitly allowed permission bits as a bigint or decimal string, default 0n */
    readonly allow?: bigint | string
    /** Explicitly denied permission bits as a bigint or decimal string, default 0n */
    readonly deny?: bigint | string
}

/**
 * Declarative configuration for a built-in or custom persona in a {@link TestWorld}
 *
 * @category Testing
 */
export interface TestWorldPersonaConfig {
    /** Wire user overrides for this persona's account */
    readonly user?: WireOverrides<WireUser>
    /** Wire member overrides for this persona's community membership */
    readonly member?: WireOverrides<WireMember>
    /** Role IDs or role names assigned to this persona in the community */
    readonly roles?: readonly string[]
    /** Default channel ID where this persona speaks */
    readonly channelId?: string
    /** Community ID for guild personas */
    readonly guildId?: string
    /** Set true for a direct-message persona without community membership */
    readonly dm?: boolean
}

/**
 * A ban record stored in a {@link TestWorld}, in the wire shape returned by GET /guilds/:id/bans
 *
 * @category Testing
 */
export interface TestWorldBan {
    /** Banned account snapshot */
    readonly user: WireUser
    /** Acting moderator account ID */
    readonly moderator_id: string
    /** ISO 8601 time the ban was placed */
    readonly banned_at: string
    /** Optional ban reason, or null when unset */
    readonly reason: string | null
    /** ISO 8601 expiry time for temporary bans, or null for permanent bans */
    readonly expires_at: string | null
}

/**
 * One REST write flagged by {@link TestWorldCapabilitiesOptions} because the bot's declared capability mask omitted
 * one or more Fluxer permissions required by the route
 *
 * @category Testing
 */
export interface TestWorldCapabilityViolation {
    /** HTTP method of the flagged write */
    readonly method: string
    /** Fluxer API path of the flagged write */
    readonly path: string
    /** Permission names Fluxer requires for this write */
    readonly requiredPermissions: readonly string[]
    /** Required permission names absent from the bot's declared capability mask */
    readonly missingPermissions: readonly string[]
    /** Combined required permission bitmask */
    readonly requiredBits: bigint
    /** Declared capability bitmask configured on enforceCapabilities */
    readonly declaredBits: bigint
}

/**
 * Capability enforcement settings for a {@link TestWorld}, checking every REST write against a declared permission mask
 *
 * @category Testing
 */
export interface TestWorldCapabilitiesOptions {
    /** Declared permission bitmask the bot claims to require */
    readonly permissions: bigint
    /**
     * Whether undeclared writes are rejected with HTTP 403 MISSING_PERMISSIONS ("reject", default) or only recorded in
     * world.capabilityViolations() while allowing the write to proceed ("record")
     */
    readonly mode?: "reject" | "record"
}

/**
 * Options for seeding one community in a {@link TestWorld}, used by both createTestWorld and TestWorld.addGuild
 *
 * @category Testing
 */
export interface TestWorldGuildOptions {
    /** Overrides merged into the seeded community record */
    readonly guild?: WireGuild | WireOverrides<WireGuild>
    /**
     * Permission bitfield granted to the seeded Bot role. Defaults to ViewChannel, SendMessages, ReadMessageHistory,
     * AddReactions, EmbedLinks, AttachFiles and SendPolls. A supplied value replaces these defaults. The bot also
     * inherits the everyone role, which starts with ViewChannel, SendMessages, ReadMessageHistory and AddReactions.
     * With SELF_ASSIGNABLE_ROLES and a positive grant, the seeded role belongs to the bot and is managed.
     * Pass Permissions.Administrator explicitly to simulate an administrator
     */
    readonly botPermissions?: bigint | string
    /** Hierarchy position of the seeded Bot role, default 3 */
    readonly botPosition?: number
    /** Additional roles added alongside the seeded everyone, Moderator and Bot roles */
    readonly roles?: readonly (WireRole | WireOverrides<WireRole>)[]
    /** Permission overwrites applied to the community's default text channel */
    readonly overwrites?: readonly (WirePermissionOverwrite | TestWorldChannelOverwrite)[]
    /** Additional guild channels added alongside the seeded default text channel */
    readonly channels?: readonly (WireChannel | WireOverrides<WireChannel>)[]
    /** Additional active threads seeded in the community */
    readonly threads?: readonly (WireThread | WireOverrides<WireThread>)[]
    /** Additional guild members added alongside the seeded personas and bot member */
    readonly members?: readonly (WireMember | WireOverrides<WireMember>)[]
    /** Initial messages seeded into this community's default channel */
    readonly messages?: readonly (WireMessage | WireOverrides<WireMessage>)[]
    /** Initial bans seeded into this community */
    readonly bans?: readonly TestWorldBan[]
    /**
     * Webhooks seeded into this community, by default in its default channel and created by the community owner.
     * Each gets a fixture token unless the entry sets one
     */
    readonly webhooks?: readonly (WireWebhook | WireOverrides<WireWebhook>)[]
}

/**
 * Per-community state held inside a {@link TestWorld} for both the primary community and communities added via
 * TestWorldOptions.guilds or TestWorld.addGuild()
 *
 * @category Testing
 */
export interface TestWorldGuild {
    /** Seeded community record */
    readonly guild: WireGuild
    /** Bot account's membership in this community */
    readonly botMember: WireMember
    /** Default text channel in this community */
    readonly channel: WireChannel
    /** Community roles keyed by role ID */
    readonly roles: Map<string, WireRole>
    /** Community channels keyed by channel ID */
    readonly channels: Map<string, WireChannel>
    /** Community threads keyed by thread ID */
    readonly threads: Map<string, WireThread>
    /** Community members keyed by user ID */
    readonly members: Map<string, WireMember>
    /** Community bans keyed by banned user ID */
    readonly bans: Map<string, TestWorldBan>
    /** Community webhooks keyed by webhook ID, including their fixture tokens */
    readonly webhooks: Map<string, WireWebhook>
    /** Synthetic audit-log entries recorded for mutations in this community, oldest first */
    readonly auditLogs: WireAuditLogEntry[]
    /** Build a complete GUILD_CREATE payload reflecting this community's current state */
    guildCreate(): WireGuildCreate
}

/**
 * Frozen deep snapshot of a {@link TestWorld}'s current state, returned by TestWorld.snapshot() for assertions
 *
 * @category Testing
 */
export interface TestWorldSnapshot {
    /** All communities in the world, keyed by guild ID */
    readonly guilds: Readonly<Record<string, WireGuild>>
    /** All roles merged across communities, keyed by role ID, with the primary community winning on collisions */
    readonly roles: Readonly<Record<string, WireRole>>
    /** All channels merged across communities, keyed by channel ID, with the primary community winning on collisions */
    readonly channels: Readonly<Record<string, WireChannel>>
    /** One-to-one and group direct messages at snapshot time, keyed by channel ID */
    readonly dmChannels: Readonly<Record<string, WireDmChannel>>
    /** All threads merged across communities, keyed by thread ID, with the primary community winning on collisions */
    readonly threads: Readonly<Record<string, WireThread>>
    /** All members merged across communities, keyed by user ID, with the primary community winning on shared user IDs */
    readonly members: Readonly<Record<string, WireMember>>
    /** All user accounts, keyed by user ID */
    readonly users: Readonly<Record<string, WireUser>>
    /** All stored messages, keyed by message ID */
    readonly messages: Readonly<Record<string, WireMessage>>
    /** Pinned message IDs per channel ID, newest pin first */
    readonly pins: Readonly<Record<string, readonly string[]>>
    /** Active reaction snapshots per message ID */
    readonly reactions: Readonly<Record<string, readonly TestWorldReactionState[]>>
    /** All bans merged across communities, keyed by banned user ID, with the primary community winning on shared user IDs */
    readonly bans: Readonly<Record<string, TestWorldBan>>
    /** All webhooks across communities, keyed by webhook ID, including their fixture tokens */
    readonly webhooks: Readonly<Record<string, WireWebhook>>
    /** Synthetic audit-log entries merged across all communities, sorted oldest first by entry ID */
    readonly auditLogs: readonly WireAuditLogEntry[]
    /** Recorded capability violations when enforceCapabilities is enabled */
    readonly capabilityViolations: readonly TestWorldCapabilityViolation[]
}

/**
 * Options controlling how a {@link TestWorld} installs REST routes onto a test client
 *
 * @category Testing
 */
export interface TestWorldInstallOptions {
    /**
     * Whether the world installs stateful POST and PATCH handlers for /channels/:id/messages that store sent and
     * edited messages in world.messages and merge partial PATCH edits, default true.
     * Set to false to leave POST and PATCH message sends to the transport's automatic echo replies. The world then
     * cannot tell which messages exist, so deletions and reactions accept any message ID. Webhook messages are stored
     * either way
     */
    readonly statefulMessages?: boolean
    /** Optional callback invoked synchronously whenever a world route handles a request */
    readonly onHandled?: (event: TestWorldHandledEvent) => void
    /** Override this world's permission and role hierarchy checks for this installation only */
    readonly enforcePermissions?: boolean
    /** Override declared capability checking on stateful REST writes */
    readonly enforceCapabilities?: TestWorldCapabilitiesOptions
    /** Override whether stateful mutations dispatch matching gateway events through emit */
    readonly syncGateway?: boolean
    /** Optional gateway dispatch callback used when syncGateway is enabled */
    readonly emit?: (type: string, payload: unknown) => void
}

/**
 * Minimal REST route registry accepted by {@link TestWorld.install}, compatible with both default and native test
 * clients
 *
 * @category Testing
 */
export interface TestWorldRestTarget {
    /** Register a route matcher and responder, returning a handle that removes the route */
    respond(
        matcher: TestRequestMatcher,
        response: TestResponse | TestResponder,
    ): {
        /** Unregister this route handler from the test REST transport */
        remove(): void
    }
}

/**
 * Options for seeding a {@link TestWorld} with custom fixtures, community metadata, bot account, permissions, role
 * hierarchy, overwrites, personas, additional guilds, messages, capability checks and gateway synchronization
 *
 * @category Testing
 */
export interface TestWorldOptions extends TestWorldGuildOptions {
    /** Existing fixture set to share IDs with, default a fresh createFixtures() set */
    readonly fixtures?: Fixtures
    /** Overrides merged into the seeded bot account */
    readonly botUser?: WireUser | WireOverrides<WireUser>
    /**
     * Additional communities seeded alongside the primary community, visible through GET /users/@me/guilds. Automatic
     * sharding starts one shard per 1,000 communities of the world, as Fluxer recommends through GET /gateway/bot
     */
    readonly guilds?: readonly TestWorldGuildOptions[]
    /** Built-in persona overrides or additional custom personas keyed by persona name */
    readonly personas?: Readonly<Record<string, TestWorldPersonaConfig>>
    /**
     * Check permissions, role hierarchy, timeouts and thread locks on REST operations against current roles,
     * overwrites and memberships. Defaults to true. Errors follow Fluxer: A missing permission returns HTTP 403
     * MISSING_PERMISSIONS, a timed-out bot gets HTTP 403 COMMUNICATION_DISABLED, and a channel that is missing or
     * hidden from the bot returns HTTP 404 UNKNOWN_CHANNEL. Without Read Message History, a message is unknown and
     * history is empty. Set to false for an explicitly permissive fixture. State still matters then, so a deleted
     * message stays unknown and a category refuses messages. Custom REST responses are independent of these checks
     */
    readonly enforcePermissions?: boolean
    /**
     * When supplied, flag stateful REST writes whose required Fluxer permission is not declared in the given bitmask.
     * Defaults to rejecting undeclared writes with HTTP 403 MISSING_PERMISSIONS and recording them in
     * world.capabilityViolations()
     */
    readonly enforceCapabilities?: TestWorldCapabilitiesOptions
    /**
     * When true and attached to a test client or bot, emit GUILD_CREATE after ready() and dispatch gateway events
     * such as CHANNEL_UPDATE, GUILD_MEMBER_UPDATE and MESSAGE_DELETE when stateful REST routes mutate world state.
     * With permission checks on, events of channels the bot cannot see are left out, and losing sight of a channel
     * arrives as CHANNEL_DELETE. Default false
     */
    readonly syncGateway?: boolean
}

/**
 * An in-memory seeded Fluxer server with multi-guild state, roles, channels, threads, personas, members, users, direct
 * messages, bans, webhooks, pins, audit logs, stateful messages, reaction tracking and default permission checks.
 * Capability checks and gateway synchronization are optional. Attach to a test client through the world option or install its
 * REST routes manually with install()
 * Pins, new threads and renamed threads also store the notice Fluxer posts in the channel, in the bot's name.
 * Sent polls start empty and finalize immediately on an explicit close. The fixture clock does not advance their
 * expiry. Add SELF_ASSIGNABLE_ROLES to guild features to simulate enrollment for editing role sections.
 * Add SELF_ASSIGNABLE_ROLES_ENABLED to enable member choices. Register custom REST responses for account experiments
 *
 * @category Testing
 */
export interface TestWorld {
    /** Fixture set backing this world's deterministic snowflake IDs */
    readonly fixtures: Fixtures
    /** Seeded primary community record */
    readonly guild: WireGuild
    /** All communities in this world, keyed by guild ID */
    readonly guilds: Map<string, WireGuild>
    /** Seeded bot account */
    readonly botUser: WireUser
    /** Bot account's membership in the seeded primary community */
    readonly botMember: WireMember
    /** Seeded bot application metadata answered by GET /oauth2/applications/@me */
    readonly application: TestWorldApplication
    /** Built-in owner, moderator, member and direct-message personas plus any custom personas */
    readonly personas: Readonly<Record<TestPersonaName, TestPersona>> & Readonly<Record<string, TestPersona>>
    /** Default text channel in the seeded primary community */
    readonly channel: WireChannel
    /** Default direct-message channel paired with the dm persona */
    readonly dmChannel: TestWorldDmChannel
    /** Seeded primary community roles, keyed by role ID */
    readonly roles: Map<string, WireRole>
    /** Seeded primary community channels, keyed by channel ID */
    readonly channels: Map<string, WireChannel>
    /** Seeded and newly opened one-to-one and group direct messages, keyed by channel ID */
    readonly dmChannels: Map<string, WireDmChannel>
    /** Seeded primary community threads, keyed by thread ID */
    readonly threads: Map<string, WireThread>
    /** Seeded primary community members, keyed by user ID */
    readonly members: Map<string, WireMember>
    /** Seeded user accounts across all communities, keyed by user ID */
    readonly users: Map<string, WireUser>
    /**
     * Stateful message store keyed by message ID, updated by seeded messages, sends, edits and deletes, including those
     * of webhooks. Entries leave out what Fluxer adds when a message is read, such as reactions, the reply target and a
     * started thread
     */
    readonly messages: Map<string, WireMessage>
    /** Seeded primary community bans, keyed by banned user ID */
    readonly bans: Map<string, TestWorldBan>
    /** Seeded and created webhooks of the primary community, keyed by webhook ID, including their fixture tokens */
    readonly webhooks: Map<string, WireWebhook>
    /** Synthetic audit-log entries recorded for mutations in the primary community, oldest first */
    readonly auditLogs: WireAuditLogEntry[]
    /** Whether this world checks permissions and role hierarchy by default. A route installation can override it */
    readonly enforcePermissions: boolean
    /** Whether gateway synchronization is enabled on this world */
    readonly syncGateway: boolean
    /** Add another seeded community to this world, making it visible to GET /users/@me/guilds and guild routes */
    addGuild(options?: TestWorldGuildOptions): TestWorldGuild
    /** Look up per-community state for any guild ID in this world, or undefined when absent */
    getGuild(guildId: string): TestWorldGuild | undefined
    /** Build a complete GUILD_CREATE payload reflecting the named community's (or primary community's) current state */
    guildCreate(guildId?: string): WireGuildCreate
    /**
     * Read a persona's current permission bits for a channel, including role and member overwrites. Threads use
     * the parent channel. Check ViewChannel as well as any action bit, since a hidden channel may retain other bits.
     * This calculation is independent of REST enforcement and does not check timeouts or role hierarchy.
     * Returns zero for nonmembers, banned users and DM personas outside direct messages. Direct message recipients
     * receive ViewChannel, SendMessages, ReadMessageHistory and AddReactions for simulation, others receive zero.
     * Throws TypeError for an unknown persona, unknown channel or missing thread parent
     */
    permissionsFor(persona: TestPersonaName | (string & {}), channelId: string): bigint
    /** Read current reaction counts and reacting user IDs on a message */
    reactions(messageId: string): readonly TestWorldReactionState[]
    /** Record a user or bot reaction addition or removal on a message in the world's reaction state */
    recordReaction(messageId: string, emoji: string, userId: string, action: "add" | "remove"): void
    /** Clear all recorded reactions for one emoji on a message, or for every emoji when emoji is omitted */
    clearReactions(messageId: string, emoji?: string): void
    /**
     * Replace a human persona's votes on a stored poll, defaulting to the owner. Pass an empty array to withdraw.
     * Throws TypeError before changing state for an unknown or closed poll, invalid choices, a bot, or a persona
     * without access. A community vote needs current membership and a direct message needs its recipient.
     * Community timeouts follow the most recently attached open test client's clock, or the fixture time without one.
     * Updates the bot-visible results synchronously and returns the gateway changes, removals first. Repeating the
     * same choices returns no changes. Hidden counts omit both answer and voter IDs, anonymous votes omit voter IDs.
     * With syncGateway enabled, the attached client receives those changes automatically. Wait for idle() before
     * checking handlers. Otherwise the changes can be passed to replay()
     */
    vote(
        messageId: string,
        answerIds: readonly number[],
        options?: Pick<TestSayOptions, "persona">,
    ): readonly TestReplayEvent[]
    /**
     * Read a persona's publicly visible answer IDs in display order, defaulting to the owner. An empty array means
     * no choices. Returns undefined for unknown personas, missing polls, anonymous polls and hidden counts
     */
    pollVotes(messageId: string, persona?: TestPersonaName | (string & {})): readonly number[] | undefined
    /** Return a deep frozen snapshot of the world's current guilds, roles, channels, threads, members, messages, pins, reactions, bans, webhooks, audit logs and capability violations */
    snapshot(): TestWorldSnapshot
    /** Return all capability violations recorded so far when enforceCapabilities is enabled */
    capabilityViolations(): readonly TestWorldCapabilityViolation[]
    /**
     * Install the world's REST routes onto a test client's rest registry (default or native) and return a callback
     * that removes every installed route
     */
    install(rest: TestWorldRestTarget, options?: TestWorldInstallOptions): () => void
}

/**
 * Options configuring {@link createDryRunTransport}
 *
 * @category Testing
 */
export interface DryRunTransportOptions {
    /** Fixture set used to synthesize IDs and wire responses for intercepted writes */
    readonly fixtures?: Fixtures
    /** Bot account used as message author and group DM owner. Defaults to the fixture bot */
    readonly author?: WireUser
    /** Optional custom responder returning a TestResponse for an intercepted write, or undefined to use the default synthetic response */
    readonly respond?: (request: TestRequest) => TestResponse | undefined | Promise<TestResponse | undefined>
    /** Optional observer invoked whenever a write request is intercepted */
    readonly onWrite?: (request: TestRequest) => void
}

/**
 * A dry-run client transport wrapper that forwards GET and HEAD requests to the underlying transport while intercepting
 * every POST, PUT, PATCH and DELETE request, recording it in writes() and returning a synthetic response with zero
 * mutations sent to Fluxer. Pass it directly as createClient's transport option or read its transport property
 *
 * @category Testing
 */
export interface DryRunTransport extends TransportOptions {
    /** Clean TransportOptions object containing only fetch, and any webSocket and userAgent from the base transport */
    readonly transport: TransportOptions
    /** Intercepted write requests (POST, PUT, PATCH and DELETE) recorded so far, in order, without credentials */
    writes(): readonly TestRequest[]
    /** Clear all recorded write requests */
    clearWrites(): void
}
