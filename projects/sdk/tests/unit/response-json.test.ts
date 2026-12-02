import { expect, test, vi } from "vitest"
import { TransportError } from "../../src/internal/effect-failures.js"
import {
    readBoundedBytes,
    readBoundedJson,
    readBoundedText,
    readResponseJson,
    releaseReader,
    ResponseJsonCleanupError,
    type ReaderState,
} from "../../src/internal/response-json.js"

function chunkedResponse(
    chunks: readonly Uint8Array[],
    options: {
        readonly status?: number
        readonly onCancel?: () => void | Promise<void>
        readonly keepOpen?: boolean
    } = {},
) {
    let index = 0
    return new Response(
        new ReadableStream<Uint8Array>(
            {
                pull(controller) {
                    if (index < chunks.length) controller.enqueue(chunks[index++]!)
                    else if (!options.keepOpen) controller.close()
                },
                cancel() {
                    return options.onCancel?.()
                },
            },
            { highWaterMark: 0 },
        ),
        { status: options.status ?? 200 },
    )
}

test("readBoundedBytes enforces exact byte limits, cancels on overshoot, truncates when requested and validates chunks", async () => {
    const encoder = new TextEncoder()
    const exact = chunkedResponse([encoder.encode("hel"), encoder.encode("lo")])
    const ok = await readBoundedBytes(exact, { maxBytes: 5 })
    expect(ok).toEqual({ kind: "ok", bytes: encoder.encode("hello"), truncated: false })

    let cancelled = 0
    const oversized = chunkedResponse([encoder.encode("abc"), encoder.encode("def"), encoder.encode("ghi")], {
        onCancel: () => {
            cancelled++
        },
    })
    expect(await readBoundedBytes(oversized, { maxBytes: 5 })).toEqual({ kind: "tooLarge" })
    expect(cancelled).toBe(1)

    let truncateCancelled = 0
    const toTruncate = chunkedResponse([encoder.encode("abc"), encoder.encode("12345"), encoder.encode("678")], {
        onCancel: () => {
            truncateCancelled++
        },
    })
    expect(await readBoundedBytes(toTruncate, { maxBytes: 5, truncate: true })).toEqual({
        kind: "ok",
        bytes: encoder.encode("abc12"),
        truncated: true,
    })
    expect(truncateCancelled).toBe(1)

    let badChunkCancelled = 0
    const badChunkResponse = {
        status: 200,
        body: {
            getReader: () => ({
                read: vi.fn(async () => ({ done: false, value: "not-a-uint8array" as unknown as Uint8Array })),
                cancel: vi.fn(async () => {
                    badChunkCancelled++
                }),
                releaseLock: vi.fn(),
            }),
        },
    } as unknown as Response
    expect(
        await readBoundedBytes(badChunkResponse, {
            maxBytes: 100,
            validateChunk: (chunk) => chunk instanceof Uint8Array,
        }),
    ).toEqual({ kind: "invalidChunk" })
    expect(badChunkCancelled).toBe(1)

    expect(await readBoundedBytes(new Response(null, { status: 204 }), { maxBytes: 100 })).toEqual({ kind: "missing" })
})

test("readBoundedText streams multi-byte UTF-8 across chunk boundaries and rejects invalid UTF-8 early", async () => {
    // 4-byte emoji split across two chunks
    const bytes = new TextEncoder().encode("hi 🎉!")
    const split = chunkedResponse([bytes.subarray(0, 5), bytes.subarray(5)])
    expect(await readBoundedText(split, { maxBytes: 32, fatal: true })).toEqual({
        kind: "ok",
        text: "hi 🎉!",
        bytes: bytes.byteLength,
        truncated: false,
    })

    // Invalid UTF-8 in chunk 1 stops immediately and cancels the stream before chunk 2 is read
    let reads = 0
    let cancelled = 0
    const invalidUtf8 = new Response(
        new ReadableStream<Uint8Array>(
            {
                pull(controller) {
                    reads++
                    if (reads === 1) controller.enqueue(new Uint8Array([0xff, 0xfe]))
                    else controller.enqueue(new Uint8Array([0x41]))
                },
                cancel() {
                    cancelled++
                },
            },
            { highWaterMark: 0 },
        ),
    )
    expect(await readBoundedText(invalidUtf8, { maxBytes: 64, fatal: true })).toEqual({ kind: "invalidUtf8" })
    expect(reads).toBe(1)
    expect(cancelled).toBe(1)

    // Non-fatal mode replaces invalid bytes rather than failing
    const nonFatal = chunkedResponse([new Uint8Array([0xff, 0x41])])
    expect(await readBoundedText(nonFatal, { maxBytes: 64, fatal: false })).toEqual({
        kind: "ok",
        text: "\ufffdA",
        bytes: 2,
        truncated: false,
    })
})

