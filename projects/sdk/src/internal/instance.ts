/**
 * Instance resolver: Selection validation, unauthenticated discovery and one immutable endpoint map per owner, including
 * webhook-only clients. Invariant: Discovery runs when first needed and shares one request among concurrent REST, gateway and
 * explicit callers, each with its own deadline and cancellation, and the last departing caller waits for the shared request to
 * clean up. After a rate-limited discovery, no discovery request is sent until its wait ends. An explicitly selected instance is trusted to advertise service origins that receive its credential: HTTPS and WSS
 * are required unless it permits plaintext, bootstrap redirects are validated and credentialed service redirects are rejected.
 * Instance-bound URLs use the advertised bases without refreshing discovery. Implements [SDK contracts: Connection and recovery](/docs/SDK-CONTRACTS.md#connection-and-recovery)
 */
import * as Cause from "effect/Cause"
import type * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Scope from "effect/Scope"
import { createInstanceAssets } from "#sdk/assets"
import {
    ClientClosedError,
    ConfigurationError,
    ConnectionError,
    ConnectionTimeoutError,
    RateLimitError,
} from "#sdk/errors"
import { TransportError, withDeadline } from "#sdk/internal/effect-failures"
import { omitOwnedWorker } from "#sdk/internal/client/ownership"
import { record } from "#sdk/internal/decode/primitives"
import { suspendInput } from "#sdk/internal/defects"
import { omitRejectionScope } from "#sdk/internal/rejection-scope"
import { parseRetryAfterHeader } from "#sdk/internal/rest/classify"
import { defaultRequestOptionKeys, isValidTimeoutMs } from "#sdk/internal/request-options"
import { readBoundedJson, releaseReader, type ReaderState } from "#sdk/internal/response-json"
import { unsupportedKeyHint } from "#sdk/internal/suggest"
import { defaultHttpTransport, type HttpTransport } from "#sdk/internal/transport/http"
import { createInstanceLinks } from "#sdk/helpers"
import { parseOptionalDiscoveryFields } from "./instance-discovery.js"
import type {
    InstanceDomainMigration,
    InstanceEndpoints,
    InstanceLimitFilters,
    InstanceLimitRule,
    InstanceLimits,
    InstanceResolveError,
    ResolvedInstance,
} from "#sdk/instance"
import type { RequestOptions } from "#sdk/client"

const hostedBootstrap = "https://fluxer.com"
const discoveryPath = "/.well-known/fluxer"
const maximumBootstrapRedirects = 3
const maximumDocumentBytes = 1_048_576
const defaultResolveTimeoutMs = 30_000
const dotSegmentPattern = /^(?:\.|%2e){1,2}$/i

/** Validated local instance selection, with no network result retained at creation */
export interface InstanceConfiguration {
    /** Normalized selected discovery origin, without the well-known path */
    readonly bootstrap: string
    /** Explicit local/self-hosted HTTP and WS opt-in */
    readonly allowInsecure: boolean
}

/**
 * One immutable, caller-selected instance endpoint snapshot
 *
 * REST, gateway, upload and projection owners receive this value only after the
 * instance resolver has validated the advertised discovery document
 */
export interface InstanceEndpointContext {
    /** Public HTTP API base from discovery, without an SDK-added `/v1` suffix */
    readonly apiPublic: string
    /** Client HTTP API base from discovery, which API-proxied attachment URLs start with, when advertised */
    readonly apiClient?: string
    /** Gateway WebSocket base from discovery */
    readonly gateway: string
    /** Public media base from discovery */
    readonly media: string
    /** Static CDN base from discovery */
    readonly staticCdn: string
    /** Web application base from discovery */
    readonly webapp: string
    /** Invite and vanity-code base from discovery */
    readonly invite: string
    /** Whether discovery permits presigned attachment-upload plans */
    readonly presignedAttachmentUploads: boolean
    /** Whether discovery advertises API-proxied attachment downloads */
    readonly proxyAttachmentsThroughApi: boolean
    /** Whether this explicitly selected instance may use HTTP and WS endpoints */
    readonly allowInsecure: boolean
}

interface ResolvedContext {
    readonly context: InstanceEndpointContext
    readonly value: ResolvedInstance
}

/** The failures of instance discovery before they become public errors */
export type InternalResolveError = ConnectionError | RateLimitError | ClientClosedError

