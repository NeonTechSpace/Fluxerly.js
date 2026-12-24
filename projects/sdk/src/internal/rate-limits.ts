/**
 * Learned rate-limit buckets and aliases for one REST owner.
 * Invariant: The owner bounds how many aliases and windows it keeps. Unknown hashes group conservatively within their bucket, and
 * unbound denials or exhausted tracking keep conservative client-wide waits. Known active pauses survive remapping or
 * eviction, an older response never overwrites a newer alias, alias keys never keep credential-bearing URLs or query strings, and
 * no learning crosses REST owners, credentials or instance selections. A live bucket's free requests rise only to what an
 * answer and every other answer that arrived while it was in flight allow, less the requests whose answers are still
 * missing. A used-up bucket admits one request per refill to test it. A test without an answer holds the next one for one
 * refill, or until the full reset when Fluxer could refuse one of the requests in flight. A coordinator server counts each
 * grant to another host the same way until its report arrives or is overdue, and an overdue or evicted grant counts as
 * possibly spent. History and single-message fetches use separate provisional groups while sharing global admission. Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import { randomUUID } from "node:crypto"
import { rateLimitParameters } from "./rate-limit-templates.js"

const capacity = 2048
const aliasIdleMs = 300_000
/** Longest time a grant without a report counts as in flight, the default deadline of a REST request */
const grantLifetimeMs = 30_000

declare const rateRouteKeyBrand: unique symbol
declare const rateBucketKeyBrand: unique symbol
declare const rateOverflowBrand: unique symbol

/** Opaque route key passed through admission queues, pairing an endpoint identity with its provisional bucket */
export type RateRouteKey = string & { readonly [rateRouteKeyBrand]: "RateRouteKey" }

/** Opaque key identifying one learned or provisional rate-limit bucket */
export type RateBucketKey = string & { readonly [rateBucketKeyBrand]: "RateBucketKey" }

/** Branded sentinel indicating conservative client-wide overflow pacing */
export type RateOverflowTarget = "overflow" & { readonly [rateOverflowBrand]: "RateOverflowTarget" }

/** The rate-limit target reported by observe and accepted by pause */
export type RateTarget = RateBucketKey | RateOverflowTarget

/** Release a tentative hold or unfinished refill probe for one local admission */
export interface RateReservation {
    finish?: (now: number) => void
}

/** What tracks one request in flight: Its local admission, or the ID of a grant given to another host */
export type RateFlight = RateReservation | string

/** One admitted request without an answer yet, whose spending may be missing from the answers of others */
type Flight = {
    readonly route: string
    /** Resources of the route, which rule out buckets of other resources before the route is learned */
    parameters: RateRoute["parameters"] | undefined
    /** When a grant whose report never came stops counting as in flight */
    readonly expires: number
    /** Fewest free requests that any answer for a bucket it may share reported since it was admitted */
    lowest: number
    /** Requests of such a bucket that ended during this flight without saying what is left */
    unreported: number
}

/** State of the newest refill probe, of which one is allowed per refill once integer remaining reaches zero */
export type BucketProbe =
    | { readonly kind: "none" }
    | {
          readonly kind: "reserved"
          /** ID of the grant that a probe of another host reports with */
          requestId?: string
          readonly route: string
          readonly owner: RateReservation | undefined
          /** When another request may test the bucket although this one has no answer */
          readonly retryAt: number
          remaining: number | undefined
          incomplete: boolean
      }
    | {
          readonly kind: "inFlight"
          readonly route: string
          readonly owner: RateReservation | undefined
          readonly retryAt: number
          readonly sequence: number
          remaining: number | undefined
          incomplete: boolean
      }

const noProbe: BucketProbe = Object.freeze({ kind: "none" })
const overflowTarget = "overflow" as RateOverflowTarget
const provisionalSeparator = "|"

type Bucket = {
    remaining: number
    until: number
    limit?: number
    /** When an empty bucket may be tested, after an answer that found it empty */
    next?: number
    /** When it may be tested after grants used up what the last answers left, so no answer has to find it empty first */
    spare?: number
    /** Upper bound on one refill interval from complete metadata */
    refillMs: number | undefined
    /** Coordinator grants in progress do not spend the local budget until dispatch */
    pending: { count: number } | undefined
    coordinatorUntil: number
    sequence: number
    probe: BucketProbe
}
/** The resources that tell buckets of one template apart, such as channel_id, and their values for one route */
type BoundResources = { readonly names: readonly string[]; readonly parameters: RateRoute["parameters"] }
type Alias = { key: RateBucketKey; sequence: number; expires: number; carryUntil: number }
export interface RateRoute {
    readonly key: RateRouteKey
    readonly endpoint: RateBucketKey
    readonly provisional: RateBucketKey
    readonly parameters: Readonly<Record<string, string>>
}
export type RateAttempt = {
    readonly route: RateRoute
    readonly sequence: number
    /** The flight this answer ends. An answer without one can only tighten a live bucket */
    readonly flight?: RateFlight | undefined
    /** Whether flight is only a guess, for a report without the ID of its grant, so the answer proves nothing */
    readonly guessed?: boolean
}

