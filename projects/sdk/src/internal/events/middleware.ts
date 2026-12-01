/**
 * Event middleware adaptation, chain execution and invocation outcome tracking shared with command routing.
 * Invariant: Middleware wraps on handler invocations only, with the list registered when an invocation starts, and every
 * failure inside the chain is reported where it occurs, so middleware cannot hide a handler failure.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Scope from "effect/Scope"
import { ConfigurationError } from "#sdk/errors"
import type { EventContext, EventInvocation, EventMap, EventName } from "#sdk/events"
import type { MessageCore } from "#sdk/messages"
import { omitOwnedWorker } from "../client/ownership.js"
import { throwIfErr } from "../failures.js"
import { metrics } from "../metrics.js"
import { fiberRejectionScope, inRejectionScope, omitRejectionScope, type RejectionScope } from "../rejection-scope.js"

/** Mutable facts shared by the event worker and a command router that handles this invocation */
export interface InvocationOutcome {
    command: string | undefined
    failure: Cause.Cause<unknown> | undefined
}

// Rejection scopes already cross both the native fiber and default Promise boundaries of one invocation
export const invocationOutcomes = new WeakMap<RejectionScope, InvocationOutcome>()

/** Select the canonical command name once a router matches, before its guards and middleware run */
export function identifyCommand(name: string): Effect.Effect<void> {
    return Effect.withFiber((fiber) => {
        const scope = fiberRejectionScope(fiber.context)
        const outcome = scope === undefined ? undefined : invocationOutcomes.get(scope)
        if (outcome) outcome.command = name
        return Effect.void
    })
}

/** Keep a reported command failure visible to the enclosing handler observation, even when dispatch recovers */
export function recordCommandFailure(
    name: string | undefined,
    cause: Cause.Cause<unknown>,
    context: Context.Context<never>,
): void {
    const scope = fiberRejectionScope(context)
    const outcome = scope === undefined ? undefined : invocationOutcomes.get(scope)
    if (outcome) outcome.failure ??= cause
    metrics.handlerFailure(name ?? "messageCreate", context)
}

/**
 * One registered event middleware in its Effect form. Each entry point adapts its public middleware to this shape,
 * and next never fails: Failures after it are reported where they occur
 */
export type InternalMiddleware = (
    invocation: EventInvocation<MessageCore>,
    next: Effect.Effect<void>,
) => Effect.Effect<unknown, unknown>

function dieCause(exit: Exit.Exit<unknown, unknown>): Cause.Cause<never> {
    if (Exit.isSuccess(exit)) return Cause.empty
    return Cause.fromReasons<never>(exit.cause.reasons.filter((reason) => reason._tag === "Die"))
}

/**
 * Adapt default-API middleware. Its next promise runs the rest of the chain on a fiber tracked by the invocation scope
 * with an explicit AbortController, resolving once that finishes even after a reported failure or interruption while
 * forwarding downstream cleanup defects into the invocation cause
 */
export function defaultMiddleware(
    middleware: (invocation: EventInvocation<MessageCore>, next: () => Promise<void>, signal: AbortSignal) => unknown,
): InternalMiddleware {
    const run = (
        invocation: EventInvocation<MessageCore>,
        next: Effect.Effect<void>,
        services: Context.Context<never>,
        scope: Scope.Scope,
    ): Effect.Effect<unknown, unknown> =>
        Effect.gen(function* () {
            const controller = new AbortController()
            let nextFiber: Fiber.Fiber<void, never> | undefined
            let nextPromise: Promise<void> | undefined
            let middlewareDone = false
            yield* Scope.addFinalizerExit(scope, (exit) =>
                Effect.suspend(() => {
                    const interrupted = Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)
                    if (interrupted) controller.abort()
                    const active = nextFiber
                    if (active === undefined) return Effect.void
                    const finish = interrupted
                        ? Fiber.interrupt(active).pipe(Effect.andThen(Fiber.await(active)))
                        : Fiber.await(active)
                    return finish.pipe(
                        Effect.flatMap((nextExit) => {
                            const dies = dieCause(nextExit)
                            return dies.reasons.length ? Effect.failCause(dies) : Effect.void
                        }),
                    )
                }),
            )
            const runNext = (): Promise<void> => {
                if (controller.signal.aborted) return Promise.resolve()
                if (middlewareDone) return Effect.runPromiseExitWith(services)(next).then(() => undefined)
                if (nextPromise !== undefined) return nextPromise
                const deferred = Promise.withResolvers<void>()
                nextPromise = deferred.promise
                // Run downstream work inside its own scope so closing the invocation interrupts it before its finalizers run
                const running = (nextFiber = Effect.runForkWith(services)(Effect.scoped(next)))
                running.addObserver(() => deferred.resolve())
                return nextPromise
            }
            // @effect-diagnostics-next-line unknownInEffectCatch:off
            return yield* Effect.tryPromise({
                try: () =>
                    new Promise<unknown>((resolve) => {
                        // The middleware's operations belong to its invocation, as the handler's do
                        resolve(
                            inRejectionScope(fiberRejectionScope(services), () =>
                                middleware(invocation, runNext, controller.signal),
                            ),
                        )
                    }).then(throwIfErr),
                // Keep the thrown or rejected value itself for the failure report
                catch: (error) => error,
            }).pipe(
                Effect.ensuring(
                    Effect.sync(() => {
                        middlewareDone = true
                    }),
                ),
            )
        })
    return (invocation, next) =>
        Effect.flatMap(Effect.context<never>(), (services) => {
            const scope = Context.getOrUndefined(services, Scope.Scope)
            return scope === undefined
                ? Effect.scopedWith((stageScope) =>
                      Effect.flatMap(Effect.context<never>(), (scoped) => run(invocation, next, scoped, stageScope)),
                  )
                : run(invocation, next, services, scope)
        })
}

