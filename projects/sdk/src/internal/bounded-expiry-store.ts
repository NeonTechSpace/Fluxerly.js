/**
 * Bounded LRU and TTL store shared by the optional SDK caches.
 * Invariant: Retained entries stay within maxSize and maxBytes, expired entries are removed before live LRU eviction,
 * a single next-expiry timer tracks the earliest deadline on LogicalScheduler (respecting maximumTimerMs), and
 * dispose cancels pending timers and drops retained references.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import type { CacheDiagnostic } from "#sdk/client"
import { ExpiryQueue, ExpiryTimer } from "./expiry-queue.js"
import type { LogicalScheduler } from "./logical-scheduler.js"

/** Running lookup and eviction totals of one cache category, copied into its CacheDiagnostic */
export type CacheStats = { hits: number; misses: number; evictions: { capacity: number; expiry: number } }

/** An empty CacheDiagnostic for a cache category that is not enabled */
export function emptyCacheDiagnostic(stats?: Readonly<CacheStats>): CacheDiagnostic {
    return {
        configured: false,
        retainedEntries: 0,
        accountedBytes: 0,
        maxEntries: null,
        maxBytes: null,
        hits: stats?.hits ?? 0,
        misses: stats?.misses ?? 0,
        evictions: {
            capacity: stats?.evictions.capacity ?? 0,
            expiry: stats?.evictions.expiry ?? 0,
        },
    }
}

const maxByteEstimateDepth = 64

function positiveIntDigits(value: number): number {
    if (value < 10) return 1
    if (value < 100) return 2
    if (value < 1_000) return 3
    if (value < 10_000) return 4
    if (value < 100_000) return 5
    if (value < 1_000_000) return 6
    if (value < 10_000_000) return 7
    if (value < 100_000_000) return 8
    if (value < 1_000_000_000) return 9
    if (value < 10_000_000_000) return 10
    if (value < 100_000_000_000) return 11
    if (value < 1_000_000_000_000) return 12
    if (value < 10_000_000_000_000) return 13
    if (value < 100_000_000_000_000) return 14
    if (value < 1_000_000_000_000_000) return 15
    return 16
}

function jsonNumberByteLength(value: number): number {
    if (!Number.isFinite(value)) return 4
    if (value === 0) return 1
    if (Number.isSafeInteger(value)) return value < 0 ? 1 + positiveIntDigits(-value) : positiveIntDigits(value)
    return String(value).length
}

function bigIntStringByteLength(value: bigint): number {
    const sign = value < 0n ? 1 : 0
    const abs = value < 0n ? -value : value
    if (abs <= 9_007_199_254_740_991n) return 2 + sign + positiveIntDigits(Number(abs))
    if (abs < 9_007_199_254_740_992_000_000_000n) return 2 + sign + positiveIntDigits(Number(abs / 1_000_000_000n)) + 9
    return 2 + sign + abs.toString().length
}

function jsonStringByteLength(text: string): number {
    const length = text.length
    let bytes = 2
    for (let index = 0; index < length; index++) {
        const code = text.charCodeAt(index)
        if (code >= 0x20 && code < 0x80 && code !== 0x22 && code !== 0x5c) {
            bytes += 1
        } else if (code < 0x80) {
            if (
                code === 0x22 ||
                code === 0x5c ||
                code === 0x08 ||
                code === 0x09 ||
                code === 0x0a ||
                code === 0x0c ||
                code === 0x0d
            )
                bytes += 2
            else bytes += 6
        } else if (code < 0x800) {
            bytes += 2
        } else if (code >= 0xd800 && code <= 0xdfff) {
            if (code <= 0xdbff && index + 1 < length) {
                const next = text.charCodeAt(index + 1)
                if (next >= 0xdc00 && next <= 0xdfff) {
                    bytes += 4
                    index += 1
                    continue
                }
            }
            bytes += 6
        } else {
            bytes += 3
        }
    }
    return bytes
}

const byteFlagBigInt = 1
const byteFlagToJson = 2

function estimateJsonArrayBytes(items: readonly unknown[], allowBigInt: boolean, depth: number): number {
    const length = items.length
    if (length === 0) return 2
    const itemFlags = allowBigInt ? byteFlagBigInt | byteFlagToJson : byteFlagToJson
    let bytes = 2 + (length - 1)
    for (let index = 0; index < length; index++) {
        const itemBytes = estimateJsonValueBytes(items[index], itemFlags, String(index), depth + 1)
        bytes += itemBytes === undefined ? 4 : itemBytes
    }
    return bytes
}

