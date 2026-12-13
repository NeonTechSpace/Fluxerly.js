/// <reference lib="esnext.disposable" preserve="true" />
/**
 * Zero-dependency metrics aggregation, Prometheus text exposition and duck-typed OpenTelemetry Meter bridge for
 * Fluxerly SDK `Observation` records and `ClientDiagnostics` snapshots.
 * Import from `@neontechspace/fluxerly/otel` with no third-party telemetry dependencies
 *
 * @packageDocumentation
 */
// Invariant: Imports no third-party telemetry packages, uses only bounded route templates and label sets with
// cardinality guards, and keeps `observe` strictly synchronous and non-throwing.
// Implements [SDK contracts: Logging and diagnostics](/docs/SDK-CONTRACTS.md)
import type { ClientDiagnostics } from "#sdk/client"
import { ConfigurationError } from "#sdk/errors"
import { integerInRange, record } from "#sdk/internal/decode/primitives"
import type { Observation, Observer } from "#sdk/observer"

const defaultPrefix = "fluxerly"
const defaultMaxSeries = 512
const defaultLatencyBucketsMs: readonly number[] = Object.freeze([
    5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 30_000,
])
const validPrefixPattern = /^[a-zA-Z_][a-zA-Z0-9_]*$/
const overflowSeriesKey = "__other__"

/**
 * Primitive label values accepted by duck-typed OpenTelemetry instruments
 *
 * @category Logging and diagnostics
 */
export type MetricAttributeValue = string | number | boolean

/**
 * Label dictionary passed to duck-typed OpenTelemetry instruments
 *
 * @category Logging and diagnostics
 */
export type MetricAttributes = Readonly<Record<string, MetricAttributeValue>>

/**
 * Metadata passed when registering an instrument on a duck-typed OpenTelemetry Meter
 *
 * @category Logging and diagnostics
 */
export interface MetricInstrumentOptions {
    /** Human-readable description of what the instrument measures */
    readonly description?: string
    /** Optional measurement unit such as `"ms"` or `"1"` */
    readonly unit?: string
}

/**
 * Duck-typed monotonic Counter structurally compatible with `@opentelemetry/api` Counter
 *
 * @category Logging and diagnostics
 */
export interface MetricCounter {
    /** Increment the counter by a non-negative amount with optional labels */
    add(value: number, attributes?: MetricAttributes): void
}

/**
 * Duck-typed Histogram structurally compatible with `@opentelemetry/api` Histogram
 *
 * @category Logging and diagnostics
 */
export interface MetricHistogram {
    /** Record one numeric measurement with optional labels */
    record(value: number, attributes?: MetricAttributes): void
}

/**
 * Observation sink passed to an OpenTelemetry ObservableGauge scrape callback
 *
 * @category Logging and diagnostics
 */
export interface MetricObservableResult {
    /** Report a current gauge value with optional labels */
    observe(value: number, attributes?: MetricAttributes): void
}

/**
 * Duck-typed ObservableGauge structurally compatible with `@opentelemetry/api` ObservableGauge
 *
 * @category Logging and diagnostics
 */
export interface MetricObservableGauge {
    /** Register a callback invoked when metrics are scraped */
    addCallback?(callback: (observableResult: MetricObservableResult) => void): void
    /** Unregister a previously added scrape callback */
    removeCallback?(callback: (observableResult: MetricObservableResult) => void): void
}

/**
 * Duck-typed OpenTelemetry Meter structurally compatible with `@opentelemetry/api` Meter without adding a runtime
 * dependency
 *
 * @category Logging and diagnostics
 */
export interface OtelMeter {
    /** Create a monotonic Counter instrument */
    createCounter(name: string, options?: MetricInstrumentOptions): MetricCounter
    /** Create a Histogram instrument */
    createHistogram(name: string, options?: MetricInstrumentOptions): MetricHistogram
    /** Optionally create an ObservableGauge for live client diagnostics metrics */
    createObservableGauge?(name: string, options?: MetricInstrumentOptions): MetricObservableGauge
}

/**
 * Client or function supplying live {@link ClientDiagnostics} snapshots to {@link MetricsObserver}
 *
 * @category Logging and diagnostics
 */
export type MetricsDiagnosticsSource =
    | (() => ClientDiagnostics)
    | {
          /** Read the client's current diagnostics snapshot */
          diagnostics(): ClientDiagnostics
      }

/**
 * Options for {@link createMetricsObserver}
 *
 * @category Options
 */
export interface MetricsObserverOptions {
    /** Metric name prefix matching `/^[a-zA-Z_][a-zA-Z0-9_]*$/`, default `"fluxerly"` */
    readonly prefix?: string
    /** Strictly increasing positive millisecond bucket upper bounds for latency histograms */
    readonly latencyBucketsMs?: readonly number[]
    /** Optional client or diagnostics callback exposed as gauges in snapshots, Prometheus text and bound meters */
    readonly diagnostics?: MetricsDiagnosticsSource
    /** Convenience alias for `diagnostics` accepting any default or Effect client */
    readonly client?: {
        /** Read the client's current diagnostics snapshot */
        diagnostics(): ClientDiagnostics
    }
    /** Maximum distinct series tracked per metric table before collapsing excess keys into `"__other__"`, default 512 */
    readonly maxSeries?: number
}

/**
 * Frozen cumulative histogram bucket entry
 *
 * @category Logging and diagnostics
 */
export interface HistogramBucketSnapshot {
    /** Inclusive upper bound in milliseconds */
    readonly le: number
    /** Cumulative count of observations less than or equal to `le` */
    readonly count: number
}

