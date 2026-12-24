/**
 * Managed event subscription worker loop: Concurrency slots, partition scheduling, partitionReady lifecycle, failure
 * reporting, observations and cooperative scoped cleanup.
 * Invariant: A partitioned handler starts events in receive order per key and runs at most one invocation per key, a
 * partitionReady hook runs outside the queue scan and the handler slots while holding its key's events until it settles,
 * and every handler or middleware failure is reported without ending the subscription.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import type * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import type * as Fiber from "effect/Fiber"
import type * as Scope from "effect/Scope"
import { ConfigurationError } from "#sdk/errors"
import type { EventContext, EventMap, EventName } from "#sdk/events"
import type { MessageCore } from "#sdk/messages"
import { nowMs } from "../clock.js"
import { omitOwnedWorker, withOwnedWorker } from "../client/ownership.js"
import {
    logHandlerReport,
    makeReport,
    messageReference,
    primaryError,
    standaloneHookQueue,
    type FailureReporter,
    type HookQueue,
    type InternalReport,
} from "../failures.js"
import type { ClientLogger } from "../logging.js"
import { maskText } from "../masking.js"
import { metrics } from "../metrics.js"
import { emitObservation, failureFacts, observing } from "../observer.js"
import { omitRejectionScope, RejectionScope, withRejectionScope, type CallbackRuns } from "../rejection-scope.js"
import {
    invocationOutcomes,
    invokeWithMiddleware,
    type InternalMiddleware,
    type InvocationOutcome,
} from "./middleware.js"
import { eventContext, type Delivery, type PartitionReady } from "./options.js"
import type { EventSource } from "./source.js"

/** What a managed subscription worker needs from its owning EventBus */
export interface ManagedBusHost {
    readonly logging: (() => ClientLogger) | undefined
    readonly failures: (() => FailureReporter) | undefined
    readonly callbackRuns: CallbackRuns
    readonly middleware: () => readonly InternalMiddleware[]
    readonly addHandlerFiber: (fiberId: number) => void
    readonly deleteHandlerFiber: (fiberId: number) => void
    readonly invocationStarted: () => void
    readonly invocationFinished: () => void
    readonly signalProgress: () => void
}

/** Registration settings for one managed handler worker */
export interface ManagedSubscription<K extends EventName, M extends MessageCore, E, R, E2, R2> {
    readonly deliver: (event: K, message: EventMap<M>[K], context: EventContext<K, M>) => Effect.Effect<unknown, E, R>
    readonly onError?: ((report: InternalReport) => Effect.Effect<unknown, E2, R2>) | undefined
    readonly scope: Scope.Scope
    readonly command?: string | undefined
    readonly partitionReady?: PartitionReady<E2, R2> | undefined
    readonly reports?: HookQueue | undefined
}

/**
 * One readiness attempt per key with queued or running work. The entry is the attempt's token: A completion whose entry
 * is no longer the key's current one is ignored. A key's events leave the queue only by starting, which needs a ready
 * key, or by this attempt's failure, and an arriving event never evicts the last waiting event of another key, so a key
 * with a pending attempt always keeps one
 */
interface Readiness {
    ready: boolean
    started: boolean
}

/** Running partitionReady fibers per EventBus, keyed by its CallbackRuns so shutdown never joins them */
const readinessFibers = new WeakMap<CallbackRuns, Set<number>>()

function safeStringProperty(target: Error, key: "name" | "message" | "stack"): string | undefined {
    try {
        const value: unknown = target[key]
        return typeof value === "string" ? value : undefined
    } catch {
        // allow-silent: Hostile Error getters on handler failures never throw during span error reporting
        return undefined
    }
}

