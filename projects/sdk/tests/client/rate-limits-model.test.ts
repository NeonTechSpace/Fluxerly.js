/*
 * Seeded stateful model tests for RateLimits and RestAdmission.
 * Drives randomized sequences of begin, out-of-order observe, pause, reserve, acquire, cancellation,
 * pauseGlobal, pauseClient, responded, capacity overflow (> 2048), clock jumps and close, checking
 * universal state-machine invariants after every single step. Also runs RateLimits against a copy of Fluxer's bucket, for
 * one client and for a coordinator server that several hosts share, compares how long RestAdmission holds requests back
 * with what version 1015.0.0 did, and runs a long job against a limit in front of Fluxer that does not identify itself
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
    readonly status?: number
}): Response {
    const headers: Record<string, string> = {}
    if (options.malformedBucket) headers["x-ratelimit-bucket"] = "bad header value!"
    else if (options.template !== undefined) headers["x-ratelimit-bucket"] = hashTemplate(options.template)
    if (options.remaining !== undefined) headers["x-ratelimit-remaining"] = String(options.remaining)
    if (options.resetAfter !== undefined) headers["x-ratelimit-reset-after"] = String(options.resetAfter)
    if (options.limit !== undefined) headers["x-ratelimit-limit"] = String(options.limit)
    return new Response(null, { status: options.status ?? (options.remaining === 0 ? 429 : 204), headers })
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

    /** Move to the next timer and run it. False when no timer is left */
    step(): boolean {
        let next: LogicalTimer | undefined
        let deadline = Infinity
        for (const [timer, entry] of this.#entries)
            if (entry.deadline < deadline) {
                next = timer
                deadline = entry.deadline
            }
        const entry = next && this.#entries.get(next)
        if (!next || !entry) return false
        this.#entries.delete(next)
        this.#now = Math.max(this.#now, deadline)
        entry.callback()
        return true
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
        const retryMs = allowed ? 0 : Math.max(1, Math.ceil(((level + 1 - limit) * windowMs) / limit))
        return { allowed, remaining: allowed ? Math.max(0, Math.floor(limit - level + 1e-9)) : 0, resetMs, retryMs }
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
            // With every answer in, a wait lasts for one refill. Answers from a nearly unused bucket bound that time only by
            // twice its real length
            const wait = limits.wait(routes[0]!.key, now)
            expect(wait === 0 ? 0 : wait - now, `seed=${seed} step=${step}: idle wait`).toBeLessThanOrEqual(
                Math.ceil((2 * windowMs) / limit),
            )
        }
    }
    return { refused, lost }
}