interface ResolveTask {
    readonly result: Deferred.Deferred<ResolvedContext, InternalResolveError>
    readonly finished: Deferred.Deferred<void>
    waiters: number
    stopping: boolean
    done: boolean
    exit: Exit.Exit<ResolvedContext, InternalResolveError> | undefined
    fiber: Fiber.Fiber<void> | undefined
    readonly controller: AbortController
}

function extractSafeRawPath(beforeQuery: string): string | undefined {
    const schemeMatch = /^[A-Za-z][A-Za-z0-9+.-]*:/.exec(beforeQuery)
    if (schemeMatch !== null) {
        const afterScheme = beforeQuery.slice(schemeMatch[0].length)
        if (!afterScheme.startsWith("//")) return undefined
        const afterSlashes = afterScheme.slice(2)
        const slashIndex = afterSlashes.indexOf("/")
        const authority = slashIndex === -1 ? afterSlashes : afterSlashes.slice(0, slashIndex)
        if (authority.length === 0 || authority.includes("@")) return undefined
        return slashIndex === -1 ? "" : afterSlashes.slice(slashIndex)
    }
    if (beforeQuery.startsWith("//")) {
        const afterSlashes = beforeQuery.slice(2)
        const slashIndex = afterSlashes.indexOf("/")
        const authority = slashIndex === -1 ? afterSlashes : afterSlashes.slice(0, slashIndex)
        if (authority.length === 0 || authority.includes("@")) return undefined
        return slashIndex === -1 ? "" : afterSlashes.slice(slashIndex)
    }
    return beforeQuery
}

function isSafeRawUrl(raw: string, allowQuery: boolean): boolean {
    // oxlint-disable-next-line no-control-regex -- rejects ASCII control characters stripped by WHATWG URL parsing
    if (raw.length === 0 || raw !== raw.trim() || /[\u0000-\u001f\u007f]/.test(raw)) return false
    if (raw.includes("\\") || raw.includes("#")) return false
    const queryIndex = raw.indexOf("?")
    if (queryIndex !== -1 && (!allowQuery || queryIndex === raw.length - 1)) return false
    const rawPath = extractSafeRawPath(queryIndex === -1 ? raw : raw.slice(0, queryIndex))
    if (rawPath === undefined) return false
    if (rawPath.length === 0) return true
    return !rawPath.split("/").some((segment) => dotSegmentPattern.test(segment))
}

function removeTrailingSlash(url: URL): string {
    if (!url.search && !url.hash) return url.href.endsWith("/") ? url.href.slice(0, -1) : url.href
    if (url.pathname.length > 1 && url.pathname.endsWith("/")) {
        const trimmed = new URL(url.href)
        trimmed.pathname = trimmed.pathname.slice(0, -1)
        return trimmed.href
    }
    return url.href
}

function localUrl(value: unknown, allowInsecure: boolean): string | undefined {
    if (typeof value !== "string" || !isSafeRawUrl(value, false)) return undefined
    try {
        const url = new URL(value)
        if (
            url.pathname !== "/" ||
            url.username ||
            url.password ||
            url.search ||
            url.hash ||
            (url.protocol !== "https:" && !(allowInsecure && url.protocol === "http:"))
        )
            return undefined
        return removeTrailingSlash(url)
    } catch {
        // allow-silent: An unparsable endpoint makes the discovery document invalid
        return undefined
    }
}

/** Validate and normalize selection locally without fetching its discovery document */
export function instanceConfiguration(value: unknown): InstanceConfiguration | ConfigurationError {
    if (value === undefined) return Object.freeze({ bootstrap: hostedBootstrap, allowInsecure: false })
    if (!record(value))
        return new ConfigurationError("instance", "Instance settings must be an object with url", {
            hint: 'Pass an origin URL without a path, such as { url: "https://api.example.com" }, or add allowInsecure: true for local http:// URLs',
        })
    const unsupported = Object.keys(value).find((key) => key !== "url" && key !== "allowInsecure")
    if (unsupported !== undefined)
        return new ConfigurationError("instance", `Unsupported instance setting ${JSON.stringify(unsupported)}`, {
            hint: unsupportedKeyHint(unsupported, ["url", "allowInsecure"], "settings"),
        })
    const allowInsecureInput = value.allowInsecure
    const allowInsecure = allowInsecureInput === undefined ? false : allowInsecureInput
    if (typeof allowInsecure !== "boolean")
        return new ConfigurationError("instance", 'The option "instance.allowInsecure" must be true or false')
    const bootstrap = localUrl(value.url, allowInsecure)
    return bootstrap
        ? Object.freeze({ bootstrap, allowInsecure })
        : new ConfigurationError(
              "instance",
              'The option "instance.url" must be an absolute HTTPS URL without a path, or HTTP when instance.allowInsecure is true',
              {
                  hint: 'Pass an origin URL without a path, such as { url: "https://api.example.com" }, or add allowInsecure: true for local http:// URLs',
              },
          )
}