const maxCanonicalKeyLength = 240
const routeParameterNames: ReadonlyMap<string, string> = new Map([
    ["channels", "channel_id"],
    ["guilds", "guild_id"],
    ["users", "user_id"],
    ["webhooks", "webhook_id"],
    ["invites", "invite_code"],
    ["streams", "stream_key"],
    ["stage-instances", "channel_id"],
])

/** Fast 128-bit non-cryptographic digest for opaque internal map keys (never used for authentication) */
function hash128(value: string): string {
    let h1 = 1779033703
    let h2 = 3144134277
    let h3 = 1013904242
    let h4 = 2773480762
    for (let index = 0; index < value.length; index++) {
        const ch = value.charCodeAt(index)
        h1 = h2 ^ Math.imul(h1 ^ ch, 597399067)
        h2 = h3 ^ Math.imul(h2 ^ ch, 2869860233)
        h3 = h4 ^ Math.imul(h3 ^ ch, 951274213)
        h4 = h1 ^ Math.imul(h4 ^ ch, 2716044179)
    }
    h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067)
    h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233)
    h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213)
    h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179)
    h1 ^= h2 ^ h3 ^ h4
    h2 ^= h1
    h3 ^= h1
    h4 ^= h1
    return (
        (h1 >>> 0).toString(16).padStart(8, "0") +
        (h2 >>> 0).toString(16).padStart(8, "0") +
        (h3 >>> 0).toString(16).padStart(8, "0") +
        (h4 >>> 0).toString(16).padStart(8, "0")
    )
}

/** Length-prefix a string field while escaping the route-key separator so composite keys stay unique and pipe-free */
function encodeField(value: string | undefined): string {
    if (value === undefined) return "-"
    const safe =
        value.includes("|") || value.includes("%") ? value.replaceAll("%", "%25").replaceAll("|", "%7C") : value
    return `${safe.length}:${safe}`
}

/** Hash sensitive path parameters such as invite codes and stream keys so they never appear verbatim in retained keys */
function encodeParameterValue(name: string, value: string): string {
    return name === "invite_code" || name === "stream_key" ? `h:${hash128(value)}` : encodeField(value)
}

/** Return route parameters with sensitive invite codes and stream keys hashed for external coordinator RPCs and logs */
export function coordinatorRouteParameters(
    parameters: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
    let changed = false
    const sanitized: Record<string, string> = {}
    for (const [name, value] of Object.entries(parameters)) {
        if (name === "invite_code" || name === "stream_key") {
            sanitized[name] = `h:${hash128(value)}`
            changed = true
        } else {
            sanitized[name] = value
        }
    }
    return changed ? Object.freeze(sanitized) : parameters
}

const bucketKey = (value: string) => value as RateBucketKey
const boundedKey = (prefix: "r" | "p", canonical: string): RateBucketKey =>
    bucketKey(canonical.length <= maxCanonicalKeyLength ? `${prefix}:${canonical}` : `${prefix}h:${hash128(canonical)}`)
const formatRouteKey = (endpoint: RateBucketKey, fallback: RateBucketKey) =>
    `${endpoint}${provisionalSeparator}${fallback}` as RateRouteKey

function resolveRoute(route: RateRoute | string): { readonly key: string; readonly provisional: RateBucketKey } {
    if (typeof route !== "string") return { key: route.key, provisional: route.provisional }
    const separator = route.indexOf(provisionalSeparator)
    return {
        key: route,
        provisional: bucketKey(separator === -1 ? route : route.slice(separator + 1)),
    }
}

type ParsedTarget = { readonly kind: "overflow" } | { readonly kind: "bucket"; readonly key: RateBucketKey }

function parseTarget(target: RateTarget | RateRouteKey): ParsedTarget {
    return target === overflowTarget ? { kind: "overflow" } : { kind: "bucket", key: target as RateBucketKey }
}

/** Request paths are SDK-built. Retained keys exclude queries, invite codes, gift codes and webhook credentials */
export function rateRoute(
    method: string,
    path: string,
    major: string,
    operation?: string,
    webhookId?: string,
    sanitizedTemplate?: string,
): RateRoute {
    const queryIndex = path.indexOf("?")
    const cleanPath = queryIndex === -1 ? path : path.slice(0, queryIndex)
    const pathname = webhookId ? `/webhooks/${webhookId}/:token${cleanPath}` : cleanPath
    const parts = pathname.split("/")
    const parameters: Record<string, string> = {}
    for (let index = 1; index < parts.length - 1; index++) {
        const parameter = routeParameterNames.get(parts[index]!)
        if (!parameter || !parts[index + 1]) continue
        const raw = parts[index + 1]!
        let value = raw
        if (parameter === "stream_key" && raw.includes("%")) {
            try {
                value = decodeURIComponent(raw)
            } catch {
                // allow-silent: Malformed percent-encoding stays as the raw segment for bucket isolation
            }
        }
        parameters[parameter] = value
        if (parameter === "user_id") parameters.target_id = value
    }
    // The per-message poll vote bucket is the only template that also binds a message ID
    if (parts[1] === "channels" && parts[3] === "polls" && /^\d+$/.test(parts[4] ?? ""))
        parameters.message_id = parts[4]!
    // Ordinary message, member, role, emoji, gift code and webhook token segments do not partition these learned
    // provider templates. Distinct endpoint shapes still get separate provisional keys
    let normalized: string
    if (sanitizedTemplate !== undefined) {
        normalized = sanitizedTemplate
    } else {
        normalized = /^\d+$/.test(parts[0]!) ? ":id" : parts[0]!
        for (let index = 1; index < parts.length; index++) {
            const part = parts[index]!
            const previous = parts[index - 1]!
            normalized +=
                /^\d+$/.test(part) ||
                routeParameterNames.has(previous) ||
                previous === "reactions" ||
                previous === "gifts" ||
                previous === "vanity-url" ||
                (index > 1 && parts[index - 2] === "webhooks" && /^\d+$/.test(previous))
                    ? "/:id"
                    : `/${part}`
        }
    }
    let endpointCanonical = `${encodeField(method)},${encodeField(normalized)},${encodeField(major)},${encodeField(operation)}`
    for (const name in parameters) {
        if (!Object.hasOwn(parameters, name)) continue
        endpointCanonical += `,${name.length}:${name}=${encodeParameterValue(name, parameters[name]!)}`
    }
    const endpoint = boundedKey("r", endpointCanonical)
    // Retain explicitly shared SDK operation groups before the provider supplies
    // an identity. Learning is still per endpoint, so distinct server buckets split
    const provisional = operation ? boundedKey("p", `${encodeField(operation)},${encodeField(major)}`) : endpoint
    return { key: formatRouteKey(endpoint, provisional), endpoint, provisional, parameters }
}