/**
 * Frozen summary of one histogram series
 *
 * @category Logging and diagnostics
 */
export interface HistogramSnapshot {
    /** Total number of recorded observations */
    readonly count: number
    /** Sum of recorded observation values in milliseconds */
    readonly sum: number
    /** Minimum observed value in milliseconds, or null when `count` is zero */
    readonly min: number | null
    /** Maximum observed value in milliseconds, or null when `count` is zero */
    readonly max: number | null
    /** Cumulative bucket counts in ascending `le` order */
    readonly buckets: readonly HistogramBucketSnapshot[]
}

/**
 * Frozen labeled histogram series
 *
 * @category Logging and diagnostics
 */
export interface LabeledHistogramSnapshot extends HistogramSnapshot {
    /** Label map identifying this series */
    readonly labels: Readonly<Record<string, string>>
}

/**
 * Frozen labeled counter series
 *
 * @category Logging and diagnostics
 */
export interface LabeledCounterSnapshot {
    /** Label map identifying this series */
    readonly labels: Readonly<Record<string, string>>
    /** Cumulative count for this series */
    readonly value: number
}

/**
 * Frozen summary of live `client.diagnostics()` gauges included when a diagnostics source is attached
 *
 * @category Logging and diagnostics
 */
export interface DiagnosticsMetricsSnapshot {
    /** Number of locally owned shards in the Connected state */
    readonly connectedShards: number
    /** Total number of locally owned shards */
    readonly totalShards: number
    /** Slowest current shard heartbeat round-trip time in milliseconds, or null when unavailable */
    readonly gatewayLatencyMs: number | null
    /** Active HTTP requests across REST and media pools */
    readonly restActiveRequests: number
    /** Queued HTTP requests waiting for a slot or rate limit */
    readonly restQueuedRequests: number
    /** Buffered gateway events waiting across subscriptions */
    readonly eventsQueued: number
    /** Subscription handlers currently executing */
    readonly eventsActiveHandlers: number
    /** Sum of dropped events across overflow, malformed, collector and closed counters */
    readonly droppedEvents: number
    /** Total retained entries across all enabled local cache categories */
    readonly cacheRetainedEntries: number
    /** Total accounted UTF-8 JSON bytes across all enabled local cache categories */
    readonly cacheAccountedBytes: number
}

/**
 * Frozen JSON-serializable snapshot returned by {@link MetricsObserver.snapshot}
 *
 * @category Logging and diagnostics
 */
export interface MetricsSnapshot {
    /** REST attempts, final operation outcomes, retries and timing histograms */
    readonly rest: {
        /** Total REST request attempts by method, route template and status */
        readonly requests: readonly LabeledCounterSnapshot[]
        /** Completed REST operations by method, route template and final outcome, counted once across automatic retries */
        readonly operations: readonly LabeledCounterSnapshot[]
        /** Total automatic REST retries (`attempt > 1`) by method and route template */
        readonly retries: readonly LabeledCounterSnapshot[]
        /** REST response duration histograms in milliseconds by method and route template */
        readonly durationMs: readonly LabeledHistogramSnapshot[]
        /** REST queue wait duration histograms in milliseconds by method and route template */
        readonly queuedMs: readonly LabeledHistogramSnapshot[]
    }
    /** Proactive and reactive rate-limit wait counters and wait-duration histograms */
    readonly rateLimits: {
        /** Total proactive rate-limit waits (local learned bucket or coordinator grant) */
        readonly proactive: number
        /** Total reactive rate-limit waits (after HTTP 429) */
        readonly reactive: number
        /** Per-route-template rate-limit wait counts labeled by method, route, mode, pause and global */
        readonly waits: readonly LabeledCounterSnapshot[]
        /** Per-route-template rate-limit wait duration histograms in milliseconds */
        readonly waitMs: readonly LabeledHistogramSnapshot[]
    }
    /** Gateway shard reconnection, resume and outage metrics */
    readonly gateway: {
        /** Total shard reconnection attempts across all shards */
        readonly reconnects: number
        /** Total resumed sessions across all shards */
        readonly resumes: number
        /** Reconnection counts keyed by decimal shard ID */
        readonly reconnectsByShard: Readonly<Record<string, number>>
        /** Resume counts keyed by decimal shard ID */
        readonly resumesByShard: Readonly<Record<string, number>>
        /** Milliseconds offline before a resume or a new session, excluding initial connections */
        readonly outageMs: HistogramSnapshot
    }
    /** Event and command handler invocation counters and duration histograms */
    readonly handlers: {
        /** Total handler invocations by event, outcome and optional command */
        readonly invocations: readonly LabeledCounterSnapshot[]
        /** Handler duration histograms in milliseconds by event, outcome and optional command */
        readonly durationMs: readonly LabeledHistogramSnapshot[]
    }
    /** Live client diagnostics gauges when a client or diagnostics function is attached */
    readonly diagnostics?: DiagnosticsMetricsSnapshot
}

/**
 * Disposable handle returned by {@link MetricsObserver.bindMeter}
 *
 * @category Logging and diagnostics
 */
export interface MeterBinding extends Disposable {
    /** Stop forwarding observations to the bound meter and remove any registered gauge callbacks */
    unbind(): void
    /** Disposable alias for unbind */
    [Symbol.dispose](): void
}

/**
 * Zero-dependency metrics collector returned by {@link createMetricsObserver}
 *
 * @category Logging and diagnostics
 */