function endpoint(value: unknown, protocol: "http" | "ws", allowInsecure: boolean): string | undefined {
    if (typeof value !== "string" || !isSafeRawUrl(value, protocol === "ws")) return undefined
    try {
        const url = new URL(value)
        const secure = protocol === "http" ? "https:" : "wss:"
        const insecure = protocol === "http" ? "http:" : "ws:"
        if (
            (url.protocol !== secure && !(allowInsecure && url.protocol === insecure)) ||
            url.username ||
            url.password ||
            (protocol === "http" && url.search) ||
            (value.includes("?") && url.search === "") ||
            url.hash
        )
            return undefined
        return removeTrailingSlash(url)
    } catch {
        // allow-silent: An unparsable endpoint makes the discovery document invalid
        return undefined
    }
}

function discoveryUrl(value: string, allowInsecure: boolean): string | undefined {
    if (!isSafeRawUrl(value, false)) return undefined
    try {
        const url = new URL(value)
        if (
            url.pathname !== discoveryPath ||
            url.username ||
            url.password ||
            url.search ||
            url.hash ||
            (url.protocol !== "https:" && !(allowInsecure && url.protocol === "http:"))
        )
            return undefined
        return url.href
    } catch {
        // allow-silent: An unparsable URL is rejected by the caller
        return undefined
    }
}

function redirectUrl(location: string, previous: string, allowInsecure: boolean): string | undefined {
    if (!isSafeRawUrl(location, false)) return undefined
    try {
        const next = new URL(location, previous)
        if (previous.startsWith("https://") && next.protocol !== "https:") return undefined
        return discoveryUrl(next.href, allowInsecure)
    } catch {
        // allow-silent: An unparsable redirect is rejected as a protocol failure
        return undefined
    }
}

function retryAfter(response: Response, body: unknown): number | null {
    let delay = parseRetryAfterHeader(response.headers.get("retry-after"))
    if (record(body) && typeof body.retry_after === "number") {
        const fromBody = body.retry_after * 1_000
        if (Number.isFinite(fromBody) && fromBody >= 0) {
            const bodyDelay = Math.ceil(fromBody)
            delay = delay === null ? bodyDelay : Math.max(delay, bodyDelay)
        }
    }
    return delay
}

/** Read the optional web domain migration switch. Malformed or absent data is treated as no announced migration */
function domainMigration(value: unknown): InstanceDomainMigration | null {
    if (!record(value) || typeof value.enabled !== "boolean") return null
    const rollout = value.anonymous_rollout_basis_points
    return Object.freeze({
        enabled: value.enabled,
        anonymousRolloutBasisPoints:
            typeof rollout === "number" && Number.isSafeInteger(rollout) && rollout >= 0 && rollout <= 10_000
                ? rollout
                : null,
        standaloneForwarding: typeof value.standalone_forwarding === "boolean" ? value.standalone_forwarding : null,
        ...(typeof value.passkey_legacy_rp_id === "string" ? { passkeyLegacyRpId: value.passkey_legacy_rp_id } : {}),
    })
}

