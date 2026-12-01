/**
 * Attachment downloads: Buffered downloads and one-shot streamed readers over the selected instance's media and
 * API-proxied attachment URLs.
 * Invariant: Downloads accept only the selected instance's media attachment URLs or its API attachment URLs under
 * apiPublic, enforce the caller's output limit and deadline, attach the bot Authorization header only to verified
 * apiPublic attachment URLs (never to media URLs, external URLs or redirects), reject redirects, and hold one media
 * slot until end of stream, cancellation or release.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Redacted from "effect/Redacted"
import type { Attachment, AttachmentDownloadFailure, AttachmentDownloadOptions } from "#sdk/attachments"
import { AttachmentDownloadError } from "#sdk/attachments"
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
import { discoveryFailures, RestFailure, restFailures } from "./classify.js"
import type { RestRuntime } from "./owner.js"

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
    const attachmentUrl = attachment?.url
    // Buffered default calls validate cancellation at their operation adapter, while a stream owns its idle signal
    const validated = validateRequestOptions(options, {
        keys: ["maxBytes", "timeoutMs", "signal"],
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
    return { maxBytes, timeout: validated.timeoutMs!, attachmentUrl }
}

/** Fluxer's API-proxied attachment route shape, matching AttachmentPublicUrl.ts at 66cede64 */
const apiVersionPrefix = /^\/v[0-9]+(?=\/)/u
const apiAttachmentPath = /^\/channels\/([0-9]{1,20})\/attachments\/([0-9]{1,20})\/([^/]+)$/u
const encodedSeparator = /%(?:2e|2f|5c)/iu

interface TrustedDownloadTarget {
    readonly url: string
    /** True only when the URL matches apiPublic's attachment route and should receive the bot token */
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
    if (encodedSeparator.test(raw)) return false
    try {
        const decoded = decodeURIComponent(raw)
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
}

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
        const apiBase = new URL(instance.apiPublic)
        const apiBasePath = apiBase.pathname === "/" ? "" : apiBase.pathname.replace(/\/$/, "")
        if (sameTrustedBase(url, apiBase, instance.allowInsecure) && url.pathname.startsWith(`${apiBasePath}/`)) {
            const remainder = url.pathname.slice(apiBasePath.length).replace(apiVersionPrefix, "")
            const match = apiAttachmentPath.exec(remainder)
            if (match && safeApiAttachmentFilename(match[3]!)) {
                return { url: url.toString(), authenticated: true }
            }
        }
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
            (yield* Effect.acquireUseRelease(
                Effect.interruptible(
                    runtime.admission.acquire({ route: "media:discovery", bytes: 0, rateLimited: false, media: true }),
                ),
                () => runtime.resolveInstance(),
                (release) => Effect.sync(release),
            ).pipe(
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

/** Wait for a media download slot. Media has its own slots so lazy upload sources cannot exhaust their own GETs */
function mediaSlot<M extends MessageCore>(runtime: RestRuntime<M>) {
    return runtime.admission
        .acquire({ route: "media:download", bytes: 0, rateLimited: false, media: true })
        .pipe(Effect.interruptible)
        .pipe(
            mapFailureCause(restFailures, (error) =>
                error instanceof ClientClosedError
                    ? error
                    : error instanceof RestFailure
                      ? new AttachmentDownloadError({
                            reason: error.reason === "busy" ? "busy" : "network",
                            status: error.status,
                        })
                      : new AttachmentDownloadError({ reason: "network" }),
            ),
        )
}

/** Open a streamed download that holds its media slot until the reader ends, fails or is released */
export function openAttachmentStream<M extends MessageCore>(
    runtime: RestRuntime<M>,
    token: Redacted.Redacted<string>,
    attachment: Attachment,
    options?: AttachmentDownloadOptions,
): Effect.Effect<AttachmentDownloadSource, AttachmentDownloadFailure> {
    // Only reading the caller attachment and options is marked, so a throw there is an application fault
    return suspendMarked((): Effect.Effect<AttachmentDownloadSource, AttachmentDownloadFailure> => {
        if (runtime.closed) return Effect.fail(new ClientClosedError())
        const input = readCaller(() => downloadInput(attachment, options, true, runtime.settings.defaultTimeoutMs))
        if (input instanceof AttachmentDownloadError) return Effect.fail(input)
        const { maxBytes, timeout, attachmentUrl } = input
        return Effect.uninterruptibleMask((restore) => {
            if (runtime.closed) return Effect.fail(new ClientClosedError())
            const operation = Deferred.makeUnsafe<void>()
            runtime.operations.add(operation)
            const complete = () => {
                runtime.operations.delete(operation)
                Deferred.doneUnsafe(operation, Effect.void)
            }
            let source: AttachmentDownloadSource | undefined
            const deadline = runtime.logical.now() + timeout
            const openWithSlot = (target: TrustedDownloadTarget) =>
                Effect.acquireUseRelease(
                    mediaSlot(runtime),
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
                                complete()
                            },
                            onDefect: (defect) => runtime.unobservedDownloadDefects.add(defect),
                            onDefectObserved: (defect) => runtime.unobservedDownloadDefects.remove(defect),
                            http: runtime.http,
                        })
                        source = created
                        runtime.downloads.add(created)
                        return Effect.gen(function* () {
                            const response = yield* Effect.tryPromise({
                                try: () => created.open(target.url, downloadHeaders(target, token)),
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
                    (release, exit) => (Exit.isFailure(exit) && !source ? Effect.sync(release) : Effect.void),
                )
            return restore(
                Effect.gen(function* () {
                    const instance = yield* mediaInstance(runtime)
                    const target = attachmentDownloadTarget(attachmentUrl, instance)
                    if (!target) return yield* Effect.fail(new AttachmentDownloadError({ reason: "untrustedUrl" }))
                    return yield* openWithSlot(target)
                }).pipe(
                    withDeadline(timeout, () => new AttachmentDownloadError({ reason: "timeout" })),
                    Effect.provideService(Clock.Clock, runtime.logical.clock),
                ),
            ).pipe(
                Effect.onExit((exit) =>
                    Exit.isFailure(exit) ? (source ? source.closeEffect : Effect.sync(complete)) : Effect.void,
                ),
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
        const { maxBytes, timeout, attachmentUrl } = input
        return Effect.uninterruptibleMask((restore) => {
            if (runtime.closed) return Effect.fail(new ClientClosedError())
            const operation = Deferred.makeUnsafe<void>()
            runtime.operations.add(operation)
            return restore(
                Effect.gen(function* () {
                    const instance = yield* mediaInstance(runtime)
                    const target = attachmentDownloadTarget(attachmentUrl, instance)
                    if (!target) return yield* Effect.fail(new AttachmentDownloadError({ reason: "untrustedUrl" }))
                    return yield* Effect.acquireUseRelease(
                        mediaSlot(runtime),
                        () => {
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
                                                response = await runtime.http(target.url, {
                                                    method: "GET",
                                                    ...(headers ? { headers } : {}),
                                                    redirect: "error",
                                                    signal: controller.signal,
                                                })
                                                if (controller.signal.aborted) {
                                                    throw (
                                                        controller.signal.reason ??
                                                        new Error("Attachment download aborted")
                                                    )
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
                                                        chunk instanceof Uint8Array &&
                                                        chunk.buffer instanceof ArrayBuffer,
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
                        },
                        (release) => Effect.sync(release),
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
