/**
 * Shared REST owner runtime state, built-request contract, response decoding primitives and budget validation helpers
 */
import type * as Context from "effect/Context"
import type * as Deferred from "effect/Deferred"
import type * as Effect from "effect/Effect"
import type { RequestOptions } from "#sdk/client"
import type { MessageCore } from "#sdk/messages"
import type { MessageCache } from "#sdk/internal/cache"
import type { ChannelCache } from "#sdk/internal/channel-cache"
import { failingFieldPath } from "#sdk/internal/decode/trace"
import type { GuildCache } from "#sdk/internal/guild-cache"
import type { InstanceEndpointContext, InternalResolveError } from "#sdk/internal/instance"
import type { ClientLogger } from "#sdk/internal/logging"
import type { LogicalScheduler } from "#sdk/internal/logical-scheduler"
import type { MessageDecoder } from "#sdk/internal/message-fields"
import { defaultRequestOptionKeys } from "#sdk/internal/request-options"
import { readResponseJson } from "#sdk/internal/response-json"
import { defaultHttpTransport, type HttpTransport } from "#sdk/internal/transport/http"
import type { UserCache } from "#sdk/internal/user-cache"
import { RestAdmission, type RateLimitHold } from "./admission.js"
import type { Request } from "./attempt.js"
import { localInputFailure, RestFailure } from "./classify.js"
import { UnobservedDownloadDefects, type AttachmentDownloadSource } from "./download.js"
import { onCoordinatorUnavailable } from "./http-coordinator.js"
import { defaultRestConfiguration, type RestConfiguration } from "./options.js"

/** Least time between two rest.busy Warn records of one client */
export const busyWarnIntervalMs = 60_000

/** Options every REST operation accepts. The Effect API has no signal, but accepting it keeps both APIs' checks equal */
export const operationOptionKeys = defaultRequestOptionKeys

/** Construction settings for one REST owner */
export interface RestOwnerOptions<M extends MessageCore> {
    /** Message cache coordinated with message reads and writes, when enabled */
    readonly cache?: MessageCache<M> | undefined
    /** Total bytes of attachment files that may be reserved by running operations */
    readonly uploadMaxBytes: number
    /** The client option that sets uploadMaxBytes, named in failures that suggest raising it. Defaults to uploads.maxBytes */
    readonly uploadMaxBytesOption?: string
    readonly resources?: GuildCache | undefined
    readonly channels?: ChannelCache | undefined
    readonly users?: UserCache | undefined
    /** The owner's instance resolver. The first successful result is kept for the owner's lifetime */
    readonly resolveInstance: () => Effect.Effect<InstanceEndpointContext, InternalResolveError>
    readonly decodeMessage: MessageDecoder<M>
    readonly logical: LogicalScheduler
    readonly logging?: ClientLogger | undefined
    /** HTTP transport, defaulting to the platform fetch */
    readonly http?: HttpTransport | undefined
    /** Scheduling limits and default deadline, defaulting to the built-in limits */
    readonly settings?: RestConfiguration | undefined
    /** Passes a global pause learned from Fluxer to a supervisor's other children, in milliseconds from now */
    readonly shareGlobalPause?: ((waitMs: number) => void) | undefined
}

/** A validated REST request specification returned by an operation builder for RestOwner to execute */
export interface BuiltRequest<A> {
    readonly request: Request<A>
    readonly options?: RequestOptions | undefined
    readonly optionKeys?: readonly string[] | undefined
}

/** Mutable state shared by one owner's operations, attempts and downloads */
export class RestRuntime<M extends MessageCore> {
    /** Set by stop. No operation starts or continues its request after closure */
    closed = false
    /** The owner's resolved instance, kept after the first successful discovery */
    instance: InstanceEndpointContext | undefined
    /** Attachment file bytes reserved by running operations */
    uploadBytes = 0
    /** Stream cleanup failures that no caller observed, surfaced by shutdown */
    readonly unobservedDownloadDefects = new UnobservedDownloadDefects()
    readonly controllers = new Set<AbortController>()
    /** Custom coordinator cleanup may take a turn after its abort signal fires */
    readonly reports = new Set<Promise<void>>()
    readonly downloads = new Set<AttachmentDownloadSource>()
    /** Completion signals for every running operation, awaited by shutdown */
    readonly operations = new Set<Deferred.Deferred<void>>()
    readonly admission: RestAdmission
    readonly http: HttpTransport
    /** Scheduling limits and the default deadline for operations and downloads that omit timeoutMs */
    readonly settings: RestConfiguration
    readonly cache: MessageCache<M> | undefined
    readonly resources: GuildCache | undefined
    readonly channels: ChannelCache | undefined
    readonly users: UserCache | undefined
    readonly logical: LogicalScheduler
    readonly logging: ClientLogger | undefined
    readonly resolveInstance: () => Effect.Effect<InstanceEndpointContext, InternalResolveError>
    /** The client option that sets the upload budget, such as uploads.maxBytes */
    readonly uploadMaxBytesOption: string

