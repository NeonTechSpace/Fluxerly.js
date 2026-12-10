/**
 * Learned rate-limit buckets and aliases for one REST owner.
 * Invariant: The owner bounds how many aliases and windows it keeps. Unknown hashes group conservatively within their bucket, and
 * unbound resource parameters or exhausted tracking keep conservative client-wide waits. Known active pauses survive remapping or
 * eviction, an older response never overwrites a newer alias, alias keys never keep credential-bearing URLs or query strings, and
 * no learning crosses REST owners, credentials or instance selections. History and single-message fetches use separate
 * provisional groups while sharing global admission. Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import { rateLimitParameters } from "./rate-limit-templates.js"

const capacity = 2048
const aliasIdleMs = 300_000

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

/** State of the single refill probe allowed once integer remaining reaches zero */
export type BucketProbe =
    | { readonly kind: "none" }
    | {
          readonly kind: "reserved"
          readonly route: string
          remaining: number | undefined
          incomplete: boolean
      }
    | {
          readonly kind: "inFlight"
          readonly route: string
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
    next?: number
    sequence: number
    probe: BucketProbe
}
type Alias = { key: RateBucketKey; sequence: number; expires: number; carryUntil: number }
export interface RateRoute {
    readonly key: RateRouteKey
    readonly endpoint: RateBucketKey
    readonly provisional: RateBucketKey
    readonly parameters: Readonly<Record<string, string>>
}
export type RateAttempt = { readonly route: RateRoute; readonly sequence: number }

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
    // Message, member, role, emoji, gift code and webhook token segments do not partition these learned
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
}

/** How an observation relates to the live bucket it updates */
function compareObservation(active: Bucket | undefined, observation: BucketObservation) {
    const { remaining, sequence, limit } = observation
    const newest = !active || sequence >= active.sequence
    const changedLimit = active?.limit !== undefined && limit !== undefined && active.limit !== limit
    const probe = active?.probe ?? noProbe
    const refreshedProbe = probe.kind === "inFlight" && sequence === probe.sequence
    const observedProbeRemaining = probe.kind === "none" ? undefined : Math.min(probe.remaining ?? remaining, remaining)
    const conservativeProbe = probe.kind !== "none" && (probe.incomplete || changedLimit)
    const refreshesSchedule = newest || refreshedProbe
    const retainedLimit = newest
        ? changedLimit
            ? Math.min(active!.limit!, limit!)
            : (limit ?? active?.limit)
        : active?.limit
    return {
        changedLimit,
        refreshedProbe,
        observedProbeRemaining,
        conservativeProbe,
        refreshesSchedule,
        retainedLimit,
    }
}

/** Advance a live probe after an observation from another attempt, or clear it once the probe itself answered */
function nextProbe(
    probe: BucketProbe,
    refreshed: boolean,
    remaining: number | undefined,
    incomplete: boolean,
): BucketProbe {
    if (refreshed) return noProbe
    switch (probe.kind) {
        case "none":
            return noProbe
        case "reserved":
            return { kind: "reserved", route: probe.route, remaining, incomplete }
        case "inFlight":
            return { kind: "inFlight", route: probe.route, sequence: probe.sequence, remaining, incomplete }
    }
}

/** The bucket after one observation, which can only tighten a live bucket's remaining requests and pause */
function mergedBucket(active: Bucket | undefined, observation: BucketObservation): Bucket {
    const { remaining, until, sequence, next } = observation
    const {
        changedLimit,
        refreshedProbe,
        observedProbeRemaining,
        conservativeProbe,
        refreshesSchedule,
        retainedLimit,
    } = compareObservation(active, observation)
    return {
        remaining: refreshedProbe
            ? conservativeProbe
                ? 0
                : (observedProbeRemaining ?? remaining)
            : Math.min(active?.remaining ?? remaining, remaining),
        until: Math.max(active?.until ?? 0, until),
        ...(refreshesSchedule && !changedLimit && !conservativeProbe && next !== undefined
            ? { next: Math.max(active?.next ?? 0, next) }
            : !refreshesSchedule && active?.next !== undefined
              ? { next: active.next }
              : {}),
        ...(retainedLimit === undefined ? {} : { limit: retainedLimit }),
        sequence: Math.max(active?.sequence ?? 0, sequence),
        probe: nextProbe(active?.probe ?? noProbe, refreshedProbe, observedProbeRemaining, conservativeProbe),
    }
}

