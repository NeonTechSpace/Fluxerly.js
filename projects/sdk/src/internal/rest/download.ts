/**
 * Attachment downloads: Buffered downloads and one-shot streamed readers over the selected instance's media and
 * API-proxied attachment URLs.
 * Invariant: Downloads accept only the selected instance's media attachment URLs or its API attachment URLs under
 * apiPublic or apiClient, enforce the caller's output limit and deadline, attach the bot Authorization header only to
 * verified API attachment URLs (never to media URLs, external URLs or redirects), reject redirects, and hold one media
 * slot until end of stream, cancellation or release.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Redacted from "effect/Redacted"
import * as Scope from "effect/Scope"
import { AssetQualities, type AssetQuality } from "#sdk/assets"
import type {
    Attachment,
    AttachmentDownloadFailure,
    AttachmentDownloadOptions,
    AttachmentTransformFormat,
} from "#sdk/attachments"
import { AttachmentDownloadError, AttachmentRefreshError } from "#sdk/attachments"
import { ClientClosedError, ConnectionError } from "#sdk/errors"
import type { MessageCore } from "#sdk/messages"
import { InputValidationFailure, inputValidationFailure, type InputValidationConstraint } from "#sdk/input-validation"
import type { LogicalScheduler, LogicalTimer } from "#sdk/internal/logical-scheduler"
import { maximumTimerMs } from "../clock.js"
import { validateRequestOptions } from "../request-options.js"
import { record } from "../decode/primitives.js"
import { readCaller, suspendMarked, thrownCause } from "../defects.js"
import { mapFailureCause, TransportError, withDeadline } from "../effect-failures.js"
import type { InstanceEndpointContext } from "../instance.js"
import type { HttpTransport } from "../transport/index.js"
import { readBoundedBytes, type ReaderState } from "../response-json.js"
import { completeCleanup } from "../transfer-source.js"
import type { AdmissionRelease } from "./admission.js"
import { discoveryFailures, operationFailure, restFailures, RestFailure } from "./classify.js"
import { executeRestRequest } from "./execute.js"
import type { RestRuntime } from "./owner.js"
import { buildRefreshAttachmentUrlsRequest } from "./resources.js"
import { operationOptionKeys } from "./runtime.js"

/** Longest accepted attachment URL */
const maximumUrlLength = 8192

/**
 * Internal-only cleanup defect. It keeps the reader's or cleanup step's thrown value as its cause, and SDK error text
 * masks credentials when it is reported
 */
class AttachmentStreamCleanupError extends Error {
    constructor(cause?: unknown) {
        super("Attachment stream cleanup failed", cause === undefined ? undefined : { cause })
        this.name = "AttachmentStreamCleanupError"
    }
}

/**
 * The failure of a second use of one attachment stream. Each stream downloads once, so retrying it cannot succeed and
 * needs a new stream
 */
export const usedAttachmentStream = (): AttachmentDownloadError =>
    new AttachmentDownloadError({
        reason: "input",
        inputValidation: inputValidationFailure(
            "stream",
            "relationship",
            "This attachment stream has already been used. Call attachments.stream again for a new stream",
        ).detail,
    })

/** Most stream cleanup failures retained for shutdown. Later ones are counted and reported without their values */
const retainedCleanupDefects = 64

/** Stream cleanup failures that no caller observed, kept with their original values until shutdown reports them */
export class UnobservedDownloadDefects {
    readonly #defects = new Set<Cause.Cause<never>>()
    #overflow = 0