/** Read optional instance limits from discovery: null when omitted, deep-frozen when valid, undefined when malformed */
function parseLimits(value: unknown): InstanceLimits | null | undefined {
    if (value === undefined) return null
    if (
        !record(value) ||
        typeof value.version !== "number" ||
        !Number.isSafeInteger(value.version) ||
        value.version < 0 ||
        !Array.isArray(value.traitDefinitions) ||
        !value.traitDefinitions.every((item) => typeof item === "string") ||
        !Array.isArray(value.rules) ||
        typeof value.defaultsHash !== "string"
    )
        return undefined
    const rules: InstanceLimitRule[] = []
    for (const item of value.rules as readonly unknown[]) {
        if (!record(item) || typeof item.id !== "string" || !record(item.overrides)) return undefined
        let filters: InstanceLimitFilters | undefined
        if (item.filters !== undefined) {
            if (!record(item.filters)) return undefined
            const rawTraits = item.filters.traits
            const rawGuildFeatures = item.filters.guildFeatures
            if (
                (rawTraits !== undefined &&
                    (!Array.isArray(rawTraits) || !rawTraits.every((entry) => typeof entry === "string"))) ||
                (rawGuildFeatures !== undefined &&
                    (!Array.isArray(rawGuildFeatures) || !rawGuildFeatures.every((entry) => typeof entry === "string")))
            )
                return undefined
            filters = Object.freeze({
                ...(rawTraits === undefined ? {} : { traits: Object.freeze([...rawTraits]) }),
                ...(rawGuildFeatures === undefined ? {} : { guildFeatures: Object.freeze([...rawGuildFeatures]) }),
            })
        }
        const overrides: Record<string, number> = {}
        for (const [key, limitValue] of Object.entries(item.overrides)) {
            if (typeof limitValue !== "number" || !Number.isFinite(limitValue)) return undefined
            Object.defineProperty(overrides, key, {
                value: limitValue,
                enumerable: true,
                writable: false,
                configurable: false,
            })
        }
        rules.push(
            Object.freeze({
                id: item.id,
                ...(filters === undefined ? {} : { filters }),
                overrides: Object.freeze(overrides),
            }),
        )
    }
    return Object.freeze({
        version: value.version,
        traitDefinitions: Object.freeze([...value.traitDefinitions]),
        rules: Object.freeze(rules),
        defaultsHash: value.defaultsHash,
    })
}

function parseDocument(value: unknown, allowInsecure: boolean): ResolvedContext | undefined {
    if (!record(value) || !record(value.endpoints)) return undefined
    const apiCodeVersion = value.api_code_version
    if (typeof apiCodeVersion !== "number" || !Number.isSafeInteger(apiCodeVersion) || apiCodeVersion < 0)
        return undefined
    // Fluxer may omit version on older or development instances, while a present non-string is an invalid document
    const advertisedVersion = value.version
    if (advertisedVersion !== undefined && typeof advertisedVersion !== "string") return undefined
    const version = advertisedVersion ?? null
    const apiPublic = endpoint(value.endpoints.api_public, "http", allowInsecure)
    const gateway = endpoint(value.endpoints.gateway, "ws", allowInsecure)
    const media = endpoint(value.endpoints.media, "http", allowInsecure)
    const staticCdn = endpoint(value.endpoints.static_cdn, "http", allowInsecure)
    const webapp = endpoint(value.endpoints.webapp, "http", allowInsecure)
    const invite = endpoint(value.endpoints.invite, "http", allowInsecure)
    if (
        !apiPublic ||
        !gateway ||
        !media ||
        !staticCdn ||
        !webapp ||
        !invite ||
        !record(value.features) ||
        typeof value.features.presigned_attachment_uploads !== "boolean"
    )
        return undefined
    // Fluxer documents a missing discovery_enabled as enabled, while a present non-boolean is an invalid document
    const advertisedDiscovery = value.features.discovery_enabled
    if (advertisedDiscovery !== undefined && typeof advertisedDiscovery !== "boolean") return undefined
    if (
        value.features.discovery_applications_paused !== undefined &&
        typeof value.features.discovery_applications_paused !== "boolean"
    )
        return undefined
    const discoveryEnabled = advertisedDiscovery ?? true
    // Fluxer documents a missing proxy_attachments_through_api as false, while a present non-boolean is an invalid document
    const advertisedProxyAttachments = value.features.proxy_attachments_through_api
    if (advertisedProxyAttachments !== undefined && typeof advertisedProxyAttachments !== "boolean") return undefined
    const proxyAttachmentsThroughApi = advertisedProxyAttachments ?? false
    const limits = parseLimits(value.limits)
    if (limits === undefined) return undefined
    const optionalEndpoint = (raw: unknown) => endpoint(raw, "http", allowInsecure)
    const apiClient = optionalEndpoint(value.endpoints.api_client)
    const context: InstanceEndpointContext = Object.freeze({
        apiPublic,
        ...(apiClient === undefined ? {} : { apiClient }),
        gateway,
        media,
        staticCdn,
        webapp,
        invite,
        presignedAttachmentUploads: value.features.presigned_attachment_uploads,
        proxyAttachmentsThroughApi,
        allowInsecure,
    })
    const api = optionalEndpoint(value.endpoints.api)
    const apiTransport = optionalEndpoint(value.endpoints.api_transport)
    const uploadRelay = optionalEndpoint(value.endpoints.upload_relay)
    const marketing = optionalEndpoint(value.endpoints.marketing)
    const docs = optionalEndpoint(value.endpoints.docs)
    const admin = optionalEndpoint(value.endpoints.admin)
    const gift = optionalEndpoint(value.endpoints.gift)
    const endpoints: InstanceEndpoints = Object.freeze({
        apiPublic,
        gateway,
        media,
        staticCdn,
        webapp,
        invite,
        ...(api === undefined ? {} : { api }),
        ...(apiClient === undefined ? {} : { apiClient }),
        ...(apiTransport === undefined ? {} : { apiTransport }),
        ...(uploadRelay === undefined ? {} : { uploadRelay }),
        ...(marketing === undefined ? {} : { marketing }),
        ...(docs === undefined ? {} : { docs }),
        ...(admin === undefined ? {} : { admin }),
        ...(gift === undefined ? {} : { gift }),
    })
    return Object.freeze({
        context,
        value: Object.freeze({
            apiCodeVersion,
            version,
            endpoints,
            presignedAttachmentUploads: context.presignedAttachmentUploads,
            proxyAttachmentsThroughApi,
            discoveryEnabled,
            discoveryApplicationsPaused: value.features.discovery_applications_paused === true,
            // Fluxer sends these only while true, and nothing in the SDK depends on them, so an invalid value is omitted
            // instead of failing discovery (fluxer_api/src/api/instance/InstanceController.ts:138-139 at 6aa78b49)
            ...(typeof value.features.soundboard === "boolean" ? { soundboard: value.features.soundboard } : {}),
            ...(typeof value.features.fluxer_voice === "boolean" ? { fluxerVoice: value.features.fluxer_voice } : {}),
            assets: createInstanceAssets(media, staticCdn),
            links: createInstanceLinks(webapp),
            domainMigration: domainMigration(value.domain_migration),
            limits,
            ...parseOptionalDiscoveryFields(value),
        }),
    })
}

