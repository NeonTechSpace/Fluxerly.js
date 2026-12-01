/**
 * Client lifecycle orchestration: Startup worker supervision, draining and immediate shutdown, session saving, service
 * teardown and managed run loops.
 * Invariant: A client starts at most one active shard-group worker at a time, shutdown is idempotent across concurrent
 * callers and safe from inside native handlers, live sessions are saved only after their sockets close, and all service
 * cleanup defects are preserved in the terminal outcome.
 * Implements [SDK contracts: Connection and recovery](/docs/SDK-CONTRACTS.md#connection-and-recovery)
 */
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import type * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import type * as Scope from "effect/Scope"
import { ClientBusyError, ClientClosedError, type ConnectError } from "#sdk/errors"
import type { MessageOperationFailure } from "#sdk/message-errors"
import type { MessageCore } from "#sdk/messages"
import type { SessionSnapshot } from "#sdk/sharding"
import type { MessageCollector } from "../collector.js"
import type { EventBus } from "../events.js"
import { ownsReadinessFiber } from "../events/managed.js"
import type { FailureReporter } from "../failures.js"
import { resumableSession } from "../gateway.js"
import type { InstanceResolver } from "../instance.js"
import { sdkVersion, type ClientLogger } from "../logging.js"
import type { LogicalScheduler } from "../logical-scheduler.js"
import type { ReactionCollector } from "../reaction-collector.js"
import { omitRejectionScope } from "../rejection-scope.js"
import type { RestOwner } from "../rest.js"
import type { ScheduledTasks } from "../scheduled-tasks.js"
import { drainWork } from "./drain.js"
import type { BotIdentity } from "./identity.js"
import { closeAll, defectsOnly, formatDuration, logShutdownEnd, logShutdownStart } from "./lifetime.js"
import { currentOwnedWorker, omitOwnedWorker, type OwnedWorker } from "./ownership.js"
import type { ShardCoordinator } from "./sharding.js"
import type { ClientState, WorkerRun } from "./state.js"

/** Time allowed for each session store save during shutdown */
const sessionSaveTimeoutMs = 5_000

/** Workers whose own exit handler already logged shutdown completion */
const workerLoggedEnd = new WeakSet<WorkerRun>()

/** What lifecycle orchestration needs from its owning client */
export interface LifecycleHost<M extends MessageCore> {
    readonly state: ClientState<M>
    readonly sharding: ShardCoordinator<M>
    readonly identity: BotIdentity
    readonly scope: Scope.Scope
    readonly logical: LogicalScheduler
    readonly logging: ClientLogger
    readonly instance: InstanceResolver
    readonly events: EventBus<M>
    readonly tasks: ScheduledTasks
    readonly rest: RestOwner<M>
    readonly failures: FailureReporter
    readonly messageCollectors: Set<MessageCollector<M>>
    readonly reactionCollectors: Set<ReactionCollector>
    readonly typingClosed: Deferred.Deferred<void>
    readonly typing: Map<symbol, Fiber.Fiber<never, MessageOperationFailure>>
    readonly finish: () => void
}

function awaitTypingFibers(
    typing: ReadonlyMap<symbol, Fiber.Fiber<never, MessageOperationFailure>>,
): Effect.Effect<void> {
    return Effect.forEach([...typing.values()], (fiber) => Fiber.await(fiber), {
        concurrency: "unbounded",
    }).pipe(
        Effect.flatMap((exits) => {
            const reasons = exits.flatMap((exit) =>
                Exit.isFailure(exit) ? exit.cause.reasons.filter((reason) => reason._tag === "Die") : [],
            )
            return reasons.length ? Effect.failCause(Cause.fromReasons<never>(reasons)) : Effect.void
        }),
    )
}

