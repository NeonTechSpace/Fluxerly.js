/**
 * Test Fluxer bots built with the default API without a network, a token or a Fluxer account.
 * Import from @neontechspace/fluxerly/testing in application tests
 *
 * @example
 * ```ts
 * import assert from "node:assert/strict"
 * import { createTestClient } from "@neontechspace/fluxerly/testing"
 *
 * const test = createTestClient()
 * try {
 *     const replies = test.rest.respond("POST /channels/:id/messages", { body: test.fixtures.message({ content: "Pong!" }) })
 *     test.client.on("messageCreate", (message) =>
 *         message.content === "!ping" ? test.client.messages.reply(message, { content: "Pong!" }) : undefined,
 *     )
 *     await test.ready()
 *     test.emit("MESSAGE_CREATE", test.fixtures.message({ content: "!ping" }))
 *     // Handlers run after emit returns, so wait for the reply before asserting on it
 *     const request = await replies.next()
 *     assert.equal((request.body as { content?: unknown }).content, "Pong!")
 *
 *     // A message the bot ignores sends nothing, which idle confirms without a fixed sleep
 *     test.emit("MESSAGE_CREATE", test.fixtures.message({ content: "hello" }))
 *     await test.idle()
 *     assert.equal(replies.requests().length, 1)
 * } finally {
 *     await test.shutdown()
 * }
 * ```
 *
 * @remarks
 * A test client is a real client from createClient whose HTTP and WebSocket traffic goes to an in-memory transport
 * through the transport option. Events therefore pass through the SDK's own decoders, caches, handlers and logging.
 * The fake gateway speaks protocol v1: It sends HELLO, answers Identify with READY and Resume with RESUMED, acknowledges
 * heartbeats and delivers emitted dispatches with increasing sequence numbers. The fake HTTP side serves hosted Fluxer's
 * discovery document, with presigned uploads off so attachments arrive as one multipart request, answers requests from
 * registered responses and records every request without its Authorization header.
 * Message sends and edits without a registered response receive an echoed bot message, and other unmatched requests
 * receive a Fluxer-shaped 404 and a testing.unmatchedRequest Warn record.
 * Waits such as idle, say and TestRoute.next have no deadline unless timeoutMs is passed, and the Node.js test runner has
 * no default timeout. Pass timeoutMs to a wait that might never settle, or run tests with --test-timeout and
 * --test-force-exit.
 * SDK timers run on real time unless the clock option selects "manual", whose time moves only through advance.
 * Log records go to logs() and to any sinks in the logging option instead of the console.
 * Shutdown stops the client and closes the transport, leaving no sockets, timers or listeners behind, and rejects when
 * a handler or command failed without an onError hook and the test did not read that failure from failures()
 *
 * @packageDocumentation
 */
// Checked first, so an unsupported Node.js version fails with a clear message before any other SDK code runs
import "./internal/node-version.js"
import { clearTimeout as realClearTimeout, setTimeout as realSetTimeout } from "node:timers"
import type { Result, ResultAsync } from "neverthrow"
import type { ClientCounters, LogRecord } from "./logging.js"
import type { ClientOptions, OperationOptions } from "./client.js"
import type { EventMap, EventName } from "./events.js"
import type { Message, MessageCore, MessageFields, SelectedMessage } from "./messages.js"
import { createClient, type Client } from "./api/default/client.js"
import { installTestBot, type BotOptions } from "./api/default/bot.js"
import { clientServices } from "./internal/client-registry.js"
import type { CommandArgumentSchema } from "./command-arguments.js"
import type { GatewayErrorData } from "./gateway-payloads.js"
import { ApplicationError, ClientClosedError, ConfigurationError, SdkDefect } from "./errors.js"
import { attachCreationClock } from "./internal/client.js"
import { throwIfErr } from "./internal/failures.js"
import { checkTestOptionKeys, clientWork, defaultTestSettingKeys, TestHarness } from "./internal/testing/harness.js"
import { ManualClock } from "./internal/testing/manual-clock.js"
import { TestTimeoutError } from "./internal/testing/errors.js"
import { waitTimeout } from "./internal/testing/wait.js"
import { botOptionKeys } from "./internal/bot-runner.js"
import type {
    TestDisconnectOptions,
    TestEmitOptions,
    TestGateway,
    TestGatewayCommand,
    TestReactOptions,
    TestReactionTarget,
    TestReplayEvent,
    TestReplayOptions,
    TestRequest,
    TestRest,
    TestSayOptions,
    TestSettings,
    TestTransport,
    TestTurnResult,
    TestWaitForHandledOptions,
    TestWaitOptions,
    TestWorld,
} from "./internal/testing/types.js"
import type { Fixtures, WireMessage } from "./internal/testing/fixtures.js"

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
    TestGateway,
    TestGatewayCommand,
    TestGatewayCommandControls,
    TestGatewayCommandHandler,
    TestGatewayCommandMatcher,
    TestGatewayRoute,
    TestHold,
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
    TestRest,
    TestRoute,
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
 * Choose the clock that a default test client's SDK timers follow
 *
 * @category Testing
 */
