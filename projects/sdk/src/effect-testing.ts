/**
 * Test Fluxer bots built with the Effect API without a network, a token or a Fluxer account.
 * Import from @neontechspace/fluxerly/effect/testing in application tests
 *
 * @example
 * ```ts
 * import { Effect } from "effect"
 * import { createTestClient } from "@neontechspace/fluxerly/effect/testing"
 *
 * export const pingTest = Effect.scoped(
 *     Effect.gen(function* () {
 *         const test = yield* createTestClient()
 *         const replies = test.rest.respond("POST /channels/:id/messages", {
 *             body: test.fixtures.message({ content: "Pong!" }),
 *         })
 *         yield* test.client.on("messageCreate", (message) =>
 *             message.content === "!ping" ? test.client.messages.reply(message, { content: "Pong!" }) : Effect.void,
 *         )
 *         yield* test.ready()
 *         yield* test.emit("MESSAGE_CREATE", test.fixtures.message({ content: "!ping" }))
 *         // Handlers run after emit returns, so wait for the reply before the Scope closes the client
 *         const reply = yield* replies.next()
 *         // A message the bot ignores sends nothing, which idle confirms without a fixed sleep
 *         yield* test.emit("MESSAGE_CREATE", test.fixtures.message({ content: "hello" }))
 *         yield* test.idle()
 *         return { reply, requests: replies.requests().length }
 *     }),
 * )
 * ```
 *
 * @remarks
 * A test client is a real client from the native createClient whose HTTP and WebSocket traffic goes to an in-memory
 * transport through the transport option. Events therefore pass through the SDK's own decoders, caches, handlers and logging.
 * The fake gateway speaks protocol v1: It sends HELLO, answers Identify with READY and Resume with RESUMED, acknowledges
 * heartbeats and delivers emitted dispatches with increasing sequence numbers. The fake HTTP side serves hosted Fluxer's
 * discovery document, with presigned uploads off so attachments arrive as one multipart request, answers requests from
 * registered responses and records every request without its Authorization header.
 * Message sends and edits without a registered response receive an echoed bot message, and other unmatched requests
 * receive a Fluxer-shaped 404 and a testing.unmatchedRequest Warn record.
 * Waits such as idle, say and TestRoute.next have no deadline unless timeoutMs is passed, and the Node.js test runner has
 * no default timeout. Pass timeoutMs to a wait that might never settle, or run tests with --test-timeout and
 * --test-force-exit.
 * Log records go to logs() and to any sinks in the logging option instead of the Effect logger.
 * Closing the creating scope stops the client and closes the transport, leaving no sockets, timers or listeners behind,
 * and dies with UnhandledTestFailuresError when a handler or command failed without an onError hook and the test did
 * not read that failure from failures().
 * The fixture builders and their types are shared with @neontechspace/fluxerly/testing
 *
 * @packageDocumentation
 */
// Checked first, so an unsupported Node.js version fails with a clear message before any other SDK code runs
import "./internal/node-version.js"
import "./internal/effect-error-yield.js"
import { clearTimeout as realClearTimeout, setTimeout as realSetTimeout } from "node:timers"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Config from "effect/Config"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import type * as Redacted from "effect/Redacted"
import * as Scope from "effect/Scope"
import { FluxerClient } from "./api/effect/service.js"
import type { ClientCounters, LogRecord } from "./logging.js"
import { ApplicationError, ClientClosedError, ConfigurationError, type ConnectError } from "./errors.js"
import { keepConvertedFailures, mapFailureCause } from "./internal/effect-failures.js"
import type { EventMap, EventName } from "./events.js"
import type { GatewayErrorData } from "./gateway-payloads.js"
import type { CommandArgumentSchema } from "./command-arguments.js"
import type { BatchRequirements, PrefixCommand } from "./native-commands.js"
import {
    installNativeTestBot,
    type BotCommandEntries,
    type BotCommandsOptions,
    type BotCommandCallbackServices,
    type BotEventServices,
    type BotEvents,
} from "./api/effect/bot.js"
import type { Message, MessageCore, MessageFields, SelectedMessage } from "./messages.js"
import { createClient, type Client, type ClientOptions } from "./api/effect/client.js"
import type { EventBus, EventSource } from "./internal/events.js"
import { checkTestOptionKeys, clientWork, TestHarness } from "./internal/testing/harness.js"
import { nativeBotOptionKeys } from "./internal/bot-runner.js"
import { clientServices } from "./internal/client-registry.js"
import { TestTimeoutError, type UnhandledTestFailuresError } from "./internal/testing/errors.js"
import { waitTimeout } from "./internal/testing/wait.js"
import type {
    TestDisconnectOptions,
    TestEmitOptions,
    TestGatewayCommand,
    TestGatewayCommandControls,
    TestGatewayCommandHandler,
    TestGatewayCommandMatcher,
    TestReactOptions,
    TestReactionTarget,
    TestReplayEvent,
    TestReplayOptions,
    TestRequest,
    TestRequestMatcher,
    TestResponder,
    TestResponse,
    TestSayOptions,
    TestSettings,
    TestTransport,
    TestTurnResult,
    TestWaitForHandledOptions,
    TestWaitOptions,
    TestWorld,
} from "./internal/testing/types.js"
import type { Fixtures, WireMessage } from "./internal/testing/fixtures.js"
import type { InternalTestHold, InternalTestRoute } from "./internal/testing/http.js"

export { createTestWorld } from "./internal/testing/world.js"
export { recordedEffects, type RecordedEffect } from "./internal/testing/recorded-effects.js"
export { createDryRunTransport } from "./internal/testing/dry-run.js"
export {
    createFixtures,
    createModelFixtures,
    fixtures,
    fixtureToken,
    type Fixtures,
    type ModelFixtureIds,
    type ModelFixtures,
    type WireAttachment,
    type WireAuditLogChange,
    type WireAuditLogEntry,
    type WireChannel,
    type WireDmChannel,
    type WireForumChannel,
    type WireGuild,
    type WireGuildCreate,
    type WireGuildCreateOverrides,
    type WireInvite,
    type WireInviteChannel,
    type WireInviteGuild,
    type WireMember,
    type WireMemberChunk,
    type WireMessage,
    type WireOverrides,
    type WirePermissionOverwrite,
    type WireReactionAdd,
    type WireReactionEmoji,
    type WireRole,
    type WireStageInstance,
    type WireThread,
    type WireUser,
    type WireVoiceIceServer,
    type WireVoiceServerUpdate,
    type WireVoiceSignal,
    type WireVoiceState,
    type WireWebhook,
} from "./internal/testing/fixtures.js"
export type {
    DryRunTransport,
    DryRunTransportOptions,
    TestGatewayCommand,
    TestGatewayCommandControls,
    TestGatewayCommandHandler,
    TestGatewayCommandMatcher,
    TestPersona,
    TestPersonaName,
    TestReactOptions,
    TestReactionTarget,
    TestReplayEvent,
    TestReplayOptions,
    TestRequest,
    TestRequestFile,
    TestRequestMatcher,
    TestResponder,
    TestResponse,
    TestTransport,
    TestTurnBan,
    TestTurnChannelEdit,
    TestTurnDeletion,
    TestTurnKick,
    TestTurnReaction,
    TestTurnResult,
    TestTurnRoleChange,
    TestWaitForHandledOptions,
    TestWorld,
    TestWorldApplication,
    TestWorldBan,
    TestWorldCapabilitiesOptions,
    TestWorldCapabilityViolation,
    TestWorldChannelOverwrite,
    TestWorldDmChannel,
    TestWorldGuild,
    TestWorldGuildOptions,
    TestWorldHandledEvent,
    TestWorldInstallOptions,
    TestWorldOptions,
    TestWorldPersonaConfig,
    TestWorldReactionState,
    TestWorldRestTarget,
    TestWorldSnapshot,
} from "./internal/testing/types.js"
export type {
    TestDisconnectOptions,
    TestEmitOptions,
    TestSayOptions,
    TestSettings,
    TestWaitOptions,
} from "./internal/testing/types.js"
export { TestTimeoutError, UnhandledTestFailuresError } from "./internal/testing/errors.js"

/**
 * Response handler for a native test client's rest.respond and rest.respondOnce: Accepts a plain response, a promise
 * or an Effect returning a TestResponse
 *
 * @category Testing
 */
export type EffectTestResponder = (
    request: TestRequest,
) => TestResponse | Promise<TestResponse> | Effect.Effect<TestResponse, unknown, unknown>

/**
 * Gateway command handler for a native test client's gateway.onCommand: Accepts a synchronous callback, a promise or
 * an Effect
 *
 * @category Testing
 */
export type EffectTestGatewayCommandHandler = (
    command: TestGatewayCommand,
    controls: TestGatewayCommandControls,
) => void | Promise<void> | Effect.Effect<unknown, unknown>

/**
 * A one-shot request gate returned by TestRest.hold on a native test client, suspending one matching HTTP request
 * until release() or reject() is called
 *
 * @category Testing
 */
export interface EffectTestHold {
    /** Effect succeeding with the intercepted request once it arrives, or dying with ClientClosedError on shutdown */
    readonly request: Effect.Effect<TestRequest>
    /** Answer the held request with a response description or Response, defaulting to HTTP 204 */
    release(response?: TestResponse): void
    /** Fail the held request with a network error */
    reject(error?: unknown): void
    /** Stop waiting for a request before one matches. Does nothing after a request has been held */
    remove(): void
}