test("RateLimits follows Fluxer's refills without one refused request, whatever order answers arrive in", () => {
    const seeds = Array.from({ length: rateLimitTrials * 5 }, (_, trial) => (baseSeed + 9_000 + trial * 17) >>> 0)
    // Rare orders that led to a refusal or a longer wait before: A test after a full reset that passed while another
    // request was still on its way, and tests that followed several requests without an answer
    for (const seed of [391, 748, 847, 890, 1_192, 1_797, 13_493, 54_379, ...seeds])
        expect(drive(seed, false).refused, `seed=${seed}`).toBe(0)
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

interface ModelRequest {
    readonly at: number
    /** Time until Fluxer counts it, and from then until its answer arrives */
    readonly up: number
    readonly down: number
    /** What gets lost, and how long until the client notices */
    readonly lost: "request" | "answer" | undefined
    readonly lostMs: number
}
interface Traffic {
    /** Chance that an answer takes seconds, and that a request gets none */
    readonly slow: number
    readonly lost: number
    /** Requests for each one that Fluxer allows, spread evenly. Without it they come in bursts after quiet times */
    readonly overload?: number
    /** How long a caller waits for its request, without a limit by default */
    readonly giveUpMs?: number
}
const trafficWindowMs = 10_000

/** Bursts of up to the whole limit, each after a quiet time in which Fluxer refills most of it, or a steady overload */
function modelTraffic(seed: number, limit: number, { slow, lost, overload }: Traffic): readonly ModelRequest[] {
    const rng = prng(seed)
    const request = (at: number): ModelRequest => ({
        at,
        up: 5 + rng.next() * 95,
        down: rng.chance(slow) ? 500 + rng.next() * 7_500 : 10 + rng.next() * 140,
        lost: rng.chance(lost) ? rng.pick(["request", "answer"] as const) : undefined,
        lostMs: 20 + rng.next() * 480,
    })
    if (overload !== undefined)
        return Array.from({ length: 12 * limit }, (_, index) => request((index * trafficWindowMs) / limit / overload))
    let at = 0
    return Array.from({ length: 20 }, () => {
        const size = 1 + rng.below(limit)
        const burst = Array.from({ length: size }, () => request(at))
        at += (size / limit) * trafficWindowMs * (0.8 + rng.next() * 0.8)
        return burst
    }).flat()
}

/** Send traffic through RestAdmission to one Fluxer bucket, and report how long requests waited and what became of them */
async function admit(requests: readonly ModelRequest[], limit: number, concurrency: number, giveUpMs = Infinity) {
    const scheduler = new ManualLogicalScheduler()
    const admission = new RestAdmission(scheduler.asLogicalScheduler(), {
        concurrency,
        concurrencyScales: false,
        mediaConcurrency: 1,
        maxQueued: requests.length,
        queuedJsonMaxBytes: 1,
        defaultTimeoutMs: 30_000,
    })
    const route = rateRoute("POST", "/channels/10/messages", "10")
    const take = fluxerBucket(limit, trafficWindowMs)
    const result = { waits: [] as number[], refused: 0, answered: 0, ended: 0 }
    const after = (ms: number, run: () => void) => scheduler.set(run, ms, "model")
    const send = async (request: ModelRequest, until: number) => {
        const deadline = request.at + giveUpMs
        const admitted = await Effect.runPromiseExit(
            admission.acquire({ route: route.key, bytes: 0, until, deadline: until === 0 ? deadline : Infinity }),
        )
        if (Exit.isFailure(admitted)) return void result.ended++
        const release = admitted.value
        const sent = scheduler.now()
        const attempt = admission.rates.begin(route, undefined, release)
        let open = true
        const close = () => {
            if (!open) return false
            open = false
            scheduler.clear(givingUp)
            return true
        }
        const end = () => {
            if (!close()) return
            release()
            result.waits.push(sent - request.at)
            result.ended++
        }
        const givingUp = giveUpMs === Infinity ? undefined : after(Math.max(0, deadline - sent), end)
        after(request.up, () => {
            if (request.lost === "request") return after(request.lostMs, end)
            const { allowed, remaining, resetMs, retryMs } = take(scheduler.now())
            if (!allowed) result.refused++
            if (request.lost === "answer") return after(request.lostMs, end)
            after(request.down, () => {
                if (!open) return
                const now = scheduler.now()
                const target = admission.rates.observe(
                    attempt,
                    headerResponse({
                        template: "channel:message:create::channel_id",
                        limit,
                        remaining,
                        resetAfter: resetMs / 1_000,
                        status: allowed ? 204 : 429,
                    }),
                    now,
                )
                admission.responded(release)
                if (allowed) {
                    result.answered++
                    return end()
                }
                admission.rates.pause(target, now + retryMs, now, attempt.sequence)
                close()
                release()
                void send(request, now + retryMs)
            })
        })
    }
    for (const request of requests) after(request.at, () => void send(request, 0))
    while (scheduler.step()) await new Promise((resolve) => setImmediate(resolve))
    expect(result.ended, "every request ends").toBe(requests.length)
    return result
}

/**
 * What the same traffic met with version 1015.0.0, as limit per 10 seconds, API request slots, mean wait and longest wait
 * in milliseconds, requests that Fluxer refused and requests that got an answer
 */
const published: Record<string, Traffic & { readonly rows: readonly (readonly number[])[] }> = {
    "bursts with fast answers": {
        slow: 0,
        lost: 0,
        rows: [
            [5, 4, 24, 2014, 0, 281],
            [5, 16, 20, 2014, 0, 281],
            [10, 4, 86, 2566, 0, 503],
            [10, 16, 40, 3122, 0, 503],
            [20, 4, 151, 1158, 0, 999],
            [20, 16, 12, 1055, 0, 999],
            [30, 4, 266, 931, 0, 1574],
            [30, 16, 25, 358, 0, 1574],
        ],
    },
    "bursts with some slow answers": {
        slow: 1 / 12,
        lost: 0,
        rows: [
            [5, 4, 89, 7794, 0, 281],
            [5, 16, 48, 2014, 0, 281],
            [10, 4, 122, 7319, 0, 503],
            [10, 16, 49, 3122, 0, 503],
            [20, 4, 192, 7464, 0, 999],
            [20, 16, 23, 6764, 0, 999],
            [30, 4, 406, 6223, 0, 1574],
            [30, 16, 42, 6136, 0, 1574],
        ],
    },
    "bursts with some lost requests": {
        slow: 0,
        lost: 1 / 10,
        rows: [
            [5, 4, 174, 8178, 0, 286],
            [5, 16, 68, 6885, 0, 286],
            [10, 4, 69, 9166, 0, 460],
            [10, 16, 5, 227, 0, 460],
            [20, 4, 180, 1139, 0, 986],
            [20, 16, 73, 9594, 0, 986],
            [30, 4, 308, 1261, 0, 1435],
            [30, 16, 55, 9368, 0, 1435],
        ],
    },
    "bursts with slow answers and lost requests": {
        slow: 1 / 12,
        lost: 1 / 10,
        rows: [
            [5, 4, 210, 10811, 0, 286],
            [5, 16, 121, 6391, 0, 286],
            [10, 4, 168, 9121, 0, 460],
            [10, 16, 62, 4187, 0, 460],
            [20, 4, 287, 6544, 0, 986],
            [20, 16, 96, 6804, 0, 986],
            [30, 4, 452, 5235, 0, 1435],
            [30, 16, 166, 11522, 0, 1435],
        ],
    },
    "overload with the default timeout": {
        slow: 1 / 30,
        lost: 0,
        overload: 1.4,
        giveUpMs: 30_000,
        rows: [
            [5, 4, 10770, 27776, 0, 120],
            [5, 16, 10718, 33209, 4, 119],
            [10, 4, 9526, 26400, 0, 236],
            [10, 16, 9523, 26400, 0, 236],
            [20, 4, 9144, 26780, 0, 465],
            [20, 16, 9075, 26771, 0, 465],
            [30, 4, 9016, 23120, 0, 695],
            [30, 16, 8962, 25005, 0, 696],
        ],
    },
    "overload with answers slower than the timeout": {
        slow: 1,
        lost: 0,
        overload: 1.4,
        giveUpMs: 5_000,
        rows: [
            [5, 4, 1714, 9878, 6, 43],
            [5, 16, 1714, 9878, 6, 43],
            [10, 4, 2213, 4978, 0, 50],
            [10, 16, 1611, 4998, 2, 61],
            [20, 4, 3325, 4920, 0, 53],
            [20, 16, 1306, 4971, 0, 120],
            [30, 4, 4012, 4998, 5, 35],
            [30, 16, 1760, 4990, 0, 158],
        ],
    },
}

test.each(Object.keys(published))("%s: requests fare no worse than with version 1015.0.0", async (name) => {
    const { rows, ...traffic } = published[name]!
    const worse = await Promise.all(
        rows.map(async ([limit = 0, slots = 0, mean = 0, longest = 0, refused = 0, answered = 0]) => {
            // The seeds stay the same, because the published numbers belong to them
            const seeds = Array.from({ length: traffic.overload ? 2 : 5 }, (_, seed) => (seed + 1) * 7_919 + limit)
            const runs = await Promise.all(
                seeds.map((seed) => admit(modelTraffic(seed, limit, traffic), limit, slots, traffic.giveUpMs)),
            )
            const waits = runs.flatMap((run) => run.waits)
            const total = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0)
            const now = {
                mean: Math.round(total(waits) / waits.length),
                longest: Math.round(Math.max(...waits)),
                refused: total(runs.map((run) => run.refused)),
                answered: total(runs.map((run) => run.answered)),
            }
            const fine =
                now.mean <= mean * 1.2 + 20 &&
                now.longest <= longest * 1.25 + 100 &&
                now.refused <= refused &&
                now.answered >= answered
            return fine ? [] : [{ limit, slots, now, before: { mean, longest, refused, answered } }]
        }),
    )
    expect(worse.flat()).toEqual([])
})

/**
 * A long job of one client behind a proxy that lets an address send 300 requests a minute and then refuses all of them
 * for five minutes, without naming its limit. Returns how often the job ran into the limit and how long it took
 */
async function jobBehindProxy(requests: number) {
    const scheduler = new ManualLogicalScheduler()
    const admission = new RestAdmission(scheduler.asLogicalScheduler())
    const accepted: number[] = []
    let blockedUntil = 0
    let blocks = 0
    let left = requests
    const wait = (ms: number) => new Promise<void>((done) => scheduler.set(done, ms, "model"))
    const worker = async () => {
        while (left > 0) {
            const release = await Effect.runPromise(admission.acquire({ route: "job", bytes: 0 }))
            await wait(100)
            const now = scheduler.now()
            while (accepted.length > 0 && accepted[0]! <= now - 60_000) accepted.shift()
            if (now >= blockedUntil && accepted.length >= 300) {
                blockedUntil = now + 300_000
                blocks++
            }
            if (now < blockedUntil) admission.pauseClient(blockedUntil, 0, release)
            else {
                accepted.push(now)
                left--
                admission.responded(release)
            }
            release()
        }
    }
    let running = true
    const job = Promise.all([worker(), worker(), worker(), worker()]).finally(() => (running = false))
    while (running) {
        await new Promise((next) => setImmediate(next))
        if (running) scheduler.step()
    }
    await job
    return { blocks, minutes: scheduler.now() / 60_000 }
}

test("a long job does not run into an unidentified limit again and again", async () => {
    // At full speed, 2,000 requests would meet the limit six times and take over 30 minutes
    const { blocks, minutes } = await jobBehindProxy(2_000)
    expect(blocks).toBe(1)
    expect(minutes).toBeLessThan(15)
})