function readReportedSpanFields(cause: Cause.Cause<unknown>): {
    readonly name: string
    readonly message: string
    readonly stack: string | undefined
} {
    let primary: unknown
    try {
        primary = primaryError(cause)
    } catch {
        // allow-silent: Hostile failure values fall back to default span error metadata without throwing
        return { name: "Error", message: "Event handler failed", stack: undefined }
    }
    if (typeof primary === "string") return { name: "Error", message: primary, stack: undefined }
    let isError = false
    try {
        isError = primary instanceof Error
    } catch {
        // allow-silent: Hostile Symbol.hasInstance traps fall back to default span error metadata
        isError = false
    }
    if (!isError) return { name: "Error", message: "Event handler failed", stack: undefined }
    const error = primary as Error
    return {
        name: safeStringProperty(error, "name") ?? "Error",
        message: safeStringProperty(error, "message") ?? "Event handler failed",
        stack: safeStringProperty(error, "stack"),
    }
}

/**
 * Internal sentinel failing the event span for an already-reported failure so OpenTelemetry marks the span as Error
 * with masked error details, then caught immediately outside withSpan with zero double-reporting
 */
class ReportedSpanFailure extends Error {
    readonly _tag = "ReportedSpanFailure"
    constructor(cause: Cause.Cause<unknown>, secrets: readonly string[] = []) {
        const fields = readReportedSpanFields(cause)
        super(maskText(fields.message, secrets))
        this.name = maskText(fields.name, secrets)
        if (fields.stack !== undefined) this.stack = maskText(fields.stack, secrets)
    }
}

function addReadinessFiber(runs: CallbackRuns, fiberId: number) {
    let fibers = readinessFibers.get(runs)
    if (!fibers) readinessFibers.set(runs, (fibers = new Set()))
    fibers.add(fiberId)
}

function deleteReadinessFiber(runs: CallbackRuns, fiberId: number) {
    const fibers = readinessFibers.get(runs)
    if (!fibers) return
    fibers.delete(fiberId)
    if (fibers.size === 0) readinessFibers.delete(runs)
}

/** Whether fiberId runs a partitionReady hook owned by the EventBus with the given CallbackRuns */
export function ownsReadinessFiber(runs: CallbackRuns, fiberId: number): boolean {
    return readinessFibers.get(runs)?.has(fiberId) === true
}

