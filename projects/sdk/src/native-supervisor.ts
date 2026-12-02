import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import type * as Redacted from "effect/Redacted"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import { ConfigurationError, type ConnectError } from "#sdk/errors"
import { clientServices } from "#sdk/internal/client-registry"
import { omitOwnedWorker } from "#sdk/internal/client/ownership"
import {
    ChildBridge,
    childClientOptions,
    childFailureReason,
    createSupervisor,
    readChildOptions,
} from "#sdk/internal/supervisor"
import { readInput, suspendMarked } from "#sdk/internal/defects"
import { holdsReason } from "#sdk/internal/effect-failures"
import { omitRejectionScope } from "#sdk/internal/rejection-scope"
import {
    SupervisorChildError,
    SupervisorError,
    SupervisorIpcError,
    type SupervisorAssignment,
    type SupervisorBroadcastEntry,
    type SupervisorChildSharding,
    type SupervisorIdentifyOptions,
    type SupervisorIpcOptions,
    type SupervisorOptions as SharedSupervisorOptions,
    type SupervisorRestartChildOptions,
    type SupervisorRollingRestartOptions,
    type SupervisorStatus,
} from "#sdk/supervisor"
import type { Message, MessageCore, MessageFields, SelectedMessage } from "#sdk/messages"
import type { EffectIdentifyCoordinator, EffectSessionStore } from "./api/effect/sharding.js"
import type { Client, ClientOptions } from "./effect.js"

/**
 * Plan for running bot gateway connections in separate local Node processes using the Effect API.
 * Extends the shared supervisor options by allowing a Redacted token when totalShards is "auto" and an Effect-native
 * IdentifyCoordinator
 *
 * @category Sharding and supervision
 */
export interface SupervisorOptions<E = never, R = never> extends Omit<SharedSupervisorOptions, "token" | "identify"> {
    /** Bot token used only to count the bot's communities when totalShards is "auto", as a plain string or
     * Effect Redacted string. Children still receive their own token through supervisor.child.run. Required with
     * "auto" and rejected otherwise
     */
    readonly token?: string | Redacted.Redacted<string> | undefined
    /** Identify pacing across all children, accepting either a Promise-based or Effect-native IdentifyCoordinator */
    readonly identify?: Omit<SupervisorIdentifyOptions, "coordinator"> & {
        /** Coordinate new-session Identify commands across children using a Promise or Effect hook */
        readonly coordinator?: EffectIdentifyCoordinator<E, R>
    }
}

/**
 * Effect handler registered on a supervised child to answer parent or cross-shard IPC requests for one topic
 *
 * @category Sharding and supervision
 */
export type SupervisorIpcHandler<Payload = unknown, Response = unknown, E = never, R = never> = (
    payload: Payload,
) => Effect.Effect<Response, E, R>

/**
 * Typed JSON inter-process messaging available inside an Effect-API supervised child
 *
 * @category Sharding and supervision
 */
export interface SupervisorChildIpc {
    /** Register one topic handler for parent and cross-shard IPC requests.
     * Captures the services available when executed and gives each invocation its own Scope.
     * Invalid or duplicate topics and non-function handlers die with ConfigurationError.
     * Succeeds with a callback that removes this handler
     */
    handle<Payload = unknown, Response = unknown, E = never, R = never>(
        topic: string,
        handler: SupervisorIpcHandler<Payload, Response, E, R>,
    ): Effect.Effect<() => void, never, Exclude<R, Scope.Scope>>
    /** Ask the parent supervisor to broadcast one typed JSON IPC request to every running child, including this child.
     * Each running child settles independently in the returned array
     */
    broadcast<T = unknown>(
        topic: string,
        payload?: unknown,
        options?: SupervisorIpcOptions,
    ): Effect.Effect<readonly SupervisorBroadcastEntry<T>[], SupervisorIpcError>
    /** Ask the parent supervisor to route one typed JSON IPC request to the child owning the shard for guildId */
    requestForGuild<T = unknown>(
        guildId: string,
        topic: string,
        payload?: unknown,
        options?: SupervisorIpcOptions,
    ): Effect.Effect<T, SupervisorIpcError>
}

/**
 * Client, fixed shard assignment and typed IPC bridge available to configure before the helper starts the gateway
 * connection
 *
 * @category Sharding and supervision
 */