/** The values one response reports for a bucket */
type BucketObservation = {
    readonly remaining: number
    readonly until: number
    readonly sequence: number
    readonly limit: number | undefined
    readonly next: number | undefined
    readonly spare?: number
    readonly refillMs?: number
    /** Free requests this answer proves after every request still unaccounted for, or 0 when it proves none */
    readonly proven: number
    /** Requests still unaccounted for when the answered one was tracked in flight, so proven says all it can */
    readonly missing: number | undefined
    /** Free requests a bucket with no live entry starts with, less its requests still in flight */
    readonly initial: number
}

/** An integer remaining means the hidden bucket level is in (limit - remaining - 1, limit - remaining]. The full drain
 * time divided by that upper bound is when one request more than remaining is free. When more requests are missing than
 * remain, one of them can take it, so allow for a slowest possible whole refill. A positive number shows any of this only
 * for a tracked request of a known bucket. If a probe loses its response, allow for that whole refill, too. Incomplete
 * metadata uses the full drain
 */
function refillSchedule(
    { remaining, limit, delay }: { readonly remaining: number; readonly limit: number; readonly delay: number },
    now: number,
    missing: number | undefined,
    active: Bucket | undefined,
) {
    if (!Number.isSafeInteger(limit) || limit <= 0 || remaining > limit) return { limit: undefined, next: undefined }
    const used = limit - remaining
    if (remaining > 0 && (used === 0 || missing === undefined)) return { limit, next: undefined }
    // Every answer bounds the same refill time while the limit stays, so the smallest bound holds
    const known = active?.limit === limit ? active.refillMs : undefined
    const bound = Math.min(known ?? Infinity, used > 1 ? Math.ceil(delay / (used - 1)) : Infinity)
    const refillMs = bound === Infinity ? undefined : bound
    const free = now + (missing !== undefined && missing > remaining && refillMs ? refillMs : Math.ceil(delay / used))
    return {
        limit,
        ...(remaining === 0 ? { next: free } : { next: undefined, spare: free }),
        ...(refillMs === undefined ? {} : { refillMs }),
    }
}

/** No second grant for the same route can precede a reserved remote probe's report */
function predatesProbe(probe: BucketProbe, attempt: RateAttempt): boolean {
    if (probe.kind === "none" || probe.route !== attempt.route.key) return false
    return probe.kind === "reserved" ? probe.requestId !== undefined : attempt.sequence < probe.sequence
}

/** How an observation relates to the live bucket it updates */
function compareObservation(active: Bucket | undefined, observation: BucketObservation, now: number) {
    const { remaining, sequence, limit, proven } = observation
    const newest = !active || sequence >= active.sequence
    const changedLimit = active?.limit !== undefined && limit !== undefined && active.limit !== limit
    const probe = active?.probe ?? noProbe
    const refreshedProbe = probe.kind === "inFlight" && sequence === probe.sequence
    const observedProbeRemaining = probe.kind === "none" ? undefined : Math.min(probe.remaining ?? remaining, remaining)
    const conservativeProbe = probe.kind !== "none" && (probe.incomplete || changedLimit)
    const sameLimit = active !== undefined && limit !== undefined && active.limit === limit
    // Fluxer refills a bucket all the time, so add back what the answer proves. A depleted bucket still waits for its
    // known refill time, but not for the answer of the probe that tests it, which is already left out of proven
    const refilled =
        sameLimit &&
        !refreshedProbe &&
        !conservativeProbe &&
        proven > Math.min(active.remaining, remaining) &&
        (active.remaining > 0 || active.next === undefined || active.next <= now)
    // An older answer can report an empty bucket that has no refill time yet. One refill then ends the wait
    const startsSchedule = sameLimit && probe.kind === "none" && remaining === 0 && active.next === undefined
    // Any other positive response cannot reopen a depleted bucket. Keep the same known refill time, too
    const keepRefill = active?.remaining === 0 && remaining > 0 && !changedLimit && limit !== undefined
    const refreshesSchedule = (newest && !keepRefill) || refreshedProbe || refilled || startsSchedule
    // Another answer reported an empty bucket while the probe was in flight. The probe's own answer has no refill time,
    // so wait one more conservative refill
    const deniedProbe = refreshedProbe && !conservativeProbe && remaining > 0 && observedProbeRemaining === 0
    const retainedLimit = newest
        ? changedLimit
            ? Math.min(active!.limit!, limit!)
            : (limit ?? active?.limit)
        : active?.limit
    return {
        changedLimit,
        refilled,
        deniedProbe,
        refreshedProbe,
        observedProbeRemaining,
        conservativeProbe,
        refreshesSchedule,
        retainedLimit,
    }
}