test("readBoundedJson and readResponseJson classify valid, empty, missing, malformed and oversized JSON", async () => {
    const encoder = new TextEncoder()
    expect(await readBoundedJson(chunkedResponse([encoder.encode('{"ok":true}')]), { maxBytes: 64 })).toEqual({
        kind: "ok",
        value: { ok: true },
        bytes: 11,
    })
    expect(await readBoundedJson(chunkedResponse([]), { maxBytes: 64 })).toEqual({ kind: "empty" })
    expect(await readBoundedJson(new Response(null, { status: 204 }), { maxBytes: 64 })).toEqual({ kind: "missing" })
    expect(await readBoundedJson(chunkedResponse([encoder.encode("{broken")]), { maxBytes: 64 })).toEqual({
        kind: "invalidJson",
    })
    expect(await readBoundedJson(chunkedResponse([encoder.encode('{"a":12345}')]), { maxBytes: 4 })).toEqual({
        kind: "tooLarge",
    })

    expect(await readResponseJson(chunkedResponse([encoder.encode('{"n":1}')]), 64)).toEqual({ n: 1 })
    expect(await readResponseJson(chunkedResponse([encoder.encode("{bad")]), 64)).toBeUndefined()
    expect(await readResponseJson(chunkedResponse([encoder.encode('{"n":1}')]), 2)).toBeUndefined()
})

test("stream errors throw TransportError without cancelling, while cleanup failures throw ResponseJsonCleanupError", async () => {
    const reset = Object.assign(new Error("socket reset"), { code: "ECONNRESET" })
    const cancelSpy = vi.fn(async () => undefined)
    const releaseSpy = vi.fn()
    const failingStream = {
        status: 200,
        body: {
            getReader: () => ({
                read: vi.fn(async () => {
                    throw reset
                }),
                cancel: cancelSpy,
                releaseLock: releaseSpy,
            }),
        },
    } as unknown as Response

    await expect(readBoundedJson(failingStream, { maxBytes: 64 })).rejects.toMatchObject({
        name: "TransportError",
        code: "ECONNRESET",
    })
    expect(cancelSpy).not.toHaveBeenCalled()
    expect(releaseSpy).toHaveBeenCalledTimes(1)

    // Both cancel and releaseLock failing are combined into AggregateError inside ResponseJsonCleanupError
    const cancelErr = new Error("cancel boom")
    const releaseErr = new Error("release boom")
    const brokenCleanup = {
        status: 201,
        body: {
            getReader: () => ({
                read: vi.fn(async () => ({ done: false, value: new Uint8Array(10) })),
                cancel: vi.fn(async () => {
                    throw cancelErr
                }),
                releaseLock: vi.fn(() => {
                    throw releaseErr
                }),
            }),
        },
    } as unknown as Response

    const thrown = await readBoundedJson(brokenCleanup, { maxBytes: 4 }).catch((error: unknown) => error)
    expect(thrown).toBeInstanceOf(ResponseJsonCleanupError)
    const cleanup = thrown as ResponseJsonCleanupError
    expect(cleanup.status).toBe(201)
    expect(cleanup.cause).toBeInstanceOf(AggregateError)
    expect((cleanup.cause as AggregateError).errors).toEqual([cancelErr, releaseErr])

    // Ignore cancel rejection that matches the caller AbortSignal's exact abort reason
    const controller = new AbortController()
    const abortReason = new Error("caller aborted")
    controller.abort(abortReason)
    const abortedReader = {
        read: vi.fn(async () => ({ done: false, value: new Uint8Array(10) })),
        cancel: vi.fn(async () => {
            throw abortReason
        }),
        releaseLock: vi.fn(),
    } as unknown as ReadableStreamDefaultReader<Uint8Array>
    expect(await releaseReader(abortedReader, false, controller.signal)).toEqual([])
})