export interface SupervisorChildContext<M extends MessageCore = Message> {
    /** Native client created and owned by child.run. Register application behavior rather than starting or stopping this client */
    readonly client: Client<M>
    /** Fixed assignment for this child process. It cannot be changed during this run */
    readonly assignment: SupervisorAssignment
    /** Typed JSON IPC bridge for registering topic handlers and issuing cross-shard requests through the parent */
    readonly ipc: SupervisorChildIpc
}

/**
 * Bot credentials, native client settings and setup Effect for a module launched by a supervisor.
 * E represents application failures from configure and R represents services required by configure.
 * F selects optional message fields on the created client, defaulting to full Message objects when omitted.
 * OptionsError and OptionsServices come from clientOptions.onError, and SessionLoadServices and SessionSaveServices
 * come from clientOptions.sharding.sessions. Their failures are reported and logged rather than failing child.run.
 * The helper provides Scope, which closes resources when this child run ends. Other services remain caller-provided.
 * Unknown option keys fail with ConfigurationError before waiting for the parent, with a suggested name when one is close
 *
 * @category Sharding and supervision
 */
export interface SupervisorChildOptions<
    E = never,
    R = never,
    F extends MessageFields | undefined = undefined,
    OptionsError = never,
    OptionsServices = never,
    SessionLoadServices = never,
    SessionSaveServices = never,
> {
    /** Bot token for the client created by child.run, as a plain string or Effect Redacted string obtained by
     * yielding `Config.Redacted("FLUXER_BOT_TOKEN")` or calling `Redacted.make(...)`. The parent assignment does not
     * supply this credential. A missing or blank value fails child.run with ConfigurationError once the assignment
     * arrives, as createClient does, and the parent sees the child fail during configuration
     */
    readonly token: string | Redacted.Redacted<string> | undefined
    /** Every native client setting except token is read by property name and copied before configure, including inherited and
     * non-enumerable properties. The supervisor assigns the shards, so sharding accepts only sessions and refillCaches.
     * Runtime validation rejects a token, a shard plan or identify coordinator in sharding, and any other own key that
     * is not a client option, with ConfigurationError
     */
    readonly clientOptions?: Omit<ClientOptions<OptionsError, OptionsServices, F>, "token" | "sharding"> & {
        /** Session storage and cache refill for the assigned shards. The parent assigns the shards and paces Identify, so only sessions and refillCaches are accepted */
        readonly sharding?: Omit<SupervisorChildSharding, "sessions"> & {
            /** Persist resumable gateway sessions across restarts using a Promise or Effect store */
            readonly sessions?: EffectSessionStore<unknown, SessionLoadServices, unknown, SessionSaveServices>
        }
    }
    /** Register subscriptions and local application behavior before the helper executes client.run.
     * Complete this Effect after setup, rather than keeping it running until the bot stops. Do not execute client.run, connect or shutdown here.
     * Scope-bound tasks and resources belong to the helper's nested Scope, which closes before child.run settles.
     * Parent stop interrupts unfinished configuration and awaits its cleanup without starting the client afterward.
     * Application failures remain typed as E. Defects and cleanup failures remain in the Effect cause
     */
    readonly configure: (
        context: SupervisorChildContext<NoInfer<SelectedMessage<F>>>,
    ) => Effect.Effect<unknown, E, R | Scope.Scope>
}

/**
 * Parent that starts and stops the child processes in one fixed local shard plan.
 * Asynchronous methods return lazy Effects. Calling a method does not execute it, while status reads immediately.
 * Creating the parent does not start children or arrange automatic cleanup when a Scope closes. Execute shutdown to release its processes.
 * Expected failures use SupervisorError. Unexpected defects remain in the Effect cause
 *
 * @category Sharding and supervision
 */
