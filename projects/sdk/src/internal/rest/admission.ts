/**
 * REST admission for one client: The bounded request queue, active-request slots, learned rate-limit waits and the
 * shared global pause.
 * Invariant: Admission coordinates requests and rate state within one client. The only state that crosses processes is
 * a global pause Fluxer declared, which a supervised child shares with the other children of its supervisor. A 429 that
 * names no limiter pauses this client only and slows it down for a while after that. A request waits in the
 * queue only while count and JSON-byte budgets allow it and no learned wait outlasts its deadline or leaves it less time
 * than the fastest recent answer took, media transfers use their own slots so upload sources cannot starve their own
 * reads, and closure fails every waiting request.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { ClientClosedError } from "#sdk/errors"
import { maximumTimerMs } from "../clock.js"
import { mapCause } from "../effect-failures.js"
import type { LogicalScheduler, LogicalTimer } from "../logical-scheduler.js"
import { RateLimits, type RateReservation } from "../rate-limits.js"
import { RestFailure, restFailures } from "./classify.js"
import { concurrencyPerShard, defaultRestConfiguration, maximumConcurrency, type RestConfiguration } from "./options.js"
import { SlowerPace } from "./slower-pace.js"

/** Longest client pause that repeated unidentified 429s grow to, unless a 429 itself asks for longer */
const maximumUnidentifiedPauseMs = 60_000
/** Most jitter added to a grown unidentified pause */
const maximumUnidentifiedJitterMs = 1_000
/** How much one slower request raises the fastest recent answer time, so a lasting slowdown shows after a few of them */
const fastestAnswerGrowth = 1.25
/** A rate limit that holds queued requests this long is reported, so short waits stay quiet */
const rateLimitHoldReportMs = 1_000

/** Facts reported when local rate-limit admission proactively holds a queued request before sending */
export interface ProactiveRateLimitWait {
    readonly waitMs: number
    readonly global: boolean
    readonly pause: "client" | "bucket"
}

type Pending = {
    route: string
    /** Method and route template for reports, without IDs */
    group: string | undefined
    bytes: number
    until: number
    deadline: number
    rateLimited: boolean
    media: boolean
    /** Whether this request may become the probe that ends an unidentified pause */
    probe: boolean
    /** Slot index inside RestAdmission.#queue while waiting, or -1 once removed */
    queuedIndex: number
    /** Logical time already accounted for by an earlier rate-limit observation, to avoid double reporting */
    reportedWaitUntil: number
    /** Logical time when an in-flight unidentified-limit probe first held this entry after any global pause ended */
    probeHeldAt: number | undefined
    /** Callback fired when admission proactively defers this entry behind a local rate limit */
    onRateLimitWait: ((wait: ProactiveRateLimitWait) => void) | undefined
    /** Slot release handed to this entry once #pump grants it, so cancellation can release it */
    release: AdmissionRelease | undefined
    resume: (effect: Effect.Effect<() => void, RestFailure | ClientClosedError>) => void
}

/**
 * Releases an admitted request's slot. Safe to call more than once. Each admission returns its own function, which
 * also identifies that attempt when it reports a response, so only the selected probe can end a recovery
 */
export type AdmissionRelease = (() => void) & RateReservation & { answered?: boolean }