export interface MetricsObserver {
    /** Synchronous SDK Observer function to pass to `createClient({ observe: metrics.observe })` */
    readonly observe: Observer
    /** Return a frozen JSON-serializable snapshot of all accumulated counters, histograms and optional diagnostics */
    snapshot(): MetricsSnapshot
    /** Render accumulated counters, histograms and optional diagnostics in Prometheus text exposition format */
    toPrometheus(): string
    /** Forward future observations and optional diagnostics gauges to a duck-typed OpenTelemetry Meter */
    bindMeter(meter: OtelMeter): MeterBinding
    /** Attach or replace the client or diagnostics function read by `snapshot()`, `toPrometheus()` and bound gauges */
    attachDiagnostics(source: MetricsDiagnosticsSource | undefined): void
    /** Clear all accumulated in-memory counters and histograms */
    reset(): void
}

interface MutableHistogram {
    count: number
    sum: number
    min: number | null
    max: number | null
    readonly bucketCounts: number[]
}

interface CounterEntry {
    readonly labels: Readonly<Record<string, string>>
    value: number
}

interface HistogramEntry {
    readonly labels: Readonly<Record<string, string>>
    readonly histogram: MutableHistogram
}

interface BoundMeterState {
    readonly restRequests: MetricCounter
    readonly restOperations: MetricCounter
    readonly restRetries: MetricCounter
    readonly restDurationMs: MetricHistogram
    readonly restQueuedMs: MetricHistogram
    readonly rateLimitWaits: MetricCounter
    readonly rateLimitWaitMs: MetricHistogram
    readonly gatewayReconnects: MetricCounter
    readonly gatewayResumes: MetricCounter
    readonly gatewayOutageMs: MetricHistogram
    readonly handlerInvocations: MetricCounter
    readonly handlerDurationMs: MetricHistogram
    readonly unbindGauges: () => void
    readonly invalidateScrapeCache: () => void
}

function makeHistogram(bucketCount: number): MutableHistogram {
    return {
        count: 0,
        sum: 0,
        min: null,
        max: null,
        bucketCounts: Array.from({ length: bucketCount }, () => 0),
    }
}

function recordHistogram(histogram: MutableHistogram, bounds: readonly number[], value: number): void {
    const safe = Number.isFinite(value) && value >= 0 ? value : 0
    histogram.count++
    histogram.sum += safe
    if (histogram.min === null || safe < histogram.min) histogram.min = safe
    if (histogram.max === null || safe > histogram.max) histogram.max = safe
    for (let index = 0; index < bounds.length; index++) {
        if (safe <= bounds[index]!) histogram.bucketCounts[index]!++
    }
}

function freezeHistogram(histogram: MutableHistogram, bounds: readonly number[]): HistogramSnapshot {
    return Object.freeze({
        count: histogram.count,
        sum: histogram.sum,
        min: histogram.min,
        max: histogram.max,
        buckets: Object.freeze(bounds.map((le, index) => Object.freeze({ le, count: histogram.bucketCounts[index]! }))),
    })
}

function seriesKey(labels: Readonly<Record<string, string>>): string {
    return Object.entries(labels)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
        .join(",")
}

function overflowBucketKey(labels: Readonly<Record<string, string>>): string {
    const signature = Object.keys(labels)
        .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
        .join(",")
    return `${overflowSeriesKey}:${signature}`
}

function overflowLabels(labels: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
    const collapsed: Record<string, string> = {}
    for (const key of Object.keys(labels).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))) {
        collapsed[key] = overflowSeriesKey
    }
    return Object.freeze(collapsed)
}

function safeCounterAdd(counter: MetricCounter, value: number, attributes?: MetricAttributes): void {
    try {
        counter.add(value, attributes)
    } catch {
        // allow-silent: Bound OpenTelemetry meter faults must never throw out of synchronous observe()
    }
}

function safeHistogramRecord(histogram: MetricHistogram, value: number, attributes?: MetricAttributes): void {
    try {
        histogram.record(value, attributes)
    } catch {
        // allow-silent: Bound OpenTelemetry meter faults must never throw out of synchronous observe()
    }
}

function validateBuckets(buckets: readonly number[] | undefined): readonly number[] {
    if (buckets === undefined) return defaultLatencyBucketsMs
    if (!Array.isArray(buckets) || buckets.length === 0)
        throw new ConfigurationError(
            "configuration",
            "The latencyBucketsMs option must be a non-empty array of positive numbers",
        )
    let previous = 0
    const copy: number[] = []
    for (const bound of buckets) {
        if (typeof bound !== "number" || !Number.isFinite(bound) || bound <= previous)
            throw new ConfigurationError(
                "configuration",
                "Every latencyBucketsMs entry must be a finite strictly increasing positive number",
            )
        previous = bound
        copy.push(bound)
    }
    return Object.freeze(copy)
}

function resolveDiagnosticsReader(source: MetricsDiagnosticsSource | undefined): (() => ClientDiagnostics) | undefined {
    if (source === undefined) return undefined
    if (typeof source === "function") return source
    if (record(source) && typeof source.diagnostics === "function") return () => source.diagnostics()
    throw new ConfigurationError(
        "configuration",
        "Diagnostics source must be a function or a client with a diagnostics() method",
    )
}

