import { causeReasons, inputDefect, readCaller, readInput, suspendMarked } from "#sdk/internal/defects"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { err, ok, ResultAsync, type Result } from "neverthrow"
import type { ClientOptions, OperationSignal } from "#sdk/client"
import {
    ApplicationError,
    CancelledError,
    ConfigurationError,
    SdkDefect,
    type ConnectError,
    type DefectReason,
} from "#sdk/errors"
import { record } from "#sdk/internal/decode/primitives"
import { throwIfErr } from "#sdk/internal/failures"
import { operationSignalError } from "#sdk/internal/operation-signal"
import {
    ChildBridge,
    childClientOptions,
    createSupervisor,
    runSupervisedChild,
    supervisorOptionError,
    type SupervisorOwner,
} from "#sdk/internal/supervisor"
import {
    SupervisorChildError,
    SupervisorError,
    SupervisorIpcError,
    type SupervisorAssignment,
    type SupervisorBroadcastEntry,
    type SupervisorChildSharding,
    type SupervisorIpcHandler,
    type SupervisorIpcOptions as SharedSupervisorIpcOptions,
    type SupervisorOptions,
    type SupervisorRestartChildOptions,
    type SupervisorRollingRestartOptions,
    type SupervisorStatus,
    type SupervisorWaitOptions,
} from "#sdk/supervisor"
import type { Message, MessageCore, MessageFields, SelectedMessage } from "#sdk/messages"
import type { Client } from "./index.js"

/**
 * Settings for one default-API supervisor inter-process request or broadcast: Deadline and optional AbortSignal
 *
 * @category Sharding and supervision
 */
export interface SupervisorIpcOptions extends SharedSupervisorIpcOptions {
    /** Cancels only this default-API IPC wait without stopping the supervisor or any child */
    readonly signal?: OperationSignal
}

/**
 * Typed JSON inter-process messaging available inside a default-API supervised child
 *
 * @category Sharding and supervision
 */
export interface SupervisorChildIpc {
    /** Register one topic handler for parent and cross-shard IPC requests.
     * Throws ConfigurationError if the topic is invalid, duplicate or the handler is not a function.
     * Returns a callback that removes this handler
     */
    handle<Payload = unknown, Response = unknown>(
        topic: string,
        handler: SupervisorIpcHandler<Payload, Response>,
    ): () => void
    /** Ask the parent supervisor to broadcast one typed JSON IPC request to every running child, including this child.
     * Each running child settles independently in the returned array
     */
    broadcast<T = unknown>(
        topic: string,
        payload?: unknown,
        options?: SupervisorIpcOptions,
    ): ResultAsync<readonly SupervisorBroadcastEntry<T>[], SupervisorIpcError | CancelledError | ConfigurationError>
    /** Ask the parent supervisor to route one typed JSON IPC request to the child owning the shard for guildId */
    requestForGuild<T = unknown>(
        guildId: string,
        topic: string,
        payload?: unknown,
        options?: SupervisorIpcOptions,
    ): ResultAsync<T, SupervisorIpcError | CancelledError | ConfigurationError>
}

/**
 * Client, fixed shard assignment, stop signal and typed IPC bridge available to configure before the helper starts
 * the gateway connection
 *
 * @category Sharding and supervision
 */
export interface SupervisorChildContext<M extends MessageCore = Message> {
    /** Client created and owned by child.run. Register application behavior here rather than starting or stopping this client */
    readonly client: Client<M>
    /** Fixed assignment for this child process. It cannot be changed during this run */
    readonly assignment: SupervisorAssignment
    /** Signal aborted when the parent requests shutdown or its message channel disconnects.
     * Setup work should check this signal and stop when it is aborted. The helper cannot forcibly cancel a JavaScript promise
     */
    readonly signal: AbortSignal
    /** Typed JSON IPC bridge for registering topic handlers and issuing cross-shard requests through the parent */
    readonly ipc: SupervisorChildIpc
}

