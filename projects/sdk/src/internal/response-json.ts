/**
 * Bounded HTTP response body reading (bytes, UTF-8 text and JSON) and reader cleanup.
 * Invariant: Decoded body bytes are bounded while streaming before buffering or parsing, and owned reader cancellation
 * and lock release are always awaited without hiding cleanup failures.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import { attemptRecord } from "./attempt-record.js"
import { TransportError } from "./effect-failures.js"

/** Default maximum JSON response body size (16 MiB) */
export const defaultResponseJsonMaxBytes = 16_777_216

/** Bounded response reading completed or aborted, but releasing its owned reader failed */
export class ResponseJsonCleanupError extends Error {
    constructor(
        readonly cause: unknown,
        readonly status: number,
    ) {
        super("JSON response cleanup failed", { cause })
        this.name = "ResponseJsonCleanupError"
    }
}

/** Caller-owned reader state for operations whose Effect finalizer releases the reader on interruption */
export interface ReaderState {
    reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    done: boolean
}

/** Options shared by bounded streaming response readers */
export interface ReadBoundedOptions {
    /** Maximum byte count accepted from the response body */
    readonly maxBytes: number
    /** Optional abort signal. Aborting stops a pending read immediately */
    readonly signal?: AbortSignal | undefined
    /** Optional per-read ceiling in milliseconds. Racing stops the read and leaves state.done false for cancellation */
    readonly timeoutMs?: number | undefined
    /** External reader state when the caller owns cancellation and release in an outer finalizer */
    readonly state?: ReaderState | undefined
    /** When true, ignore reader cleanup errors instead of throwing ResponseJsonCleanupError */
    readonly ignoreCleanupErrors?: boolean | undefined
    /** AggregateError message when multiple reader cleanup steps fail */
    readonly cleanupMessage?: string | undefined
}

/** Options for readBoundedBytes */
export interface ReadBoundedBytesOptions extends ReadBoundedOptions {
    /** When true, return the first maxBytes bytes with truncated: true instead of failing with tooLarge */
    readonly truncate?: boolean | undefined
    /** Optional chunk type validator, returning false to stop reading with invalidChunk */
    readonly validateChunk?: ((chunk: unknown) => boolean) | undefined
}

/** Options for readBoundedText and readBoundedJson */
export interface ReadBoundedTextOptions extends ReadBoundedOptions {
    /** Reject invalid UTF-8 sequences when true (default true) */
    readonly fatal?: boolean | undefined
    /** When true, return the first maxBytes bytes decoded as text with truncated: true instead of tooLarge */
    readonly truncate?: boolean | undefined
}

/** Outcome of readBoundedBytes */
export type BoundedBytesResult =
    | { readonly kind: "ok"; readonly bytes: Uint8Array; readonly truncated: boolean }
    | { readonly kind: "missing" }
    | { readonly kind: "tooLarge" }
    | { readonly kind: "invalidChunk" }
    | { readonly kind: "aborted" }
    | { readonly kind: "timedOut" }

/** Outcome of readBoundedText */
export type BoundedTextResult =
    | { readonly kind: "ok"; readonly text: string; readonly bytes: number; readonly truncated: boolean }
    | { readonly kind: "missing" }
    | { readonly kind: "tooLarge" }
    | { readonly kind: "aborted" }
    | { readonly kind: "timedOut" }
    | { readonly kind: "invalidUtf8" }

/** Outcome of readBoundedJson */
export type BoundedJsonResult =
    | { readonly kind: "ok"; readonly value: unknown; readonly bytes: number }
    | { readonly kind: "missing" }
    | { readonly kind: "empty" }
    | { readonly kind: "tooLarge" }
    | { readonly kind: "aborted" }
    | { readonly kind: "timedOut" }
    | { readonly kind: "invalidUtf8" }
    | { readonly kind: "invalidJson" }

/**
 * Cancel an unfinished reader and release its lock, collecting every cleanup failure while ignoring an abort rejection
 * that matches the caller signal's exact abort reason
 */
