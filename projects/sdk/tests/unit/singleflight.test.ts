import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Scope from "effect/Scope"
import { expect, test } from "vitest"
import { CancelledError } from "../../src/errors.js"
import { singleflightDefault } from "../../src/internal/command-guards.js"
import { Singleflight, singleflightKey } from "../../src/internal/singleflight.js"

test("Singleflight coalesces concurrent callers under one key and clears the map on completion", async () => {
    const result = await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const scope = yield* Scope.Scope
                const flights = new Singleflight(scope)
                const started = Deferred.makeUnsafe<void>()
                const release = Deferred.makeUnsafe<string>()
                let runs = 0

                const key = singleflightKey("user", "42")
                expect(key).toBe("user:42")

                const call = () =>
                    flights.runKeyed("user", "42", () =>
                        Effect.gen(function* () {
                            runs += 1
                            Deferred.doneUnsafe(started, Effect.void)
                            return yield* Deferred.await(release)
                        }),
                    )

                const first = yield* Effect.forkChild(call())
                yield* Deferred.await(started)
                const second = yield* Effect.forkChild(call())
                const third = yield* Effect.forkChild(call())

                // Yield once so second and third attach to the in-flight entry
                yield* Effect.yieldNow
                expect(flights.size).toBe(1)
                expect(flights.has(key)).toBe(true)

                Deferred.doneUnsafe(release, Effect.succeed("alice"))
                const values = yield* Effect.all([Fiber.join(first), Fiber.join(second), Fiber.join(third)])
                return { runs, values, remainingSize: flights.size, stillPresent: flights.has(key) }
            }),
        ),
    )

    expect(result.runs).toBe(1)
    expect(result.values).toEqual(["alice", "alice", "alice"])
    expect(result.remainingSize).toBe(0)
    expect(result.stillPresent).toBe(false)
})

test("interrupting one waiter detaches only that waiter while another waiter still succeeds", async () => {
    const outcome = await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const scope = yield* Scope.Scope
                const flights = new Singleflight(scope)
                const started = Deferred.makeUnsafe<void>()
                const release = Deferred.makeUnsafe<string>()
                let upstreamInterrupted = false
                let runs = 0

                const factory = () =>
                    Effect.gen(function* () {
                        runs += 1
                        Deferred.doneUnsafe(started, Effect.void)
                        return yield* Deferred.await(release)
                    }).pipe(
                        Effect.onInterrupt(() =>
                            Effect.sync(() => {
                                upstreamInterrupted = true
                            }),
                        ),
                    )

                const first = yield* Effect.forkChild(flights.run("channel:1", factory))
                yield* Deferred.await(started)
                const second = yield* Effect.forkChild(flights.run("channel:1", factory))
                yield* Effect.yieldNow

                // Interrupt the FIRST waiter that initiated the flight
                const firstExit = yield* Fiber.interrupt(first).pipe(Effect.andThen(Fiber.await(first)))
                expect(Exit.isFailure(firstExit) && Cause.hasInterrupts(firstExit.cause)).toBe(true)
                expect(upstreamInterrupted).toBe(false)
                expect(flights.has("channel:1")).toBe(true)

                // Release upstream: The remaining waiter receives the value cleanly
                Deferred.doneUnsafe(release, Effect.succeed("general"))
                const secondValue = yield* Fiber.join(second)
                return { runs, upstreamInterrupted, secondValue, remainingSize: flights.size }
            }),
        ),
    )

    expect(outcome.runs).toBe(1)
    expect(outcome.upstreamInterrupted).toBe(false)
    expect(outcome.secondValue).toBe("general")
    expect(outcome.remainingSize).toBe(0)
})

test("interrupting the last waiter interrupts the shared upstream fetch and allows fresh calls", async () => {
    const outcome = await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const scope = yield* Scope.Scope
                const flights = new Singleflight(scope)
                const started = Deferred.makeUnsafe<void>()
                const upstreamInterrupted = Deferred.makeUnsafe<void>()
                let runs = 0

                const first = yield* Effect.forkChild(
                    flights.run("guild:99", () =>
                        Effect.gen(function* () {
                            runs += 1
                            Deferred.doneUnsafe(started, Effect.void)
                            return yield* Effect.never
                        }).pipe(
                            Effect.onInterrupt(() =>
                                Deferred.succeed(upstreamInterrupted, undefined).pipe(Effect.asVoid),
                            ),
                        ),
                    ),
                )
                yield* Deferred.await(started)
                const second = yield* Effect.forkChild(flights.run("guild:99", () => Effect.succeed("should-not-run")))
                yield* Effect.yieldNow

                // Interrupt waiter 1: Upstream keeps running for waiter 2
                yield* Fiber.interrupt(first)
                expect(flights.has("guild:99")).toBe(true)

                // Interrupt last waiter 2: Upstream fetch fiber is interrupted and entry removed
                yield* Fiber.interrupt(second)
                yield* Deferred.await(upstreamInterrupted)
                expect(flights.size).toBe(0)
                expect(flights.has("guild:99")).toBe(false)

                // Subsequent call starts a fresh execution and succeeds
                const fresh = yield* flights.run("guild:99", () => {
                    runs += 1
                    return Effect.succeed("recovered")
                })
                return { runs, fresh, remainingSize: flights.size }
            }),
        ),
    )

    expect(outcome.runs).toBe(2)
    expect(outcome.fresh).toBe("recovered")
    expect(outcome.remainingSize).toBe(0)
})