function summarizeDiagnostics(diag: ClientDiagnostics): DiagnosticsMetricsSnapshot {
    let connectedShards = 0
    for (const shard of diag.shards) {
        if (shard.state === "Connected") connectedShards++
    }
    const dropped = diag.counters.eventsDropped
    let cacheRetainedEntries = 0
    let cacheAccountedBytes = 0
    for (const cache of Object.values(diag.caches)) {
        cacheRetainedEntries += cache.retainedEntries
        cacheAccountedBytes += cache.accountedBytes
    }
    return Object.freeze({
        connectedShards,
        totalShards: diag.shards.length,
        gatewayLatencyMs: diag.gatewayLatencyMs,
        restActiveRequests: diag.rest.activeRequests,
        restQueuedRequests: diag.rest.queuedRequests,
        eventsQueued: diag.events.queuedEvents,
        eventsActiveHandlers: diag.events.activeHandlers,
        droppedEvents: dropped.overflow + dropped.malformed + dropped.collector + dropped.closed,
        cacheRetainedEntries,
        cacheAccountedBytes,
    })
}

function escapePrometheusValue(value: string): string {
    return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n").replaceAll("\r", "\\r")
}

function formatPrometheusLabels(labels: Readonly<Record<string, string>>): string {
    const entries = Object.entries(labels).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    if (entries.length === 0) return ""
    return `{${entries.map(([key, value]) => `${key}="${escapePrometheusValue(value)}"`).join(",")}}`
}

function pushPrometheusCounter(
    lines: string[],
    name: string,
    help: string,
    series: readonly LabeledCounterSnapshot[],
): void {
    if (series.length === 0) return
    lines.push(`# HELP ${name} ${help}`)
    lines.push(`# TYPE ${name} counter`)
    for (const entry of series) {
        lines.push(`${name}${formatPrometheusLabels(entry.labels)} ${entry.value}`)
    }
}

function pushPrometheusHistogram(
    lines: string[],
    name: string,
    help: string,
    series: readonly LabeledHistogramSnapshot[],
): void {
    if (series.length === 0) return
    lines.push(`# HELP ${name} ${help}`)
    lines.push(`# TYPE ${name} histogram`)
    for (const entry of series) {
        for (const bucket of entry.buckets) {
            const labels = formatPrometheusLabels({ ...entry.labels, le: String(bucket.le) })
            lines.push(`${name}_bucket${labels} ${bucket.count}`)
        }
        lines.push(`${name}_bucket${formatPrometheusLabels({ ...entry.labels, le: "+Inf" })} ${entry.count}`)
        lines.push(`${name}_sum${formatPrometheusLabels(entry.labels)} ${entry.sum}`)
        lines.push(`${name}_count${formatPrometheusLabels(entry.labels)} ${entry.count}`)
    }
}

function pushPrometheusGauge(lines: string[], name: string, help: string, value: number): void {
    lines.push(`# HELP ${name} ${help}`)
    lines.push(`# TYPE ${name} gauge`)
    lines.push(`${name} ${value}`)
}