/**
 * Adapt native middleware to run with the services captured at registration, while preserving the live invocation's
 * Scope, owned-worker identity and rejection scope, and running next with the handler's own services
 */
export function nativeMiddleware(
    middleware: (
        invocation: EventInvocation<MessageCore>,
        next: Effect.Effect<void>,
    ) => Effect.Effect<unknown, unknown, never>,
    services: Context.Context<never>,
): InternalMiddleware {
    const preserved = omitRejectionScope(omitOwnedWorker(Context.omit(Scope.Scope)(services)))
    return (invocation, next) =>
        Effect.flatMap(Effect.context<never>(), (outer) =>
            Effect.suspend(() =>
                middleware(
                    invocation,
                    Effect.updateContext(next, () => outer),
                ),
            ).pipe(Effect.provideContext(preserved)),
        )
}

/** Run the middleware chain registered when an invocation starts, first registered outermost, around the handler */
export function invokeWithMiddleware<K extends EventName, M extends MessageCore, R>(options: {
    readonly chain: readonly InternalMiddleware[]
    readonly sourceId: string
    readonly deliveryEvent: K
    readonly message: EventMap<M>[K]
    readonly context: EventContext<K, M>
    readonly outcome: InvocationOutcome
    readonly deliver: (
        event: K,
        message: EventMap<M>[K],
        context: EventContext<K, M>,
    ) => Effect.Effect<unknown, unknown, R>
    readonly failed: (
        outcome: InvocationOutcome,
        cause: Cause.Cause<unknown>,
        deliveryEvent: EventName,
        message: EventMap<M>[K],
    ) => Effect.Effect<void>
}): Effect.Effect<unknown, unknown, R> {
    const { chain, sourceId, deliveryEvent, message, context, outcome, deliver, failed } = options
    if (chain.length === 0) return deliver(deliveryEvent, message, context)
    const reported = (effect: Effect.Effect<unknown, unknown, R>) =>
        effect.pipe(
            Effect.asVoid,
            Effect.catchCause((cause) =>
                Cause.hasInterrupts(cause)
                    ? Effect.failCause(
                          Cause.fromReasons<never>(cause.reasons.filter((reason) => reason._tag !== "Fail") as never),
                      )
                    : failed(outcome, cause, deliveryEvent, message),
            ),
        )
    const invocation = Object.freeze({
        event: deliveryEvent,
        payload: message,
        context,
        subscriptionId: sourceId,
    }) as EventInvocation<MessageCore>
    const step = (index: number): Effect.Effect<unknown, unknown, R> => {
        if (index === chain.length) return Effect.suspend(() => deliver(deliveryEvent, message, context))
        return Effect.suspend(() => {
            let started: Deferred.Deferred<void> | undefined
            let finished = false
            const next: Effect.Effect<void, never, R> = Effect.suspend(() => {
                if (finished)
                    return failed(
                        outcome,
                        Cause.fail(
                            new ConfigurationError(
                                "next",
                                "Event middleware called next after it finished, so the rest of the chain did not run",
                                { hint: "Return or await the result of next inside the middleware" },
                            ),
                        ),
                        deliveryEvent,
                        message,
                    )
                // A repeated call observes the same run instead of invoking the handler again
                if (started) return Deferred.await(started)
                const done = (started = Deferred.makeUnsafe<void>())
                return reported(step(index + 1)).pipe(
                    Effect.ensuring(Effect.sync(() => Deferred.doneUnsafe(done, Effect.void))),
                )
            })
            return Effect.exit(Effect.suspend(() => chain[index]!(invocation, next as Effect.Effect<void>))).pipe(
                Effect.flatMap((exit) => {
                    finished = true
                    if (Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)) return exit
                    // A middleware that started next without awaiting it still holds this handler slot until the chain ends
                    return started ? Deferred.await(started).pipe(Effect.andThen(exit)) : exit
                }),
                Effect.ensuring(
                    Effect.sync(() => {
                        finished = true
                    }),
                ),
            )
        })
    }
    return Effect.flatMap(Effect.context<never>(), (services) =>
        Context.getOrUndefined(services, Scope.Scope) === undefined ? Effect.scoped(step(0)) : step(0),
    )
}