/**
 * One registered response of a native test client. Registrations are searched newest first, so a later registration
 * overrides an earlier one for the requests both match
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
     * With timeoutMs it fails with TestTimeoutError when no request arrives in time.
     * Dies with ClientClosedError when the test client shuts down first, and interruption ends the wait.
     * Invalid options are a defect carrying ConfigurationError
     */
    next(options?: TestWaitOptions): Effect.Effect<TestRequest, TestTimeoutError>
    /** Stop answering requests. Earlier matching registrations apply again. Without a match, message sends and edits
     * receive automatic message replies, GET /gateway/bot recommends one shard, and other requests receive the default 404
     */
    remove(): void
}

/**
 * Register fake Fluxer HTTP API responses for a native test client.
 * Without a registration, message sends (POST /channels/:id/messages) and edits (PATCH /channels/:id/messages/:id)
 * receive an automatic reply: A message by the bot account that echoes the request's content, embeds, flags and tts,
 * with a new fixture ID for a send and the edited ID for an edit. Other unmatched requests receive a Fluxer-shaped 404.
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
     * import { createTestClient } from "@neontechspace/fluxerly/effect/testing"
     * import { Effect } from "effect"
     *
     * export const respondExample = Effect.gen(function* () {
     *     const test = yield* createTestClient()
     *     test.rest.respond("GET /users/@me", { body: test.fixtures.botUser() })
     *     return test.rest.respond("POST /channels/:id/messages", (request) => ({
     *         body: test.fixtures.message({ content: String((request.body as { content?: unknown }).content) }),
     *     }))
     * })
     * ```
     */
    respond(matcher: TestRequestMatcher, response: TestResponse | EffectTestResponder): TestRoute
    /**
     * Answer the next single matching request with a fixed response or a handler's response, then disarm synchronously
     * before invoking any response handler so concurrent matching requests cannot double-match.
     * The newest matching registration wins, including over earlier routes and automatic message replies.
     * Invalid matchers or responses throw ConfigurationError
     *
     * @remarks
     * The handler may return a TestResponse, a Promise or an Effect
     */
    respondOnce(matcher: TestRequestMatcher, response: TestResponse | EffectTestResponder): TestRoute
    /**
     * Intercept and suspend the next single matching request until release() or reject() is called on the returned
     * handle. The route disarms synchronously on its first match. Invalid matchers throw ConfigurationError
     */
    hold(matcher: TestRequestMatcher): EffectTestHold
}

/**
 * One registered gateway command route of a native test client. Registrations are searched newest first, so a later
 * registration overrides an earlier one for commands both match
 *
 * @category Testing
 */
export interface TestGatewayRoute {
    /** Commands this registration matched so far, in order */
    commands(): readonly TestGatewayCommand[]
    /**
     * Succeed with the next command this registration matches. Each run returns a different command, in order, so a
     * command that arrived before the run is returned at once.
     * Without timeoutMs the wait has no SDK deadline, so it can run forever unless the test runner stops the test.
     * With timeoutMs it fails with TestTimeoutError when no matching command arrives in time.
     * It dies with ClientClosedError when the test client shuts down first, and interruption ends the wait.
     * Invalid options are a defect carrying ConfigurationError
     */
    next(options?: TestWaitOptions): Effect.Effect<TestGatewayCommand, TestTimeoutError>
    /** Stop matching commands. Earlier matching registrations apply again */
    remove(): void
}

/**
 * Intercept and observe client gateway commands on a native test client, such as Request Guild Members (opcode 8),
 * Request Guild Counts (opcode 15) or Voice State Update (opcode 4)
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
    onCommand(matcher: TestGatewayCommandMatcher, handler?: EffectTestGatewayCommandHandler): TestGatewayRoute
}

/** Run a test wait as an Effect. A timeout is the typed failure, and misuse or shutdown is a defect */
function testWait<A>(start: (signal: AbortSignal) => Promise<A>): Effect.Effect<A, TestTimeoutError> {
    // @effect-diagnostics-next-line unknownInEffectCatch:off
    return Effect.tryPromise({ try: start, catch: (error) => error }).pipe(
        Effect.catch((error) => (error instanceof TestTimeoutError ? Effect.fail(error) : Effect.die(error))),
    )
}