    add(defect: Cause.Cause<never>) {
        if (this.#defects.size < retainedCleanupDefects) this.#defects.add(defect)
        else this.#overflow = Math.min(Number.MAX_SAFE_INTEGER, this.#overflow + 1)
    }

    remove(defect: Cause.Cause<never>) {
        if (!this.#defects.delete(defect) && this.#overflow > 0 && this.#overflow < Number.MAX_SAFE_INTEGER)
            this.#overflow--
    }

    /** Take every retained failure as one Cause, or undefined when none is left */
    take(): Cause.Cause<never> | undefined {
        const defects = [...this.#defects]
        this.#defects.clear()
        if (this.#overflow > 0) defects.push(Cause.die(new AttachmentStreamCleanupError()))
        this.#overflow = 0
        return defects.length > 0 ? defects.reduce((all, defect) => Cause.combine(all, defect)) : undefined
    }
}

/** Owner hooks and limits for one streamed download */
interface DownloadSourceOptions {
    readonly controller: AbortController
    readonly maxBytes: number
    /** Logical deadline in monotonic milliseconds */
    readonly deadline: number
    readonly logical: LogicalScheduler
    /** Release the media slot */
    readonly release: () => void
    /** Called once after the source closed, successfully or not */
    readonly onClose: () => void
    /** Called once with the cleanup failure, before any caller observed it */
    readonly onDefect: (defect: Cause.Cause<never>) => void
    /** Called once when a caller observed the cleanup failure through closeEffect */
    readonly onDefectObserved: (defect: Cause.Cause<never>) => void
    readonly http: HttpTransport
}

/** One one-shot media response reader. It retains one media HTTP slot until EOF, cancellation, or release */
export class AttachmentDownloadSource {
    #reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    #response: Response | undefined
    #opening: Promise<Response> | undefined
    #ended = false
    #closed = false
    #cleanupStarted = false
    #reading = false
    #total = 0
    #failure: AttachmentDownloadFailure | undefined
    #interrupted = false
    #close: Promise<void> | undefined
    /** Cleanup failure of the finished source, reported by every closeEffect */
    #defect: Cause.Cause<never> | undefined
    /** The failure handed to onDefect, so the owner can match it when a caller observes it */
    #recorded: Cause.Cause<never> | undefined
    #defectObserved = false
    #timer: LogicalTimer | undefined
    #removeSignal: (() => void) | undefined
    /** Caller-side signal cleanup, kept out of the SDK cleanup steps so a throw keeps its own origin */
    #signalClosed: (() => void) | undefined

    constructor(private readonly options: DownloadSourceOptions) {
        this.#armDeadline()
    }

    /** Recorded terminal failure for this source, such as timeout or client closure */
    get failure(): AttachmentDownloadFailure | undefined {
        return this.#failure
    }

    /** Whether caller cancellation interrupted this source */
    get interrupted(): boolean {
        return this.#interrupted
    }

    /** Whether this source has closed */
    get closed(): boolean {
        return this.#closed
    }

    #armDeadline() {
        if (this.#closed) return
        const remaining = this.options.deadline - this.options.logical.now()
        if (remaining <= 0) {
            this.fail(new AttachmentDownloadError({ reason: "timeout" }))
            return
        }
        const delay = Math.min(maximumTimerMs, Math.max(1, Math.ceil(remaining)))
        this.#timer = this.options.logical.set(
            () => {
                this.#timer = undefined
                this.#armDeadline()
            },
            delay,
            "attachment download deadline",
        )
    }

    open(url: string, headers?: Readonly<Record<string, string>>): Promise<Response> {
        if (this.#closed)
            return Promise.reject(
                this.#failure ??
                    (this.#interrupted ? new AttachmentDownloadError({ reason: "network" }) : new ClientClosedError()),
            )
        this.#opening = this.options
            .http(url, {
                method: "GET",
                ...(headers ? { headers } : {}),
                redirect: "error",
                signal: this.options.controller.signal,
            })
            .then((response) => {
                this.#response = response
                return response
            })
        return this.#opening.catch((error) => {
            throw this.#failure ?? error
        })
    }

    async #releaseLateReader(reader: ReadableStreamDefaultReader<Uint8Array>) {
        const controller = this.options.controller
        try {
            await completeCleanup([
                () =>
                    reader.cancel().catch((error: unknown) => {
                        if (error !== controller.signal.reason) throw error
                    }),
                () => reader.releaseLock(),
            ])
        } catch (error) {
            this.#recordDefect(Cause.die(new AttachmentStreamCleanupError(error)))
        }
    }

    accept(response: Response, verifyLength = true) {
        if (this.#closed) {
            if (this.#interrupted) return
            throw this.#failure ?? new ClientClosedError()
        }
        this.#response = response
        const declared = response.headers.get("content-length")
        if (verifyLength && declared !== null) {
            if (!/^\d+$/.test(declared))
                throw new AttachmentDownloadError({ reason: "response", status: response.status })
            if (Number(declared) > this.options.maxBytes)
                throw new AttachmentDownloadError({ reason: "tooLarge", status: response.status })
        }
        if (this.#closed) {
            if (this.#interrupted) return
            throw this.#failure ?? new ClientClosedError()
        }
        const reader = response.body?.getReader()
        if (this.#closed) {
            if (reader) {
                if (!this.#cleanupStarted) this.#reader = reader
                else this.#close = (this.#close ?? Promise.resolve()).then(() => this.#releaseLateReader(reader))
            }
            if (this.#interrupted) return
            throw this.#failure ?? new ClientClosedError()
        }
        this.#reader = reader
    }

    /**
     * Bind default cancellation through the source so it also releases an idle stream. The onClose callback runs after
     * the SDK cleanup steps, and a throw from a marked caller read in it is reported as an application fault
     */
    bindSignal(
        signal: {
            readonly aborted: boolean
            addEventListener(type: "abort", listener: () => void, options?: { once?: boolean }): void
            removeEventListener(type: "abort", listener: () => void): void
        },
        onClose: () => void,
    ) {
        const abort = () => this.interrupt()
        signal.addEventListener("abort", abort, { once: true })
        this.#removeSignal = () => signal.removeEventListener("abort", abort)
        this.#signalClosed = onClose
        if (signal.aborted) abort()
    }

    interrupt() {
        if (this.#closed) return
        this.#interrupted = true
        this.#closeInBackground()
    }

    fail(error: AttachmentDownloadFailure) {
        if (this.#closed) return
        this.#failure = error
        this.#closeInBackground()
    }

    #closeInBackground() {
        // allow-silent: The close() call retains the cleanup defect for the next operation boundary
        void this.close().catch(() => {
            // A later source finalizer or operation boundary retains this cleanup defect
        })
    }

    #recordDefect(defect: Cause.Cause<never>) {
        this.#defect = this.#defect ? Cause.combine(this.#defect, defect) : defect
        if (this.#recorded) return
        this.#recorded = this.#defect
        this.options.onDefect(this.#recorded)
    }

    async #finish() {
        if (this.#closed) return
        this.#closed = true
        this.options.logical.clear(this.#timer)
        this.#timer = undefined
        const controller = this.options.controller
        controller.abort()
        // Await a late response before releasing its body or declaring the operation closed
        // allow-silent: The opening request's own failure is reported by the operation that started it
        await this.#opening?.catch(() => undefined)
        this.#opening = undefined
        this.#cleanupStarted = true
        const reader = this.#reader
        this.#reader = undefined
        const response = this.#response
        this.#response = undefined
        const removeSignal = this.#removeSignal
        this.#removeSignal = undefined
        const signalClosed = this.#signalClosed
        this.#signalClosed = undefined
        const cancel = async (body: Pick<ReadableStream<Uint8Array>, "cancel">) => {
            try {
                await body.cancel()
            } catch (error) {
                if (error !== controller.signal.reason) throw error
            }
        }
        let defect: Cause.Cause<never> = Cause.empty
        try {
            await completeCleanup([
                () => controller.abort(),
                ...(!this.#ended && reader ? [() => cancel(reader)] : []),
                ...(reader ? [() => reader.releaseLock()] : []),
                ...(!reader && response && !response.bodyUsed && response.body ? [() => cancel(response.body!)] : []),
                () => removeSignal?.(),
                () => this.options.release(),
            ])
        } catch (error) {
            defect = Cause.die(new AttachmentStreamCleanupError(error))
        }
        try {
            signalClosed?.()
        } catch (error) {
            defect = Cause.combine(defect, thrownCause(error))
        } finally {
            if (defect.reasons.length > 0) this.#recordDefect(defect)
            this.options.onClose()
        }
    }

    close(): Promise<void> {
        this.#close ??= this.#finish().catch((error: unknown) => {
            this.#recordDefect(Cause.die(error))
        })
        return this.#close
    }

    readonly closeEffect: Effect.Effect<void> = Effect.promise(() => this.close()).pipe(
        Effect.andThen(
            Effect.suspend(() => {
                const defect = this.#defect
                if (!defect) return Effect.void
                if (!this.#defectObserved) {
                    this.#defectObserved = true
                    this.options.onDefectObserved(this.#recorded ?? defect)
                }
                return Effect.failCause(defect)
            }),
        ),
    )

    readonly next: Effect.Effect<Uint8Array | undefined, AttachmentDownloadFailure> = Effect.uninterruptibleMask(
        (restore) => {
            if (this.#interrupted) return Effect.interrupt.pipe(Effect.ensuring(this.closeEffect))
            if (this.#failure) return Effect.fail(this.#failure).pipe(Effect.ensuring(this.closeEffect))
            if (this.#closed || this.#ended) return Effect.succeed(undefined)
            if (this.#reading) return Effect.fail(new AttachmentDownloadError({ reason: "busy" }))
            const reader = this.#reader
            if (!reader) {
                this.#ended = true
                return this.closeEffect.pipe(Effect.as(undefined))
            }
            this.#reading = true
            return restore(
                Effect.tryPromise({
                    try: async () => {
                        const value = await reader.read()
                        if (this.#interrupted)
                            throw new AttachmentDownloadError({
                                reason: "network",
                                status: this.#response?.status ?? null,
                            })
                        if (this.#failure) throw this.#failure
                        if (value.done) {
                            this.#ended = true
                            return undefined
                        }
                        if (!(value.value instanceof Uint8Array) || !(value.value.buffer instanceof ArrayBuffer))
                            throw new AttachmentDownloadError({
                                reason: "response",
                                status: this.#response?.status ?? null,
                            })
                        this.#total += value.value.byteLength
                        if (!Number.isSafeInteger(this.#total) || this.#total > this.options.maxBytes)
                            throw new AttachmentDownloadError({
                                reason: "tooLarge",
                                status: this.#response?.status ?? null,
                            })
                        return value.value
                    },
                    catch: (error) =>
                        this.#failure ??
                        (error instanceof AttachmentDownloadError
                            ? error
                            : new AttachmentDownloadError({
                                  reason: "network",
                                  status: this.#response?.status ?? null,
                                  cause: new TransportError(error),
                              })),
                }).pipe(
                    Effect.catchIf(
                        () => this.#interrupted,
                        () => Effect.interrupt,
                    ),
                    Effect.catchIf(
                        () => this.#failure !== undefined,
                        () => Effect.fail(this.#failure!),
                    ),
                ),
            ).pipe(
                Effect.ensuring(
                    Effect.sync(() => {
                        this.#reading = false
                    }),
                ),
                Effect.flatMap((value) =>
                    value === undefined ? this.closeEffect.pipe(Effect.as(undefined)) : Effect.succeed(value),
                ),
                Effect.onExit((exit) => (Exit.isFailure(exit) ? this.closeEffect : Effect.void)),
            )
        },
    )
}

const transformFormats = new Set<string>(["webp", "png", "jpeg", "jpg", "avif", "gif"])
const transformQualities = new Set<string>(Object.values(AssetQualities))
const maxTransformDimension = 8_192

interface DownloadTransforms {
    readonly width?: number
    readonly height?: number
    readonly format?: AttachmentTransformFormat
    readonly quality?: AssetQuality
    readonly animated?: boolean
    readonly download?: boolean
    readonly effort?: number
}

function downloadTransformParams(
    options: Record<string, unknown>,
    invalid: (path: string, constraint: InputValidationConstraint, explanation: string) => AttachmentDownloadError,
): DownloadTransforms | AttachmentDownloadError {
    const width = options.width
    if (
        width !== undefined &&
        (typeof width !== "number" || !Number.isInteger(width) || width < 1 || width > maxTransformDimension)
    )
        return invalid(
            "options.width",
            "range",
            `Attachment width must be an integer from 1 through ${maxTransformDimension}`,
        )
    const height = options.height
    if (
        height !== undefined &&
        (typeof height !== "number" || !Number.isInteger(height) || height < 1 || height > maxTransformDimension)
    )
        return invalid(
            "options.height",
            "range",
            `Attachment height must be an integer from 1 through ${maxTransformDimension}`,
        )
    const format = options.format
    if (format !== undefined && (typeof format !== "string" || !transformFormats.has(format)))
        return invalid(
            "options.format",
            "allowedValue",
            "Attachment format must be one of webp, png, jpeg, jpg, avif or gif",
        )
    const quality = options.quality
    if (quality !== undefined && (typeof quality !== "string" || !transformQualities.has(quality)))
        return invalid(
            "options.quality",
            "allowedValue",
            "Attachment quality must be one of low, high, lossless or auto",
        )
    const animated = options.animated
    if (animated !== undefined && typeof animated !== "boolean")
        return invalid("options.animated", "type", 'The option "animated" must be a boolean')
    const download = options.download
    if (download !== undefined && typeof download !== "boolean")
        return invalid("options.download", "type", 'The option "download" must be a boolean')
    const effort = options.effort
    if (effort !== undefined && (typeof effort !== "number" || !Number.isInteger(effort) || effort < 0 || effort > 9))
        return invalid("options.effort", "range", "Attachment effort must be an integer from 0 through 9")
    return {
        ...(width === undefined ? {} : { width }),
        ...(height === undefined ? {} : { height }),
        ...(format === undefined ? {} : { format: format as AttachmentTransformFormat }),
        ...(quality === undefined ? {} : { quality: quality as AssetQuality }),
        ...(animated === undefined ? {} : { animated }),
        ...(download === undefined ? {} : { download }),
        ...(effort === undefined ? {} : { effort }),
    }
}

function applyDownloadTransforms(rawUrl: string, transforms: DownloadTransforms): string {
    if (
        transforms.width === undefined &&
        transforms.height === undefined &&
        transforms.format === undefined &&
        transforms.quality === undefined &&
        transforms.animated === undefined &&
        transforms.download === undefined &&
        transforms.effort === undefined
    )
        return rawUrl
    const url = new URL(rawUrl)
    if (transforms.width !== undefined) url.searchParams.set("width", String(transforms.width))
    if (transforms.height !== undefined) url.searchParams.set("height", String(transforms.height))
    if (transforms.format !== undefined) url.searchParams.set("format", transforms.format)
    if (transforms.quality !== undefined) url.searchParams.set("quality", transforms.quality)
    if (transforms.animated !== undefined) url.searchParams.set("animated", String(transforms.animated))
    if (transforms.download !== undefined) url.searchParams.set("download", String(transforms.download))
    if (transforms.effort !== undefined) url.searchParams.set("effort", String(transforms.effort))
    return url.toString()
}

function downloadInput(
    attachment: Attachment,
    options: AttachmentDownloadOptions | undefined,
    streamed: boolean,
    defaultTimeoutMs: number,
) {
    const invalid = (path: string, constraint: InputValidationConstraint, explanation: string) =>
        new AttachmentDownloadError({
            reason: "input",
            inputValidation: inputValidationFailure(path, constraint, explanation).detail,
        })
    if (!record(options)) return invalid("options", "type", "Attachment download options must be an object")
    const maxBytes = options.maxBytes
    const refreshOnExpiry = options.refreshOnExpiry
    const attachmentUrl = attachment?.url
    const expired = attachment?.expired === true
    // Buffered default calls validate cancellation at their operation adapter, while a stream owns its idle signal
    const validated = validateRequestOptions(options, {
        keys: [
            "maxBytes",
            "timeoutMs",
            "signal",
            "refreshOnExpiry",
            "width",
            "height",
            "format",
            "quality",
            "animated",
            "download",
            "effort",
        ],
        required: true,
        defaultTimeoutMs,
        validateSignal: streamed,
        label: "the attachment download options",
        objectMessage: "Attachment download options must be an object",
        signalMessage: "Attachment signal must be AbortSignal-compatible",
        timeoutMessage: "Attachment timeoutMs must be an integer from 1 through 2,147,483,647 ms",
    })
    if (validated instanceof InputValidationFailure) {
        // Preserve reporting options.maxBytes before options.timeoutMs when both are invalid
        if (
            validated.detail.path === "options.timeoutMs" &&
            (typeof maxBytes !== "number" || !Number.isSafeInteger(maxBytes) || maxBytes <= 0)
        )
            return invalid("options.maxBytes", "range", "Attachment maxBytes must be a positive safe integer")
        return new AttachmentDownloadError({ reason: "input", inputValidation: validated.detail })
    }
    // Fluxer decides how large an attachment may be, per instance, bot and person, so the caller's limit is the only one
    if (typeof maxBytes !== "number" || !Number.isSafeInteger(maxBytes) || maxBytes <= 0)
        return invalid("options.maxBytes", "range", "Attachment maxBytes must be a positive safe integer")
    if (refreshOnExpiry !== undefined && typeof refreshOnExpiry !== "boolean")
        return invalid("options.refreshOnExpiry", "type", 'The option "refreshOnExpiry" must be a boolean')
    const transforms = downloadTransformParams(options, invalid)
    if (transforms instanceof AttachmentDownloadError) return transforms
    return {
        maxBytes,
        timeout: validated.timeoutMs!,
        attachmentUrl,
        refreshOnExpiry: refreshOnExpiry === true,
        expired,
        transforms,
    }
}

/** Fluxer's API-proxied attachment route shape, supporting multi-segment filenames */
const apiVersionPrefix = /^\/v[0-9]+(?=\/)/u
const apiAttachmentPath = /^\/channels\/([0-9]{1,20})\/attachments\/([0-9]{1,20})\/(.+)$/u
const encodedSeparator = /%(?:2e|2f|5c)/iu

interface TrustedDownloadTarget {
    readonly url: string
    /** True only when the URL matches the attachment route of apiPublic or apiClient and should receive the bot token */
    readonly authenticated: boolean
}

function sameTrustedBase(url: URL, base: URL, allowInsecure: boolean): boolean {
    return (
        (base.protocol === "https:" || (allowInsecure && base.protocol === "http:")) &&
        base.username === "" &&
        base.password === "" &&
        url.protocol === base.protocol &&
        url.origin === base.origin &&
        url.username === "" &&
        url.password === "" &&
        url.hash === ""
    )
}

function safeApiAttachmentFilename(raw: string): boolean {
    const segments = raw.split("/")
    return segments.every((segment) => {
        if (segment.length === 0 || encodedSeparator.test(segment)) return false
        try {
            const decoded = decodeURIComponent(segment)
            return (
                decoded.length > 0 &&
                decoded !== "." &&
                decoded !== ".." &&
                !decoded.includes("/") &&
                !decoded.includes("\\") &&
                !decoded.includes("\0")
            )
        } catch {
            // allow-silent: Malformed percent-encoding in an attachment filename is rejected as untrusted
            return false
        }
    })
}

function rawPathHasUnsafeSegment(rawUrl: string): boolean {
    const schemeMatch = /^https?:\/\//iu.exec(rawUrl)
    if (schemeMatch === null) return true
    const pathStart = rawUrl.indexOf("/", schemeMatch[0].length)
    if (pathStart === -1) return false
    const rawPath = rawUrl.slice(pathStart).split(/[?#]/, 1)[0] ?? ""
    return rawPath.includes("\\") || rawPath.split("/").some((segment) => segment === "." || segment === "..")
}

/** Whether a URL is the attachment route under one of the instance's API bases */
function matchesApiAttachment(raw: string, url: URL, base: string, allowInsecure: boolean): boolean {
    const apiBase = new URL(base)
    const apiBasePath = apiBase.pathname === "/" ? "" : apiBase.pathname.replace(/\/$/, "")
    if (
        rawPathHasUnsafeSegment(raw) ||
        !sameTrustedBase(url, apiBase, allowInsecure) ||
        !url.pathname.startsWith(`${apiBasePath}/`)
    )
        return false
    const match = apiAttachmentPath.exec(url.pathname.slice(apiBasePath.length).replace(apiVersionPrefix, ""))
    return match !== null && safeApiAttachmentFilename(match[3]!)
}

/**
 * The verified target of an attachment URL. Fluxer builds API-proxied attachment URLs from its client API base
 * (apiAttachmentBase in fluxer_api/src/api/attachment/AttachmentPublicUrl.ts at dceea4e2), which an operator can host at
 * another address than the public one. Both come from the discovery document that already names where the bot token goes
 */
function attachmentDownloadTarget(
    value: unknown,
    instance: InstanceEndpointContext,
): TrustedDownloadTarget | undefined {
    if (typeof value !== "string" || value.length < 1 || value.length > maximumUrlLength) return undefined
    try {
        const url = new URL(value)
        const mediaBase = new URL(instance.media)
        const mediaPrefix = `${mediaBase.pathname === "/" ? "" : mediaBase.pathname.replace(/\/$/, "")}/attachments/`
        if (sameTrustedBase(url, mediaBase, instance.allowInsecure) && url.pathname.startsWith(mediaPrefix)) {
            return { url: url.toString(), authenticated: false }
        }
        for (const base of [instance.apiPublic, instance.apiClient])
            if (base !== undefined && matchesApiAttachment(value, url, base, instance.allowInsecure))
                return { url: url.toString(), authenticated: true }
        return undefined
    } catch {
        // allow-silent: An unparsable URL is not an instance attachment URL
        return undefined
    }
}

function downloadHeaders(
    target: TrustedDownloadTarget,
    token: Redacted.Redacted<string>,
): Readonly<Record<string, string>> | undefined {
    return target.authenticated ? { Authorization: `Bot ${Redacted.value(token)}` } : undefined
}

/** The owner's resolved instance, discovering it through a media slot on first use */
function mediaInstance<M extends MessageCore>(runtime: RestRuntime<M>) {
    return Effect.gen(function* () {
        const resolved = runtime.instance
        const instance =
            resolved ??
            (yield* runtime.admission
                .withSlot({ route: "media:discovery", bytes: 0, rateLimited: false, media: true }, () =>
                    runtime.resolveInstance(),
                )
                .pipe(
                    mapFailureCause(discoveryFailures, (error) =>
                        error instanceof ClientClosedError
                            ? error
                            : error instanceof RestFailure
                              ? new AttachmentDownloadError({
                                    reason: error.reason === "busy" ? "busy" : "network",
                                    status: error.status,
                                    ...(error.reason === "busy" ? {} : { cause: new TransportError(error) }),
                                })
                              : new AttachmentDownloadError({
                                    reason: "network",
                                    status: error instanceof ConnectionError ? error.status : null,
                                    cause: new TransportError(error),
                                }),
                    ),
                ))
        if (!resolved) runtime.instance = instance
        return instance
    })
}

/** Run work inside a media download slot without an interruptible gap between slot handoff and release registration */
function withMediaSlot<M extends MessageCore, A, E, R>(
    runtime: RestRuntime<M>,
    use: (release: AdmissionRelease) => Effect.Effect<A, E, R>,
    shouldRelease?: (exit: Exit.Exit<A, E>) => boolean,
): Effect.Effect<A, E | AttachmentDownloadFailure, R> {
    return runtime.admission.withSlot({ route: "media:download", bytes: 0, rateLimited: false, media: true }, use, {
        mapAcquireFailure: (error): AttachmentDownloadFailure =>
            error instanceof ClientClosedError
                ? error
                : new AttachmentDownloadError({
                      reason: error.reason === "busy" ? "busy" : "network",
                      status: error.status,
                  }),
        ...(shouldRelease === undefined ? {} : { shouldRelease }),
    })
}

const isExpiryStatus = (status: number | null): boolean => status === 401 || status === 403 || status === 404

const isRetryableExpiryFailure = (error: AttachmentDownloadFailure): error is AttachmentDownloadError =>
    error instanceof AttachmentDownloadError && error.reason === "response" && isExpiryStatus(error.status)

/**
 * Refresh a single trusted attachment URL through the bot REST pool within the remaining deadline, then revalidate the
 * refreshed URL against this instance's trusted attachment rules before any download retry
 */
function refreshAttachmentTarget<M extends MessageCore>(
    runtime: RestRuntime<M>,
    token: Redacted.Redacted<string>,
    currentTarget: TrustedDownloadTarget,
    instance: InstanceEndpointContext,
    deadline: number,
): Effect.Effect<TrustedDownloadTarget, AttachmentDownloadFailure> {
    return Effect.gen(function* () {
        const remainingMs = Math.floor(deadline - runtime.logical.now())
        if (remainingMs <= 0) return yield* Effect.fail(new AttachmentDownloadError({ reason: "timeout" }))
        const built = buildRefreshAttachmentUrlsRequest([currentTarget.url])
        if (built instanceof RestFailure) return yield* Effect.fail(new AttachmentDownloadError({ reason: "response" }))
        const refreshed = yield* executeRestRequest({
            runtime,
            uploadMaxBytes: 0,
            token,
            request: built.request,
            options: { timeoutMs: remainingMs },
            optionKeys: operationOptionKeys,
            stringifyPayload: (payload) => JSON.stringify(payload),
        }).pipe(
            mapFailureCause(restFailures, (error): AttachmentDownloadFailure => {
                if (error instanceof ClientClosedError) return error
                if (error.reason === "timeout") return new AttachmentDownloadError({ reason: "timeout" })
                if (error.reason === "busy")
                    return new AttachmentDownloadError({ reason: "busy", status: error.status })
                if (error.reason === "network")
                    return new AttachmentDownloadError({
                        reason: "network",
                        status: error.status,
                        ...(error.cause === undefined ? {} : { cause: error.cause }),
                    })
                const publicCause = operationFailure(error, AttachmentRefreshError, "attachments.refreshUrls")
                return new AttachmentDownloadError({
                    reason: "response",
                    status: error.status,
                    cause: publicCause,
                })
            }),
        )
        const nextUrl = refreshed[0]?.refreshed
        const nextTarget = attachmentDownloadTarget(nextUrl, instance)
        if (!nextTarget) return yield* Effect.fail(new AttachmentDownloadError({ reason: "untrustedUrl" }))
        return nextTarget
    })
}

/** Open a streamed download that holds its media slot until the reader ends, fails or is released */
export function openAttachmentStream<M extends MessageCore>(
    runtime: RestRuntime<M>,
    token: Redacted.Redacted<string>,
    attachment: Attachment,
    options?: AttachmentDownloadOptions,
    scope?: Scope.Scope,
): Effect.Effect<AttachmentDownloadSource, AttachmentDownloadFailure> {
    // Only reading the caller attachment and options is marked, so a throw there is an application fault
    return suspendMarked((): Effect.Effect<AttachmentDownloadSource, AttachmentDownloadFailure> => {
        if (runtime.closed) return Effect.fail(new ClientClosedError())
        const input = readCaller(() => downloadInput(attachment, options, true, runtime.settings.defaultTimeoutMs))
        if (input instanceof AttachmentDownloadError) return Effect.fail(input)
        const { maxBytes, timeout, attachmentUrl, refreshOnExpiry, expired, transforms } = input
        return Effect.uninterruptibleMask((restore) => {
            if (runtime.closed) return Effect.fail(new ClientClosedError())
            const operation = Deferred.makeUnsafe<void>()
            runtime.operations.add(operation)
            let completed = false
            const complete = () => {
                if (completed) return
                completed = true
                runtime.operations.delete(operation)
                Deferred.doneUnsafe(operation, Effect.void)
            }
            let committed: AttachmentDownloadSource | undefined
            const deadline = runtime.logical.now() + timeout
            const openWithSlot = (target: TrustedDownloadTarget) => {
                let attemptSource: AttachmentDownloadSource | undefined
                return withMediaSlot(
                    runtime,
                    (release) => {
                        if (runtime.closed) return Effect.fail(new ClientClosedError())
                        const controller = new AbortController()
                        runtime.controllers.add(controller)
                        const created = new AttachmentDownloadSource({
                            controller,
                            maxBytes,
                            deadline,
                            logical: runtime.logical,
                            release,
                            onClose: () => {
                                runtime.controllers.delete(controller)
                                runtime.downloads.delete(created)
                                if (committed === created) complete()
                            },
                            onDefect: (defect) => runtime.unobservedDownloadDefects.add(defect),
                            onDefectObserved: (defect) => runtime.unobservedDownloadDefects.remove(defect),
                            http: runtime.http,
                        })
                        attemptSource = created
                        runtime.downloads.add(created)
                        return Effect.gen(function* () {
                            const response = yield* Effect.tryPromise({
                                try: () =>
                                    created.open(
                                        applyDownloadTransforms(target.url, transforms),
                                        downloadHeaders(target, token),
                                    ),
                                // Shutdown fails the source with ClientClosedError, and timeout fails it with AttachmentDownloadError
                                catch: (error) =>
                                    created.failure ??
                                    (error instanceof AttachmentDownloadError || error instanceof ClientClosedError
                                        ? error
                                        : new AttachmentDownloadError({
                                              reason: "network",
                                              cause: new TransportError(error),
                                          })),
                            }).pipe(
                                Effect.catchIf(
                                    () => created.interrupted,
                                    () => Effect.interrupt,
                                ),
                            )
                            if (created.interrupted) return yield* Effect.interrupt
                            if (created.failure) return yield* Effect.fail(created.failure)
                            try {
                                created.accept(response, response.ok)
                            } catch (error) {
                                if (created.interrupted) return yield* Effect.interrupt
                                if (created.failure) return yield* Effect.fail(created.failure)
                                return yield* Effect.fail(
                                    error instanceof AttachmentDownloadError || error instanceof ClientClosedError
                                        ? error
                                        : new AttachmentDownloadError({ reason: "network", status: response.status }),
                                )
                            }
                            if (created.interrupted) return yield* Effect.interrupt
                            if (created.failure) return yield* Effect.fail(created.failure)
                            if (controller.signal.aborted)
                                return yield* Effect.fail(
                                    runtime.closed
                                        ? new ClientClosedError()
                                        : controller.signal.reason instanceof AttachmentDownloadError ||
                                            controller.signal.reason instanceof ClientClosedError
                                          ? controller.signal.reason
                                          : new AttachmentDownloadError({
                                                reason: "network",
                                                status: response.status,
                                                cause: new TransportError(controller.signal.reason),
                                            }),
                                )
                            if (!response.ok)
                                return yield* Effect.fail(
                                    new AttachmentDownloadError({ reason: "response", status: response.status }),
                                )
                            return created
                        })
                    },
                    (exit) => Exit.isFailure(exit) && !attemptSource,
                ).pipe(
                    Effect.onExit((exit) =>
                        Exit.isFailure(exit) && attemptSource !== undefined ? attemptSource.closeEffect : Effect.void,
                    ),
                )
            }
            return restore(
                Effect.gen(function* () {
                    const instance = yield* mediaInstance(runtime)
                    const initial = attachmentDownloadTarget(attachmentUrl, instance)
                    if (!initial) return yield* Effect.fail(new AttachmentDownloadError({ reason: "untrustedUrl" }))
                    let target = initial
                    let refreshed = false
                    if (refreshOnExpiry && expired) {
                        target = yield* refreshAttachmentTarget(runtime, token, target, instance, deadline)
                        refreshed = true
                    }
                    if (!refreshOnExpiry || refreshed) return yield* openWithSlot(target)
                    return yield* openWithSlot(target).pipe(
                        Effect.catchIf(isRetryableExpiryFailure, () =>
                            refreshAttachmentTarget(runtime, token, target, instance, deadline).pipe(
                                Effect.flatMap((refreshedTarget) => openWithSlot(refreshedTarget)),
                            ),
                        ),
                    )
                }).pipe(
                    withDeadline(timeout, () => new AttachmentDownloadError({ reason: "timeout" })),
                    Effect.provideService(Clock.Clock, runtime.logical.clock),
                ),
            ).pipe(
                // Register scope cleanup while uninterruptible before returning so cancellation cannot strand an open stream
                Effect.flatMap((opened) => {
                    committed = opened
                    if (opened.closed) complete()
                    return scope === undefined
                        ? Effect.succeed(opened)
                        : Scope.addFinalizer(scope, opened.closeEffect).pipe(Effect.as(opened))
                }),
                Effect.onExit((exit) => (Exit.isFailure(exit) ? Effect.sync(complete) : Effect.void)),
            )
        })
    })
}

/** Download a whole attachment into memory within its byte limit and deadline */
export function downloadAttachment<M extends MessageCore>(
    runtime: RestRuntime<M>,
    token: Redacted.Redacted<string>,
    attachment: Attachment,
    options?: AttachmentDownloadOptions,
): Effect.Effect<Uint8Array, AttachmentDownloadFailure> {
    // Only reading the caller attachment and options is marked, so a throw there is an application fault
    return suspendMarked((): Effect.Effect<Uint8Array, AttachmentDownloadFailure> => {
        if (runtime.closed) return Effect.fail(new ClientClosedError())
        const input = readCaller(() => downloadInput(attachment, options, false, runtime.settings.defaultTimeoutMs))
        if (input instanceof AttachmentDownloadError) return Effect.fail(input)
        const { maxBytes, timeout, attachmentUrl, refreshOnExpiry, expired, transforms } = input
        return Effect.uninterruptibleMask((restore) => {
            if (runtime.closed) return Effect.fail(new ClientClosedError())
            const operation = Deferred.makeUnsafe<void>()
            runtime.operations.add(operation)
            const deadline = runtime.logical.now() + timeout
            const fetchOnce = (target: TrustedDownloadTarget) =>
                withMediaSlot(runtime, () => {
                    if (runtime.closed) return Effect.fail(new ClientClosedError())
                    const controller = new AbortController()
                    let response: Response | undefined
                    const readState: ReaderState = { reader: undefined, done: false }
                    let settled = Promise.resolve()
                    const cancel = async (action: () => void | PromiseLike<void>) => {
                        try {
                            await action()
                        } catch (error) {
                            // Fetch can return this controller's exact abort reason while closing its own body
                            if (!(controller.signal.aborted && error === controller.signal.reason)) throw error
                        }
                    }
                    const closeBody = async () => {
                        if (readState.reader) {
                            const current = readState.reader
                            readState.reader = undefined
                            await completeCleanup([
                                ...(!readState.done ? [() => cancel(() => current.cancel())] : []),
                                () => current.releaseLock(),
                            ])
                        } else if (response && !response.bodyUsed) {
                            const body = response.body
                            if (body) await cancel(() => body.cancel())
                        }
                    }
                    const headers = downloadHeaders(target, token)
                    return Effect.uninterruptibleMask((restoreFetch) => {
                        if (runtime.closed) return Effect.fail(new ClientClosedError())
                        runtime.controllers.add(controller)
                        return restoreFetch(
                            Effect.tryPromise({
                                try: () => {
                                    const work = (async () => {
                                        response = await runtime.http(applyDownloadTransforms(target.url, transforms), {
                                            method: "GET",
                                            ...(headers ? { headers } : {}),
                                            redirect: "error",
                                            signal: controller.signal,
                                        })
                                        if (controller.signal.aborted) {
                                            throw controller.signal.reason ?? new Error("Attachment download aborted")
                                        }
                                        if (!response.ok)
                                            throw new AttachmentDownloadError({
                                                reason: "response",
                                                status: response.status,
                                            })
                                        const declared = response.headers.get("content-length")
                                        if (declared !== null) {
                                            if (!/^\d+$/.test(declared))
                                                throw new AttachmentDownloadError({
                                                    reason: "response",
                                                    status: response.status,
                                                })
                                            if (Number(declared) > maxBytes)
                                                throw new AttachmentDownloadError({
                                                    reason: "tooLarge",
                                                    status: response.status,
                                                })
                                        }
                                        const read = await readBoundedBytes(response, {
                                            maxBytes,
                                            state: readState,
                                            validateChunk: (chunk) =>
                                                chunk instanceof Uint8Array && chunk.buffer instanceof ArrayBuffer,
                                        })
                                        if (read.kind === "missing") {
                                            readState.done = true
                                            return new Uint8Array()
                                        }
                                        if (read.kind === "tooLarge")
                                            throw new AttachmentDownloadError({
                                                reason: "tooLarge",
                                                status: response.status,
                                            })
                                        if (read.kind !== "ok")
                                            throw new AttachmentDownloadError({
                                                reason: "response",
                                                status: response.status,
                                            })
                                        return read.bytes
                                    })()
                                    // allow-silent: The work promise itself is returned and its rejection observed by the caller, so this only records settlement
                                    settled = work.then(
                                        () => undefined,
                                        () => undefined,
                                    )
                                    return work
                                },
                                // Shutdown aborts the request, which is the client's closure rather than a network failure
                                catch: (error) =>
                                    runtime.closed
                                        ? new ClientClosedError()
                                        : error instanceof AttachmentDownloadError
                                          ? error
                                          : new AttachmentDownloadError({
                                                reason: "network",
                                                status: response?.status ?? null,
                                                cause: new TransportError(error),
                                            }),
                            }),
                        ).pipe(
                            Effect.ensuring(
                                Effect.promise(async () => {
                                    await completeCleanup([
                                        () => controller.abort(),
                                        () => closeBody(),
                                        () => settled,
                                        () => closeBody(),
                                        () => {
                                            runtime.controllers.delete(controller)
                                        },
                                    ])
                                }),
                            ),
                        )
                    })
                })
            return restore(
                Effect.gen(function* () {
                    const instance = yield* mediaInstance(runtime)
                    const initial = attachmentDownloadTarget(attachmentUrl, instance)
                    if (!initial) return yield* Effect.fail(new AttachmentDownloadError({ reason: "untrustedUrl" }))
                    let target = initial
                    let refreshed = false
                    if (refreshOnExpiry && expired) {
                        target = yield* refreshAttachmentTarget(runtime, token, target, instance, deadline)
                        refreshed = true
                    }
                    if (!refreshOnExpiry || refreshed) return yield* fetchOnce(target)
                    return yield* fetchOnce(target).pipe(
                        Effect.catchIf(isRetryableExpiryFailure, () =>
                            refreshAttachmentTarget(runtime, token, target, instance, deadline).pipe(
                                Effect.flatMap((refreshedTarget) => fetchOnce(refreshedTarget)),
                            ),
                        ),
                    )
                }).pipe(
                    withDeadline(timeout, () => new AttachmentDownloadError({ reason: "timeout" })),
                    Effect.provideService(Clock.Clock, runtime.logical.clock),
                ),
            ).pipe(
                Effect.ensuring(
                    Effect.sync(() => {
                        runtime.operations.delete(operation)
                        Deferred.doneUnsafe(operation, Effect.void)
                    }),
                ),
            )
        })
    })
}