function failure(error: unknown): InternalResolveError {
    if (error instanceof ConnectionError || error instanceof RateLimitError || error instanceof ClientClosedError)
        return error
    // Keep the transport error code, never the raw runtime message, which can carry request details
    const cause = new TransportError(error, "request for Fluxer's instance information")
    return new ConnectionError("discovery", "network", null, {
        cause,
        details: cause.code === undefined ? {} : { transportCode: cause.code },
    })
}

/** An invalid discovery response, with a safe explanation of what was wrong */
function invalidDocument(status: number | null, detail: string): ConnectionError {
    return new ConnectionError("discovery", "protocol", status, { details: { detail } })
}

function cancel(response: Response | undefined): Promise<void> {
    return response && !response.bodyUsed ? (response.body?.cancel() ?? Promise.resolve()) : Promise.resolve()
}

/** Bound the document read and keep reader cleanup outside typed network/protocol failures */
function readDocumentBody(
    response: Response,
    configuration: InstanceConfiguration,
    signal: AbortSignal,
): Effect.Effect<ResolvedContext, InternalResolveError> {
    return Effect.acquireUseRelease(
        Effect.sync((): ReaderState => ({ reader: response.body?.getReader(), done: false })),
        (state) =>
            Effect.tryPromise({
                try: async () => {
                    if (!state.reader) throw invalidDocument(response.status, "the response had no body")
                    const read = await readBoundedJson(response, {
                        maxBytes: maximumDocumentBytes,
                        fatal: false,
                        state,
                    })
                    if (read.kind === "tooLarge")
                        throw invalidDocument(
                            response.status,
                            `the instance document is larger than ${maximumDocumentBytes} bytes`,
                        )
                    const value = read.kind === "ok" ? read.value : undefined
                    if (response.status === 429) throw new RateLimitError("http", retryAfter(response, value))
                    const document = parseDocument(value, configuration.allowInsecure)
                    if (!document)
                        throw invalidDocument(null, "the instance document is not JSON or lacks valid endpoints")
                    return document
                },
                catch: (error) =>
                    response.status === 429 && !(error instanceof RateLimitError)
                        ? new RateLimitError("http", retryAfter(response, null))
                        : failure(error),
            }),
        (state) =>
            Effect.promise(async () => {
                if (!state.reader) return
                const failures = await releaseReader(state.reader, state.done, signal)
                if (failures.length === 1) throw failures[0]
                if (failures.length > 1) throw new AggregateError(failures, "Discovery reader cleanup failed")
            }),
    )
}