test("timeoutMs and signal races stop hung readers cleanly and external ReaderState hands cleanup to the caller", async () => {
    const controller = new AbortController()
    controller.abort()
    const preAbortedState: ReaderState = { reader: undefined, done: false }
    const neverEnding = {
        status: 400,
        body: {
            getReader: () => ({
                read: vi.fn(() => new Promise(() => undefined)),
                cancel: vi.fn(async () => undefined),
                releaseLock: vi.fn(),
            }),
        },
    } as unknown as Response

    expect(
        await readBoundedJson(neverEnding, {
            maxBytes: 64,
            signal: controller.signal,
            timeoutMs: 50,
            state: preAbortedState,
        }),
    ).toEqual({ kind: "aborted" })
    expect(preAbortedState.reader).toBeDefined()
    expect(preAbortedState.done).toBe(false)

    let rejectStalledRead: ((error: Error) => void) | undefined
    const lateRejecting = {
        status: 400,
        body: {
            getReader: () => ({
                read: vi.fn(
                    () =>
                        new Promise<ReadableStreamReadResult<Uint8Array>>((_, reject) => {
                            rejectStalledRead = reject
                        }),
                ),
                cancel: vi.fn(async () => undefined),
                releaseLock: vi.fn(),
            }),
        },
    } as unknown as Response

    const timeoutState: ReaderState = { reader: undefined, done: false }
    expect(
        await readBoundedJson(lateRejecting, {
            maxBytes: 64,
            timeoutMs: 15,
            state: timeoutState,
        }),
    ).toEqual({ kind: "timedOut" })
    expect(timeoutState.reader).toBeDefined()
    expect(timeoutState.done).toBe(false)
    // A late rejection from an abandoned read after timeout must not flip state.done and skip caller cleanup
    rejectStalledRead?.(new TypeError("reader lock released"))
    await Promise.resolve()
    await Promise.resolve()
    expect(timeoutState.done).toBe(false)

    // Aborting and rejecting the underlying read in the same turn must keep state.done false so cleanup cancels the body
    let rejectSameTurnRead: ((error: Error) => void) | undefined
    const sameTurnController = new AbortController()
    const sameTurnState: ReaderState = { reader: undefined, done: false }
    const sameTurnResponse = {
        status: 400,
        body: {
            getReader: () => ({
                read: vi.fn(
                    () =>
                        new Promise<ReadableStreamReadResult<Uint8Array>>((_, reject) => {
                            rejectSameTurnRead = reject
                        }),
                ),
                cancel: vi.fn(async () => undefined),
                releaseLock: vi.fn(),
            }),
        },
    } as unknown as Response
    const sameTurnPromise = readBoundedJson(sameTurnResponse, {
        maxBytes: 64,
        signal: sameTurnController.signal,
        timeoutMs: 5_000,
        state: sameTurnState,
    })
    sameTurnController.abort()
    rejectSameTurnRead?.(new Error("socket closed on abort"))
    expect(await sameTurnPromise).toEqual({ kind: "aborted" })
    await Promise.resolve()
    await Promise.resolve()
    expect(sameTurnState.done).toBe(false)

    // Calling TransportError import keeps runtime class verified
    expect(new TransportError(new Error("x"))).toBeInstanceOf(TransportError)
})

test("signal aborts stalled response body reads immediately even when timeoutMs is omitted", async () => {
    // Already-aborted signal returns aborted without invoking reader.read()
    const preAborted = new AbortController()
    preAborted.abort()
    const readSpy = vi.fn(() => new Promise<ReadableStreamReadResult<Uint8Array>>(() => undefined))
    const cancelSpy = vi.fn(async () => undefined)
    const releaseSpy = vi.fn()
    const neverEnding = {
        status: 200,
        body: { getReader: () => ({ read: readSpy, cancel: cancelSpy, releaseLock: releaseSpy }) },
    } as unknown as Response
    expect(await readBoundedText(neverEnding, { maxBytes: 64, signal: preAborted.signal })).toEqual({
        kind: "aborted",
    })
    expect(readSpy).not.toHaveBeenCalled()
    expect(cancelSpy).toHaveBeenCalledTimes(1)
    expect(releaseSpy).toHaveBeenCalledTimes(1)

    // Mid-read abort without timeoutMs cancels the hung reader and resolves immediately
    const liveController = new AbortController()
    let liveCancelled = 0
    const stalled = new Response(
        new ReadableStream<Uint8Array>({
            cancel() {
                liveCancelled += 1
            },
        }),
    )
    const reading = readBoundedText(stalled, { maxBytes: 64, signal: liveController.signal })
    await Promise.resolve()
    liveController.abort()
    expect(await reading).toEqual({ kind: "aborted" })
    expect(liveCancelled).toBe(1)
})