export async function releaseReader(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    done: boolean,
    signal?: AbortSignal,
): Promise<readonly unknown[]> {
    const failures: unknown[] = []
    if (!done) {
        try {
            await reader.cancel()
        } catch (error) {
            // Re-cancelling a fetch reader after its own request abort can reject with that exact reason
            if (!(signal?.aborted && error === signal.reason)) failures.push(error)
        }
    }
    try {
        reader.releaseLock()
    } catch (error) {
        failures.push(error)
    }
    return failures
}

type StreamOutcome =
    | { readonly kind: "ok"; readonly bytes: number; readonly truncated: boolean }
    | { readonly kind: "missing" }
    | { readonly kind: "tooLarge" }
    | { readonly kind: "invalidChunk" }
    | { readonly kind: "aborted" }
    | { readonly kind: "timedOut" }
    | { readonly kind: "stopped" }

function createReadRaces(signal: AbortSignal | undefined, timeoutMs: number | undefined) {
    if (signal === undefined && timeoutMs === undefined) return { races: undefined, cleanup: () => undefined }
    let cancelListener: (() => void) | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const races: Promise<"aborted" | "timedOut">[] = []
    if (signal !== undefined) {
        races.push(
            signal.aborted
                ? Promise.resolve("aborted" as const)
                : new Promise<"aborted">((resolve) => {
                      cancelListener = () => resolve("aborted")
                      signal.addEventListener("abort", cancelListener, { once: true })
                  }),
        )
    }
    if (timeoutMs !== undefined) {
        races.push(
            new Promise<"timedOut">((resolve) => {
                timer = setTimeout(() => resolve("timedOut"), timeoutMs)
            }),
        )
    }
    return {
        races,
        cleanup: () => {
            if (timer !== undefined) clearTimeout(timer)
            if (cancelListener !== undefined) signal?.removeEventListener("abort", cancelListener)
        },
    }
}

/** Shared streaming loop enforcing byte bounds, optional timeout/abort races and deterministic reader cleanup */
async function streamResponseBody(
    response: Response,
    options: ReadBoundedBytesOptions,
    onChunk: (chunk: Uint8Array) => boolean,
): Promise<StreamOutcome> {
    const external = options.state !== undefined
    const state: ReaderState = options.state ?? { reader: undefined, done: false }
    const reader = state.reader ?? response.body?.getReader()
    if (!reader) return { kind: "missing" }
    state.reader = reader

    const { maxBytes, signal, timeoutMs, truncate = false, validateChunk } = options
    const { races, cleanup } = createReadRaces(signal, timeoutMs)

    let bytes = 0
    try {
        while (true) {
            if (races !== undefined && signal?.aborted) return { kind: "aborted" }
            let next: ReadableStreamReadResult<Uint8Array> | "aborted" | "timedOut"
            if (races === undefined) {
                try {
                    next = await reader.read()
                } catch (error) {
                    // A failed read leaves the stream errored, so cleanup must not cancel it again
                    state.done = true
                    throw new TransportError(error, "response body read")
                }
            } else {
                const readPromise = reader.read()
                // allow-silent: If timeout or abort wins the race, body cancellation supersedes any late read rejection
                void readPromise.catch(() => undefined)
                const wrapped = readPromise.catch((error: unknown) => {
                    throw new TransportError(error, "response body read")
                })
                try {
                    next = await Promise.race([wrapped, ...races])
                } catch (error) {
                    // Only a read rejection that actually wins the race leaves the stream errored and skips cancellation
                    state.done = true
                    throw error
                }
                if (next === "aborted" || next === "timedOut") return { kind: next }
            }
            if (next.done) {
                state.done = true
                return { kind: "ok", bytes, truncated: false }
            }
            if (validateChunk !== undefined && !validateChunk(next.value)) return { kind: "invalidChunk" }
            const chunk = next.value
            const nextBytes = bytes + chunk.byteLength
            if (!Number.isSafeInteger(nextBytes) || nextBytes > maxBytes) {
                if (!truncate) return { kind: "tooLarge" }
                const take = maxBytes - bytes
                if (take > 0 && !onChunk(chunk.subarray(0, take))) return { kind: "stopped" }
                return { kind: "ok", bytes: maxBytes, truncated: true }
            }
            bytes = nextBytes
            if (!onChunk(chunk)) return { kind: "stopped" }
        }
    } finally {
        cleanup()
        if (!external) {
            const failures = await releaseReader(reader, state.done, signal)
            if (!options.ignoreCleanupErrors && failures.length > 0)
                // oxlint-disable-next-line no-unsafe-finally -- a reader cleanup failure deliberately replaces the read result
                throw new ResponseJsonCleanupError(
                    failures.length === 1
                        ? failures[0]
                        : new AggregateError(failures, options.cleanupMessage ?? "JSON response cleanup failed"),
                    response.status,
                )
        }
    }
}