test("failure propagates to every concurrent waiter without poisoning subsequent calls", async () => {
    const outcome = await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const scope = yield* Scope.Scope
                const flights = new Singleflight(scope)
                const started = Deferred.makeUnsafe<void>()
                const failGate = Deferred.makeUnsafe<void>()
                let attempts = 0

                const failing = () =>
                    Effect.gen(function* () {
                        attempts += 1
                        Deferred.doneUnsafe(started, Effect.void)
                        yield* Deferred.await(failGate)
                        return yield* Effect.fail("upstream-503")
                    })

                const first = yield* Effect.forkChild(flights.run("user:7", failing))
                yield* Deferred.await(started)
                const second = yield* Effect.forkChild(flights.run("user:7", failing))
                yield* Effect.yieldNow

                Deferred.doneUnsafe(failGate, Effect.void)
                const [exit1, exit2] = yield* Effect.all([Fiber.await(first), Fiber.await(second)])
                expect(flights.size).toBe(0)

                // Immediate retry succeeds cleanly without seeing the previous failure
                const recovered = yield* flights.run("user:7", () => {
                    attempts += 1
                    return Effect.succeed("healthy")
                })

                return { attempts, exit1, exit2, recovered }
            }),
        ),
    )

    expect(outcome.attempts).toBe(2)
    expect(Exit.isFailure(outcome.exit1)).toBe(true)
    expect(Exit.isFailure(outcome.exit2)).toBe(true)
    if (Exit.isFailure(outcome.exit1)) expect(Cause.squash(outcome.exit1.cause)).toBe("upstream-503")
    if (Exit.isFailure(outcome.exit2)) expect(Cause.squash(outcome.exit2.cause)).toBe("upstream-503")
    expect(outcome.recovered).toBe("healthy")
})

test("distinct keys run independently and shutdown interrupts every active shared flight", async () => {
    const outcome = await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const scope = yield* Scope.Scope
                const flights = new Singleflight(scope)
                const startedA = Deferred.makeUnsafe<void>()
                const startedB = Deferred.makeUnsafe<void>()
                const interruptedA = Deferred.makeUnsafe<void>()
                const interruptedB = Deferred.makeUnsafe<void>()

                const waiterA = yield* Effect.forkChild(
                    flights.run("key:a", () =>
                        Effect.gen(function* () {
                            Deferred.doneUnsafe(startedA, Effect.void)
                            return yield* Effect.never
                        }).pipe(
                            Effect.onInterrupt(() => Deferred.succeed(interruptedA, undefined).pipe(Effect.asVoid)),
                        ),
                    ),
                )
                const waiterB = yield* Effect.forkChild(
                    flights.run("key:b", () =>
                        Effect.gen(function* () {
                            Deferred.doneUnsafe(startedB, Effect.void)
                            return yield* Effect.never
                        }).pipe(
                            Effect.onInterrupt(() => Deferred.succeed(interruptedB, undefined).pipe(Effect.asVoid)),
                        ),
                    ),
                )

                yield* Effect.all([Deferred.await(startedA), Deferred.await(startedB)])
                expect(flights.size).toBe(2)

                yield* flights.shutdown()
                yield* Effect.all([Deferred.await(interruptedA), Deferred.await(interruptedB)])
                const [exitA, exitB] = yield* Effect.all([Fiber.await(waiterA), Fiber.await(waiterB)])

                return {
                    remainingSize: flights.size,
                    interruptedWaiters: [
                        Exit.isFailure(exitA) && Cause.hasInterrupts(exitA.cause),
                        Exit.isFailure(exitB) && Cause.hasInterrupts(exitB.cause),
                    ],
                }
            }),
        ),
    )

    expect(outcome.remainingSize).toBe(0)
    expect(outcome.interruptedWaiters).toEqual([true, true])
})

test("singleflightDefault removes inFlight before aborting so a concurrent caller starts a fresh load", async () => {
    const cache = new WeakMap<object, string>()
    const inFlight = new WeakMap<object, never>()
    const client = {}
    let loads = 0
    let secondPromise: Promise<string> | undefined

    const firstController = new AbortController()
    const secondController = new AbortController()

    const firstStarted = Promise.withResolvers<void>()
    const firstPromise = singleflightDefault(
        cache,
        inFlight,
        client,
        firstController.signal,
        "application.fetch",
        (sharedSignal) => {
            loads += 1
            firstStarted.resolve()
            return new Promise<string>((_resolve, reject) => {
                sharedSignal.addEventListener(
                    "abort",
                    () => {
                        // Synchronously start a new caller inside the abort handler: It must NOT join the aborted flight
                        secondPromise = singleflightDefault(
                            cache,
                            inFlight,
                            client,
                            secondController.signal,
                            "application.fetch",
                            async () => {
                                loads += 1
                                return "fresh-owner"
                            },
                        )
                        reject(new CancelledError("application.fetch"))
                    },
                    { once: true },
                )
            })
        },
    )

    await firstStarted.promise
    firstController.abort()

    await expect(firstPromise).rejects.toBeInstanceOf(CancelledError)
    expect(secondPromise).toBeDefined()
    expect(await secondPromise).toBe("fresh-owner")
    expect(loads).toBe(2)
})