interface DiscoveryState {
    readonly controller: AbortController
    readonly http: HttpTransport
    settled: Promise<void>
}

function responseRequest(target: string, state: DiscoveryState): Effect.Effect<Response, InternalResolveError> {
    return Effect.tryPromise({
        try: () => {
            const request = state.http(target, { method: "GET", redirect: "manual", signal: state.controller.signal })
            // allow-silent: The request itself is returned and its rejection observed by the caller, so this only records settlement
            state.settled = request.then(
                () => undefined,
                () => undefined,
            )
            return request
        },
        catch: failure,
    })
}

function releaseResponse(response: Response, signal: AbortSignal): Effect.Effect<void> {
    return Effect.uninterruptible(
        Effect.promise(async () => {
            try {
                await cancel(response)
            } catch (error) {
                if (!(signal.aborted && error === signal.reason)) throw error
            }
        }),
    )
}

function readDocument(
    target: string,
    redirects: number,
    configuration: InstanceConfiguration,
    state: DiscoveryState,
): Effect.Effect<ResolvedContext, InternalResolveError> {
    return Effect.acquireUseRelease(
        responseRequest(target, state),
        (response) => {
            if (response.type === "opaqueredirect")
                return Effect.fail(invalidDocument(null, "the redirect location is opaque and cannot be verified"))
            if ([301, 302, 303, 307, 308].includes(response.status)) {
                if (redirects >= maximumBootstrapRedirects)
                    return Effect.fail(
                        invalidDocument(response.status, `more than ${maximumBootstrapRedirects} redirects`),
                    )
                const location = response.headers.get("location")
                const next = location === null ? undefined : redirectUrl(location, target, configuration.allowInsecure)
                return next
                    ? readDocument(next, redirects + 1, configuration, state)
                    : Effect.fail(invalidDocument(response.status, "the redirect location is missing or not allowed"))
            }
            if (!response.ok && response.status !== 429)
                return Effect.fail(new ConnectionError("discovery", "network", response.status))
            return readDocumentBody(response, configuration, state.controller.signal)
        },
        (response) => releaseResponse(response, state.controller.signal),
    )
}

/** Read one unauthenticated discovery document, following only validated bootstrap redirects */
function discover(
    configuration: InstanceConfiguration,
    controller: AbortController,
    http: HttpTransport,
): Effect.Effect<ResolvedContext, InternalResolveError> {
    return Effect.acquireUseRelease(
        Effect.sync((): DiscoveryState => ({
            controller,
            http,
            settled: Promise.resolve(),
        })),
        (state) => readDocument(`${configuration.bootstrap}${discoveryPath}`, 0, configuration, state),
        (state) =>
            Effect.uninterruptible(
                Effect.promise(async () => {
                    state.controller.abort()
                    await state.settled
                }),
            ),
    )
}

/**
 * One client-owned lifetime resolver
 *
 * Waiters share an in-flight document read, but each keeps its own interruption
 * context. The last departing waiter interrupts and awaits the scoped worker.
 * A later waiter waits for that cleanup before it can start a replacement read
 */
export class InstanceResolver {
    #cached: ResolvedContext | undefined
    #active: ResolveTask | undefined
    #closed = false
    #shutdown: Deferred.Deferred<void> | undefined
    /** Time before which discovery sends no request, after Fluxer rate-limited the last one */
    #coolUntil = 0

    private readonly onDiscovered: ((value: ResolvedInstance) => void) | undefined
    private readonly http: HttpTransport
    private readonly now: () => number

    constructor(
        private readonly configuration: InstanceConfiguration,
        private readonly scope: Scope.Scope,
        options: {
            /** Called once with each newly discovered instance, for example to record a web domain migration */
            readonly onDiscovered?: (value: ResolvedInstance) => void
            /** HTTP transport for discovery, defaulting to the platform fetch */
            readonly http?: HttpTransport
            /** Current time in milliseconds for the rate-limit cooldown, defaulting to the host clock */
            readonly now?: () => number
        } = {},
    ) {
        this.onDiscovered = options.onDiscovered
        this.http = options.http ?? defaultHttpTransport
        this.now = options.now ?? Date.now
    }