function closeClientServices<M extends MessageCore>(host: LifecycleHost<M>): Effect.Effect<void> {
    Deferred.doneUnsafe(host.typingClosed, Effect.void)
    host.events.stop()
    host.rest.stop()
    return closeAll([
        Effect.exit(host.instance.shutdown()),
        Effect.exit(host.events.shutdown()),
        Effect.exit(host.tasks.shutdown()),
        Effect.exit(host.rest.shutdown()),
        Effect.exit(host.failures.shutdown()),
        Effect.all(
            [
                Effect.forEach(
                    [...host.messageCollectors],
                    (collector) => Effect.exit(Deferred.await(collector.closed).pipe(Effect.asVoid)),
                    { concurrency: "unbounded" },
                ),
                Effect.forEach(
                    [...host.reactionCollectors],
                    (collector) => Effect.exit(Deferred.await(collector.closed).pipe(Effect.asVoid)),
                    { concurrency: "unbounded" },
                ),
            ],
            { concurrency: "unbounded" },
        ).pipe(
            Effect.map((exits) => defectsOnly(exits.flat())),
            Effect.ensuring(
                Effect.sync(() => {
                    host.messageCollectors.clear()
                    host.reactionCollectors.clear()
                }),
            ),
        ),
    ]).pipe(Effect.onExit(() => awaitTypingFibers(host.typing)))
}

/**
 * Save the resumable session of each shard that was Connected when shutdown began, once, after its socket closed.
 * A shard that was recovering is skipped, because its session may already have expired. Failures are logged in
 * full and never block shutdown
 */
function saveLiveSessions<M extends MessageCore>(state: ClientState<M>, logging: ClientLogger): Effect.Effect<void> {
    const lifecycle = state.lifecycle
    if (lifecycle.kind !== "closing") return Effect.void
    const store = lifecycle.configuration.sessions
    const live = lifecycle.saveOnClose
    lifecycle.saveOnClose = undefined
    const plan = state.plan
    if (!store || !live || !plan) return Effect.void
    const pending: {
        readonly shardId: number
        readonly sessionId: string
        readonly sequence: number
        readonly resumeUrl: string
    }[] = []
    for (const shard of state.shards.values()) {
        if (!live.has(shard.shardId) || shard.gatewayUrl === undefined) continue
        const resumable = resumableSession(shard.session)
        if (resumable === undefined) continue
        pending.push({
            shardId: shard.shardId,
            sessionId: resumable.id,
            sequence: resumable.sequence,
            resumeUrl: shard.gatewayUrl,
        })
    }
    return Effect.forEach(
        pending,
        (entry) => {
            const snapshot: SessionSnapshot = Object.freeze({
                sessionId: entry.sessionId,
                sequence: entry.sequence,
                resumeUrl: entry.resumeUrl,
                savedAt: Date.now(),
                totalShards: plan.totalShards,
            })
            // @effect-diagnostics-next-line unknownInEffectCatch:off
            return Effect.tryPromise({
                try: () => Promise.resolve(store.save(entry.shardId, snapshot)),
                catch: (error) => error,
            }).pipe(
                Effect.timeoutOrElse({
                    duration: sessionSaveTimeoutMs,
                    orElse: () =>
                        Effect.fail(
                            // @effect-diagnostics-next-line globalErrorInEffectFailure:off
                            new Error(
                                `The session store's save did not finish within ${formatDuration(sessionSaveTimeoutMs)}`,
                            ),
                        ),
                }),
                Effect.matchEffect({
                    onSuccess: () =>
                        Effect.sync(() =>
                            logging.log({
                                level: "debug",
                                category: "lifecycle",
                                code: "lifecycle.sessionSaved",
                                message: `Saved shard ${entry.shardId}'s session, so the next start can resume it`,
                                shardId: entry.shardId,
                            }),
                        ),
                    onFailure: (error) =>
                        Effect.sync(() =>
                            logging.log({
                                level: "error",
                                category: "lifecycle",
                                code: "lifecycle.sessionSaveFailed",
                                message: `Shard ${entry.shardId}'s session could not be saved, so the next start begins a new session`,
                                shardId: entry.shardId,
                                error,
                                origin: "application",
                            }),
                        ),
                }),
            )
        },
        { concurrency: "unbounded", discard: true },
    )
}