export interface TestClockSettings {
    /**
     * The clock of the SDK's own timers, default "real".
     * With "manual", a test clock that starts at 0, as monotonic time and as Unix epoch milliseconds, moves only when
     * advance moves it. It drives client.schedule delays and intervals, waitFor and collector timeouts, cooldowns in a
     * command router's own store, cache expiry, member request timeouts, REST and presence pacing, the keepTyping
     * refresh, reconnect delays and the gateway heartbeat. A cooldown store passed to a command, such as commands.memoryCooldowns(), keeps its own time.
     * Date.now() and new Date() in application code, timers the application starts itself, the timeoutMs of next, idle
     * and say, and socket and process watchdogs keep real time.
     * A client that owns more than one shard or uses automatic sharding throws ConfigurationError with "manual", because
     * the SDK spaces several shards' Identify commands on the clock, and so does any other value
     */
    readonly clock?: "real" | "manual"
}

/**
 * Options for createTestClient: Every createClient option except token, transport and instance, plus test settings.
 * The token defaults to the fixture token, the transport is always the in-memory test transport and the instance is
 * always hosted Fluxer served from memory
 *
 * @category Testing
 */
export type TestClientOptions<F extends MessageFields | undefined = undefined> = Omit<
    ClientOptions<F>,
    "token" | "transport" | "instance"
> &
    TestSettings &
    TestClockSettings

/**
 * A real default-API client connected to an in-memory Fluxer, with controls for driving and inspecting it.
 * Controls throw ConfigurationError for misuse, such as emitting before ready, and ClientClosedError after shutdown
 *
 * @category Testing
 */