function estimateJsonObjectBytes(value: object, allowBigInt: boolean, depth: number): number {
    const proto: unknown = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) {
        if (value instanceof Number) return jsonNumberByteLength(value.valueOf())
        if (value instanceof String) return jsonStringByteLength(value.valueOf())
        if (value instanceof Boolean) return value.valueOf() ? 4 : 5
    }
    const propFlags = allowBigInt ? byteFlagBigInt | byteFlagToJson : byteFlagToJson
    let bytes = 2
    let count = 0
    const record = value as Record<string, unknown>
    for (const property in record) {
        if (!Object.hasOwn(record, property)) continue
        const itemBytes = estimateJsonValueBytes(record[property], propFlags, property, depth + 1)
        if (itemBytes === undefined) continue
        bytes += jsonStringByteLength(property) + 1 + itemBytes
        count += 1
    }
    if (count > 1) bytes += count - 1
    return bytes
}

function estimateJsonValueBytes(value: unknown, flags: number, key: string, depth: number): number | undefined {
    if (value === null) return 4
    const kind = typeof value
    if (kind === "string") return jsonStringByteLength(value as string)
    if (kind === "number") return jsonNumberByteLength(value as number)
    if (kind === "boolean") return (value as boolean) ? 4 : 5
    const allowBigInt = (flags & byteFlagBigInt) !== 0
    if (kind === "bigint") {
        if (!allowBigInt) throw new TypeError("Do not know how to serialize a BigInt")
        return bigIntStringByteLength(value as bigint)
    }
    if (kind !== "object") return undefined
    if (depth > maxByteEstimateDepth) {
        const serialized = allowBigInt
            ? JSON.stringify(value, (_, item) => (typeof item === "bigint" ? item.toString() : item))
            : JSON.stringify(value)
        return serialized === undefined ? undefined : Buffer.byteLength(serialized)
    }
    if ((flags & byteFlagToJson) !== 0) {
        const toJson = (value as { readonly toJSON?: unknown }).toJSON
        if (typeof toJson === "function")
            return estimateJsonValueBytes(toJson.call(value, key), flags & ~byteFlagToJson, key, depth + 1)
    }
    if (Array.isArray(value)) return estimateJsonArrayBytes(value, allowBigInt, depth)
    return estimateJsonObjectBytes(value as object, allowBigInt, depth)
}

/** Accounted UTF-8 JSON byte length of a retained cache snapshot without allocating intermediate JSON text */
export function jsonByteLength(value: unknown): number {
    return estimateJsonValueBytes(value, byteFlagToJson, "", 0) ?? 0
}

/** Accounted UTF-8 JSON byte length of a snapshot that may contain bigint permission fields */
export function bigIntJsonByteLength(value: unknown): number {
    return estimateJsonValueBytes(value, byteFlagBigInt | byteFlagToJson, "", 0) ?? 0
}

/** Configuration and lifecycle callbacks for one BoundedExpiryStore */
export interface BoundedExpiryStoreOptions<K, V> {
    /** Timer owner label reported if a logical-scheduler callback fails */
    readonly owner: string
    /** Maximum number of retained entries */
    readonly maxSize: number
    /** Maximum accounted bytes across retained entries. Defaults to Infinity */
    readonly maxBytes?: number
    /** Default TTL in milliseconds for entries inserted without a per-entry override, or null for no expiry */
    readonly maxAgeMs?: number | null
    /** Monotonic millisecond clock */
    readonly now: () => number
    /** Optional scope-owned logical scheduler. Falls back to unref'd host timers when omitted */
    readonly logical?: LogicalScheduler | undefined
    /** Accounted byte size of one retained value. Defaults to 0 */
    readonly sizeOf?: (value: V) => number
    /** Called after a new or replacement entry is retained */
    readonly onSet?: (key: K, value: V, previous?: V) => void
    /** Called after an entry is explicitly removed or dropped because a replacement did not fit */
    readonly onDelete?: (key: K, value: V) => void
    /** Called after an entry is evicted for capacity under maxSize or maxBytes */
    readonly onEvict?: (key: K, value: V) => void
    /** Called after an entry expires lazily on lookup or eagerly on purge or timer */
    readonly onExpire?: (key: K, value: V) => void
    /** Called after clear empties the store, receiving whether any entries were held */
    readonly onClear?: (hadEntries: boolean) => void
}

