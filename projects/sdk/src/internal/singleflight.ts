/**
 * Per-client singleflight coalescer for deduplicating concurrent in-flight reads under one canonical key.
 * Invariant: The first caller forks a shared Effect fiber masked from individual caller interruption, concurrent
 * callers await its Deferred under their own deadline and interruption scope, cancelling one waiter detaches only that
 * waiter while cancelling the last waiter interrupts the shared fiber. Shutdown waits for cleanup and every entry is removed from
 * the in-flight map before its result is published so failures never poison subsequent calls.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import * as Cause from "effect/Cause"
import type * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import type * as Scope from "effect/Scope"
import { omitOwnedWorker } from "./client/ownership.js"
import { omitRejectionScope } from "./rejection-scope.js"

interface Flight<A, E> {
    readonly key: string
    readonly result: Deferred.Deferred<A, E>
    readonly finished: Deferred.Deferred<void>
    waiters: number
    stopping: boolean
    done: boolean
    exit: Exit.Exit<A, E> | undefined
    fiber: Fiber.Fiber<void> | undefined
}

function fallbackExit<A, E>(fiberExit: Exit.Exit<void>): Exit.Exit<A, E> {
    return Exit.isFailure(fiberExit) ? Exit.failCause(fiberExit.cause) : Exit.interrupt()
}

/** Build a canonical singleflight key from a resource category and normalized identifier */
export function singleflightKey(kind: string, canonicalKey: string): string {
    return `${kind}:${canonicalKey}`
}

/** Per-client coalescer that shares one in-flight Effect per key across concurrent callers */
export class Singleflight {
    readonly #flights = new Map<string, Flight<unknown, unknown>>()
    readonly #scope: Scope.Scope | undefined
    #closed = false

    constructor(scope?: Scope.Scope) {
        this.#scope = scope
    }

    /** Number of currently active in-flight entries */
    get size(): number {
        return this.#flights.size
    }

    /** Whether an in-flight entry is currently active for key */
    has(key: string): boolean {
        return this.#flights.has(key)
    }

    /**
     * Join an active in-flight execution for key, or start one when none is running.
     * Each caller keeps its own interruption and deadline boundary while sharing the underlying work
     */
    run<A, E, R = never>(
        key: string,
        work: () => Effect.Effect<A, E, R>,
        options?: { readonly boundJoined?: <X, Y>(effect: Effect.Effect<X, Y>) => Effect.Effect<X, Y | E> },
    ): Effect.Effect<A, E, R> {
        const owner = this
        return Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
                let joined = false
                while (true) {
                    if (owner.#closed || owner.#scope?.state._tag === "Closed") {
                        return yield* restore(Effect.suspend(work))
                    }
                    const existing = owner.#flights.get(key)
                    if (existing?.stopping) {
                        joined = true
                        const waitFinished = Deferred.await(existing.finished)
                        yield* restore(options?.boundJoined ? options.boundJoined(waitFinished) : waitFinished)
                        continue
                    }
                    if (existing !== undefined) joined = true
                    const flight = (existing as Flight<A, E> | undefined) ?? (yield* owner.#start(key, work))
                    flight.waiters += 1
                    const waitResult = Deferred.await(flight.result)
                    return yield* restore(
                        joined && options?.boundJoined ? options.boundJoined(waitResult) : waitResult,
                    ).pipe(Effect.onExit(() => owner.#release(flight)))
                }
            }),
        )
    }

    /** Convenience wrapper for coalescing under `${kind}:${canonicalKey}` */
    runKeyed<A, E, R = never>(
        kind: string,
        canonicalKey: string,
        work: () => Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E, R> {
        return this.run(singleflightKey(kind, canonicalKey), work)
    }

    /** Stop sharing and wait for cleanup. Only skip interruption when the owner already stopped the underlying work */
    shutdown({ interrupt = true }: { readonly interrupt?: boolean } = {}): Effect.Effect<void> {
        return Effect.uninterruptible(
            Effect.suspend(() => {
                this.#closed = true
                const active = [...this.#flights.values()]
                for (const flight of active) flight.stopping = true
                return Effect.forEach(
                    active,
                    (flight) => (interrupt ? this.#stop(flight) : Fiber.await(flight.fiber!)),
                    {
                        concurrency: "unbounded",
                        discard: true,
                    },
                )
            }),
        )
    }

    #finalize<A, E>(flight: Flight<A, E>, exit: Exit.Exit<A, E>) {
        if (flight.done) return
        flight.done = true
        flight.exit = exit
        // Delete before publishing the result so immediate retries after a failure start a fresh flight
        if (this.#flights.get(flight.key) === flight) this.#flights.delete(flight.key)
        Deferred.doneUnsafe(flight.finished, Effect.void)
        Deferred.doneUnsafe(flight.result, exit)
    }

    #start<A, E, R>(key: string, work: () => Effect.Effect<A, E, R>): Effect.Effect<Flight<A, E>, never, R> {
        const owner = this
        return Effect.gen(function* () {
            const flight: Flight<A, E> = {
                key,
                result: Deferred.makeUnsafe<A, E>(),
                finished: Deferred.makeUnsafe<void>(),
                waiters: 0,
                stopping: false,
                done: false,
                exit: undefined,
                fiber: undefined,
            }
            // Start uninterruptible so Effect.onExit is always installed before interruption can reach the shared fiber
            const body = Effect.suspend(work).pipe(
                Effect.interruptible,
                Effect.onExit((exit) => Effect.sync(() => owner.#finalize(flight, exit))),
                // allow-silent: The deferred above retains the original exit for every waiter
                Effect.catchCause(() => Effect.void),
                Effect.asVoid,
            )
            const stripCallerScope = (current: Context.Context<R>): Context.Context<R> =>
                omitRejectionScope(omitOwnedWorker(current as Context.Context<never>)) as Context.Context<R>
            const fiber =
                owner.#scope !== undefined
                    ? yield* Effect.forkIn(body, owner.#scope, { uninterruptible: true }).pipe(
                          Effect.updateContext(stripCallerScope),
                      )
                    : yield* Effect.forkDetach(body, { uninterruptible: true }).pipe(
                          Effect.updateContext(stripCallerScope),
                      )
            flight.fiber = fiber
            owner.#flights.set(key, flight as Flight<unknown, unknown>)
            fiber.addObserver((fiberExit) => owner.#finalize(flight, fallbackExit(fiberExit)))
            return flight
        })
    }

    #stop<A, E>(flight: Flight<A, E>): Effect.Effect<Exit.Exit<A, E> | undefined> {
        return Effect.uninterruptible(
            Fiber.interrupt(flight.fiber!).pipe(
                Effect.andThen(Fiber.await(flight.fiber!)),
                Effect.map((fiberExit) => {
                    this.#finalize(flight, fallbackExit(fiberExit))
                    return flight.exit
                }),
            ),
        )
    }

    #release<A, E>(flight: Flight<A, E>): Effect.Effect<void, E> {
        return Effect.uninterruptible(
            Effect.suspend(() => {
                flight.waiters -= 1
                if (flight.waiters !== 0 || flight.done || this.#flights.get(flight.key) !== flight) return Effect.void
                flight.stopping = true
                return this.#stop(flight).pipe(
                    Effect.flatMap((exit) =>
                        exit && Exit.isFailure(exit) && Cause.hasDies(exit.cause)
                            ? Effect.failCause(exit.cause)
                            : Effect.void,
                    ),
                )
            }),
        )
    }
}