export interface Supervisor<IdentifyServices = never> {
    /** Start the configured children and succeed when each child acknowledges its assignment and finishes configure.
     * This means setup finished. It does not mean any gateway connection is ready. Execute waitForReady to observe connected gateway sessions.
     * Concurrent executions share startup. Executing again does not launch extra children or await replacement startup.
     * Interruption stops the whole supervisor, including when another caller is waiting for the same startup, and awaits owned process exits.
     * Expected failure also awaits those exits. Start during or after shutdown fails with reason closed.
     * With totalShards "auto" it first counts the bot's communities, and a failed count fails with reason shardCount.
     * If a child remains alive after losing its message channel for shutdownTimeoutMs, pending startup fails with closed after cleanup.
     * Captures the services required by identify.coordinator when executed and runs each permit invocation in its own Scope
     */
    start(): Effect.Effect<void, SupervisorError, IdentifyServices>
    /** Wait until the supervisor's lifetime ends and its owned child processes have exited.
     * Succeeds after normal shutdown or fails with the retained SupervisorError after failure, even on a later execution.
     * Does not start or stop the parent. Before startup, waits until a later shutdown or failure.
     * Interrupting this wait detaches only the observer without stopping the supervisor
     */
    waitForClose(): Effect.Effect<void, SupervisorError>
    /** Succeed when every current child has reported its aggregate gateway state as Connected.
     * Execute start first. This checks the latest child reports. It does not prove that every process is healthy at the same instant or will stay ready.
     * Losing a child's message channel clears its readiness immediately. A later execution waits for current readiness again.
     * Interrupting this wait cancels only this observer without stopping or restarting a child.
     * An idle, stopping or closed supervisor fails with reason closed. A failed supervisor returns its retained failure
     */
    waitForReady(): Effect.Effect<void, SupervisorError>
    /** Broadcast one typed JSON IPC request to every running child and settle each child independently.
     * A child timeout, exit or handler failure fails only that child's entry without stopping the supervisor.
     * Payloads and child responses are limited to 262,144 UTF-8 JSON bytes
     */
    broadcast<T = unknown>(
        topic: string,
        payload?: unknown,
        options?: SupervisorIpcOptions,
    ): Effect.Effect<readonly SupervisorBroadcastEntry<T>[], SupervisorIpcError>
    /** Route one typed JSON IPC request to the child owning the shard for guildId.
     * Fails with SupervisorIpcError reason input for invalid IDs or topics, notOwned when no child owns the shard,
     * notReady when the owning child is not running, payloadTooLarge above 262,144 UTF-8 JSON bytes, timeout,
     * disconnected or handlerFailed
     */
    requestForGuild<T = unknown>(
        guildId: string,
        topic: string,
        payload?: unknown,
        options?: SupervisorIpcOptions,
    ): Effect.Effect<T, SupervisorIpcError>
    /** Gracefully stop one child process, await its exit, spawn a replacement and wait for readiness without consuming
     * its crash-restart budget.
     * Rejects unknown or already-restarting child IDs and calls during an active rollingRestart with ConfigurationError
     */
    restartChild(
        childId: string,
        options?: SupervisorRestartChildOptions,
    ): Effect.Effect<void, SupervisorError | ConfigurationError>
    /** Gracefully restart every child in waves of maxUnavailable with delayBetweenMs between waves, preserving each
     * child's crash-restart budget.
     * Rejects overlapping restart calls with ConfigurationError and cancels cleanly on supervisor shutdown or 4011 reshard
     */
    rollingRestart(options?: SupervisorRollingRestartOptions): Effect.Effect<void, SupervisorError | ConfigurationError>
    /** Return one immutable safe local status snapshot without child output, environment, arguments or paths */
    status(): SupervisorStatus
    /** Ask owned children to stop and succeed only after their processes exit.
     * After shutdownTimeoutMs, force-terminate an owned child that has not exited, then keep waiting for its exit.
     * Calls made together or repeated later share the same cleanup. Once cleanup starts, interrupting a caller does not stop it.
     * Shutdown before startup closes the parent without launching children.
     * Succeeds even after a supervisor failure or a child's message-channel loss. It does not erase waitForClose's retained failure
     */
    shutdown(): Effect.Effect<void>
}

/**
 * Create a local parent supervisor or run its child module using the Effect public API
 *
 * @category Sharding and supervision
 */