/** Bound an Effect wait by a real-time timer independent of Effect TestClock or fake global timers */
function withRealTimeout<A, E, R>(
    wait: "waitForHandled",
    timeoutMs: number | undefined,
    effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | TestTimeoutError, R> {
    if (timeoutMs === undefined) return effect
    const timerEffect = Effect.callback<never, TestTimeoutError>((resume) => {
        const timer = realSetTimeout(() => resume(Effect.fail(new TestTimeoutError(wait, timeoutMs))), timeoutMs)
        return Effect.sync(() => realClearTimeout(timer))
    })
    return Effect.raceFirst(effect, timerEffect)
}

interface AdjustableTestClock extends Clock.Clock {
    readonly adjust: (duration: Duration.Input) => Effect.Effect<void>
}

function isAdjustableTestClock(clock: Clock.Clock): clock is AdjustableTestClock {
    return typeof (clock as { adjust?: unknown }).adjust === "function"
}

/**
 * Options for createTestClient: Every native createClient option except token, transport and instance, plus test settings.
 * The token defaults to the fixture token, the transport is always the in-memory test transport and the instance is
 * always hosted Fluxer served from memory
 *
 * @category Testing
 */
export type TestClientOptions<
    E = never,
    R = never,
    F extends MessageFields | undefined = undefined,
    ShardingIdentifyServices = R,
    ShardingLoadServices = ShardingIdentifyServices,
    ShardingSaveServices = ShardingLoadServices,
> = Omit<
    ClientOptions<E, R, F, ShardingIdentifyServices, ShardingLoadServices, ShardingSaveServices>,
    "token" | "transport" | "instance"
> &
    Omit<TestSettings, "token"> & {
        /** Token passed to the client, default the fixture token. Accepts a plain string or an Effect Redacted string. The fake transport never sends it anywhere */
        readonly token?: string | Redacted.Redacted<string> | undefined
    }

/**
 * A real native client connected to an in-memory Fluxer, with controls for driving and inspecting it.
 * Control misuse, such as emitting before ready, is a defect carrying ConfigurationError, and use after shutdown is a
 * defect carrying ClientClosedError
 *
 * @category Testing
 */
export interface TestClient<M extends MessageCore = Message> {
    /** The client under test, created with createClient. Use it exactly as in the application */
    readonly client: Client<M>
    /** A fixture set of its own, whose IDs do not depend on other tests. READY reports its botUser() by default */
    readonly fixtures: Fixtures
    /** Register the HTTP responses the fake Fluxer API returns */
    readonly rest: TestRest
    /**
     * The HTTP side of this test client for other clients that the bot opens itself. Pass it to a webhook client, as in
     * createWebhookClient({ id, token, transport: test.transport }), or its fetch to an Edge client, as in
     * createEdgeWebhookClient({ id, token, fetch: test.transport.fetch }). Their requests then reach the attached world
     * and the registered responses, and appear in requests()
     */
    readonly transport: TestTransport
    /** Intercept and answer client gateway commands sent to the test gateway */
    readonly gateway: TestGateway
    /** Attached seeded test world when created with the world option, otherwise undefined */
    readonly world: TestWorld | undefined
    /**
     * Connect the client to the test gateway and complete once every shard it owns is READY, like client.connect.
     * The test gateway sets both stage flags to true on every READY.
     * Repeating while connected completes without opening another socket. With gateway.ignoredEvents set to "auto",
     * register handlers first, because Identify chooses the session's filtering from those registrations
     *
     * @remarks
     * Fails with the connect failure, such as ConnectionError when a handler closed the connection
     */
    ready(): Effect.Effect<void, ConnectError>
    /**
     * Deliver one gateway dispatch to a connected shard, with the next sequence number.
     * The type is the Fluxer wire dispatch name, such as MESSAGE_CREATE or GUILD_MEMBER_ADD, and the payload is the wire
     * body in snake_case, so it passes through the SDK's real decoders, cache updates and handlers. With the
     * client's cache option enabled, handlers receive EventContext.previous exactly as against Fluxer, and every
     * accepted dispatch advances client.lastReceipt.
     * Handlers run afterwards on their own schedule. Set up client.waitFor before emitting to await delivery.
     * Unknown types are delivered too unless explicitly suppressed, and malformed payloads follow the client's
     * gateway.onMalformedDispatch policy.
     * Suppressed MESSAGE_CREATE still arrives for a direct bot mention, @here or @everyone. Role-only mentions,
     * direct-message delivery and bot authorship alone do not exempt it. Generated MESSAGE_REACTION_ADD_MANY is gated by
     * MESSAGE_REACTION_ADD, not its generated name. Register handlers before ready when gateway.ignoredEvents is "auto",
     * or remove the source type from the explicit list (use [] to disable suppression). Resume keeps the current list.
     * READY and RESUMED are reserved for the handshake
     *
     * @remarks
     * Delivers when the Effect runs. Dies with ConfigurationError without consuming a sequence when the session's
     * Identify filtering would suppress the dispatch, before ready or for a shard this client does not own
     */
    emit(type: string, payload: unknown, options?: TestEmitOptions): Effect.Effect<void>
    /**
     * Deliver one opcode 12 Gateway Error frame to a connected shard, as Fluxer does when it refuses a voice join.
     * The data is the frame's d with Fluxer's field names, such as
     * { code: "VOICE_CHANNEL_FULL", message: "Voice channel is full" }, and reaches gatewayError subscriptions, never raw
     * ones, without a sequence number. The frame goes to shard 0 unless options.shardId names another shard.
     * Handlers run afterwards on their own schedule
     *
     * @remarks
     * Delivers when the Effect runs. Dies with ConfigurationError before ready, for a shard this client does not own and
     * for data that is not JSON-serializable
     */
    emitGatewayError(data: GatewayErrorData, options?: TestEmitOptions): Effect.Effect<void>
    /**
     * Close one shard's connection from the gateway side with a close code. The SDK then recovers as it would
     * against Fluxer, resuming with RESUMED for a resumable code, or ends the connection lifetime for a fatal one.
     * With endSession set, the client identifies a new session instead of resuming
     *
     * @remarks
     * Closes the connection when the Effect runs. Dies with ConfigurationError when that shard is not connected
     */
    disconnect(options?: TestDisconnectOptions): Effect.Effect<void>
    /** HTTP requests the client sent so far, in order, excluding the discovery bootstrap and without credentials */
    requests(): readonly TestRequest[]
    /** Gateway commands the client sent so far, in order, with tokens redacted */
    commands(): readonly TestGatewayCommand[]
    /**
     * Log records the client produced so far, in order, at the logging option's level and categories, default Info.
     * The records also reach any sinks in the logging option
     *
     * @remarks
     * Nothing reaches the Effect logger
     */
    logs(): readonly LogRecord[]
    /** The client's running totals, the same as client.diagnostics().counters */
    counters(): ClientCounters
    /**
     * Error records of failures no application code handled so far, in order, such as an event handler, command or
     * client.schedule task run that failed while no onError hook was registered, whether the error came from the
     * application or from a Fluxer rejection. Assert expected failures here, because shutdown reports unhandled
     * failures that failures() has not returned.
     * Failures are captured whatever the logging level, categories and deduplication, so each one appears here and
     * counts for shutdown even when logs() leaves it out
     *
     * @remarks
     * Shutdown fails for unreported failures
     */
    failures(): readonly LogRecord[]
    /**
     * Wait until the client has settled: No event handler or command is running or has a received event waiting for
     * it, no client.schedule task run is running, no REST request is queued or waiting for its test response, and no new
     * log record, request or gateway command appeared for a few event loop turns. Use it after emit to assert that the
     * bot did nothing, or before inspecting results.
     * Open waits and collectors do not count as work, and onError hooks are not awaited. A scheduled task waiting for its
     * time does not count either, so advance the clock that drives the client's timers to run it.
     * Without timeoutMs the wait has no SDK deadline, so it can run forever unless the test runner stops the test.
     * The wait's own timers, including timeoutMs, stay real when a test fakes timers.
     * The SDK runs on setImmediate, so fake timers must leave it real
     *
     * @remarks
     * With timeoutMs it fails with TestTimeoutError when the client is still busy after it.
     * Dies with ClientClosedError after shutdown. Invalid options are a defect carrying ConfigurationError, and faking
     * setImmediate dies with ConfigurationError instead of settling while no handler can run
     */
    idle(options?: TestWaitOptions): Effect.Effect<void, TestTimeoutError>
    /**
     * Wait for the next matching occurrence of event and settle once all subscribed handlers finish processing it.
     * Without timeoutMs the wait has no SDK deadline. With timeoutMs, a real-time timer bounds both waiting for the
     * event and waiting for handlers to finish
     *
     * @remarks
     * Registration happens eagerly when waitForHandled is called, capturing the first matching event until the returned
     * Effect executes, while any options.timeoutMs timer starts only when the Effect executes. The first execution
     * consumes that eagerly attached waiter, while any subsequent re-execution subscribes only when run, so each
     * sequential emit should use a fresh waitForHandled call. Closing the test client releases any unused waiter
     * automatically. Fails with TestTimeoutError when options.timeoutMs elapses independent of TestClock, dies with
     * ClientClosedError on shutdown and dies with ConfigurationError for invalid event names or options
     */
    waitForHandled<K extends EventName>(
        event: K,
        options?: TestWaitForHandledOptions<EventMap<M>[K]>,
    ): Effect.Effect<EventMap<M>[K], TestTimeoutError>
    /**
     * Replay a recorded or scrubbed sequence of gateway dispatches deterministically.
     * Each entry accepts Fluxerly's capture shape (`{ event, payload }`), `{ type, payload }` or raw gateway frames
     * (`{ t, d }`), with optional delayMs, atMs or intervalMs spacing.
     * When running under a controllable test clock, delays advance the clock deterministically. On real time, delays use
     * real timers. By default the client settles after each event before moving to the next
     *
     * @remarks
     * Invalid tapes or options die with ConfigurationError before delivering any dispatch. Dies with ClientClosedError
     * after shutdown and fails with TestTimeoutError when options.timeoutMs elapses
     */
    replay(events: Iterable<TestReplayEvent>, options?: TestReplayOptions): Effect.Effect<void, TestTimeoutError>
    /**
     * Shut the client down, then close the test transport. Reports UnhandledTestFailuresError when application code
     * failed without a handler and failures() did not return that failure, so a broken handler fails the test.
     * Each failure is reported once, so repeating it succeeds
     *
     * @remarks
     * Fails with UnhandledTestFailuresError for unreported failures. Closing the creating scope does the same, and dies
     * with UnhandledTestFailuresError for failures not reported yet
     */
    shutdown(): Effect.Effect<void, UnhandledTestFailuresError>
}

/**
 * Create a real native client wired to an in-memory Fluxer for application tests, owned by the caller's Scope.
 * Creation opens no connection and starts no timers. Run ready to connect. Closing the scope shuts the client down
 * and closes the test transport. The gateway enforces gateway.ignoredEvents, so register handlers before ready when
 * automatic filtering is enabled
 *
 * @remarks
 * Invalid options are a defect carrying ConfigurationError, as with createClient, and supplying transport or instance
 * is too, because the test transport owns both. The hint for a misspelled key suggests the closest key a test client
 * accepts
 *
 * @example
 * ```ts
 * import { Effect, Fiber } from "effect"
 * import { createTestClient } from "@neontechspace/fluxerly/effect/testing"
 *
 * export const greetingTest = Effect.scoped(
 *     Effect.gen(function* () {
 *         const test = yield* createTestClient({ cache: { members: true } })
 *         yield* test.ready()
 *         const joined = yield* Effect.forkScoped(test.client.waitFor("guildMemberAdd"))
 *         yield* Effect.yieldNow
 *         yield* test.emit("GUILD_MEMBER_ADD", test.fixtures.member())
 *         return yield* Fiber.join(joined)
 *     }),
 * )
 * ```
 *
 * @category Testing
 */
export function createTestClient<
    E = never,
    R = never,
    const F extends MessageFields | undefined = undefined,
    ShardingIdentifyServices = R,
    ShardingLoadServices = ShardingIdentifyServices,
    ShardingSaveServices = ShardingLoadServices,
>(
    options: TestClientOptions<
        E,
        R,
        F,
        ShardingIdentifyServices,
        ShardingLoadServices,
        ShardingSaveServices
    > = {} as TestClientOptions<E, R, F, ShardingIdentifyServices, ShardingLoadServices, ShardingSaveServices>,
): Effect.Effect<
    TestClient<SelectedMessage<F>>,
    never,
    Scope.Scope | R | ShardingIdentifyServices | ShardingLoadServices | ShardingSaveServices
> {
    return openTestClient(options).pipe(Effect.map(({ test }) => test))
}

/** Create a native test client together with the harness that createTestBot also drives */
function openTestClient<
    E,
    R,
    F extends MessageFields | undefined,
    ShardingIdentifyServices = R,
    ShardingLoadServices = ShardingIdentifyServices,
    ShardingSaveServices = ShardingLoadServices,
>(
    options: TestClientOptions<E, R, F, ShardingIdentifyServices, ShardingLoadServices, ShardingSaveServices>,
): Effect.Effect<
    { readonly test: TestClient<SelectedMessage<F>>; readonly harness: TestHarness },
    never,
    Scope.Scope | R | ShardingIdentifyServices | ShardingLoadServices | ShardingSaveServices
> {
    return Effect.gen(function* () {
        const clock = yield* Clock.clockWith(Effect.succeed)
        const adjustableClock = isAdjustableTestClock(clock) ? clock : undefined
        const capturedContext = yield* Effect.context<never>()
        const responderContext = Context.omit(Scope.Scope)(capturedContext as Context.Context<Scope.Scope>)
        const harness = yield* Effect.sync(
            () =>
                new TestHarness(options, undefined, {
                    fakeClock: adjustableClock !== undefined,
                    now: () => clock.currentTimeMillisUnsafe(),
                }),
        )
        // Added before the client, so the scope closes the transport only after the client's own shutdown finalizer.
        // A failure no application code handled then fails the scope, so a broken handler fails the test
        yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
                harness.close()
                harness.checkFailures()
            }),
        )
        const client = yield* createClient<
            E,
            R,
            F,
            ShardingIdentifyServices,
            ShardingLoadServices,
            ShardingSaveServices
        >(
            harness.clientOptions(options) as ClientOptions<
                E,
                R,
                F,
                ShardingIdentifyServices,
                ShardingLoadServices,
                ShardingSaveServices
            >,
        )
        harness.attachLogger(clientServices(client)!.logging)
        const activeWaiters = new Set<() => Effect.Effect<void>>()
        const closeAllWaiters = (): Effect.Effect<void> =>
            Effect.suspend(() => {
                const pending = [...activeWaiters]
                activeWaiters.clear()
                return Effect.forEach(pending, (cleanup) => cleanup(), { discard: true })
            })
        // Added after the client, so scope close releases unused eager waitForHandled listeners before client shutdown
        yield* Effect.addFinalizer(() => closeAllWaiters())
        const wrapRoute = (route: InternalTestRoute): TestRoute =>
            Object.freeze({
                requests: () => route.requests(),
                next: (waitOptions?: TestWaitOptions) => testWait((signal) => route.next(waitOptions, signal)),
                remove: () => route.remove(),
            })
        const wrapResponder = (response: TestResponse | EffectTestResponder): TestResponse | TestResponder => {
            if (typeof response !== "function") return response
            return (request: TestRequest) => {
                const outcome: unknown = response(request)
                if (!Effect.isEffect(outcome)) return outcome as TestResponse | Promise<TestResponse>
                return Effect.runPromiseExit(
                    (outcome as Effect.Effect<TestResponse, unknown>).pipe(Effect.provideContext(responderContext)),
                ).then((exit) => {
                    if (Exit.isSuccess(exit)) return exit.value
                    throw Cause.squash(exit.cause)
                })
            }
        }
        const wrapCommandHandler = (
            handler: EffectTestGatewayCommandHandler | undefined,
        ): TestGatewayCommandHandler | undefined => {
            if (typeof handler !== "function") return handler as TestGatewayCommandHandler | undefined
            return (command: TestGatewayCommand, controls: TestGatewayCommandControls) => {
                const outcome: unknown = handler(command, controls)
                if (!Effect.isEffect(outcome)) return outcome as void | Promise<void>
                return Effect.runPromiseExit(
                    (outcome as Effect.Effect<unknown, unknown>).pipe(Effect.provideContext(responderContext)),
                ).then((exit) => {
                    if (Exit.isFailure(exit)) throw Cause.squash(exit.cause)
                })
            }
        }
        const wrapHold = (hold: InternalTestHold): EffectTestHold =>
            Object.freeze({
                request: Effect.promise((signal) => hold.waitRequest(signal)),
                release: (response?: TestResponse) => hold.release(response),
                reject: (error?: unknown) => hold.reject(error),
                remove: () => hold.remove(),
            })
        interface WaiterSlot<A> {
            readonly matched: Deferred.Deferred<A, unknown>
            readonly source: EventSource<A>
            readonly isSettled: () => boolean
            readonly release: () => Effect.Effect<void>
        }
        const eventBus = clientServices(client)!.events as unknown as EventBus<SelectedMessage<F>>
        const openWaiterSlot = <K extends EventName>(
            event: K,
            filter: ((payload: EventMap<SelectedMessage<F>>[K]) => boolean) | undefined,
        ): Exit.Exit<WaiterSlot<EventMap<SelectedMessage<F>>[K]>> => {
            const sourceExit = Effect.runSyncExit(
                eventBus
                    .open(event, undefined, { whenClosed: "fail", defaultOverflow: "dropOldest" })
                    .pipe(Effect.orDie),
            )
            if (Exit.isFailure(sourceExit)) return Exit.failCause(sourceExit.cause)
            const source = sourceExit.value
            const matched = Deferred.makeUnsafe<EventMap<SelectedMessage<F>>[K], unknown>()
            let settled = false
            let released = false
            let draining = false
            const releaseWith = (closedByShutdown: boolean): Effect.Effect<void> =>
                Effect.suspend(() => {
                    if (released) return Effect.void
                    released = true
                    activeWaiters.delete(shutdownCleanup)
                    if (closedByShutdown && !settled) {
                        settled = true
                        Deferred.doneUnsafe(matched, Exit.die(new ClientClosedError()))
                    }
                    stopSourceClean()
                    return Effect.void
                })
            const shutdownCleanup = () => releaseWith(true)
            const stopSourceClean = () => {
                activeWaiters.delete(shutdownCleanup)
                // Drain queued deliveries before stop so EventSource never records internal waiter discards
                while (source.active && source.takeFirst(() => true) !== undefined) {
                    // drained
                }
                source.stop()
            }
            const drain = () => {
                if (draining) return
                draining = true
                try {
                    while (!settled && source.active) {
                        const delivery = source.takeFirst(() => true)
                        if (delivery === undefined) return
                        try {
                            if (filter === undefined || filter(delivery.message)) {
                                settled = true
                                Deferred.doneUnsafe(matched, Exit.succeed(delivery.message))
                                stopSourceClean()
                                return
                            }
                        } catch (error) {
                            settled = true
                            Deferred.doneUnsafe(matched, Exit.fail(error))
                            stopSourceClean()
                            return
                        }
                    }
                } finally {
                    draining = false
                }
            }
            source.onArrival(() => drain())
            activeWaiters.add(shutdownCleanup)
            return Exit.succeed({
                matched,
                source,
                isSettled: () => settled,
                release: () => releaseWith(false),
            })
        }
        const awaitWaiterSlot = <K extends EventName>(
            slot: WaiterSlot<EventMap<SelectedMessage<F>>[K]>,
        ): Effect.Effect<EventMap<SelectedMessage<F>>[K], TestTimeoutError> =>
            Effect.suspend(() => {
                if (harness.isClosed) return Effect.die(new ClientClosedError())
                const awaitMatched = Effect.raceFirst(
                    Deferred.await(slot.matched).pipe(Effect.orDie),
                    Deferred.await(slot.source.closed).pipe(
                        Effect.orDie,
                        Effect.andThen(
                            Effect.suspend(() =>
                                slot.isSettled()
                                    ? Deferred.await(slot.matched).pipe(Effect.orDie)
                                    : Effect.die(new ClientClosedError()),
                            ),
                        ),
                    ),
                )
                return awaitMatched.pipe(
                    Effect.flatMap((matched) =>
                        testWait((signal) => harness.idle(clientWork(client), undefined, signal)).pipe(
                            Effect.as(matched),
                        ),
                    ),
                )
            }).pipe(Effect.ensuring(slot.release()))
        const waitForHandled = <K extends EventName>(
            event: K,
            waitOptions?: TestWaitForHandledOptions<EventMap<SelectedMessage<F>>[K]>,
        ): Effect.Effect<EventMap<SelectedMessage<F>>[K], TestTimeoutError> => {
            let timeoutMs: number | undefined
            let filter: ((payload: EventMap<SelectedMessage<F>>[K]) => boolean) | undefined
            try {
                timeoutMs = waitTimeout(waitOptions, ["timeoutMs", "filter"])
                filter = waitOptions?.filter
                if (filter !== undefined && typeof filter !== "function")
                    return Effect.die(
                        new ConfigurationError("configuration", "Test waitForHandled filter must be a function"),
                    )
            } catch (error) {
                return Effect.die(error)
            }
            if (harness.isClosed || client.state === "Closed" || client.state === "Closing")
                return Effect.die(new ClientClosedError())
            const eager = openWaiterSlot(event, filter)
            if (Exit.isFailure(eager)) return Effect.failCause(eager.cause)
            let initialSlot: WaiterSlot<EventMap<SelectedMessage<F>>[K]> | undefined = eager.value
            return Effect.suspend(() => {
                if (harness.isClosed || client.state === "Closed" || client.state === "Closing") {
                    if (initialSlot !== undefined) {
                        const stale = initialSlot
                        initialSlot = undefined
                        return stale.release().pipe(Effect.andThen(Effect.die(new ClientClosedError())))
                    }
                    return Effect.die(new ClientClosedError())
                }
                let slot: WaiterSlot<EventMap<SelectedMessage<F>>[K]>
                if (initialSlot !== undefined) {
                    slot = initialSlot
                    initialSlot = undefined
                } else {
                    const fresh = openWaiterSlot(event, filter)
                    if (Exit.isFailure(fresh)) return Effect.failCause(fresh.cause)
                    slot = fresh.value
                }
                return withRealTimeout("waitForHandled", timeoutMs, awaitWaiterSlot(slot))
            })
        }
        const advanceClock =
            adjustableClock === undefined
                ? undefined
                : (ms: number) =>
                      Effect.runPromise(
                          adjustableClock.adjust(Duration.millis(ms)).pipe(Effect.provideContext(responderContext)),
                      )
        const test: TestClient<SelectedMessage<F>> = Object.freeze({
            client,
            fixtures: harness.fixtures,
            rest: Object.freeze({
                respond: (matcher: TestRequestMatcher, response: TestResponse | EffectTestResponder): TestRoute =>
                    wrapRoute(harness.http.respond(matcher, wrapResponder(response))),
                respondOnce: (matcher: TestRequestMatcher, response: TestResponse | EffectTestResponder): TestRoute =>
                    wrapRoute(harness.http.respondOnce(matcher, wrapResponder(response))),
                hold: (matcher: TestRequestMatcher): EffectTestHold => wrapHold(harness.http.hold(matcher)),
            }),
            gateway: Object.freeze({
                onCommand: (
                    matcher: TestGatewayCommandMatcher,
                    handler?: EffectTestGatewayCommandHandler,
                ): TestGatewayRoute => {
                    const route = harness.gateway.onCommand(matcher, wrapCommandHandler(handler))
                    return Object.freeze({
                        commands: () => route.commands(),
                        next: (waitOptions?: TestWaitOptions) => testWait((signal) => route.next(waitOptions, signal)),
                        remove: () => route.remove(),
                    })
                },
            }),
            transport: Object.freeze({ fetch: harness.http.fetch }),
            world: harness.world,
            ready: () =>
                client
                    .connect()
                    .pipe(
                        Effect.andThen(Effect.promise((signal) => harness.syncReadyGuilds(clientWork(client), signal))),
                    ),
            emit: (type: string, payload: unknown, options?: TestEmitOptions) =>
                Effect.sync(() => harness.emit(type, payload, options)),
            emitGatewayError: (data: GatewayErrorData, options?: TestEmitOptions) =>
                Effect.sync(() => harness.gateway.emitGatewayError(data, options)),
            disconnect: (options?: TestDisconnectOptions) => Effect.sync(() => harness.gateway.disconnect(options)),
            requests: () => harness.http.requests(),
            commands: () => harness.gateway.commands(),
            logs: () => harness.logs(),
            failures: () => harness.failures(),
            idle: (options?: TestWaitOptions) =>
                testWait((signal) => harness.idle(clientWork(client), options, signal)),
            waitForHandled,
            replay: (events: Iterable<TestReplayEvent>, replayOptions?: TestReplayOptions) =>
                testWait((signal) =>
                    harness.replay(clientWork(client), events, replayOptions, { signal, advanceClock }),
                ),
            counters: () => client.diagnostics().counters,
            shutdown: () =>
                closeAllWaiters().pipe(
                    Effect.andThen(client.shutdown()),
                    Effect.ensuring(Effect.sync(() => harness.close())),
                    Effect.andThen(
                        Effect.try({
                            try: () => harness.checkFailures(),
                            catch: (error) => error as UnhandledTestFailuresError,
                        }),
                    ),
                ),
        })
        return { test, harness }
    })
}