    /** Whether the client targets hosted Fluxer, whose URL host rule requires a top-level domain */
    get hosted(): boolean {
        return this.configuration.bootstrap === hostedBootstrap
    }

    #finalizeTask(task: ResolveTask, exit: Exit.Exit<ResolvedContext, InternalResolveError>) {
        if (task.done) return
        // A rate-limited discovery holds every later discovery request until its wait ends
        const limited = Exit.isFailure(exit) ? exit.cause.reasons.find((reason) => reason._tag === "Fail") : undefined
        if (limited?._tag === "Fail" && limited.error instanceof RateLimitError && limited.error.retryAfterMs !== null)
            this.#coolUntil = Math.max(this.#coolUntil, this.now() + limited.error.retryAfterMs)
        task.done = true
        task.exit = exit
        // Completing the deferred can resume a zero-delay retry synchronously
        if (this.#active === task) this.#active = undefined
        Deferred.doneUnsafe(task.finished, Effect.void)
        Deferred.doneUnsafe(task.result, exit)
    }

    #fallbackExit(fiberExit: Exit.Exit<void>): Exit.Exit<ResolvedContext, InternalResolveError> {
        if (this.#closed || this.scope.state._tag === "Closed") return Exit.fail(new ClientClosedError())
        return Exit.isFailure(fiberExit) ? Exit.failCause(fiberExit.cause) : Exit.interrupt()
    }