/**
 * Bot credentials, client settings and setup callback for a JavaScript module launched by a supervisor.
 * F selects optional message fields on the created client, defaulting to full Message objects when omitted.
 * Unknown option keys fail with ConfigurationError before waiting for the parent, with a suggested name when one is close
 *
 * @category Sharding and supervision
 */
export interface SupervisorChildOptions<F extends MessageFields | undefined = undefined> {
    /** Bot token for the client created by child.run, such as `process.env.FLUXER_BOT_TOKEN`. The parent assignment does
     * not supply this credential. A missing or blank value fails child.run with ConfigurationError once the assignment arrives,
     * as createClient does, and the parent sees the child fail during configuration
     */
    readonly token: string | undefined
    /** Every client setting except token is read by property name and copied before configure, including inherited and
     * non-enumerable properties. The supervisor assigns the shards, so sharding accepts only sessions and refillCaches.
     * Runtime validation rejects a token, a shard plan or identify coordinator in sharding, and any other own key that
     * is not a client option, with ConfigurationError
     */
    readonly clientOptions?: Omit<ClientOptions<F>, "token" | "sharding"> & {
        /** Session storage and cache refill for the assigned shards. The parent assigns the shards and paces Identify, so only sessions and refillCaches are accepted */
        readonly sharding?: SupervisorChildSharding
    }
    /** Register subscriptions and local application behavior before the helper calls client.run.
     * Return when setup is finished, not when the bot stops. Do not call client.run, connect or shutdown here.
     * A thrown error, rejected promise or returned Err rejects child.run with SdkDefect code application.defect, whose
     * cause is an ApplicationError with source "supervisor child configure" and the original value as its cause.
     * A parent stop can finish child.run without waiting for this promise. Setup must check context.signal to avoid continuing afterward
     */
    readonly configure: (context: SupervisorChildContext<NoInfer<SelectedMessage<F>>>) => unknown
}

/**
 * Parent that starts and stops child processes for one fixed set of local shards.
 * Methods start their asynchronous work when called and return ResultAsync for expected failures.
 * Unexpected defects reject with SdkDefect instead of returning Err, and a throwing waitForReady option or signal getter
 * uses code application.defect with the thrown value as its cause.
 * Creating this parent starts no child. Call shutdown to release its owned processes
 *
 * @category Sharding and supervision
 */