function startClientWorker<M extends MessageCore>(host: LifecycleHost<M>): Effect.Effect<void, ConnectError> {
    const { state, sharding, identity, scope, logical, logging } = host
    return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
            const lifecycle = state.lifecycle
            if (lifecycle.kind !== "open" || scope.state._tag === "Closed")
                return yield* Effect.fail(new ClientClosedError())
            if (lifecycle.state === "Connected") return
            if (lifecycle.state !== "Disconnected") return yield* Effect.fail(new ClientBusyError())
            const { configuration } = lifecycle
            lifecycle.everStarted = true
            const creator = yield* Effect.withFiber((fiber) => Effect.succeed(fiber))
            logging.banners(creator.context)
            const plan = state.plan
            const hostName = new URL(configuration.instance.bootstrap).host
            logging.log(
                {
                    level: "info",
                    category: "lifecycle",
                    code: "lifecycle.starting",
                    message:
                        plan === undefined
                            ? `Starting Fluxerly ${sdkVersion()} for ${hostName} with an automatic shard count`
                            : `Starting Fluxerly ${sdkVersion()} for ${hostName} with ${plan.shardIds.length} shard${plan.shardIds.length === 1 ? "" : "s"}`,
                    fields: {
                        version: sdkVersion(),
                        instance: hostName,
                        shards: plan?.shardIds.length ?? null,
                        totalShards: plan?.totalShards ?? null,
                    },
                },
                creator.context,
            )
            const startup = Deferred.makeUnsafe<void, ConnectError>()
            let becameReady = false
            const run: WorkerRun = {
                groupReady: false,
                reshardShard: undefined,
                exit: undefined,
                cleanup: undefined,
            }
            for (const shard of state.shards.values()) {
                shard.state = "Connecting"
                shard.recovery = null
            }
            state.setLiveState("Connecting")
            const trackReady = state.subscribe((next) => {
                if (next === "Connected") becameReady = true
            })
            let cleaned = false
            const cleanupUnready = () => {
                if (cleaned) return
                cleaned = true
                trackReady()
                if (!becameReady && !state.closingOrClosed()) {
                    if (state.worker?.run === run) state.worker = undefined
                    state.setLiveState("Disconnected")
                }
            }
            // Start as uninterruptible so Effect.onExit is always installed even if interrupted before the first turn
            const fiber = yield* Effect.forkIn(
                sharding.supervise(configuration, startup, run).pipe(
                    Effect.provideService(Clock.Clock, logical.clock),
                    Effect.interruptible,
                    Effect.onExit((exit) =>
                        Effect.gen(function* () {
                            run.exit = exit
                            const closing = state.closingOrClosed()
                            const interrupted = Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
                            const defect = Exit.isFailure(exit) && Cause.hasDies(exit.cause)
                            if (becameReady || defect) {
                                cleaned = true
                                trackReady()
                                if (closing && !defect)
                                    Deferred.doneUnsafe(startup, Effect.fail(new ClientClosedError()))
                                else Deferred.doneUnsafe(startup, exit)
                                const current = yield* Effect.withFiber((running) => Effect.succeed(running))
                                const startedAt = Date.now()
                                if (!closing) logShutdownStart(logging, current.context, true, "the connection ended")
                                state.enterClosing()
                                // An explicit shutdown lands here once the sockets are closed
                                if (closing) yield* saveLiveSessions(state, logging)
                                const services = yield* Effect.exit(closeClientServices(host))
                                // The explicit shutdown that interrupted this worker logs the cleanup, including a socket
                                // close that died. Otherwise this worker logs it below, even when a shutdown arrives during
                                // the cleanup
                                if (closing) {
                                    const dies = Exit.isFailure(exit)
                                        ? exit.cause.reasons.filter((reason) => reason._tag === "Die")
                                        : []
                                    run.cleanup =
                                        dies.length > 0
                                            ? Exit.failCause(
                                                  Cause.combine(
                                                      Cause.fromReasons(dies),
                                                      Exit.isFailure(services) ? services.cause : Cause.empty,
                                                  ),
                                              )
                                            : services
                                }
                                const outcome = Exit.isFailure(services)
                                    ? Exit.failCause(
                                          Cause.combine(
                                              Exit.isFailure(exit) ? exit.cause : Cause.empty,
                                              services.cause,
                                          ),
                                      )
                                    : exit
                                run.exit = outcome
                                host.finish()
                                if (!closing) {
                                    workerLoggedEnd.add(run)
                                    logShutdownEnd(logging, current.context, {
                                        everStarted: true,
                                        startedAt,
                                        services,
                                    })
                                }
                                Deferred.doneUnsafe(
                                    state.terminal,
                                    interrupted && !Exit.isFailure(services) ? Effect.void : outcome,
                                )
                            } else {
                                cleanupUnready()
                                if (closing) Deferred.doneUnsafe(startup, Effect.fail(new ClientClosedError()))
                                else Deferred.doneUnsafe(startup, exit)
                            }
                        }),
                    ),
                    // allow-silent: Outcomes are retained above, not left as unobserved fiber failures
                    Effect.catchCause(() => Effect.void),
                ),
                scope,
                { uninterruptible: true },
            ).pipe(
                Effect.updateContext((current: Context.Context<never>) => omitRejectionScope(omitOwnedWorker(current))),
            )
            state.worker = { fiber, run }
            // A shutdown or pre-start cancellation can end the worker before its exit handler runs.
            // Reset unready startup state and finish startup so the client never stays stuck in Connecting
            fiber.addObserver((fiberExit) => {
                if (!becameReady) cleanupUnready()
                Deferred.doneUnsafe(
                    startup,
                    state.closingOrClosed() || scope.state._tag === "Closed"
                        ? Effect.fail(new ClientClosedError())
                        : Exit.isFailure(fiberExit)
                          ? fiberExit
                          : Effect.fail(new ClientClosedError()),
                )
            })
            return yield* restore(Deferred.await(startup)).pipe(
                Effect.tap(() =>
                    Effect.sync(() => identity.logConnected({ plan: state.plan, logging, context: creator.context })),
                ),
                Effect.onInterrupt(() =>
                    Effect.gen(function* () {
                        yield* Fiber.interrupt(fiber)
                        cleanupUnready()
                        const exit = run.exit
                        if (exit && Exit.isFailure(exit) && Cause.hasDies(exit.cause))
                            return yield* Effect.failCause(exit.cause)
                    }),
                ),
            )
        }),
    )
}