/**
 * Effect service holding a native test client, for applications whose code reads the client from the FluxerClient
 * service. Build both services with FluxerTestClient.layer(options) and read the controls with `yield* FluxerTestClient`
 *
 * @example
 * ```ts
 * import { Effect } from "effect"
 * import { FluxerClient } from "@neontechspace/fluxerly/effect"
 * import { FluxerTestClient } from "@neontechspace/fluxerly/effect/testing"
 *
 * // Application code that depends on the FluxerClient service
 * const registerPing = Effect.gen(function* () {
 *     const client = yield* FluxerClient
 *     yield* client.on("messageCreate", (message) =>
 *         message.content === "!ping" ? client.messages.reply(message, "Pong!") : Effect.void,
 *     )
 * })
 *
 * export const pingTest = Effect.gen(function* () {
 *     yield* registerPing
 *     const test = yield* FluxerTestClient
 *     const replies = test.rest.respond("POST /channels/:id/messages", {
 *         body: test.fixtures.message({ content: "Pong!" }),
 *     })
 *     yield* test.ready()
 *     yield* test.emit("MESSAGE_CREATE", test.fixtures.message({ content: "!ping" }))
 *     return yield* replies.next()
 * }).pipe(Effect.scoped, Effect.provide(FluxerTestClient.layer()))
 * ```
 *
 * @category Testing
 */