/** Read an HTTP response body into a Uint8Array within maxBytes, cancelling and releasing the reader on exit */
export async function readBoundedBytes(
    response: Response,
    options: ReadBoundedBytesOptions,
): Promise<BoundedBytesResult> {
    const chunks: Uint8Array[] = []
    const outcome = await streamResponseBody(response, options, (chunk) => {
        chunks.push(chunk)
        return true
    })
    if (outcome.kind !== "ok") return outcome.kind === "stopped" ? { kind: "invalidChunk" } : outcome
    const output = new Uint8Array(outcome.bytes)
    let offset = 0
    for (const chunk of chunks) {
        output.set(chunk, offset)
        offset += chunk.byteLength
    }
    return { kind: "ok", bytes: output, truncated: outcome.truncated }
}

/** Stream-decode an HTTP response body as UTF-8 text within maxBytes, stopping early on overshoot or invalid UTF-8 */
export async function readBoundedText(response: Response, options: ReadBoundedTextOptions): Promise<BoundedTextResult> {
    const decoder = new TextDecoder("utf-8", { fatal: options.fatal ?? true })
    let text = ""
    let invalidUtf8 = false
    const outcome = await streamResponseBody(response, options, (chunk) => {
        try {
            text += decoder.decode(chunk, { stream: true })
            return true
        } catch {
            // allow-silent: Invalid UTF-8 stops streaming and returns { kind: "invalidUtf8" } below
            invalidUtf8 = true
            return false
        }
    })
    if (invalidUtf8 || outcome.kind === "stopped") return { kind: "invalidUtf8" }
    if (outcome.kind !== "ok") return outcome.kind === "invalidChunk" ? { kind: "invalidUtf8" } : outcome
    try {
        text += decoder.decode()
    } catch {
        // allow-silent: A trailing incomplete UTF-8 sequence returns { kind: "invalidUtf8" }
        return { kind: "invalidUtf8" }
    }
    return { kind: "ok", text, bytes: outcome.bytes, truncated: outcome.truncated }
}

/** Stream-read and parse a bounded JSON response body, returning a typed outcome for every failure mode */
export async function readBoundedJson(response: Response, options: ReadBoundedTextOptions): Promise<BoundedJsonResult> {
    const read = await readBoundedText(response, options)
    if (read.kind !== "ok") return read
    if (read.bytes === 0) return { kind: "empty" }
    let value: unknown
    try {
        value = JSON.parse(read.text)
    } catch {
        // allow-silent: Non-JSON text returns { kind: "invalidJson" } for the caller to classify
        return { kind: "invalidJson" }
    }
    if (options.signal && response.ok) attemptRecord(options.signal)?.received(value)
    return { kind: "ok", value, bytes: read.bytes }
}

/**
 * Bound decoded HTTP body bytes before parsing JSON, then await reader cancellation and release.
 * Invalid UTF-8, invalid JSON, missing body or oversized bodies return undefined. A body whose connection fails
 * mid-read throws a TransportError
 */
export async function readResponseJson(
    response: Response,
    maxBytes = defaultResponseJsonMaxBytes,
    signal?: AbortSignal,
): Promise<unknown> {
    const read = await readBoundedJson(response, { maxBytes, signal, fatal: true })
    return read.kind === "ok" ? read.value : undefined
}