/** Connect the client manually, refusing managed or closing/closed clients */
export function connectClient<M extends MessageCore>(host: LifecycleHost<M>): Effect.Effect<void, ConnectError> {
    return Effect.suspend(() => {
        // A draining shutdown keeps the state until the drain ends, but the client never connects again
        if (host.state.lifecycle.kind !== "open") return Effect.fail(new ClientClosedError())
        return host.state.lifecycle.managed ? Effect.fail(new ClientBusyError()) : startClientWorker(host)
    })
}

/** Whether the given owned callback belongs to this client's host */
function matchesHost<M extends MessageCore>(host: LifecycleHost<M>, worker: OwnedWorker): boolean {
    switch (worker.kind) {
        case "handler":
        case "readiness":
        case "collector":
            return worker.owner === host.events.callbackRuns
        case "task":
            return worker.owner === host.tasks
        case "hook":
            return worker.owner === host.failures
    }
}

/** The shutdown steps after any drain. A connection that ended during the drain has already closed the client */
function closeClientAfterDrain<M extends MessageCore>(host: LifecycleHost<M>, fromDrain = false): Effect.Effect<void> {
    const { state, events, rest, tasks, logging } = host
    return Effect.suspend(() => {
        const lifecycle = state.lifecycle
        if (lifecycle.kind === "closed") {
            return Effect.exit(Deferred.await(state.terminal)).pipe(
                Effect.flatMap((exit) => {
                    if (Exit.isFailure(exit) && Cause.hasDies(exit.cause))
                        return Effect.failCause(
                            Cause.fromReasons<never>(exit.cause.reasons.filter((reason) => reason._tag !== "Fail")),
                        )
                    return Effect.void
                }),
            )
        }
        const everStarted = lifecycle.everStarted
        const wasClosing = lifecycle.kind === "closing"
        // Only sessions that are live now are worth resuming later
        const saveOnClose = wasClosing
            ? undefined
            : new Set(
                  [...state.shards.values()]
                      .filter((shard) => shard.state === "Connected")
                      .map((shard) => shard.shardId),
              )
        state.enterClosing(saveOnClose)
        events.stop()
        rest.stop()
        tasks.stop()
        const worker = state.worker
        return Effect.gen(function* () {
            const fiber = yield* Effect.withFiber((running) => Effect.succeed(running))
            const startedAt = Date.now()
            if (!(fromDrain && wasClosing)) logShutdownStart(logging, fiber.context, everStarted, undefined)
            if (worker) yield* Fiber.interrupt(worker.fiber)
            // Every shard's socket is closed now, so a saved session cannot receive further dispatches
            yield* saveLiveSessions(state, logging)
            const services = yield* Effect.exit(closeClientServices(host))
            const exit = worker?.run.exit
            // An interrupted worker already closed its sockets and ran the service cleanup, so its failures are logged here
            const earlier = worker?.run.cleanup
            const cleaned =
                earlier && Exit.isFailure(earlier)
                    ? Exit.failCause(
                          Cause.combine(earlier.cause, Exit.isFailure(services) ? services.cause : Cause.empty),
                      )
                    : services
            host.finish()
            const alreadyLoggedEnd = worker !== undefined && workerLoggedEnd.has(worker.run)
            if (!alreadyLoggedEnd || Exit.isFailure(cleaned)) {
                logShutdownEnd(logging, fiber.context, {
                    everStarted: !alreadyLoggedEnd && everStarted,
                    startedAt,
                    services: cleaned,
                })
            }
            const exitCause =
                exit && Exit.isFailure(exit) && Cause.hasDies(exit.cause)
                    ? Cause.fromReasons<never>(exit.cause.reasons.filter((reason) => reason._tag !== "Fail"))
                    : Cause.empty
            const serviceCause = Exit.isFailure(services) ? services.cause : Cause.empty
            const cleanupCause =
                exitCause.reasons.length > 0 && serviceCause.reasons.length > 0
                    ? Cause.combine(exitCause, serviceCause)
                    : exitCause.reasons.length > 0
                      ? exitCause
                      : Exit.isFailure(cleaned)
                        ? cleaned.cause
                        : Cause.empty
            if (cleanupCause.reasons.length > 0) {
                Deferred.doneUnsafe(state.terminal, Exit.failCause(cleanupCause))
                return yield* Effect.failCause(cleanupCause)
            }
            Deferred.doneUnsafe(state.terminal, Effect.void)
        })
    })
}