export class FluxerTestClient extends Context.Service<FluxerTestClient, TestClient>()(
    "@neontechspace/fluxerly/FluxerTestClient",
) {
    /**
     * Build a test client with createTestClient and provide it twice: Its client as the FluxerClient service, so
     * application code runs unchanged, and the whole test client as the FluxerTestClient service, for the controls.
     * The layer takes the options of createTestClient without messageFields, because FluxerClient holds full messages.
     * The client is created in the layer's Scope without connecting, and closing that Scope shuts it down and closes the
     * test transport. It dies with UnhandledTestFailuresError when a handler or command failed without an onError hook and
     * the test did not read that failure from failures(). Invalid options are a defect carrying ConfigurationError, as
     * with createTestClient. Each build of the layer creates its own test client
     */
    static layer<
        E = never,
        R = never,
        ShardingIdentifyServices = R,
        ShardingLoadServices = ShardingIdentifyServices,
        ShardingSaveServices = ShardingLoadServices,
    >(
        options?: Omit<
            TestClientOptions<E, R, undefined, ShardingIdentifyServices, ShardingLoadServices, ShardingSaveServices>,
            "messageFields"
        >,
    ): Layer.Layer<
        FluxerTestClient | FluxerClient,
        never,
        Exclude<R | ShardingIdentifyServices | ShardingLoadServices | ShardingSaveServices, Scope.Scope>
    > {
        return Layer.effectContext(
            createTestClient<E, R, undefined, ShardingIdentifyServices, ShardingLoadServices, ShardingSaveServices>(
                options as TestClientOptions<
                    E,
                    R,
                    undefined,
                    ShardingIdentifyServices,
                    ShardingLoadServices,
                    ShardingSaveServices
                >,
            ).pipe(
                Effect.map((test) => Context.make(FluxerTestClient, test).pipe(Context.add(FluxerClient, test.client))),
            ),
        )
    }
}

/**
 * Options for createTestBot: Every native runBot option except token, transport and instance, plus test settings.
 * The signal, processSignals, reportFailure and drainMs settings are accepted and ignored, so a bot's own options
 * object can be passed unchanged
 *
 * @category Testing
 */
export type TestBotOptions<
    EventError = never,
    EventServices = never,
    OptionsError = never,
    OptionsServices = never,
    F extends MessageFields | undefined = undefined,
    SetupServices = never,
    TeardownServices = never,
    ShardingIdentifyServices = OptionsServices,
    ShardingLoadServices = ShardingIdentifyServices,
    ShardingSaveServices = ShardingLoadServices,
    State = void,
    LayerOut = never,
    LayerError = never,
    LayerIn = never,
> = Omit<
    TestClientOptions<
        OptionsError,
        OptionsServices,
        F,
        ShardingIdentifyServices,
        ShardingLoadServices,
        ShardingSaveServices
    >,
    "token"
> & {
    /** Event handlers, as in runBot */
    readonly events?: BotEvents<EventError, EventServices, SelectedMessage<F>, State>
    /** Skip bot-authored messageCreate and messageUpdate events in the handlers, as in runBot. Defaults to true */
    readonly ignoreBots?: boolean
    /** Prefix commands, as in runBot */
    readonly commands?: BotCommandsOptions<
        SelectedMessage<F>,
        Readonly<Record<string, unknown>>,
        BotCommandEntries<Readonly<Record<string, unknown>>>,
        never,
        never,
        never,
        {},
        State
    >
    /** Startup work that ready runs before connecting, as in runBot. A non-undefined produced value becomes `state` in event handlers, commands and teardown */
    readonly setup?: (
        client: Client<SelectedMessage<F>>,
    ) => Effect.Effect<[State] extends [void] ? unknown : State, unknown, SetupServices | Scope.Scope>
    /** Cleanup work run once after client shutdown finishes, as in runBot */
    readonly teardown?: [State] extends [void]
        ? (client: Client<SelectedMessage<F>>) => Effect.Effect<unknown, unknown, TeardownServices | Scope.Scope>
        : (
              client: Client<SelectedMessage<F>>,
              state?: State,
          ) => Effect.Effect<unknown, unknown, TeardownServices | Scope.Scope>
    /** Token passed to the client, never sent anywhere. Accepts a plain string, Redacted string or Effect Config. Omit it, pass undefined or pass a Config to use the fixture token */
    readonly token?:
        string | Redacted.Redacted<string> | Config.Config<Redacted.Redacted<string> | string | undefined> | undefined
    /** Optional Effect Layer built in the test bot's Scope to provide services to setup, events, commands and teardown */
    readonly layer?: Layer.Layer<LayerOut, LayerError, LayerIn>
    /** Ignored in tests. The creating Scope owns the client's lifetime */
    readonly signal?: unknown
    /** Ignored in tests, which never handle process signals */
    readonly processSignals?: boolean
    /** Ignored in tests, which never set the process exit code */
    readonly reportFailure?: boolean
    /** Ignored in tests. Use client.shutdown({ drainMs }) to test a drain */
    readonly drainMs?: number
}

/**
 * A native test client running a bot written for runBot. It is a TestClient whose ready first runs the bot's setup,
 * with say, turn and react to send user messages and reactions to the bot and inspect high-level outcomes
 *
 * @category Testing
 */