export interface Supervisor {
    /** Start the configured children and return Ok when each child accepts its shard assignment and finishes configure.
     * This is setup completion, not gateway readiness. Use waitForReady to observe connected gateway sessions.
     * Concurrent calls share startup. Calling again does not create extra children or await replacement startup.
     * Failure returns SupervisorError only after owned processes exit. Start during or after shutdown returns reason closed.
     * With totalShards "auto" it first reads the shard count Fluxer recommends, and a failed read returns reason shardCount.
     * If a child remains alive after losing its message channel for shutdownTimeoutMs, pending startup fails with closed after cleanup
     */
    start(): ResultAsync<void, SupervisorError>
    /** Wait until the supervisor's lifetime ends and its owned child processes have exited.
     * Returns Ok after normal shutdown or Err with the retained SupervisorError after failure, even on a later call.
     * Does not start or stop the supervisor. Calling before start waits until a later shutdown or failure
     */
    waitForClose(): ResultAsync<void, SupervisorError>
    /** Return Ok when every current child has reported its aggregate gateway state as Connected.
     * Start the supervisor first. This observes reports, not simultaneous cross-process health or lasting readiness.
     * Losing a child's message channel clears its readiness immediately. A later call waits for current readiness again.
     * A signal returns CancelledError only for this wait and never stops or restarts a child.
     * An already-aborted signal takes precedence even when the children are ready.
     * A malformed signal returns ConfigurationError with field signal without starting observation.
     * Unknown option keys return ConfigurationError before observation, with a suggested name when one is close.
     * An idle, stopping or closed supervisor returns SupervisorError with reason closed. A failed supervisor returns its retained failure
     */
    waitForReady(
        options?: SupervisorWaitOptions,
    ): ResultAsync<void, SupervisorError | CancelledError | ConfigurationError>
    /** Broadcast one typed JSON IPC request to every running child and settle each child independently.
     * A child timeout, exit or handler failure fails only that child's entry without stopping the supervisor.
     * Payloads and child responses are limited to 262,144 UTF-8 JSON bytes
     */
    broadcast<T = unknown>(
        topic: string,
        payload?: unknown,
        options?: SupervisorIpcOptions,
    ): ResultAsync<readonly SupervisorBroadcastEntry<T>[], SupervisorIpcError | CancelledError | ConfigurationError>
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
    ): ResultAsync<T, SupervisorIpcError | CancelledError | ConfigurationError>
    /** Gracefully stop one child process, await its exit, spawn a replacement and wait for readiness without consuming
     * its crash-restart budget.
     * Rejects unknown or already-restarting child IDs and calls during an active rollingRestart with ConfigurationError
     */
    restartChild(
        childId: string,
        options?: SupervisorRestartChildOptions,
    ): ResultAsync<void, SupervisorError | ConfigurationError>
    /** Gracefully restart every child in waves of maxUnavailable with delayBetweenMs between waves, preserving each
     * child's crash-restart budget.
     * Rejects overlapping restart calls with ConfigurationError and cancels cleanly on supervisor shutdown or 4011 reshard
     */
    rollingRestart(options?: SupervisorRollingRestartOptions): ResultAsync<void, SupervisorError | ConfigurationError>
    /** Return one immutable safe local status snapshot without child output, environment, arguments or paths */
    status(): SupervisorStatus
    /** Ask owned children to stop and return Ok only after their processes exit.
     * After shutdownTimeoutMs, force-terminate an owned child that has not exited, then keep waiting for its exit.
     * Concurrent and repeated calls share cleanup. Shutdown before start closes the parent without launching children.
     * Returns Ok even after a supervisor failure or a child's message-channel loss. It does not erase waitForClose's retained failure
     */
    shutdown(): ResultAsync<void, never>
}

/**
 * Create a local parent supervisor or run its child module using the default API
 *
 * @category Sharding and supervision
 */
export interface SupervisorTools {
    /** Validate and copy options now and return an idle supervisor. Invalid options throw ConfigurationError.
     * Unknown keys in parent, assignment, restart and Identify options include a suggested name when one is close.
     * Each option is read once. A throwing option getter throws SdkDefect with code application.defect and the thrown
     * value as its cause, while another unexpected fault uses sdk.defect.
     * Does not start a process or check whether the entry module can execute. Launch failures are reported by start
     */
    create(options: SupervisorOptions): Supervisor
    /** Child-module helper. Call run inside the module selected by the parent's entry option */
    readonly child: {
        /** Receive the parent's assignment, create a client, finish configure, then run the client until stop or failure.
         * Owns client shutdown and removal of parent-message listeners before returning its result.
         * A normal parent stop drains running handlers, queued handler events and REST requests for the parent's drain allowance before returning Ok.
         * Failure stops the client without draining. Running outside a connected supervisor child returns SupervisorChildError with reason disconnected.
         * Unknown child option keys return ConfigurationError before waiting for IPC, with a suggested name when one is close.
         * Invalid client settings return ConfigurationError. Client execution can return ConnectError or CancelledError.
         * Message-channel loss or invalid coordination data returns SupervisorChildError.
         * A stop during configure never starts the client afterward.
         * The helper cannot forcibly stop a configure promise that ignores cancellation and does not wait for it.
         * The options are read once before waiting for the assignment, and a throwing option getter rejects with
         * SdkDefect code application.defect and the thrown value as its cause.
         * Defects reject with SdkDefect, retaining accompanying typed failures without private error text.
         * Expected failures are returned in the Result, not printed. Check the result in the child module, print describeError(result.error) and set process.exitCode so the reason reaches the parent's output
         */
        run<const F extends MessageFields | undefined = undefined>(
            options: SupervisorChildOptions<F>,
        ): ResultAsync<void, ConfigurationError | ConnectError | CancelledError | SupervisorChildError>
    }
}