function performClientShutdown<M extends MessageCore>(host: LifecycleHost<M>, drainMs: number): Effect.Effect<void> {
    const { state, events, tasks, rest, logging, logical } = host
    return Effect.uninterruptible(
        Effect.suspend(() => {
            const lifecycle = state.lifecycle
            if (lifecycle.kind === "draining") return Deferred.await(lifecycle.done)
            if (lifecycle.kind === "closed")
                return lifecycle.explicitShutdown ? Deferred.await(lifecycle.explicitShutdown) : Effect.void
            if (lifecycle.kind === "closing" && lifecycle.explicitShutdown !== undefined)
                return Deferred.await(lifecycle.explicitShutdown)
            const done = Deferred.makeUnsafe<void>()
            if (lifecycle.kind === "open") {
                state.lifecycle = {
                    kind: "draining",
                    state: lifecycle.state,
                    configuration: lifecycle.configuration,
                    everStarted: lifecycle.everStarted,
                    done,
                }
            } else {
                lifecycle.explicitShutdown = done
            }
            const drain =
                drainMs > 0
                    ? Effect.withFiber((fiber) =>
                          Effect.suspend(() => {
                              const closedByConnection = Deferred.makeUnsafe<void>()
                              const holdOnClose = Deferred.makeUnsafe<void>()
                              const unsubscribe = state.subscribe((next) => {
                                  if (next === "Closing" || next === "Closed")
                                      Deferred.doneUnsafe(closedByConnection, Effect.void)
                              })
                              return Effect.raceFirst(
                                  Effect.interruptible(Deferred.await(closedByConnection)),
                                  Effect.interruptible(
                                      drainWork({
                                          events,
                                          tasks,
                                          requests: () => (state.closingOrClosed() ? [holdOnClose] : rest.inFlight()),
                                          logging,
                                          drainMs,
                                          context: fiber.context,
                                      }).pipe(Effect.provideService(Clock.Clock, logical.clock)),
                                  ),
                              ).pipe(Effect.ensuring(Effect.sync(unsubscribe)))
                          }),
                      )
                    : Effect.void
            return drain.pipe(
                Effect.andThen(closeClientAfterDrain(host, drainMs > 0)),
                Effect.onExit((exit) => Deferred.done(done, exit)),
            )
        }),
    )
}

