/*
 * Seeded stateful model tests for RateLimits and RestAdmission.
 * Drives randomized sequences of begin, out-of-order observe, pause, reserve, acquire, cancellation,
 * pauseGlobal, pauseClient, responded, capacity overflow (> 2048), clock jumps and close, checking
 * universal state-machine invariants after every single step. Also runs RateLimits against a copy of Fluxer's bucket, for
 * one client and for a coordinator server that several hosts share
 */
import { createHash } from "node:crypto"
import { Cause, Effect, Exit, Fiber } from "effect"
import { expect, test } from "vitest"
import { ClientClosedError } from "../../src/errors.js"
import type { LogicalScheduler, LogicalTimer } from "../../src/internal/logical-scheduler.js"
import {
    RateLimits,
    rateRoute,
    type RateAttempt,
    type RateReservation,
    type RateRoute,
    type RateTarget,
} from "../../src/internal/rate-limits.js"
import { RestAdmission, type AdmissionRelease } from "../../src/internal/rest/admission.js"
import type { RestConfiguration } from "../../src/internal/rest/options.js"

const baseSeed = Number(process.env.FLUXERLY_MODEL_SEED ?? process.env.FLUXERLY_FUZZ_SEED ?? 1) >>> 0

function fuzzIterations(fallback: number, cap: number): number {
    const raw = process.env.FLUXERLY_FUZZ_ITERATIONS
    if (raw === undefined || raw === "") return fallback
    const parsed = Number(raw)
    if (!Number.isSafeInteger(parsed) || parsed < 1)
        throw new Error("FLUXERLY_FUZZ_ITERATIONS must be a positive integer")
    return Math.min(parsed, cap)
}

const rateLimitTrials = fuzzIterations(20, 200)
const admissionTrials = fuzzIterations(15, 300)

/** Deterministic Mulberry32 PRNG */
function prng(seed: number) {
    let state = seed >>> 0
    const next = () => {
        state = (state + 0x6d2b79f5) >>> 0
        let value = state
        value = Math.imul(value ^ (value >>> 15), value | 1)
        value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
        return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296
    }
    const below = (count: number) => Math.floor(next() * count)
    return {
        next,
        below,
        chance: (probability: number) => next() < probability,
        pick: <T>(items: readonly T[]): T => items[below(items.length)]!,
    }
}

function hashTemplate(template: string): string {
    return createHash("sha256").update(template).digest("hex").slice(0, 16)
}

function headerResponse(options: {
    readonly template?: string
    readonly remaining?: number
    readonly resetAfter?: number
    readonly limit?: number
    readonly malformedBucket?: boolean
}): Response {
    const headers: Record<string, string> = {}
    if (options.malformedBucket) headers["x-ratelimit-bucket"] = "bad header value!"
    else if (options.template !== undefined) headers["x-ratelimit-bucket"] = hashTemplate(options.template)
    if (options.remaining !== undefined) headers["x-ratelimit-remaining"] = String(options.remaining)
    if (options.resetAfter !== undefined) headers["x-ratelimit-reset-after"] = String(options.resetAfter)
    if (options.limit !== undefined) headers["x-ratelimit-limit"] = String(options.limit)
    return new Response(null, { status: options.remaining === 0 ? 429 : 204, headers })
}

/** Deterministic synchronous LogicalScheduler stand-in for exhaustive RestAdmission model steps */
class ManualLogicalScheduler {
    #now = 0
    #sequence = 0
    readonly #entries = new Map<
        LogicalTimer,
        { readonly callback: () => void; readonly deadline: number; readonly sequence: number }
    >()

    now(): number {
        return this.#now
    }