export interface SupervisorTools {
    /** Return a lazy Effect that validates and copies options, then succeeds with an idle supervisor.
     * Invalid options are misuse and die with ConfigurationError.
     * Unknown keys in parent, assignment, restart and Identify options include a suggested name when one is close.
     * Does not start a process or check whether the entry module can execute. Launch failures are reported by start.
     * The parent has no automatic Scope finalizer. Arrange to execute its shutdown Effect when the application stops
     */
    create<E = never, R = never>(options: SupervisorOptions<E, R>): Effect.Effect<Supervisor<Exclude<R, Scope.Scope>>>
    /** Child-module helper. Execute run inside the module selected by the parent's entry option */
    readonly child: {
        /** Receive the parent's assignment, create a client, finish configure, then run the client until stop or failure
         *
         * A nested Scope owns the client, configuration resources and parent-message listeners until this Effect settles.
         * The helper supplies Scope and requires any remaining R, OptionsServices, SessionLoadServices and
         * SessionSaveServices services from the caller
         *
         * Normal parent stop drains running handlers, queued handler events and REST requests for the parent's drain allowance, then succeeds.
         * Failure or interruption stops the client without draining. Cleanup is awaited, including interrupted configuration branches
         *
         * Running outside a connected supervisor child fails with SupervisorChildError with reason disconnected.
         * Invalid client settings fail with ConfigurationError. Unknown child option keys fail before waiting for IPC, with a suggested name when one is close.
         * Client execution can fail with ConnectError and application setup with E.
         * Message-channel loss or invalid coordination data fails with SupervisorChildError
         *
         * Parent stop during configure is not an application configuration failure, but cleanup failures remain in the cause.
         * Defects remain in the cause, including failures during cleanup. Effect reports a typed failure that occurs together
         * with a defect as a defect that keeps the failure's value
         */
        run<
            E = never,
            R = never,
            const F extends MessageFields | undefined = undefined,
            OptionsError = never,
            OptionsServices = never,
            SessionLoadServices = never,
            SessionSaveServices = never,
        >(
            options: SupervisorChildOptions<
                E,
                R,
                F,
                OptionsError,
                OptionsServices,
                SessionLoadServices,
                SessionSaveServices
            >,
        ): Effect.Effect<
            void,
            ConfigurationError | ConnectError | SupervisorChildError | E,
            Exclude<R | OptionsServices | SessionLoadServices | SessionSaveServices, Scope.Scope>
        >
    }
}

interface NativeIpcTracker {
    readonly isClosing: () => boolean
    readonly track: (fiber: Fiber.Fiber<unknown, unknown>) => void
    readonly untrack: (fiber: Fiber.Fiber<unknown, unknown>) => void
}

function makeNativeChildIpc(bridge: ChildBridge, tracker: NativeIpcTracker): SupervisorChildIpc {
    return Object.freeze({
        handle: <Payload = unknown, Response = unknown, E = never, R = never>(
            topic: string,
            handler: SupervisorIpcHandler<Payload, Response, E, R>,
        ): Effect.Effect<() => void, never, Exclude<R, Scope.Scope>> =>
            Effect.context<Exclude<R, Scope.Scope>>().pipe(
                Effect.flatMap((services) =>
                    suspendMarked(() => {
                        if (typeof handler !== "function")
                            return Effect.die(
                                new ConfigurationError("handler", "The supervisor IPC handler must be a function"),
                            )
                        const sanitized = omitRejectionScope(
                            omitOwnedWorker(Context.omit(Scope.Scope)(services as Context.Context<never>)),
                        )
                        const wrapped = (payload: unknown): Promise<unknown> => {
                            if (tracker.isClosing())
                                return Promise.reject(
                                    new SupervisorIpcError("disconnected", {
                                        topic,
                                        detail: "The child process is shutting down",
                                    }),
                                )
                            const output = handler(payload as Payload)
                            if (!Effect.isEffect(output)) return Promise.resolve(output)
                            return new Promise<unknown>((resolve, reject) => {
                                const fiber = Effect.runForkWith(sanitized)(
                                    Effect.scoped(output as Effect.Effect<unknown, E, Scope.Scope>),
                                )
                                tracker.track(fiber)
                                fiber.addObserver((exit) => {
                                    tracker.untrack(fiber)
                                    if (Exit.isSuccess(exit)) {
                                        resolve(exit.value)
                                        return
                                    }
                                    const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail")
                                    if (failure?._tag === "Fail") reject(failure.error)
                                    else reject(Cause.squash(exit.cause))
                                })
                            })
                        }
                        const registered = bridge.registerIpcHandler(topic, wrapped)
                        if (registered instanceof ConfigurationError) return Effect.die(registered)
                        return Effect.succeed(registered)
                    }),
                ),
            ),
        broadcast: <T = unknown>(topic: string, payload?: unknown, options?: SupervisorIpcOptions) =>
            bridge.ipcBroadcast<T>(topic, payload, options),
        requestForGuild: <T = unknown>(
            guildId: string,
            topic: string,
            payload?: unknown,
            options?: SupervisorIpcOptions,
        ) => bridge.ipcRequestForGuild<T>(guildId, topic, payload, options),
    })
}

