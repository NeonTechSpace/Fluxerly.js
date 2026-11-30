/**
 * Event middleware adaptation, chain execution and invocation outcome tracking shared with command routing.
 * Invariant: Middleware wraps on handler invocations only, with the list registered when an invocation starts, and every
 * failure inside the chain is reported where it occurs, so middleware cannot hide a handler failure.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import * as Cause from "effect/Cause"
import type * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import { ConfigurationError } from "#sdk/errors"
import type { EventContext, EventInvocation, EventMap, EventName } from "#sdk/events"
import type { MessageCore } from "#sdk/messages"
import { throwIfErr } from "../failures.js"
import { metrics } from "../metrics.js"
import { fiberRejectionScope, inRejectionScope, type RejectionScope } from "../rejection-scope.js"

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

/**
 * Adapt default-API middleware. Its next promise runs the rest of the chain with the invocation's services and signal,
 * and resolves once that finishes, even after a reported failure or interruption
 */
export function defaultMiddleware(
    middleware: (invocation: EventInvocation<MessageCore>, next: () => Promise<void>, signal: AbortSignal) => unknown,
): InternalMiddleware {
    return (invocation, next) =>
        Effect.flatMap(Effect.context<never>(), (services) =>
            // @effect-diagnostics-next-line unknownInEffectCatch:off
            Effect.tryPromise({
                try: (signal) =>
                    new Promise<unknown>((resolve) => {
                        const runNext = () =>
                            Effect.runPromiseExitWith(services)(next, { signal }).then(() => undefined)
                        // The middleware's operations belong to its invocation, as the handler's do
                        resolve(
                            inRejectionScope(fiberRejectionScope(services), () =>
                                middleware(invocation, runNext, signal),
                            ),
                        )
                    }).then(throwIfErr),
                // Keep the thrown or rejected value itself for the failure report
                catch: (error) => error,
            }),
        )
}

/**
 * Adapt native middleware to run with the services captured at registration, while its next Effect runs the rest of
 * the chain with the handler's own services
 */
export function nativeMiddleware(
    middleware: (
        invocation: EventInvocation<MessageCore>,
        next: Effect.Effect<void>,
    ) => Effect.Effect<unknown, unknown, never>,
    services: Context.Context<never>,
): InternalMiddleware {
    return (invocation, next) =>
        Effect.flatMap(Effect.context<never>(), (outer) =>
            Effect.suspend(() =>
                middleware(
                    invocation,
                    Effect.updateContext(next, () => outer),
                ),
            ).pipe(Effect.provideContext(services)),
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
                    // A middleware that started next without awaiting it still holds this handler slot until the chain ends
                    return started ? Deferred.await(started).pipe(Effect.andThen(exit)) : exit
                }),
            )
        })
    }
    return step(0)
}