/** Advance a live probe after an observation from another attempt, or clear it once an answer settled what it tests */
function nextProbe(
    probe: BucketProbe,
    settled: boolean,
    remaining: number | undefined,
    incomplete: boolean,
): BucketProbe {
    if (settled) return noProbe
    switch (probe.kind) {
        case "none":
            return noProbe
        case "reserved":
        case "inFlight":
            return { ...probe, remaining, incomplete }
    }
}

/**
 * When a bucket that grants empty may be tested, after an answer that found requests left. The answer can be older than
 * the last one, so the later of both times holds, but no longer than one whole refill from now
 */
function nextSpare(active: Bucket | undefined, { remaining, spare, refillMs }: BucketObservation, now: number) {
    const known = active?.spare ?? spare
    if (known === undefined || remaining === 0) return undefined
    return Math.min(Math.max(known, spare ?? known), now + (refillMs ?? active?.refillMs ?? Infinity))
}

/** Free requests of a bucket after one observation */
function freeRequests(
    active: Bucket | undefined,
    { remaining, proven, missing, initial }: BucketObservation,
    comparison: ReturnType<typeof compareObservation>,
): number {
    if (comparison.refreshedProbe) {
        if (comparison.conservativeProbe) return 0
        return Math.min(comparison.observedProbeRemaining ?? remaining, missing === undefined ? Infinity : proven)
    }
    if (comparison.refilled) return proven
    return active ? Math.min(active.remaining, remaining) : initial
}

/** The bucket after one observation, which only adds requests that it proves free and never shortens the full reset */
function mergedBucket(active: Bucket | undefined, observation: BucketObservation, now: number): Bucket {
    const { until, sequence } = observation
    const comparison = compareObservation(active, observation, now)
    const {
        changedLimit,
        refilled,
        deniedProbe,
        refreshedProbe,
        observedProbeRemaining,
        conservativeProbe,
        refreshesSchedule,
        retainedLimit,
    } = comparison
    const oneRefill =
        deniedProbe && active?.refillMs && observation.spare === undefined
            ? { next: now + active.refillMs, refillMs: active.refillMs }
            : undefined
    const spare = changedLimit || conservativeProbe ? undefined : nextSpare(active, observation, now)
    const schedule =
        oneRefill ?? (!refreshesSchedule ? active : !changedLimit && !conservativeProbe ? observation : undefined)
    return {
        remaining: freeRequests(active, observation, comparison),
        until: Math.max(active?.until ?? 0, until),
        pending: active?.pending,
        coordinatorUntil: active?.coordinatorUntil ?? 0,
        refillMs: changedLimit || conservativeProbe ? undefined : (observation.refillMs ?? active?.refillMs),
        ...(schedule?.next !== undefined ? { next: Math.max(active?.next ?? 0, schedule.next) } : {}),
        ...(spare === undefined ? {} : { spare }),
        ...(retainedLimit === undefined ? {} : { limit: retainedLimit }),
        sequence: Math.max(active?.sequence ?? 0, sequence),
        probe: nextProbe(
            active?.probe ?? noProbe,
            refreshedProbe || refilled,
            observedProbeRemaining,
            conservativeProbe,
        ),
    }
}

/** Per-client bucket learning. Eviction cannot discard an unexpired denial */
export class RateLimits {
    #aliases = new Map<string, Alias>()
    #buckets = new Map<RateBucketKey, Bucket>()
    /** Requests without an answer, oldest first: At most one per admission slot, or up to capacity grants of a server */
    #flights = new Map<RateFlight, Flight>()
    #sequence = 0
    #overflowUntil = 0