/** Where a waiting request goes and what it charges */
export interface AdmissionRequest {
    /** Rate-limit route key the request reserves when it enters */
    readonly route: string
    /** Method and route template, such as "POST /channels/:id/messages", named in rate-limit hold reports */
    readonly group?: string
    /** JSON bytes charged against the queue budget while it waits */
    readonly bytes: number
    /** Logical time before which it may not enter, used for retry backoff */
    readonly until?: number
    /**
     * Logical deadline of the request. When a learned route or global wait lasts until then, or leaves less time than the
     * fastest recent answer took, the request fails at once with reason rateLimit and the remaining wait
     */
    readonly deadline?: number
    /** Whether learned route and global waits apply. Discovery and media reads are not rate limited */
    readonly rateLimited?: boolean
    /** Whether it uses a media transfer slot instead of an API request slot */
    readonly media?: boolean
    /**
     * Whether this request may become the probe that ends an unidentified pause, true by default. A signed storage PUT
     * answers for another host, so it still waits for the pause and for a probe in flight, but its response neither
     * ends the recovery nor resets the growing pause
     */
    readonly probe?: boolean
    /** Logical timestamp already reported as a rate-limit wait for this request, such as a 429 retry or coordinator hold */
    readonly reportedWaitUntil?: number
    /** Optional callback notified when admission proactively defers this request behind a local rate limit */
    readonly onRateLimitWait?: ((wait: ProactiveRateLimitWait) => void) | undefined
}

/** Recovery state after a 429 that did not identify its limit, holding the queue behind one probe */
export type ProbeState =
    | { readonly kind: "none" }
    | { readonly kind: "needed"; readonly repeats: number }
    | { readonly kind: "inFlight"; readonly repeats: number; readonly attempt: AdmissionRelease }

/** Queued requests that wait for a rate limit, as diagnostics and the ratelimit.queueHeld record report them */
export interface RateLimitHold {
    readonly reason: "global" | "client" | "route"
    readonly requests: number
    readonly waitMs: number
    readonly route: string | null
}

/** A hold by the slower pace after an unidentified limit is reported apart from the pause itself, which also has reason client */
type HoldKind = RateLimitHold["reason"] | "slowed"

export class RestAdmission {
    readonly #queue: (Pending | undefined)[] = []
    #head = 0
    #queued = 0
    #pumping = 0
    #pumpPending = false
    #bytes = 0
    #active = 0
    #activeMedia = 0
    /** How long the fastest of the recent API requests took, in milliseconds. Infinity until one got an answer */
    #fastestAnswerMs = Infinity
    #timer: LogicalTimer | undefined
    #closed = false
    #globalUntil = 0
    /** What set #globalUntil: A global limit Fluxer declared, or a client pause after a 429 that named no limit */
    #pauseKind: "global" | "client" = "global"
    /** Timer that reports a rate-limit hold once it has lasted rateLimitHoldReportMs */
    #holdTimer: LogicalTimer | undefined
    /**
     * The reason of the hold that #holdTimer waits to report or that was already reported, until no queued request
     * waits for a rate limit. A hold whose reason changes, such as a global pause that starts during a route backlog,
     * waits its own second and is reported again
     */
    #holdReason: HoldKind | undefined
    /** After an unidentified pause, one request probes before the queue is released */
    #probe: ProbeState = { kind: "none" }
    /** After an unidentified pause, requests go on more slowly than the speed that met the limit */
    readonly #pace = new SlowerPace()
    /** API request slots: The configured concurrency, or the default scaled with the local shard count */
    #concurrency: number
    /** Learned buckets and aliases for this client's routes */
    readonly rates = new RateLimits()

    constructor(
        private readonly logical: LogicalScheduler,
        /** Slot, queue and byte limits, defaulting to the built-in limits */
        private readonly settings: RestConfiguration = defaultRestConfiguration,
        /** Called when a request fails with busy because the queue budgets are full */
        private readonly onBusy: () => void = () => {},
        /** Receives each longer global pause learned from Fluxer, in milliseconds from now, to share with other processes */
        private readonly shareGlobalPause?: (waitMs: number) => void,
        /**
         * Called once for each time rate limits hold queued requests for rateLimitHoldReportMs or longer, with the most
         * requests a minute when only the slower pace after an unidentified limit holds them
         */
        private readonly onHold: (hold: RateLimitHold, slowedTo?: number) => void = () => {},
    ) {
        this.#concurrency = settings.concurrency
    }

    /**
     * Size the default API request slots for the local shard count, four per shard up to 64. An explicit
     * rest.concurrency stays as configured
     */
    scaleConcurrency(localShards: number) {
        if (!this.settings.concurrencyScales) return
        this.#concurrency = Math.min(maximumConcurrency, concurrencyPerShard * Math.max(1, localShards))
        this.#pump()
    }