export interface TestBot<M extends MessageCore = Message> extends Omit<TestClient<M>, "ready" | "shutdown"> {
    /**
     * Run the bot's setup once, then connect to the test gateway and complete once every shard it owns is READY.
     * Repeating it runs setup no more and completes without opening another socket while connected
     *
     * @remarks
     * A failed setup fails with ApplicationError whose source is "runBot setup", before connecting, and a failed
     * connection fails with its connect failure. Shutdown prevents new setup. If shutdown interrupts pending
     * setup, ready fails with ClientClosedError
     */
    ready(): Effect.Effect<void, ConnectError | ApplicationError>
    /**
     * Deliver a message with this content from a human user, wait until the bot has settled as idle does, and return
     * confirmed message sends in request order, or an empty list when none were confirmed. Run ready first.
     * Each entry is the channel message returned by a successful send, before any later edit or deletion.
     * A rejected, cancelled or uncertain attempt contributes no reply. A successful retry contributes one.
     * Inspect requests() for all attempts, their outcomes and other actions such as edits and reactions.
     * The message comes from the fixture set's default human author in its default channel and community, or from the
     * selected world persona when options.persona is passed (which requires an attached world). The options.message
     * field replaces any of those wire fields. The content is normalized as Fluxer normalizes sent text,
     * without form feed (U+000C) or U+202E and with surrounding whitespace trimmed, so "!ping " arrives as "!ping".
     * Use emit with fixtures.message to deliver content unchanged. Like idle, say has no deadline unless
     * options.timeoutMs is set
     *
     * @remarks
     * Fails with TestTimeoutError when options.timeoutMs elapses while the bot is still busy, and dies with
     * ClientClosedError after shutdown. A command that waits for another message or for TestClock keeps say pending, so
     * for a conversation register a rest.respond route for the bot's question, deliver the first message with emit and
     * await the route's next(), then answer with say, or advance TestClock and run idle. Dies with ConfigurationError
     * for content that is not a string, invalid options, before ready and when gateway filtering would suppress the
     * message, as emit does
     *
     * @example
     * ```ts
     * import { Effect } from "effect"
     * import { createTestBot } from "@neontechspace/fluxerly/effect/testing"
     *
     * export const sayTest = Effect.scoped(
     *     Effect.gen(function* () {
     *         const test = yield* createTestBot({
     *             commands: { prefix: "!", commands: { ping: { execute: ({ reply }) => reply("Pong!") } } },
     *         })
     *         yield* test.ready()
     *         const replies = yield* test.say("!ping")
     *         return replies.map((message) => message.content)
     *     }),
     * )
     * ```
     */
    say(content: string, options?: TestSayOptions): Effect.Effect<readonly WireMessage[], TestTimeoutError>
    /**
     * Deliver a message with this content from a human user like say, wait until the bot settles, and return a
     * structured summary of the incoming message and every successful bot reply, edit, deletion, reaction, role change,
     * channel edit, ban and kick recorded during the turn. Run ready first.
     * Replies follow the same confirmation rules as say. Inspect requests() for rejected or uncertain attempts
     *
     * @remarks
     * Fails with TestTimeoutError when options.timeoutMs elapses while the bot is still busy, and dies with
     * ClientClosedError after shutdown. Invalid content or options die with ConfigurationError
     */
    turn(content: string, options?: TestSayOptions): Effect.Effect<TestTurnResult, TestTimeoutError>
    /**
     * Deliver a MESSAGE_REACTION_ADD (or MESSAGE_REACTION_REMOVE when options.action is "remove") dispatch targeting
     * the given message, synchronize reaction state on any attached test world, wait until the bot settles as idle
     * does, and return confirmed message sends in request order as say does. Run ready first.
     * Rejected or uncertain sends stay visible through requests() without counting as replies.
     * Accepts a Unicode emoji such as "👍", "name:id", "<:name:id>" or "<a:name:id>".
     * Passing options.persona requires an attached world and uses that persona's account, membership and default
     * channel. Like idle and say, react has no deadline unless options.timeoutMs is set
     *
     * @remarks
     * Fails with TestTimeoutError when options.timeoutMs elapses while the bot is still busy, and dies with
     * ClientClosedError after shutdown. Invalid targets, emojis or options are a defect carrying ConfigurationError
     */
    react(
        target: TestReactionTarget,
        emoji: string,
        options?: TestReactOptions,
    ): Effect.Effect<readonly WireMessage[], TestTimeoutError>
    /**
     * Signal pending setup to stop, shut down the client and close the test transport. Wait for setup to finish
     * before running any bot teardown once. Reports UnhandledTestFailuresError when application code failed without
     * a handler and failures() did not return that failure, or ApplicationError whose source is "runBot teardown"
     * when teardown fails. Each failure is reported once, so repeating it succeeds
     *
     * @remarks
     * Interrupts the setup fiber and waits for its finalizers.
     * Fails with UnhandledTestFailuresError or ApplicationError. Closing the creating scope does the same, dying with
     * any unreported failure
     */
    shutdown(): Effect.Effect<void, UnhandledTestFailuresError | ApplicationError>
}

/**
 * Create a test client that runs a bot written for the native runBot: Its events, ignoreBots setting, commands, setup
 * Effect and teardown Effect, with the same handler contexts, delivery defaults and command router as runBot. Pass the
 * bot's own options object: Its signal, processSignals, reportFailure and drainMs settings are ignored, an undefined
 * token uses the fixture token, and transport and instance belong to the test client. Handlers and commands are
 * registered when the Effect runs, ready runs setup before connecting, and shutdown or closing the creating Scope runs
 * teardown once after client shutdown finishes, as runBot does. Automatic gateway filtering sees the bot's handlers,
 * commands and setup registrations, and emit dies for dispatches that list suppresses
 *
 * @remarks
 * Invalid options die with ConfigurationError, as in runBot, and a commands register callback that throws fails with
 * its ApplicationError. The services that handlers, commands, setup and teardown need are required by this Effect.
 * The runBot supervision of a stopped subscription does not apply in tests
 *
 * @example
 * ```ts
 * import { Effect } from "effect"
 * import { createTestBot } from "@neontechspace/fluxerly/effect/testing"
 *
 * export const pingTest = Effect.scoped(
 *     Effect.gen(function* () {
 *         const test = yield* createTestBot({
 *             commands: { prefix: "!", commands: { ping: { execute: ({ reply }) => reply("Pong!") } } },
 *         })
 *         yield* test.ready()
 *         // The test transport answers the reply with an echoed message, so no rest.respond fixture is needed
 *         return yield* test.say("!ping")
 *     }),
 * )
 * ```
 *
 * @category Testing
 */
export function createTestBot<
    const F extends MessageFields | undefined = undefined,
    const Events = unknown,
    const S extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
    const C extends BotCommandEntries<S> = BotCommandEntries<S>,
    RouterServices = never,
    OptionsError = never,
    OptionsServices = never,
    SetupServices = never,
    ReadyServices = never,
    Callbacks = unknown,
    const G extends Readonly<Record<string, unknown>> = {},
    TeardownServices = never,
    ShardingIdentifyServices = never,
    ShardingLoadServices = never,
    ShardingSaveServices = never,
    SetupState = void,
    LayerOut = never,
    LayerError = never,
    LayerIn = never,
>(
    options: Omit<
        TestClientOptions<
            OptionsError,
            OptionsServices,
            F,
            ShardingIdentifyServices,
            ShardingLoadServices,
            ShardingSaveServices
        >,
        "token"
    > & {
        /** Event handlers, as in runBot */
        readonly events?: BotEvents<unknown, unknown, SelectedMessage<F>, NoInfer<SetupState>>
        /** Skip bot-authored messageCreate and messageUpdate events in the handlers, as in runBot. Defaults to true */
        readonly ignoreBots?: boolean
        /** Prefix commands, as in runBot */
        readonly commands?: BotCommandsOptions<
            SelectedMessage<F>,
            S,
            C,
            [NoInfer<RouterServices>] extends [never] ? unknown : NoInfer<RouterServices>,
            [NoInfer<ReadyServices>] extends [never] ? unknown : NoInfer<ReadyServices>,
            unknown,
            G,
            NoInfer<SetupState>
        >
        /** Startup work that ready runs before connecting, as in runBot. A non-undefined produced value becomes `state` in event handlers, commands and teardown */
        readonly setup?: (client: Client<SelectedMessage<F>>) => Effect.Effect<SetupState, unknown, SetupServices>
        /** Cleanup work run once after client shutdown finishes, as in runBot */
        readonly teardown?: (
            client: Client<SelectedMessage<F>>,
            state?: [NoInfer<SetupState>] extends [void] ? undefined : NoInfer<SetupState>,
        ) => Effect.Effect<unknown, unknown, TeardownServices>
        /** Token passed to the client, never sent anywhere. Accepts a plain string, Redacted string or Effect Config. Omit it, pass undefined or pass a Config to use the fixture token */
        readonly token?:
            | string
            | Redacted.Redacted<string>
            | Config.Config<Redacted.Redacted<string> | string | undefined>
            | undefined
        /** Optional Effect Layer built in the test bot's Scope to provide services to setup, events, commands and teardown */
        readonly layer?: Layer.Layer<LayerOut, LayerError, LayerIn>
        /** Ignored in tests. The creating Scope owns the client's lifetime */
        readonly signal?: unknown
        /** Ignored in tests, which never handle process signals */
        readonly processSignals?: boolean
        /** Ignored in tests, which never set the process exit code */
        readonly reportFailure?: boolean
        /** Ignored in tests. Use client.shutdown({ drainMs }) to test a drain */
        readonly drainMs?: number
    } & {
        /**
         * The same event handlers, read on their own so that a union-typed option keeps every member's handler services.
         * Inferred from this separate member, because without exactOptionalPropertyTypes the optional property adds
         * undefined, and inference into an intersection inside that union kept only the first member
         */
        readonly events?: Events
        /**
         * The same prefix commands, read on their own so that a union-typed option keeps every member's callback services.
         * Inferred from this separate member, because without exactOptionalPropertyTypes the optional property adds
         * undefined, and inference into an intersection inside that union kept only the first member
         */
        readonly commands?: Callbacks
    } & ([unknown extends Events ? never : Events extends unknown ? Exclude<keyof Events, EventName> : never] extends [
            never,
        ]
            ? {}
            : {
                  /** Disallows keys outside EventName on any member of an inline or union-typed events object */
                  readonly events?: Record<
                      unknown extends Events
                          ? never
                          : Events extends unknown
                            ? Exclude<keyof Events, EventName>
                            : never,
                      never
                  >
              }) &
        ([
            unknown extends Callbacks
                ? never
                : Callbacks extends unknown
                  ? Exclude<keyof Callbacks, keyof BotCommandsOptions>
                  : never,
        ] extends [never]
            ? {}
            : {
                  /** Disallows keys outside BotCommandsOptions on any member of an inline or union-typed commands object */
                  readonly commands?: Record<
                      unknown extends Callbacks
                          ? never
                          : Callbacks extends unknown
                            ? Exclude<keyof Callbacks, keyof BotCommandsOptions>
                            : never,
                      never
                  >
              }) &
        ([
            unknown extends Callbacks
                ? never
                : Callbacks extends unknown
                  ? Callbacks[keyof Callbacks & "commands"] extends infer Batch
                      ? Batch extends unknown
                          ? unknown extends Batch
                              ? never
                              : Batch extends (...args: never[]) => unknown
                                ? never
                                : Batch[keyof Batch] extends infer Entry
                                  ? Entry extends unknown
                                      ? unknown extends Entry
                                          ? never
                                          : Exclude<
                                                keyof Entry,
                                                keyof Omit<
                                                    PrefixCommand<unknown, unknown, CommandArgumentSchema, MessageCore>,
                                                    "name"
                                                >
                                            >
                                      : never
                                  : never
                          : never
                      : never
                  : never,
        ] extends [never]
            ? {}
            : {
                  /** Disallows "name" and unknown command keys on any member of an inline or union-typed commands batch */
                  readonly commands?: {
                      /** Batch entries checked against PrefixCommand keys excluding "name" */
                      readonly commands?: {
                          readonly [
                              K in unknown extends Callbacks
                                  ? never
                                  : Callbacks extends unknown
                                    ? Callbacks[keyof Callbacks & "commands"] extends infer Batch
                                        ? Batch extends unknown
                                            ? unknown extends Batch
                                                ? never
                                                : Batch extends (...args: never[]) => unknown
                                                  ? never
                                                  : keyof Batch
                                            : never
                                        : never
                                    : never
                          ]?: Record<
                              unknown extends Callbacks
                                  ? never
                                  : Callbacks extends unknown
                                    ? Callbacks[keyof Callbacks & "commands"] extends infer Batch
                                        ? Batch extends unknown
                                            ? unknown extends Batch
                                                ? never
                                                : Batch extends (...args: never[]) => unknown
                                                  ? never
                                                  : Batch[K & keyof Batch] extends infer Entry
                                                    ? Entry extends unknown
                                                        ? unknown extends Entry
                                                            ? never
                                                            : Exclude<
                                                                  keyof Entry,
                                                                  keyof Omit<
                                                                      PrefixCommand<
                                                                          unknown,
                                                                          unknown,
                                                                          CommandArgumentSchema,
                                                                          MessageCore
                                                                      >,
                                                                      "name"
                                                                  >
                                                              >
                                                        : never
                                                    : never
                                            : never
                                        : never
                                    : never,
                              never
                          >
                      }
                  }
              }),
): Effect.Effect<
    TestBot<SelectedMessage<F>>,
    ApplicationError | LayerError,
    | Scope.Scope
    | Exclude<
          | BotEventServices<Events>
          | BatchRequirements<C>
          | RouterServices
          | OptionsServices
          | ShardingIdentifyServices
          | ShardingLoadServices
          | ShardingSaveServices
          | SetupServices
          | ReadyServices
          | BotCommandCallbackServices<Callbacks>
          | TeardownServices,
          Scope.Scope | LayerOut
      >
    | Exclude<LayerIn, Scope.Scope>