export interface TestClient<M extends MessageCore = Message> extends AsyncDisposable {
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
     * The promise rejects with the connect failure, such as ConnectionError when a handler closed the connection,
     * so a failed start fails the test
     */
    ready(options?: OperationOptions): Promise<void>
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
     * Delivers synchronously. Throws ConfigurationError without consuming a sequence when the session's Identify
     * filtering would suppress the dispatch, before ready or for a shard this client does not own
     */
    emit(type: string, payload: unknown, options?: TestEmitOptions): void
    /**
     * Deliver one opcode 12 Gateway Error frame to a connected shard, as Fluxer does when it refuses a voice join.
     * The data is the frame's d with Fluxer's field names, such as
     * { code: "VOICE_CHANNEL_FULL", message: "Voice channel is full" }, and reaches gatewayError subscriptions, never raw
     * ones, without a sequence number. The frame goes to shard 0 unless options.shardId names another shard.
     * Handlers run afterwards on their own schedule
     *
     * @remarks
     * Delivers synchronously. Throws ConfigurationError before ready, for a shard this client does not own and for data
     * that is not JSON-serializable
     */
    emitGatewayError(data: GatewayErrorData, options?: TestEmitOptions): void
    /**
     * Close one shard's connection from the gateway side with a close code. The SDK then recovers as it would
     * against Fluxer, resuming with RESUMED for a resumable code, or ends the connection lifetime for a fatal one.
     * With endSession set, the client identifies a new session instead of resuming
     *
     * @remarks
     * Throws ConfigurationError when that shard is not connected
     */
    disconnect(options?: TestDisconnectOptions): void
    /** HTTP requests the client sent so far, in order, excluding the discovery bootstrap and without credentials */
    requests(): readonly TestRequest[]
    /** Gateway commands the client sent so far, in order, with tokens redacted */
    commands(): readonly TestGatewayCommand[]
    /**
     * Log records the client produced so far, in order, at the logging option's level and categories, default Info.
     * The records also reach any sinks in the logging option
     *
     * @remarks
     * Nothing is printed to the console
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
     * A default-API handler fails when it throws, rejects, or returns or resolves a failed Result, and shutdown rejects
     * for unreported failures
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
     * With timeoutMs the promise rejects with TestTimeoutError when the client is still busy after it.
     * Rejects with ClientClosedError after shutdown. Invalid options throw ConfigurationError, and faking setImmediate
     * rejects with ConfigurationError instead of settling while no handler can run
     */
    idle(options?: TestWaitOptions): Promise<void>
    /**
     * Wait for the next matching occurrence of event and settle once all subscribed handlers finish processing it.
     * Without timeoutMs the wait has no SDK deadline. With timeoutMs, a real-time timer bounds both waiting for the
     * event and waiting for handlers to finish
     *
     * @remarks
     * Registration happens synchronously when called, before the returned promise settles, so call waitForHandled
     * before emitting the dispatch that triggers the handler. Rejects with TestTimeoutError when options.timeoutMs
     * elapses and with ClientClosedError on shutdown. Invalid event names or options throw ConfigurationError
     */
    waitForHandled<K extends EventName>(
        event: K,
        options?: TestWaitForHandledOptions<EventMap<M>[K]>,
    ): Promise<EventMap<M>[K]>
    /**
     * Replay a recorded or scrubbed sequence of gateway dispatches deterministically.
     * Each entry accepts Fluxerly's capture shape (`{ event, payload }`), `{ type, payload }` or raw gateway frames
     * (`{ t, d }`), with optional delayMs, atMs or intervalMs spacing.
     * When running under a controllable test clock, delays advance the clock deterministically. On real time, delays use
     * real timers. By default the client settles after each event before moving to the next
     *
     * @remarks
     * Invalid tapes or options throw ConfigurationError before delivering any dispatch. Rejects with ClientClosedError
     * after shutdown and TestTimeoutError when options.timeoutMs elapses
     */
    replay(events: Iterable<TestReplayEvent>, options?: TestReplayOptions): Promise<void>
    /**
     * Move the manual test clock forward by ms milliseconds, then resolve once the client has settled at the new time.
     * The clock stops at each SDK deadline on the way, in order, and waits there until the work it starts has settled,
     * as idle does, before it moves on. So a task scheduled with delayMs runs once the clock reaches its delay, and an
     * interval task advanced by three intervals runs three times. Calls made while one runs wait for it.
     * Work that keeps running counts as waiting for the clock, so it cannot hold the clock still, only while every
     * running handler, command and scheduled task awaits an SDK call, such as waitFor or a request in a rate limit wait,
     * and nothing new happens for a few more event loop turns. A handler awaiting anything else, such as its own file,
     * database or timer, is waited for as idle waits for it, before the clock moves on. A handler awaiting its own work
     * and an SDK call together, as in Promise.all, counts as waiting for the clock.
     * Like idle, it has no deadline, so work that keeps making requests or never finishes keeps it waiting.
     * Throws ConfigurationError without clock: "manual" and for a negative or non-finite ms, and rejects with
     * ClientClosedError after shutdown
     *
     * @example
     * ```ts
     * import assert from "node:assert/strict"
     * import { createTestClient } from "@neontechspace/fluxerly/testing"
     *
     * const test = createTestClient({ clock: "manual" })
     * try {
     *     let runs = 0
     *     test.client.schedule(() => void runs++, { delayMs: 60_000, intervalMs: 60_000 })
     *     await test.advance(59_999)
     *     assert.equal(runs, 0)
     *     await test.advance(120_001)
     *     assert.equal(runs, 3)
     * } finally {
     *     await test.shutdown()
     * }
     * ```
     */
    advance(ms: number): Promise<void>
    /**
     * Shut the client down, then close the test transport. Reports UnhandledTestFailuresError when application code
     * failed without a handler and failures() did not return that failure, so a broken handler fails the test.
     * Each failure is reported once, so repeating it succeeds
     *
     * @remarks
     * Resolves after both finish. Rejects with SdkDefect when client cleanup fails, and otherwise with
     * UnhandledTestFailuresError. On Node.js 24 and newer, disposal with `await using` calls it
     */
    shutdown(): Promise<void>
}