    diagnostics() {
        return {
            activeRequests: this.#active + this.#activeMedia,
            activeCapacity: this.#concurrency + this.settings.mediaConcurrency,
            queuedRequests: this.#queued,
            queuedCapacity: this.settings.maxQueued,
            queuedJsonBytes: this.#bytes,
            queuedJsonByteCapacity: this.settings.queuedJsonMaxBytes,
            rateLimitHold: this.rateLimitHold(),
        }
    }

    /** Most requests a minute after an unidentified limit, or undefined while this client is not slowed */
    slowedTo(): number | undefined {
        const perMinute = this.#pace.perMinute(this.logical.now())
        return perMinute === undefined ? undefined : Math.floor(perMinute)
    }

    /** Read-only view of the unidentified-limit probe state machine for verification */
    get probeState(): ProbeState {
        return this.#probe
    }

    /**
     * Why queued requests wait for a rate limit now, or null when none does. A request that also waits for a slot
     * counts too. The longest known wait is reported, and the route group is the one with the most requests waiting
     * for their own route limit
     */
    rateLimitHold(): RateLimitHold | null {
        if (this.#queued === 0) return null
        const now = this.logical.now()
        const paused = this.#globalUntil > now
        const probing = this.#probe.kind === "inFlight"
        const paceUntil = this.#pace.until(now)
        let requests = 0
        let until = now
        let groups: Map<string, number> | undefined
        for (let index = this.#head; index < this.#queue.length; index++) {
            const item = this.#queue[index]
            if (item === undefined || !item.rateLimited) continue
            const routeUntil = this.rates.wait(item.route, now)
            const slowed = item.probe && paceUntil > now
            if (!paused && !probing && !slowed && routeUntil === 0) continue
            requests++
            until = Math.max(until, this.#globalUntil, routeUntil, slowed ? paceUntil : 0)
            if (routeUntil > now && item.group !== undefined) {
                groups ??= new Map()
                groups.set(item.group, (groups.get(item.group) ?? 0) + 1)
            }
        }
        if (requests === 0) return null
        let route: string | null = null
        let most = 0
        if (groups !== undefined) {
            for (const [group, count] of groups)
                if (count > most) {
                    route = group
                    most = count
                }
        }
        return Object.freeze({
            reason: paused ? this.#pauseKind : probing || paceUntil > now ? "client" : "route",
            requests,
            waitMs: Math.ceil(until - now),
            route,
        })
    }

    /** Whether one more request with these JSON bytes fits the queue budgets now */
    hasRoom(bytes: number): boolean {
        return this.#queued < this.settings.maxQueued && bytes <= this.settings.queuedJsonMaxBytes - this.#bytes
    }

    #enqueue(entry: Pending) {
        entry.queuedIndex = this.#queue.length
        this.#queue.push(entry)
        this.#queued++
    }

    #remove(entry: Pending): boolean {
        const index = entry.queuedIndex
        if (index === -1) return false
        this.#queue[index] = undefined
        entry.queuedIndex = -1
        this.#queued--
        if (index === this.#head) {
            while (this.#head < this.#queue.length && this.#queue[this.#head] === undefined) this.#head++
        }
        if (this.#pumping === 0) {
            if (this.#queued === 0) {
                this.#queue.length = 0
                this.#head = 0
            } else {
                while (this.#queue.length > this.#head && this.#queue[this.#queue.length - 1] === undefined) {
                    this.#queue.pop()
                }
            }
        }
        return true
    }

    #compact() {
        if (this.#pumping > 0) return
        if (this.#queued === 0) {
            this.#queue.length = 0
            this.#head = 0
            return
        }
        while (this.#head < this.#queue.length && this.#queue[this.#head] === undefined) this.#head++
        while (this.#queue.length > this.#head && this.#queue[this.#queue.length - 1] === undefined) {
            this.#queue.pop()
        }
        if (this.#queue.length >= 64 && this.#queued * 2 <= this.#queue.length) {
            let write = 0
            for (let read = this.#head; read < this.#queue.length; read++) {
                const item = this.#queue[read]
                if (item === undefined) continue
                item.queuedIndex = write
                this.#queue[write++] = item
            }
            this.#queue.length = write
            this.#head = 0
        }
    }

    /**
     * Hold every rate-limited route until the given logical time, keeping any later pause. A longer pause learned from
     * Fluxer goes to shareGlobalPause, while one shared by another process is not passed on again
     */
    pauseGlobal(until: number, shared = false) {
        if (until <= this.#globalUntil) return
        this.#globalUntil = until
        this.#pauseKind = "global"
        if (!shared) this.shareGlobalPause?.(Math.ceil(until - this.logical.now()))
        // A call already queued whose deadline ends inside the new pause fails now with the wait, and the hold report
        // starts even when no slot frees
        this.#pump()
    }

    /** Extend the pause for a 429 that named no limit, which stays in this client */
    #pauseUnidentified(until: number) {
        if (until <= this.#globalUntil) return
        this.#globalUntil = until
        this.#pauseKind = "client"
    }

    /**
     * Hold every rate-limited route of this client for a 429 that did not identify its limiter, and return the logical
     * time the pause ends. Fluxer did not declare the limit global, so the pause is not shared with other processes.
     * The first such 429 pauses until the time it asked for, and so do others answered during that pause. Each probe
     * that meets another one before a probe succeeds doubles the
     * pause it asked for, up to a minute unless it asked for longer, and adds up to a tenth of the pause, at most one
     * second, of jitter drawn from random, a number from 0 up to 1. When the pause ends, one API request probes the limit
     * and the others wait for its response, then go on at the slower pace of SlowerPace. The attempt is the release
     * function of the request that received the 429
     */
    pauseClient(until: number, random: number, attempt?: AdmissionRelease): number {
        const now = this.logical.now()
        const asked = Math.max(0, until - now)
        // During a recovery, only the selected probe's answer says something new about the limit. Requests that were
        // already sent when the pause began only keep the pause at least as long as they ask
        let repeats: number
        switch (this.#probe.kind) {
            case "none":
                repeats = 0
                this.#pace.refused(now)
                break
            case "needed":
                this.#pauseUnidentified(until)
                return Math.max(until, this.#globalUntil)
            case "inFlight":
                if (attempt === undefined || attempt !== this.#probe.attempt) {
                    this.#pauseUnidentified(until)
                    return Math.max(until, this.#globalUntil)
                }
                repeats = this.#probe.repeats
                break
        }
        const grown =
            repeats === 0 ? asked : Math.max(asked, Math.min(maximumUnidentifiedPauseMs, asked * 2 ** repeats))
        const jitter =
            repeats === 0 ? 0 : Math.floor(random * Math.min(maximumUnidentifiedJitterMs, Math.floor(grown / 10)))
        this.#probe = { kind: "needed", repeats: repeats + 1 }
        this.#pauseUnidentified(now + grown + jitter)
        return Math.max(until, this.#globalUntil)
    }

    /**
     * A response that was not an unidentified 429 arrived for the attempt with this release function. When that attempt
     * is the current probe, it ends the recovery and releases the queue. Any other response, such as one to a request
     * sent before the pause began, says nothing about the limit and is ignored
     */
    responded(attempt?: AdmissionRelease) {
        if (attempt !== undefined) attempt.answered = true
        if (this.#probe.kind !== "inFlight" || attempt === undefined || attempt !== this.#probe.attempt) return
        this.#probe = { kind: "none" }
        this.#pace.resumed(this.logical.now())
        this.#pump()
    }

    /** Replace a tentative hold with a real debit only if no newer local pause arrived during coordination */
    confirmGrant(route: string, attempt: AdmissionRelease, now: number): boolean {
        attempt.finish?.(now)
        delete attempt.finish
        if (this.#globalUntil > now || this.rates.wait(route, now) > now) return false
        if (this.#probe.kind !== "none" && (this.#probe.kind !== "inFlight" || this.#probe.attempt !== attempt))
            return false
        this.rates.reserve(route, now, attempt)
        this.rates.depart(route, attempt)
        this.#pace.sent(now)
        return true
    }

    #notifyProactiveWait(item: Pending, limited: number, now: number) {
        if (limited <= now || limited <= item.reportedWaitUntil) return
        item.reportedWaitUntil = limited
        if (item.onRateLimitWait === undefined) return
        const clientWide = this.#globalUntil >= limited
        try {
            item.onRateLimitWait({
                waitMs: Math.ceil(limited - now),
                global: clientWide && this.#pauseKind === "global",
                pause: clientWide ? "client" : "bucket",
            })
        } catch {
            // allow-silent: Observer failures reporting a proactive wait must never abort queue pumping or timer re-arming
        }
    }

    #grantSlot(item: Pending, now: number): boolean {
        const probeHeldAt = item.probeHeldAt
        const reportProbeWait =
            probeHeldAt !== undefined && item.reportedWaitUntil === 0 && item.onRateLimitWait !== undefined
        if (reportProbeWait) item.reportedWaitUntil = now
        if (!this.#remove(item)) return false
        this.#bytes -= item.bytes
        if (item.media) this.#activeMedia++
        else this.#active++
        let released = false
        const release: AdmissionRelease = () => {
            if (released) return
            released = true
            if (item.media) this.#activeMedia--
            else this.#active--
            if (item.rateLimited && item.probe)
                this.#learnAnswerTime(this.logical.now() - now, release.answered === true)
            release.finish?.(this.logical.now())
            this.rates.land(release)
            // A probe that ended without a response, such as after a network failure, passes the probe on. A probe
            // that already answered, or whose recovery a newer pause replaced, no longer owns it
            if (this.#probe.kind === "inFlight" && this.#probe.attempt === release) {
                this.#probe = { kind: "needed", repeats: this.#probe.repeats }
            }
            this.#pump()
        }
        const coordinated = item.probe && this.settings.rateLimitCoordinator !== undefined
        const exhausted = item.rateLimited && this.rates.reserve(item.route, now, release, coordinated)
        // A signed storage PUT spends nothing at Fluxer, and a coordinated request departs once its grant is confirmed
        if (item.rateLimited && item.probe) {
            this.#pace.charge(now)
            if (!coordinated) {
                this.rates.depart(item.route, release)
                this.#pace.sent(now)
            }
        }
        if (item.rateLimited && item.probe && this.#probe.kind === "needed") {
            this.#probe = { kind: "inFlight", repeats: this.#probe.repeats, attempt: release }
        }
        item.release = release
        if (reportProbeWait) {
            const waitMs = Math.max(1, Math.ceil(now - probeHeldAt))
            try {
                item.onRateLimitWait!({ waitMs, global: false, pause: "client" })
            } catch {
                // allow-silent: Observer failures reporting a probe wait must never strand the granted fiber or abort pumping
            }
        }
        if (this.#closed) {
            release()
            item.resume(Effect.fail(new ClientClosedError()))
            return exhausted
        }
        item.resume(Effect.succeed(release))
        return exhausted
    }

    /** A request that ended without an answer, such as at its deadline, only shows that an answer takes longer than that */
    #learnAnswerTime(tookMs: number, answered: boolean) {
        if (answered || tookMs > this.#fastestAnswerMs)
            this.#fastestAnswerMs = Math.min(tookMs, this.#fastestAnswerMs * fastestAnswerGrowth)
    }

    /**
     * Whether a request that waited for a rate limit can still start before its deadline, but no recent answer came fast
     * enough for it. Sending it would spend a free request on a timeout with an unknown outcome
     */
    #tooLate(item: Pending, held: number, now: number): boolean {
        if (held <= now && item.reportedWaitUntil === 0) return false
        const start = Math.max(held, now)
        const expectedMs = this.#fastestAnswerMs === Infinity ? 0 : this.#fastestAnswerMs
        return start < item.deadline && start + expectedMs > item.deadline
    }

    #updateHold(
        now: number,
        hasQueuedRateLimited: boolean,
        hasPaceWait: boolean,
        hasRouteWait: boolean,
        bucketExhausted: boolean,
    ) {
        if (!hasQueuedRateLimited) {
            this.#trackHold(undefined)
        } else if (this.#globalUntil > now) {
            this.#trackHold(this.#pauseKind)
        } else if (this.#probe.kind === "inFlight") {
            this.#trackHold("client")
        } else if (hasPaceWait) {
            this.#trackHold("slowed")
        } else if (hasRouteWait) {
            this.#trackHold("route")
        } else if (bucketExhausted) {
            this.#trackHold(this.#holdKind(this.rateLimitHold()))
        } else {
            this.#trackHold(undefined)
        }
    }

    /** When the slower pace after an unidentified limit lets this request go. A signed storage PUT is not one of Fluxer's */
    #paceUntil(item: Pending, now: number): number {
        return item.rateLimited && item.probe ? this.#pace.until(now) : 0
    }

    #nextWakeupDelay(now: number): number | undefined {
        let earliest = Infinity
        for (let index = this.#head; index < this.#queue.length; index++) {
            const item = this.#queue[index]
            if (item === undefined) continue
            const slotFull = item.media
                ? this.#activeMedia >= this.settings.mediaConcurrency
                : this.#active >= this.#concurrency
            const probeHeld = item.rateLimited && this.#probe.kind === "inFlight"
            if (slotFull || probeHeld) continue
            const routeWait = item.rateLimited ? this.rates.wait(item.route, now) : 0
            const limited = item.rateLimited ? Math.max(this.#globalUntil, routeWait) : 0
            const until = Math.max(item.until, limited, this.#paceUntil(item, now))
            earliest = Math.min(earliest, until)
        }
        return earliest === Infinity ? undefined : Math.min(maximumTimerMs, Math.max(1, earliest - now))
    }

    #pump() {
        if (this.#pumping > 0) {
            this.#pumpPending = true
            return
        }
        this.#pumping++
        let completed = false
        try {
            do {
                this.#pumpPending = false
                this.#pumpOnce()
            } while (this.#pumpPending && !this.#closed)
            completed = true
        } finally {
            this.#pumping--
            this.#pumpPending = false
            this.#compact()
            if (!completed && !this.#closed && this.#queued > 0 && this.#timer === undefined) {
                const delay = this.#nextWakeupDelay(this.logical.now())
                if (delay !== undefined) {
                    this.#timer = this.logical.set(() => this.#pump(), delay, "REST admission queue")
                }
            }
        }
    }

    #pumpOnce() {
        this.logical.clear(this.#timer)
        this.#timer = undefined
        const now = this.logical.now()
        if (this.#closed) return
        if (this.#queued === 0) {
            this.#trackHold(undefined)
            return
        }
        let earliest = Infinity
        let hasQueuedRateLimited = false
        let hasPaceWait = false
        let hasRouteWait = false
        let bucketExhausted = false
        for (let index = this.#head; index < this.#queue.length; index++) {
            if (this.#closed) break
            const item = this.#queue[index]
            if (item === undefined) continue
            // A request that cannot enter in time for an answer would only time out, so it fails now with the remaining wait
            const routeFirm = item.rateLimited ? this.rates.wait(item.route, now, true) : 0
            const paceUntil = this.#paceUntil(item, now)
            const held = item.rateLimited ? Math.max(this.#globalUntil, routeFirm, paceUntil) : 0
            if (item.rateLimited && ((held > now && held >= item.deadline) || this.#tooLate(item, held, now))) {
                this.#remove(item)
                this.#bytes -= item.bytes
                item.resume(
                    Effect.fail(
                        new RestFailure({
                            reason: "rateLimit",
                            outcome: "notDispatched",
                            retryAfterMs: Math.max(0, Math.ceil(held - now)),
                        }),
                    ),
                )
                continue
            }
            // Source GETs must remain admissible while uploads await their lazy stream bodies. While one request probes
            // an unidentified limit, the other rate-limited requests wait for its response
            const slotFull = item.media
                ? this.#activeMedia >= this.settings.mediaConcurrency
                : this.#active >= this.#concurrency
            const probeHeld = item.rateLimited && this.#probe.kind === "inFlight"
            if (slotFull || probeHeld) {
                if (item.rateLimited) {
                    hasQueuedRateLimited = true
                    if (probeHeld && !slotFull && this.#globalUntil <= now && item.probeHeldAt === undefined)
                        item.probeHeldAt = now
                    if (paceUntil > now) hasPaceWait = true
                    if (!hasRouteWait && (routeFirm > now || this.rates.wait(item.route, now) > now))
                        hasRouteWait = true
                }
                continue
            }
            const routeWait = item.rateLimited ? this.rates.wait(item.route, now) : 0
            const limited = item.rateLimited ? Math.max(this.#globalUntil, routeWait) : 0
            const until = Math.max(item.until, limited, paceUntil)
            if (until > now) {
                earliest = Math.min(earliest, until)
                if (item.rateLimited) {
                    hasQueuedRateLimited = true
                    if (paceUntil > now) hasPaceWait = true
                    if (routeWait > now) hasRouteWait = true
                    this.#notifyProactiveWait(item, limited, now)
                }
                continue
            }
            if (this.#grantSlot(item, now)) bucketExhausted = true
        }
        if (this.#closed || this.#pumpPending) return
        this.logical.clear(this.#timer)
        this.#timer =
            earliest === Infinity
                ? undefined
                : this.logical.set(
                      () => this.#pump(),
                      Math.min(maximumTimerMs, Math.max(1, earliest - now)),
                      "REST admission queue",
                  )
        // The same rule as diagnostics, so a call that waits for both a slot and a rate limit counts as held
        this.#updateHold(now, hasQueuedRateLimited, hasPaceWait, hasRouteWait, bucketExhausted)
    }

    /**
     * Report a rate-limit hold once when it has lasted rateLimitHoldReportMs for one reason, and forget it once it
     * ends. A change of reason starts a new report timer, and the owner limits each reason to one log a minute
     */
    #trackHold(reason: HoldKind | undefined) {
        if (reason === this.#holdReason) return
        this.logical.clear(this.#holdTimer)
        this.#holdTimer = undefined
        this.#holdReason = reason
        if (reason === undefined) return
        this.#holdTimer = this.logical.set(
            () => {
                this.#holdTimer = undefined
                const hold = this.rateLimitHold()
                if (this.#closed) return
                // The reason changed without a queue change, such as a pause that ended while every slot was busy
                const kind = this.#holdKind(hold)
                if (hold === null || kind !== reason) {
                    this.#holdReason = undefined
                    this.#trackHold(kind)
                    return
                }
                this.onHold(hold, kind === "slowed" ? this.slowedTo() : undefined)
            },
            rateLimitHoldReportMs,
            "REST rate-limit hold report",
        )
    }

    #holdKind(hold: RateLimitHold | null): HoldKind | undefined {
        const paused = this.#globalUntil > this.logical.now() || this.#probe.kind === "inFlight"
        return hold?.reason === "client" && !paused ? "slowed" : hold?.reason
    }

    /** Wait for a slot. The returned function releases it, is safe to call more than once and identifies the attempt */
    acquire(request: AdmissionRequest): Effect.Effect<AdmissionRelease, RestFailure | ClientClosedError> {
        return this.withSlot(request, (release) => Effect.succeed(release), {
            shouldRelease: (exit) => Exit.isFailure(exit),
        })
    }

    /**
     * Wait for a slot with interruption enabled only while waiting and while running use, never between slot grant and
     * cleanup registration, so interruption cannot drop a granted slot or probe
     */
    withSlot<A, E, R, AE = RestFailure | ClientClosedError>(
        request: AdmissionRequest,
        use: (release: AdmissionRelease) => Effect.Effect<A, E, R>,
        options?: {
            readonly mapAcquireFailure?: (error: RestFailure | ClientClosedError) => AE
            readonly shouldRelease?: (exit: Exit.Exit<A, E>) => boolean
        },
    ): Effect.Effect<A, E | AE, R> {
        const {
            route,
            group,
            bytes,
            until = 0,
            deadline = Infinity,
            rateLimited = true,
            media = false,
            probe = true,
            reportedWaitUntil = 0,
            onRateLimitWait,
        } = request
        const mapAcquireFailure = options?.mapAcquireFailure
        const shouldRelease = options?.shouldRelease ?? (() => true)
        return Effect.uninterruptibleMask((restore) =>
            Effect.suspend((): Effect.Effect<A, E | AE, R> => {
                const failAcquire = (cause: Cause.Cause<RestFailure | ClientClosedError>): Effect.Effect<never, AE> =>
                    Effect.failCause(
                        mapAcquireFailure === undefined
                            ? (cause as Cause.Cause<AE>)
                            : mapCause(cause, restFailures, mapAcquireFailure),
                    )
                if (this.#closed) return failAcquire(Cause.fail(new ClientClosedError()))
                // A new request may enter directly when there is no backlog and a slot is available
                if (!this.hasRoom(bytes)) {
                    this.onBusy()
                    return failAcquire(Cause.fail(new RestFailure({ reason: "busy", outcome: "notDispatched" })))
                }
                let item: Pending | undefined
                let handedOff = false
                const wait = Effect.callback<AdmissionRelease, RestFailure | ClientClosedError>((resume) => {
                    const entry: Pending = {
                        route,
                        group,
                        bytes,
                        until,
                        deadline,
                        rateLimited,
                        media,
                        probe,
                        queuedIndex: -1,
                        reportedWaitUntil,
                        probeHeldAt: undefined,
                        onRateLimitWait,
                        release: undefined,
                        resume,
                    }
                    item = entry
                    this.#enqueue(entry)
                    this.#bytes += bytes
                    this.#pump()
                    return Effect.sync(() => {
                        if (this.#remove(entry)) {
                            this.#bytes -= bytes
                            this.#compact()
                            this.#pump()
                        } else if (!handedOff && entry.release !== undefined) {
                            // #pump already granted a slot before interruption reached this caller
                            entry.release()
                        }
                    })
                })
                return Effect.exit(restore(wait)).pipe(
                    Effect.flatMap((acquired): Effect.Effect<A, E | AE, R> => {
                        if (Exit.isFailure(acquired)) {
                            if (item?.release !== undefined) item.release()
                            return failAcquire(acquired.cause)
                        }
                        handedOff = true
                        const release = acquired.value
                        return restore(Effect.suspend(() => use(release))).pipe(
                            Effect.onExit((exit) => (shouldRelease(exit) ? Effect.sync(release) : Effect.void)),
                        )
                    }),
                )
            }),
        )
    }

    /** Stop admission, forget learned rate state and fail every waiting request with ClientClosedError */
    close() {
        this.#closed = true
        this.logical.clear(this.#timer)
        this.#timer = undefined
        this.logical.clear(this.#holdTimer)
        this.#holdTimer = undefined
        const pending: Pending[] = []
        for (let index = this.#head; index < this.#queue.length; index++) {
            const item = this.#queue[index]
            if (item === undefined) continue
            item.queuedIndex = -1
            pending.push(item)
        }
        this.#queue.length = 0
        this.#head = 0
        this.#queued = 0
        this.#bytes = 0
        this.#probe = { kind: "none" }
        this.rates.clear()
        for (const item of pending) item.resume(Effect.fail(new ClientClosedError()))
    }
}