    #start(): Effect.Effect<ResolveTask, ClientClosedError> {
        const owner = this
        return Effect.gen(function* () {
            if (owner.#closed || owner.scope.state._tag === "Closed") return yield* Effect.fail(new ClientClosedError())
            const task: ResolveTask = {
                result: Deferred.makeUnsafe<ResolvedContext, InternalResolveError>(),
                finished: Deferred.makeUnsafe<void>(),
                waiters: 0,
                stopping: false,
                done: false,
                exit: undefined,
                fiber: undefined,
                controller: new AbortController(),
            }
            // Start as uninterruptible so Effect.onExit is always installed even if interrupted before the first turn
            const fiber = yield* Effect.forkIn(
                discover(owner.configuration, task.controller, owner.http).pipe(
                    Effect.interruptible,
                    Effect.tap((value) =>
                        Effect.sync(() => {
                            owner.#cached = value
                            try {
                                owner.onDiscovered?.(value.value)
                            } catch {
                                // allow-silent: Discovery observers only log, and a failed observer must not fail resolution
                            }
                        }),
                    ),
                    Effect.onExit((exit) => Effect.sync(() => owner.#finalizeTask(task, exit))),
                    // allow-silent: The deferred above retains the original exit for every waiter
                    Effect.catchCause(() => Effect.void),
                    Effect.asVoid,
                ),
                owner.scope,
                { uninterruptible: true },
            ).pipe(
                Effect.updateContext((current: Context.Context<never>) => omitRejectionScope(omitOwnedWorker(current))),
            )
            task.fiber = fiber
            owner.#active = task
            fiber.addObserver((fiberExit) => owner.#finalizeTask(task, owner.#fallbackExit(fiberExit)))
            return task
        })
    }

    #stop(task: ResolveTask): Effect.Effect<ResolveTask["exit"]> {
        return Effect.uninterruptible(
            Effect.sync(() => task.controller.abort()).pipe(
                Effect.andThen(Fiber.interrupt(task.fiber!)),
                Effect.andThen(Fiber.await(task.fiber!)),
                Effect.map((fiberExit) => {
                    this.#finalizeTask(task, this.#fallbackExit(fiberExit))
                    return task.exit
                }),
            ),
        )
    }

    #release(task: ResolveTask): Effect.Effect<void, InternalResolveError> {
        return Effect.uninterruptible(
            Effect.suspend(() => {
                task.waiters -= 1
                if (task.waiters !== 0 || task.done || this.#active !== task) return Effect.void
                task.stopping = true
                return this.#stop(task).pipe(
                    Effect.flatMap((exit) =>
                        exit && Exit.isFailure(exit) && Cause.hasDies(exit.cause)
                            ? Effect.failCause(exit.cause)
                            : Effect.void,
                    ),
                )
            }),
        )
    }

    /** Resolve the internal endpoint snapshot once for one owner lifetime */
    resolve(): Effect.Effect<InstanceEndpointContext, InternalResolveError> {
        const owner = this
        return Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
                while (true) {
                    if (owner.#closed || owner.scope.state._tag === "Closed")
                        return yield* Effect.fail(new ClientClosedError())
                    if (owner.#cached) return owner.#cached.context
                    const active = owner.#active
                    // During a discovery rate limit, a new request would only be refused again
                    const cooling = Math.ceil(owner.#coolUntil - owner.now())
                    if (!active && cooling > 0) return yield* Effect.fail(new RateLimitError("http", cooling))
                    if (active?.stopping) {
                        yield* restore(Deferred.await(active.finished))
                        continue
                    }
                    const task = active ?? (yield* owner.#start())
                    task.waiters += 1
                    return yield* restore(Deferred.await(task.result)).pipe(
                        Effect.map((value) => value.context),
                        Effect.onExit(() => owner.#release(task)),
                    )
                }
            }),
        )
    }

    /** Resolve the public immutable result without a second request, with one caller-local deadline */
    resolveInfo(options?: RequestOptions): Effect.Effect<ResolvedInstance, InstanceResolveError> {
        // Reading the caller options is marked as application input, and discovery runs outside that region
        return suspendInput<number, InstanceResolveError, never>(() => {
            if (options !== undefined && !record(options))
                return Effect.fail(
                    new ConfigurationError(
                        "timeoutMs",
                        "Instance discovery options must be an object with only timeoutMs and, in the default API, signal",
                    ),
                )
            const unsupported = options && Object.keys(options).find((key) => !defaultRequestOptionKeys.includes(key))
            if (unsupported !== undefined)
                return Effect.fail(
                    new ConfigurationError(
                        "timeoutMs",
                        `Unsupported option ${JSON.stringify(unsupported)} in the instance discovery options`,
                        { hint: unsupportedKeyHint(unsupported, defaultRequestOptionKeys) },
                    ),
                )
            const timeoutInput = options?.timeoutMs
            const timeout = timeoutInput === undefined ? defaultResolveTimeoutMs : timeoutInput
            if (!isValidTimeoutMs(timeout))
                return Effect.fail(
                    new ConfigurationError(
                        "timeoutMs",
                        "The option timeoutMs must be an integer from 1 through 2,147,483,647 milliseconds",
                    ),
                )
            return Effect.succeed(timeout)
        }).pipe(
            Effect.flatMap((timeout) =>
                this.resolve().pipe(
                    Effect.andThen(
                        Effect.sync(() => {
                            if (!this.#cached) throw new Error("Instance resolver completed without a cached result")
                            return this.#cached.value
                        }),
                    ),
                    withDeadline(timeout, () => new ConnectionTimeoutError(timeout)),
                ),
            ),
        )
    }

    /** Stop shared discovery and await its cleanup before the owning client releases credentials and schedulers */
    shutdown(): Effect.Effect<void> {
        return Effect.uninterruptible(
            Effect.suspend(() => {
                if (this.#shutdown !== undefined) return Deferred.await(this.#shutdown)
                const done = Deferred.makeUnsafe<void>()
                this.#shutdown = done
                this.#closed = true
                const task = this.#active
                if (!task || task.done) {
                    if (task) this.#finalizeTask(task, Exit.fail(new ClientClosedError()))
                    Deferred.doneUnsafe(done, Effect.void)
                    return Effect.void
                }
                task.stopping = true
                Deferred.doneUnsafe(task.result, Effect.fail(new ClientClosedError()))
                return this.#stop(task).pipe(
                    Effect.flatMap((exit) =>
                        exit && Exit.isFailure(exit) && Cause.hasDies(exit.cause)
                            ? Effect.failCause(
                                  Cause.fromReasons<never>(
                                      exit.cause.reasons.filter((reason) => reason._tag === "Die"),
                                  ),
                              )
                            : Effect.void,
                    ),
                    Effect.onExit((exit) => Deferred.done(done, exit)),
                )
            }),
        )
    }
}

/** Add Fluxer's required protocol parameters to a validated advertised gateway base while preserving custom query params */
export function gatewayUrl(endpoint: string, compress?: "zstd-stream" | false): string {
    const url = new URL(endpoint)
    url.searchParams.set("v", "1")
    url.searchParams.set("encoding", "json")
    if (compress === "zstd-stream") {
        url.searchParams.set("compress", "zstd-stream")
        url.searchParams.set("stream", "1")
    } else {
        url.searchParams.delete("compress")
        url.searchParams.delete("stream")
    }
    return url.href
}