    set(callback: () => void, delayMs: number, _owner: string): LogicalTimer {
        const timer = Object.freeze({})
        this.#entries.set(timer, {
            callback,
            deadline: this.#now + Math.max(0, delayMs),
            sequence: this.#sequence++,
        })
        return timer
    }

    clear(timer: LogicalTimer | undefined): void {
        if (timer !== undefined) this.#entries.delete(timer)
    }

    advance(deltaMs: number): void {
        this.#now += deltaMs
        while (true) {
            const due = [...this.#entries.entries()]
                .filter(([, entry]) => entry.deadline <= this.#now)
                .sort((left, right) =>
                    left[1].deadline === right[1].deadline
                        ? left[1].sequence - right[1].sequence
                        : left[1].deadline - right[1].deadline,
                )
            if (due.length === 0) break
            const [timer, entry] = due[0]!
            if (!this.#entries.delete(timer)) continue
            entry.callback()
        }
    }

    asLogicalScheduler(): LogicalScheduler {
        return this as unknown as LogicalScheduler
    }
}

test("RateLimits preserves capacity, overflow monotonicity, probe exclusivity and wait bounds across random sequences", () => {
    const routePool: readonly RateRoute[] = [
        rateRoute("GET", "/channels/10/messages/1", "10"),
        rateRoute("POST", "/channels/10/messages", "10"),
        rateRoute("POST", "/channels/10/typing", "10", "typing"),
        rateRoute("GET", "/channels/10/messages?limit=50", "10", "history"),
        rateRoute("GET", "/channels/11/messages/2", "11"),
        rateRoute("PATCH", "/guilds/20/members/30", "20"),
        rateRoute("GET", "/users/40/profile", "40"),
        rateRoute("GET", "/invites/secret-code-1", "invites"),
        rateRoute("DELETE", "/channels/10/messages/1/attachments/5", "10"),
        rateRoute("GET", "/unparameterized-route", "misc"),
    ]
    const templates = [
        "channel:message:read::channel_id",
        "channel:typing::channel_id",
        "channel:pins::channel_id",
        "guild:member:update::guild_id",
        "user:profile::target_id",
        "invite:read::invite_code",
        "attachment:delete",
        "unknown:future:template",
    ] as const

    for (let trial = 0; trial < rateLimitTrials; trial++) {
        const seed = (baseSeed + trial * 101) >>> 0
        const rng = prng(seed)
        const limits = new RateLimits()
        let now = 0
        let minOverflowUntil = 0
        const inFlight: RateAttempt[] = []
        const observedTargets: { readonly target: RateTarget; readonly sequence: number }[] = []

        const assertInvariants = (step: number) => {
            const state = limits.inspect()
            const tag = `seed=${seed} trial=${trial} step=${step} now=${now}`
            expect(state.buckets, `${tag}: bucket cap`).toBeLessThanOrEqual(2048)
            expect(state.aliases, `${tag}: alias cap`).toBeLessThanOrEqual(2048)
            expect(state.overflowUntil, `${tag}: overflow monotonicity`).toBeGreaterThanOrEqual(minOverflowUntil)
            minOverflowUntil = state.overflowUntil

            const probeBuckets = new Set<string>()
            for (const { bucket, probe } of state.probes) {
                expect(probeBuckets.has(bucket), `${tag}: unique probe per bucket`).toBe(false)
                probeBuckets.add(bucket)
                if (probe.kind === "reserved") {
                    expect(probe.route.length, `${tag}: reserved probe route`).toBeGreaterThan(0)
                } else if (probe.kind === "inFlight") {
                    expect(probe.route.length, `${tag}: inFlight probe route`).toBeGreaterThan(0)
                    expect(probe.sequence, `${tag}: inFlight probe sequence`).toBeGreaterThan(0)
                } else {
                    expect.unreachable(`${tag}: inspect must omit kind none`)
                }
            }

            for (const route of routePool) {
                const softWait = limits.wait(route.key, now, false)
                const firmWait = limits.wait(route.key, now, true)
                expect(softWait === 0 || softWait > now, `${tag}: soft wait domain`).toBe(true)
                expect(firmWait === 0 || firmWait > now, `${tag}: firm wait domain`).toBe(true)
                expect(firmWait, `${tag}: firm wait <= soft wait`).toBeLessThanOrEqual(softWait)
                if (state.overflowUntil > now) {
                    expect(softWait, `${tag}: soft wait respects overflow`).toBeGreaterThanOrEqual(state.overflowUntil)
                    expect(firmWait, `${tag}: firm wait respects overflow`).toBeGreaterThanOrEqual(state.overflowUntil)
                }
            }
        }

        for (let step = 0; step < 300; step++) {
            const action = rng.below(100)
            if (action < 25) {
                const route = rng.pick(routePool)
                if (limits.wait(route.key, now) === 0) limits.reserve(route.key, now)
                inFlight.push(limits.begin(route))
                if (inFlight.length > 24) inFlight.shift()
            } else if (action < 60 && inFlight.length > 0) {
                // Deliberately pick out-of-order attempts from inFlight
                const index = rng.below(inFlight.length)
                const [attempt] = inFlight.splice(index, 1)
                const mode = rng.below(5)
                const response =
                    mode === 0
                        ? headerResponse({
                              template: rng.pick(templates),
                              remaining: 0,
                              resetAfter: 1 + rng.below(6),
                              limit: rng.pick([1, 2, 4, 8]),
                          })
                        : mode === 1
                          ? headerResponse({
                                template: rng.pick(templates),
                                remaining: rng.below(5),
                                resetAfter: 1 + rng.below(4),
                            })
                          : mode === 2
                            ? headerResponse({ template: rng.pick(templates) })
                            : mode === 3
                              ? headerResponse({ remaining: rng.below(3), resetAfter: 2, limit: 4 })
                              : headerResponse({ malformedBucket: true, remaining: 0, resetAfter: 1 })
                const target = limits.observe(attempt!, response, now)
                observedTargets.push({ target, sequence: attempt!.sequence })
                if (observedTargets.length > 24) observedTargets.shift()
            } else if (action < 75 && observedTargets.length > 0) {
                const entry = rng.pick(observedTargets)
                const until = now + 50 + rng.below(2_000)
                limits.pause(entry.target, until, now, rng.chance(0.7) ? entry.sequence : undefined)
            } else if (action < 85) {
                const route = rng.pick(routePool)
                limits.reserve(route.key, now)
            } else if (action < 98) {
                const jumps = [0, 1, 10, 100, 500, 2_000, 300_005] as const
                now += rng.pick(jumps)
            } else {
                limits.clear()
                minOverflowUntil = 0
                inFlight.length = 0
                observedTargets.length = 0
                const cleared = limits.inspect()
                expect(cleared.buckets).toBe(0)
                expect(cleared.aliases).toBe(0)
                expect(cleared.overflowUntil).toBe(0)
                expect(cleared.probes).toEqual([])
            }
            assertInvariants(step)
        }
    }
})

test("RateLimits bounds storage at 2048 under capacity overflow without dropping active denials", () => {
    const rng = prng((baseSeed + 777) >>> 0)
    const limits = new RateLimits()
    let now = 0
    let maxDeniedUntil = 0

    for (let index = 0; index < 2_300; index++) {
        const route = rateRoute("GET", `/channels/${index + 1}/messages/1`, String(index + 1))
        const depleted = index < 2_100 || rng.chance(0.5)
        const resetAfter = 1 + rng.below(10)
        const target = limits.observe(
            limits.begin(route),
            headerResponse({
                template: "channel:message:read::channel_id",
                remaining: depleted ? 0 : 5,
                resetAfter,
                limit: 5,
            }),
            now,
        )
        if (depleted && index >= 2_048) {
            maxDeniedUntil = Math.max(maxDeniedUntil, now + resetAfter * 1_000)
        }
        if (rng.chance(0.1)) limits.pause(target, now + 500, now)
        const state = limits.inspect()
        expect(state.buckets).toBeLessThanOrEqual(2048)
        expect(state.aliases).toBeLessThanOrEqual(2048)
    }

    const after = limits.inspect()
    expect(after.buckets).toBe(2048)
    expect(after.aliases).toBe(2048)
    expect(after.overflowUntil).toBeGreaterThanOrEqual(maxDeniedUntil)
    // An unrelated route must wait for the overflow horizon rather than bypassing forgotten denials
    const fresh = rateRoute("GET", "/channels/999999/messages/1", "999999")
    expect(limits.wait(fresh.key, now + 1)).toBeGreaterThanOrEqual(after.overflowUntil)

    // Clock jump past expiry frees capacity cleanly
    now += 20_000
    const postExpiry = rateRoute("GET", "/channels/888888/messages/1", "888888")
    expect(limits.wait(postExpiry.key, now)).toBe(0)
    limits.clear()
    expect(limits.inspect()).toEqual({ flights: 0, buckets: 0, aliases: 0, overflowUntil: 0, probes: [] })
})

test("RestAdmission preserves slot, byte, probe-exclusivity and close invariants across random interleavings", async () => {
    const routes: readonly RateRoute[] = [
        rateRoute("GET", "/channels/10/messages/1", "10"),
        rateRoute("POST", "/channels/10/typing", "10", "typing"),
        rateRoute("GET", "/channels/11/messages/2", "11"),
        rateRoute("PATCH", "/guilds/20/members/30", "20"),
    ]
    const settings: RestConfiguration = {
        concurrency: 3,
        concurrencyScales: true,
        mediaConcurrency: 2,
        maxQueued: 12,
        queuedJsonMaxBytes: 512,
        defaultTimeoutMs: 5_000,
    }

    type ActiveHandle = {
        readonly release: AdmissionRelease
        readonly route: RateRoute
        readonly media: boolean
        readonly rateLimited: boolean
        readonly attempt: RateAttempt | undefined
        readonly target: RateTarget | undefined
    }
    type QueuedHandle = {
        readonly id: number
        readonly bytes: number
        readonly fiber: Fiber.Fiber<AdmissionRelease, unknown>
        settled: boolean
        outcome?: Exit.Exit<AdmissionRelease, unknown>
    }

    for (let trial = 0; trial < admissionTrials; trial++) {
        const seed = (baseSeed + 5_000 + trial * 313) >>> 0
        const rng = prng(seed)
        const scheduler = new ManualLogicalScheduler()
        const admission = new RestAdmission(scheduler.asLogicalScheduler(), settings)

        let expectedApiCapacity = settings.concurrency
        let previousActiveApi = 0
        let nextId = 1
        let maxGlobalOrClientUntil = 0
        const activeApi = new Map<AdmissionRelease, ActiveHandle>()
        const activeMedia = new Map<AdmissionRelease, ActiveHandle>()
        const queued = new Map<number, QueuedHandle>()

        const yieldMicrotasks = async () => {
            for (let turn = 0; turn < 3; turn++) await Promise.resolve()
        }

        const assertInvariants = (step: number) => {
            const tag = `seed=${seed} trial=${trial} step=${step} now=${scheduler.now()}`
            const diag = admission.diagnostics()
            const expectedQueuedBytes = [...queued.values()].reduce((sum, item) => sum + item.bytes, 0)

            expect(diag.queuedRequests, `${tag}: queuedRequests`).toBe(queued.size)
            expect(diag.queuedJsonBytes, `${tag}: queuedJsonBytes`).toBe(expectedQueuedBytes)
            expect(diag.queuedRequests, `${tag}: queued cap`).toBeLessThanOrEqual(settings.maxQueued)
            expect(diag.queuedJsonBytes, `${tag}: bytes cap`).toBeLessThanOrEqual(settings.queuedJsonMaxBytes)
            expect(diag.activeRequests, `${tag}: activeRequests`).toBe(activeApi.size + activeMedia.size)
            // Scaling concurrency down never aborts already active requests, but no new API request may enter above capacity
            expect(activeApi.size, `${tag}: api slot cap`).toBeLessThanOrEqual(
                Math.max(expectedApiCapacity, previousActiveApi),
            )
            if (activeApi.size > previousActiveApi) {
                expect(activeApi.size, `${tag}: admitted above api slot cap`).toBeLessThanOrEqual(expectedApiCapacity)
            }
            previousActiveApi = activeApi.size
            expect(activeMedia.size, `${tag}: media slot cap`).toBeLessThanOrEqual(settings.mediaConcurrency)

            const probe = admission.probeState
            switch (probe.kind) {
                case "none":
                    break
                case "needed":
                    expect(probe.repeats, `${tag}: needed probe repeats`).toBeGreaterThanOrEqual(1)
                    break
                case "inFlight":
                    expect(probe.repeats, `${tag}: inFlight probe repeats`).toBeGreaterThanOrEqual(1)
                    expect(activeApi.has(probe.attempt), `${tag}: inFlight probe must be active API handle`).toBe(true)
                    break
            }

            const rateState = admission.rates.inspect()
            expect(rateState.buckets, `${tag}: rate buckets cap`).toBeLessThanOrEqual(2048)
            expect(rateState.aliases, `${tag}: rate aliases cap`).toBeLessThanOrEqual(2048)
        }

        for (let step = 0; step < 260; step++) {
            const action = rng.below(100)
            if (action < 34) {
                // Acquire a new API or media request
                const route = rng.pick(routes)
                const media = rng.chance(0.2)
                const rateLimited = !media && rng.chance(0.85)
                const probe = rateLimited && rng.chance(0.85)
                const bytes = media ? 0 : rng.below(180)
                const now = scheduler.now()
                const until = rng.chance(0.25) ? now + 10 + rng.below(200) : 0
                const deadline = rng.chance(0.35) ? now + 50 + rng.below(600) : Infinity
                const id = nextId++
                const probeBefore = admission.probeState

                const fiber = Effect.runFork(
                    admission.acquire({
                        route: route.key,
                        group: `OP ${route.key.slice(0, 8)}`,
                        bytes,
                        until,
                        deadline,
                        rateLimited,
                        media,
                        probe,
                    }),
                )
                const record: QueuedHandle = { id, bytes, fiber, settled: false }
                queued.set(id, record)

                void Effect.runPromiseExit(Fiber.join(fiber)).then((exit) => {
                    record.settled = true
                    record.outcome = exit
                    queued.delete(id)
                    if (Exit.isSuccess(exit)) {
                        const release = exit.value
                        if (
                            rateLimited &&
                            probeBefore.kind === "inFlight" &&
                            admission.probeState.kind === "inFlight" &&
                            admission.probeState.attempt === probeBefore.attempt
                        ) {
                            throw new Error(`Rate-limited request admitted while probe was in flight at step ${step}`)
                        }
                        const attempt = rateLimited ? admission.rates.begin(route) : undefined
                        const handle: ActiveHandle = { release, route, media, rateLimited, attempt, target: undefined }
                        if (media) activeMedia.set(release, handle)
                        else activeApi.set(release, handle)
                    }
                })
                await yieldMicrotasks()
            } else if (action < 48 && queued.size > 0) {
                // Cancel a random queued request via fiber interruption
                const entry = rng.pick([...queued.values()])
                await Effect.runPromise(Fiber.interrupt(entry.fiber))
                await yieldMicrotasks()
                expect(queued.has(entry.id)).toBe(false)
            } else if (action < 66 && activeApi.size + activeMedia.size > 0) {
                // Observe/respond and release an active handle (with occasional redundant double-release)
                const allActive = [...activeApi.values(), ...activeMedia.values()]
                const handle = rng.pick(allActive)
                const now = scheduler.now()
                if (handle.rateLimited && handle.attempt !== undefined) {
                    const outcomeRoll = rng.below(5)
                    if (outcomeRoll === 0) {
                        const target = admission.rates.observe(
                            handle.attempt,
                            headerResponse({
                                template: "channel:message:read::channel_id",
                                remaining: rng.below(3),
                                resetAfter: 1,
                                limit: 3,
                            }),
                            now,
                        )
                        if (rng.chance(0.4)) admission.rates.pause(target, now + 300, now, handle.attempt.sequence)
                        admission.responded(handle.release)
                    } else if (outcomeRoll === 1) {
                        const returned = admission.pauseClient(now + 100 + rng.below(300), rng.next(), handle.release)
                        expect(returned).toBeGreaterThanOrEqual(maxGlobalOrClientUntil)
                        maxGlobalOrClientUntil = Math.max(maxGlobalOrClientUntil, returned)
                    } else if (outcomeRoll === 2) {
                        const targetUntil = now + 100 + rng.below(400)
                        admission.pauseGlobal(targetUntil, rng.chance(0.5))
                        maxGlobalOrClientUntil = Math.max(maxGlobalOrClientUntil, targetUntil)
                        admission.responded(handle.release)
                    } else if (outcomeRoll === 3) {
                        admission.responded(handle.release)
                    }
                    // outcomeRoll === 4 simulates network failure without calling responded (passes probe on release)
                }
                if (handle.media) activeMedia.delete(handle.release)
                else activeApi.delete(handle.release)
                handle.release()
                if (rng.chance(0.3)) handle.release()
                await yieldMicrotasks()
            } else if (action < 74) {
                const targetUntil = scheduler.now() + 50 + rng.below(400)
                admission.pauseGlobal(targetUntil, rng.chance(0.5))
                maxGlobalOrClientUntil = Math.max(maxGlobalOrClientUntil, targetUntil)
                await yieldMicrotasks()
            } else if (action < 82) {
                const now = scheduler.now()
                const activeList = [...activeApi.keys()]
                const attempt = activeList.length > 0 && rng.chance(0.6) ? rng.pick(activeList) : undefined
                const returned = admission.pauseClient(now + 50 + rng.below(300), rng.next(), attempt)
                expect(returned).toBeGreaterThanOrEqual(maxGlobalOrClientUntil)
                maxGlobalOrClientUntil = Math.max(maxGlobalOrClientUntil, returned)
                await yieldMicrotasks()
            } else if (action < 87) {
                const activeList = [...activeApi.keys()]
                const attempt = activeList.length > 0 && rng.chance(0.7) ? rng.pick(activeList) : undefined
                admission.responded(attempt)
                await yieldMicrotasks()
            } else if (action < 91) {
                const shards = 1 + rng.below(4)
                admission.scaleConcurrency(shards)
                expectedApiCapacity = Math.min(64, 4 * shards)
                await yieldMicrotasks()
            } else {
                scheduler.advance(rng.pick([1, 25, 100, 350, 1_200]))
                await yieldMicrotasks()
            }
            assertInvariants(step)
        }

        // Verify clean shutdown: Every waiting acquire fails with ClientClosedError
        const waitingBeforeClose = [...queued.values()]
        admission.close()
        await yieldMicrotasks()

        for (const item of waitingBeforeClose) {
            const exit = await Effect.runPromiseExit(Fiber.join(item.fiber))
            expect(Exit.isFailure(exit)).toBe(true)
            if (Exit.isFailure(exit)) {
                const failure = Cause.squash(exit.cause)
                expect(failure).toBeInstanceOf(ClientClosedError)
            }
        }
        expect(admission.diagnostics().queuedRequests).toBe(0)
        expect(admission.diagnostics().queuedJsonBytes).toBe(0)
        expect(admission.probeState).toEqual({ kind: "none" })

        // Post-close acquires fail immediately with ClientClosedError
        const postClose = await Effect.runPromiseExit(admission.acquire({ route: routes[0]!.key, bytes: 10 }))
        expect(Exit.isFailure(postClose)).toBe(true)
        if (Exit.isFailure(postClose)) expect(Cause.squash(postClose.cause)).toBeInstanceOf(ClientClosedError)

        // Releasing remaining active handles after close keeps counters exact and non-negative
        for (const release of [...activeApi.keys()]) {
            activeApi.delete(release)
            release()
        }
        for (const release of [...activeMedia.keys()]) {
            activeMedia.delete(release)
            release()
        }
        expect(admission.diagnostics().activeRequests).toBe(0)
    }
})

/** Fluxer's leaky bucket at dceea4e2: kvs_leaky_bucket_v1 in fluxer_api/pkgs/kv_client/src/PostgresKVSchema.ts */
function fluxerBucket(limit: number, windowMs: number) {
    let level = 0
    let updated = 0
    return (now: number) => {
        level = Math.max(0, level - ((now - updated) / windowMs) * limit)
        updated = now
        const allowed = level + 1 <= limit + 1e-9
        if (allowed) level += 1
        const resetMs = Math.max(1, Math.ceil((level * windowMs) / limit))
        return { allowed, remaining: allowed ? Math.max(0, Math.floor(limit - level + 1e-9)) : 0, resetMs }
    }
}

type SentRequest = {
    readonly attempt: RateAttempt
    readonly reservation: RateReservation
    readonly answer: { readonly remaining: number; readonly resetMs: number } | undefined
}

/**
 * One client against one Fluxer bucket. Requests reach Fluxer, and answers reach the client, in any order. Returns how
 * many requests Fluxer refused and how many ended without an answer
 */
function drive(seed: number, losses: boolean) {
    const rng = prng(seed)
    const limit = rng.pick([2, 5, 10, 20])
    const windowMs = rng.pick([2_000, 10_000])
    const template = "channel:message:create::channel_id"
    const routes = [
        rateRoute("POST", "/channels/10/messages", "10"),
        rateRoute("PATCH", "/channels/10/messages/1", "10"),
    ]
    const limits = new RateLimits()
    const take = fluxerBucket(limit, windowMs)
    const travelling: { attempt: RateAttempt; reservation: RateReservation }[] = []
    const answering: SentRequest[] = []
    const concurrency = Math.min(limit, 8)
    let now = 0
    let refused = 0
    let lost = 0

    const send = (route: RateRoute) => {
        const reservation: RateReservation = {}
        limits.reserve(route.key, now, reservation)
        limits.depart(route.key, reservation)
        travelling.push({ attempt: limits.begin(route, undefined, reservation), reservation })
    }
    const end = (reservation: RateReservation) => {
        reservation.finish?.(now)
        limits.land(reservation)
    }
    const arrive = (index: number) => {
        const [request] = travelling.splice(index, 1)
        const result = take(now)
        if (!result.allowed) refused++
        answering.push({ ...request!, answer: result })
    }
    const answer = (index: number) => {
        const [request] = answering.splice(index, 1)
        const { remaining, resetMs } = request!.answer!
        limits.observe(
            request!.attempt,
            headerResponse({ template, limit, remaining, resetAfter: resetMs / 1_000 }),
            now,
        )
        end(request!.reservation)
    }

    // Both routes learn that they share the bucket before the run
    for (const route of routes) {
        send(route)
        arrive(0)
        answer(0)
    }
    for (let step = 0; step < 400; step++) {
        const action = rng.below(100)
        if (action < 45) {
            const route = rng.pick(routes)
            if (travelling.length + answering.length < concurrency && limits.wait(route.key, now) === 0) send(route)
        } else if (action < 65) {
            if (travelling.length > 0) arrive(rng.below(travelling.length))
        } else if (action < 85) {
            if (answering.length > 0) answer(rng.below(answering.length))
        } else if (losses && action < 88) {
            // A lost request may or may not have reached Fluxer
            const requests = rng.chance(0.5) ? travelling : answering
            if (requests.length > 0) {
                const [request] = requests.splice(rng.below(requests.length), 1)
                lost++
                if (requests === travelling && rng.chance(0.5) && !take(now).allowed) refused++
                end(request!.reservation)
            }
        } else now += rng.below(Math.ceil((windowMs / limit) * 1.5))

        if (!losses && travelling.length + answering.length === 0) {
            // With every answer in, a wait never lasts longer than the longest time one refill can take
            const wait = limits.wait(routes[0]!.key, now)
            expect(wait === 0 ? 0 : wait - now, `seed=${seed} step=${step}: idle wait`).toBeLessThanOrEqual(
                Math.ceil(windowMs / (limit - 1)),
            )
        }
    }
    return { refused, lost }
}

test("RateLimits follows Fluxer's refills without one refused request, whatever order answers arrive in", () => {
    for (let trial = 0; trial < rateLimitTrials * 5; trial++) {
        const seed = (baseSeed + 9_000 + trial * 17) >>> 0
        expect(drive(seed, false).refused, `seed=${seed}`).toBe(0)
    }
})

test("RateLimits lets a request without an answer cost at most one refusal", () => {
    for (let trial = 0; trial < rateLimitTrials * 5; trial++) {
        const seed = (baseSeed + 90_000 + trial * 17) >>> 0
        const { refused, lost } = drive(seed, true)
        expect(refused, `seed=${seed} lost=${lost}`).toBeLessThanOrEqual(lost)
    }
})

type Grant = { readonly host: number; readonly route: RateRoute; readonly requestId: string; readonly granted: number }

/**
 * Several hosts that share one server's view of a Fluxer bucket. Reports arrive in any order. With losses, hosts skip
 * reports, some of them without having sent the request, and one host dies with everything it had in flight. Returns how
 * many requests Fluxer refused, how many grants were never reported and the longest wait with nothing in flight
 */
function driveServer(seed: number, losses: boolean) {
    const rng = prng(seed)
    // With a limit of 2, a single slow request can outlast the bucket's whole reset, which no answer can show in time
    const limit = rng.pick([5, 10, 20])
    const windowMs = rng.pick([2_000, 10_000])
    const template = "channel:message:create::channel_id"
    const routes = [
        rateRoute("POST", "/channels/10/messages", "10"),
        rateRoute("PATCH", "/channels/10/messages/1", "10"),
    ]
    const limits = new RateLimits()
    const take = fluxerBucket(limit, windowMs)
    const travelling: Grant[] = []
    const reporting: (Grant & { readonly answer: ReturnType<typeof take> })[] = []
    const concurrency = Math.min(limit, 16)
    const hosts = [0, 1, 2]
    let now = 0
    let refused = 0
    let lost = 0
    let longestIdle = 0

    const send = (host: number, route: RateRoute) =>
        travelling.push({ host, route, requestId: limits.reserveRemote(route, now), granted: now })
    const arrive = (index: number) => {
        const [grant] = travelling.splice(index, 1)
        const answer = take(now)
        if (!answer.allowed) refused++
        reporting.push({ ...grant!, answer })
    }
    const report = (index: number) => {
        const [{ route, requestId, answer }] = reporting.splice(index, 1) as [(typeof reporting)[number]]
        limits.observe(
            limits.beginRemote(route, requestId, now),
            headerResponse({ template, limit, remaining: answer.remaining, resetAfter: answer.resetMs / 1_000 }),
            now,
        )
    }
    const lose = (index: number) => {
        lost++
        if (index < travelling.length) {
            travelling.splice(index, 1)
            if (rng.chance(0.5) && !take(now).allowed) refused++
        } else reporting.splice(index - travelling.length, 1)
    }

    for (const route of routes) {
        send(0, route)
        arrive(0)
        report(0)
    }
    const death = losses ? 100 + rng.below(200) : Infinity
    for (let step = 0; step < 400; step++) {
        if (step === death) {
            const dead = hosts.pop()
            for (let index = travelling.length + reporting.length - 1; index >= 0; index--)
                if ((travelling[index] ?? reporting[index - travelling.length])!.host === dead) lose(index)
        }
        const action = rng.below(100)
        const open = travelling.length + reporting.length
        if (action < 45) {
            const route = rng.pick(routes)
            if (open < concurrency && limits.wait(route.key, now) === 0) send(rng.pick(hosts), route)
        } else if (action < 65) {
            if (travelling.length > 0) arrive(rng.below(travelling.length))
        } else if (action < 85) {
            if (reporting.length > 0) report(rng.below(reporting.length))
        } else if (losses && action < 88) {
            if (open > 0) lose(rng.below(open))
        } else {
            const step = rng.below(Math.ceil((windowMs / limit) * 1.5))
            // A request reaches Fluxer within half a refill, and its report comes within one
            const older = ({ granted }: Grant, refills: number) => now + step - granted >= (windowMs / limit) * refills
            for (let index = travelling.length - 1; index >= 0; index--)
                if (older(travelling[index]!, 0.5)) arrive(index)
            for (let index = reporting.length - 1; index >= 0; index--) if (older(reporting[index]!, 1)) report(index)
            now += step
        }
        if (travelling.length + reporting.length === 0) {
            const wait = limits.wait(routes[0]!.key, now)
            longestIdle = Math.max(longestIdle, wait === 0 ? 0 : wait - now)
        }
    }
    while (travelling.length > 0) arrive(0)
    while (reporting.length > 0) report(0)
    // Every lost grant is overdue and Fluxer's bucket is empty again, so the whole limit is free
    now += 40_000
    let free = 0
    while (free < limit && limits.wait(routes[0]!.key, now) === 0) {
        send(0, routes[0]!)
        arrive(0)
        report(0)
        free++
    }
    return { refused, lost, longestIdle, refillMs: Math.ceil(windowMs / (limit - 1)), free, limit }
}

test("a coordinator server follows Fluxer's refills without one refused request, whatever order reports arrive in", () => {
    for (let trial = 0; trial < rateLimitTrials * 5; trial++) {
        const seed = (baseSeed + 200_000 + trial * 17) >>> 0
        const { refused, longestIdle, refillMs, free, limit } = driveServer(seed, false)
        expect(refused, `seed=${seed}`).toBe(0)
        // With every report in, a wait never lasts longer than the longest time one refill can take
        expect(longestIdle, `seed=${seed}: idle wait`).toBeLessThanOrEqual(refillMs)
        expect(free, `seed=${seed}: free after a pause`).toBe(limit)
    }
})

test("a coordinator server lets a grant without a report cost at most one refusal and frees it in time", () => {
    for (let trial = 0; trial < rateLimitTrials * 5; trial++) {
        const seed = (baseSeed + 300_000 + trial * 17) >>> 0
        const { refused, lost, free, limit } = driveServer(seed, true)
        expect(refused, `seed=${seed} lost=${lost}`).toBeLessThanOrEqual(lost)
        expect(free, `seed=${seed}: free after a pause`).toBe(limit)
    }
})

test("a coordinator server keeps a bounded number of grants without a report", () => {
    const limits = new RateLimits()
    const routes = Array.from({ length: 3_000 }, (_, index) =>
        rateRoute("POST", `/channels/${1_000 + index}/messages`, String(1_000 + index)),
    )
    for (const route of routes) limits.reserveRemote(route, 0)
    expect(limits.inspect().flights).toBe(2_048)
    limits.reserveRemote(routes[0]!, 60_000)
    expect(limits.inspect().flights).toBe(1)
    limits.clear()
    expect(limits.inspect().flights).toBe(0)
})