function isPlainObject(value: unknown): boolean {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Create a zero-dependency metrics observer translating Fluxerly SDK `Observation` records and optional
 * {@link ClientDiagnostics} into structured snapshots, Prometheus text exposition and duck-typed OpenTelemetry Meter
 * instruments
 *
 * @category Logging and diagnostics
 */
export function createMetricsObserver(options: MetricsObserverOptions = {}): MetricsObserver {
    if (!isPlainObject(options))
        throw new ConfigurationError("configuration", "Metrics observer options must be an object")
    const prefix = options.prefix ?? defaultPrefix
    if (typeof prefix !== "string" || !validPrefixPattern.test(prefix))
        throw new ConfigurationError(
            "name",
            "Metrics prefix must match /^[a-zA-Z_][a-zA-Z0-9_]*$/ for Prometheus and OpenTelemetry compatibility",
        )
    const buckets = validateBuckets(options.latencyBucketsMs)
    const maxSeries = options.maxSeries ?? defaultMaxSeries
    if (!integerInRange(maxSeries, 1, 100_000))
        throw new ConfigurationError("maxEntries", "Metrics maxSeries must be an integer from 1 through 100,000")

    let readDiagnostics = resolveDiagnosticsReader(options.diagnostics ?? options.client)

    const restRequests = new Map<string, CounterEntry>()
    const restOperations = new Map<string, CounterEntry>()
    const restRetries = new Map<string, CounterEntry>()
    const restDurationMs = new Map<string, HistogramEntry>()
    const restQueuedMs = new Map<string, HistogramEntry>()
    const rateLimitWaits = new Map<string, CounterEntry>()
    const rateLimitWaitMs = new Map<string, HistogramEntry>()
    const handlerInvocations = new Map<string, CounterEntry>()
    const handlerDurationMs = new Map<string, HistogramEntry>()
    const reconnectsByShard = new Map<string, number>()
    const resumesByShard = new Map<string, number>()
    const outagesByShard = new Map<string, number>()
    let proactiveRateLimits = 0
    let reactiveRateLimits = 0
    let totalReconnects = 0
    let totalResumes = 0
    let gatewayOutageMs = makeHistogram(buckets.length)
    const boundMeters = new Set<BoundMeterState>()

    const incrementCounter = (
        table: Map<string, CounterEntry>,
        labels: Readonly<Record<string, string>>,
        delta = 1,
    ): { readonly labels: Readonly<Record<string, string>>; readonly overflowed: boolean } => {
        const key = seriesKey(labels)
        const existing = table.get(key)
        if (existing !== undefined) {
            existing.value += delta
            return { labels: existing.labels, overflowed: false }
        }
        if (table.size >= maxSeries) {
            const bucketKey = overflowBucketKey(labels)
            const overflow = table.get(bucketKey)
            if (overflow !== undefined) {
                overflow.value += delta
                return { labels: overflow.labels, overflowed: true }
            }
            const collapsed = overflowLabels(labels)
            table.set(bucketKey, { labels: collapsed, value: delta })
            return { labels: collapsed, overflowed: true }
        }
        const frozen = Object.freeze({ ...labels })
        table.set(key, { labels: frozen, value: delta })
        return { labels: frozen, overflowed: false }
    }

    const observeHistogram = (
        table: Map<string, HistogramEntry>,
        labels: Readonly<Record<string, string>>,
        value: number,
    ): { readonly labels: Readonly<Record<string, string>>; readonly overflowed: boolean } => {
        const key = seriesKey(labels)
        const existing = table.get(key)
        if (existing !== undefined) {
            recordHistogram(existing.histogram, buckets, value)
            return { labels: existing.labels, overflowed: false }
        }
        if (table.size >= maxSeries) {
            const bucketKey = overflowBucketKey(labels)
            let overflow = table.get(bucketKey)
            if (overflow === undefined) {
                overflow = { labels: overflowLabels(labels), histogram: makeHistogram(buckets.length) }
                table.set(bucketKey, overflow)
            }
            recordHistogram(overflow.histogram, buckets, value)
            return { labels: overflow.labels, overflowed: true }
        }
        const histogram = makeHistogram(buckets.length)
        recordHistogram(histogram, buckets, value)
        const frozen = Object.freeze({ ...labels })
        table.set(key, { labels: frozen, histogram })
        return { labels: frozen, overflowed: false }
    }

    const recordShardCount = (table: Map<string, number>, shardId: number): MetricAttributes => {
        const shardKey = String(shardId)
        const key = table.size >= maxSeries && !table.has(shardKey) ? overflowSeriesKey : shardKey
        table.set(key, (table.get(key) ?? 0) + 1)
        return { shard_id: key === overflowSeriesKey ? overflowSeriesKey : shardId }
    }

    const observe: Observer = (observation: Observation): void => {
        switch (observation.type) {
            case "rest": {
                const status = observation.status === null ? "error" : String(observation.status)
                const requestLabels = { method: observation.method, route: observation.route, status }
                const routeLabels = { method: observation.method, route: observation.route }
                const recordedRequest = incrementCounter(restRequests, requestLabels)
                observeHistogram(restDurationMs, routeLabels, observation.durationMs)
                const recordedRetry = observation.attempt > 1 ? incrementCounter(restRetries, routeLabels) : undefined
                const recordedQueued =
                    observation.queuedMs !== undefined
                        ? observeHistogram(restQueuedMs, routeLabels, observation.queuedMs)
                        : undefined
                for (const meter of boundMeters) {
                    safeCounterAdd(meter.restRequests, 1, recordedRequest.labels)
                    safeHistogramRecord(meter.restDurationMs, observation.durationMs, recordedRequest.labels)
                    if (recordedRetry !== undefined) safeCounterAdd(meter.restRetries, 1, recordedRetry.labels)
                    if (recordedQueued !== undefined)
                        safeHistogramRecord(meter.restQueuedMs, observation.queuedMs!, recordedQueued.labels)
                }
                break
            }
            case "restOperation": {
                const recorded = incrementCounter(restOperations, {
                    method: observation.method,
                    route: observation.route,
                    outcome: observation.outcome,
                })
                for (const meter of boundMeters) safeCounterAdd(meter.restOperations, 1, recorded.labels)
                break
            }
            case "rateLimit": {
                const mode = observation.proactive === true ? "proactive" : "reactive"
                if (mode === "proactive") proactiveRateLimits++
                else reactiveRateLimits++
                const labels = {
                    method: observation.method,
                    route: observation.route,
                    mode,
                    pause: observation.pause,
                    global: String(observation.global),
                }
                const recordedWait = incrementCounter(rateLimitWaits, labels)
                observeHistogram(
                    rateLimitWaitMs,
                    { method: observation.method, route: observation.route, mode },
                    observation.waitMs,
                )
                const meterAttributes: MetricAttributes = recordedWait.overflowed
                    ? recordedWait.labels
                    : {
                          method: observation.method,
                          route: observation.route,
                          mode,
                          pause: observation.pause,
                          global: observation.global,
                      }
                for (const meter of boundMeters) {
                    safeCounterAdd(meter.rateLimitWaits, 1, meterAttributes)
                    safeHistogramRecord(meter.rateLimitWaitMs, observation.waitMs, meterAttributes)
                }
                break
            }
            case "reconnect": {
                totalReconnects++
                const shardAttr = recordShardCount(reconnectsByShard, observation.shardId)
                for (const meter of boundMeters) {
                    safeCounterAdd(meter.gatewayReconnects, 1, shardAttr)
                }
                break
            }
            case "resume":
            case "newSession": {
                if (observation.type === "resume") {
                    totalResumes++
                    const shardAttr = recordShardCount(resumesByShard, observation.shardId)
                    for (const meter of boundMeters) safeCounterAdd(meter.gatewayResumes, 1, shardAttr)
                }
                if (observation.outageMs === undefined) break
                recordHistogram(gatewayOutageMs, buckets, observation.outageMs)
                const shardAttr = recordShardCount(outagesByShard, observation.shardId)
                for (const meter of boundMeters)
                    safeHistogramRecord(meter.gatewayOutageMs, observation.outageMs, shardAttr)
                break
            }
            case "handler": {
                const labels: Record<string, string> = {
                    event: observation.event,
                    outcome: observation.outcome,
                    ...(observation.command === undefined ? {} : { command: observation.command }),
                }
                const recordedInvocation = incrementCounter(handlerInvocations, labels)
                const recordedDuration = observeHistogram(handlerDurationMs, labels, observation.durationMs)
                for (const meter of boundMeters) {
                    safeCounterAdd(meter.handlerInvocations, 1, recordedInvocation.labels)
                    safeHistogramRecord(meter.handlerDurationMs, observation.durationMs, recordedDuration.labels)
                }
                break
            }
        }
    }

    const sortedCounters = (table: Map<string, CounterEntry>): readonly LabeledCounterSnapshot[] =>
        Object.freeze(
            [...table.entries()]
                .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
                .map(([, entry]) => Object.freeze({ labels: entry.labels, value: entry.value })),
        )

    const sortedHistograms = (table: Map<string, HistogramEntry>): readonly LabeledHistogramSnapshot[] =>
        Object.freeze(
            [...table.entries()]
                .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
                .map(([, entry]) =>
                    Object.freeze({
                        labels: entry.labels,
                        ...freezeHistogram(entry.histogram, buckets),
                    }),
                ),
        )

    const sortedShardRecord = (table: Map<string, number>): Readonly<Record<string, number>> => {
        const result: Record<string, number> = {}
        const keys = [...table.keys()].sort((left, right) => {
            if (left === right) return 0
            if (left === overflowSeriesKey) return 1
            if (right === overflowSeriesKey) return -1
            const diff = Number(left) - Number(right)
            return Number.isNaN(diff) ? (left < right ? -1 : 1) : diff
        })
        for (const key of keys) {
            result[key] = table.get(key)!
        }
        return Object.freeze(result)
    }

    const snapshot = (): MetricsSnapshot => {
        const diagnostics = readDiagnostics === undefined ? undefined : summarizeDiagnostics(readDiagnostics())
        return Object.freeze({
            rest: Object.freeze({
                requests: sortedCounters(restRequests),
                operations: sortedCounters(restOperations),
                retries: sortedCounters(restRetries),
                durationMs: sortedHistograms(restDurationMs),
                queuedMs: sortedHistograms(restQueuedMs),
            }),
            rateLimits: Object.freeze({
                proactive: proactiveRateLimits,
                reactive: reactiveRateLimits,
                waits: sortedCounters(rateLimitWaits),
                waitMs: sortedHistograms(rateLimitWaitMs),
            }),
            gateway: Object.freeze({
                reconnects: totalReconnects,
                resumes: totalResumes,
                reconnectsByShard: sortedShardRecord(reconnectsByShard),
                resumesByShard: sortedShardRecord(resumesByShard),
                outageMs: freezeHistogram(gatewayOutageMs, buckets),
            }),
            handlers: Object.freeze({
                invocations: sortedCounters(handlerInvocations),
                durationMs: sortedHistograms(handlerDurationMs),
            }),
            ...(diagnostics === undefined ? {} : { diagnostics }),
        })
    }

    const toPrometheus = (): string => {
        const snap = snapshot()
        const lines: string[] = []
        pushPrometheusCounter(
            lines,
            `${prefix}_rest_requests_total`,
            "Total Fluxer REST request attempts",
            snap.rest.requests,
        )
        pushPrometheusCounter(
            lines,
            `${prefix}_rest_operations_total`,
            "Total Fluxer REST operations by final outcome",
            snap.rest.operations,
        )
        pushPrometheusCounter(
            lines,
            `${prefix}_rest_retries_total`,
            "Total automatic Fluxer REST retries",
            snap.rest.retries,
        )
        pushPrometheusHistogram(
            lines,
            `${prefix}_rest_duration_ms`,
            "Fluxer REST request attempt latency in milliseconds",
            snap.rest.durationMs,
        )
        pushPrometheusHistogram(
            lines,
            `${prefix}_rest_queued_ms`,
            "Fluxer REST request queue wait duration in milliseconds",
            snap.rest.queuedMs,
        )
        pushPrometheusCounter(
            lines,
            `${prefix}_rate_limit_waits_total`,
            "Total proactive and reactive Fluxer REST rate-limit waits",
            snap.rateLimits.waits,
        )
        pushPrometheusHistogram(
            lines,
            `${prefix}_rate_limit_wait_ms`,
            "Fluxer REST rate-limit wait duration in milliseconds",
            snap.rateLimits.waitMs,
        )
        const reconnectSeries: LabeledCounterSnapshot[] = Object.entries(snap.gateway.reconnectsByShard).map(
            ([shard, value]) => ({ labels: { shard_id: shard }, value }),
        )
        pushPrometheusCounter(
            lines,
            `${prefix}_gateway_reconnects_total`,
            "Total Fluxer gateway shard reconnection attempts",
            reconnectSeries,
        )
        const resumeSeries: LabeledCounterSnapshot[] = Object.entries(snap.gateway.resumesByShard).map(
            ([shard, value]) => ({ labels: { shard_id: shard }, value }),
        )
        pushPrometheusCounter(
            lines,
            `${prefix}_gateway_resumes_total`,
            "Total Fluxer gateway shard session resumes",
            resumeSeries,
        )
        if (snap.gateway.outageMs.count > 0) {
            pushPrometheusHistogram(
                lines,
                `${prefix}_gateway_outage_ms`,
                "Fluxer gateway shard outage duration before resume or a new session in milliseconds",
                [{ labels: {}, ...snap.gateway.outageMs }],
            )
        }
        pushPrometheusCounter(
            lines,
            `${prefix}_handler_invocations_total`,
            "Total Fluxer event and command handler invocations",
            snap.handlers.invocations,
        )
        pushPrometheusHistogram(
            lines,
            `${prefix}_handler_duration_ms`,
            "Fluxer event and command handler duration in milliseconds",
            snap.handlers.durationMs,
        )
        if (snap.diagnostics !== undefined) {
            pushPrometheusGauge(
                lines,
                `${prefix}_gateway_shards_connected`,
                "Locally owned Fluxer gateway shards currently connected",
                snap.diagnostics.connectedShards,
            )
            pushPrometheusGauge(
                lines,
                `${prefix}_gateway_shards_total`,
                "Total locally owned Fluxer gateway shards",
                snap.diagnostics.totalShards,
            )
            if (snap.diagnostics.gatewayLatencyMs !== null) {
                pushPrometheusGauge(
                    lines,
                    `${prefix}_gateway_latency_ms`,
                    "Slowest current local shard heartbeat latency in milliseconds",
                    snap.diagnostics.gatewayLatencyMs,
                )
            }
            pushPrometheusGauge(
                lines,
                `${prefix}_rest_active_requests`,
                "Currently active Fluxer REST and media requests",
                snap.diagnostics.restActiveRequests,
            )
            pushPrometheusGauge(
                lines,
                `${prefix}_rest_queued_requests`,
                "Queued Fluxer REST requests waiting for a slot or rate limit",
                snap.diagnostics.restQueuedRequests,
            )
            pushPrometheusGauge(
                lines,
                `${prefix}_events_queued`,
                "Buffered Fluxer gateway events waiting across subscriptions",
                snap.diagnostics.eventsQueued,
            )
            pushPrometheusGauge(
                lines,
                `${prefix}_events_active_handlers`,
                "Currently executing Fluxer event handler invocations",
                snap.diagnostics.eventsActiveHandlers,
            )
            pushPrometheusGauge(
                lines,
                `${prefix}_events_dropped_total`,
                "Total dropped Fluxer gateway events",
                snap.diagnostics.droppedEvents,
            )
            pushPrometheusGauge(
                lines,
                `${prefix}_cache_retained_entries`,
                "Total retained entries across enabled local caches",
                snap.diagnostics.cacheRetainedEntries,
            )
            pushPrometheusGauge(
                lines,
                `${prefix}_cache_accounted_bytes`,
                "Total accounted UTF-8 JSON bytes across enabled local caches",
                snap.diagnostics.cacheAccountedBytes,
            )
        }
        return lines.length === 0 ? "" : `${lines.join("\n")}\n`
    }

    const bindMeter = (meter: OtelMeter): MeterBinding => {
        if (
            !isPlainObject(meter) ||
            typeof meter.createCounter !== "function" ||
            typeof meter.createHistogram !== "function"
        )
            throw new ConfigurationError(
                "configuration",
                "Meter must provide createCounter and createHistogram methods",
            )

        let unbound = false
        let cachedScrapeDiag: DiagnosticsMetricsSnapshot | undefined
        let scrapeResetScheduled = false
        const seenScrapeGauges = new Set<string>()
        const gaugeRemovers: (() => void)[] = []

        const invalidateScrapeCache = (): void => {
            cachedScrapeDiag = undefined
            seenScrapeGauges.clear()
        }

        const unbindGauges = (): void => {
            invalidateScrapeCache()
            for (const remove of gaugeRemovers) {
                try {
                    remove()
                } catch {
                    // allow-silent: Individual gauge callback removal failures must not block remaining cleanup
                }
            }
            gaugeRemovers.length = 0
        }

        const readMemoizedDiagnostics = (gaugeName: string): DiagnosticsMetricsSnapshot | undefined => {
            if (readDiagnostics === undefined) return undefined
            if (cachedScrapeDiag === undefined || seenScrapeGauges.has(gaugeName)) {
                cachedScrapeDiag = undefined
                seenScrapeGauges.clear()
                cachedScrapeDiag = summarizeDiagnostics(readDiagnostics())
                if (!scrapeResetScheduled) {
                    scrapeResetScheduled = true
                    queueMicrotask(() => {
                        scrapeResetScheduled = false
                        invalidateScrapeCache()
                    })
                }
            }
            seenScrapeGauges.add(gaugeName)
            return cachedScrapeDiag
        }

        let state: BoundMeterState
        try {
            if (typeof meter.createObservableGauge === "function") {
                const registerGauge = (
                    name: string,
                    description: string,
                    unit: string,
                    pick: (diag: DiagnosticsMetricsSnapshot) => number | null,
                ) => {
                    const gauge = meter.createObservableGauge!(name, { description, unit })
                    if (typeof gauge?.addCallback !== "function") return
                    const callback = (result: MetricObservableResult) => {
                        if (unbound || readDiagnostics === undefined) return
                        try {
                            const summary = readMemoizedDiagnostics(name)
                            if (summary === undefined) return
                            const value = pick(summary)
                            if (value !== null) result.observe(value)
                        } catch {
                            // allow-silent: Diagnostics or observable sink errors during gauge scrape never abort sibling gauges
                        }
                    }
                    gauge.addCallback(callback)
                    if (typeof gauge.removeCallback === "function") {
                        gaugeRemovers.push(() => gauge.removeCallback!(callback))
                    }
                }
                registerGauge(
                    `${prefix}_gateway_shards_connected`,
                    "Locally owned Fluxer gateway shards currently connected",
                    "1",
                    (d) => d.connectedShards,
                )
                registerGauge(
                    `${prefix}_gateway_shards_total`,
                    "Total locally owned Fluxer gateway shards",
                    "1",
                    (d) => d.totalShards,
                )
                registerGauge(
                    `${prefix}_gateway_latency_ms`,
                    "Slowest current local shard heartbeat latency in milliseconds",
                    "ms",
                    (d) => d.gatewayLatencyMs,
                )
                registerGauge(
                    `${prefix}_rest_active_requests`,
                    "Currently active Fluxer REST and media requests",
                    "1",
                    (d) => d.restActiveRequests,
                )
                registerGauge(
                    `${prefix}_rest_queued_requests`,
                    "Queued Fluxer REST requests waiting for a slot or rate limit",
                    "1",
                    (d) => d.restQueuedRequests,
                )
                registerGauge(
                    `${prefix}_events_queued`,
                    "Buffered Fluxer gateway events waiting across subscriptions",
                    "1",
                    (d) => d.eventsQueued,
                )
                registerGauge(
                    `${prefix}_events_active_handlers`,
                    "Currently executing Fluxer event handler invocations",
                    "1",
                    (d) => d.eventsActiveHandlers,
                )
                registerGauge(
                    `${prefix}_events_dropped_total`,
                    "Total dropped Fluxer gateway events",
                    "1",
                    (d) => d.droppedEvents,
                )
                registerGauge(
                    `${prefix}_cache_retained_entries`,
                    "Total retained entries across enabled local caches",
                    "1",
                    (d) => d.cacheRetainedEntries,
                )
                registerGauge(
                    `${prefix}_cache_accounted_bytes`,
                    "Total accounted UTF-8 JSON bytes across enabled local caches",
                    "By",
                    (d) => d.cacheAccountedBytes,
                )
            }

            state = {
                restRequests: meter.createCounter(`${prefix}_rest_requests_total`, {
                    description: "Total Fluxer REST request attempts",
                    unit: "1",
                }),
                restOperations: meter.createCounter(`${prefix}_rest_operations_total`, {
                    description: "Total Fluxer REST operations by final outcome",
                    unit: "1",
                }),
                restRetries: meter.createCounter(`${prefix}_rest_retries_total`, {
                    description: "Total automatic Fluxer REST retries",
                    unit: "1",
                }),
                restDurationMs: meter.createHistogram(`${prefix}_rest_duration_ms`, {
                    description: "Fluxer REST request attempt latency in milliseconds",
                    unit: "ms",
                }),
                restQueuedMs: meter.createHistogram(`${prefix}_rest_queued_ms`, {
                    description: "Fluxer REST request queue wait duration in milliseconds",
                    unit: "ms",
                }),
                rateLimitWaits: meter.createCounter(`${prefix}_rate_limit_waits_total`, {
                    description: "Total proactive and reactive Fluxer REST rate-limit waits",
                    unit: "1",
                }),
                rateLimitWaitMs: meter.createHistogram(`${prefix}_rate_limit_wait_ms`, {
                    description: "Fluxer REST rate-limit wait duration in milliseconds",
                    unit: "ms",
                }),
                gatewayReconnects: meter.createCounter(`${prefix}_gateway_reconnects_total`, {
                    description: "Total Fluxer gateway shard reconnection attempts",
                    unit: "1",
                }),
                gatewayResumes: meter.createCounter(`${prefix}_gateway_resumes_total`, {
                    description: "Total Fluxer gateway shard session resumes",
                    unit: "1",
                }),
                gatewayOutageMs: meter.createHistogram(`${prefix}_gateway_outage_ms`, {
                    description: "Fluxer gateway shard outage duration before resume or a new session in milliseconds",
                    unit: "ms",
                }),
                handlerInvocations: meter.createCounter(`${prefix}_handler_invocations_total`, {
                    description: "Total Fluxer event and command handler invocations",
                    unit: "1",
                }),
                handlerDurationMs: meter.createHistogram(`${prefix}_handler_duration_ms`, {
                    description: "Fluxer event and command handler duration in milliseconds",
                    unit: "ms",
                }),
                unbindGauges,
                invalidateScrapeCache,
            }
        } catch (error) {
            unbound = true
            unbindGauges()
            throw error
        }
        boundMeters.add(state)

        const unbind = () => {
            if (unbound) return
            unbound = true
            boundMeters.delete(state)
            state.unbindGauges()
        }
        return Object.freeze({
            unbind,
            [Symbol.dispose](): void {
                unbind()
            },
        })
    }

    const attachDiagnostics = (source: MetricsDiagnosticsSource | undefined): void => {
        readDiagnostics = resolveDiagnosticsReader(source)
        for (const meter of boundMeters) meter.invalidateScrapeCache()
    }

    const reset = (): void => {
        restRequests.clear()
        restOperations.clear()
        restRetries.clear()
        restDurationMs.clear()
        restQueuedMs.clear()
        rateLimitWaits.clear()
        rateLimitWaitMs.clear()
        handlerInvocations.clear()
        handlerDurationMs.clear()
        reconnectsByShard.clear()
        resumesByShard.clear()
        outagesByShard.clear()
        proactiveRateLimits = 0
        reactiveRateLimits = 0
        totalReconnects = 0
        totalResumes = 0
        gatewayOutageMs = makeHistogram(buckets.length)
    }

    return Object.freeze({ observe, snapshot, toPrometheus, bindMeter, attachDiagnostics, reset })
}