/**
 * Create a real default-API client wired to an in-memory Fluxer for application tests.
 * Creation opens no connection and starts no timers. Call ready to connect and shutdown to clean up.
 * The gateway enforces gateway.ignoredEvents, so register handlers before ready when automatic filtering is enabled
 *
 * @remarks
 * Invalid options throw ConfigurationError as createClient does, and supplying transport or instance also throws
 * ConfigurationError because the test transport owns both. The hint for a misspelled key suggests the closest key a
 * test client accepts
 *
 * @example
 * ```ts
 * import { createTestClient } from "@neontechspace/fluxerly/testing"
 *
 * export async function greetingTest() {
 *     const test = createTestClient({ cache: { members: true } })
 *     try {
 *         const joined = test.client.waitFor("guildMemberAdd")
 *         await test.ready()
 *         test.emit("GUILD_MEMBER_ADD", test.fixtures.member())
 *         const member = await joined
 *         return member.isOk() && test.client.members.get(member.value) !== undefined
 *     } finally {
 *         await test.shutdown()
 *     }
 * }
 * ```
 *
 * @category Testing
 */
export function createTestClient<const F extends MessageFields | undefined = undefined>(
    options: TestClientOptions<F> = {} as TestClientOptions<F>,
): TestClient<SelectedMessage<F>> {
    return openTestClient(options as TestClientOptions<MessageFields | undefined>).test as unknown as TestClient<
        SelectedMessage<F>
    >
}

/** Create a test client together with the harness that createTestBot also drives */
function openTestClient(options: TestClientOptions<MessageFields | undefined>): {
    readonly test: TestClient<Message>
    readonly harness: TestHarness
} {
    let manual: ManualClock | undefined
    const harness = new TestHarness(options, () => (manual = new ManualClock()))
    const clientOptions = harness.clientOptions(options)
    // Every SDK timer of the client, and the default-API work it runs, then follows the manual clock
    if (manual !== undefined) attachCreationClock(clientOptions, manual.clock)
    const client = createClient(clientOptions as ClientOptions)
    harness.attachLogger(clientServices(client)!.logging)
    let closing: Promise<void> | undefined
    const shutdown = async () => {
        closing ??= (async () => {
            try {
                await client.shutdown()
            } finally {
                harness.close()
            }
        })()
        await closing
        harness.checkFailures()
    }
    const waitForHandled = <K extends EventName>(
        event: K,
        waitOptions?: TestWaitForHandledOptions<EventMap<Message>[K]>,
    ): Promise<EventMap<Message>[K]> => {
        const timeoutMs = waitTimeout(waitOptions, ["timeoutMs", "filter"])
        const filter = waitOptions?.filter
        if (filter !== undefined && typeof filter !== "function")
            throw new ConfigurationError("configuration", "Test waitForHandled filter must be a function")
        if (harness.isClosed) return Promise.reject(new ClientClosedError())
        const subscription = client.subscribe(event)
        const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs
        return (async () => {
            let timer: ReturnType<typeof realSetTimeout> | undefined
            const timedOut =
                timeoutMs === undefined
                    ? undefined
                    : new Promise<never>((_resolve, reject) => {
                          timer = realSetTimeout(
                              () => reject(new TestTimeoutError("waitForHandled", timeoutMs)),
                              timeoutMs,
                          )
                      })
            timedOut?.catch(() => {
                // allow-silent: Timeout rejection is observed through Promise.race when it wins
            })
            const raceTimeout = <A>(promise: Promise<A>): Promise<A> =>
                timedOut === undefined ? promise : Promise.race([promise, timedOut])
            try {
                while (true) {
                    const next = await raceTimeout(Promise.resolve(subscription.next()))
                    if (next.isErr()) throw next.error
                    if (next.value === null) throw new ClientClosedError()
                    if (filter === undefined || filter(next.value)) {
                        subscription.close()
                        const remaining = deadline === undefined ? undefined : deadline - Date.now()
                        if (remaining !== undefined && remaining <= 0)
                            throw new TestTimeoutError("waitForHandled", timeoutMs!)
                        try {
                            await raceTimeout(
                                harness.idle(
                                    clientWork(client),
                                    remaining === undefined ? undefined : { timeoutMs: remaining },
                                ),
                            )
                        } catch (error) {
                            if (error instanceof TestTimeoutError)
                                throw new TestTimeoutError("waitForHandled", timeoutMs!)
                            throw error
                        }
                        return next.value
                    }
                }
            } finally {
                realClearTimeout(timer)
                subscription.close()
            }
        })()
    }
    const test = Object.freeze({
        client,
        fixtures: harness.fixtures,
        rest: Object.freeze({
            respond: harness.http.respond.bind(harness.http),
            respondOnce: harness.http.respondOnce.bind(harness.http),
            hold: harness.http.hold.bind(harness.http),
        }),
        gateway: Object.freeze({
            onCommand: harness.gateway.onCommand.bind(harness.gateway),
        }),
        transport: Object.freeze({ fetch: harness.http.fetch }),
        world: harness.world,
        ready: async (options?: OperationOptions) => {
            const connected = await client.connect(options)
            if (connected.isErr()) throw connected.error
            await harness.syncReadyGuilds(
                clientWork(client),
                options?.signal instanceof AbortSignal ? options.signal : undefined,
            )
        },
        emit: (type: string, payload: unknown, options?: TestEmitOptions) => harness.emit(type, payload, options),
        emitGatewayError: (data: GatewayErrorData, options?: TestEmitOptions) =>
            harness.gateway.emitGatewayError(data, options),
        disconnect: (options?: TestDisconnectOptions) => harness.gateway.disconnect(options),
        requests: () => harness.http.requests(),
        commands: () => harness.gateway.commands(),
        logs: () => harness.logs(),
        failures: () => harness.failures(),
        idle: (options?: TestWaitOptions) => harness.idle(clientWork(client), options),
        waitForHandled,
        replay: (events: Iterable<TestReplayEvent>, replayOptions?: TestReplayOptions) =>
            harness.replay(clientWork(client), events, replayOptions),
        advance: (ms: number) => harness.advance(clientWork(client), ms),
        counters: () => client.diagnostics().counters,
        shutdown,
        [Symbol.asyncDispose]: shutdown,
    })
    return { test, harness }
}