/**
 * Shut down once. A positive drainMs first stops event intake and lets running work finish until that deadline, while
 * the state and REST admission stay as they were
 */
export function shutdownClient<M extends MessageCore>(host: LifecycleHost<M>, drainMs = 0): Effect.Effect<void> {
    return Effect.withFiber((fiber) => {
        const owned = currentOwnedWorker(fiber.context)
        const matches = owned !== undefined && matchesHost(host, owned)
        const fallbackCollector = matches
            ? undefined
            : ([...host.messageCollectors].find((entry) => entry.owns(fiber.id)) ??
              [...host.reactionCollectors].find((entry) => entry.owns(fiber.id)))
        if (
            matches ||
            fallbackCollector !== undefined ||
            host.events.ownsHandler(fiber.id) ||
            ownsReadinessFiber(host.events.callbackRuns, fiber.id) ||
            host.failures.owns(fiber.id) ||
            host.tasks.owns(fiber.id)
        ) {
            // A native handler or descendant fiber cannot join its own cleanup: The client scope owns shutdown and
            // interrupts this caller directly so uninterruptible finalizers never deadlock and an active drain never
            // waits for this caller. Non-collector callbacks mark themselves closing before the fork so draining
            // shutdown still records cleanup defects, while collectors fail with ClientClosedError after the fork so
            // interruption never skips the fork or misclassifies shutdown as a collector handler failure
            return Effect.uninterruptible(
                Effect.sync(() => {
                    if (matches && owned.kind !== "collector") owned.onSelfShutdown()
                }).pipe(
                    Effect.andThen(
                        Effect.forkIn(performClientShutdown(host, drainMs), host.scope, {
                            startImmediately: drainMs === 0,
                        }).pipe(
                            Effect.updateContext((current: Context.Context<never>) =>
                                omitRejectionScope(omitOwnedWorker(current)),
                            ),
                        ),
                    ),
                    Effect.tap(() =>
                        Effect.sync(() => {
                            if (matches && owned.kind === "collector") owned.onSelfShutdown()
                            else fallbackCollector?.fail(new ClientClosedError())
                            if (matches && owned.fiber.id !== fiber.id) owned.fiber.interruptUnsafe()
                        }),
                    ),
                ),
            ).pipe(Effect.andThen(Effect.interrupt))
        }
        return performClientShutdown(host, drainMs)
    })
}

/** Run the client until permanent closure or interruption, shutting down on exit */
export function runClient<M extends MessageCore>(host: LifecycleHost<M>): Effect.Effect<void, ConnectError> {
    const { state } = host
    return Effect.uninterruptibleMask((restore) =>
        Effect.suspend(() => {
            if (state.lifecycle.kind !== "open") return Effect.fail(new ClientClosedError())
            if (state.lifecycle.managed || state.lifecycle.state !== "Disconnected")
                return Effect.fail(new ClientBusyError())
            state.lifecycle.managed = true
            return restore(startClientWorker(host).pipe(Effect.andThen(Deferred.await(state.terminal)))).pipe(
                Effect.ensuring(shutdownClient(host)),
            )
        }),
    )
}