/** Per-entry retention options for set */
export interface BoundedExpirySetOptions {
    /** Override the store's default TTL for this entry, in milliseconds. Zero refuses retention and null keeps no expiry */
    readonly maxAgeMs?: number | null
    /** Optional logical clock timestamp used for expiry purging and deadline calculation */
    readonly now?: number
}

/** One unexpired entry exported from a BoundedExpiryStore, with its expiry in the store's logical clock */
export interface SnapshotStoreEntry<K, V> {
    readonly key: K
    readonly value: V
    readonly expiresAt: number | null
}

/** Record one live-touched key in a bounded set so dirty-key conflict fencing never grows without limit */
export function markBoundedKey(set: Set<string>, key: string, maxKeys = 16_384): void {
    if (set.has(key)) return
    if (set.size >= maxKeys) {
        const oldest = set.values().next().value
        if (oldest !== undefined) set.delete(oldest)
    }
    set.add(key)
}

/**
 * Translate a wall-clock snapshot expiry timestamp into the store's logical clock and tighten it against a cache
 * category's own retention policy, returning "expired" when the entry cannot be retained
 */
export function resolveHydratedExpiry(
    wallExpiresAt: number | null,
    wallNow: number,
    logicalNow: number,
    policyMaxAgeMs: number | null,
): number | null | "expired" {
    let remaining: number | null = null
    if (wallExpiresAt !== null) {
        if (!Number.isFinite(wallExpiresAt) || wallExpiresAt <= wallNow) return "expired"
        remaining = wallExpiresAt - wallNow
    }
    if (policyMaxAgeMs !== null) {
        if (policyMaxAgeMs <= 0) return "expired"
        remaining = remaining === null ? policyMaxAgeMs : Math.min(remaining, policyMaxAgeMs)
    }
    return remaining === null ? null : logicalNow + remaining
}

type StoreEntry<K, V> = {
    readonly key: K
    readonly value: V
    readonly bytes: number
    readonly expires: number | null
}

