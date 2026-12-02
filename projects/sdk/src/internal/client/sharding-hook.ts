/**
 * Adapter executing Effect-native or Promise-based sharding hooks (IdentifyCoordinator and SessionStore).
 * Invariant: Each hook invocation runs at most once per call. When the hook returns an Effect, it executes directly in
 * the active fiber with captured client creation services overriding the calling fiber's services while preserving the
 * active fiber's Clock and per-invocation Scope, and aborts its signal on interruption. When it returns a Promise or
 * plain value, it bridges through Effect.tryPromise with AbortSignal forwarding.
 * Implements [SDK contracts: Connection and recovery](/docs/SDK-CONTRACTS.md#connection-and-recovery)
 */
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Scope from "effect/Scope"

/**
 * Execute one sharding coordinator or session-store hook that may return either an Effect or a Promise.
 * Synchronous throws become typed failures matching rejected Promises
 */
export function runShardingHook<A>(
    invoke: (signal: AbortSignal) => unknown,
    creationContext?: Context.Context<never>,
): Effect.Effect<A, unknown> {
    return Effect.suspend((): Effect.Effect<A, unknown> => {
        const controller = new AbortController()
        let returned: unknown
        try {
            returned = invoke(controller.signal)
        } catch (error) {
            return Effect.fail(error)
        }
        if (Effect.isEffect(returned)) {
            const effect = returned as Effect.Effect<A, unknown, never>
            const captured =
                creationContext === undefined
                    ? undefined
                    : Context.omit(Clock.Clock)(Context.omit(Scope.Scope)(creationContext))
            const scoped = Effect.scoped(effect.pipe(Effect.onInterrupt(() => Effect.sync(() => controller.abort()))))
            return captured === undefined
                ? scoped
                : Effect.updateContext(scoped, (current: Context.Context<never>) => Context.merge(current, captured))
        }
        // @effect-diagnostics-next-line unknownInEffectCatch:off
        return Effect.tryPromise({
            try: (signal) => {
                const forwardAbort = () => controller.abort(signal.reason)
                if (signal.aborted) forwardAbort()
                else signal.addEventListener("abort", forwardAbort, { once: true })
                return Promise.resolve(returned as A | PromiseLike<A>).finally(() => {
                    signal.removeEventListener("abort", forwardAbort)
                })
            },
            catch: (error) => error,
        })
    })
}