    /** Logical time of the last rest.busy Warn, repeated at most once per busyWarnIntervalMs */
    #busyWarnedAt: number | undefined
    /** Logical time of the last ratelimit.coordinatorUnavailable Warn, repeated at most once per busyWarnIntervalMs */
    #coordinatorWarnedAt: number | undefined
    /** Detach callback for built-in HTTP coordinator fail-open notifications */
    #detachCoordinator: (() => void) | undefined
    /** Monotonic per-client request identifier for correlating REST attempts, retries, rate limits and payloads */
    #requestSequence = 0
    /** Logical time of the last ratelimit.queueHeld record per reason, repeated at most once per busyWarnIntervalMs */
    readonly #heldLoggedAt = new Map<RateLimitHold["reason"] | "slowed", number>()
    /**
     * Logical time of the last ratelimit.deadline Warn for requests refused before dispatch, per route template.
     * Each new Warn first removes entries older than busyWarnIntervalMs, which no longer hold back a Warn, so the map
     * holds only routes warned within one interval of the latest Warn
     */
    readonly deadlineWarnedAt = new Map<string, number>()

    constructor(options: RestOwnerOptions<M>) {
        this.settings = options.settings ?? defaultRestConfiguration
        this.admission = new RestAdmission(
            options.logical,
            this.settings,
            () => this.busy("queue"),
            options.shareGlobalPause,
            (hold, slowedTo) => this.held(hold, slowedTo),
        )
        this.http = options.http ?? defaultHttpTransport
        this.cache = options.cache
        this.resources = options.resources
        this.channels = options.channels
        this.users = options.users
        this.logical = options.logical
        this.logging = options.logging
        this.resolveInstance = options.resolveInstance
        this.uploadMaxBytesOption = options.uploadMaxBytesOption ?? "uploads.maxBytes"
        if (this.settings.rateLimitCoordinator !== undefined) {
            this.#detachCoordinator = onCoordinatorUnavailable(this.settings.rateLimitCoordinator, (error) =>
                this.coordinatorUnavailable(error),
            )
        }
    }

    /** Detach any fail-open listener attached to the configured rate-limit coordinator */
    detachCoordinator(): void {
        this.#detachCoordinator?.()
        this.#detachCoordinator = undefined
    }

    /** Warn at most once a minute when the configured rate-limit coordinator fails or times out */
    coordinatorUnavailable(error: unknown, context?: Context.Context<never>): void {
        if (this.closed) return
        const now = this.logical.now()
        if (this.#coordinatorWarnedAt !== undefined && now - this.#coordinatorWarnedAt < busyWarnIntervalMs) return
        this.#coordinatorWarnedAt = now
        this.logging?.log(
            {
                level: "warn",
                category: "ratelimit",
                code: "ratelimit.coordinatorUnavailable",
                message:
                    "The REST rate-limit coordinator failed or timed out, so this client falls back to local rate-limit pacing. Further failures within a minute are not logged",
                error,
                origin: "application",
            },
            context,
        )
    }

    /** Return the next monotonic per-client REST request identifier */
    nextRequestId(): number {
        return ++this.#requestSequence
    }

    /**
     * Log why queued requests wait once a rate limit has held them for a second, at most once a minute per reason.
     * A global or client pause holds every rate-limited request and is a Warn. Route limits hold only their own routes
     * during ordinary pacing, and the slower pace after a client pause lets requests through one by one, so both are a
     * Debug
     */
    held(hold: RateLimitHold, slowedTo?: number) {
        const now = this.logical.now()
        const kind = slowedTo === undefined ? hold.reason : "slowed"
        const last = this.#heldLoggedAt.get(kind)
        if (last !== undefined && now - last < busyWarnIntervalMs) return
        this.#heldLoggedAt.set(kind, now)
        const waiting = hold.requests === 1 ? "1 REST request has" : `${hold.requests} REST requests have`
        // A broad pause can be shorter than a route wait of one of the requests it holds, so the longest wait is named on
        // its own rather than as the length of the pause
        const longest = `. The longest known wait among these requests is ${hold.waitMs} ms`
        const cause =
            hold.reason === "global"
                ? `Fluxer declared a global rate limit, which holds every rate-limited request of this client${longest}`
                : slowedTo !== undefined
                  ? `a 429 response that named no limit, such as one from a proxy, slowed this client to ${slowedTo} requests a minute, which rises again over time`
                  : hold.reason === "client"
                    ? `a 429 response that named no limit, such as one from a proxy, paused every rate-limited request of this client${
                          hold.waitMs > 0
                              ? longest
                              : ", and they wait for one request to show whether the limit has passed"
                      }`
                    : `their routes' rate limits are used up${hold.route === null ? "" : `, most of them on ${hold.route}`}, for up to another ${hold.waitMs} ms`
        this.logging?.log({
            level: kind === "route" || kind === "slowed" ? "debug" : "warn",
            category: "ratelimit",
            code: "ratelimit.queueHeld",
            message: `${waiting} waited over a second because ${cause}. The current hold is in diagnostics().rest.rateLimitHold, and later holds for the same reason within a minute are not logged`,
            ...(hold.route === null ? {} : { route: hold.route }),
            delayMs: hold.waitMs,
            fields: { reason: hold.reason, requests: hold.requests },
        })
    }

    /**
     * Count a request that failed with busy, and warn at most once a minute that a REST budget is full, naming the full
     * budget. Busy failures are returned to the caller, so the Warn exists only to make a saturated client visible
     */
    busy(budget: "queue" | "uploads") {
        this.logging?.count("restBusy")
        const now = this.logical.now()
        if (this.#busyWarnedAt !== undefined && now - this.#busyWarnedAt < busyWarnIntervalMs) return
        this.#busyWarnedAt = now
        const queue = this.admission.diagnostics()
        const full =
            budget === "uploads"
                ? `attachments reserved by running uploads reached ${this.uploadMaxBytesOption}`
                : queue.queuedRequests >= queue.queuedCapacity
                  ? `${queue.queuedRequests} requests already wait for a slot (rest.maxQueued)`
                  : "the bodies of waiting requests reached rest.queuedJsonMaxBytes"
        const cause = `The REST queue is full because ${full}, so new requests fail with reason busy until it drains. Send fewer requests at once, or raise that limit`
        this.logging?.log({
            level: "warn",
            category: "rest",
            code: "rest.busy",
            message: `${cause}. Further busy failures within a minute are counted in diagnostics().counters.restBusy without another record`,
            fields: {
                budget,
                activeRequests: queue.activeRequests,
                queuedRequests: queue.queuedRequests,
                queuedCapacity: queue.queuedCapacity,
            },
        })
    }
}

/** A response failure for a decoded value that did not match the operation's expected shape. The field names the
 * response field path or check that failed, never a value
 */
export const responseFailure = (response: Response, field?: string) =>
    new RestFailure({ reason: "response", outcome: "unknown", status: response.status, responseField: field ?? null })

/** Read and decode a JSON response with a pure decoder, failing with the field where the decoder stopped */
export async function readDecoded<A>(
    response: Response,
    signal: AbortSignal | undefined,
    decode: (value: unknown) => A | undefined,
): Promise<A> {
    const value: unknown = await readResponseJson(response, undefined, signal)
    const decoded = decode(value)
    if (decoded === undefined) throw responseFailure(response, failingFieldPath(decode, value))
    return decoded
}

/** The failure of a request larger than a whole budget, which can never be sent. It is invalid input rather than
 * congestion, so retrying it cannot help. Undefined when the request fits the budgets once they drain
 */
export function oversizedFailure(
    bytes: number,
    uploadBytes: number,
    limits: { readonly queuedJsonMaxBytes: number; readonly uploadMaxBytes: number; readonly uploadOption: string },
): RestFailure | undefined {
    const { queuedJsonMaxBytes, uploadMaxBytes, uploadOption } = limits
    if (!Number.isSafeInteger(uploadBytes) || uploadBytes > uploadMaxBytes)
        return localInputFailure(
            "files",
            "size",
            `The attachments are larger than ${uploadOption} (${uploadMaxBytes} bytes) in total, so this request can never be sent. Send fewer or smaller attachments, or raise ${uploadOption}`,
        )
    if (bytes > queuedJsonMaxBytes)
        return localInputFailure(
            "body",
            "size",
            `The JSON body is ${bytes} bytes, larger than rest.queuedJsonMaxBytes (${queuedJsonMaxBytes} bytes), so this request can never be sent. Make the body smaller or raise rest.queuedJsonMaxBytes`,
        )
    return undefined
}