/** Per-client bucket learning. Eviction cannot discard an unexpired denial */
export class RateLimits {
    #aliases = new Map<string, Alias>()
    #buckets = new Map<RateBucketKey, Bucket>()
    #sequence = 0
    #overflowUntil = 0

    begin(route: RateRoute): RateAttempt {
        const sequence = ++this.#sequence
        const alias = this.#aliases.get(route.key)
        const bucket = this.#buckets.get(alias?.key ?? route.provisional)
        if (bucket?.probe.kind === "reserved" && bucket.probe.route === route.key)
            bucket.probe = {
                kind: "inFlight",
                route: bucket.probe.route,
                sequence,
                remaining: bucket.probe.remaining,
                incomplete: bucket.probe.incomplete,
            }
        return { route, sequence }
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
        return bucket !== undefined && bucket.until > now && bucket.remaining <= 0
    }

    #wait(key: RateBucketKey, now: number, firm = false) {
        const bucket = this.#buckets.get(key)
        if (bucket && bucket.until <= now) {
            this.#buckets.delete(key)
            return 0
        }
        if (!bucket || bucket.remaining > 0) return 0
        if (bucket.probe.kind !== "none" && !firm) return bucket.until
        return bucket.next !== undefined && bucket.next < bucket.until ? bucket.next : bucket.until
    }

    /**
     * The logical time before which the route may not send, or 0 when it may send now. A firm wait leaves out the hold
     * of an outstanding refill probe, whose answer can reopen the bucket early, so the route cannot send before it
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

    reserve(route: RateRoute | string, now: number): boolean {
        if (this.#buckets.size === 0 && this.#aliases.size === 0) return false
        const resolved = resolveRoute(route)
        const alias = this.#alias(resolved.key, now)
        const bucket = this.#buckets.get(alias?.key ?? resolved.provisional)
        if (!bucket || bucket.until <= now) return false
        if (bucket.remaining > 0) {
            bucket.remaining--
            return bucket.remaining === 0
        }
        if (bucket.next !== undefined && bucket.next <= now && bucket.probe.kind === "none") {
            // Once integer remaining reaches zero, only one request may test the
            // next refill. Its response must refresh the schedule before another
            // request can use the same bucket
            bucket.probe = { kind: "reserved", route: resolved.key, remaining: undefined, incomplete: false }
            return true
        }
        return true
    }

    #store(key: RateBucketKey, observation: BucketObservation, now: number) {
        const previous = this.#buckets.get(key)
        if ((!previous || previous.until <= now) && !this.#roomFor(key, observation.until, now)) return
        const active = previous && previous.until > now ? previous : undefined
        this.#buckets.set(key, mergedBucket(active, observation))
    }

    /**
     * Make room for a bucket with no live entry, dropping expired buckets and then one bucket with requests left. Without
     * room this returns false and pauses conservatively rather than forgetting a known limit
     */
    #roomFor(key: RateBucketKey, until: number, now: number): boolean {
        for (const [candidate, bucket] of this.#buckets) if (bucket.until <= now) this.#buckets.delete(candidate)
        if (!this.#buckets.has(key) && this.#buckets.size >= capacity) {
            for (const [candidate, bucket] of this.#buckets) {
                if (bucket.remaining > 0) {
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

    /** Map a route to the bucket a valid header names, returning the key and whether conservative overflow must apply */
    #learnBucket(attempt: RateAttempt, header: string, previous: Alias | undefined, now: number) {
        const { route, sequence } = attempt
        const parameters = rateLimitParameters.get(header) ?? []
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
            if (!previous && this.#aliases.size >= capacity) {
                for (const [candidate, alias] of this.#aliases) {
                    if (alias.expires <= now && !this.#protected(alias.key, now) && alias.carryUntil <= now)
                        this.#aliases.delete(candidate)
                }
            }
            if (!previous && this.#aliases.size >= capacity) {
                for (const [candidate, alias] of this.#aliases) {
                    if (!this.#protected(alias.key, now) && alias.carryUntil <= now) {
                        this.#aliases.delete(candidate)
                        break
                    }
                }
            }
            if (previous || this.#aliases.size < capacity) {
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
        return { key, missingParameters }
    }

    observe(attempt: RateAttempt, response: Response, now: number): RateTarget {
        const { route, sequence } = attempt
        const previous = this.#alias(route.key, now)
        const header = response.headers.get("x-ratelimit-bucket")
        let key: RateBucketKey = previous?.key ?? route.provisional
        let missingParameters = false
        if (header !== null && /^[a-zA-Z0-9_-]{1,128}$/.test(header))
            ({ key, missingParameters } = this.#learnBucket(attempt, header, previous, now))
        const remainingText = response.headers.get("x-ratelimit-remaining")
        const resetText = response.headers.get("x-ratelimit-reset-after")
        const limitText = response.headers.get("x-ratelimit-limit")
        const remaining = remainingText !== null && /^\d+$/.test(remainingText) ? Number(remainingText) : NaN
        const delay = resetText !== null && /^\d+(?:\.\d+)?$/.test(resetText) ? Number(resetText) * 1000 : NaN
        const limit = limitText !== null && /^\d+$/.test(limitText) ? Number(limitText) : NaN
        if (Number.isSafeInteger(remaining) && remaining >= 0 && Number.isFinite(delay) && delay > 0) {
            const until = now + delay
            const complete = Number.isSafeInteger(limit) && limit > 0 && remaining <= limit
            // With zero integer remaining, the hidden bucket level is in
            // (limit - 1, limit]. A limit-th of the full-drain delay is therefore
            // never earlier than the first instant one whole request fits. One
            // in-flight probe then refreshes the schedule. No leak rate is inferred
            // from (limit - remaining), whose fractional level is not observable
            const next = complete && remaining === 0 ? now + Math.ceil(delay / limit) : undefined
            this.#store(key, { remaining, until, sequence, limit: complete ? limit : undefined, next }, now)
            if (missingParameters) this.#overflowUntil = Math.max(this.#overflowUntil, until)
        } else {
            const bucket = this.#buckets.get(key)
            if (
                bucket !== undefined &&
                bucket.probe.kind !== "none" &&
                (bucket.probe.kind === "reserved" || sequence !== bucket.probe.sequence)
            )
                bucket.probe.incomplete = true
            if (bucket && sequence >= bucket.sequence) {
                // Incomplete or changing metadata cannot keep a speculative refill
                // schedule. Preserve the known full-drain pause instead
                delete bucket.next
                bucket.sequence = sequence
            }
        }
        // Missing resource bindings or pinned-capacity pressure must not let the
        // attempt's later body-only denial bypass the conservative overflow gate
        return missingParameters ? overflowTarget : key
    }

    pause(target: RateTarget | RateRouteKey, until: number, now: number, sequence?: number) {
        const parsed = parseTarget(target)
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
            { remaining: 0, until, sequence: sequence ?? ++this.#sequence, limit: undefined, next: undefined },
            now,
        )
    }

    /** Pause a route's active bucket (its learned alias when known, otherwise its provisional bucket) */
    pauseRoute(route: RateRoute, until: number, now: number) {
        const alias = this.#alias(route.key, now)
        this.pause(alias?.key ?? route.provisional, until, now)
    }

    /** Read-only summary of retained buckets, aliases and active probes for model verification */
    inspect(): {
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
            buckets: this.#buckets.size,
            aliases: this.#aliases.size,
            overflowUntil: this.#overflowUntil,
            probes,
        }
    }

    clear() {
        this.#aliases.clear()
        this.#buckets.clear()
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