function unwrapDefaultSetupState(value: unknown): unknown {
    throwIfErr(value)
    if (
        typeof value === "object" &&
        value !== null &&
        typeof (value as { isOk?: unknown }).isOk === "function" &&
        typeof (value as { isErr?: unknown }).isErr === "function" &&
        "value" in value &&
        (value as unknown as { isOk(): boolean }).isOk()
    )
        return (value as { readonly value: unknown }).value
    return value
}

/**
 * Options for createTestBot: The runBot options object of the bot under test, plus test settings.
 * The signal, processSignals, reportFailure and drainMs settings are accepted and ignored, so the bot's own options object can be
 * passed unchanged. An undefined token, such as an unset environment variable, uses the fixture token. Transport and
 * instance belong to the test client
 *
 * @category Testing
 */
export type TestBotOptions<
    F extends MessageFields | undefined = undefined,
    S extends Readonly<Record<string, unknown>> = Readonly<Record<string, CommandArgumentSchema | undefined>>,
    G extends Readonly<Record<string, unknown>> = {},
    State = void,
> = Omit<BotOptions<F, S, G, State>, "token" | "transport" | "instance"> &
    Omit<TestSettings, "token"> &
    TestClockSettings & {
        /** Token passed to the client, never sent anywhere. Omit it or pass undefined to use the fixture token */
        readonly token?: string | undefined
    }

/**
 * A test client running a bot written for runBot, with say, turn and react to send user messages and reactions to the
 * bot and inspect high-level outcomes
 *
 * @category Testing
 */