> {
    return Effect.gen(function* () {
        if (typeof options !== "object" || options === null || Array.isArray(options))
            return yield* Effect.die(new ConfigurationError("configuration", "Bot options must be an object"))
        yield* Effect.sync(() => checkTestOptionKeys(options, nativeBotOptionKeys))
        const {
            events,
            ignoreBots,
            commands,
            setup,
            teardown,
            token,
            layer,
            signal: _signal,
            processSignals: _processSignals,
            reportFailure: _reportFailure,
            drainMs: _drainMs,
            ...clientOptions
        } = options
        if (teardown !== undefined && typeof teardown !== "function")
            return yield* Effect.die(new ConfigurationError("teardown", 'The option "teardown" must be a function'))
        if (layer !== undefined && !Layer.isLayer(layer))
            return yield* Effect.die(
                new ConfigurationError("configuration", 'The option "layer" must be an Effect Layer'),
            )
        const effectiveToken = Config.isConfig(token) ? undefined : token
        // Capture services and Scope up front, build optional bot.layer first so its finalizers run after client shutdown and teardown
        const outerContext = yield* Effect.context<Scope.Scope>()
        const providedContext =
            layer !== undefined ? yield* Layer.build(layer as Layer.Layer<unknown, unknown, unknown>) : undefined
        const context = providedContext !== undefined ? Context.merge(outerContext, providedContext) : outerContext
        const teardownContext = Context.omit(Scope.Scope)(context)
        let installed = false
        let createdClient: Client<SelectedMessage<F>> | undefined
        let teardownReported = false
        let setupStateReady = false
        let setupStateValue: unknown
        const runTeardownOnce =
            teardown === undefined
                ? undefined
                : yield* Effect.cached(
                      Effect.scoped(
                          Effect.suspend(() => {
                              const result: unknown =
                                  setupStateReady && setupStateValue !== undefined
                                      ? (teardown as (client: Client<SelectedMessage<F>>, state?: unknown) => unknown)(
                                            createdClient!,
                                            setupStateValue,
                                        )
                                      : (teardown as (client: Client<SelectedMessage<F>>) => unknown)(createdClient!)
                              return Effect.isEffect(result)
                                  ? result
                                  : Effect.die(
                                        new ConfigurationError(
                                            "teardown",
                                            'The option "teardown" must return an Effect',
                                        ),
                                    )
                          }).pipe(
                              mapFailureCause(
                                  keepConvertedFailures,
                                  (error) => new ApplicationError("runBot teardown", error),
                              ),
                              Effect.asVoid,
                          ) as Effect.Effect<void, ApplicationError, Scope.Scope>,
                      ).pipe(Effect.provideContext(teardownContext)) as Effect.Effect<void, ApplicationError>,
                  )
        const finishTeardown = (): Effect.Effect<void, ApplicationError> =>
            Effect.suspend(() => {
                if (!installed || runTeardownOnce === undefined || teardownReported) return Effect.void
                return Effect.exit(runTeardownOnce).pipe(
                    Effect.flatMap((exit) => {
                        if (teardownReported) return Effect.void
                        teardownReported = true
                        return Exit.isSuccess(exit) ? Effect.void : Effect.failCause(exit.cause)
                    }),
                )
            })
        if (runTeardownOnce !== undefined) {
            // Added before openTestClient so Scope finalization runs teardown after client.shutdown() and harness.close()
            yield* Effect.addFinalizer(() => Effect.orDie(finishTeardown()))
        }
        const { test, harness } = yield* openTestClient({
            ...clientOptions,
            ...(effectiveToken === undefined ? {} : { token: effectiveToken }),
        } as TestClientOptions<
            OptionsError,
            OptionsServices,
            F,
            ShardingIdentifyServices,
            ShardingLoadServices,
            ShardingSaveServices
        >).pipe(Effect.provideContext(context))
        createdClient = test.client
        const trackedSetup =
            typeof setup === "function"
                ? (client: Client<SelectedMessage<F>>) => {
                      const result: unknown = (setup as (client: Client<SelectedMessage<F>>) => unknown)(client)
                      if (!Effect.isEffect(result)) return result
                      return result.pipe(
                          Effect.tap((value) =>
                              Effect.sync(() => {
                                  setupStateValue = value
                                  setupStateReady = true
                              }),
                          ),
                      )
                  }
                : setup
        const runSetup = yield* installNativeTestBot(test.client as unknown as Client, {
            events,
            ignoreBots,
            commands,
            setup: trackedSetup,
        }).pipe(Effect.provideContext(context))
        installed = true
        // Only the setup fiber belongs to this scope. Services and resources use the bot's original scope.
        // Concurrent shutdown calls and scope closure must all wait for the same setup finalizers before teardown
        const setupScope = Scope.makeUnsafe()
        const stopSetup = yield* Effect.cached(Scope.close(setupScope, Exit.void))
        const setupOnce = yield* Effect.cached(
            Effect.acquireUseRelease(
                Effect.forkIn(runSetup.pipe(Effect.provideContext(context)), setupScope),
                Fiber.await,
                Fiber.interrupt,
            ).pipe(
                Effect.flatMap((exit): Effect.Effect<void, ApplicationError | ClientClosedError> =>
                    Exit.isFailure(exit) && setupScope.state._tag === "Closed" && Cause.hasInterruptsOnly(exit.cause)
                        ? Effect.fail(new ClientClosedError())
                        : exit,
                ),
            ),
        )
        // Setup finalizers can wait for client closure. Start both cleanups and retain failures from either one
        const shutdownClient = Effect.uninterruptible(
            Effect.all([Effect.exit(stopSetup), Effect.exit(test.shutdown())], { concurrency: 2 }).pipe(
                Effect.flatMap((exits) => Exit.asVoidAll(exits)),
            ),
        )
        // With no active setup fiber the client's own scope finalizers already handle shutdown
        yield* Effect.addFinalizer(() => (setupScope.state._tag === "Open" ? Effect.orDie(shutdownClient) : stopSetup))
        const shutdown =
            runTeardownOnce === undefined
                ? () => shutdownClient
                : (): Effect.Effect<void, UnhandledTestFailuresError | ApplicationError> =>
                      Effect.exit(shutdownClient).pipe(
                          Effect.flatMap((shutdownExit) =>
                              Effect.exit(finishTeardown()).pipe(
                                  Effect.flatMap((teardownExit) => {
                                      const combined = Exit.asVoidAll([shutdownExit, teardownExit])
                                      return Exit.isFailure(combined) ? Effect.failCause(combined.cause) : Effect.void
                                  }),
                              ),
                          ),
                      )
        return Object.freeze({
            ...test,
            ready: () =>
                Effect.suspend(() =>
                    setupScope.state._tag === "Closed" ||
                    test.client.state === "Closing" ||
                    test.client.state === "Closed"
                        ? Effect.fail(new ClientClosedError())
                        : setupOnce.pipe(Effect.andThen(test.ready())),
                ),
            say: (content: string, sayOptions?: TestSayOptions) =>
                testWait((signal) => harness.say(clientWork(test.client), content, sayOptions, signal)),
            turn: (content: string, turnOptions?: TestSayOptions) =>
                testWait((signal) => harness.turn(clientWork(test.client), content, turnOptions, signal)),
            react: (target: TestReactionTarget, emoji: string, reactOptions?: TestReactOptions) =>
                testWait((signal) =>
                    harness.react(clientWork(test.client), { target, emoji, options: reactOptions, signal }),
                ),
            shutdown,
        })
    }) as never
}