function resultFromExit<A, E>(
    exit: Exit.Exit<A, E>,
    operation:
        | "supervisor.create"
        | "supervisor.start"
        | "supervisor.waitForClose"
        | "supervisor.waitForReady"
        | "supervisor.shutdown"
        | "supervisor.broadcast"
        | "supervisor.requestForGuild"
        | "supervisor.restartChild"
        | "supervisor.rollingRestart"
        | "supervisor.child.run",
): Result<A, E> {
    if (Exit.isSuccess(exit)) return ok(exit.value)
    if (Cause.hasDies(exit.cause) || Cause.hasInterrupts(exit.cause)) {
        throw new SdkDefect(operation, causeReasons(exit.cause))
    }
    const reason = exit.cause.reasons.find((reason) => reason._tag === "Fail")
    if (reason?._tag === "Fail") return err(reason.error)
    throw new SdkDefect(operation, causeReasons(exit.cause))
}

function unpackDefectReasons(reasons: readonly DefectReason[]): DefectReason[] {
    const flattened: DefectReason[] = []
    for (const reason of reasons) {
        if (reason.kind === "Defect" && reason.defect instanceof SdkDefect && reason.defect.reasons.length > 0)
            flattened.push(...reason.defect.reasons)
        else flattened.push(reason)
    }
    return flattened
}

/** Keep the first entry for each failure or fault value, which separate cleanup paths of one child run can each report */
function distinctReasons(reasons: readonly DefectReason[]): DefectReason[] {
    const seen = new Set<unknown>()
    return unpackDefectReasons(reasons).filter((reason) => {
        if (reason.kind === "Interruption") return true
        const value = reason.kind === "Failure" ? reason.failure : reason.defect
        if (seen.has(value)) return false
        seen.add(value)
        return true
    })
}

function childResultFromExit(
    exit: Exit.Exit<void, ConfigurationError | ConnectError | CancelledError | SupervisorChildError>,
): Result<void, ConfigurationError | ConnectError | CancelledError | SupervisorChildError> {
    if (Exit.isSuccess(exit)) return ok(exit.value)
    if (Cause.hasDies(exit.cause) || Cause.hasInterrupts(exit.cause))
        throw new SdkDefect("supervisor.child.run", distinctReasons(causeReasons(exit.cause)))
    const reason = exit.cause.reasons.find((entry) => entry._tag === "Fail")
    if (reason?._tag === "Fail") return err(reason.error)
    throw new SdkDefect("supervisor.child.run", distinctReasons(causeReasons(exit.cause)))
}

function readyResult(owner: SupervisorOwner, options?: SupervisorWaitOptions) {
    // Reading the caller options and calling the caller signal are marked as application input
    const readiness = suspendMarked((): Effect.Effect<void, SupervisorError | CancelledError | ConfigurationError> => {
        const invalidOptions =
            options === undefined
                ? undefined
                : readCaller(() =>
                      supervisorOptionError(options, ["signal"], "configuration", "Supervisor readiness options"),
                  )
        if (invalidOptions) return Effect.fail(invalidOptions)
        const signal = readCaller(() => options?.signal)
        const invalidSignal = readCaller(() => operationSignalError(signal))
        if (invalidSignal) return Effect.fail(invalidSignal)
        if (readCaller(() => signal?.aborted)) return Effect.fail(new CancelledError("supervisor.waitForReady"))
        if (!signal) return owner.waitForReady()
        const cancelled = Effect.callback<never, CancelledError>((resume) => {
            const abort = () => resume(Effect.fail(new CancelledError("supervisor.waitForReady")))
            try {
                signal.addEventListener("abort", abort, { once: true })
            } catch (error) {
                resume(Effect.failCause(inputDefect(error)))
            }
            return readInput(() => signal.removeEventListener("abort", abort))
        })
        return Effect.raceFirst(owner.waitForReady(), cancelled)
    })
    return new ResultAsync<void, SupervisorError | CancelledError | ConfigurationError>(
        Effect.runPromiseExit(readiness).then((exit) => resultFromExit(exit, "supervisor.waitForReady")),
    )
}