    #bucket(route: RateRoute) {
        return this.#buckets.get(this.#aliases.get(route.key)?.key ?? route.provisional)
    }

    /**
     * Grant one request to another host and return the ID its report should carry. Only the host testing a refill can
     * reopen the bucket, even if an earlier response arrives first
     */
    reserveRemote(route: RateRoute, now: number): string {
        this.#expireGrants(now)
        const requestId = randomUUID()
        this.reserve(route, now)
        const bucket = this.#bucket(route)
        if (bucket?.probe.kind === "reserved" && !bucket.probe.requestId) bucket.probe.requestId = requestId
        this.depart(route.key, requestId, now + grantLifetimeMs, route.parameters)
        return requestId
    }

    /**
     * Start the report of a request that reserveRemote granted. A report without an ID comes from an older client, or
     * from one that got no grant in time. It ends the oldest grant of its route, which then proves no free requests
     */
    beginRemote(route: RateRoute, requestId: string | undefined, now: number): RateAttempt {
        this.#expireGrants(now)
        if (requestId !== undefined) return this.begin(route, requestId, requestId)
        for (const [id, flight] of this.#flights) {
            if (flight.route === route.key) return { ...this.begin(route, undefined, id), guessed: true }
        }
        return this.begin(route)
    }

    /** End grants whose report is overdue, and the oldest one at capacity, as requests Fluxer may have counted */
    #expireGrants(now: number) {
        const overdue: Flight[] = []
        for (const [id, flight] of this.#flights) {
            if (flight.expires > now && this.#flights.size < capacity) break
            this.#flights.delete(id)
            overdue.push(flight)
        }
        for (const flight of overdue) this.#endUnreported(flight)
    }

    /** Track an admitted request until observe receives its answer or land ends it without one */
    depart(route: string, flight: RateFlight, expires = Infinity, parameters?: RateRoute["parameters"]) {
        this.#flights.set(flight, { route, parameters, expires, lowest: Infinity, unreported: 0 })
    }

    /**
     * End a request that got no answer about its bucket, such as a lost one. Fluxer may have counted it, so answers to
     * requests that were in flight with it leave it out of what they prove. Does nothing once observe has the answer
     */
    land(id: RateFlight) {
        const flight = this.#flights.get(id)
        if (!flight) return
        this.#flights.delete(id)
        this.#endUnreported(flight)
    }

    /** Requests in flight that surely spend from this bucket */
    #unanswered(key: RateBucketKey): number {
        let count = 0
        for (const { route } of this.#flights.values()) if (this.#aliases.get(route)?.key === key) count++
        return count
    }

    #endUnreported(flight: Flight) {
        const key = this.#aliases.get(flight.route)?.key
        for (const other of this.#flights.values()) if (this.#mayShare(other, key)) other.unreported++
    }

    /**
     * Whether a request can spend from this bucket. A route or bucket that is not learned yet can turn out to be any,
     * except one that the given names bind to another resource than the request names
     */
    #mayShare(flight: Flight, key: RateBucketKey | undefined, bound?: BoundResources): boolean {
        const own = this.#aliases.get(flight.route)?.key
        if (own !== undefined && key !== undefined) return own === key
        const { parameters } = flight
        return !bound || !parameters || bound.names.every((name) => parameters[name] === bound.parameters[name])
    }

    /**
     * Take an answer that left this many requests in the bucket, and return how many are still free for new requests.
     * Fluxer may have counted any other request after this one. One that was answered meanwhile reported its own, lower
     * number, and one without an answer spends one more. So answers that arrive out of order cannot add spent requests
     */
    #settle({ flight: id, guessed }: RateAttempt, key: RateBucketKey, remaining: number, bound?: BoundResources) {
        const flight = id === undefined ? undefined : this.#flights.get(id)
        if (id !== undefined) this.#flights.delete(id)
        let missing = 0
        let sharing = 0
        for (const other of this.#flights.values()) {
            if (!this.#mayShare(other, key, bound)) continue
            missing++
            if (this.#aliases.get(other.route)?.key === key) sharing++
            other.lowest = Math.min(other.lowest, remaining)
        }
        if (!flight || guessed) return { proven: 0, missing: undefined, initial: remaining }
        return {
            missing,
            proven: Math.max(0, Math.min(remaining, flight.lowest) - flight.unreported - missing),
            initial: Math.max(0, remaining - sharing),
        }
    }

    begin(route: RateRoute, requestId?: string, flight?: RateFlight): RateAttempt {
        const sequence = ++this.#sequence
        const bucket = this.#bucket(route)
        const departed = flight === undefined ? undefined : this.#flights.get(flight)
        if (departed) departed.parameters = route.parameters
        if (
            bucket?.probe.kind === "reserved" &&
            bucket.probe.route === route.key &&
            bucket.probe.requestId === requestId
        )
            bucket.probe = {
                kind: "inFlight",
                route: bucket.probe.route,
                owner: bucket.probe.owner,
                retryAt: bucket.probe.retryAt,
                sequence,
                remaining: bucket.probe.remaining,
                incomplete: bucket.probe.incomplete,
            }
        return { route, sequence, flight }
    }

    #alias(route: string, now: number) {
        const alias = this.#aliases.get(route)
        if (!alias) return undefined
        if (alias.expires <= now && !this.#protected(alias.key, now) && alias.carryUntil <= now) {
            this.#aliases.delete(route)
            return undefined
        }
        alias.expires = now + aliasIdleMs
        this.#aliases.delete(route)
        this.#aliases.set(route, alias)
        return alias
    }

    #protected(key: RateBucketKey, now: number) {
        const bucket = this.#buckets.get(key)
        return (
            bucket !== undefined &&
            (bucket.coordinatorUntil > now ||
                (bucket.until > now && (bucket.remaining <= 0 || (bucket.pending?.count ?? 0) > 0)))
        )
    }

    #wait(key: RateBucketKey, now: number, firm = false) {
        const bucket = this.#buckets.get(key)
        if (bucket && bucket.until <= now) {
            if (bucket.coordinatorUntil > now) return bucket.coordinatorUntil
            this.#buckets.delete(key)
            return 0
        }
        if (!bucket) return 0
        const hold = bucket.coordinatorUntil
        if (bucket.remaining > 0)
            return !firm && bucket.remaining <= (bucket.pending?.count ?? 0) ? Math.max(hold, bucket.until) : hold
        const probe = bucket.probe
        const next = bucket.next ?? bucket.spare
        if (probe.kind !== "none" && !firm) {
            if (probe.incomplete || next === undefined) return Math.max(hold, bucket.until)
            // Fluxer refills while the probe's answer is missing, slow or lost with its host, so one whole refill later
            // another request may test the bucket. A newer denial can extend this wait
            const retryAt = Math.min(bucket.until, Math.max(probe.retryAt, next))
            if (retryAt > now) return Math.max(hold, retryAt)
            // Every request in flight can still reach Fluxer after the others, so all of them must fit
            if (
                bucket.refillMs &&
                bucket.limit !== undefined &&
                Math.ceil((bucket.until - now) / bucket.refillMs) + this.#unanswered(key) >= bucket.limit
            )
                return Math.max(hold, bucket.until)
            bucket.probe = noProbe
        }
        return Math.max(hold, next !== undefined && next < bucket.until ? next : bucket.until)
    }

    /**
     * The logical time before which the route may not send, or 0 when it may send now. A firm wait leaves out the hold
     * of a pending grant or refill probe, whose answer can reopen the bucket early
     */
    wait(route: RateRoute | string, now: number, firm = false): number {
        if (this.#overflowUntil <= now && this.#buckets.size === 0 && this.#aliases.size === 0) return 0
        const resolved = resolveRoute(route)
        const alias = this.#alias(resolved.key, now)
        const until = Math.max(
            this.#overflowUntil,
            alias?.carryUntil ?? 0,
            this.#wait(alias?.key ?? resolved.provisional, now, firm),
        )
        return until > now ? until : 0
    }

    reserve(route: RateRoute | string, now: number, owner?: RateReservation, coordinated = false): boolean {
        if (this.#buckets.size === 0 && this.#aliases.size === 0) return false
        const resolved = resolveRoute(route)
        const alias = this.#alias(resolved.key, now)
        const key = alias?.key ?? resolved.provisional
        const bucket = this.#buckets.get(key)
        if (!bucket || bucket.until <= now) return false
        if (bucket.remaining > 0) {
            if (owner && coordinated) {
                const pending = (bucket.pending ??= { count: 0 })
                pending.count++
                owner.finish = () => {
                    pending.count--
                }
                return pending.count >= bucket.remaining
            }
            bucket.remaining--
            return bucket.remaining === 0
        }
        const next = bucket.next ?? bucket.spare
        if (next !== undefined && next <= now && bucket.probe.kind === "none") {
            bucket.next = next
            // Once integer remaining reaches zero, only one request may test each refill
            bucket.probe = {
                kind: "reserved",
                route: resolved.key,
                owner,
                retryAt: bucket.refillMs ? now + bucket.refillMs : bucket.until,
                remaining: undefined,
                incomplete: false,
            }
            if (owner)
                owner.finish = (finishedAt) => {
                    const current = this.#buckets.get(key)
                    if (!current) return
                    const probe =
                        current.probe.kind !== "none" && current.probe.owner === owner ? current.probe : undefined
                    // Fluxer may have counted a request that is still in flight here and got no answer, which moves the
                    // full reset back by one refill
                    if (probe?.kind !== "reserved" && this.#flights.has(owner)) current.until += current.refillMs ?? 0
                    if (!probe) return
                    // Test again after one more conservative refill, never undo a newer hold, and keep the full reset
                    // if the metadata no longer justifies another probe
                    if (probe.kind === "inFlight") {
                        if (current.next === undefined || !current.refillMs || probe.incomplete) delete current.next
                        else current.next = Math.max(current.next, finishedAt + current.refillMs)
                    }
                    current.probe = noProbe
                }
            return true
        }
        return true
    }

    #store(key: RateBucketKey, observation: BucketObservation, now: number) {
        const previous = this.#buckets.get(key)
        if ((!previous || previous.until <= now) && !this.#roomFor(key, observation.until, now)) return
        const active = previous && previous.until > now ? previous : undefined
        const updated = mergedBucket(active, observation, now)
        if (!active && previous) updated.coordinatorUntil = previous.coordinatorUntil
        this.#buckets.set(key, updated)
    }

    /**
     * Make room for a bucket with no live entry, dropping expired buckets and then one bucket with requests left. Without
     * room this returns false and pauses conservatively rather than forgetting a known limit
     */
    #roomFor(key: RateBucketKey, until: number, now: number): boolean {
        for (const [candidate, bucket] of this.#buckets)
            if (bucket.until <= now && bucket.coordinatorUntil <= now) this.#buckets.delete(candidate)
        if (!this.#buckets.has(key) && this.#buckets.size >= capacity) {
            for (const candidate of this.#buckets.keys()) {
                if (!this.#protected(candidate, now)) {
                    this.#buckets.delete(candidate)
                    break
                }
            }
        }
        if (!this.#buckets.has(key) && this.#buckets.size >= capacity) {
            // At capacity, pause conservatively rather than forgetting a known limit
            this.#overflowUntil = Math.max(this.#overflowUntil, until)
            return false
        }
        return true
    }

    /** Keep active route holds when making room for a learned alias or a coordinator wait */
    #roomForAlias(now: number): boolean {
        if (this.#aliases.size < capacity) return true
        for (const [candidate, alias] of this.#aliases) {
            if (alias.expires <= now && !this.#protected(alias.key, now) && alias.carryUntil <= now)
                this.#aliases.delete(candidate)
        }
        if (this.#aliases.size < capacity) return true
        for (const [candidate, alias] of this.#aliases) {
            if (!this.#protected(alias.key, now) && alias.carryUntil <= now) {
                this.#aliases.delete(candidate)
                return true
            }
        }
        return false
    }

    /** Map a route to the bucket a valid header names, returning the key and whether conservative overflow must apply */
    #learnBucket(attempt: RateAttempt, header: string, previous: Alias | undefined, now: number) {
        const { route, sequence } = attempt
        const known = rateLimitParameters.get(header)
        const parameters = known ?? []
        let missingParameters = false
        let encodedParams = ""
        for (let index = 0; index < parameters.length; index++) {
            const name = parameters[index]!
            const raw = route.parameters[name]
            if (raw === undefined) {
                missingParameters = true
                encodedParams += ",-"
            } else {
                encodedParams += `,${encodeParameterValue(name, raw)}`
            }
        }
        const key = bucketKey(`b:${header}:${encodedParams}`)
        // A response from an older dispatched attempt must not undo a newer mapping
        if (!previous || sequence >= previous.sequence) {
            if (previous || this.#roomForAlias(now)) {
                this.#aliases.delete(route.key)
                this.#aliases.set(route.key, {
                    key,
                    sequence,
                    expires: now + aliasIdleMs,
                    carryUntil: Math.max(
                        previous?.carryUntil ?? 0,
                        previous && previous.key !== key ? this.#wait(previous.key, now) : 0,
                        this.#wait(route.provisional, now),
                    ),
                })
            } else missingParameters = true
        }
        return {
            key,
            missingParameters,
            bound:
                known === undefined || missingParameters ? undefined : { names: known, parameters: route.parameters },
        }
    }

    #incompleteObservation(key: RateBucketKey, sequence: number) {
        const bucket = this.#buckets.get(key)
        if (bucket && bucket.probe.kind !== "none") {
            if (bucket.probe.kind === "inFlight" && sequence === bucket.probe.sequence) {
                bucket.probe = noProbe
                delete bucket.next
                delete bucket.spare
            } else bucket.probe.incomplete = true
        }
        if (bucket && sequence >= bucket.sequence) {
            // Incomplete or changing metadata cannot keep a speculative refill
            // schedule. Preserve the known full-drain pause instead
            delete bucket.next
            delete bucket.spare
            bucket.sequence = sequence
        }
    }

    observe(attempt: RateAttempt, response: Response, now: number): RateTarget {
        const { route, sequence } = attempt
        const previous = this.#alias(route.key, now)
        const header = response.headers.get("x-ratelimit-bucket")
        let key: RateBucketKey = previous?.key ?? route.provisional
        let missingParameters = false
        // Only a known bucket is surely one of Fluxer's. Others can join several, whose numbers say nothing about each other
        let bound: BoundResources | undefined
        if (header !== null && /^[a-zA-Z0-9_-]{1,128}$/.test(header))
            ({ key, missingParameters, bound } = this.#learnBucket(attempt, header, previous, now))
        const remainingText = response.headers.get("x-ratelimit-remaining")
        const resetText = response.headers.get("x-ratelimit-reset-after")
        const limitText = response.headers.get("x-ratelimit-limit")
        const remaining = remainingText !== null && /^\d+$/.test(remainingText) ? Number(remainingText) : NaN
        const delay = resetText !== null && /^\d+(?:\.\d+)?$/.test(resetText) ? Number(resetText) * 1000 : NaN
        const limit = limitText !== null && /^\d+$/.test(limitText) ? Number(limitText) : NaN
        if (Number.isSafeInteger(remaining) && remaining >= 0 && Number.isFinite(delay) && delay > 0) {
            const until = now + delay
            const active = this.#buckets.get(key)
            const settled = this.#settle(attempt, key, remaining, bound)
            const free = bound ? settled : { proven: 0, missing: undefined, initial: remaining }
            // Older successes that prove no free request can extend the reset but cannot spend a later refill.
            // Denials and observations from other routes still constrain it
            if (
                active &&
                active.until > now &&
                !missingParameters &&
                response.status >= 200 &&
                response.status < 300 &&
                limit === active.limit &&
                remaining <= limit &&
                free.proven === 0 &&
                predatesProbe(active.probe, attempt)
            ) {
                active.until = Math.max(active.until, until)
                return key
            }
            const live = active && active.until > now ? active : undefined
            const schedule = refillSchedule({ remaining, limit, delay }, now, free.missing, live)
            this.#store(key, { remaining, until, sequence, ...schedule, ...free }, now)
            if (missingParameters && (remaining === 0 || response.status === 429))
                this.#overflowUntil = Math.max(this.#overflowUntil, until)
        } else {
            if (attempt.flight !== undefined) this.land(attempt.flight)
            this.#incompleteObservation(key, sequence)
        }
        // Missing resource bindings or pinned-capacity pressure must not let the
        // attempt's later body-only denial bypass the conservative overflow gate
        return missingParameters ? overflowTarget : key
    }

    pause(target: RateTarget | RateRouteKey, until: number, now: number, sequence?: number) {
        const parsed = parseTarget(target)
        // Requests already in flight say nothing about the time after this pause
        for (const flight of this.#flights.values())
            if (this.#mayShare(flight, parsed.kind === "overflow" ? undefined : parsed.key)) flight.lowest = 0
        if (parsed.kind === "overflow") {
            this.#overflowUntil = Math.max(this.#overflowUntil, until)
            return
        }
        const key = parsed.key
        const bucket = this.#buckets.get(key)
        if (
            sequence !== undefined &&
            bucket !== undefined &&
            bucket.probe.kind !== "none" &&
            (bucket.probe.kind === "reserved" || sequence !== bucket.probe.sequence)
        )
            bucket.probe.remaining = 0
        if (
            sequence !== undefined &&
            bucket !== undefined &&
            bucket.until > now &&
            bucket.limit !== undefined &&
            sequence >= bucket.sequence
        ) {
            // A confirmed 429 body gives the precise first-admission delay. It
            // may shorten only the matching observation's refill probe, never
            // the full-drain horizon or a newer response's schedule
            bucket.remaining = 0
            bucket.until = Math.max(bucket.until, until)
            bucket.next = until
            bucket.sequence = sequence
            if (bucket.probe.kind === "inFlight" && sequence === bucket.probe.sequence) bucket.probe = noProbe
            return
        }
        this.#store(
            key,
            {
                remaining: 0,
                until,
                sequence: sequence ?? ++this.#sequence,
                limit: undefined,
                next: undefined,
                proven: 0,
                missing: undefined,
                initial: 0,
            },
            now,
        )
    }

    /** A coordinator delay holds the bucket without replacing its locally observed capacity or refill schedule */
    pauseRoute(route: RateRoute, until: number, now: number) {
        const alias = this.#alias(route.key, now)
        // A coordinator grant names no bucket. Until a response establishes sharing, hold only this endpoint.
        // Distinct resources such as invite codes can use the same provisional operation group
        if (!alias) {
            if (this.#roomForAlias(now))
                this.#aliases.set(route.key, {
                    key: route.provisional,
                    sequence: 0,
                    expires: now + aliasIdleMs,
                    carryUntil: until,
                })
            else this.#overflowUntil = Math.max(this.#overflowUntil, until)
            return
        }
        if (alias.key === route.provisional) {
            alias.carryUntil = Math.max(alias.carryUntil, until)
            return
        }
        const key = alias.key
        const bucket = this.#buckets.get(key)
        if (bucket) bucket.coordinatorUntil = Math.max(bucket.coordinatorUntil, until)
        else if (this.#roomFor(key, until, now))
            this.#buckets.set(key, {
                remaining: 0,
                until: now,
                coordinatorUntil: until,
                pending: undefined,
                sequence: 0,
                probe: noProbe,
                refillMs: undefined,
            })
    }

    /** Read-only summary of retained buckets, aliases, requests in flight and active probes for model verification */
    inspect(): {
        readonly flights: number
        readonly buckets: number
        readonly aliases: number
        readonly overflowUntil: number
        readonly probes: readonly { readonly bucket: RateBucketKey; readonly probe: Readonly<BucketProbe> }[]
    } {
        const probes: { readonly bucket: RateBucketKey; readonly probe: Readonly<BucketProbe> }[] = []
        for (const [key, bucket] of this.#buckets) {
            if (bucket.probe.kind !== "none") probes.push({ bucket: key, probe: { ...bucket.probe } })
        }
        return {
            flights: this.#flights.size,
            buckets: this.#buckets.size,
            aliases: this.#aliases.size,
            overflowUntil: this.#overflowUntil,
            probes,
        }
    }

    clear() {
        this.#aliases.clear()
        this.#buckets.clear()
        this.#flights.clear()
        this.#overflowUntil = 0
    }
}

