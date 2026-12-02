import { Effect, Stream } from "effect"
import { afterEach, describe, expect, test, vi } from "vitest"
import { AttachmentDownloadError, AttachmentRefreshError, type Attachment } from "../../../src/index.js"
import type { Client as DefaultClient } from "../../../src/index.js"
import type { Client as NativeClient } from "../../../src/effect.js"
import { modes, setup as createApi, type Mode } from "../../support/both-apis.js"
import { stubFetchWithHostedDiscovery } from "../../support/hosted-discovery.js"
import { settle, typedResult } from "../../support/settle.js"

const refreshUrl = "https://fluxer.com/api/v1/attachments/refresh-urls"
const staleUrl = "https://fluxerusercontent.com/attachments/10/20/file.bin?ex=1&is=1&hm=stale"
const freshUrl = "https://fluxerusercontent.com/attachments/10/20/file.bin?ex=9&is=9&hm=fresh"

const makeAttachment = (overrides: Partial<Attachment> = {}): Attachment => ({
    id: "40",
    filename: "file.bin",
    size: 5,
    flags: 0,
    url: staleUrl,
    proxyUrl: staleUrl,
    ...overrides,
})

afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

async function downloadPayload(
    mode: Mode,
    client: DefaultClient | NativeClient,
    attachment: Attachment,
    options: { readonly refreshOnExpiry?: boolean; readonly timeoutMs?: number; readonly maxBytes?: number } = {},
) {
    const requestOptions = { maxBytes: 1024, ...options }
    if (mode === "default")
        return settle((client as DefaultClient).attachments.download(attachment, requestOptions as never))
    const result = await Effect.runPromise(
        typedResult((client as NativeClient).attachments.download(attachment, requestOptions as never)),
    )
    if (result._tag === "Failure") throw result.failure
    return result.success
}

async function streamPayload(
    mode: Mode,
    client: DefaultClient | NativeClient,
    attachment: Attachment,
    options: { readonly refreshOnExpiry?: boolean; readonly timeoutMs?: number; readonly maxBytes?: number } = {},
) {
    const requestOptions = { maxBytes: 1024, ...options }
    if (mode === "default") {
        const chunks: Uint8Array[] = []
        for await (const chunk of (client as DefaultClient).attachments.stream(attachment, requestOptions as never)) {
            if (chunk.isErr()) throw chunk.error
            chunks.push(chunk.value)
        }
        return { bytes: Buffer.concat(chunks) }
    }
    const result = await Effect.runPromise(
        typedResult(
            Stream.runCollect((client as NativeClient).attachments.stream(attachment, requestOptions as never)).pipe(
                Effect.map((chunks) => Buffer.concat(Array.from(chunks))),
            ),
        ),
    )
    if (result._tag === "Failure") throw result.failure
    return { bytes: result.success }
}