function ipcResult<T>(
    operation: "supervisor.broadcast" | "supervisor.requestForGuild",
    topic: unknown,
    options: SupervisorIpcOptions | undefined,
    run: (shared: SharedSupervisorIpcOptions | undefined) => Effect.Effect<T, SupervisorIpcError>,
): ResultAsync<T, SupervisorIpcError | CancelledError | ConfigurationError> {
    const effect = suspendMarked((): Effect.Effect<T, SupervisorIpcError | CancelledError | ConfigurationError> => {
        let shared: SharedSupervisorIpcOptions | undefined
        let signal: OperationSignal | undefined
        if (options !== undefined) {
            const safeTopic = typeof topic === "string" && topic.trim().length > 0 && topic.length <= 128 ? topic : null
            if (!record(options))
                return Effect.fail(
                    new SupervisorIpcError("input", {
                        topic: safeTopic,
                        detail: "Supervisor IPC options must be an object",
                    }),
                )
            const unsupported = readCaller(() => Object.keys(options)).find(
                (key) => key !== "timeoutMs" && key !== "signal",
            )
            if (unsupported !== undefined)
                return Effect.fail(
                    new SupervisorIpcError("input", {
                        topic: safeTopic,
                        detail: `Unsupported supervisor IPC option ${JSON.stringify(unsupported)}`,
                    }),
                )
            const rawSignal = readCaller(() => options.signal) as OperationSignal | undefined
            const invalidSignal = readCaller(() => operationSignalError(rawSignal))
            if (invalidSignal) return Effect.fail(invalidSignal)
            signal = rawSignal
            const timeoutMs = readCaller(() => options.timeoutMs)
            if (timeoutMs !== undefined) shared = { timeoutMs: timeoutMs as number }
            if (readCaller(() => signal?.aborted)) return Effect.fail(new CancelledError(operation))
        }
        if (!signal) return run(shared)
        const cancelled = Effect.callback<never, CancelledError>((resume) => {
            const abort = () => resume(Effect.fail(new CancelledError(operation)))
            try {
                signal.addEventListener("abort", abort, { once: true })
            } catch (error) {
                resume(Effect.failCause(inputDefect(error)))
            }
            return readInput(() => signal.removeEventListener("abort", abort))
        })
        return Effect.raceFirst(run(shared), cancelled)
    })
    return new ResultAsync<T, SupervisorIpcError | CancelledError | ConfigurationError>(
        Effect.runPromiseExit(effect).then((exit) => resultFromExit(exit, operation)),
    )
}

function makeDefaultChildIpc(bridge: ChildBridge): SupervisorChildIpc {
    return Object.freeze({
        handle: <Payload = unknown, Response = unknown>(
            topic: string,
            handler: SupervisorIpcHandler<Payload, Response>,
        ): (() => void) => {
            const registered = bridge.registerIpcHandler(topic, handler)
            if (registered instanceof ConfigurationError) throw registered
            return registered
        },
        broadcast: <T = unknown>(topic: string, payload?: unknown, options?: SupervisorIpcOptions) =>
            ipcResult("supervisor.broadcast", topic, options, (shared) =>
                bridge.ipcBroadcast<T>(topic, payload, shared),
            ),
        requestForGuild: <T = unknown>(
            guildId: string,
            topic: string,
            payload?: unknown,
            options?: SupervisorIpcOptions,
        ) =>
            ipcResult("supervisor.requestForGuild", topic, options, (shared) =>
                bridge.ipcRequestForGuild<T>(guildId, topic, payload, shared),
            ),
    })
}