export interface TestBot<M extends MessageCore = Message> extends TestClient<M> {
    /**
     * Run the bot's setup once, then connect to the test gateway and complete once every shard it owns is READY.
     * Repeating it runs setup no more and completes without opening another socket while connected
     *
     * @remarks
     * A failed setup rejects with ApplicationError whose source is "runBot setup", before connecting, and a failed
     * connection rejects with its connect failure. Shutdown prevents new setup. If setup rejects with the shutdown
     * signal's reason or an AbortError caused by it, ready rejects with ClientClosedError
     */
    ready(options?: OperationOptions): Promise<void>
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
     * With the manual clock, say also resolves once the bot can continue only when the clock moves, as advance does at
     * each stop, such as a command awaiting waitFor. Call advance next to let it finish, and inspect the later replies
     * with requests(). Rejects with TestTimeoutError when options.timeoutMs elapses while the bot is still busy, and
     * rejects with ClientClosedError after shutdown. Throws ConfigurationError for content that is not a string, invalid
     * options, before ready and when gateway filtering would suppress the message, as emit does
     *
     * @example
     * ```ts
     * import assert from "node:assert/strict"
     * import { createTestBot } from "@neontechspace/fluxerly/testing"
     *
     * const test = createTestBot({
     *     commands: { prefix: "!", commands: { ping: { execute: ({ reply }) => reply("Pong!") } } },
     * })
     * try {
     *     await test.ready()
     *     const [reply] = await test.say("!ping")
     *     // Check handler failures before asserting on replies
     *     assert.deepEqual(test.failures(), [])
     *     assert.equal(reply?.content, "Pong!")
     *     assert.deepEqual(await test.say("hello"), [])
     * } finally {
     *     await test.shutdown()
     * }
     * ```
     */
    say(content: string, options?: TestSayOptions): Promise<readonly WireMessage[]>
    /**
     * Deliver a message with this content from a human user like say, wait until the bot settles, and return a
     * structured summary of the incoming message and every successful bot reply, edit, deletion, reaction, role change,
     * channel edit, ban and kick recorded during the turn. Run ready first.
     * Replies follow the same confirmation rules as say. Inspect requests() for rejected or uncertain attempts
     *
     * @remarks
     * Rejects with TestTimeoutError when options.timeoutMs elapses while the bot is still busy, and rejects with
     * ClientClosedError after shutdown. Invalid content or options throw ConfigurationError
     */
    turn(content: string, options?: TestSayOptions): Promise<TestTurnResult>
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
     * Rejects with TestTimeoutError when options.timeoutMs elapses while the bot is still busy, and rejects with
     * ClientClosedError after shutdown. Invalid targets, emojis or options throw ConfigurationError
     */
    react(target: TestReactionTarget, emoji: string, options?: TestReactOptions): Promise<readonly WireMessage[]>
    /**
     * Signal pending setup to stop, shut down the client and close the test transport. Wait for setup to finish
     * before running any bot teardown once. Reports UnhandledTestFailuresError when application code failed without
     * a handler and failures() did not return that failure, or ApplicationError whose source is "runBot teardown"
     * when teardown fails. Each failure is reported once, so repeating it succeeds
     *
     * @remarks
     * Setup must honor its abort signal or settle on its own. Resolves after cleanup finishes.
     * Rejects with SdkDefect when client cleanup fails, otherwise with
     * UnhandledTestFailuresError or ApplicationError. If teardown also fails, its error becomes the shutdown
     * error's cause when available. Otherwise a SuppressedError holds the teardown failure in `error` and the
     * shutdown failure in `suppressed`. Node.js 22 uses an Error with the same name and fields.
     * Disposal with `await using` calls shutdown on runtimes that support that syntax
     */
    shutdown(): Promise<void>
}

/**
 * Create a test client that runs a bot written for runBot: Its events, ignoreBots setting, commands, setup callback
 * and teardown callback, with the same handler contexts, delivery defaults and command router as runBot. Handlers and
 * commands are registered at once, and ready runs setup before connecting, as runBot does, so a test drives the bot
 * exactly as Fluxer would.
 * When setup returns a non-undefined value, resolved promise or Ok result, it flows into event handlers, commands and
 * teardown as typed state, matching runBot.
 * The setup signal aborts when shutdown starts, and teardown runs once after client shutdown finishes.
 * It returns the controls of createTestClient plus say, turn and react, and shutdown cleans it up.
 * Automatic gateway filtering sees the bot's handlers, commands and setup registrations, and emit rejects dispatches
 * that list suppresses
 *
 * @remarks
 * Invalid options throw ConfigurationError, as runBot does, and a commands register callback that throws throws its
 * ApplicationError. A failed setup rejects ready with ApplicationError whose source is "runBot setup", and setup runs
 * at most once however often ready is called. A failed teardown rejects shutdown with ApplicationError whose source is
 * "runBot teardown", without hiding an earlier shutdown failure or defect. The runBot supervision of a stopped
 * subscription does not apply in tests
 *
 * @example
 * ```ts
 * import assert from "node:assert/strict"
 * import { createTestBot } from "@neontechspace/fluxerly/testing"
 *
 * const test = createTestBot({
 *     commands: { prefix: "!", commands: { ping: { execute: ({ reply }) => reply("Pong!") } } },
 * })
 * try {
 *     await test.ready()
 *     // The test transport answers the reply with an echoed message, so no rest.respond fixture is needed
 *     const replies = await test.say("!ping")
 *     // Check handler failures before asserting on replies
 *     assert.deepEqual(test.failures(), [])
 *     assert.deepEqual(
 *         replies.map((message) => message.content),
 *         ["Pong!"],
 *     )
 * } finally {
 *     await test.shutdown()
 * }
 * ```
 *
 * @category Testing
 */