describe.each(modes)("%s attachment refreshOnExpiry", (mode) => {
    test("proactively refreshes before GET when attachment.expired is true for both download and stream", async () => {
        const calls: Array<{ readonly method: string; readonly url: string }> = []
        stubFetchWithHostedDiscovery(async (url, init) => {
            const method = init.method ?? "GET"
            calls.push({ method, url })
            if (url === refreshUrl && method === "POST")
                return Response.json({ refreshed_urls: [{ original: staleUrl, refreshed: freshUrl }] })
            if (url === freshUrl && method === "GET")
                return new Response(new Uint8Array([104, 101, 108, 108, 111]), {
                    status: 200,
                    headers: { "content-type": "application/octet-stream" },
                })
            return new Response("unexpected", { status: 500 })
        })
        const client = await createApi(mode)
        const expired = makeAttachment({ expired: true })

        const downloaded = await downloadPayload(mode, client, expired, { refreshOnExpiry: true })
        expect(Buffer.from(downloaded).toString("utf8")).toBe("hello")
        expect(calls).toEqual([
            { method: "POST", url: refreshUrl },
            { method: "GET", url: freshUrl },
        ])

        calls.length = 0
        const streamed = await streamPayload(mode, client, expired, { refreshOnExpiry: true })
        expect(streamed.bytes.toString("utf8")).toBe("hello")
        expect(calls).toEqual([
            { method: "POST", url: refreshUrl },
            { method: "GET", url: freshUrl },
        ])
    })

    test.each([401, 403, 404])(
        "reactively refreshes once when initial GET returns HTTP %i for both download and stream",
        async (status) => {
            const calls: Array<{ readonly method: string; readonly url: string }> = []
            stubFetchWithHostedDiscovery(async (url, init) => {
                const method = init.method ?? "GET"
                calls.push({ method, url })
                if (url === staleUrl && method === "GET") return new Response("expired", { status })
                if (url === refreshUrl && method === "POST")
                    return Response.json({ refreshed_urls: [{ original: staleUrl, refreshed: freshUrl }] })
                if (url === freshUrl && method === "GET")
                    return new Response(new Uint8Array([119, 111, 114, 108, 100]), { status: 200 })
                return new Response("unexpected", { status: 500 })
            })
            const client = await createApi(mode)
            const attachment = makeAttachment()

            const downloaded = await downloadPayload(mode, client, attachment, { refreshOnExpiry: true })
            expect(Buffer.from(downloaded).toString("utf8")).toBe("world")
            expect(calls).toEqual([
                { method: "GET", url: staleUrl },
                { method: "POST", url: refreshUrl },
                { method: "GET", url: freshUrl },
            ])

            calls.length = 0
            const streamed = await streamPayload(mode, client, attachment, { refreshOnExpiry: true })
            expect(streamed.bytes.toString("utf8")).toBe("world")
            expect(calls).toEqual([
                { method: "GET", url: staleUrl },
                { method: "POST", url: refreshUrl },
                { method: "GET", url: freshUrl },
            ])
        },
    )

    test("does not refresh when refreshOnExpiry is omitted or false, and refreshes at most once on repeated 404", async () => {
        const calls: Array<{ readonly method: string; readonly url: string }> = []
        stubFetchWithHostedDiscovery(async (url, init) => {
            const method = init.method ?? "GET"
            calls.push({ method, url })
            if (url === refreshUrl && method === "POST")
                return Response.json({ refreshed_urls: [{ original: staleUrl, refreshed: freshUrl }] })
            return new Response("gone", { status: 404 })
        })
        const client = await createApi(mode)
        const attachment = makeAttachment({ expired: true })

        // Default (omitted) does NOT call refresh-urls
        await expect(downloadPayload(mode, client, attachment)).rejects.toMatchObject({
            _tag: "AttachmentDownloadError",
            reason: "response",
            status: 404,
        })
        expect(calls).toEqual([{ method: "GET", url: staleUrl }])

        // refreshOnExpiry: true refreshes AT MOST ONCE even if the refreshed URL also returns 404
        calls.length = 0
        await expect(downloadPayload(mode, client, attachment, { refreshOnExpiry: true })).rejects.toMatchObject({
            _tag: "AttachmentDownloadError",
            reason: "response",
            status: 404,
        })
        expect(calls).toEqual([
            { method: "POST", url: refreshUrl },
            { method: "GET", url: freshUrl },
        ])
    })

    test("revalidates refreshed URLs through trusted origin checks and rejects non-boolean refreshOnExpiry", async () => {
        const calls: string[] = []
        stubFetchWithHostedDiscovery(async (url, init) => {
            calls.push(url)
            if (url === refreshUrl && init.method === "POST")
                return Response.json({
                    refreshed_urls: [
                        { original: staleUrl, refreshed: "https://evil.example.test/attachments/10/20/file.bin" },
                    ],
                })
            return new Response("expired", { status: 403 })
        })
        const client = await createApi(mode)
        const attachment = makeAttachment()

        // Untrusted refreshed URL is rejected as untrustedUrl and NEVER fetched
        await expect(downloadPayload(mode, client, attachment, { refreshOnExpiry: true })).rejects.toMatchObject({
            _tag: "AttachmentDownloadError",
            reason: "untrustedUrl",
        })
        expect(calls).toEqual([staleUrl, refreshUrl])

        calls.length = 0
        await expect(streamPayload(mode, client, attachment, { refreshOnExpiry: true })).rejects.toMatchObject({
            _tag: "AttachmentDownloadError",
            reason: "untrustedUrl",
        })
        expect(calls).toEqual([staleUrl, refreshUrl])

        // Non-boolean refreshOnExpiry fails with AttachmentDownloadError reason "input"
        await expect(downloadPayload(mode, client, attachment, { refreshOnExpiry: "yes" as never })).rejects.toSatisfy(
            (error: unknown) => error instanceof AttachmentDownloadError && error.reason === "input",
        )
    })

    test("wraps refresh endpoint failures as public AttachmentRefreshError on AttachmentDownloadError.cause", async () => {
        stubFetchWithHostedDiscovery(async (url, init) => {
            if (url === refreshUrl && init.method === "POST")
                return Response.json({ message: "server error" }, { status: 500 })
            return new Response("expired", { status: 403 })
        })
        const client = await createApi(mode)
        const attachment = makeAttachment({ expired: true })

        let caught: unknown
        try {
            await downloadPayload(mode, client, attachment, { refreshOnExpiry: true, timeoutMs: 2_000 })
        } catch (error) {
            caught = error
        }
        expect(caught).toBeInstanceOf(AttachmentDownloadError)
        const downloadErr = caught as AttachmentDownloadError
        expect(downloadErr.reason).toBe("response")
        expect(downloadErr.cause).toBeInstanceOf(AttachmentRefreshError)
        expect(downloadErr.cause).toMatchObject({
            _tag: "AttachmentRefreshError",
            operation: "attachments.refreshUrls",
            status: 500,
        })
    })
})