/** Build default-API supervisor tools around this entry point's client creator */
export function makeDefaultSupervisor(
    createClient: <const F extends MessageFields | undefined = undefined>(
        options: ClientOptions<F>,
    ) => Client<SelectedMessage<F>>,
): SupervisorTools {
    // Check the implementation at the concrete default Message shape so generic SelectedMessage<F> / NoInfer<SelectedMessage<F>>
    // comparisons never trigger structural variance probing across Client -> EventEntryOf
    const runChild = (
        options: SupervisorChildOptions,
    ): ResultAsync<void, ConfigurationError | ConnectError | CancelledError | SupervisorChildError> =>
        new ResultAsync<void, ConfigurationError | ConnectError | CancelledError | SupervisorChildError>(
            Effect.runPromiseExit(
                runSupervisedChild<
                    ClientOptions,
                    SupervisorChildOptions["configure"],
                    {
                        readonly client: Client
                        readonly rawClient: object
                        readonly state: Client["state"]
                        readonly diagnostics: () => ReturnType<Client["diagnostics"]>
                        readonly run: () => Effect.Effect<void, ConnectError | CancelledError | ConfigurationError>
                        readonly shutdown: (drainMs?: number) => Effect.Effect<void>
                    },
                    never,
                    never
                >(options, {
                    native: false,
                    openBridge: () => ChildBridge.open(),
                    createClient: (settings, assigned, bridge) =>
                        Effect.gen(function* () {
                            let rawClient: Client
                            try {
                                rawClient = createClient<undefined>(childClientOptions(settings, assigned, bridge))
                            } catch (error) {
                                if (error instanceof ConfigurationError) return yield* Effect.fail(error)
                                return yield* Effect.die(error)
                            }
                            let shutdownAttempted = false
                            let runningPromise:
                                Promise<Exit.Exit<void, ConnectError | CancelledError | ConfigurationError>> | undefined
                            const shutdownOnce = (drainMs?: number): Effect.Effect<void> =>
                                Effect.suspend(() => {
                                    if (shutdownAttempted) return Effect.void
                                    shutdownAttempted = true
                                    return Effect.promise(async () => {
                                        const result = await rawClient.shutdown(
                                            drainMs !== undefined && drainMs > 0 ? { drainMs } : undefined,
                                        )
                                        if (
                                            typeof result === "object" &&
                                            result !== null &&
                                            typeof result.isErr === "function" &&
                                            result.isErr()
                                        )
                                            throw result.error
                                    })
                                })
                            // Finalizers run in LIFO order: shutdownOnce runs first, then runningPromise settles, then stateObserver closes, then bridge closes
                            yield* Effect.addFinalizer(() =>
                                Effect.suspend(() =>
                                    runningPromise === undefined
                                        ? Effect.void
                                        : Effect.promise(() => runningPromise!).pipe(
                                              Effect.flatMap((exit) =>
                                                  Exit.isFailure(exit) && Cause.hasDies(exit.cause)
                                                      ? Effect.failCause(
                                                            Cause.fromReasons<never>(
                                                                exit.cause.reasons.filter(
                                                                    (reason) => reason._tag === "Die",
                                                                ),
                                                            ),
                                                        )
                                                      : Effect.void,
                                              ),
                                          ),
                                ),
                            )
                            yield* Effect.addFinalizer(() => shutdownOnce())
                            return {
                                client: rawClient,
                                rawClient,
                                get state() {
                                    return rawClient.state
                                },
                                diagnostics: () => rawClient.diagnostics(),
                                run: () =>
                                    Effect.suspend(() => {
                                        const pending = Promise.resolve(rawClient.run()).then(
                                            (result) => (result.isOk() ? Exit.void : Exit.fail(result.error)),
                                            (error: unknown) => Exit.die(error),
                                        )
                                        runningPromise = pending
                                        return Effect.callback<
                                            void,
                                            ConnectError | CancelledError | ConfigurationError
                                        >((resume) => {
                                            void pending.then((exit) => resume(exit))
                                        })
                                    }),
                                shutdown: (drainMs?: number) => shutdownOnce(drainMs),
                            }
                        }),
                    observeState: (handle, bridge) =>
                        Effect.acquireRelease(
                            Effect.sync(() => handle.client.observeState((state) => bridge.state(state))),
                            (observer) => Effect.sync(() => observer.close()),
                        ).pipe(Effect.asVoid),
                    configure: (settings, handle, assigned, bridge) =>
                        Effect.callback<void, never>((resume) => {
                            const context: SupervisorChildContext = Object.freeze({
                                client: handle.client,
                                assignment: assigned,
                                signal: bridge.signal,
                                ipc: makeDefaultChildIpc(bridge),
                            })
                            Promise.resolve()
                                // Avoid structural variance probing between Client<Message> and Client<NoInfer<Message>>
                                .then(() =>
                                    settings.configure(
                                        context as unknown as Parameters<SupervisorChildOptions["configure"]>[0],
                                    ),
                                )
                                // An Err result from configure fails setup like a throw
                                .then(throwIfErr)
                                .then(
                                    () => resume(Effect.void),
                                    (error: unknown) =>
                                        resume(
                                            Effect.die(
                                                error instanceof SdkDefect && error.reasons.length > 0
                                                    ? error
                                                    : new ApplicationError("supervisor child configure", error),
                                            ),
                                        ),
                                )
                        }),
                }),
            ).then(childResultFromExit),
        )
    const child: SupervisorTools["child"] = Object.freeze({
        // Avoid structural variance probing across SupervisorChildOptions -> Client -> EventEntryOf on the frozen wrapper
        run: runChild as unknown as SupervisorTools["child"]["run"],
    })
    return Object.freeze({
        create: (options: SupervisorOptions) => {
            const result = resultFromExit(Effect.runSyncExit(createSupervisor(options)), "supervisor.create")
            if (result.isErr()) throw result.error
            const owner = result.value
            return Object.freeze({
                start: () =>
                    new ResultAsync<void, SupervisorError>(
                        Effect.runPromiseExit(owner.start()).then((exit) => resultFromExit(exit, "supervisor.start")),
                    ),
                waitForClose: () =>
                    new ResultAsync<void, SupervisorError>(
                        Effect.runPromiseExit(owner.waitForClose()).then((exit) =>
                            resultFromExit(exit, "supervisor.waitForClose"),
                        ),
                    ),
                waitForReady: (options?: SupervisorWaitOptions) => readyResult(owner, options),
                broadcast: <T = unknown>(topic: string, payload?: unknown, options?: SupervisorIpcOptions) =>
                    ipcResult("supervisor.broadcast", topic, options, (shared) =>
                        owner.broadcast<T>(topic, payload, shared),
                    ),
                requestForGuild: <T = unknown>(
                    guildId: string,
                    topic: string,
                    payload?: unknown,
                    options?: SupervisorIpcOptions,
                ) =>
                    ipcResult("supervisor.requestForGuild", topic, options, (shared) =>
                        owner.requestForGuild<T>(guildId, topic, payload, shared),
                    ),
                restartChild: (childId: string, options?: SupervisorRestartChildOptions) =>
                    new ResultAsync<void, SupervisorError | ConfigurationError>(
                        Effect.runPromiseExit(owner.restartChild(childId, options)).then((exit) =>
                            resultFromExit(exit, "supervisor.restartChild"),
                        ),
                    ),
                rollingRestart: (options?: SupervisorRollingRestartOptions) =>
                    new ResultAsync<void, SupervisorError | ConfigurationError>(
                        Effect.runPromiseExit(owner.rollingRestart(options)).then((exit) =>
                            resultFromExit(exit, "supervisor.rollingRestart"),
                        ),
                    ),
                status: () => owner.status(),
                shutdown: () =>
                    new ResultAsync<void, never>(
                        Effect.runPromiseExit(owner.shutdown()).then((exit) => {
                            const result = resultFromExit(exit, "supervisor.shutdown")
                            if (result.isErr())
                                throw new SdkDefect(
                                    "supervisor.shutdown",
                                    Exit.isFailure(exit) ? causeReasons(exit.cause) : [],
                                )
                            return ok(undefined)
                        }),
                    ),
            })
        },
        child,
    })
}