/** Build native supervisor tools around this entry point's scoped client creator */
export function makeNativeSupervisor(
    createClient: <
        E = never,
        R = never,
        const F extends MessageFields | undefined = undefined,
        ShardingIdentifyServices = R,
        ShardingLoadServices = ShardingIdentifyServices,
        ShardingSaveServices = ShardingLoadServices,
    >(
        options: ClientOptions<E, R, F, ShardingIdentifyServices, ShardingLoadServices, ShardingSaveServices>,
    ) => Effect.Effect<
        Client<SelectedMessage<F>>,
        ConfigurationError,
        Scope.Scope | R | ShardingIdentifyServices | ShardingLoadServices | ShardingSaveServices
    >,
): SupervisorTools {
    const child: SupervisorTools["child"] = Object.freeze({
        run: <
            E = never,
            R = never,
            const F extends MessageFields | undefined = undefined,
            OptionsError = never,
            OptionsServices = never,
            SessionLoadServices = never,
            SessionSaveServices = never,
        >(
            options: SupervisorChildOptions<
                E,
                R,
                F,
                OptionsError,
                OptionsServices,
                SessionLoadServices,
                SessionSaveServices
            >,
        ): Effect.Effect<
            void,
            ConfigurationError | ConnectError | SupervisorChildError | E,
            Exclude<R | OptionsServices | SessionLoadServices | SessionSaveServices, Scope.Scope>
        > =>
            // Reading the caller options is marked as application input
            readInput(() =>
                readChildOptions<
                    ClientOptions<OptionsError, OptionsServices, F, never, SessionLoadServices, SessionSaveServices>,
                    SupervisorChildOptions<
                        E,
                        R,
                        F,
                        OptionsError,
                        OptionsServices,
                        SessionLoadServices,
                        SessionSaveServices
                    >["configure"]
                >(options, true),
            ).pipe(
                Effect.flatMap((settings) => {
                    if (settings instanceof ConfigurationError) return Effect.fail(settings)
                    return Effect.scoped(
                        Effect.gen(function* () {
                            const bridge = yield* ChildBridge.open()
                            yield* Effect.addFinalizer(() => Effect.sync(() => bridge.close()))
                            const initial = yield* Effect.raceFirst(
                                bridge
                                    .waitForAssignment()
                                    .pipe(Effect.map((assignment) => ({ kind: "assignment" as const, assignment }))),
                                bridge.waitForStop().pipe(Effect.map(() => ({ kind: "stop" as const }))),
                            )
                            if (initial.kind === "stop") return
                            const assigned = initial.assignment
                            const client = yield* createClient(childClientOptions(settings, assigned, bridge))
                            const services = clientServices(client)
                            if (services) bridge.setSecretReader?.(() => services.logging.secrets)
                            const activeIpcFibers = new Set<Fiber.Fiber<unknown, unknown>>()
                            let ipcClosing = false
                            const ipcTracker: NativeIpcTracker = {
                                isClosing: () => ipcClosing,
                                track: (fiber) => {
                                    activeIpcFibers.add(fiber)
                                },
                                untrack: (fiber) => {
                                    activeIpcFibers.delete(fiber)
                                },
                            }
                            yield* Effect.addFinalizer(() =>
                                Effect.suspend(() => {
                                    ipcClosing = true
                                    const running = [...activeIpcFibers]
                                    if (running.length === 0) return Effect.void
                                    return Effect.all(
                                        running.map((fiber) => Fiber.interrupt(fiber)),
                                        { concurrency: "unbounded" },
                                    ).pipe(Effect.asVoid)
                                }),
                            )
                            yield* Stream.runForEach(client.observeState(), (state) =>
                                Effect.sync(() => bridge.state(state)),
                            ).pipe(Effect.forkScoped)
                            const configureExits: Exit.Exit<unknown, E>[] = []
                            let stoppedDuringConfiguration = false
                            const configured = yield* Effect.exit(
                                Effect.raceFirst(
                                    settings
                                        .configure(
                                            Object.freeze({
                                                client,
                                                assignment: assigned,
                                                ipc: makeNativeChildIpc(bridge, ipcTracker),
                                            }),
                                        )
                                        .pipe(
                                            Effect.onExit((exit) =>
                                                Effect.sync(() => {
                                                    configureExits.push(exit)
                                                }),
                                            ),
                                            Effect.as("configured" as const),
                                        ),
                                    bridge.waitForStop().pipe(
                                        Effect.tap(() =>
                                            Effect.sync(() => {
                                                stoppedDuringConfiguration = true
                                            }),
                                        ),
                                        Effect.as("stop" as const),
                                    ),
                                ).pipe(
                                    // raceFirst awaits the interrupted configure branch but discards its finalizer defects
                                    // A cooperative stop remains an IPC success, while the child retains local cleanup defects
                                    Effect.onExit((outcome) => {
                                        const missing = configureExits.flatMap((exit) =>
                                            Exit.isFailure(exit)
                                                ? exit.cause.reasons.filter(
                                                      (reason) =>
                                                          reason._tag !== "Interrupt" &&
                                                          (!Exit.isFailure(outcome) ||
                                                              !holdsReason(outcome.cause, reason)),
                                                  )
                                                : [],
                                        )
                                        return missing.length
                                            ? Effect.failCause(Cause.fromReasons(missing))
                                            : Effect.void
                                    }),
                                ),
                            )
                            if (Exit.isFailure(configured)) {
                                if (!stoppedDuringConfiguration) bridge.failed("configure")
                                return yield* Effect.failCause(configured.cause)
                            }
                            if (configured.value === "stop") return
                            bridge.ready()
                            bridge.state(client.state)
                            bridge.reportDiagnostics(() => client.diagnostics())
                            let stopping = false
                            const outcome = yield* Effect.exit(
                                Effect.raceFirst(
                                    client.run().pipe(
                                        // A stop before READY cancels startup, so run fails with ClientClosedError.
                                        // The stop branch then finishes the drain and decides the outcome
                                        Effect.catchTag("ClientClosedError", (error) =>
                                            stopping ? Effect.never : Effect.fail(error),
                                        ),
                                        Effect.as("client" as const),
                                    ),
                                    bridge.waitForStop().pipe(
                                        // Begin the drain before raceFirst interrupts run and its zero-drain finalizer
                                        Effect.flatMap(() => {
                                            stopping = true
                                            return client.shutdown(
                                                bridge.drainMs > 0 ? { drainMs: bridge.drainMs } : undefined,
                                            )
                                        }),
                                        Effect.as("stop" as const),
                                    ),
                                ),
                            )
                            if (Exit.isFailure(outcome)) {
                                const failure = outcome.cause.reasons.find((reason) => reason._tag === "Fail")
                                if (failure?._tag !== "Fail") bridge.failed("client")
                                else if (!(failure.error instanceof SupervisorChildError))
                                    bridge.failed(childFailureReason(failure.error))
                                return yield* Effect.failCause(outcome.cause)
                            }
                        }),
                    )
                }),
            ) as Effect.Effect<
                void,
                ConfigurationError | ConnectError | SupervisorChildError | E,
                Exclude<R | OptionsServices | SessionLoadServices | SessionSaveServices, Scope.Scope>
            >,
    })
    return Object.freeze({
        create: <E = never, R = never>(
            options: SupervisorOptions<E, R>,
        ): Effect.Effect<Supervisor<Exclude<R, Scope.Scope>>> =>
            createSupervisor(options as SharedSupervisorOptions, true).pipe(
                Effect.orDie,
                Effect.map((owner) =>
                    Object.freeze({
                        start: () => owner.start() as Effect.Effect<void, SupervisorError, Exclude<R, Scope.Scope>>,
                        waitForClose: () => owner.waitForClose(),
                        waitForReady: () => owner.waitForReady(),
                        broadcast: <T = unknown>(topic: string, payload?: unknown, options?: SupervisorIpcOptions) =>
                            owner.broadcast<T>(topic, payload, options),
                        requestForGuild: <T = unknown>(
                            guildId: string,
                            topic: string,
                            payload?: unknown,
                            options?: SupervisorIpcOptions,
                        ) => owner.requestForGuild<T>(guildId, topic, payload, options),
                        restartChild: (childId: string, options?: SupervisorRestartChildOptions) =>
                            owner.restartChild(childId, options),
                        rollingRestart: (options?: SupervisorRollingRestartOptions) => owner.rollingRestart(options),
                        status: () => owner.status(),
                        shutdown: () => owner.shutdown(),
                    }),
                ),
            ),
        child,
    })
}