const runTestBotOptionKeys = ["layer", "ready", "world", "user", "heartbeatIntervalMs"]

/**
 * Options for {@link runTestBot}: Optional Effect Layer, automatic ready() toggle and per-test world overrides
 *
 * @category Testing
 */
export interface RunTestBotOptions<LayerOut = never, LayerError = never, LayerIn = never> {
    /** Optional Effect Layer built for the duration of the test and provided to the bot and test body */
    readonly layer?: Layer.Layer<LayerOut, LayerError, LayerIn>
    /** Whether to connect with test.ready() before invoking the test callback, default true */
    readonly ready?: boolean
    /** Override the bot's TestWorld configuration for this test run */
    readonly world?: TestSettings["world"]
    /** Override the bot account returned in READY for this test run */
    readonly user?: TestSettings["user"]
    /** Override the fake gateway heartbeat interval in milliseconds for this test run */
    readonly heartbeatIntervalMs?: TestSettings["heartbeatIntervalMs"]
}

/**
 * Run a native Effect test bot inside a managed Scope and Promise: Creates the test bot from bot options (such as a
 * defineBot export), optionally provides an Effect Layer, connects with ready() by default, executes the Effect test
 * callback and closes the Scope cleanly on completion. Any failure or unhandled test failure rejects the returned
 * Promise with the unwrapped error
 *
 * @example
 * ```ts
 * import assert from "node:assert/strict"
 * import { Effect } from "effect"
 * import { defineBot } from "@neontechspace/fluxerly/effect"
 * import { runTestBot } from "@neontechspace/fluxerly/effect/testing"
 *
 * const bot = defineBot({
 *     commands: { prefix: "!", commands: { ping: { execute: ({ reply }) => reply("Pong!") } } },
 * })
 *
 * export async function pingCheck() {
 *     const replies = await runTestBot(bot, (test) => test.say("!ping"))
 *     assert.equal(replies[0]?.content, "Pong!")
 * }
 * ```
 *
 * @category Testing
 */
export async function runTestBot<
    const F extends MessageFields | undefined = undefined,
    const Events = unknown,
    const S extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
    const C extends BotCommandEntries<S> = BotCommandEntries<S>,
    RouterServices = never,
    OptionsError = never,
    OptionsServices = never,
    SetupServices = never,
    ReadyServices = never,
    Callbacks = unknown,
    const G extends Readonly<Record<string, unknown>> = {},
    TeardownServices = never,
    ShardingIdentifyServices = never,
    ShardingLoadServices = never,
    ShardingSaveServices = never,
    SetupState = void,
    BotLayerOut = never,
    BotLayerError = never,
    BotLayerIn = never,
    A = void,
    E = unknown,
    LayerOut = never,
    LayerError = never,
>(
    bot: Omit<
        TestClientOptions<
            OptionsError,
            OptionsServices,
            F,
            ShardingIdentifyServices,
            ShardingLoadServices,
            ShardingSaveServices
        >,
        "token"
    > & {
        readonly events?: BotEvents<unknown, unknown, SelectedMessage<F>, NoInfer<SetupState>>
        readonly ignoreBots?: boolean
        readonly commands?: BotCommandsOptions<
            SelectedMessage<F>,
            S,
            C,
            [NoInfer<RouterServices>] extends [never] ? unknown : NoInfer<RouterServices>,
            [NoInfer<ReadyServices>] extends [never] ? unknown : NoInfer<ReadyServices>,
            unknown,
            G,
            NoInfer<SetupState>
        >
        readonly setup?: (client: Client<SelectedMessage<F>>) => Effect.Effect<SetupState, unknown, SetupServices>
        readonly teardown?: (
            client: Client<SelectedMessage<F>>,
            state?: [NoInfer<SetupState>] extends [void] ? undefined : NoInfer<SetupState>,
        ) => Effect.Effect<unknown, unknown, TeardownServices>
        readonly token?:
            | string
            | Redacted.Redacted<string>
            | Config.Config<Redacted.Redacted<string> | string | undefined>
            | undefined
        readonly layer?: Layer.Layer<BotLayerOut, BotLayerError, BotLayerIn>
        readonly signal?: unknown
        readonly processSignals?: boolean
        readonly reportFailure?: boolean
        readonly drainMs?: number
    } & {
        readonly events?: Events
        readonly commands?: Callbacks
    },
    run: (test: TestBot<SelectedMessage<F>>) => Effect.Effect<A, E, LayerOut | Scope.Scope>,
    ...args: [
        | Exclude<
              | BotEventServices<Events>
              | BatchRequirements<C>
              | RouterServices
              | OptionsServices
              | ShardingIdentifyServices
              | ShardingLoadServices
              | ShardingSaveServices
              | SetupServices
              | ReadyServices
              | BotCommandCallbackServices<Callbacks>
              | TeardownServices,
              Scope.Scope | BotLayerOut
          >
        | Exclude<BotLayerIn, Scope.Scope>
        | Exclude<LayerOut, Scope.Scope>,
    ] extends [never]
        ? [options?: RunTestBotOptions<NoInfer<LayerOut>, LayerError, never>]
        : [
              options: Omit<RunTestBotOptions<NoInfer<LayerOut>, LayerError, never>, "layer"> & {
                  /** Effect Layer providing every service required by the bot and test run Effect */
                  readonly layer: Layer.Layer<
                      NoInfer<
                          | Exclude<
                                | BotEventServices<Events>
                                | BatchRequirements<C>
                                | RouterServices
                                | OptionsServices
                                | ShardingIdentifyServices
                                | ShardingLoadServices
                                | ShardingSaveServices
                                | SetupServices
                                | ReadyServices
                                | BotCommandCallbackServices<Callbacks>
                                | TeardownServices,
                                Scope.Scope | BotLayerOut
                            >
                          | Exclude<BotLayerIn, Scope.Scope>
                          | Exclude<LayerOut, Scope.Scope>
                      >,
                      LayerError,
                      never
                  >
              },
          ]
): Promise<A> {
    const options = args[0]
    if (typeof bot !== "object" || bot === null || Array.isArray(bot))
        throw new ConfigurationError("configuration", "Bot options must be an object")
    if (typeof run !== "function")
        throw new ConfigurationError("configuration", "The runTestBot callback must be a function")
    if (options !== undefined) {
        if (typeof options !== "object" || options === null || Array.isArray(options))
            throw new ConfigurationError("configuration", "The runTestBot options must be an object")
        const unsupported = Object.keys(options).find((key) => !runTestBotOptionKeys.includes(key))
        if (unsupported !== undefined)
            throw new ConfigurationError(
                "configuration",
                `Unsupported runTestBot option ${JSON.stringify(unsupported)}`,
            )
        if (options.ready !== undefined && typeof options.ready !== "boolean")
            throw new ConfigurationError("configuration", 'The runTestBot option "ready" must be a boolean')
        if (options.layer !== undefined && !Layer.isLayer(options.layer))
            throw new ConfigurationError("configuration", 'The runTestBot option "layer" must be an Effect Layer')
    }
    const merged =
        options === undefined
            ? bot
            : {
                  ...bot,
                  ...(options.world !== undefined ? { world: options.world } : {}),
                  ...(options.user !== undefined ? { user: options.user } : {}),
                  ...(options.heartbeatIntervalMs !== undefined
                      ? { heartbeatIntervalMs: options.heartbeatIntervalMs }
                      : {}),
              }
    const program = Effect.scoped(
        Effect.gen(function* () {
            const test = yield* createTestBot(merged as never)
            if (options?.ready !== false) yield* test.ready()
            const body: unknown = run(test as unknown as TestBot<SelectedMessage<F>>)
            if (!Effect.isEffect(body))
                return yield* Effect.die(
                    new ConfigurationError("configuration", "The runTestBot callback must return an Effect"),
                )
            return yield* body as Effect.Effect<A, unknown, Scope.Scope>
        }),
    )
    const provided =
        options?.layer !== undefined
            ? program.pipe(Effect.provide(options.layer as Layer.Layer<never, unknown, never>))
            : program
    const exit = await Effect.runPromiseExit(provided as Effect.Effect<A, unknown, never>)
    if (Exit.isSuccess(exit)) return exit.value
    throw Cause.squash(exit.cause)
}