/**
 * A log-safe template for a caller-supplied path, whose segments the SDK did not build: The routeTemplate placeholders,
 * then every remaining segment that is not a short lower-case word, such as a code or credential, becomes :value
 */
export function callerRouteTemplate(path: string): string {
    return routeTemplate(path)
        .split("/")
        .map((part) =>
            part === "" ||
            part.startsWith(":") ||
            (part.length <= 32 && /^(?:@me|[a-z]+(?:[-_][a-z]+)*\d?)$/.test(part))
                ? part
                : ":value",
        )
        .join("/")
}

/** A log-safe route template: IDs, invite codes, stream keys, emoji and webhook tokens become placeholders and the query is removed */
export function routeTemplate(path: string, webhookId?: string): string {
    const pathname = `${webhookId === undefined ? "" : "/webhooks/:id/:token"}${path.split("?")[0]}`
    const parts = pathname.split("/")
    return parts
        .map((part, index) => {
            const previous = parts[index - 1]
            if (part === "" || part.startsWith(":")) return part
            if (previous === "streams") return ":stream"
            if (previous === "invites" || previous === "vanity-url" || previous === "gifts") return ":code"
            if (index > 1 && parts[index - 2] === "webhooks" && previous !== undefined && /^\d+$/.test(previous))
                return ":token"
            if (/^\d+$/.test(part)) return ":id"
            if (previous === "reactions") return ":emoji"
            return /^[a-z@][a-z0-9@._-]*$/i.test(part) ? part : ":value"
        })
        .join("/")
}