/** Attach the managed worker loop, middleware, failure reporting and partition scheduling to an opened source */
export function runManagedSubscription<K extends EventName, M extends MessageCore, E, R, E2, R2>(
    host: ManagedBusHost,
    source: EventSource<EventMap<M>[K]>,
    subscription: ManagedSubscription<K, M, E, R, E2, R2>,
): Effect.Effect<EventSource<EventMap<M>[K]>, never, R | R2> {
    const { deliver, onError, scope, command, partitionReady, reports } = subscription
    return Effect.gen(function* () {
        // A registration after shutdown began gets an already-closed subscription with no worker or hook queue
        if (!source.active) return source
        // The subscription's own hook gets a bounded queue with one worker in the registration context, so
        // reporting only enqueues: Hooks run one at a time in order and never hold a handler slot or shutdown.
        // A caller that already owns such a queue, the command router, passes it as reports, so the
        // subscription's reports and the caller's own enter that one queue in arrival order
        let hooks: HookQueue | undefined
        const context =
            onError !== undefined || partitionReady !== undefined
                ? omitRejectionScope(omitOwnedWorker((yield* Effect.context<R2>()) as Context.Context<never>))
                : undefined
        if (reports !== undefined) hooks = reports
        else if (onError !== undefined) {
            const hook = onError as (report: InternalReport) => Effect.Effect<unknown, unknown>
            const failures = host.failures?.()
            hooks = failures
                ? failures.subscriptionQueue(hook, context!)
                : standaloneHookQueue(() => host.logging?.(), hook, context!)
        }
        const report = (
            kind: "handler" | "overflow",
            cause: Cause.Cause<unknown>,
            deliveryEvent: EventName,
            message?: unknown,
        ) =>
            Effect.withFiber((fiber) => {
                const logger = host.logging?.()
                try {
                    const internal = makeReport(
                        {
                            kind,
                            cause,
                            event: deliveryEvent,
                            command,
                            subscriptionId: source.id,
                            message: messageReference(message),
                        },
                        logger?.secrets,
                    )
                    if (kind === "handler") metrics.handlerFailure(command ?? deliveryEvent, fiber.context)
                    if (hooks) {
                        if (kind === "handler") logger?.count("handlerFailures")
                        hooks.offer(internal)
                        return Effect.void
                    }
                    const failures = host.failures?.()
                    if (failures) failures.report(internal, fiber.context)
                    else if (logger) logHandlerReport(logger, internal, fiber.context)
                } catch (fault) {
                    // Reporting never alters handler scheduling or subscription lifetime
                    logger?.outputFailure(fault)
                }
                return Effect.void
            })
        // Failures after a middleware's next are reported where they occur, so next itself never fails and a
        // middleware cannot hide a handler failure. Interruption still ends the whole invocation. The outcome
        // records the first reported failure of one invocation for its handler observation
        const failed = (
            outcome: InvocationOutcome,
            cause: Cause.Cause<unknown>,
            deliveryEvent: EventName,
            message: EventMap<M>[K],
        ): Effect.Effect<void> => {
            // The handler stopped because its own client is shutting down, as if the shutdown had interrupted it
            if (host.failures?.().endedByShutdown(cause)) return Effect.interrupt
            outcome.failure ??= cause
            return report("handler", cause, deliveryEvent, message)
        }
        /** Report one finished invocation to the application observer */
        const observeInvocation = (observation: {
            readonly deliveryEvent: EventName
            readonly exit: Exit.Exit<unknown, unknown>
            readonly outcome: InvocationOutcome
            readonly context: EventContext
            readonly startedAt: number
        }) => {
            const { deliveryEvent, exit, outcome, context: deliveryContext, startedAt } = observation
            const logger = host.logging?.()
            const cancelled = Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)
            const failure = cancelled ? undefined : outcome.failure
            emitObservation(logger, {
                type: "handler",
                event: deliveryEvent,
                ...(outcome.command === undefined ? {} : { command: outcome.command }),
                subscriptionId: source.id,
                shardId: deliveryContext.shardId,
                durationMs: performance.now() - startedAt,
                outcome: cancelled ? "cancelled" : failure ? "failure" : "success",
                ...(failure ? failureFacts(primaryError(failure), logger?.secrets ?? []) : {}),
            })
        }
        /** Fibers of the running handlers */
        const invocations = new Set<Fiber.Fiber<void>>()
        let active = 0
        let capacity = Deferred.makeUnsafe<void>()
        // Replace the latch before releasing it. Completion resumes the waiting loop synchronously, and a loop
        // that found the completed latch again would spin
        const wake = () => {
            const released = capacity
            capacity = Deferred.makeUnsafe<void>()
            Deferred.doneUnsafe(released, Effect.void)
        }
        const partition = source.limits.partition
        /** Partition keys with a running invocation, so later events of the same key wait their turn */
        const busyKeys = new Set<string>()
        /** Aborts when the subscription stops, which includes a draining shutdown giving up, for partitionReady hooks */
        const closing = new AbortController()
        const readiness = partitionReady === undefined ? undefined : new Map<string, Readiness>()
        /** Keys with an attempt that has not started its hook yet, started by the loop outside the queue scan */
        const unstarted: string[] = []
        const track = (key: string) => {
            if (readiness === undefined || readiness.has(key)) return
            readiness.set(key, { ready: false, started: false })
            unstarted.push(key)
        }
        /** Forget a ready key that has no waiting or running events, so the map holds only keys with queued or running work */
        const forgetIdle = (key: string) => {
            if (readiness?.get(key)?.ready && !busyKeys.has(key) && source.waitingFor(key) === 0) readiness.delete(key)
        }
        /** Whether this key may start: Not running and, with a hook, ready */
        const isReady = (key: string) => readiness === undefined || readiness.get(key)?.ready === true
        /** Free a slot's key, and the key's readiness when that left it idle */
        const finished = (fiberId: number, key: string | undefined) => {
            host.deleteHandlerFiber(fiberId)
            active--
            if (key !== undefined) {
                busyKeys.delete(key)
                forgetIdle(key)
            }
            host.invocationFinished()
            wake()
        }
        // An event whose key is running or not ready waits, while a later event of another key can start before it
        const eligible = (delivery: Delivery<EventMap<M>[K]>) => {
            const key = delivery.key
            return typeof key !== "string" || (!busyKeys.has(key) && isReady(key))
        }
        const worker = (delivery: Delivery<EventMap<M>[K]>) =>
            Effect.withFiber((fiber) => {
                const { message } = delivery
                const deliveryEvent = delivery.event as K
                const deliveryContext = eventContext<K, M>(delivery)
                const outcome: InvocationOutcome = { command, failure: undefined }
                const startedAt = observing(host.logging?.()) ? performance.now() : undefined
                // Rejection records of this invocation wait for its outcome, so a failure is logged once
                const rejections = new RejectionScope()
                invocationOutcomes.set(rejections, outcome)
                let untrack: (() => void) | undefined
                let closingForShutdown = false
                const invocation = Effect.gen(function* () {
                    host.addHandlerFiber(fiber.id)
                    untrack = host.callbackRuns.track(rejections)
                    yield* withOwnedWorker(
                        Effect.scoped(
                            Effect.gen(function* () {
                                const hungMs = source.limits.hungHandlerMs
                                if (hungMs !== undefined) {
                                    const clock = host.logging?.()?.clock ?? (yield* Clock.Clock)
                                    const hungStartedAt = nowMs(clock)
                                    yield* Effect.sleep(hungMs).pipe(
                                        Effect.provideService(Clock.Clock, clock),
                                        Effect.andThen(
                                            Effect.sync(() => {
                                                const elapsedMs = Math.max(
                                                    hungMs,
                                                    Math.round(nowMs(clock) - hungStartedAt),
                                                )
                                                const activeCommand = outcome.command ?? command
                                                host.logging?.()?.log(
                                                    {
                                                        level: "warn",
                                                        category: "events",
                                                        code: "events.handlerHung",
                                                        message:
                                                            activeCommand === undefined
                                                                ? `Handler for ${deliveryEvent} on ${source.id} has been running for ${elapsedMs} ms without completing`
                                                                : `Command handler for ${activeCommand} on ${source.id} has been running for ${elapsedMs} ms without completing`,
                                                        event: deliveryEvent,
                                                        ...(activeCommand === undefined
                                                            ? {}
                                                            : { command: activeCommand }),
                                                        subscriptionId: source.id,
                                                        shardId: deliveryContext.shardId,
                                                        durationMs: elapsedMs,
                                                        fields: {
                                                            event: deliveryEvent,
                                                            subscriptionId: source.id,
                                                            elapsedMs,
                                                            shardId: deliveryContext.shardId,
                                                        },
                                                    },
                                                    fiber.context,
                                                )
                                            }),
                                        ),
                                        Effect.forkScoped({ startImmediately: true }),
                                    )
                                }
                            }).pipe(
                                Effect.andThen(
                                    Effect.suspend(() =>
                                        invokeWithMiddleware({
                                            chain: host.middleware(),
                                            sourceId: source.id,
                                            deliveryEvent,
                                            message,
                                            context: deliveryContext,
                                            outcome,
                                            deliver,
                                            failed,
                                        }),
                                    ),
                                ),
                            ),
                        ),
                        {
                            kind: "handler",
                            owner: host.callbackRuns,
                            fiber,
                            onSelfShutdown: () => {
                                closingForShutdown = true
                            },
                        },
                    ).pipe(
                        Effect.catchCause((cause) => {
                            if (closingForShutdown || Cause.hasInterrupts(cause)) return Effect.failCause(cause)
                            return failed(outcome, cause, deliveryEvent, message).pipe(
                                Effect.andThen(Effect.fail(new ReportedSpanFailure(cause, host.logging?.()?.secrets))),
                            )
                        }),
                        Effect.andThen(
                            Effect.suspend(() =>
                                outcome.failure !== undefined && !closingForShutdown
                                    ? Effect.fail(new ReportedSpanFailure(outcome.failure, host.logging?.()?.secrets))
                                    : Effect.void,
                            ),
                        ),
                        Effect.withSpan(
                            command === undefined ? "fluxerly.event.handle" : "fluxerly.command.execute",
                            {
                                attributes: {
                                    "fluxerly.event": deliveryEvent,
                                    "fluxerly.subscription": source.id,
                                    ...(command === undefined ? {} : { "fluxerly.command": command }),
                                },
                            },
                            // The SDK-internal call site gives applications nothing, and capturing it costs every invocation
                            { captureStackTrace: false },
                        ),
                        Effect.catchIf(
                            (error): error is ReportedSpanFailure => error instanceof ReportedSpanFailure,
                            () => Effect.void,
                        ),
                        Effect.onExit((exit) =>
                            Effect.sync(() => {
                                source.recordCleanup(exit, closingForShutdown)
                            }),
                        ),
                        Effect.catchCause((cause) => {
                            if (closingForShutdown || Cause.hasInterrupts(cause))
                                return Effect.failCause(
                                    Cause.fromReasons(cause.reasons.filter((reason) => reason._tag !== "Fail")),
                                )
                            return failed(outcome, cause, deliveryEvent, message)
                        }),
                    )
                })
                return withRejectionScope(invocation, rejections).pipe(
                    Effect.ensuring(
                        Effect.sync(() => {
                            untrack?.()
                            rejections.end()
                        }),
                    ),
                    Effect.onExit((exit) =>
                        Effect.sync(() => {
                            invocationOutcomes.delete(rejections)
                            if (startedAt !== undefined)
                                observeInvocation({
                                    deliveryEvent,
                                    exit,
                                    outcome,
                                    context: deliveryContext,
                                    startedAt,
                                })
                        }),
                    ),
                )
            })
        /**
         * Run the hook of one attempt. A hook that completes at once marks the key ready before the next scan.
         * A failed attempt reports each waiting event of the key as a failure of its handler and forgets the key.
         * A defect in the cleanup of an interrupted hook joins the subscription's outcome, like a handler's
         */
        const settle = (key: string, entry: Readiness) =>
            Effect.withFiber((fiber) =>
                Effect.uninterruptibleMask((restore) => {
                    addReadinessFiber(host.callbackRuns, fiber.id)
                    let closingForShutdown = false
                    const work = withOwnedWorker(
                        Effect.scoped(
                            Effect.suspend((): Effect.Effect<unknown, unknown> => {
                                const result = (partitionReady as PartitionReady<unknown>)(key, closing.signal)
                                return Effect.isEffect(result)
                                    ? result
                                    : Effect.fail(
                                          new ConfigurationError(
                                              "partitionReady",
                                              'The option "partitionReady" must return an Effect',
                                          ),
                                      )
                            }),
                        ),
                        {
                            kind: "readiness",
                            owner: host.callbackRuns,
                            fiber,
                            onSelfShutdown: () => {
                                closingForShutdown = true
                            },
                        },
                    ).pipe(Effect.provideContext(context!))
                    return Effect.exit(restore(work)).pipe(
                        Effect.flatMap((exit) => {
                            source.recordCleanup(exit, closingForShutdown)
                            if (!source.active || readiness!.get(key) !== entry) return Effect.void
                            if (Exit.isSuccess(exit)) {
                                entry.ready = true
                                forgetIdle(key)
                                wake()
                                return Effect.void
                            }
                            readiness!.delete(key)
                            const held = source.takeKey(key)
                            const notify = Effect.sync(() => {
                                host.signalProgress()
                                wake()
                            })
                            if (closingForShutdown) {
                                if (held.length) source.recordDiscarded(held, "clientClosed")
                                return notify
                            }
                            if (Cause.hasInterrupts(exit.cause)) return notify
                            return Effect.forEach(
                                held,
                                (item) => report("handler", exit.cause, item.event, item.message),
                                { discard: true },
                            ).pipe(Effect.andThen(notify))
                        }),
                        Effect.ensuring(Effect.sync(() => deleteReadinessFiber(host.callbackRuns, fiber.id))),
                    )
                }),
            )
        /** Start the hook of every key that has none yet, including keys that a hook admits while it runs */
        const startReadiness = () =>
            Effect.gen(function* () {
                while (unstarted.length) {
                    for (const key of unstarted.splice(0)) {
                        const entry = readiness?.get(key)
                        if (!entry || entry.started) continue
                        entry.started = true
                        // Scope-bound, so a stopping subscription interrupts every running hook
                        yield* Effect.forkScoped(settle(key, entry), { startImmediately: true })
                    }
                }
            })
        // Allocate work only for received messages, not one idle fiber for every configured concurrency slot
        const program = Effect.scoped(
            Effect.gen(function* () {
                if (partition !== undefined) {
                    source.onArrival((key) => {
                        if (key !== undefined) track(key)
                        wake()
                    })
                    // Events that arrived before this loop started
                    for (const key of source.waitingKeys()) track(key)
                }
                while (source.active) {
                    if (readiness) yield* startReadiness()
                    if (active >= source.limits.concurrency) {
                        const latch = capacity
                        // A hook may have admitted a key while the loop yielded, and its wake-up is already spent
                        if (unstarted.length) continue
                        yield* Deferred.await(latch)
                        continue
                    }
                    let delivery: Delivery<EventMap<M>[K]> | null | undefined
                    let key: string | undefined
                    if (partition === undefined) {
                        delivery = yield* source.takeDelivery()
                        if (delivery === null || !source.active) return
                    } else {
                        // Nothing can arrive or finish between this scan and the wait, so no wake-up is missed
                        const latch = capacity
                        if (unstarted.length) continue
                        delivery = source.takeFirst(eligible)
                        if (delivery === undefined) {
                            yield* Deferred.await(latch)
                            continue
                        }
                        const selected = delivery.key ?? ""
                        if (typeof selected !== "string") {
                            // The handler cannot run without a key, so the failure is reported in its place
                            yield* report("handler", Cause.fail(selected.failure), delivery.event, delivery.message)
                            host.signalProgress()
                            continue
                        }
                        key = selected
                    }
                    const selectedDelivery = delivery
                    const selectedKey = key
                    yield* Effect.uninterruptible(
                        Effect.gen(function* () {
                            if (selectedKey !== undefined) busyKeys.add(selectedKey)
                            active++
                            host.invocationStarted()
                            const invocation = yield* Effect.forkScoped(
                                Effect.interruptible(
                                    worker(selectedDelivery).pipe(
                                        // allow-silent: The worker reports handler failures itself, so only interruption reaches this point
                                        Effect.catchCause(() => Effect.void),
                                    ),
                                ),
                            )
                            invocations.add(invocation)
                            invocation.addObserver(() => {
                                invocations.delete(invocation)
                                finished(invocation.id, selectedKey)
                            })
                        }),
                    )
                }
            }).pipe(
                Effect.onExit(() =>
                    Effect.sync(() => {
                        source.stop()
                        closing.abort()
                    }),
                ),
            ),
        ).pipe(
            Effect.interruptible,
            Effect.onExit((exit) =>
                Effect.gen(function* () {
                    source.stop()
                    if (source.failure)
                        yield* report("overflow", Cause.fail(source.failure), source.overflowEvent ?? source.meta.event)
                    source.finish(exit)
                }),
            ),
            // allow-silent: The source.finish call retains the subscription outcome for waitForClose
            Effect.catchCause(() => Effect.void),
        )
        // Effect 4.0.6 and later never start work forked into a closed scope, so close the subscription here
        if (scope.state._tag === "Closed") {
            source.stop()
            source.finish(Exit.interrupt())
            return source
        }
        // Effect.forkIn retains the registration caller's services while dropping any live handler worker/rejection state
        // Install closure before enabling interruption, including cancellation before the first fiber turn
        const fiber = yield* Effect.forkIn(program, scope, { uninterruptible: true }).pipe(
            Effect.updateContext(
                (current: Context.Context<R | R2>) =>
                    omitRejectionScope(omitOwnedWorker(current as Context.Context<never>)) as Context.Context<R | R2>,
            ),
        )
        source.manage(() => {
            fiber.interruptUnsafe()
            // The scope interrupts its handlers one after another, waiting for each cleanup. Without this, a handler whose
            // turn has not come would still see the closed client fail what it waits for and report that as its own failure
            for (const invocation of invocations) invocation.interruptUnsafe()
        })
        return source
    })
}
