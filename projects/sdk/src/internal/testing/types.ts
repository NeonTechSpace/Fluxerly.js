/**
 * Public types of the testing entry points, shared by the default and native test clients.
 * Invariant: This module declares types only and imports nothing that needs Node.js or Effect declarations, so both
 * testing entry points compile in consumers that lack those type packages, as their main entry points do.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import type { GatewayErrorData } from "../../gateway-payloads.js"
import type {
    Fixtures,
    WireChannel,
    WireGuild,
    WireGuildCreate,
    WireMember,
    WireMessage,
    WireOverrides,
    WireRole,
    WireUser,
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
     * direct-message traffic. A Gateway Error frame goes to shard 0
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
 * The record never contains the Authorization header, and a webhook token in the path reads "[redacted]"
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
     * automatic reply to a message send or edit, or otherwise with the default 404
     */
    readonly matched: boolean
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
     * receive automatic message replies, and other requests receive the default 404
     */
    remove(): void
}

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
    /** Persona identifier */
    readonly name: TestPersonaName
    /** Account record for this persona */
    readonly user: WireUser
    /** Community membership for guild personas, omitted for the direct-message persona */
    readonly member?: WireMember
    /** Default channel ID where this persona speaks */
    readonly channelId: string
    /** Community ID for guild personas, omitted for the direct-message persona */
    readonly guildId?: string
}

/**
 * Choose the message a test bot's say delivers and how long say waits for the bot to settle
 *
 * @category Testing
 */
export interface TestSayOptions extends TestWaitOptions {
    /**
     * Wire fields that replace the defaults of the delivered MESSAGE_CREATE payload, as in fixtures.message.
     * By default the message comes from the fixture set's human author in its default channel and community, or from
     * the selected world persona when persona is set
     */
    readonly message?: WireOverrides<WireMessage>
    /**
     * Built-in world persona speaking this message: "owner", "moderator", "member" or "dm".
     * Requires an attached world on the test bot and throws ConfigurationError in the default API, or dies with it in
     * the Effect API, when none is attached. Explicit fields in options.message override the persona defaults
     */
    readonly persona?: TestPersonaName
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
     * Built-in world persona reacting to the message: "owner", "moderator", "member" or "dm".
     * Requires an attached world on the test bot and throws ConfigurationError in the default API, or dies with it in
     * the Effect API, when none is attached
     */
    readonly persona?: TestPersonaName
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
 * with a new fixture ID for a send and the edited ID for an edit. Other unmatched requests receive a Fluxer-shaped 404.
 * The echoed content is normalized as Fluxer stores it, without form feed (U+000C) or U+202E and with surrounding
 * whitespace trimmed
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
}

/**
 * A private direct-message channel in the wire shape returned by Fluxer's channel and direct-message endpoints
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
     * Set to false to leave POST and PATCH message sends to the transport's automatic echo replies
     */
    readonly statefulMessages?: boolean
    /** Optional callback invoked synchronously whenever a world route handles a request */
    readonly onHandled?: (event: TestWorldHandledEvent) => void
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
 * Options for seeding a {@link TestWorld} with custom fixtures, community metadata, bot account, roles, channels,
 * members and messages
 *
 * @category Testing
 */
export interface TestWorldOptions {
    /** Existing fixture set to share IDs with, default a fresh createFixtures() set */
    readonly fixtures?: Fixtures
    /** Overrides merged into the seeded community record */
    readonly guild?: WireGuild | WireOverrides<WireGuild>
    /** Overrides merged into the seeded bot account */
    readonly botUser?: WireUser | WireOverrides<WireUser>
    /** Additional roles added alongside the seeded everyone, Moderator and Bot roles */
    readonly roles?: readonly (WireRole | WireOverrides<WireRole>)[]
    /** Additional guild channels added alongside the seeded default text channel */
    readonly channels?: readonly (WireChannel | WireOverrides<WireChannel>)[]
    /** Additional guild members added alongside the seeded personas and bot member */
    readonly members?: readonly (WireMember | WireOverrides<WireMember>)[]
    /** Initial messages seeded into the world's stateful message store */
    readonly messages?: readonly (WireMessage | WireOverrides<WireMessage>)[]
}

/**
 * An in-memory seeded Fluxer community with roles, channels, personas, members, users, direct messages, stateful
 * messages and reaction tracking. Attach to a test client through the world option or install its REST routes manually
 * with install()
 *
 * @category Testing
 */
export interface TestWorld {
    /** Fixture set backing this world's deterministic snowflake IDs */
    readonly fixtures: Fixtures
    /** Seeded community record */
    readonly guild: WireGuild
    /** Seeded bot account */
    readonly botUser: WireUser
    /** Bot account's membership in the seeded community */
    readonly botMember: WireMember
    /** Seeded bot application metadata answered by GET /oauth2/applications/@me */
    readonly application: TestWorldApplication
    /** Built-in owner, moderator, member and direct-message personas */
    readonly personas: Readonly<Record<TestPersonaName, TestPersona>>
    /** Default text channel in the seeded community */
    readonly channel: WireChannel
    /** Default direct-message channel paired with the dm persona */
    readonly dmChannel: TestWorldDmChannel
    /** Seeded community roles, keyed by role ID */
    readonly roles: Map<string, WireRole>
    /** Seeded community channels, keyed by channel ID */
    readonly channels: Map<string, WireChannel>
    /** Seeded direct-message channels, keyed by channel ID */
    readonly dmChannels: Map<string, TestWorldDmChannel>
    /** Seeded community members, keyed by user ID */
    readonly members: Map<string, WireMember>
    /** Seeded user accounts, keyed by user ID */
    readonly users: Map<string, WireUser>
    /** Stateful message store keyed by message ID, updated by seeded messages, sends, edits and deletes */
    readonly messages: Map<string, WireMessage>
    /** Build a complete GUILD_CREATE payload reflecting the world's current guild, roles, channels and members */
    guildCreate(): WireGuildCreate
    /** Read current reaction counts and reacting user IDs on a message */
    reactions(messageId: string): readonly TestWorldReactionState[]
    /** Record a user or bot reaction addition or removal on a message in the world's reaction state */
    recordReaction(messageId: string, emoji: string, userId: string, action: "add" | "remove"): void
    /** Clear all recorded reactions for one emoji on a message, or for every emoji when emoji is omitted */
    clearReactions(messageId: string, emoji?: string): void
    /**
     * Install the world's REST routes onto a test client's rest registry (default or native) and return a callback
     * that removes every installed route
     */
    install(rest: TestWorldRestTarget, options?: TestWorldInstallOptions): () => void
}