export function createTestBot<
    const F extends MessageFields | undefined = undefined,
    const S extends Readonly<Record<string, unknown>> = Readonly<Record<string, CommandArgumentSchema | undefined>>,
    const G extends Readonly<Record<string, unknown>> = {},
    SetupReturn = void,
>(
    options: Omit<
        TestBotOptions<
            F,
            S,
            G,
            NoInfer<
                SetupReturn extends ResultAsync<infer Value, unknown>
                    ? Value
                    : Awaited<SetupReturn> extends infer Resolved
                      ? Resolved extends Result<infer Value, unknown>
                          ? Value
                          : Resolved
                      : never
            >
        >,
        "setup" | "teardown"
    > & {
        /** Startup callback that ready runs before connecting. A non-undefined returned value, awaited promise or Ok result becomes `state` in event handlers, commands and teardown */
        readonly setup?: (client: Client<SelectedMessage<F>>, context: { readonly signal: AbortSignal }) => SetupReturn
        /** Cleanup callback run once after client shutdown finishes, receiving the setup state when setup produced one */
        readonly teardown?: (
            client: Client<SelectedMessage<F>>,
            state?: [
                NoInfer<
                    SetupReturn extends ResultAsync<infer Value, unknown>
                        ? Value
                        : Awaited<SetupReturn> extends infer Resolved
                          ? Resolved extends Result<infer Value, unknown>
                              ? Value
                              : Resolved
                          : never
                >,
            ] extends [void]
                ? undefined
                : NoInfer<
                      SetupReturn extends ResultAsync<infer Value, unknown>
                          ? Value
                          : Awaited<SetupReturn> extends infer Resolved
                            ? Resolved extends Result<infer Value, unknown>
                                ? Value
                                : Resolved
                            : never
                  >,
        ) => unknown
    },
): TestBot<SelectedMessage<F>> {
    if (typeof options !== "object" || options === null || Array.isArray(options))
        throw new ConfigurationError("configuration", "Bot options must be an object")
    checkTestOptionKeys(options, [...botOptionKeys, ...defaultTestSettingKeys])
    const {
        events,
        ignoreBots,
        commands,
        setup,
        teardown,
        token,
        signal: _signal,
        processSignals: _processSignals,
        reportFailure: _reportFailure,
        drainMs: _drainMs,
        ...clientOptions
    } = options
    if (teardown !== undefined && typeof teardown !== "function")
        throw new ConfigurationError("teardown", 'The option "teardown" must be a function')
    const { test, harness } = openTestClient({
        ...clientOptions,
        ...(token === undefined ? {} : { token }),
    } as TestClientOptions<MessageFields | undefined>)
    let setupStateReady = false
    let setupStateValue: unknown
    const trackedSetup =
        typeof setup === "function"
            ? async (client: Client<Message>, context: { readonly signal: AbortSignal }) => {
                  const raw = await (
                      setup as unknown as (
                          client: Client<Message>,
                          context: { readonly signal: AbortSignal },
                      ) => unknown
                  )(client, context)
                  setupStateValue = unwrapDefaultSetupState(raw)
                  setupStateReady = true
                  return raw
              }
            : setup
    let runSetup: (signal: AbortSignal) => Promise<void>
    try {
        runSetup = installTestBot<Message>(test.client, { events, ignoreBots, commands, setup: trackedSetup } as never)
    } catch (error) {
        // The client owns no socket yet, and its cleanup failure is logged by the client, as runBot does
        void test
            .shutdown()
            .then(undefined, (defect: unknown) => clientServices(test.client)?.logging.outputFailure(defect))
        throw error
    }
    // Shutdown aborts the setup signal before stopping the client, as runBot does when the bot begins stopping
    const stopping = new AbortController()
    let setupDone: Promise<void> | undefined
    const ready = async (readyOptions?: OperationOptions) => {
        if (stopping.signal.aborted || test.client.state === "Closing" || test.client.state === "Closed")
            throw new ClientClosedError()
        setupDone ??= runSetup(stopping.signal)
        try {
            await setupDone
        } catch (error) {
            if (stopping.signal.aborted && error instanceof ApplicationError) {
                // Node timers wrap the signal reason. An independent failure during shutdown still belongs to setup
                const cause = error.cause
                if (
                    cause === stopping.signal.reason ||
                    (cause instanceof Error && cause.name === "AbortError" && cause.cause === stopping.signal.reason)
                )
                    throw new ClientClosedError()
            }
            throw error
        }
        if (stopping.signal.aborted) throw new ClientClosedError()
        await test.ready(readyOptions)
    }
    let teardownDone: Promise<{ readonly ok: true } | { readonly ok: false; readonly error: unknown }> | undefined
    let teardownReported = false
    const shutdown = async () => {
        stopping.abort()
        let shutdownError: unknown
        let hasShutdownError = false
        try {
            await test.shutdown()
        } catch (error) {
            shutdownError = error
            hasShutdownError = true
        }
        if (setupDone !== undefined) {
            await setupDone.catch(() => {
                // allow-silent: Any setup failure is reported by ready(), while shutdown waits for setup to settle before teardown
            })
        }
        if (teardown !== undefined) {
            teardownDone ??= (async () => {
                try {
                    throwIfErr(
                        await (setupStateReady && setupStateValue !== undefined
                            ? (teardown as unknown as (client: Client<Message>, state?: unknown) => unknown)(
                                  test.client,
                                  setupStateValue,
                              )
                            : (teardown as unknown as (client: Client<Message>) => unknown)(test.client)),
                    )
                    return { ok: true as const }
                } catch (error) {
                    return {
                        ok: false as const,
                        error: error instanceof SdkDefect ? error : new ApplicationError("runBot teardown", error),
                    }
                }
            })()
            const outcome = await teardownDone
            if (hasShutdownError) {
                if (!outcome.ok && !teardownReported) {
                    teardownReported = true
                    if (
                        shutdownError instanceof Error &&
                        shutdownError.cause === undefined &&
                        Object.isExtensible(shutdownError)
                    ) {
                        Object.defineProperty(shutdownError, "cause", {
                            value: outcome.error,
                            enumerable: false,
                            configurable: true,
                            writable: true,
                        })
                        throw shutdownError
                    }
                    const message = "Both test shutdown and bot teardown failed"
                    if (typeof SuppressedError === "function")
                        throw new SuppressedError(outcome.error, shutdownError, message)
                    // Node.js 22 lacks SuppressedError. Keep both original failures non-enumerable as on newer Node
                    throw Object.defineProperties(new Error(message), {
                        name: { value: "SuppressedError", writable: true, configurable: true },
                        error: { value: outcome.error, writable: true, configurable: true },
                        suppressed: { value: shutdownError, writable: true, configurable: true },
                    })
                }
                throw shutdownError
            }
            if (!outcome.ok && !teardownReported) {
                teardownReported = true
                throw outcome.error
            }
            return
        }
        if (hasShutdownError) throw shutdownError
    }
    const say = (content: string, sayOptions?: TestSayOptions) =>
        harness.say(clientWork(test.client), content, sayOptions)
    const turn = (content: string, turnOptions?: TestSayOptions) =>
        harness.turn(clientWork(test.client), content, turnOptions)
    const react = (target: TestReactionTarget, emoji: string, reactOptions?: TestReactOptions) =>
        harness.react(clientWork(test.client), { target, emoji, options: reactOptions })
    return Object.freeze({
        ...test,
        ready,
        say,
        turn,
        react,
        shutdown,
        [Symbol.asyncDispose]: shutdown,
    }) as unknown as TestBot<SelectedMessage<F>>
}