/** Bounded LRU map with optional byte budget, lazy-deletion expiry heap and a single next-expiry timer */
export class BoundedExpiryStore<K, V> {
    readonly #entries = new Map<K, StoreEntry<K, V>>()
    readonly #stats: CacheStats = { hits: 0, misses: 0, evictions: { capacity: 0, expiry: 0 } }
    readonly #expiry = new ExpiryQueue<StoreEntry<K, V> & { readonly expires: number }>(
        (entry) => this.#entries.get(entry.key) === entry,
    )
    readonly #timer: ExpiryTimer
    readonly #maxSize: number
    readonly #maxBytes: number
    readonly #maxAgeMs: number | null
    readonly #now: () => number
    readonly #sizeOf: (value: V) => number
    readonly #onSet: ((key: K, value: V, previous?: V) => void) | undefined
    readonly #onDelete: ((key: K, value: V) => void) | undefined
    readonly #onEvict: ((key: K, value: V) => void) | undefined
    readonly #onExpire: ((key: K, value: V) => void) | undefined
    readonly #onClear: ((hadEntries: boolean) => void) | undefined
    #bytes = 0
    #disposed = false

    constructor(options: BoundedExpiryStoreOptions<K, V>) {
        this.#maxSize = options.maxSize
        this.#maxBytes = options.maxBytes ?? Number.POSITIVE_INFINITY
        this.#maxAgeMs = options.maxAgeMs ?? null
        this.#now = options.now
        this.#sizeOf = options.sizeOf ?? (() => 0)
        this.#onSet = options.onSet
        this.#onDelete = options.onDelete
        this.#onEvict = options.onEvict
        this.#onExpire = options.onExpire
        this.#onClear = options.onClear
        this.#timer = new ExpiryTimer(
            options.owner,
            options.now,
            () => {
                this.purge()
            },
            options.logical,
        )
    }

    /** Number of currently retained entries, without purging */
    get size(): number {
        return this.#entries.size
    }

    /** Total accounted bytes across currently retained entries, without purging */
    get accountedBytes(): number {
        return this.#bytes
    }

    /** Read the retained value without expiring it, counting a lookup or promoting LRU order */
    peekRaw(key: K): V | undefined {
        return this.#entries.get(key)?.value
    }

    /** Read the retained value if unexpired (and matching an optional predicate), without counting a lookup or promoting LRU */
    peek(key: K, match?: (value: V) => boolean): V | undefined {
        return this.#peekEntry(key, match)?.value
    }

    /** Read the retained value if unexpired (and matching an optional predicate), updating hit/miss totals and LRU order */
    get(key: K, match?: (value: V) => boolean): V | undefined {
        const entry = this.#peekEntry(key, match)
        if (!entry) {
            this.#stats.misses++
            return undefined
        }
        this.#stats.hits++
        this.#entries.delete(key)
        this.#entries.set(key, entry)
        return entry.value
    }

    /** Promote an existing retained entry to most-recently-used without changing expiry or lookup totals */
    touch(key: K): boolean {
        const entry = this.#entries.get(key)
        if (!entry) return false
        this.#entries.delete(key)
        this.#entries.set(key, entry)
        return true
    }

    /** Record one caller-managed lookup hit, such as a complete role-list read */
    recordHit(): void {
        this.#stats.hits++
    }

    /** Record one caller-managed lookup miss, such as an incomplete role-list read */
    recordMiss(): void {
        this.#stats.misses++
    }

    /**
     * Store or replace one entry under maxSize and maxBytes, purging expired entries before evicting live LRU entries.
     * Replacing an existing key reports one onSet without an intermediate onDelete. When an entry cannot be retained
     * (age 0, maxSize 0, or bytes above maxBytes), any replaced entry triggers onDelete and false is returned
     */
    set(key: K, value: V, options?: BoundedExpirySetOptions): boolean {
        if (this.#disposed) return false
        const age = options !== undefined && "maxAgeMs" in options ? (options.maxAgeMs ?? null) : this.#maxAgeMs
        const existing = this.#entries.get(key)
        if (existing !== undefined) {
            this.#entries.delete(key)
            this.#bytes -= existing.bytes
        }
        const bytes = age === 0 || this.#maxSize === 0 ? 0 : this.#sizeOf(value)
        if (age === 0 || this.#maxSize === 0 || bytes > this.#maxBytes) {
            if (existing !== undefined) this.#onDelete?.(key, existing.value)
            this.#schedule()
            return false
        }
        const currentNow = options?.now ?? this.#now()
        this.#purgeExpired(currentNow)
        while (this.#entries.size >= this.#maxSize || this.#bytes > this.#maxBytes - bytes) {
            const oldest = this.#entries.values().next().value!
            this.#entries.delete(oldest.key)
            this.#bytes -= oldest.bytes
            this.#stats.evictions.capacity++
            this.#onEvict?.(oldest.key, oldest.value)
        }
        const expires = age === null ? null : currentNow + age
        const entry: StoreEntry<K, V> = { key, value, bytes, expires }
        this.#entries.set(key, entry)
        this.#bytes += bytes
        if (expires !== null) this.#expiry.push(entry as StoreEntry<K, V> & { readonly expires: number })
        this.#onSet?.(key, value, existing?.value)
        this.#schedule()
        return true
    }

    /** Remove one retained entry matching key (and optional predicate), reporting onDelete and returning whether it existed */
    delete(key: K, match?: (value: V) => boolean): boolean {
        const entry = this.#entries.get(key)
        if (!entry || (match !== undefined && !match(entry.value))) return false
        this.#entries.delete(key)
        this.#bytes -= entry.bytes
        this.#onDelete?.(key, entry.value)
        this.#schedule()
        return true
    }

    /** Remove each retained entry named in keys (and matching an optional predicate), reporting onDelete and rescheduling once */
    deleteKeys(keys: Iterable<K>, match?: (value: V, key: K) => boolean): number {
        let removed = 0
        for (const key of keys) {
            const entry = this.#entries.get(key)
            if (!entry || (match !== undefined && !match(entry.value, key))) continue
            this.#entries.delete(key)
            this.#bytes -= entry.bytes
            this.#onDelete?.(key, entry.value)
            removed++
        }
        if (removed > 0) this.#schedule()
        return removed
    }

    /** Remove every retained entry matched by predicate, reporting onDelete for each and rescheduling once */
    deleteWhere(predicate: (value: V, key: K) => boolean): number {
        let removed = 0
        for (const entry of this.#entries.values()) {
            if (!predicate(entry.value, entry.key)) continue
            this.#entries.delete(entry.key)
            this.#bytes -= entry.bytes
            this.#onDelete?.(entry.key, entry.value)
            removed++
        }
        if (removed > 0) this.#schedule()
        return removed
    }

    /** Purge every expired entry in deadline order and reschedule the next-expiry timer */
    purge(now?: number): number {
        if (this.#expiry.size === 0) return 0
        const removed = this.#purgeExpired(now)
        this.#schedule()
        return removed
    }

    /** Remove all retained entries, clear expiry tickets and cancel any armed timer */
    clear(): boolean {
        const hadEntries = this.#entries.size > 0
        this.#entries.clear()
        this.#bytes = 0
        this.#expiry.clear()
        this.#timer.cancel()
        this.#onClear?.(hadEntries)
        return hadEntries
    }

    /** Clear retained entries, cancel pending timers and refuse future writes */
    dispose(): void {
        if (this.#disposed) return
        this.#disposed = true
        this.clear()
    }

    /** Iterate retained values in LRU-to-MRU order without purging or promoting */
    *values(): IterableIterator<V> {
        for (const entry of this.#entries.values()) yield entry.value
    }

    /** Return up to limit unexpired retained values in LRU-to-MRU order without promoting */
    entries(limit: number = Number.POSITIVE_INFINITY): readonly V[] {
        this.purge()
        const result: V[] = []
        if (limit > 0) {
            for (const entry of this.#entries.values()) {
                result.push(entry.value)
                if (result.length === limit) break
            }
        }
        return Object.freeze(result)
    }

    /**
     * Return unexpired retained entries with their logical expiry timestamps in LRU-to-MRU order without promoting
     * recency or counting lookups
     */
    snapshotEntries(): readonly SnapshotStoreEntry<K, V>[] {
        this.purge()
        const result: SnapshotStoreEntry<K, V>[] = []
        for (const entry of this.#entries.values()) {
            result.push(Object.freeze({ key: entry.key, value: entry.value, expiresAt: entry.expires }))
        }
        return Object.freeze(result)
    }

    /**
     * Hydrate one entry from a snapshot without bypassing capacity or expiry bounds.
     * Returns true when retained, or false when disposed, already expired, blocked by an existing unexpired entry
     * (when overwriteExisting is false), or too large for maxSize/maxBytes
     */
    hydrateEntry(key: K, value: V, expiresAt: number | null, overwriteExisting = false, now?: number): boolean {
        if (this.#disposed) return false
        const currentNow = now ?? this.#now()
        if (expiresAt !== null && (!Number.isFinite(expiresAt) || expiresAt <= currentNow)) return false
        if (!overwriteExisting && this.#peekEntry(key, undefined, currentNow) !== undefined) return false
        const remaining = expiresAt === null ? null : Math.max(1, Math.ceil(expiresAt - currentNow))
        return this.set(key, value, { maxAgeMs: remaining, now: currentNow })
    }

    /** Purge expired entries and return a diagnostic snapshot of capacity, bytes and lookup/eviction totals */
    diagnostics(): CacheDiagnostic {
        this.purge()
        return {
            configured: true,
            retainedEntries: this.#entries.size,
            accountedBytes: this.#bytes,
            maxEntries: this.#maxSize,
            maxBytes: Number.isFinite(this.#maxBytes) ? this.#maxBytes : null,
            hits: this.#stats.hits,
            misses: this.#stats.misses,
            evictions: { ...this.#stats.evictions },
        }
    }

    #peekEntry(key: K, match?: (value: V) => boolean, now?: number): StoreEntry<K, V> | undefined {
        const entry = this.#entries.get(key)
        if (!entry || (match !== undefined && !match(entry.value))) return undefined
        if (entry.expires !== null && entry.expires <= (now ?? this.#now())) {
            this.#entries.delete(key)
            this.#bytes -= entry.bytes
            this.#stats.evictions.expiry++
            this.#onExpire?.(key, entry.value)
            this.#schedule()
            return undefined
        }
        return entry
    }

    #purgeExpired(now?: number): number {
        let removed = 0
        this.#expiry.purge(now ?? this.#now(), (entry) => {
            if (this.#entries.get(entry.key) !== entry) return
            this.#entries.delete(entry.key)
            this.#bytes -= entry.bytes
            this.#stats.evictions.expiry++
            this.#onExpire?.(entry.key, entry.value)
            removed++
        })
        return removed
    }

    #schedule(): void {
        if (this.#disposed) {
            this.#timer.cancel()
            this.#expiry.clear()
            return
        }
        this.#expiry.compact(this.#entries.size)
        this.#timer.set(this.#expiry.next())
    }
}
