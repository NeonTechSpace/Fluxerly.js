import { Cause, Clock, Effect, Exit, Fiber, Redacted, Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import { once } from "node:events"
import { createServer, type ServerResponse } from "node:http"
import { setImmediate as turn } from "node:timers/promises"
import { Session } from "node:inspector"
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises"
import { openAsBlob } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, onTestFinished, test, vi } from "vitest"
import {
    AttachmentDownloadError,
    builders,
    ClientClosedError,
    createClient,
    type Attachment,
    type AttachmentFileSource,
    type ClientOptions,
    CancelledError,
    ConfigurationError,
    type EditMessageInput,
    errors,
    type FluxerlyError,
    type LogRecord,
    type MessageInput,
    MessageFlags,
    type ReplyInput,
    SdkDefect,
} from "../../../src/index.js"
import { maximumTimerMs } from "../../../src/internal/clock.js"
import { LogicalScheduler, makeLogicalScheduler } from "../../../src/internal/logical-scheduler.js"
import { encodeMessage } from "../../../src/internal/message.js"
import { AttachmentDownloadSource, openAttachmentStream } from "../../../src/internal/rest/download.js"
import { RestRuntime } from "../../../src/internal/rest/owner.js"
import { MessageError } from "../../../src/message-errors.js"
import { builders as nativeBuilders, createClient as createNative } from "../../../src/effect.js"
import { modes, type Mode } from "../../support/both-apis.js"
import { driveSdkTime, fakeHostTime, hostTurnsUntil, sdkClock } from "../../support/client-clock.js"
import { runWithTestClock } from "../../support/clock.js"
import { sendJson, startRestServer } from "../../support/rest-server.js"
import { settle, typedResult } from "../../support/settle.js"
import { fixtureHost } from "../../support/loopback.js"
import { expectDefect } from "../defects.js"

/**
 * Fixture contract violations seen inside fetch stubs. A thrown assertion there would reach the SDK as a network
 * failure, so stubs record violations and each test fails afterwards when any were recorded
 */
const violations: string[] = []
function check(condition: boolean, violation: string) {
    if (!condition) violations.push(violation)
}
afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
    vi.restoreAllMocks()
    expect(violations.splice(0)).toEqual([])
})
const target = { id: "10", channelId: "20" }
const attachment = {
    id: "40",
    filename: "fixture.bin",
    size: 4,
    flags: 8,
    url: "https://example.com/file",
    proxy_url: "https://example.com/proxy",
}
const wire = (attachments: unknown = [attachment]) => ({
    id: "10",
    channel_id: "20",
    content: "",
    author: { id: "30", username: "fixture", bot: true },
    attachments,
})
async function driver(
    mode: Mode,
    options: Pick<ClientOptions, "instance" | "uploads" | "logging" | "rest"> = {},
    cacheBytes = 1_000_000,
) {
    const scope = Scope.makeUnsafe()
    const config = { token: "fixture-only-not-a-credential", cache: { messages: { maxBytes: cacheBytes } }, ...options }
    const defaultApi = mode === "default" ? createClient(config) : undefined
    const native =
        mode === "native" ? await Effect.runPromise(createNative(config).pipe(Scope.provide(scope))) : undefined
    // A typed failure rejects with the error itself. Interruption and defects reject with the Cause so tests can tell them apart
    const run = async <A, E>(effect: Effect.Effect<A, E>, signal?: AbortSignal) => {
        const exit = await Effect.runPromiseExit(typedResult(effect), signal ? { signal } : undefined)
        if (Exit.isFailure(exit)) throw exit.cause
        if (exit.value._tag === "Failure") throw exit.value.failure
        return exit.value.success
    }
    const close = async () => {
        if (defaultApi) (await defaultApi.shutdown())._unsafeUnwrap()
        await Effect.runPromise(Scope.close(scope, Exit.void))
    }
    onTestFinished(close)
    return {
        close,
        send: async (input: MessageInput, timeoutMs = 2000, signal?: AbortSignal) =>
            defaultApi
                ? settle(defaultApi.messages.send("20", input, { timeoutMs, ...(signal ? { signal } : {}) }))
                : run(native!.messages.send("20", input, { timeoutMs }), signal),
        reply: async (input: ReplyInput) =>
            defaultApi ? settle(defaultApi.messages.reply(target, input)) : run(native!.messages.reply(target, input)),
        edit: async (input: EditMessageInput) =>
            defaultApi ? settle(defaultApi.messages.edit(target, input)) : run(native!.messages.edit(target, input)),
        fetch: async () =>
            defaultApi ? settle(defaultApi.messages.fetch(target)) : run(native!.messages.fetch(target)),
        history: async () =>
            defaultApi ? settle(defaultApi.messages.fetchHistory("20")) : run(native!.messages.fetchHistory("20")),
        get: async () => (defaultApi ? defaultApi.messages.get(target) : run(native!.messages.get(target))),
        download: async (input: Attachment, maxBytes = 1024, signal?: AbortSignal) =>
            defaultApi
                ? settle(
                      defaultApi.attachments.download(input, {
                          maxBytes,
                          timeoutMs: 2000,
                          ...(signal ? { signal } : {}),
                      }),
                  )
                : run(native!.attachments.download(input, { maxBytes, timeoutMs: 2000 }), signal),
        downloadOptions: async (input: Attachment, options: { maxBytes: number; timeoutMs?: number }) =>
            defaultApi
                ? settle(defaultApi.attachments.download(input, options))
                : run(native!.attachments.download(input, options)),
        stream: (input: Attachment, options: { maxBytes: number; timeoutMs?: number; signal?: AbortSignal }) =>
            defaultApi!.attachments.stream(input, options),
        diagnostics: () => (defaultApi ?? native)!.diagnostics(),
        native,
    }
}

/** Expect a driver call to end by cancellation: CancelledError in the default API and interruption alone in the native API */
async function expectCancelled(mode: Mode, operation: Promise<unknown>) {
    const error: unknown = await operation.then(
        () => expect.fail("Expected the operation to be cancelled"),
        (error: unknown) => error,
    )
    if (mode === "default") expect(error).toBeInstanceOf(CancelledError)
    else expect(Cause.isCause(error) && Cause.hasInterruptsOnly(error)).toBe(true)
}

/** Expected local input rejection before any request */
const inputRejected = { reason: "input", outcome: "notDispatched" } as const
/** Expected local capacity rejection before any request */
const busy = { _tag: "MessageError", reason: "busy", outcome: "notDispatched" } as const

async function readBytes(init: RequestInit) {
    return new Uint8Array(await new Response(init.body).arrayBuffer())
}

function instanceDocument(presignedAttachmentUploads: boolean) {
    return {
        api_code_version: 1,
        endpoints: {
            api_public: "https://fluxer.com/api",
            gateway: "wss://gateway.fluxer.com",
            media: "https://fluxerusercontent.com",
            static_cdn: "https://fluxerstatic.com",
            webapp: "https://fluxer.com",
            invite: "https://fluxer.gg",
        },
        features: { presigned_attachment_uploads: presignedAttachmentUploads },
    }
}

/** A loopback instance whose media origin serves /attachments/ through a handler that may leave the body open */
async function loopbackDownloadFixture(handleAttachment: (response: ServerResponse) => void) {
    const rest = await startRestServer({
        routes: {
            "GET /.well-known/fluxer": (_request, response) =>
                sendJson(response, {
                    api_code_version: 1,
                    endpoints: {
                        api_public: rest.origin,
                        gateway: rest.origin.replace("http:", "ws:"),
                        media: rest.origin,
                        static_cdn: rest.origin,
                        webapp: rest.origin,
                        invite: rest.origin,
                    },
                    features: { presigned_attachment_uploads: true },
                }),
        },
        fallback: (request, response) => {
            if (request.path.startsWith("/attachments/")) handleAttachment(response)
            else response.writeHead(404).end()
        },
    })
    return {
        origin: rest.origin,
        /** Close before the test ends so held responses finish after the client; the fixture's own cleanup tolerates it */
        async close() {
            rest.server.closeAllConnections()
            await new Promise<void>((resolve) => rest.server.close(() => resolve()))
        },
    }
}

function chunks(values: readonly Uint8Array<ArrayBuffer>[], onCancel?: () => void) {
    let index = 0
    return new ReadableStream<Uint8Array<ArrayBuffer>>({
        pull(controller) {
            const value = values[index++]
            if (value) controller.enqueue(value)
            else controller.close()
        },
        ...(onCancel ? { cancel: onCancel } : {}),
    })
}

async function requestJson(init: RequestInit, headers: Headers): Promise<any> {
    if (!headers.get("content-type")?.startsWith("multipart/form-data;")) return JSON.parse(String(init.body))
    const text = new TextDecoder().decode(await readBytes(init))
    const payload = /name="payload_json"\r\nContent-Type: application\/json\r\n\r\n([\s\S]*?)\r\n--/.exec(text)?.[1]
    if (!payload) {
        check(false, "multipart request without payload_json")
        throw new Error("Missing multipart payload JSON")
    }
    return JSON.parse(payload)
}

function transport(
    handlers: {
        put?: (init: RequestInit) => Promise<Response>
        message?: (json: any, init: RequestInit) => Promise<Response>
        plan?: (value: any, init: RequestInit) => unknown
        complete?: (value: any) => unknown
        abort?: (json: any, init: RequestInit) => unknown
        download?: (url: string, init: RequestInit) => Promise<Response>
        presignedAttachmentUploads?: boolean
        discovery?: () => Promise<Response>
    } = {},
) {
    let sequence = 0
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
        const headers = new Headers(init.headers)
        if (url === "https://fluxer.com/.well-known/fluxer") {
            check(init.method === "GET", `discovery method ${init.method}`)
            check(!headers.has("authorization"), "discovery sent authorization")
            check(init.redirect === "manual", `discovery redirect ${init.redirect}`)
            return handlers.discovery
                ? handlers.discovery()
                : Response.json(instanceDocument(handlers.presignedAttachmentUploads ?? true))
        }
        check(init.redirect === "error", `${url} redirect ${init.redirect}`)
        if (url.startsWith("https://fluxerusercontent.com/attachments/")) {
            check(!headers.has("authorization"), "download sent authorization")
            check(init.method === "GET", `download method ${init.method}`)
            if (!handlers.download) {
                check(false, "unexpected download")
                return new Response(null, { status: 500 })
            }
            return handlers.download(url, init)
        }
        if (url.startsWith("https://") && !url.startsWith("https://fluxer.com/api/")) {
            check(!headers.has("authorization"), "upload sent authorization")
            check(init.method === "PUT", `upload method ${init.method}`)
            if (handlers.put) return handlers.put(init)
            const length = (await readBytes(init)).byteLength
            check(length === Number(headers.get("content-length")), `upload body ${length} bytes`)
            return new Response(null, { status: 200 })
        }
        check(url.startsWith("https://fluxer.com/api/v1/"), `unexpected URL ${url}`)
        check(headers.get("authorization") === "Bot fixture-only-not-a-credential", "missing bot authorization")
        // A request body that fails while being read rejects this fetch, as it would on a real transport
        const json = await requestJson(init, headers)
        if (url.endsWith("/attachments")) {
            const value = {
                attachments: json.attachments.map((file: any) => {
                    const key = `fixture-${sequence++}`
                    const common = { ...file, content_type: "application/octet-stream", upload_filename: key }
                    return file.file_size <= 10_485_760
                        ? { ...common, upload_mode: "singlepart", upload_url: `https://uploads.fluxer.app/${key}` }
                        : {
                              ...common,
                              upload_mode: "multipart",
                              upload_id: key,
                              part_size: 10_485_760,
                              parts: Array.from({ length: Math.ceil(file.file_size / 10_485_760) }, (_, index) => ({
                                  part_number: index + 1,
                                  upload_url: `https://uploads.fluxer.app/${key}/${index}`,
                              })),
                          }
                }),
            }
            const response = handlers.plan ? await handlers.plan(value, init) : value
            return response instanceof Response ||
                (typeof response === "object" && response !== null && "status" in response)
                ? (response as Response)
                : Response.json(response)
        }
        if (url.endsWith("/attachments/complete")) {
            const value = { uploads: json.uploads.map((item: any) => ({ upload_filename: item.upload_filename })) }
            const response = handlers.complete ? handlers.complete(value) : value
            return response instanceof Response ||
                (typeof response === "object" && response !== null && "status" in response)
                ? (response as Response)
                : Response.json(response)
        }
        if (url.endsWith("/attachments/abort")) {
            const response = handlers.abort ? await handlers.abort(json, init) : new Response(null, { status: 204 })
            return response instanceof Response ||
                (typeof response === "object" && response !== null && "status" in response)
                ? (response as Response)
                : Response.json(response)
        }
        const type = headers.get("content-type")
        check(
            type === "application/json" || type?.startsWith("multipart/form-data;") === true,
            `message content type ${type}`,
        )
        return handlers.message ? handlers.message(json, init) : Response.json(wire())
    })
    vi.stubGlobal("fetch", fetch)
    return fetch
}

test.each(modes)(
    "%s sends binary snapshots, every metadata field, replies and explicit replacement lists",
    async (mode) => {
        const calls: { json: any; files: { name: string; data: Uint8Array }[] }[] = []
        let uploaded: Uint8Array[] = []
        transport({
            put: async (init) => {
                uploaded.push(await readBytes(init))
                return new Response(null)
            },
            message: async (json) => {
                calls.push({
                    json,
                    files: uploaded.map((data, index) => ({
                        name: `files[${json.attachments.filter((item: any) => typeof item.id === "number")[index].id}]`,
                        data,
                    })),
                })
                uploaded = []
                return Response.json(wire(json.attachments?.length === 0 ? [] : [attachment]))
            },
        })
        const api = await driver(mode)
        const bytes = new Uint8Array([99, 0, 255, 13, 10, 99])
        const input = {
            data: bytes.subarray(1, 5),
            filename: 'fixture"ß.bin',
            contentType: "application/octet-stream",
            title: "Title",
            description: "Description",
            spoiler: true,
        }
        const pending = api.send({ attachments: [input] })
        bytes.fill(44)
        const sent = await pending
        expect(calls[0]!.files).toEqual([{ name: "files[0]", data: new Uint8Array([0, 255, 13, 10]) }])
        expect(calls[0]!.json.attachments).toEqual([
            {
                id: 0,
                filename: input.filename,
                content_type: input.contentType,
                title: "Title",
                description: "Description",
                flags: 8,
                file_size: 4,
                upload_filename: "fixture-0",
            },
        ])
        expect(calls[0]!.json.allowed_mentions.parse).toEqual([])
        expect(sent.attachments[0]?.proxyUrl).toBe(attachment.proxy_url)
        expect(Object.isFrozen(sent.attachments[0])).toBe(true)
        await api.reply({ attachments: [{ data: Buffer.from([1]), filename: "reply.bin" }] })
        expect(calls[1]!.json.message_reference.message_id).toBe(target.id)
        await api.edit({
            attachments: [
                { id: attachment.id, title: "Edited title", description: null },
                { data: new Uint8Array([2]), filename: "new.bin" },
            ],
        })
        expect(calls[2]!.json.attachments).toEqual([
            { id: attachment.id, title: "Edited title", description: null },
            {
                id: 1,
                filename: "new.bin",
                flags: 0,
                content_type: "application/octet-stream",
                file_size: 1,
                upload_filename: "fixture-2",
            },
        ])
        expect(calls[2]!.files[0]?.name).toBe("files[1]")
        await api.edit({ content: "Preserve" })
        expect(calls[3]!.json).not.toHaveProperty("attachments")
        await api.edit({ content: "Clear", attachments: [] })
        expect(calls[4]!.json.attachments).toEqual([])
        expect((await api.get())?.attachments).toEqual([])
        await expect(api.edit({ attachments: [] })).rejects.toMatchObject({
            _tag: "MessageOperationError",
            operation: "edit",
            ...inputRejected,
        })
        expect(calls).toHaveLength(5)
    },
)

// Fluxer keeps the caller's IS_SPOILER and CONTAINS_EXPLICIT_MEDIA bits and a voice note's duration and waveform
// (AttachmentProcessingService.ts:191 and :202, MessageValidationService.ts:202 at 5f3fc0b1)
test.each(modes)("%s sends an explicit-media mark and a voice note as Fluxer reads them", async (mode) => {
    const calls: any[] = []
    transport({
        put: async (init) => {
            await readBytes(init)
            return new Response(null)
        },
        message: async (json) => {
            calls.push(json)
            return Response.json(wire())
        },
    })
    const api = await driver(mode)
    const audio = { data: new Uint8Array([1, 2]), filename: "note.ogg", contentType: "audio/ogg" }
    await api.send({ attachments: [{ ...audio, spoiler: true, explicitMedia: true }] })
    expect(calls[0].attachments[0].flags).toBe(24)
    await api.send({ attachments: [{ ...audio, explicitMedia: true }] })
    expect(calls[1].attachments[0].flags).toBe(16)
    const voice = { ...audio, duration: 3, waveform: "AAEC" }
    await api.reply({ attachments: [voice], flags: MessageFlags.VoiceMessage | MessageFlags.SuppressNotifications })
    expect(calls[2]).toMatchObject({ flags: 12288, attachments: [{ duration: 3, waveform: "AAEC", flags: 0 }] })
    expect(calls[2]).not.toHaveProperty("content")
    const local = [
        [{ attachments: [voice], content: "hi" }, "content"],
        [{ attachments: [voice], embeds: [{ title: "x" }] }, "embeds"],
        [{ attachments: [voice], stickerIds: ["1"] }, "stickerIds"],
        [{ attachments: [voice, audio] }, "attachments"],
        [{ attachments: [{ ...audio, duration: 3 }] }, "attachments[].waveform"],
        [{ attachments: [{ ...audio, waveform: "AAEC" }] }, "attachments[].duration"],
    ] as const
    for (const [input, path] of local)
        await expect(
            api.send({ ...input, flags: MessageFlags.VoiceMessage } as unknown as MessageInput),
        ).rejects.toMatchObject({ _tag: "MessageError", ...inputRejected, inputValidation: { path } })
    for (const [field, value] of [
        ["explicitMedia", 1],
        ["duration", -1],
        ["duration", 1.5],
        ["waveform", ""],
        ["waveform", "a".repeat(4097)],
    ] as const)
        await expect(
            api.send({ attachments: [{ ...audio, [field]: value }] } as unknown as MessageInput),
        ).rejects.toMatchObject({ ...inputRejected, inputValidation: { path: `attachments[].${field}` } })
    // An edit cannot turn a message into a voice note
    await expect(api.edit({ flags: MessageFlags.VoiceMessage })).rejects.toMatchObject({
        ...inputRejected,
        inputValidation: { path: "flags" },
    })
    expect(calls).toHaveLength(3)
})

// The message builder copies an attachment's supported fields, so getters and non-enumerable fields must survive it
test.each(modes)(
    "%s keeps an attachment's explicit-media mark and voice-note fields through the builder",
    async (mode) => {
        const calls: any[] = []
        transport({
            put: async (init) => {
                await readBytes(init)
                return new Response(null)
            },
            message: async (json) => {
                calls.push(json)
                return Response.json(wire())
            },
        })
        const api = await driver(mode)
        const entry = mode === "default" ? builders : nativeBuilders
        class VoiceAttachment {
            readonly data = new Uint8Array([1, 2])
            readonly filename = "note.ogg"
            readonly contentType = "audio/ogg"
            get duration() {
                return 3
            }
            get waveform() {
                return "AAEC"
            }
        }
        const marked = Object.defineProperty(
            { data: new Uint8Array([1, 2]), filename: "image.png", contentType: "image/png" },
            "explicitMedia",
            { value: true },
        )
        await api.send(entry.message().attachment(new VoiceAttachment()).flags(MessageFlags.VoiceMessage).build())
        await api.send(entry.message().attachment(marked).build())
        expect(calls[0]).toMatchObject({
            flags: MessageFlags.VoiceMessage,
            attachments: [{ duration: 3, waveform: "AAEC" }],
        })
        expect(calls[1].attachments[0].flags).toBe(16)
    },
)

// Webhook files go as multipart, whose attachment schema reads waveforms of at most 256 characters, while messages and
// forum posts read up to 4,096 (WebhookRequestSchemas.ts:79 and AttachmentSchemas.ts:29 at 5f3fc0b1). A webhook forward
// carries no attachment and no voice note
test("message encoding applies the waveform limit of where a voice note is sent", () => {
    const audio = { data: new Uint8Array([1]), filename: "note.ogg", duration: 3 }
    const voiceNote = (waveform: string) => ({
        attachments: [{ ...audio, waveform }],
        flags: MessageFlags.VoiceMessage,
    })
    expect(encodeMessage("0", voiceNote("A".repeat(256)), "", undefined, false, "webhook")).not.toBeInstanceOf(
        MessageError,
    )
    expect(encodeMessage("0", voiceNote("A".repeat(257)), "", undefined, false, "webhook")).toMatchObject({
        inputValidation: { path: "attachments[].waveform", constraint: "length" },
    })
    expect(encodeMessage("0", voiceNote("A".repeat(4096)), "")).not.toBeInstanceOf(MessageError)
    expect(encodeMessage("0", voiceNote("A".repeat(4097)), "")).toMatchObject({
        inputValidation: { path: "attachments[].waveform" },
    })
    const forwardOptions = encodeMessage(
        "0",
        { content: "_", flags: MessageFlags.VoiceMessage },
        "",
        undefined,
        false,
        false,
    )
    expect(forwardOptions).toMatchObject({ inputValidation: { path: "flags" } })
})

// Flags are 32-bit integers to Fluxer, so a fraction or a bit above 32 must fail before the VoiceMessage bit is removed
test.each([8192.5, 2 ** 32 + 8192, -8192])(
    "message encoding refuses VoiceMessage flags %s outside Fluxer's range",
    (flags) => {
        const voice = { data: new Uint8Array([1]), filename: "note.ogg", duration: 3, waveform: "AAEC" }
        expect(encodeMessage("0", { attachments: [voice], flags }, "")).toMatchObject({
            inputValidation: { path: "flags", constraint: "allowedValue" },
        })
        expect(encodeMessage("0", { attachments: [voice], flags: MessageFlags.VoiceMessage }, "")).not.toBeInstanceOf(
            MessageError,
        )
    },
)

test.each(modes)(
    "%s changes retained attachment metadata without reading or accepting unrelated fields",
    async (mode) => {
        const calls: { json: any; method: string }[] = []
        const fetch = transport({
            message: async (json, init) => {
                calls.push({ json, method: init.method! })
                return Response.json(
                    wire([
                        {
                            ...attachment,
                            ...(json.attachments[0].title === undefined ? {} : { title: json.attachments[0].title }),
                            ...(json.attachments[0].description === undefined
                                ? {}
                                : { description: json.attachments[0].description }),
                        },
                    ]),
                )
            },
        })
        const api = await driver(mode)
        const updated = await api.edit({
            attachments: [{ id: attachment.id, title: "Edited title", description: null }],
        })
        const cleared = await api.edit({
            attachments: [{ id: attachment.id, title: null, description: "Edited description" }],
        })
        expect(calls).toEqual([
            {
                method: "PATCH",
                json: {
                    attachments: [{ id: attachment.id, title: "Edited title", description: null }],
                    allowed_mentions: { parse: [], users: [], roles: [], replied_user: false },
                },
            },
            {
                method: "PATCH",
                json: {
                    attachments: [{ id: attachment.id, title: null, description: "Edited description" }],
                    allowed_mentions: { parse: [], users: [], roles: [], replied_user: false },
                },
            },
        ])
        expect(updated.attachments[0]).toMatchObject({
            id: attachment.id,
            filename: attachment.filename,
            size: attachment.size,
            flags: attachment.flags,
            url: attachment.url,
            proxyUrl: attachment.proxy_url,
            title: "Edited title",
        })
        expect(updated.attachments[0]).not.toHaveProperty("description")
        expect(cleared.attachments[0]).toMatchObject({
            id: attachment.id,
            filename: attachment.filename,
            size: attachment.size,
            flags: attachment.flags,
            url: attachment.url,
            proxyUrl: attachment.proxy_url,
            description: "Edited description",
        })
        expect(cleared.attachments[0]).not.toHaveProperty("title")
        expect(Object.isFrozen(updated.attachments)).toBe(true)
        expect(Object.isFrozen(updated.attachments[0])).toBe(true)
        expect(Object.isFrozen(cleared.attachments[0])).toBe(true)
        const before = fetch.mock.calls.length
        for (const attachments of [
            [{ id: attachment.id, title: "" }],
            [{ id: attachment.id, description: "" }],
            [{ id: attachment.id, title: "x".repeat(1025) }],
            [{ id: attachment.id, description: "x".repeat(4097) }],
            [{ id: attachment.id, filename: "renamed.bin" }],
            [{ id: attachment.id, contentType: "image/png" }],
            [{ id: attachment.id, spoiler: false }],
            [{ id: attachment.id, flags: 0 }],
            [{ id: attachment.id, data: new Uint8Array([1]) }],
            [{ id: attachment.id }, { id: attachment.id, title: "Duplicate" }],
        ])
            await expect(api.edit({ attachments } as EditMessageInput)).rejects.toMatchObject({
                _tag: "MessageOperationError",
                operation: "edit",
                ...inputRejected,
            })
        expect(fetch).toHaveBeenCalledTimes(before)
    },
)

test.each(modes)("%s links same-message image uploads through embed image and thumbnail only", async (mode) => {
    const messages: { json: any; method: string }[] = []
    const fetch = transport({
        message: async (json, init) => {
            messages.push({ json, method: init.method! })
            return Response.json({
                ...wire(json.attachments?.length === 0 ? [] : [attachment]),
                embeds: (json.embeds ?? []).map((embed: any) => ({
                    ...embed,
                    type: "rich",
                    ...(embed.image ? { image: { ...embed.image, flags: 0 } } : {}),
                    ...(embed.thumbnail ? { thumbnail: { ...embed.thumbnail, flags: 0 } } : {}),
                })),
            })
        },
    })
    const api = await driver(mode)
    const image = { data: new Uint8Array([137, 80, 78, 71]), filename: "image.PNG" }
    const sent = await api.send({
        content: "Image",
        attachments: [image],
        embeds: [
            {
                image: { url: "attachment://image.PNG", description: "Full image" },
                thumbnail: { url: "attachment://image.PNG", description: "Small image" },
            },
        ],
    })
    await api.reply({
        content: "Reply",
        attachments: [{ data: new Uint8Array([1]), filename: "reply.gif" }],
        embeds: [{ image: { url: "attachment://reply.gif" } }],
    })
    await api.edit({
        attachments: [{ id: attachment.id }, { data: new Uint8Array([1]), filename: "edit.webp" }],
        embeds: [{ thumbnail: { url: "attachment://edit.webp" } }],
    })
    expect(messages).toEqual([
        expect.objectContaining({
            method: "POST",
            json: expect.objectContaining({
                embeds: [
                    {
                        image: { url: "attachment://image.PNG", description: "Full image" },
                        thumbnail: { url: "attachment://image.PNG", description: "Small image" },
                    },
                ],
            }),
        }),
        expect.objectContaining({
            method: "POST",
            json: expect.objectContaining({
                message_reference: { message_id: target.id, channel_id: target.channelId, type: 0 },
                embeds: [{ image: { url: "attachment://reply.gif" } }],
            }),
        }),
        expect.objectContaining({
            method: "PATCH",
            json: expect.objectContaining({
                embeds: [{ thumbnail: { url: "attachment://edit.webp" } }],
            }),
        }),
    ])
    expect(sent.embeds[0]?.image?.url).toBe("attachment://image.PNG")
    expect(Object.isFrozen(sent.embeds)).toBe(true)
    expect(Object.isFrozen(sent.embeds[0])).toBe(true)
    const before = fetch.mock.calls.length
    const upload = (filename: string) => ({ data: new Uint8Array([1]), filename })
    for (const input of [
        { content: "Missing", embeds: [{ image: { url: "attachment://missing.png" } }] },
        {
            content: "Case",
            attachments: [upload("image.png")],
            embeds: [{ image: { url: "attachment://Image.png" } }],
        },
        {
            content: "Text",
            attachments: [upload("file.txt")],
            embeds: [{ image: { url: "attachment://file.txt" } }],
        },
        // Fluxer renames these uploads, so the reference would not match
        { content: "Dots", attachments: [upload("plot..png")], embeds: [{ image: { url: "attachment://plot..png" } }] },
        { content: "Device", attachments: [upload("CON.png")], embeds: [{ image: { url: "attachment://CON.png" } }] },
        { content: "Device", attachments: [upload("aux.png")], embeds: [{ image: { url: "attachment://aux.png" } }] },
        { content: "Top level", attachments: [upload("image.png")], embeds: [{ url: "attachment://image.png" }] },
        {
            content: "Author",
            attachments: [upload("image.png")],
            embeds: [{ author: { name: "Author", url: "attachment://image.png" } }],
        },
        {
            content: "Author icon",
            attachments: [upload("image.png")],
            embeds: [{ author: { name: "Author", iconUrl: "attachment://image.png" } }],
        },
        {
            content: "Footer",
            attachments: [upload("image.png")],
            embeds: [{ footer: { text: "Footer", iconUrl: "attachment://image.png" } }],
        },
    ])
        await expect(api.send(input as MessageInput)).rejects.toMatchObject({ _tag: "MessageError", ...inputRejected })
    await expect(
        api.edit({ attachments: [{ id: attachment.id }], embeds: [{ image: { url: "attachment://retained.png" } }] }),
    ).rejects.toMatchObject({ _tag: "MessageOperationError", operation: "edit", ...inputRejected })
    expect(fetch).toHaveBeenCalledTimes(before)
})

test.each(modes)("%s lets an edit without attachments name a file the message already has", async (mode) => {
    const messages: any[] = []
    const fetch = transport({
        message: async (json) => {
            messages.push(json)
            return Response.json({
                ...wire([]),
                embeds: (json.embeds ?? []).map((embed: any) => ({
                    ...embed,
                    type: "rich",
                    ...(embed.image ? { image: { ...embed.image, flags: 0 } } : {}),
                })),
            })
        },
    })
    const api = await driver(mode)
    // Fluxer resolves the name against the message's own files and moves that file into the embed
    // (MessageEmbedAttachmentResolver.ts:49-58, MessageEditService.ts:119-123 at 0098958f)
    await api.edit({ embeds: [{ image: { url: "attachment://existing.png" } }] })
    expect(messages).toEqual([expect.objectContaining({ embeds: [{ image: { url: "attachment://existing.png" } }] })])
    expect(messages[0]).not.toHaveProperty("attachments")
    const before = fetch.mock.calls.length
    for (const input of [
        // An attachments list, even one keeping the file by ID, limits the names to its new uploads
        { attachments: [{ id: attachment.id }], embeds: [{ image: { url: "attachment://existing.png" } }] },
        { attachments: [], content: "x", embeds: [{ image: { url: "attachment://existing.png" } }] },
        // The format checks still apply
        { embeds: [{ image: { url: "attachment://existing.txt" } }] },
        { embeds: [{ image: { url: "attachment://bad name.png" } }] },
    ])
        await expect(api.edit(input as EditMessageInput)).rejects.toMatchObject({
            _tag: "MessageOperationError",
            operation: "edit",
            ...inputRejected,
        })
    // A send still needs a matching new upload
    await expect(
        api.send({ content: "x", embeds: [{ image: { url: "attachment://existing.png" } }] }),
    ).rejects.toMatchObject({ _tag: "MessageError", ...inputRejected })
    expect(fetch).toHaveBeenCalledTimes(before)
})

test.each(modes)("%s validates metadata and projects nullable fields across fetch/history/cache", async (mode) => {
    let payload: unknown = [
        {
            ...attachment,
            title: "Title",
            description: "Description",
            content_type: "image/png",
            content_hash: "hash",
            width: 10,
            height: 20,
            placeholder: "preview",
            nsfw: false,
            duration: 3,
            waveform: "AA==",
            expires_at: "2026-09-09T00:00:00Z",
            expired: false,
            ignored: "omit",
        },
    ]
    vi.stubGlobal("fetch", async (url: string) =>
        Response.json(
            url === "https://fluxer.com/.well-known/fluxer"
                ? instanceDocument(true)
                : url.includes("?")
                  ? [wire(payload)]
                  : wire(payload),
        ),
    )
    const api = await driver(mode)
    const value = (await api.fetch()).attachments[0]!
    expect(value).toEqual({
        id: "40",
        filename: "fixture.bin",
        size: 4,
        flags: 8,
        url: attachment.url,
        proxyUrl: attachment.proxy_url,
        title: "Title",
        description: "Description",
        contentType: "image/png",
        contentHash: "hash",
        width: 10,
        height: 20,
        placeholder: "preview",
        nsfw: false,
        duration: 3,
        waveform: "AA==",
        expiresAt: "2026-09-09T00:00:00Z",
        expired: false,
    })
    expect((await api.history())[0]!.attachments[0]).toEqual(value)
    expect((await api.get())!.attachments[0]).toEqual(value)
    payload = [
        {
            id: "40",
            filename: "expired.bin",
            size: 0,
            flags: 0,
            url: null,
            proxy_url: null,
            title: null,
            expired: true,
        },
    ]
    expect((await api.fetch()).attachments).toEqual([
        { id: "40", filename: "expired.bin", size: 0, flags: 0, expired: true },
    ])
    // Per-field malformed attachment rules are covered by the message decoder tests. This row checks the fetch mapping
    payload = [{ ...attachment, size: -1 }]
    await expect(api.fetch()).rejects.toMatchObject({
        _tag: "MessageOperationError",
        operation: "fetch",
        reason: "response",
        outcome: "unknown",
    })
    payload = null
    expect((await api.fetch()).attachments).toEqual([])
})

test.each(modes)(
    "%s rejects invalid uploads locally and leaves the size limit to Fluxer, uploading a file over 50 MiB in bounded chunks",
    async (mode) => {
        const parts: { declared: number; total: number; largest: number }[] = []
        const fetch = transport({
            put: async (init) => {
                const declared = Number(new Headers(init.headers).get("content-length"))
                let total = 0,
                    largest = 0
                for await (const chunk of init.body as ReadableStream<Uint8Array>) {
                    total += chunk.length
                    largest = Math.max(largest, chunk.length)
                }
                parts.push({ declared, total, largest })
                return new Response(null)
            },
        })
        const api = await driver(mode)
        const valid = { data: new Uint8Array([1]), filename: "file.bin" }
        const detached = new Uint8Array(1)
        structuredClone(detached.buffer, { transfer: [detached.buffer] })
        for (const input of [
            { ...valid, data: "file" },
            { ...valid, data: new Uint8Array(new SharedArrayBuffer(1)) },
            { ...valid, data: detached },
            { ...valid, filename: "../file" },
            { ...valid, filename: "x\r\ny" },
            { ...valid, contentType: "text/plain\r\nx:y" },
            { ...valid, title: "" },
            // Fluxer trims a content type before its length check, so a blank one fails
            { ...valid, contentType: " " },
            { ...valid, spoiler: 1 },
            { ...valid, extra: true },
            { id: "40" },
            { ...valid, id: "40" },
        ])
            await expect(api.send({ attachments: [input] } as unknown as MessageInput)).rejects.toMatchObject({
                _tag: "MessageError",
                ...inputRejected,
            })
        expect(fetch).not.toHaveBeenCalled()
        // An instance can raise a bot's attachment limit above Fluxer's 50 MiB default, so a larger file is sent
        await api.send({ attachments: [{ ...valid, data: new Uint8Array(52_428_801) }] })
        expect(fetch).toHaveBeenCalledTimes(10)
        expect(parts).toHaveLength(6)
        for (const part of parts) {
            expect(part.total).toBe(part.declared)
            expect(part.total).toBeLessThanOrEqual(10_485_760)
            expect(part.largest).toBeLessThanOrEqual(65_536)
        }
        expect(parts.reduce((sum, part) => sum + part.total, 0)).toBe(52_428_801)
    },
)

test.each(modes)("%s reports Fluxer's file size rejection for every source kind and upload path", async (mode) => {
    const tooLarge = () =>
        Response.json({ code: "FILE_SIZE_TOO_LARGE", message: "File size too large" }, { status: 400 })
    let reads = 0
    const huge = 2 ** 40
    // Structural sources declare a size no instance accepts. Fluxer refuses the plan, so neither is read
    const file = {
        size: huge,
        slice: () => file,
        stream: () => {
            reads++
            return new ReadableStream<Uint8Array>()
        },
    }
    const stream = {
        getReader: () => {
            reads++
            return new ReadableStream<Uint8Array>().getReader()
        },
    }
    let messages = 0
    const fetch = transport({
        plan: tooLarge,
        message: async () => {
            messages++
            return Response.json(wire())
        },
    })
    // The client's own upload budget is a separate local limit, raised here so only Fluxer's answer decides
    const api = await driver(mode, { uploads: { maxBytes: 2 ** 41 } })
    for (const attachment of [
        { data: new Uint8Array(52_428_801), filename: "large.bin" },
        { file, filename: "large.bin" },
        { stream, size: huge, filename: "large.bin" },
    ])
        await expect(api.send({ attachments: [attachment] } as MessageInput)).rejects.toMatchObject({
            _tag: "MessageError",
            reason: "rejected",
            outcome: "notDispatched",
            status: 400,
            apiError: { code: "fileSizeTooLarge", providerCode: "FILE_SIZE_TOO_LARGE" },
        })
    expect(reads).toBe(0)
    expect(messages).toBe(0)
    expect(fetch.mock.calls.filter(([, init]) => init.method === "PUT")).toEqual([])
    // Without presigned uploads, Fluxer refuses the inline multipart message request itself, with HTTP 400 from its
    // size check or 413 when the declared body exceeds every file's limit together
    let inlineStatus = 413
    transport({
        presignedAttachmentUploads: false,
        message: async () =>
            Response.json({ code: "FILE_SIZE_TOO_LARGE", message: "File size too large" }, { status: inlineStatus }),
    })
    const inline = await driver(mode)
    await expect(
        inline.send({ attachments: [{ data: new Uint8Array([1]), filename: "large.bin" }] }),
    ).rejects.toMatchObject({
        reason: "rejected",
        outcome: "rejected",
        status: 413,
        apiError: { code: "fileSizeTooLarge" },
    })
    inlineStatus = 400
    await expect(
        inline.send({ attachments: [{ data: new Uint8Array([1]), filename: "large.bin" }] }),
    ).rejects.toMatchObject({
        _tag: "MessageError",
        reason: "rejected",
        outcome: "rejected",
        status: 400,
        apiError: { code: "fileSizeTooLarge" },
    })
})

test.each(modes)("%s uploads a signed plan whose parts are larger than 50 MiB", async (mode) => {
    const sizes: number[] = []
    transport({
        // Fluxer plans parts of a twentieth of the file, so a file over 1,000 MiB gets parts over 50 MiB
        plan: (value) => {
            const item = value.attachments[0]
            item.part_size = 52_428_801
            item.parts = item.parts.slice(0, 2)
            return value
        },
        put: async (init) => {
            sizes.push((await readBytes(init)).byteLength)
            return new Response(null)
        },
    })
    const api = await driver(mode)
    await api.send({ attachments: [{ data: new Uint8Array(52_428_802), filename: "large.bin" }] })
    expect(sizes).toEqual([52_428_801, 1])
})

test.each(modes)("%s reports busy upload slots as rejected only on an inline multipart send", async (mode) => {
    const busy = () =>
        Response.json({ code: "SERVICE_UNAVAILABLE", message: "x" }, { status: 503, headers: { "retry-after": "5" } })
    let messages = 0
    transport({
        presignedAttachmentUploads: false,
        message: async () => {
            messages++
            return busy()
        },
    })
    const inline = await driver(mode)
    const input = { attachments: [{ data: new Uint8Array([1]), filename: "file.bin" }] }
    // Fluxer answers this way while it reads the files, before anything is applied
    for (const operation of [() => inline.send(input), () => inline.edit(input)]) {
        const failure = await operation().then(
            () => expect.fail("Expected the busy answer"),
            (error: unknown) => error,
        )
        expect(failure).toMatchObject({ reason: "rejected", outcome: "rejected", status: 503, retryAfterMs: 5000 })
        // Nothing was applied, so the call may run again after the wait
        expect((failure as { details: Record<string, unknown> }).details.uploadSlotsBusy).toBe(true)
        expect(errors.isRetryable(failure)).toBe(true)
    }
    expect(messages).toBe(2)
    // With signed uploads the message request is JSON, which never waits for an upload slot
    transport({ message: async () => busy() })
    const signed = await driver(mode)
    const unknown = await signed.send(input).then(
        () => expect.fail("Expected the server error"),
        (error: unknown) => error,
    )
    expect(unknown).toMatchObject({ status: 503, outcome: "unknown" })
    expect(errors.isRetryable(unknown)).toBe(false)
})

test.each(modes)("%s holds upload admission through active work and cancellation cleanup", async (mode) => {
    let release!: () => void
    let began!: () => void
    const started = new Promise<void>((resolve) => (began = resolve))
    let aborted!: () => void
    const abortSeen = new Promise<void>((resolve) => (aborted = resolve))
    let calls = 0
    transport({
        put: async (init) => {
            calls++
            if (calls > 1) {
                await readBytes(init)
                return Response.json(wire())
            }
            await readBytes(init)
            began()
            await new Promise<void>((resolve) => {
                release = resolve
                init.signal!.addEventListener("abort", () => aborted(), { once: true })
            })
            throw Error("Fixture transport stopped")
        },
    })
    const api = await driver(mode, { uploads: { maxBytes: 4 } })
    const input = { attachments: [{ data: new Uint8Array(4), filename: "file.bin" }] }
    const controller = new AbortController()
    const pending = expectCancelled(mode, api.send(input, 2000, controller.signal))
    await started
    await expect(api.send(input)).rejects.toMatchObject(busy)
    controller.abort()
    await abortSeen
    // The aborted upload still owns its admission until the transport settles
    await expect(api.send(input)).rejects.toMatchObject(busy)
    expect(calls).toBe(1)
    release()
    await pending
    await api.send(input)
    expect(calls).toBe(2)
})

test.each(modes)("%s reports the message as not dispatched when shutdown interrupts an upload", async (mode) => {
    const uploading = Promise.withResolvers<void>()
    const fetch = transport({
        put: async (init) => {
            uploading.resolve()
            return new Promise<Response>((_resolve, reject) =>
                init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true }),
            )
        },
    })
    const api = await driver(mode)
    const pending = api.send({ attachments: [{ data: new Uint8Array(4), filename: "file.bin" }] }).then(
        () => undefined,
        (error: unknown) => error,
    )
    await uploading.promise
    await api.close()
    // The upload is preparation, so the message request itself was never sent
    expect(await pending).toMatchObject({
        _tag: "ClientClosedError",
        outcome: "notDispatched",
        details: { outcome: "notDispatched" },
    })
    expect(fetch.mock.calls.filter(([url]) => String(url).endsWith("/messages"))).toHaveLength(0)
})

test.each(modes)(
    "%s reserves queued uploads, replays only 429 with the snapshot and releases on timeout",
    async (mode) => {
        const clock = sdkClock()
        let calls = 0
        let plans = 0
        const replayed = Promise.withResolvers<void>()
        const releaseReplay = Promise.withResolvers<void>()
        const queuedPlan = Promise.withResolvers<void>()
        const contents: number[][] = []
        const nonces: string[] = []
        transport({
            // The second plan belongs to the queued send and stays open until its deadline aborts it
            plan: (value, init) => {
                if (++plans !== 2) return value
                queuedPlan.resolve()
                return new Promise<never>((_resolve, reject) =>
                    init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true }),
                )
            },
            put: async (init) => {
                contents.push([...(await readBytes(init))])
                return new Response(null)
            },
            message: async (json) => {
                nonces.push(json.nonce)
                calls++
                if (calls === 1) return Response.json({ retry_after: 0.001, global: false }, { status: 429 })
                if (calls === 2) {
                    replayed.resolve()
                    await releaseReplay.promise
                }
                return Response.json(wire())
            },
        })
        const api = await driver(mode, { uploads: { maxBytes: 8 } })
        const data = new Uint8Array([1, 2, 3, 4])
        const input = { attachments: [{ data, filename: "file.bin" }] }
        const pending = api.send(input)
        // The 429 asks for a 1 ms wait before the replay
        await clock.waiting(1)
        await clock.advance(1)
        await replayed.promise
        data.fill(9)
        const queued = api.send(input, 20).catch((error: unknown) => error)
        await queuedPlan.promise
        expect(api.diagnostics().uploads.reservedBytes).toBe(8)
        await expect(api.send(input)).rejects.toMatchObject(busy)
        await clock.advance(20)
        expect(await queued).toMatchObject({ _tag: "MessageError", reason: "timeout", outcome: "notDispatched" })
        expect(api.diagnostics().uploads.reservedBytes).toBe(4)
        releaseReplay.resolve()
        await pending
        expect(api.diagnostics().uploads.reservedBytes).toBe(0)
        expect(contents).toEqual([[1, 2, 3, 4]])
        expect(nonces).toHaveLength(2)
        expect(nonces[0]).toBe(nonces[1])
        await api.send(input)
        expect(calls).toBe(3)
        expect(plans).toBe(3)
    },
)

test.each(modes)("%s rejects untrusted upload plans before disclosing file bytes", async (mode) => {
    const api = await driver(mode, { uploads: { maxBytes: 2 } })
    const input = {
        attachments: [
            { data: new Uint8Array([1]), filename: "first.bin" },
            { data: new Uint8Array([2]), filename: "second.bin" },
        ],
    }
    for (const change of [
        (value: any) => {
            value.attachments.pop()
        },
        (value: any) => {
            value.attachments[1].id = 0
        },
        (value: any) => {
            value.attachments[1].file_size = 2
        },
        (value: any) => {
            value.attachments[1].upload_filename = value.attachments[0].upload_filename
        },
        (value: any) => {
            value.attachments[1].content_type = "text/plain\r\nx:y"
        },
        ...[
            "http://uploads.fluxer.app/file",
            "https://user@uploads.fluxer.app/file",
            "https://uploads.fluxer.app/file#fragment",
        ].map((url) => (value: any) => {
            value.attachments[1].upload_url = url
        }),
    ]) {
        const fetch = transport({
            plan: (value) => {
                change(value)
                return value
            },
        })
        await expect(api.send(input)).rejects.toMatchObject({ reason: "response", outcome: "notDispatched" })
        expect(
            fetch.mock.calls.filter(([url]) => new URL(url).pathname === "/api/v1/channels/20/attachments"),
        ).toHaveLength(1)
    }
})

test.each(modes)("%s stops before message mutation when multipart completion is invalid", async (mode) => {
    const api = await driver(mode)
    const input = { attachments: [{ data: new Uint8Array(10_485_761), filename: "file.bin" }] }
    const fetch = transport({ complete: () => ({ uploads: [{ upload_filename: "wrong-key" }] }) })
    await expect(api.edit(input)).rejects.toMatchObject({ reason: "response", outcome: "notDispatched" })
    expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
        "/.well-known/fluxer",
        "/api/v1/channels/20/attachments",
        "/fixture-0/0",
        "/fixture-0/1",
        "/api/v1/channels/20/attachments/complete",
    ])
    transport()
    expect((await api.send(input)).id).toBe("10")
})

test.each(modes)("%s rejects malformed part ranges before uploading and bounds plan responses", async (mode) => {
    const api = await driver(mode)
    const input = { attachments: [{ data: new Uint8Array(10_485_761), filename: "file.bin" }] }
    for (const change of [
        (plan: any) => {
            plan.part_size = 0
        },
        (plan: any) => {
            plan.parts.pop()
        },
        (plan: any) => {
            plan.parts[1].part_number = 1
        },
        (plan: any) => {
            plan.parts[1].upload_url = plan.parts[0].upload_url
        },
        (plan: any) => {
            plan.upload_id = ""
        },
        (plan: any) => {
            plan.ignored = "x".repeat(1_048_576)
        },
    ]) {
        const fetch = transport({
            plan: (value) => {
                change(value.attachments[0])
                return value
            },
        })
        await expect(api.send(input)).rejects.toMatchObject({ reason: "response", outcome: "notDispatched" })
        expect(
            fetch.mock.calls.filter(([url]) => new URL(url).pathname === "/api/v1/channels/20/attachments"),
        ).toHaveLength(1)
    }
})

test.each(modes)("%s uses one deadline across upload stages and does not dispatch after PUT failure", async (mode) => {
    const clock = sdkClock()
    const api = await driver(mode, { uploads: { maxBytes: 1 } })
    const input = { attachments: [{ data: new Uint8Array([1]), filename: "file.bin" }] }
    let puts = 0,
        messages = 0
    transport({
        put: async (init) => {
            puts++
            await readBytes(init)
            await new Promise<void>((resolve) =>
                init.signal!.addEventListener("abort", () => resolve(), { once: true }),
            )
            throw Error("Fixture signed URL must not escape")
        },
        message: async () => {
            messages++
            return Response.json(wire())
        },
    })
    const timedOut = expect(api.send(input, 30)).rejects.toMatchObject({ reason: "timeout", outcome: "notDispatched" })
    // Expire only once the PUT holds the stalled upload
    await vi.waitFor(() => expect(puts).toBe(1))
    await clock.advance(30)
    await timedOut
    expect(puts).toBe(1)
    expect(messages).toBe(0)
    for (const status of [403, 429, 500]) {
        const fetch = transport({
            put: async (init) => {
                await readBytes(init)
                return Response.json(
                    { code: "MISSING_PERMISSIONS", message: "Private fixture body", retry_after: 0.5 },
                    { status },
                )
            },
        })
        const error = await api.send(input).catch((error) => error)
        expect(error.outcome).toBe("notDispatched")
        expect(error.status).toBe(status)
        expect(error.apiError).toBeNull()
        expect(error.message).not.toContain("MISSING_PERMISSIONS")
        expect(error.message).not.toContain("bot lacks a required permission")
        expect(String(error)).not.toContain("Private fixture")
        expect(fetch).toHaveBeenCalledTimes(2)
    }
    transport()
    expect((await api.send(input)).id).toBe("10")
})

// Storage or a proxy in front of it can send only the header, and a body never shortens the header's wait
test.each(modes)("%s reports the longer Retry-After of a signed upload 429's header and body", async (mode) => {
    const now = 1_700_000_000_000
    vi.spyOn(Date, "now").mockReturnValue(now)
    const api = await driver(mode, { uploads: { maxBytes: 1 } })
    const input = { attachments: [{ data: new Uint8Array([1]), filename: "file.bin" }] }
    for (const { headers, body, expected } of [
        { headers: { "retry-after": "60" }, body: null, expected: 60_000 },
        { headers: { "retry-after": "60" }, body: { retry_after: 30 }, expected: 60_000 },
        { headers: { "retry-after": "5" }, body: { retry_after: 30 }, expected: 30_000 },
        { headers: { "retry-after": new Date(now + 120_000).toUTCString() }, body: null, expected: 120_000 },
    ]) {
        let messages = 0
        transport({
            put: async (init) => {
                await readBytes(init)
                return body === null
                    ? new Response(null, { status: 429, headers })
                    : Response.json(body, { status: 429, headers })
            },
            message: async () => {
                messages++
                return Response.json(wire())
            },
        })
        const error = await api.send(input).catch((error) => error)
        expect(error).toMatchObject({ reason: "rateLimit", status: 429, retryAfterMs: expected })
        expect(errors.isRetryable(error)).toBe(true)
        expect(messages).toBe(0)
    }
})

// A stage given a fresh copy of timeoutMs would wait out a 429 that the whole operation has no time left for
test.each(modes.flatMap((mode) => (["completion", "message"] as const).map((stage) => ({ mode, stage }))))(
    "$mode $stage request gets only the budget that discovery, planning and the PUT left",
    async ({ mode, stage }) => {
        const clock = sdkClock()
        const held: { stage: string; release: () => void }[] = []
        const hold = (name: string) => new Promise<void>((release) => held.push({ stage: name, release }))
        const rateLimited = () => Response.json({ retry_after: 0.5 }, { status: 429 })
        let messages = 0
        transport({
            discovery: async () => {
                await hold("discovery")
                return Response.json(instanceDocument(true))
            },
            plan: async (value) => {
                await hold("plan")
                // A one-part multipart plan ends the upload with a completion request
                const item = value.attachments[0]
                return {
                    attachments: [
                        {
                            ...item,
                            upload_mode: "multipart",
                            upload_id: "fixture-upload",
                            part_size: 1,
                            parts: [{ part_number: 1, upload_url: item.upload_url }],
                        },
                    ],
                }
            },
            put: async (init) => {
                await readBytes(init)
                await hold("PUT")
                return new Response(null)
            },
            complete: (value) => (stage === "completion" ? rateLimited() : value),
            message: async () => {
                messages++
                return stage === "message" ? rateLimited() : Response.json(wire())
            },
        })
        const records: LogRecord[] = []
        const api = await driver(mode, {
            logging: { categories: { ratelimit: "debug" }, sink: (record) => void records.push(record) },
        })
        const rateLimits = () =>
            records.filter((record) => record.code === "ratelimit.deadline" || record.code === "ratelimit.wait")
        const sending = api
            .send({ attachments: [{ data: new Uint8Array([1]), filename: "file.bin" }] }, 1_000)
            .catch((error: unknown) => error)
        // Each held stage takes 200 ms of the 1,000 ms budget, leaving 400 ms
        for (const [index, name] of ["discovery", "plan", "PUT"].entries()) {
            await vi.waitFor(() => expect(held[index]?.stage).toBe(name))
            await clock.advance(200)
            held[index]!.release()
        }
        // The 500 ms wait fits a fresh budget but not the 400 ms left, so the request fails without waiting
        await vi.waitFor(() => expect(rateLimits()).not.toHaveLength(0))
        expect(rateLimits()).toMatchObject([{ code: "ratelimit.deadline", delayMs: 500 }])
        expect(await sending).toMatchObject({
            _tag: "MessageError",
            reason: "rateLimit",
            status: 429,
            retryAfterMs: 500,
            outcome: stage === "completion" ? "notDispatched" : "rejected",
        })
        expect(messages).toBe(stage === "message" ? 1 : 0)
        expect(clock.now()).toBe(600)
    },
)

test.each(modes)("%s retries rejected preparation stages without repeating PUTs or losing file IDs", async (mode) => {
    const clock = sdkClock()
    const api = await driver(mode)
    let plans = 0,
        completions = 0,
        puts = 0
    const uploaded: number[] = []
    const sent: any[][] = []
    const retry = () => Response.json({ retry_after: 0.01 }, { status: 429 })
    transport({
        plan: (value) => (++plans === 1 ? retry() : value),
        complete: (value) => (++completions === 1 ? retry() : value),
        put: async (init) => {
            puts++
            let size = 0
            for await (const chunk of init.body as ReadableStream<Uint8Array>) size += chunk.length
            uploaded.push(size)
            return new Response(null)
        },
        message: async (json) => {
            sent.push(json.attachments)
            return Response.json(wire())
        },
    })
    const editing = api.edit({
        attachments: [
            { id: "40" },
            { data: new Uint8Array(), filename: "empty.bin" },
            { data: new Uint8Array(10_485_761), filename: "first.bin" },
            { data: new Uint8Array(10_485_761), filename: "second.bin" },
        ],
    })
    // The rejected plan and the rejected completion each wait out their own 10 ms
    await clock.waiting(10)
    await clock.advance(10)
    await clock.waiting(10)
    await clock.advance(10)
    await editing
    expect(sent).toHaveLength(1)
    expect(sent[0]!.map((item) => item.id)).toEqual(["40", 1, 2, 3])
    expect(sent[0]!.slice(1).map((item) => item.file_size)).toEqual([0, 10_485_761, 10_485_761])
    expect(sent[0]!.slice(1).every((item) => typeof item.upload_filename === "string")).toBe(true)
    expect(plans).toBe(2)
    expect(completions).toBe(2)
    expect(puts).toBe(5)
    expect(uploaded).toEqual([0, 10_485_760, 1, 10_485_760, 1])
})

test.each(modes)("%s rejects invalid upload configuration without allocating a client", async (mode) => {
    for (const uploads of [
        null,
        [],
        { maxBytes: 0 },
        { maxBytes: -1 },
        { maxBytes: 1.5 },
        { maxBytes: null },
        { maxBytes: Infinity },
        { extra: 1 },
    ]) {
        const options = { token: "fixture-only-not-a-credential", uploads } as unknown as Pick<
            ClientOptions,
            "token" | "uploads"
        >
        if (mode === "default") expect(() => createClient(options)).toThrow(ConfigurationError)
        else expect(await expectDefect(Effect.scoped(createNative(options)))).toBeInstanceOf(ConfigurationError)
    }
})
test("native Effects snapshot on each execution rather than construction", async () => {
    const api = await driver("native", { uploads: { maxBytes: 1 } })
    const observed: number[] = []
    transport({
        put: async (init) => {
            observed.push((await readBytes(init))[0]!)
            return Response.json(wire())
        },
    })
    const data = new Uint8Array([1])
    const send = api.native!.messages.send("20", { attachments: [{ data, filename: "file.bin" }] })
    data[0] = 2
    await Effect.runPromise(send)
    data[0] = 3
    await Effect.runPromise(send)
    expect(observed).toEqual([2, 3])
})

test.each(modes)("%s releases upload storage after network/rejection failures without replaying", async (mode) => {
    const api = await driver(mode, { uploads: { maxBytes: 1 } })
    let calls = 0
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    transport({
        put: async (init) => {
            calls++
            reader = (init.body as ReadableStream<Uint8Array>).getReader()
            await reader.read()
            if (calls === 1) throw Error("Fixture network failure")
            return Response.json({}, { status: 403 })
        },
    })
    const input = { attachments: [{ data: new Uint8Array([1]), filename: "private-fixture.bin" }] }
    for (const expected of [
        { _tag: "MessageError", reason: "network", outcome: "notDispatched", status: null },
        { _tag: "MessageError", reason: "rejected", outcome: "notDispatched", status: 403 },
    ]) {
        const error = await api.send(input).catch((error) => error)
        expect(error).toMatchObject(expected)
        expect(String(error)).not.toContain("private-fixture")
        await expect(reader!.read()).rejects.toBeDefined()
        reader!.releaseLock()
    }
    expect(calls).toBe(2)
})

test.each(modes)("%s shutdown settles active and queued upload operations", async (mode) => {
    const api = await driver(mode, { uploads: { maxBytes: 5 } })
    let active = 0
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
        if (url === "https://fluxer.com/.well-known/fluxer") return Response.json(instanceDocument(true))
        active++
        await new Promise<void>((resolve) => init.signal!.addEventListener("abort", () => resolve(), { once: true }))
        active--
        throw Error("Fixture closed")
    })
    const input = { attachments: [{ data: new Uint8Array([1]), filename: "file.bin" }] }
    const pending = Array.from({ length: 5 }, () => api.send(input).catch((error) => error))
    await vi.waitFor(() => expect(active).toBe(4))
    await expect(api.send(input)).rejects.toMatchObject(busy)
    await api.close()
    for (const failure of await Promise.all(pending)) expect(failure._tag).toBe("ClientClosedError")
    expect(active).toBe(0)
})

test.each(modes)("%s cache budgets measure attachment metadata rather than remote file bytes", async (mode) => {
    const projected = {
        id: "10",
        channelId: "20",
        content: "",
        embeds: [],
        attachments: [{ id: "40", filename: "file.bin", size: 52_428_800, flags: 0 }],
        stickers: [],
        author: { id: "30", username: "fixture", isBot: true },
    }
    const size = Buffer.byteLength(JSON.stringify(projected))
    vi.stubGlobal("fetch", async (url: string) =>
        Response.json(
            url === "https://fluxer.com/.well-known/fluxer" ? instanceDocument(true) : wire(projected.attachments),
        ),
    )
    const exact = await driver(mode, {}, size)
    const small = await driver(mode, {}, size - 1)
    await exact.fetch()
    await small.fetch()
    expect(await exact.get()).toEqual(projected)
    expect(await small.get()).toBeUndefined()
})
test.each(modes)("%s releases owned file buffers while the caller input and client remain alive", async (mode) => {
    const api = await driver(mode)
    const input = { attachments: [{ data: new Uint8Array(128 * 1024), filename: "file.bin" }] }
    const weak: WeakRef<ArrayBufferLike>[] = []
    transport({
        put: async (init) => {
            for await (const chunk of init.body as ReadableStream<Uint8Array>) {
                if (chunk.byteLength === 65_536) weak.push(new WeakRef(chunk.buffer))
            }
            return Response.json(wire())
        },
    })
    await api.send(input)
    expect(weak).toHaveLength(2)
    // Mock call history owns request streams; real fetch does not keep this test-only history
    vi.mocked(fetch).mockClear()
    const session = new Session()
    session.connect()
    try {
        for (let attempt = 0; attempt < 10; attempt++) {
            await turn()
            await new Promise<void>((resolve, reject) =>
                session.post("HeapProfiler.collectGarbage", (error) => (error ? reject(error) : resolve())),
            )
            if (weak.every((reference) => reference.deref() === undefined)) break
        }
        expect(weak.map((reference) => reference.deref() === undefined)).toEqual([true, true])
        expect(input.attachments[0]!.data.byteLength).toBe(128 * 1024)
        expect((await api.get())?.id).toBe("10")
    } finally {
        session.disconnect()
    }
})
test.each(modes)("%s default upload budget admits two 50 MiB files without consuming JSON capacity", async (mode) => {
    const api = await driver(mode)
    let release!: () => void
    const hold = new Promise<void>((resolve) => (release = resolve))
    let active = 0
    transport({
        put: async (init) => {
            if (typeof init.body !== "string") {
                active++
                for await (const _chunk of init.body as ReadableStream<Uint8Array>) {
                    /* Drain the fixture upload */
                }
                await hold
                active--
            }
            return Response.json(wire())
        },
    })
    const input = { attachments: [{ data: new Uint8Array(52_428_800), filename: "file.bin" }] }
    const first = api.send(input)
    const second = api.send(input)
    try {
        await vi.waitFor(() => expect(active).toBe(2))
        await expect(api.send(input)).rejects.toMatchObject({ reason: "busy" })
        expect((await api.send({ content: "JSON still fits" })).id).toBe("10")
    } finally {
        release()
        await Promise.all([first, second])
    }
    expect(active).toBe(0)
})

test.each(modes)(
    "%s streams structural exact-size sources with source backpressure and reader release",
    async (mode) => {
        let reads = 0
        let released = false
        let cancelled = false
        const source = {
            getReader: () => ({
                read: async () => {
                    reads++
                    return reads === 1 ? { value: new Uint8Array(130_000).fill(7) } : { done: true as const }
                },
                cancel: async () => {
                    cancelled = true
                },
                releaseLock: () => {
                    released = true
                },
            }),
        }
        const chunks: number[] = []
        transport({
            put: async (init) => {
                for await (const chunk of init.body as ReadableStream<Uint8Array>) chunks.push(chunk.byteLength)
                return new Response(null, { status: 200 })
            },
        })
        const api = await driver(mode)
        await api.send({ attachments: [{ stream: source, size: 130_000, filename: "stream.bin" }] })
        expect(chunks).toEqual([65_536, 64_464])
        expect(reads).toBe(2)
        expect(released).toBe(true)
        expect(cancelled).toBe(false)
    },
)

test.each(modes)("%s preserves a raw stream across multipart upload ranges", async (mode) => {
    const boundary = 10_485_760
    const bytes = new Uint8Array(boundary + 1)
    bytes[0] = 7
    bytes[boundary - 1] = 8
    bytes[boundary] = 9
    let reads = 0
    let released = false
    const source = {
        getReader: () => ({
            read: async () => (reads++ === 0 ? { value: bytes } : { done: true as const }),
            cancel: async () => {},
            releaseLock: () => {
                released = true
            },
        }),
    }
    const parts: Uint8Array[] = []
    transport({
        put: async (init) => {
            parts.push(await readBytes(init))
            return new Response(null, { status: 200 })
        },
    })
    const api = await driver(mode)
    await api.send({ attachments: [{ stream: source, size: bytes.byteLength, filename: "multipart.bin" }] })
    expect(parts.map((part) => part.byteLength)).toEqual([boundary, 1])
    expect([parts[0]![0], parts[0]![boundary - 1], parts[1]![0]]).toEqual([7, 8, 9])
    expect(reads).toBe(2)
    expect(released).toBe(true)
})

test.each(modes)(
    "%s stops early EOF and overrun streams before message mutation and releases their readers",
    async (mode) => {
        for (const variant of ["eof", "overrun"] as const) {
            let cancelled = false
            let released = false
            let calls = 0
            const source = {
                getReader: () => ({
                    read: async () =>
                        variant === "eof"
                            ? { done: true as const }
                            : { done: false as const, value: new Uint8Array([1, 2]) },
                    cancel: async () => {
                        cancelled = true
                    },
                    releaseLock: () => {
                        released = true
                    },
                }),
            }
            transport({
                put: async (init) => {
                    calls++
                    await readBytes(init)
                    return new Response(null, { status: 200 })
                },
                message: async () => {
                    calls++
                    return Response.json(wire())
                },
            })
            const api = await driver(mode)
            if (mode === "default") {
                const error = await api
                    .send({ attachments: [{ stream: source, size: 1, filename: "stream.bin" }] })
                    .catch((error) => error)
                expect(error).toMatchObject({ _tag: "MessageError", reason: "network", outcome: "notDispatched" })
            } else {
                const exit = await Effect.runPromiseExit(
                    api.native!.messages.send("20", {
                        attachments: [{ stream: source, size: 1, filename: "stream.bin" }],
                    }),
                )
                expect(Exit.isFailure(exit)).toBe(true)
                if (Exit.isFailure(exit)) {
                    expect(Cause.hasDies(exit.cause)).toBe(false)
                    expect(exit.cause.reasons).toContainEqual(
                        expect.objectContaining({
                            _tag: "Fail",
                            error: expect.objectContaining({
                                _tag: "MessageError",
                                reason: "network",
                                outcome: "notDispatched",
                            }),
                        }),
                    )
                }
            }
            expect(calls).toBe(1)
            expect(cancelled).toBe(true)
            expect(released).toBe(true)
        }
    },
)

test.each(modes)("%s fails a stream upload when its acquired reader cannot release", async (mode) => {
    let messages = 0
    let reads = 0
    const source = {
        getReader: () => ({
            read: async () => (reads++ === 0 ? { value: new Uint8Array([1]) } : { done: true as const }),
            cancel: async () => {},
            releaseLock: () => {
                throw new Error("fixture release failure")
            },
        }),
    }
    transport({
        put: async (init) => {
            await readBytes(init)
            return new Response(null, { status: 200 })
        },
        message: async () => {
            messages++
            return Response.json(wire())
        },
    })
    const api = await driver(mode)
    if (mode === "default")
        await expect(
            api.send({ attachments: [{ stream: source, size: 1, filename: "release.bin" }] }),
        ).rejects.toMatchObject({ operation: "send", reasons: [expect.objectContaining({ kind: "Defect" })] })
    else {
        const exit = await Effect.runPromiseExit(
            api.native!.messages.send("20", { attachments: [{ stream: source, size: 1, filename: "release.bin" }] }),
        )
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) expect(Cause.hasDies(exit.cause)).toBe(true)
    }
    expect(messages).toBe(0)
})

test.each(modes)(
    "%s keeps an inline stream failure expected alone and a defect beside a cleanup defect",
    async (mode) => {
        for (const variant of ["eof", "eof-release", "release"] as const) {
            let cancelled = false
            let released = false
            let reads = 0
            const source = {
                getReader: () => ({
                    read: async () =>
                        variant === "eof" || variant === "eof-release"
                            ? { done: true as const }
                            : reads++ === 0
                              ? { value: new Uint8Array([1]) }
                              : { done: true as const },
                    cancel: async () => {
                        cancelled = true
                    },
                    releaseLock: () => {
                        released = true
                        if (variant === "eof-release" || variant === "release")
                            throw new Error("fixture inline release failure")
                    },
                }),
            }
            let messages = 0
            transport({
                presignedAttachmentUploads: false,
                message: async () => {
                    messages++
                    return Response.json(wire())
                },
            })
            const api = await driver(mode)
            const input = { attachments: [{ stream: source, size: 1, filename: "inline-reader.bin" }] }
            if (mode === "default") {
                const error = await api.send(input).catch((error) => error)
                if (variant === "eof") {
                    expect(error).toMatchObject({ _tag: "MessageError", reason: "network", outcome: "unknown" })
                } else {
                    expect(error).toMatchObject({ operation: "send" })
                    // Effect turns a typed failure beside a defect into a defect that keeps its value
                    expect((error as SdkDefect).reasons.map((reason) => reason.kind)).toEqual(
                        variant === "eof-release" ? ["Defect", "Defect"] : ["Defect"],
                    )
                    if (variant === "eof-release")
                        expect((error as SdkDefect).reasons[0]).toMatchObject({
                            defect: { _tag: "MessageError", reason: "network", outcome: "unknown" },
                        })
                }
            } else {
                const exit = await Effect.runPromiseExit(api.native!.messages.send("20", input))
                expect(Exit.isFailure(exit)).toBe(true)
                if (Exit.isFailure(exit)) {
                    expect(Cause.hasDies(exit.cause)).toBe(variant !== "eof")
                    const networkFailure = expect.objectContaining({
                        _tag: "MessageError",
                        reason: "network",
                        outcome: "unknown",
                    })
                    if (variant === "eof")
                        expect(exit.cause.reasons).toContainEqual(
                            expect.objectContaining({ _tag: "Fail", error: networkFailure }),
                        )
                    // Effect turns a typed failure beside a defect into a defect that keeps its value
                    if (variant === "eof-release")
                        expect(exit.cause.reasons).toMatchObject([
                            { _tag: "Die", defect: networkFailure },
                            { _tag: "Die", defect: { message: "fixture inline release failure" } },
                        ])
                }
            }
            expect(messages).toBe(0)
            expect(cancelled).toBe(variant !== "release")
            expect(released).toBe(true)
        }
    },
)

test.each(modes)("%s keeps a bounded upload response failure defect with reader cleanup defects", async (mode) => {
    for (const stage of ["plan", "complete"] as const) {
        let cancelled = false
        let released = false
        const cleanupResponse = () =>
            ({
                status: 200,
                ok: true,
                headers: new Headers(),
                bodyUsed: false,
                body: {
                    getReader: () => ({
                        read: async () => ({ done: false as const, value: new Uint8Array(1_048_577) }),
                        cancel: async () => {
                            cancelled = true
                            throw new Error("fixture upload reader cancel failure")
                        },
                        releaseLock: () => {
                            released = true
                            throw new Error("fixture upload reader release failure")
                        },
                    }),
                },
            }) as unknown as Response
        let messages = 0
        transport({
            ...(stage === "plan" ? { plan: cleanupResponse } : { complete: cleanupResponse }),
            message: async () => {
                messages++
                return Response.json(wire())
            },
        })
        const api = await driver(mode)
        const input = {
            attachments: [{ data: new Uint8Array(stage === "complete" ? 10_485_761 : 1), filename: "reader.bin" }],
        }
        if (mode === "default") {
            const error = await api.send(input).catch((error) => error)
            expect(error).toBeInstanceOf(SdkDefect)
            expect((error as SdkDefect).operation).toBe("send")
            // Effect turns a typed failure beside a defect into a defect that keeps its value
            expect((error as SdkDefect).reasons.map((reason) => reason.kind)).toEqual(["Defect", "Defect"])
            expect((error as SdkDefect).reasons[0]).toMatchObject({
                defect: { _tag: "MessageError", reason: "response", outcome: "notDispatched" },
            })
        } else {
            const exit = await Effect.runPromiseExit(api.native!.messages.send("20", input))
            expect(Exit.isFailure(exit)).toBe(true)
            if (Exit.isFailure(exit)) {
                expect(exit.cause.reasons).toMatchObject([
                    {
                        _tag: "Die",
                        defect: { _tag: "MessageError", reason: "response", outcome: "notDispatched" },
                    },
                    { _tag: "Die", defect: expect.any(AggregateError) },
                ])
            }
        }
        expect(messages).toBe(0)
        expect(cancelled).toBe(true)
        expect(released).toBe(true)
    }
})

test.each(modes)("%s leaves no owned REST work when opening a file source throws", async (mode) => {
    const file: AttachmentFileSource = {
        size: 1,
        slice() {
            throw new Error("fixture file slice failure")
        },
        stream() {
            throw new Error("fixture file stream failure")
        },
    }
    let puts = 0
    transport({
        put: async () => {
            puts++
            return new Response(null, { status: 200 })
        },
    })
    const api = await driver(mode)
    const input = { attachments: [{ file, filename: "broken.bin" }] }
    if (mode === "default")
        await expect(api.send(input)).rejects.toMatchObject({
            operation: "send",
            reasons: [expect.objectContaining({ kind: "Defect" })],
        })
    else {
        const exit = await Effect.runPromiseExit(api.native!.messages.send("20", input))
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
            expect(Cause.hasDies(exit.cause)).toBe(true)
            expect(Cause.hasFails(exit.cause)).toBe(false)
        }
    }
    expect(puts).toBe(0)
    await expect(api.close()).resolves.toBeUndefined()
})

test.each(modes)("%s stops and releases short and excess file slices without creating a message", async (mode) => {
    for (const variant of ["short", "excess"] as const) {
        let cancelled = false
        let released = false
        let reads = 0
        const stream = {
            getReader: () => ({
                read: async () =>
                    variant === "short"
                        ? { done: true as const }
                        : reads++ === 0
                          ? { value: new Uint8Array([1, 2]) }
                          : { done: true as const },
                cancel: async () => {
                    cancelled = true
                },
                releaseLock: () => {
                    released = true
                },
            }),
        }
        const file: AttachmentFileSource = {
            size: 1,
            slice: () => ({ stream: () => stream }) as AttachmentFileSource,
            stream: () => stream,
        }
        let puts = 0
        let messages = 0
        transport({
            put: async (init) => {
                puts++
                await readBytes(init)
                return new Response(null, { status: 200 })
            },
            message: async () => {
                messages++
                return Response.json(wire())
            },
        })
        const api = await driver(mode)
        const input = { attachments: [{ file, filename: `${variant}.bin` }] }
        if (mode === "default") {
            const error = await api.send(input).catch((error) => error)
            expect(error).toMatchObject({ _tag: "MessageError", reason: "network", outcome: "notDispatched" })
        } else {
            const exit = await Effect.runPromiseExit(api.native!.messages.send("20", input))
            expect(Exit.isFailure(exit)).toBe(true)
            if (Exit.isFailure(exit)) {
                expect(Cause.hasDies(exit.cause)).toBe(false)
                expect(exit.cause.reasons).toContainEqual(
                    expect.objectContaining({
                        _tag: "Fail",
                        error: expect.objectContaining({
                            _tag: "MessageError",
                            reason: "network",
                            outcome: "notDispatched",
                        }),
                    }),
                )
            }
        }
        expect(puts).toBe(1)
        expect(messages).toBe(0)
        expect(cancelled).toBe(true)
        expect(released).toBe(true)
    }
})

test.each(modes)("%s reports Node openAsBlob file mutation without dispatching a message", async (mode) => {
    const directory = await mkdtemp(join(tmpdir(), "fluxerly-attachment-source-"))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const path = join(directory, "source.bin")
    await writeFile(path, new Uint8Array([1, 2, 3]))
    const file = await openAsBlob(path)
    const mutatedFile = { _tag: "MessageError", reason: "network", outcome: "notDispatched" }
    let messages = 0
    transport({
        plan: async (value) => {
            await appendFile(path, new Uint8Array([4]))
            return value
        },
        message: async () => {
            messages++
            return Response.json(wire())
        },
    })
    const api = await driver(mode)
    if (mode === "default") {
        const error = await api.send({ attachments: [{ file, filename: "source.bin" }] }).catch((error) => error)
        expect(error).toBeInstanceOf(SdkDefect)
        expect((error as SdkDefect).operation).toBe("send")
        // Effect turns a typed failure beside a defect into a defect that keeps its value
        expect((error as SdkDefect).reasons.map((reason) => reason.kind)).toEqual(["Defect", "Defect"])
        expect((error as SdkDefect).reasons[0]).toMatchObject({ defect: mutatedFile })
    } else {
        const exit = await Effect.runPromiseExit(
            api.native!.messages.send("20", { attachments: [{ file, filename: "source.bin" }] }),
        )
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
            expect(exit.cause.reasons).toMatchObject([{ _tag: "Die", defect: mutatedFile }, { _tag: "Die" }])
        }
    }
    expect(messages).toBe(0)
})

test.each(modes)("%s accepts direct HTTPS plan destinations without bot credentials", async (mode) => {
    let uploaded: Uint8Array | undefined
    transport({
        plan: (value) => {
            value.attachments[0].upload_url = "https://storage.example.test/signed-upload?capability=fixture"
            return value
        },
        put: async (init) => {
            uploaded = await readBytes(init)
            return new Response(null, { status: 200 })
        },
    })
    const api = await driver(mode)
    await api.send({ attachments: [{ data: new Uint8Array([9, 8]), filename: "direct.bin" }] })
    expect(uploaded).toEqual(new Uint8Array([9, 8]))
})

test.each(
    modes.flatMap((mode) =>
        (["send", "edit"] as const).flatMap((operation) =>
            [false, true].map((planningRejected) => [mode, operation, planningRejected] as const),
        ),
    ),
)(
    "%s %s streams inline multipart with positional file IDs and retained metadata (planning rejected: %s)",
    async (mode, operation, planningRejected) => {
        let plans = 0
        const requests: { method: string | undefined; type: string | null; attachments: unknown }[] = []
        const multipartBodies: string[] = []
        const fetch = transport({
            presignedAttachmentUploads: planningRejected,
            plan: () => {
                plans++
                return Response.json({ code: "FEATURE_TEMPORARILY_DISABLED" }, { status: 403 })
            },
            message: async (json, init) => {
                requests.push({
                    method: init.method,
                    type: new Headers(init.headers).get("content-type"),
                    attachments: json.attachments,
                })
                return Response.json(wire())
            },
        })
        vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
            if (!new URL(url).pathname.startsWith("/api/v1/channels/20/messages")) return fetch(url, init)
            const [body, inspection] = (init.body as ReadableStream<Uint8Array>).tee()
            const result = fetch(url, { ...init, body })
            multipartBodies.push(new TextDecoder().decode(await readBytes({ body: inspection })))
            return result
        })
        const api = await driver(mode)
        const first = { data: new Uint8Array([7]), filename: "first.bin" }
        const second = { data: new Uint8Array([8]), filename: "second.bin" }
        const inline = (id: number, filename: string) => ({
            id,
            filename,
            content_type: "application/octet-stream",
            flags: 0,
        })
        let expected: unknown[][]
        let parts: string[]
        if (operation === "send") {
            await api.send({ attachments: [first, second] })
            expected = [[inline(0, "first.bin"), inline(1, "second.bin")]]
            parts = ["files[0] first.bin", "files[1] second.bin"]
        } else {
            const metadata = [
                { title: "Updated", description: "Updated description" },
                { title: null, description: null },
            ]
            for (const retained of metadata)
                await api.edit({ attachments: [{ id: "40", ...retained }, first, { id: "41" }, second] })
            expected = metadata.map((retained) => [
                { id: "40", ...retained },
                inline(1, "first.bin"),
                { id: "41" },
                inline(3, "second.bin"),
            ])
            parts = ["files[1] first.bin", "files[3] second.bin"]
        }
        expect(requests).toEqual(
            expected.map((attachments) => ({
                method: operation === "send" ? "POST" : "PATCH",
                type: expect.stringMatching(/^multipart\/form-data;/),
                attachments,
            })),
        )
        // One preupload plan per operation when planning is attempted, and no second plan after the fallback
        expect(plans).toBe(planningRejected ? expected.length : 0)
        expect(multipartBodies).toHaveLength(expected.length)
        for (const text of multipartBodies)
            expect(
                [...text.matchAll(/name="(files\[\d+\])"; filename="([^"]+)"/g)].map(
                    ([, name, file]) => `${name} ${file}`,
                ),
            ).toEqual(parts)
    },
)

test.each(modes)("%s does not reread a finite stream after an inline multipart rate limit", async (mode) => {
    let calls = 0
    let reads = 0
    const source = {
        getReader: () => ({
            read: async () => (reads++ === 0 ? { value: new Uint8Array([1]) } : { done: true as const }),
            cancel: async () => {},
            releaseLock: () => {},
        }),
    }
    transport({
        presignedAttachmentUploads: false,
        message: async () => {
            calls++
            return Response.json({ retry_after: 0.001 }, { status: 429 })
        },
    })
    const api = await driver(mode)
    await expect(
        api.send({ attachments: [{ stream: source, size: 1, filename: "one-use.bin" }] }),
    ).rejects.toMatchObject({ reason: "rateLimit" })
    expect(calls).toBe(1)
    expect(reads).toBe(2)
})

// Catches: A send or reply that read a caller's stream, inline or through a presigned upload, and then hit a rate limit
// was called retryable with the generic wait hint, although repeating it would send the used stream. A Blob can be read
// again by a new call, so it stays retryable
test.each(modes.flatMap((mode) => [true, false].map((presigned) => ({ mode, presigned }))))(
    "$mode marks a rate-limited send or reply that read a stream as not retryable (presigned uploads: $presigned)",
    async ({ mode, presigned }) => {
        transport({
            presignedAttachmentUploads: presigned,
            // The transport reads the whole multipart body or PUT first. A wait past the deadline fails at once, so the
            // presigned message request is not sent again either
            message: async () => Response.json({ retry_after: 60, global: false }, { status: 429 }),
        })
        // A fresh client for each call, so a learned rate limit does not stop the next call before it reads its input
        const call = async (kind: "send" | "reply", input: ReplyInput) => (await driver(mode))[kind](input)
        for (const kind of ["send", "reply"] as const) {
            const stream = chunks([new Uint8Array([1, 2, 3])])
            const streamed: FluxerlyError = await call(kind, {
                attachments: [{ stream, size: 3, filename: "report.bin" }],
            }).then(
                () => expect.fail("Expected a rate limit"),
                (error: FluxerlyError) => error,
            )
            expect(streamed).toMatchObject({
                reason: "rateLimit",
                details: expect.objectContaining({ streamUsed: true }),
            })
            // The upload really used the stream up
            expect(await stream.getReader().read()).toEqual({ done: true, value: undefined })
            expect(streamed.hint).toContain("new stream")
            expect(errors.isRetryable(streamed)).toBe(false)
            const blob = new Blob([new Uint8Array([1, 2, 3])])
            const blobbed: FluxerlyError = await call(kind, {
                attachments: [{ file: blob, filename: "report.bin" }],
            }).then(
                () => expect.fail("Expected a rate limit"),
                (error: FluxerlyError) => error,
            )
            expect(blobbed.details).not.toHaveProperty("streamUsed")
            expect(errors.isRetryable(blobbed)).toBe(true)
        }
    },
)

// Catches: A 429 from the storage host of a signed upload, or from a proxy that named no limit, was described as Fluxer
// rate-limiting the request, although neither came from Fluxer's API
test.each(modes)("%s does not attribute a storage upload 429 to Fluxer", async (mode) => {
    transport({ put: async () => new Response(null, { status: 429, headers: { "retry-after": "60" } }) })
    const api = await driver(mode)
    for (const attachments of [
        [{ data: new Uint8Array([1, 2, 3]), filename: "bytes.bin" }],
        [{ stream: chunks([new Uint8Array([1, 2, 3])]), size: 3, filename: "stream.bin" }],
    ]) {
        const error: FluxerlyError = await api.send({ attachments }).then(
            () => expect.fail("Expected a rate limit"),
            (failure: FluxerlyError) => failure,
        )
        expect(error).toMatchObject({ reason: "rateLimit", retryAfterMs: 60_000 })
        expect(error.hint).toContain("60000 ms")
        expect(error.hint).not.toContain("Fluxer")
        expect(error.message).not.toContain("Fluxer rate-limited")
    }
})

// Catches: A rate limit that arrived before the request read a caller's stream, such as one answered while an earlier
// file was still being sent, was marked as having used the stream and not retryable, although the stream was still whole
test.each(modes)("%s keeps a rate-limited send retryable when its stream was not read", async (mode) => {
    vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) =>
            url === "https://fluxer.com/.well-known/fluxer"
                ? Response.json(instanceDocument(false))
                : Response.json({ retry_after: 60, global: false }, { status: 429 }),
        ),
    )
    const api = await driver(mode)
    const stream = chunks([new Uint8Array([1, 2, 3])])
    const error: FluxerlyError = await api.send({ attachments: [{ stream, size: 3, filename: "unread.bin" }] }).then(
        () => expect.fail("Expected a rate limit"),
        (failure: FluxerlyError) => failure,
    )
    expect(error).toMatchObject({ reason: "rateLimit" })
    expect(error.details).not.toHaveProperty("streamUsed")
    expect(errors.isRetryable(error)).toBe(true)
    // The stream is still whole for the next call
    expect(await stream.getReader().read()).toEqual({ done: false, value: new Uint8Array([1, 2, 3]) })
})

test.each(modes)("%s recreates copied inline bytes when a 429 arrives before multipart consumption", async (mode) => {
    const clock = sdkClock()
    let attempts = 0
    const observed: Uint8Array[] = []
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
        if (url === "https://fluxer.com/.well-known/fluxer") return Response.json(instanceDocument(false))
        check(url === "https://fluxer.com/api/v1/channels/20/messages", `unexpected URL ${url}`)
        const type = new Headers(init.headers).get("content-type")
        check(type?.startsWith("multipart/form-data; boundary=") === true, `message content type ${type}`)
        if (++attempts === 1) return Response.json({ retry_after: 0.001 }, { status: 429 })
        const headers = new Headers(init.headers)
        const body = await new Response(init.body).arrayBuffer()
        const form = await new Response(body, { headers }).formData()
        observed.push(new Uint8Array(await (form.get("files[0]") as File).arrayBuffer()))
        return Response.json(wire())
    })
    vi.stubGlobal("fetch", fetch)
    const api = await driver(mode)
    const bytes = new Uint8Array([1, 2, 3])
    const pending = api.send({ attachments: [{ data: bytes, filename: "early-429.bin" }] })
    bytes.fill(9)
    await driveSdkTime(clock, pending)
    expect(attempts).toBe(2)
    expect(observed).toEqual([new Uint8Array([1, 2, 3])])
})

test.each(modes)("%s retains reviewed detail for a non-fallback preupload rejection", async (mode) => {
    let messages = 0
    transport({
        plan: () => Response.json({ code: "MISSING_PERMISSIONS", message: "private provider detail" }, { status: 403 }),
        message: async () => {
            messages++
            return Response.json(wire())
        },
    })
    const api = await driver(mode)
    await expect(
        api.send({ attachments: [{ data: new Uint8Array([1]), filename: "rejected.bin" }] }),
    ).rejects.toMatchObject({
        _tag: "MessageError",
        reason: "rejected",
        outcome: "notDispatched",
        status: 403,
        apiError: { providerCode: "MISSING_PERMISSIONS" },
    })
    expect(messages).toBe(0)
})

test.each(modes)("%s bounds trusted attachment downloads without proxy fallback or authorization", async (mode) => {
    const input: Attachment = {
        id: "40",
        filename: "fixture.bin",
        size: 3,
        flags: 0,
        url: "https://fluxerusercontent.com/attachments/20/40/fixture.bin?capability=fixture",
        proxyUrl: "https://untrusted.example.test/proxy",
    }
    transport({
        download: async () => new Response(new Uint8Array([4, 5, 6]), { status: 200 }),
    })
    const api = await driver(mode)
    await expect(api.download(input, 3)).resolves.toEqual(new Uint8Array([4, 5, 6]))
    await expect(api.download(input, 2)).rejects.toMatchObject({ _tag: "AttachmentDownloadError", reason: "tooLarge" })
    const { url: _url, ...withoutUrl } = input
    await expect(api.download(withoutUrl, 3)).rejects.toMatchObject({
        _tag: "AttachmentDownloadError",
        reason: "untrustedUrl",
    })
})

test.each(modes)(
    "%s sends bot authorization only to trusted API-proxied attachment URLs and never to media or redirects",
    async (mode) => {
        const seen: { url: string; authorization: string | null; redirect: RequestRedirect | undefined }[] = []
        // Fluxer builds these URLs from api_client, which an operator can host at another address than api_public
        let clientApi: string | undefined = "https://chat.community.example/api"
        vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
            if (url === "https://community.example/.well-known/fluxer")
                return Response.json({
                    api_code_version: 1,
                    endpoints: {
                        api_public: "https://api.community.example/root",
                        api_client: clientApi,
                        gateway: "wss://gateway.community.example",
                        media: "https://media.community.example",
                        static_cdn: "https://static.community.example",
                        webapp: "https://app.community.example",
                        invite: "https://join.community.example",
                    },
                    features: { presigned_attachment_uploads: false, proxy_attachments_through_api: true },
                })
            seen.push({
                url,
                authorization: new Headers(init.headers).get("authorization"),
                redirect: init.redirect,
            })
            if (url.endsWith("/redirect.bin")) return Promise.reject(new TypeError("redirected"))
            return new Response(new Uint8Array([7, 8, 9]), { status: 200 })
        })
        const api = await driver(mode, { instance: { url: "https://community.example" } })
        const make = (url: string): Attachment => ({ id: "40", filename: "fixture.bin", size: 3, flags: 0, url })
        const apiVersioned = make("https://api.community.example/root/v1/channels/20/attachments/40/fixture.bin")
        const apiUnversioned = make("https://api.community.example/root/channels/20/attachments/40/fixture.bin")
        const media = make("https://media.community.example/attachments/20/40/fixture.bin")

        expect(await api.download(apiVersioned, 10)).toEqual(new Uint8Array([7, 8, 9]))
        expect(await api.download(apiUnversioned, 10)).toEqual(new Uint8Array([7, 8, 9]))
        expect(await api.download(media, 10)).toEqual(new Uint8Array([7, 8, 9]))
        if (mode === "default") {
            const first = await api.stream(apiVersioned, { maxBytes: 10 })[Symbol.asyncIterator]().next()
            expect(first).toMatchObject({ done: false, value: { value: new Uint8Array([7, 8, 9]) } })
        } else {
            const first = await Effect.runPromise(
                Stream.runHead(api.native!.attachments.stream(apiVersioned, { maxBytes: 10 })),
            )
            expect(first).toMatchObject({ _tag: "Some", value: new Uint8Array([7, 8, 9]) })
        }

        expect(seen).toEqual([
            {
                url: apiVersioned.url,
                authorization: "Bot fixture-only-not-a-credential",
                redirect: "error",
            },
            {
                url: apiUnversioned.url,
                authorization: "Bot fixture-only-not-a-credential",
                redirect: "error",
            },
            {
                url: media.url,
                authorization: null,
                redirect: "error",
            },
            {
                url: apiVersioned.url,
                authorization: "Bot fixture-only-not-a-credential",
                redirect: "error",
            },
        ])

        // A redirect fails without ever following or leaking authorization to a redirect target
        await expect(
            api.download(make("https://api.community.example/root/v1/channels/20/attachments/40/redirect.bin"), 10),
        ).rejects.toMatchObject({ _tag: "AttachmentDownloadError", reason: "network" })
        const clientUrl = "https://chat.community.example/api/channels/20/attachments/40/fixture.bin?mid=10"
        for (const url of [clientUrl, clientUrl.replace("/channels", "/v1/channels")]) {
            expect(await api.download(make(url), 10)).toEqual(new Uint8Array([7, 8, 9]))
            expect(seen.at(-1)).toEqual({ url, authorization: "Bot fixture-only-not-a-credential", redirect: "error" })
        }
        await expect(
            api.download(make(clientUrl.replace("fixture.bin", "redirect.bin").split("?")[0]!), 10),
        ).rejects.toMatchObject({ _tag: "AttachmentDownloadError", reason: "network" })
        const beforeUntrusted = seen.length
        for (const badUrl of [
            "https://chat.community.example/channels/20/attachments/40/fixture.bin",
            "https://chat.community.example/api/channels/20/messages",
            "https://chat.community.example/api/channels/20/attachments/40/a/../b",
            "https://chat.community.example/api/channels/20/attachments/40/a%2fb",
            "https://chat.community.example/api/channels/bad/attachments/40/fixture.bin",
            "https://chat.community.example/attachments/20/40/fixture.bin",
            "http://chat.community.example/api/channels/20/attachments/40/fixture.bin",
            "https://chat.community.example:8443/api/channels/20/attachments/40/fixture.bin",
            "https://user@chat.community.example/api/channels/20/attachments/40/fixture.bin",
            "https://sub.chat.community.example/api/channels/20/attachments/40/fixture.bin",
            "https://chat.community.example/root/channels/20/attachments/40/fixture.bin",
            "https://api.community.example/api/channels/20/attachments/40/fixture.bin",
            "https://api.community.example/root/v1/channels/20/messages",
            "https://api.community.example/v1/channels/20/attachments/40/fixture.bin",
            "https://api.community.example/root/v1/channels/20/attachments/40/a/../b",
            "https://api.community.example/root/v1/channels/20/attachments/40/a//b",
            "https://api.community.example/root/v1/channels/20/attachments/40/..",
            "https://api.community.example/root/v1/channels/20/attachments/40/%2e%2e",
            "https://api.community.example/root/v1/channels/20/attachments/40/a%2fb",
            "https://api.community.example/root/v1/channels/bad/attachments/40/fixture.bin",
            "https://other.example/root/v1/channels/20/attachments/40/fixture.bin",
        ])
            await expect(api.download(make(badUrl), 10)).rejects.toMatchObject({
                _tag: "AttachmentDownloadError",
                reason: "untrustedUrl",
            })
        expect(seen).toHaveLength(beforeUntrusted)

        // An instance that lists no usable client address trusts only its public one
        for (const missing of [
            undefined,
            "http://chat.community.example/api",
            "https://user@chat.community.example/api",
        ]) {
            clientApi = missing
            const other = await driver(mode, { instance: { url: "https://community.example" } })
            await expect(other.download(make(clientUrl), 10)).rejects.toMatchObject({ reason: "untrustedUrl" })
            expect(await other.download(apiVersioned, 10)).toEqual(new Uint8Array([7, 8, 9]))
        }
    },
)

const usedStream = {
    _tag: "AttachmentDownloadError",
    reason: "input",
    inputValidation: { path: "stream", constraint: "relationship" },
} as const

test.each(modes)("%s streams attachment chunks lazily, one time, and releases an early consumer", async (mode) => {
    const input: Attachment = {
        id: "40",
        filename: "fixture.bin",
        size: 99,
        flags: 0,
        url: "https://fluxerusercontent.com/attachments/20/40/fixture.bin?capability=fixture",
    }
    let fetches = 0
    let cancelled = 0
    transport({
        download: async () => {
            fetches++
            return new Response(
                chunks([new Uint8Array([4, 5]), new Uint8Array([6])], () => cancelled++),
                { status: 200 },
            )
        },
    })
    const api = await driver(mode)
    if (mode === "default") {
        const stream = api.stream(input, { maxBytes: 3 })
        expect(fetches).toBe(0)
        const iterator = stream[Symbol.asyncIterator]()
        const first = await iterator.next()
        expect(first).toMatchObject({ done: false, value: { value: new Uint8Array([4, 5]) } })
        expect(fetches).toBe(1)
        await iterator.return?.()
        await vi.waitFor(() => expect(cancelled).toBe(1))
        // A used stream never downloads again, so its failure names a new stream instead of a retry
        const repeated = await stream[Symbol.asyncIterator]().next()
        expect(repeated).toMatchObject({ value: { error: usedStream } })
        expect(errors.isRetryable((repeated.value as { readonly error?: unknown } | undefined)?.error)).toBe(false)
    } else {
        const stream = api.native!.attachments.stream(input, { maxBytes: 3 })
        expect(fetches).toBe(0)
        const first = await Effect.runPromise(Stream.runHead(stream))
        expect(first).toMatchObject({ _tag: "Some", value: new Uint8Array([4, 5]) })
        await vi.waitFor(() => expect(cancelled).toBe(1))
        const repeated = await Effect.runPromise(Effect.flip(Stream.runHead(stream)))
        expect(repeated).toMatchObject(usedStream)
        expect(errors.isRetryable(repeated)).toBe(false)
    }
    expect(fetches).toBe(1)
})

test.each(modes)(
    "%s rejects streamed header and runtime byte overages without reading beyond its limit",
    async (mode) => {
        const input: Attachment = {
            id: "40",
            filename: "fixture.bin",
            size: 0,
            flags: 0,
            url: "https://fluxerusercontent.com/attachments/20/40/fixture.bin?capability=fixture",
        }
        let call = 0
        transport({
            download: async () => {
                call++
                return call === 1
                    ? new Response(chunks([new Uint8Array([1])]), { headers: { "content-length": "3" } })
                    : new Response(chunks([new Uint8Array([1]), new Uint8Array([2])]))
            },
        })
        const api = await driver(mode)
        if (mode === "default") {
            const header = await api.stream(input, { maxBytes: 2 })[Symbol.asyncIterator]().next()
            expect(header).toMatchObject({ value: { error: { reason: "tooLarge" } } })
            const iterator = api.stream(input, { maxBytes: 1 })[Symbol.asyncIterator]()
            expect(await iterator.next()).toMatchObject({ value: { value: new Uint8Array([1]) } })
            expect(await iterator.next()).toMatchObject({ value: { error: { reason: "tooLarge" } } })
        } else {
            const header = await Effect.runPromise(
                Effect.flip(Stream.runDrain(api.native!.attachments.stream(input, { maxBytes: 2 }))),
            )
            expect(header).toMatchObject({ reason: "tooLarge" })
            const runtime = await Effect.runPromise(
                Effect.flip(Stream.runDrain(api.native!.attachments.stream(input, { maxBytes: 1 }))),
            )
            expect(runtime).toMatchObject({ reason: "tooLarge" })
        }
    },
)

test.each(modes)("%s releases an idle attachment stream during client shutdown", async (mode) => {
    const input: Attachment = {
        id: "40",
        filename: "fixture.bin",
        size: 0,
        flags: 0,
        url: "https://fluxerusercontent.com/attachments/20/40/fixture.bin?capability=fixture",
    }
    let cancelled = 0
    transport({
        download: async () => new Response(chunks([new Uint8Array([1]), new Uint8Array([2])], () => cancelled++)),
    })
    const api = await driver(mode)
    let consumption: Promise<unknown> | undefined
    const pause = Promise.withResolvers<void>()
    const delivered = Promise.withResolvers<void>()
    if (mode === "default") {
        const iterator = api.stream(input, { maxBytes: 2 })[Symbol.asyncIterator]()
        await iterator.next()
    } else {
        consumption = Effect.runPromise(
            typedResult(
                Stream.runForEach(api.native!.attachments.stream(input, { maxBytes: 2 }), () =>
                    Effect.promise(() => {
                        delivered.resolve()
                        return pause.promise
                    }),
                ),
            ),
        )
        await delivered.promise
    }
    await api.close()
    pause.resolve()
    if (consumption) expect(await consumption).toMatchObject({ failure: { _tag: "ClientClosedError" } })
    expect(cancelled).toBe(1)
})

// Shutdown while media is opening or reading is the client's closure, not a retryable network failure
test.each(
    modes.flatMap((mode) =>
        (["download opening", "download body", "stream opening"] as const).map((phase) => ({ mode, phase })),
    ),
)("$mode reports client closure when shutdown interrupts $phase", async ({ mode, phase }) => {
    const entered = Promise.withResolvers<void>()
    transport({
        download: async (_url, init) => {
            const aborted = (fail: (reason: unknown) => void) =>
                init.signal!.addEventListener("abort", () => fail(init.signal!.reason), { once: true })
            if (phase.endsWith("opening"))
                return new Promise<Response>((_resolve, reject) => {
                    aborted(reject)
                    entered.resolve()
                })
            return new Response(
                new ReadableStream({
                    start: (controller) => aborted((reason) => controller.error(reason)),
                    pull: () => entered.resolve(),
                }),
            )
        },
    })
    const api = await driver(mode)
    const input = mediaInput()
    const work: Promise<unknown> = phase.startsWith("stream")
        ? drain(api, mode, input, { maxBytes: 10 }).then((result) => result.error)
        : api.download(input, 10).then(
              () => expect.fail("Expected the download to fail"),
              (error: unknown) => error,
          )
    await entered.promise
    await api.close()
    const failure = await work
    expect(failure).toMatchObject({ _tag: "ClientClosedError" })
    expect(errors.isRetryable(failure)).toBe(false)
})

test.each(modes)("%s rejects untrusted streamed media before a credential-free GET", async (mode) => {
    const input: Attachment = {
        id: "40",
        filename: "fixture.bin",
        size: 1,
        flags: 0,
        url: "https://other.test/attachments/20/40",
    }
    const fetch = transport()
    const api = await driver(mode)
    if (mode === "default") {
        const result = await api.stream(input, { maxBytes: 1 })[Symbol.asyncIterator]().next()
        expect(result).toMatchObject({ value: { error: { reason: "untrustedUrl" } } })
    } else {
        const result = await Effect.runPromise(
            Effect.flip(Stream.runDrain(api.native!.attachments.stream(input, { maxBytes: 1 }))),
        )
        expect(result).toMatchObject({ reason: "untrustedUrl" })
    }
    expect(fetch.mock.calls).toHaveLength(1)
})

test.each(modes)("%s cancels a pending streamed read and admits a later stream", async (mode) => {
    const input: Attachment = {
        id: "40",
        filename: "fixture.bin",
        size: 1,
        flags: 0,
        url: "https://fluxerusercontent.com/attachments/20/40/fixture.bin",
    }
    let release: (() => void) | undefined
    let starts = 0
    transport({
        download: async () => {
            starts++
            if (starts > 1) return new Response(new Uint8Array([9]))
            return new Response(new ReadableStream({ pull: () => new Promise<void>((resolve) => (release = resolve)) }))
        },
    })
    const api = await driver(mode)
    const controller = new AbortController()
    if (mode === "default") {
        const iterator = api.stream(input, { maxBytes: 1, signal: controller.signal })[Symbol.asyncIterator]()
        const pending = iterator.next()
        await vi.waitFor(() => expect(release).toBeTypeOf("function"))
        controller.abort()
        await expect(pending).resolves.toMatchObject({ value: { error: { _tag: "CancelledError" } } })
        const later = await api.stream(input, { maxBytes: 1 })[Symbol.asyncIterator]().next()
        expect(later).toMatchObject({ value: { value: new Uint8Array([9]) } })
    } else {
        const pending = Effect.runPromiseExit(Stream.runDrain(api.native!.attachments.stream(input, { maxBytes: 1 })), {
            signal: controller.signal,
        })
        await vi.waitFor(() => expect(release).toBeTypeOf("function"))
        controller.abort()
        const exit = await pending
        expect(Exit.isFailure(exit)).toBe(true)
        const later = await Effect.runPromise(Stream.runHead(api.native!.attachments.stream(input, { maxBytes: 1 })))
        expect(later).toMatchObject({ value: new Uint8Array([9]) })
    }
    release?.()
})

test("default pre-aborted streamed signal yields CancelledError without a request", async () => {
    const input: Attachment = {
        id: "40",
        filename: "fixture.bin",
        size: 1,
        flags: 0,
        url: "https://fluxerusercontent.com/attachments/20/40/fixture.bin",
    }
    const fetch = transport({ download: async () => new Response(new Uint8Array([1])) })
    const api = await driver("default")
    const controller = new AbortController()
    controller.abort()
    const aborted = api.stream(input, { maxBytes: 1, signal: controller.signal })[Symbol.asyncIterator]()
    await expect(aborted.next()).resolves.toMatchObject({ value: { error: { _tag: "CancelledError" } } })
    expect(fetch.mock.calls).toHaveLength(0)
})

test.each(modes)("%s composes a bounded streamed download into one finite upload", async (mode) => {
    const input: Attachment = {
        id: "40",
        filename: "fixture.bin",
        size: 0,
        flags: 0,
        url: "https://fluxerusercontent.com/attachments/20/40/fixture.bin?capability=fixture",
    }
    const uploaded: Uint8Array[] = []
    transport({
        download: async () => new Response(chunks([new Uint8Array([7]), new Uint8Array([8])])),
        put: async (init) => {
            uploaded.push(await readBytes(init))
            return new Response(null, { status: 200 })
        },
    })
    const api = await driver(mode)
    if (mode === "default") {
        const iterator = api.stream(input, { maxBytes: 2 })[Symbol.asyncIterator]()
        const reader = {
            async read() {
                const next = await iterator.next()
                if (next.done) return { done: true as const }
                if (next.value.isErr()) throw next.value.error
                return { done: false as const, value: next.value.value }
            },
            async cancel() {
                await iterator.return?.()
            },
            releaseLock() {},
        }
        await api.send({ attachments: [{ stream: { getReader: () => reader }, size: 2, filename: "copied.bin" }] })
    } else {
        const readable = Stream.toReadableStream(api.native!.attachments.stream(input, { maxBytes: 2 }))
        await api.send({ attachments: [{ stream: readable, size: 2, filename: "copied.bin" }] })
    }
    expect(uploaded).toEqual([new Uint8Array([7, 8])])
})

const streamInput: Attachment = {
    id: "40",
    filename: "fixture.bin",
    size: 1,
    flags: 0,
    url: "https://fluxerusercontent.com/attachments/20/40/fixture.bin",
}

function lazyCopySource(api: Awaited<ReturnType<typeof driver>>, mode: Mode, input = streamInput) {
    if (mode === "native") {
        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
        return {
            getReader: () => ({
                read: () => {
                    reader ??= Stream.toReadableStream(
                        api.native!.attachments.stream(input, { maxBytes: 2 }),
                    ).getReader()
                    return reader.read()
                },
                cancel: async () => {
                    await reader?.cancel()
                },
                releaseLock: () => reader?.releaseLock(),
            }),
        }
    }
    const iterator = api.stream(input, { maxBytes: 2 })[Symbol.asyncIterator]()
    return {
        getReader: () => ({
            read: async () => {
                const next = await iterator.next()
                if (next.done) return { done: true as const }
                if (next.value.isErr()) throw next.value.error
                return { done: false as const, value: next.value.value }
            },
            cancel: async () => {
                await iterator.return?.()
            },
            releaseLock() {},
        }),
    }
}

test.each(modes.flatMap((mode) => [true, false].map((presigned) => [mode, presigned] as const)))(
    "%s admits source GETs when four lazy copy writes hold their HTTP slots (presigned: %s)",
    async (mode, presigned) => {
        // SDK time stands still, so no deadline can end the copies before their source GETs are admitted
        sdkClock()
        let writes = 0
        let downloads = 0
        let messages = 0
        const started = Promise.withResolvers<void>()
        const pull = Promise.withResolvers<void>()
        const uploaded: Uint8Array[] = []
        const fetch = transport({
            presignedAttachmentUploads: presigned,
            download: async () => {
                downloads++
                return new Response(chunks([new Uint8Array([7]), new Uint8Array([8])]))
            },
            put: async (init) => {
                uploaded.push(await readBytes(init))
                return new Response(null, { status: 200 })
            },
            message: async () => {
                messages++
                return Response.json(wire())
            },
        })
        vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
            if (init.method === "PUT" || (!presigned && init.method === "POST" && url.endsWith("/messages"))) {
                if (++writes === 4) started.resolve()
                await pull.promise
            }
            return fetch(url, init)
        })
        const api = await driver(mode)
        const copies = Array.from({ length: 4 }, () =>
            api.send({ attachments: [{ stream: lazyCopySource(api, mode), size: 2, filename: "copied.bin" }] }),
        )
        let finished = 0
        const settled = Promise.allSettled(copies.map((copy) => copy.finally(() => finished++)))
        await started.promise
        expect(downloads).toBe(0)
        pull.resolve()
        // A source GET that waits for a write's slot never runs, so the copies stop making progress
        await hostTurnsUntil(() => finished === 4)
        const results = await settled
        expect(results.map((result) => result.status)).toEqual(Array(4).fill("fulfilled"))
        expect(downloads).toBe(4)
        expect(messages).toBe(4)
        if (presigned) expect(uploaded).toEqual(Array.from({ length: 4 }, () => new Uint8Array([7, 8])))
    },
)

test.each(modes)(
    "%s releases active and queued lazy copies during overlapping cancellation and shutdown",
    async (mode) => {
        let downloads = 0
        let cancelled = 0
        let released = 0
        let messages = 0
        const reading = Promise.withResolvers<void>()
        transport({
            download: async () => {
                downloads++
                const pending = Promise.withResolvers<void>()
                const body = new ReadableStream<Uint8Array>(
                    {
                        pull: () => {
                            if (downloads === 4) reading.resolve()
                            return pending.promise
                        },
                        cancel: () => {
                            cancelled++
                            pending.resolve()
                        },
                    },
                    { highWaterMark: 0 },
                )
                const acquire = body.getReader.bind(body)
                vi.spyOn(body, "getReader").mockImplementation(() => {
                    const reader = acquire()
                    const release = reader.releaseLock.bind(reader)
                    vi.spyOn(reader, "releaseLock").mockImplementation(() => {
                        released++
                        release()
                    })
                    return reader
                })
                return new Response(body)
            },
            put: async (init) => {
                await readBytes(init)
                return new Response(null, { status: 200 })
            },
            message: async () => {
                messages++
                return Response.json(wire())
            },
        })
        const api = await driver(mode)
        const controller = new AbortController()
        const settled = Promise.allSettled(
            Array.from({ length: 8 }, (_, index) =>
                api.send(
                    { attachments: [{ stream: lazyCopySource(api, mode), size: 2, filename: "copied.bin" }] },
                    2000,
                    index === 0 ? controller.signal : undefined,
                ),
            ),
        )
        await reading.promise
        const extraDownload = Promise.allSettled([api.download(streamInput, 2)])
        await vi.waitFor(() => expect(api.diagnostics().rest.queuedRequests).toBe(5))
        expect(downloads).toBe(4)
        expect(api.diagnostics()).toMatchObject({
            rest: { activeRequests: 8, activeCapacity: 8, queuedRequests: 5 },
        })
        controller.abort()
        await Promise.all([api.close(), api.close()])
        expect((await settled).map((result) => result.status)).toEqual(Array(8).fill("rejected"))
        expect((await extraDownload)[0]?.status).toBe("rejected")
        expect(downloads).toBe(4)
        expect(cancelled).toBe(4)
        expect(released).toBe(4)
        expect(messages).toBe(0)
        expect(api.diagnostics()).toMatchObject({
            rest: { activeRequests: 0, queuedRequests: 0, queuedJsonBytes: 0 },
            uploads: { reservedBytes: 0 },
        })
    },
)

test.each(modes)("%s recovers a cancelled concurrent streamed copy through owned loopback HTTP", async (mode) => {
    let origin = ""
    let downloads = 0
    let messages = 0
    let sourceCloses = 0
    const sourceResponses: ServerResponse[] = []
    const uploaded: Uint8Array[] = []
    // A dedicated server, because the cancelled copy aborts its upload body and startRestServer requires complete bodies
    const server = createServer(async (request, response) => {
        const path = new URL(request.url ?? "/", origin).pathname
        if (path === "/.well-known/fluxer") {
            const document = instanceDocument(true)
            response.setHeader("content-type", "application/json")
            response.end(
                JSON.stringify({
                    ...document,
                    endpoints: Object.fromEntries(
                        Object.keys(document.endpoints).map((key) => [
                            key,
                            key === "gateway" ? origin.replace("http:", "ws:") : origin,
                        ]),
                    ),
                }),
            )
            return
        }
        if (path.startsWith("/attachments/")) {
            downloads++
            sourceResponses.push(response)
            response.on("close", () => sourceCloses++)
            response.writeHead(200, { "content-length": "2" })
            response.write(new Uint8Array([7]))
            return
        }
        const parts: Buffer[] = []
        try {
            for await (const part of request) parts.push(part)
        } catch {
            response.destroy()
            return
        }
        const bytes = Buffer.concat(parts)
        if (request.method === "PUT") {
            uploaded.push(new Uint8Array(bytes))
            response.end()
            return
        }
        response.setHeader("content-type", "application/json")
        if (path.endsWith("/attachments")) {
            const body = JSON.parse(bytes.toString())
            response.end(
                JSON.stringify({
                    attachments: body.attachments.map((file: any) => ({
                        ...file,
                        upload_mode: "singlepart",
                        upload_filename: "fixture",
                        upload_url: `${origin}/uploads/fixture`,
                    })),
                }),
            )
            return
        }
        if (path.endsWith("/messages")) {
            messages++
            response.end(JSON.stringify(wire()))
            return
        }
        response.statusCode = 404
        response.end()
    })
    server.listen(0, await fixtureHost())
    await once(server, "listening")
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("Missing copy fixture address")
    origin = `http://${address.address}:${address.port}`
    try {
        const api = await driver(mode, { instance: { url: origin, allowInsecure: true } })
        const input = { ...streamInput, url: `${origin}/attachments/20/40/fixture.bin` }
        const controller = new AbortController()
        const send = (signal?: AbortSignal) =>
            api.send(
                {
                    attachments: [{ stream: lazyCopySource(api, mode, input), size: 2, filename: "copied.bin" }],
                },
                2000,
                signal,
            )
        const first = send(controller.signal)
        const cancelled = expectCancelled(mode, first)
        const siblings = Array.from({ length: 3 }, () => send())
        const siblingsSettled = Promise.all(siblings)
        await vi.waitFor(() => expect(downloads).toBe(4))
        controller.abort()
        await cancelled
        await vi.waitFor(() => expect(sourceCloses).toBe(1))
        const later = send()
        await vi.waitFor(() => expect(downloads).toBe(5))
        for (const response of sourceResponses) if (!response.destroyed) response.end(new Uint8Array([8]))
        await Promise.all([siblingsSettled, later])
        expect(messages).toBe(4)
        expect(uploaded).toEqual(Array.from({ length: 4 }, () => new Uint8Array([7, 8])))
        await api.close()
        expect(api.diagnostics()).toMatchObject({
            rest: { activeRequests: 0, queuedRequests: 0, queuedJsonBytes: 0 },
            uploads: { reservedBytes: 0 },
        })
    } finally {
        server.closeAllConnections()
        await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    expect(server.listening).toBe(false)
})

test.each(modes)("%s cancels streaming GET acquisition and awaits a late response body", async (mode) => {
    const entered = Promise.withResolvers<AbortSignal>()
    const response = Promise.withResolvers<Response>()
    let cancelled = false
    transport({
        download: async (_url, init) => {
            entered.resolve(init.signal as AbortSignal)
            return response.promise
        },
    })
    const api = await driver(mode)
    const controller = new AbortController()
    let settled = false
    const pending =
        mode === "default"
            ? api.stream(streamInput, { maxBytes: 1, signal: controller.signal })[Symbol.asyncIterator]().next()
            : Effect.runPromiseExit(Stream.runDrain(api.native!.attachments.stream(streamInput, { maxBytes: 1 })), {
                  signal: controller.signal,
              })
    void pending.then(() => {
        settled = true
    })
    const signal = await entered.promise
    controller.abort()
    try {
        await vi.waitFor(() => expect(signal.aborted).toBe(true))
        expect(settled).toBe(false)
    } finally {
        response.resolve(
            new Response(
                new ReadableStream({
                    cancel: () => {
                        cancelled = true
                    },
                }),
            ),
        )
    }
    const result = await pending
    expect(cancelled).toBe(true)
    if (mode === "default") expect(result).toMatchObject({ value: { error: { _tag: "CancelledError" } } })
    else
        expect(
            Exit.isFailure(result as Exit.Exit<unknown, unknown>) &&
                Cause.hasInterruptsOnly((result as Exit.Failure<unknown, unknown>).cause),
        ).toBe(true)
})

test.each(modes)(
    "%s streaming cancellation during discovery releases the bootstrap before completion",
    async (mode) => {
        const entered = Promise.withResolvers<void>()
        const response = Promise.withResolvers<Response>()
        let cancelled = false
        const fetch = transport({
            discovery: async () => {
                entered.resolve()
                return response.promise
            },
        })
        const api = await driver(mode)
        const controller = new AbortController()
        const pending =
            mode === "default"
                ? api.stream(streamInput, { maxBytes: 1, signal: controller.signal })[Symbol.asyncIterator]().next()
                : Effect.runPromiseExit(Stream.runDrain(api.native!.attachments.stream(streamInput, { maxBytes: 1 })), {
                      signal: controller.signal,
                  })
        await entered.promise
        controller.abort()
        response.resolve(
            new Response(
                new ReadableStream({
                    cancel: () => {
                        cancelled = true
                    },
                }),
            ),
        )
        await pending
        expect(cancelled).toBe(true)
        expect(fetch).toHaveBeenCalledTimes(1)
    },
)

test.each(
    modes.flatMap(
        (mode) =>
            [
                [mode, "idle"],
                [mode, "reading"],
            ] as const,
    ),
)("%s streamed deadline closes an %s consumer without another pull", async (mode, phase) => {
    fakeHostTime()
    const cancelled = Promise.withResolvers<void>()
    const pause = Promise.withResolvers<void>()
    let closed = false
    let idle = false
    let pulls = 0
    transport({
        download: async () =>
            new Response(
                new ReadableStream({
                    start: (controller) => {
                        if (phase === "idle") controller.enqueue(new Uint8Array([1]))
                    },
                    // An empty body's first pull fills its queue, so a second pull means a read is waiting
                    pull: () => {
                        pulls++
                    },
                    cancel: () => {
                        closed = true
                        cancelled.resolve()
                    },
                }),
            ),
    })
    const api = await driver(mode)
    let pending: Promise<unknown>
    if (mode === "default") {
        const iterator = api.stream(streamInput, { maxBytes: 2, timeoutMs: 100 })[Symbol.asyncIterator]()
        if (phase === "idle") {
            await iterator.next()
            idle = true
        }
        pending = phase === "idle" ? cancelled.promise.then(() => iterator.next()) : iterator.next()
    } else {
        const stream = api.native!.attachments.stream(streamInput, { maxBytes: 2, timeoutMs: 100 })
        pending = Effect.runPromise(
            typedResult(
                Stream.runForEach(stream, () => {
                    idle = true
                    return phase === "idle" ? Effect.promise(() => pause.promise) : Effect.void
                }),
            ),
        )
    }
    try {
        // Expire only once the consumer holds its chunk or waits for the next one
        await hostTurnsUntil(() => (phase === "idle" ? idle : pulls >= 2))
        await vi.advanceTimersByTimeAsync(99)
        expect(closed).toBe(false)
        await vi.advanceTimersByTimeAsync(1)
        await hostTurnsUntil(() => closed)
    } finally {
        pause.resolve()
    }
    const result = await pending
    expect(result).toMatchObject(
        mode === "default" ? { value: { error: { reason: "timeout" } } } : { failure: { reason: "timeout" } },
    )
})

test("default return interrupts a pending pull and never-started streams own no signal listener", async () => {
    const entered = Promise.withResolvers<void>()
    let cancelled = 0
    transport({
        download: async () =>
            new Response(
                new ReadableStream({
                    pull: () => {
                        entered.resolve()
                    },
                    cancel: () => {
                        cancelled++
                    },
                }),
            ),
    })
    const api = await driver("default")
    const controller = new AbortController()
    const add = vi.spyOn(controller.signal, "addEventListener")
    const remove = vi.spyOn(controller.signal, "removeEventListener")
    const iterator = api.stream(streamInput, { maxBytes: 1, signal: controller.signal })[Symbol.asyncIterator]()
    expect(add).not.toHaveBeenCalled()
    const unused = api.stream(streamInput, { maxBytes: 1, signal: controller.signal })[Symbol.asyncIterator]()
    await unused.return?.()
    expect(add).not.toHaveBeenCalled()
    const pending = iterator.next()
    await entered.promise
    await iterator.return?.()
    await pending
    expect(cancelled).toBe(1)
    expect(remove).toHaveBeenCalledTimes(add.mock.calls.length)
})

test.each(modes)("%s preserves sanitized streamed response cleanup defects", async (mode) => {
    const marker = "private-reader-secret"
    transport({
        download: async () =>
            new Response(
                new ReadableStream({
                    cancel: () => {
                        throw new Error(marker)
                    },
                }),
                { status: 403 },
            ),
    })
    const api = await driver(mode)
    if (mode === "default") {
        const rejected = api.stream(streamInput, { maxBytes: 1 })[Symbol.asyncIterator]().next()
        await expect(rejected).rejects.toBeInstanceOf(SdkDefect)
        await rejected.catch((error) => expect(String(error)).not.toContain(marker))
    } else {
        const exit = await Effect.runPromiseExit(
            Stream.runDrain(api.native!.attachments.stream(streamInput, { maxBytes: 1 })),
        )
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
            // Effect turns a typed failure beside a defect into a defect that keeps its value
            expect(exit.cause.reasons).toMatchObject([
                { _tag: "Die", defect: { _tag: "AttachmentDownloadError", reason: "response", status: 403 } },
                { _tag: "Die", defect: { name: "AttachmentStreamCleanupError" } },
            ])
            expect(Cause.pretty(exit.cause)).toContain(marker)
        }
    }
})

test("default overlapping streaming pulls do not read twice or cancel the first pull", async () => {
    const ready = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array<ArrayBuffer>>>()
    let cancellations = 0
    transport({
        download: async () =>
            new Response(
                new ReadableStream<Uint8Array<ArrayBuffer>>({
                    start: (controller) => ready.resolve(controller),
                    cancel: () => {
                        cancellations++
                    },
                }),
            ),
    })
    const api = await driver("default")
    const iterator = api.stream(streamInput, { maxBytes: 2 })[Symbol.asyncIterator]()
    const first = iterator.next()
    const controller = await ready.promise
    await expect(iterator.next()).resolves.toMatchObject({ value: { error: { reason: "busy" } } })
    expect(cancellations).toBe(0)
    controller.enqueue(new Uint8Array([1]))
    await expect(first).resolves.toMatchObject({ value: { value: new Uint8Array([1]) } })
    controller.close()
    await expect(iterator.next()).resolves.toMatchObject({ done: true })
})

test("observing one streamed cleanup defect does not discard another abandoned source's failure", async () => {
    transport({
        download: async () =>
            new Response(
                new ReadableStream({
                    start: (controller) => controller.enqueue(new Uint8Array([1])),
                    cancel: () => {
                        throw new Error("private cleanup")
                    },
                }),
            ),
    })
    const client = createClient({ token: "fixture-only-not-a-credential" })
    const controllers = [new AbortController(), new AbortController()]
    const iterators = controllers.map((controller) =>
        client.attachments.stream(streamInput, { maxBytes: 2, signal: controller.signal })[Symbol.asyncIterator](),
    )
    try {
        await Promise.all(iterators.map((iterator) => iterator.next()))
        controllers.forEach((controller) => controller.abort())
        await turn()
        await expect(iterators[0]!.next()).rejects.toBeInstanceOf(SdkDefect)
        // The abandoned source's defect reaches shutdown without the private cleanup text
        const retained: unknown = await Promise.resolve(client.shutdown()).then(
            () => expect.fail("Expected shutdown to report the abandoned cleanup defect"),
            (error: unknown) => error,
        )
        expect(retained).toBeInstanceOf(SdkDefect)
        expect(String(retained)).not.toContain("private cleanup")
        // The thrown value itself is kept for describeError and the reasons
        expect((retained as SdkDefect).reasons).toEqual([
            expect.objectContaining({
                kind: "Defect",
                origin: "sdk",
                defect: expect.objectContaining({ cause: expect.objectContaining({ message: "private cleanup" }) }),
            }),
        ])
    } finally {
        await Promise.resolve(client.shutdown()).catch(() => undefined)
    }
})

test("default idle streaming shutdown removes the caller signal listener", async () => {
    transport({
        download: async () =>
            new Response(new ReadableStream({ start: (controller) => controller.enqueue(new Uint8Array([1])) })),
    })
    const api = await driver("default")
    const controller = new AbortController()
    const add = vi.spyOn(controller.signal, "addEventListener")
    const remove = vi.spyOn(controller.signal, "removeEventListener")
    await api.stream(streamInput, { maxBytes: 2, signal: controller.signal })[Symbol.asyncIterator]().next()
    await api.close()
    expect(add).toHaveBeenCalledTimes(1)
    expect(remove).toHaveBeenCalledTimes(1)
})

test("native streaming interruption retains a neutral reader cleanup defect", async () => {
    const reading = Promise.withResolvers<void>()
    const cancelEntered = Promise.withResolvers<void>()
    const releaseCancel = Promise.withResolvers<void>()
    const marker = "private stream interruption secret"
    transport({
        download: async () =>
            new Response(
                new ReadableStream({
                    pull: () => {
                        reading.resolve()
                    },
                    cancel: async () => {
                        cancelEntered.resolve()
                        await releaseCancel.promise
                        throw new Error(marker)
                    },
                }),
            ),
    })
    const api = await driver("native")
    const controller = new AbortController()
    let finished = false
    const pending = Effect.runPromiseExit(
        Stream.runDrain(api.native!.attachments.stream(streamInput, { maxBytes: 1 })),
        { signal: controller.signal },
    )
    void pending.then(() => {
        finished = true
    })
    await reading.promise
    controller.abort()
    await cancelEntered.promise
    expect(finished).toBe(false)
    releaseCancel.resolve()
    const exit = await pending
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
        expect(Cause.hasInterrupts(exit.cause)).toBe(true)
        expect(Cause.hasDies(exit.cause)).toBe(true)
        expect(Cause.pretty(exit.cause)).toContain(marker)
    }
})

test.each(modes)(
    "%s early streaming exit releases a real HTTP response without treating its own abort as a defect",
    async (mode) => {
        let closed = false
        const fixture = await loopbackDownloadFixture((response) => {
            response.writeHead(200)
            response.write("chunk")
            response.once("close", () => {
                closed = true
            })
        })
        const api = await driver(mode, { instance: { url: fixture.origin, allowInsecure: true } })
        const input = { ...streamInput, url: `${fixture.origin}/attachments/20/40/fixture.bin` }
        try {
            if (mode === "default") {
                const iterator = api.stream(input, { maxBytes: 10 })[Symbol.asyncIterator]()
                await iterator.next()
                await iterator.return?.()
            } else await Effect.runPromise(Stream.runHead(api.native!.attachments.stream(input, { maxBytes: 10 })))
            await vi.waitFor(() => expect(closed).toBe(true))
        } finally {
            await api.close()
            await fixture.close()
        }
    },
)

test.each(modes)("%s keeps a real declared-size download rejection expected after body cleanup", async (mode) => {
    let closed = false
    const fixture = await loopbackDownloadFixture((response) => {
        response.writeHead(200, { "content-length": "8" })
        response.flushHeaders()
        response.write("body")
        response.once("close", () => {
            closed = true
        })
    })
    const api = await driver(mode, { instance: { url: fixture.origin, allowInsecure: true } })
    const input: Attachment = {
        id: "40",
        filename: "fixture.bin",
        size: 8,
        flags: 0,
        url: `${fixture.origin}/attachments/20/40/fixture.bin?capability=fixture`,
    }
    try {
        if (mode === "default") {
            await expect(api.download(input, 3)).rejects.toMatchObject({
                _tag: "AttachmentDownloadError",
                reason: "tooLarge",
            })
        } else {
            const exit = await Effect.runPromiseExit(api.native!.attachments.download(input, { maxBytes: 3 }))
            expect(Exit.isFailure(exit)).toBe(true)
            if (Exit.isFailure(exit)) {
                const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail")
                expect(failure).toMatchObject({ _tag: "Fail" })
                if (failure?._tag === "Fail")
                    expect(failure.error).toMatchObject({ _tag: "AttachmentDownloadError", reason: "tooLarge" })
                expect(Cause.hasDies(exit.cause)).toBe(false)
            }
        }
        await vi.waitFor(() => expect(closed).toBe(true))
    } finally {
        await api.close()
        await fixture.close()
    }
})

test.each(modes)("%s keeps real response-reader cancellation free of cleanup defects", async (mode) => {
    let sent!: () => void
    const sentFirstBodyBytes = new Promise<void>((resolve) => {
        sent = resolve
    })
    let closed = false
    const fixture = await loopbackDownloadFixture((response) => {
        response.writeHead(200, { "content-length": "8" })
        response.flushHeaders()
        response.write("body", sent)
        response.once("close", () => {
            closed = true
        })
    })
    const api = await driver(mode, { instance: { url: fixture.origin, allowInsecure: true } })
    const input: Attachment = {
        id: "40",
        filename: "fixture.bin",
        size: 8,
        flags: 0,
        url: `${fixture.origin}/attachments/20/40/fixture.bin?capability=fixture`,
    }
    const controller = new AbortController()
    try {
        if (mode === "default") {
            const pending = api.download(input, 8, controller.signal)
            await sentFirstBodyBytes
            await turn()
            controller.abort()
            await expect(pending).rejects.toMatchObject({ _tag: "CancelledError" })
        } else {
            const pending = Effect.runPromiseExit(
                api.native!.attachments.download(input, { maxBytes: 8, timeoutMs: 2000 }),
                { signal: controller.signal },
            )
            await sentFirstBodyBytes
            await turn()
            controller.abort()
            const exit = await pending
            expect(Exit.isFailure(exit)).toBe(true)
            if (Exit.isFailure(exit)) {
                expect(Cause.hasInterrupts(exit.cause)).toBe(true)
                expect(Cause.hasDies(exit.cause)).toBe(false)
            }
        }
        await vi.waitFor(() => expect(closed).toBe(true))
    } finally {
        await api.close()
        await fixture.close()
    }
})

test.each(modes)("%s preserves a foreign download-body cancellation defect", async (mode) => {
    const foreign = new DOMException("fixture foreign abort", "AbortError")
    const input: Attachment = {
        id: "40",
        filename: "fixture.bin",
        size: 3,
        flags: 0,
        url: "https://fluxerusercontent.com/attachments/20/40/fixture.bin?capability=fixture",
    }
    transport({
        download: async () =>
            ({
                status: 200,
                ok: true,
                headers: new Headers({ "content-length": "3" }),
                bodyUsed: false,
                body: { cancel: () => Promise.reject(foreign) },
            }) as unknown as Response,
    })
    const api = await driver(mode)
    if (mode === "default") {
        const thrown: unknown = await api.download(input, 2).catch((error) => error)
        expect(thrown).toBeInstanceOf(SdkDefect)
        if (!(thrown instanceof SdkDefect)) throw new Error("Expected foreign download cleanup defect")
        const error = thrown
        // Effect turns a typed failure beside a defect into a defect that keeps its value
        expect(error).toMatchObject({
            operation: "attachments.download",
            reasons: [
                { kind: "Defect", defect: { _tag: "AttachmentDownloadError", reason: "tooLarge" } },
                { kind: "Defect", defect: expect.any(AggregateError) },
            ],
        })
        const cleanup = error.reasons[1]
        if (cleanup?.kind === "Defect") expect((cleanup.defect as AggregateError).errors).toContain(foreign)
    } else {
        const exit = await Effect.runPromiseExit(api.native!.attachments.download(input, { maxBytes: 2 }))
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
            expect(exit.cause.reasons).toMatchObject([
                { _tag: "Die", defect: { _tag: "AttachmentDownloadError", reason: "tooLarge" } },
                { _tag: "Die", defect: expect.any(AggregateError) },
            ])
            const defect = exit.cause.reasons[1]
            if (defect?._tag === "Die") expect((defect.defect as AggregateError).errors).toContain(foreign)
        }
    }
})

test.each(modes)("%s snapshots attachment download URL and output budget before discovery", async (mode) => {
    const original = "https://fluxerusercontent.com/attachments/20/40/original.bin?capability=fixture"
    const input = {
        id: "40",
        filename: "fixture.bin",
        size: 3,
        flags: 0,
        url: original,
    }
    const options = { maxBytes: 2, timeoutMs: 2000 }
    let release!: () => void
    const held = new Promise<void>((resolve) => {
        release = resolve
    })
    let requested = ""
    transport({
        discovery: async () => {
            await held
            return Response.json(instanceDocument(true))
        },
        download: async (url) => {
            requested = url
            return new Response(new Uint8Array([4, 5, 6]), { status: 200 })
        },
    })
    const api = await driver(mode)
    const pending = api.downloadOptions(input, options)
    await turn()
    input.url = "https://fluxerusercontent.com/attachments/20/40/mutated.bin?capability=fixture"
    options.maxBytes = Infinity
    release()
    await expect(pending).rejects.toMatchObject({ _tag: "AttachmentDownloadError", reason: "tooLarge" })
    expect(requested).toBe(original)
})

test.each(modes)(
    "%s queues bounded downloads with media-only concurrency and releases a cancelled waiter",
    async (mode) => {
        const input: Attachment = {
            id: "40",
            filename: "fixture.bin",
            size: 3,
            flags: 0,
            url: "https://fluxerusercontent.com/attachments/20/40/fixture.bin?capability=fixture",
        }
        let release!: () => void
        const held = new Promise<void>((resolve) => (release = resolve))
        let active = 0
        let starts = 0
        transport({
            download: async () => {
                starts++
                active++
                await held
                active--
                return new Response(new Uint8Array([4, 5, 6]), { status: 200 })
            },
        })
        const api = await driver(mode)
        const downloads = Array.from({ length: 4 }, () => api.download(input, 3))
        try {
            await vi.waitFor(() => expect(active).toBe(4))
            const controller = new AbortController()
            const queued = api.download(input, 3, controller.signal)
            await turn()
            expect(starts).toBe(4)
            controller.abort()
            await expectCancelled(mode, queued)
            expect(starts).toBe(4)
        } finally {
            release()
            await Promise.all(downloads)
        }
        expect(active).toBe(0)
        await expect(api.download(input, 3)).resolves.toEqual(new Uint8Array([4, 5, 6]))
    },
)

test.each(modes)("%s waits for a late cancelled download response before releasing its media slot", async (mode) => {
    const input: Attachment = {
        id: "40",
        filename: "fixture.bin",
        size: 3,
        flags: 0,
        url: "https://fluxerusercontent.com/attachments/20/40/fixture.bin?capability=fixture",
    }
    let starts = 0
    let resolveFirst!: (response: Response) => void
    const resolveOther: ((response: Response) => void)[] = []
    let firstCancelled = false
    let firstResolved = false
    let draining = false
    transport({
        download: async () => {
            starts++
            if (draining) return new Response(new Uint8Array([4, 5, 6]), { status: 200 })
            return new Promise<Response>((resolve) => {
                if (starts === 1) resolveFirst = resolve
                else resolveOther.push(resolve)
            })
        },
    })
    const api = await driver(mode)
    const controller = new AbortController()
    const first = api.download(input, 3, controller.signal)
    const other = Array.from({ length: 3 }, () => api.download(input, 3))
    let queued: Promise<Uint8Array> | undefined
    try {
        await vi.waitFor(() => expect(starts).toBe(4))
        controller.abort()
        queued = api.download(input, 3)
        await turn()
        expect(starts).toBe(4)
        firstResolved = true
        resolveFirst(
            new Response(
                new ReadableStream<Uint8Array>({
                    cancel() {
                        firstCancelled = true
                    },
                }),
            ),
        )
        await expectCancelled(mode, first)
        await vi.waitFor(() => expect(starts).toBe(5))
        expect(firstCancelled).toBe(true)
    } finally {
        draining = true
        if (!firstResolved && resolveFirst) resolveFirst(new Response(new Uint8Array([4, 5, 6]), { status: 200 }))
        for (const resolve of resolveOther) resolve(new Response(new Uint8Array([4, 5, 6]), { status: 200 }))
        await Promise.allSettled([...other, first, ...(queued ? [queued] : [])])
    }
})

test.each(modes)("%s cancels and releases a reader after data before admitting the next download", async (mode) => {
    const input: Attachment = {
        id: "40",
        filename: "fixture.bin",
        size: 3,
        flags: 0,
        url: "https://fluxerusercontent.com/attachments/20/40/fixture.bin?capability=fixture",
    }
    let started = 0
    let yielded!: () => void
    const yieldedData = new Promise<void>((resolve) => (yielded = resolve))
    let resolveRead!: (value: ReadableStreamReadResult<Uint8Array>) => void
    let cancelled = false
    let released = false
    let reads = 0
    const held: ((response: Response) => void)[] = []
    transport({
        download: async () => {
            started++
            if (started === 1)
                return {
                    status: 200,
                    ok: true,
                    headers: new Headers(),
                    // As with a real Response, reading from the body marks it used
                    get bodyUsed() {
                        return reads > 0
                    },
                    body: {
                        getReader: () => ({
                            read: async () => {
                                if (reads++ === 0) {
                                    yielded()
                                    return { done: false as const, value: new Uint8Array([4, 5, 6]) }
                                }
                                return new Promise<ReadableStreamReadResult<Uint8Array>>((resolve) => {
                                    resolveRead = resolve
                                })
                            },
                            cancel: async () => {
                                cancelled = true
                                resolveRead({ done: true, value: undefined })
                            },
                            releaseLock: () => {
                                released = true
                            },
                        }),
                    },
                } as unknown as Response
            if (started === 5) return new Response(new Uint8Array([4, 5, 6]), { status: 200 })
            return new Promise<Response>((resolve) => held.push(resolve))
        },
    })
    const api = await driver(mode)
    const controller = new AbortController()
    const first = api.download(input, 3, controller.signal)
    const others = Array.from({ length: 3 }, () => api.download(input, 3))
    let queued: Promise<Uint8Array> | undefined
    try {
        await yieldedData
        await vi.waitFor(() => expect(started).toBe(4))
        queued = api.download(input, 3)
        await turn()
        expect(started).toBe(4)
        controller.abort()
        await expectCancelled(mode, first)
        await vi.waitFor(() => expect(started).toBe(5))
        expect(cancelled).toBe(true)
        expect(released).toBe(true)
        await expect(queued).resolves.toEqual(new Uint8Array([4, 5, 6]))
    } finally {
        for (const resolve of held) resolve(new Response(new Uint8Array([4, 5, 6]), { status: 200 }))
        await Promise.allSettled([first, ...others, ...(queued ? [queued] : [])])
    }
})

type DownloadDriver = Awaited<ReturnType<typeof driver>>
type StreamOptions = { maxBytes: number; timeoutMs?: number; signal?: AbortSignal }

/** Read a streamed download to its end: The bytes that arrived and the error that ended it, if any */
async function drain(api: DownloadDriver, mode: Mode, input: Attachment, options: StreamOptions) {
    const bytes: number[] = []
    if (mode === "default") {
        const iterator = api.stream(input, options)[Symbol.asyncIterator]()
        for (;;) {
            const next = await iterator.next()
            if (next.done) return { bytes, error: undefined }
            if (next.value.isErr()) return { bytes, error: next.value.error as { reason?: string; status?: number } }
            bytes.push(...next.value.value)
        }
    }
    const result = await Effect.runPromise(
        typedResult(
            Stream.runForEach(api.native!.attachments.stream(input, options), (chunk) =>
                Effect.sync(() => void bytes.push(...chunk)),
            ),
        ),
    )
    return {
        bytes,
        error: result._tag === "Failure" ? (result.failure as { reason?: string; status?: number }) : undefined,
    }
}

const mediaInput = (
    url = "https://fluxerusercontent.com/attachments/20/40/fixture.bin?capability=fixture",
): Attachment => ({
    id: "40",
    filename: "fixture.bin",
    size: 1,
    flags: 0,
    url,
})

/** Requests that reached the network other than the instance discovery document */
const mediaRequests = (fetch: ReturnType<typeof transport>) =>
    fetch.mock.calls.filter(([url]) => url !== "https://fluxer.com/.well-known/fluxer")

test.each(modes)("%s refuses attachment URLs that are not the selected instance's media attachments", async (mode) => {
    const fetch = transport({ download: async () => new Response(new Uint8Array([1])) })
    const api = await driver(mode)
    const untrusted: Record<string, string> = {
        "credentials in the URL": "https://user:secret@fluxerusercontent.com/attachments/20/40/fixture.bin",
        "a user name without a password": "https://user@fluxerusercontent.com/attachments/20/40/fixture.bin",
        "a password without a user": "https://:secret@fluxerusercontent.com/attachments/20/40/fixture.bin",
        "a fragment": "https://fluxerusercontent.com/attachments/20/40/fixture.bin#fragment",
        "a path outside the attachments folder": "https://fluxerusercontent.com/avatars/20/40/fixture.bin",
        "a folder that only starts with the attachments name":
            "https://fluxerusercontent.com/attachments-other/20/fixture.bin",
        "a path that climbs out of the attachments folder":
            "https://fluxerusercontent.com/attachments/../avatars/20/fixture.bin",
        "the plain HTTP scheme": "http://fluxerusercontent.com/attachments/20/40/fixture.bin",
        "another port": "https://fluxerusercontent.com:8443/attachments/20/40/fixture.bin",
        "a host that only starts with the media host":
            "https://fluxerusercontent.com.example.test/attachments/20/40/fixture.bin",
        "a URL longer than the limit": `https://fluxerusercontent.com/attachments/20/40/${"a".repeat(8200)}`,
        "an empty URL": "",
    }
    for (const [name, url] of Object.entries(untrusted)) {
        const input = mediaInput(url)
        await expect(api.download(input, 3), name).rejects.toMatchObject({
            _tag: "AttachmentDownloadError",
            reason: "untrustedUrl",
        })
        expect(await drain(api, mode, input, { maxBytes: 3 }), name).toMatchObject({
            error: { reason: "untrustedUrl" },
        })
    }
    expect(mediaRequests(fetch)).toHaveLength(0)
    // The same address with a query string is a media attachment, so the refusals above are about the rest of the URL
    await expect(api.download(mediaInput(), 3)).resolves.toEqual(new Uint8Array([1]))
    expect(await drain(api, mode, mediaInput(), { maxBytes: 3 })).toEqual({ bytes: [1], error: undefined })
    expect(mediaRequests(fetch)).toHaveLength(2)
})

test.each(modes)("%s accepts only attachments under the media endpoint's own path", async (mode) => {
    const document = instanceDocument(true)
    const requested: string[] = []
    vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
            if (url === "https://fluxer.com/.well-known/fluxer")
                return Response.json({
                    ...document,
                    endpoints: { ...document.endpoints, media: "https://fluxerusercontent.com/cdn/" },
                })
            requested.push(url)
            return new Response(new Uint8Array([2]))
        }),
    )
    const api = await driver(mode)
    await expect(
        api.download(mediaInput("https://fluxerusercontent.com/cdn/attachments/20/40/fixture.bin"), 3),
    ).resolves.toEqual(new Uint8Array([2]))
    // The same attachment path without the endpoint's folder belongs to a different location
    await expect(
        api.download(mediaInput("https://fluxerusercontent.com/attachments/20/40/fixture.bin"), 3),
    ).rejects.toMatchObject({
        reason: "untrustedUrl",
    })
    expect(requested).toEqual(["https://fluxerusercontent.com/cdn/attachments/20/40/fixture.bin"])
})

test.each(modes)("%s rejects invalid download options before any request", async (mode) => {
    const fetch = transport({ download: async () => new Response(new Uint8Array([1])) })
    const api = await driver(mode)
    const input = mediaInput()
    const invalid: readonly (readonly [string, unknown, string, string])[] = [
        ["a negative byte limit", { maxBytes: -1 }, "options.maxBytes", "range"],
        ["a byte limit above the safe integers", { maxBytes: 2 ** 53 }, "options.maxBytes", "range"],
        ["a fractional byte limit", { maxBytes: 1.5 }, "options.maxBytes", "range"],
        ["a byte limit given as text", { maxBytes: "10" }, "options.maxBytes", "range"],
        ["a missing byte limit", {}, "options.maxBytes", "range"],
        ["a zero timeout", { maxBytes: 1, timeoutMs: 0 }, "options.timeoutMs", "range"],
        ["a timeout above the timer limit", { maxBytes: 1, timeoutMs: 2_147_483_648 }, "options.timeoutMs", "range"],
        ["a fractional timeout", { maxBytes: 1, timeoutMs: 1.5 }, "options.timeoutMs", "range"],
        ["no options", undefined, "options", "type"],
    ]
    for (const [name, options, path, constraint] of invalid) {
        const expected = { reason: "input", inputValidation: { path, constraint } }
        await expect(api.downloadOptions(input, options as never), name).rejects.toMatchObject(expected)
        expect(await drain(api, mode, input, options as never), name).toMatchObject({ error: expected })
    }
    expect(fetch).not.toHaveBeenCalled()
    // Fluxer decides attachment sizes, so any safe byte limit is valid, including ones above 50 MiB
    await expect(api.download(input, Number.MAX_SAFE_INTEGER)).resolves.toEqual(new Uint8Array([1]))
})

test.each(modes)("%s downloads a file over 50 MiB, as Fluxer lets bots and people send them", async (mode) => {
    const size = 52_428_801
    transport({ download: async () => new Response(new Uint8Array(size)) })
    const api = await driver(mode)
    const bytes = (await api.download(mediaInput(), size)) as Uint8Array
    expect(bytes.byteLength).toBe(size)
    await expect(api.download(mediaInput(), size - 1)).rejects.toMatchObject({ reason: "tooLarge" })
})

test.each(modes)("%s reports a rejected download status and releases the body and slot", async (mode) => {
    const input = mediaInput()
    let cancelled = 0
    let starts = 0
    transport({
        download: async () => {
            starts++
            return new Response(
                chunks([new Uint8Array([9])], () => cancelled++),
                { status: starts === 1 ? 404 : 500 },
            )
        },
    })
    // One media slot, so a leaked slot would stall every later download
    const api = await driver(mode, { rest: { mediaConcurrency: 1 } })
    await expect(api.download(input, 3)).rejects.toMatchObject({
        _tag: "AttachmentDownloadError",
        reason: "response",
        status: 404,
    })
    expect(cancelled).toBe(1)
    await expect(api.download(input, 3)).rejects.toMatchObject({ reason: "response", status: 500 })
    expect(cancelled).toBe(2)
    expect(starts).toBe(2)
})

// A refused download, such as one for a deleted message, is not a malformed answer or a test fixture problem
test.each(modes)("%s explains a refused download as a refusal in both download paths", async (mode) => {
    const input = mediaInput()
    transport({ download: async () => new Response(null, { status: 404 }) })
    const api = await driver(mode)
    const buffered = await api.download(input, 3).then(
        () => expect.fail("Expected the download to fail"),
        (error: unknown) => error as FluxerlyError,
    )
    const streamed = (await drain(api, mode, input, { maxBytes: 3 })).error as FluxerlyError | undefined
    for (const failure of [buffered, streamed]) {
        expect(failure).toMatchObject({ _tag: "AttachmentDownloadError", reason: "response", status: 404 })
        expect(failure?.message).not.toMatch(/expected format/)
        expect(failure?.hint).not.toMatch(/fixture|responseField/)
    }
})

test.each(modes)("%s rejects a content length that is not a byte count without reading the body", async (mode) => {
    const input = mediaInput()
    let pulled = 0
    let cancelled = 0
    let length = ""
    transport({
        download: async () =>
            new Response(
                // With no queue ahead of the reader, the stream is pulled only when a reader asks for data
                new ReadableStream<Uint8Array<ArrayBuffer>>(
                    {
                        pull(controller) {
                            pulled++
                            controller.enqueue(new Uint8Array([1]))
                        },
                        cancel: () => void cancelled++,
                    },
                    { highWaterMark: 0 },
                ),
                { headers: { "content-length": length } },
            ),
    })
    const api = await driver(mode, { rest: { mediaConcurrency: 1 } })
    for (const value of ["abc", "-1", "1.5", "1e3", "0x10", ""]) {
        length = value
        await expect(api.download(input, 8), value).rejects.toMatchObject({ reason: "response", status: 200 })
        expect(await drain(api, mode, input, { maxBytes: 8 }), value).toMatchObject({
            error: { reason: "response", status: 200 },
        })
    }
    expect(pulled).toBe(0)
    expect(cancelled).toBe(12)
})

test.each(modes)("%s treats a response without a body as empty and frees its slot", async (mode) => {
    const input = mediaInput()
    transport({ download: async () => new Response(null, { status: 200 }) })
    const api = await driver(mode, { rest: { mediaConcurrency: 1 } })
    for (let round = 0; round < 2; round++) {
        await expect(api.download(input, 3)).resolves.toEqual(new Uint8Array())
        expect(await drain(api, mode, input, { maxBytes: 3 })).toEqual({ bytes: [], error: undefined })
    }
})

test.each(modes)("%s rejects body chunks that are not plain bytes and releases the response", async (mode) => {
    const input = mediaInput()
    const shared = new Uint8Array(new SharedArrayBuffer(2))
    const bodies: Record<string, unknown> = { "a text chunk": "text", "a chunk backed by shared memory": shared }
    let cancelled = 0
    let kind = "a text chunk"
    transport({
        download: async () =>
            new Response(
                new ReadableStream({
                    start(controller) {
                        controller.enqueue(bodies[kind])
                    },
                    cancel: () => void cancelled++,
                }),
            ),
    })
    const api = await driver(mode, { rest: { mediaConcurrency: 1 } })
    for (kind of Object.keys(bodies)) {
        await expect(api.download(input, 8), kind).rejects.toMatchObject({ reason: "response", status: 200 })
        expect(await drain(api, mode, input, { maxBytes: 8 }), kind).toMatchObject({
            bytes: [],
            error: { reason: "response", status: 200 },
        })
    }
    expect(cancelled).toBe(4)
})

test.each(modes)("%s fails a download beyond the media queue limit as busy and admits the queued one", async (mode) => {
    const input = mediaInput()
    const release = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    let starts = 0
    transport({
        download: async () => {
            starts++
            if (starts === 2) {
                started.resolve()
                await release.promise
            }
            return new Response(new Uint8Array([starts]))
        },
    })
    const api = await driver(mode, { rest: { mediaConcurrency: 1, maxQueued: 1 } })
    // Discovery runs through the same slot, so one finished download keeps it out of the way
    await expect(api.download(input, 3)).resolves.toEqual(new Uint8Array([1]))
    const active = api.download(input, 3)
    await started.promise
    const queued = api.download(input, 3)
    // The slot is held and the one waiting place is taken
    await expect(api.download(input, 3)).rejects.toMatchObject({ _tag: "AttachmentDownloadError", reason: "busy" })
    expect(starts).toBe(2)
    release.resolve()
    await expect(active).resolves.toEqual(new Uint8Array([2]))
    await expect(queued).resolves.toEqual(new Uint8Array([3]))
})

test.each(modes)("%s a failed discovery fails the download as a network error with no media request", async (mode) => {
    let discoveries = 0
    const fetch = transport({
        discovery: async () => {
            discoveries++
            return new Response(null, { status: 503 })
        },
        download: async () => new Response(new Uint8Array([1])),
    })
    const api = await driver(mode)
    const input = mediaInput()
    const failed = { _tag: "AttachmentDownloadError", reason: "network", status: 503 }
    await expect(api.download(input, 3)).rejects.toMatchObject(failed)
    expect(await drain(api, mode, input, { maxBytes: 3 })).toMatchObject({ error: failed })
    // A failed discovery is not remembered, so the second call looks again
    expect(discoveries).toBeGreaterThanOrEqual(2)
    expect(mediaRequests(fetch)).toHaveLength(0)
})

test.each(modes)(
    "%s fails a download as busy when the queue is full while the instance is discovered",
    async (mode) => {
        const input = mediaInput()
        const entered = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        transport({
            discovery: async () => {
                entered.resolve()
                await release.promise
                return Response.json(instanceDocument(true))
            },
            download: async () => new Response(new Uint8Array([4])),
        })
        const api = await driver(mode, { rest: { mediaConcurrency: 1, maxQueued: 1 } })
        // The first download holds the only media slot for discovery, and the second takes the one waiting place
        const first = api.download(input, 3)
        await entered.promise
        const second = api.download(input, 3)
        await expect(api.download(input, 3)).rejects.toMatchObject({ _tag: "AttachmentDownloadError", reason: "busy" })
        release.resolve()
        await expect(first).resolves.toEqual(new Uint8Array([4]))
        await expect(second).resolves.toEqual(new Uint8Array([4]))
    },
)

test.each(modes)("%s refuses new downloads and streams once the client has shut down", async (mode) => {
    const fetch = transport({ download: async () => new Response(new Uint8Array([1])) })
    const api = await driver(mode)
    await api.close()
    const input = mediaInput()
    await expect(api.download(input, 3)).rejects.toMatchObject({ _tag: "ClientClosedError" })
    expect(await drain(api, mode, input, { maxBytes: 3 })).toMatchObject({ error: { _tag: "ClientClosedError" } })
    expect(fetch).not.toHaveBeenCalled()
})

test("stream cleanup failures that no caller saw are retained within a bound, with the rest counted", async () => {
    let cancels = 0
    transport({
        download: async () =>
            new Response(
                new ReadableStream({
                    start: (controller) => controller.enqueue(new Uint8Array([1])),
                    cancel: () => {
                        // Each failure differs, so merging equal causes cannot hide how many were kept
                        throw new Error(`private cleanup ${cancels++}`)
                    },
                }),
            ),
    })
    const client = createClient({ token: "fixture-only-not-a-credential" })
    const total = 70
    for (let count = 0; count < total; count++) {
        const controller = new AbortController()
        await client.attachments
            .stream(streamInput, { maxBytes: 2, signal: controller.signal })
            [Symbol.asyncIterator]()
            .next()
        controller.abort()
    }
    const retained: unknown = await Promise.resolve(client.shutdown()).then(
        () => expect.fail("Expected shutdown to report the abandoned cleanup defects"),
        (error: unknown) => error,
    )
    expect(retained).toBeInstanceOf(SdkDefect)
    const reasons = (retained as SdkDefect).reasons
    const withValue = reasons.filter(
        (reason) => reason.kind === "Defect" && (reason.defect as { cause?: unknown }).cause !== undefined,
    )
    // Fewer failures keep their value than were abandoned, and one defect stands for those that were not kept
    expect(withValue.length).toBeGreaterThan(1)
    expect(withValue.length).toBeLessThan(total)
    expect(reasons).toHaveLength(withValue.length + 1)
})

test("openAttachmentStream distinguishes timeout, caller abort and client close during accept", async () => {
    const endpoint = {
        apiPublic: "https://fluxer.com/api",
        gateway: "wss://gateway.fluxer.com",
        media: "https://fluxerusercontent.com",
        staticCdn: "https://fluxerstatic.com",
        webapp: "https://fluxer.com",
        invite: "https://fluxer.gg",
        presignedAttachmentUploads: false,
        proxyAttachmentsThroughApi: false,
        allowInsecure: false,
    }
    const token = Redacted.make("fixture-only-not-a-credential")
    for (const kind of ["timeout", "timeoutThrow", "interrupt", "closed"] as const) {
        await runWithTestClock(
            Effect.gen(function* () {
                const scope = Scope.makeUnsafe()
                const logical = yield* makeLogicalScheduler(scope)
                let cancelled = false
                let released = false
                let runtime!: RestRuntime<never>
                runtime = new RestRuntime({
                    uploadMaxBytes: 1024,
                    resolveInstance: () => Effect.succeed(endpoint),
                    decodeMessage: () => undefined as never,
                    logical,
                    http: async () => {
                        const reader = {
                            read: async () => ({ done: true as const, value: undefined }),
                            cancel: async () => {
                                cancelled = true
                            },
                            releaseLock: () => {
                                released = true
                            },
                        }
                        return {
                            ok: true,
                            status: 200,
                            bodyUsed: false,
                            headers: new Headers(),
                            body: {
                                cancel: async () => {
                                    cancelled = true
                                },
                                getReader() {
                                    const active = [...runtime.downloads][0]!
                                    if (kind === "timeout") {
                                        active.fail(new AttachmentDownloadError({ reason: "timeout" }))
                                        return reader
                                    }
                                    if (kind === "timeoutThrow") {
                                        active.fail(new AttachmentDownloadError({ reason: "timeout" }))
                                        throw new DOMException("Aborted", "AbortError")
                                    }
                                    if (kind === "interrupt") {
                                        active.interrupt()
                                        return reader
                                    }
                                    runtime.closed = true
                                    active.fail(new ClientClosedError())
                                    return reader
                                },
                            },
                        } as unknown as Response
                    },
                })
                const exit = yield* Effect.exit(openAttachmentStream(runtime, token, streamInput, { maxBytes: 10 }))
                expect(Exit.isFailure(exit)).toBe(true)
                if (Exit.isFailure(exit)) {
                    if (kind === "interrupt") {
                        expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true)
                    } else {
                        const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail")
                        expect(failure?._tag === "Fail" && failure.error).toMatchObject(
                            kind === "closed"
                                ? { _tag: "ClientClosedError" }
                                : { _tag: "AttachmentDownloadError", reason: "timeout" },
                        )
                    }
                }
                if (kind !== "timeoutThrow") {
                    expect(cancelled).toBe(true)
                    expect(released).toBe(true)
                }
                expect(runtime.downloads.size).toBe(0)
                expect(runtime.controllers.size).toBe(0)
                expect(runtime.operations.size).toBe(0)
                expect(runtime.admission.diagnostics().activeRequests).toBe(0)
                yield* Scope.close(scope, Exit.void)
            }),
        )
    }
})

test("downloadAttachment and openAttachmentStream stay bound to the client creation Clock", async () => {
    let phase: "body" | "open" | "streamBody" = "body"
    transport({
        download: async (_url, init) => {
            if (phase === "open")
                return new Promise<Response>((_resolve, reject) =>
                    init.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true }),
                )
            return new Response(
                new ReadableStream({
                    start: (controller) => {
                        init.signal?.addEventListener("abort", () => controller.error(init.signal!.reason), {
                            once: true,
                        })
                    },
                    pull: () => new Promise<void>(() => {}),
                }),
            )
        },
    })
    await runWithTestClock(
        Effect.scoped(
            Effect.gen(function* () {
                const creationClock = yield* TestClock.testClockWith(Effect.succeed)
                const operationClock = yield* TestClock.make({ warningDelay: "10 seconds" })
                const scope = Scope.makeUnsafe()
                const client = yield* createNative({ token: "fixture-only-not-a-credential" }).pipe(
                    Scope.provide(scope),
                    Effect.provideService(Clock.Clock, creationClock),
                )

                // Buffered download body read times out on creationClock, never on operationClock
                phase = "body"
                let bufferedSettled = false
                const buffered = yield* Effect.forkChild(
                    Effect.exit(client.attachments.download(streamInput, { maxBytes: 10, timeoutMs: 500 })).pipe(
                        Effect.provideService(Clock.Clock, operationClock),
                        Effect.ensuring(Effect.sync(() => (bufferedSettled = true))),
                    ),
                )
                yield* Effect.yieldNow
                yield* operationClock.adjust(500)
                yield* Effect.yieldNow
                expect(bufferedSettled).toBe(false)
                yield* creationClock.adjust(499)
                yield* Effect.yieldNow
                expect(bufferedSettled).toBe(false)
                yield* creationClock.adjust(1)
                const bufferedExit = yield* Fiber.join(buffered)
                expect(Exit.isFailure(bufferedExit)).toBe(true)
                if (Exit.isFailure(bufferedExit))
                    expect(bufferedExit.cause.reasons).toContainEqual(
                        expect.objectContaining({
                            _tag: "Fail",
                            error: expect.objectContaining({ _tag: "AttachmentDownloadError", reason: "timeout" }),
                        }),
                    )

                // Streamed download opening and body read both stay bound to creationClock
                for (const streamPhase of ["open", "streamBody"] as const) {
                    phase = streamPhase
                    let settled = false
                    const streamed = yield* Effect.forkChild(
                        Effect.exit(
                            Stream.runDrain(client.attachments.stream(streamInput, { maxBytes: 10, timeoutMs: 500 })),
                        ).pipe(
                            Effect.provideService(Clock.Clock, operationClock),
                            Effect.ensuring(Effect.sync(() => (settled = true))),
                        ),
                    )
                    yield* Effect.yieldNow
                    yield* operationClock.adjust(500)
                    yield* Effect.yieldNow
                    expect(settled).toBe(false)
                    yield* creationClock.adjust(499)
                    yield* Effect.yieldNow
                    expect(settled).toBe(false)
                    yield* creationClock.adjust(1)
                    const streamExit = yield* Fiber.join(streamed)
                    expect(Exit.isFailure(streamExit)).toBe(true)
                    if (Exit.isFailure(streamExit))
                        expect(streamExit.cause.reasons).toContainEqual(
                            expect.objectContaining({
                                _tag: "Fail",
                                error: expect.objectContaining({ _tag: "AttachmentDownloadError", reason: "timeout" }),
                            }),
                        )
                }

                yield* client.shutdown()
                yield* Scope.close(scope, Exit.void)
            }),
        ),
    )
})

test("AttachmentDownloadSource caps logical deadline timers at maximumTimerMs and re-arms without overflow", async () => {
    const scheduled: number[] = []
    const originalSet = LogicalScheduler.prototype.set
    vi.spyOn(LogicalScheduler.prototype, "set").mockImplementation(function (
        this: LogicalScheduler,
        callback,
        delayMs,
        owner,
    ) {
        if (owner === "attachment download deadline") scheduled.push(delayMs)
        return originalSet.call(this, callback, delayMs, owner)
    })

    await runWithTestClock(
        Effect.gen(function* () {
            const scope = Scope.makeUnsafe()
            const logical = yield* makeLogicalScheduler(scope)
            const source = new AttachmentDownloadSource({
                controller: new AbortController(),
                maxBytes: 10,
                deadline: logical.now() + maximumTimerMs + 5_000,
                logical,
                release: () => {},
                onClose: () => {},
                onDefect: () => {},
                onDefectObserved: () => {},
                http: async () => new Response(new Uint8Array()),
            })
            expect(scheduled).toEqual([maximumTimerMs])
            yield* TestClock.adjust(maximumTimerMs)
            expect(source.failure).toBeUndefined()
            expect(scheduled).toEqual([maximumTimerMs, 5_000])
            yield* TestClock.adjust(4_999)
            expect(source.failure).toBeUndefined()
            yield* TestClock.adjust(1)
            expect(source.failure).toMatchObject({ _tag: "AttachmentDownloadError", reason: "timeout" })
            yield* source.closeEffect
            yield* Scope.close(scope, Exit.void)
        }),
    )

    // Real-clock maximum timeoutMs never passes an overflowing delay to setTimeout
    const timeoutDelays: number[] = []
    const originalSetTimeout = globalThis.setTimeout
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((
        handler: TimerHandler,
        timeout?: number,
        ...args: unknown[]
    ) => {
        if (typeof timeout === "number") timeoutDelays.push(timeout)
        return originalSetTimeout(handler, timeout, ...(args as []))
    }) as typeof globalThis.setTimeout)
    transport({ download: async () => new Response(new Uint8Array([1])) })
    const api = await driver("native")
    const bytes = await Effect.runPromise(
        Stream.runCollect(api.native!.attachments.stream(streamInput, { maxBytes: 10, timeoutMs: maximumTimerMs })),
    )
    expect([...bytes]).toEqual([new Uint8Array([1])])
    expect(timeoutDelays.every((delay) => delay <= maximumTimerMs)).toBe(true)
})

test.each(modes)(
    "%s downloads multi-segment API filenames and applies transform params only after refreshOnExpiry",
    async (mode) => {
        const refreshPayloads: unknown[] = []
        const downloadUrls: string[] = []
        const nestedUrl = "https://api.community.example/root/v1/channels/20/attachments/40/nested/path/file.png"
        const expiredMediaUrl = "https://media.community.example/attachments/20/40/original.png?ex=1&hm=old"
        const refreshedMediaUrl = "https://media.community.example/attachments/20/40/original.png?ex=9&hm=fresh"
        vi.stubGlobal(
            "fetch",
            vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
                const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
                if (url === "https://community.example/.well-known/fluxer")
                    return Response.json({
                        api_code_version: 7,
                        endpoints: {
                            api_public: "https://api.community.example/root",
                            gateway: "wss://gateway.community.example/socket",
                            media: "https://media.community.example",
                            static_cdn: "https://static.community.example",
                            webapp: "https://app.community.example",
                            invite: "https://join.community.example",
                        },
                        features: { presigned_attachment_uploads: false, proxy_attachments_through_api: true },
                    })
                if (url.endsWith("/attachments/refresh-urls")) {
                    refreshPayloads.push(JSON.parse(String(init?.body)))
                    return Response.json({
                        refreshed_urls: [{ original: expiredMediaUrl, refreshed: refreshedMediaUrl }],
                    })
                }
                downloadUrls.push(url)
                return new Response(new Uint8Array([1, 2, 3]))
            }),
        )

        const scope = Scope.makeUnsafe()
        const config = {
            token: "fixture-only-not-a-credential",
            instance: { url: "https://community.example" },
        }
        const defaultClient = mode === "default" ? createClient(config) : undefined
        const nativeClient =
            mode === "native" ? await Effect.runPromise(createNative(config).pipe(Scope.provide(scope))) : undefined
        onTestFinished(async () => {
            if (defaultClient) (await defaultClient.shutdown())._unsafeUnwrap()
            await Effect.runPromise(Scope.close(scope, Exit.void))
        })

        const download = (target: Attachment, options: Record<string, unknown>) =>
            defaultClient
                ? settle(defaultClient.attachments.download(target, options as never))
                : settle(nativeClient!.attachments.download(target, options as never))

        const makeAttachment = (url: string, expired = false): Attachment => ({
            id: "40",
            filename: "file.png",
            size: 3,
            flags: 0,
            url,
            proxyUrl: url,
            expired,
        })

        // Multi-segment API filename with all seven transform query params
        const bytes = await download(makeAttachment(nestedUrl), {
            maxBytes: 10,
            width: 320,
            height: 240,
            format: "avif",
            quality: "high",
            animated: true,
            download: true,
            effort: 4,
        })
        expect(bytes).toEqual(new Uint8Array([1, 2, 3]))
        const firstUrl = new URL(downloadUrls[0]!)
        expect(firstUrl.pathname).toBe("/root/v1/channels/20/attachments/40/nested/path/file.png")
        expect(Object.fromEntries(firstUrl.searchParams)).toEqual({
            width: "320",
            height: "240",
            format: "avif",
            quality: "high",
            animated: "true",
            download: "true",
            effort: "4",
        })

        // refreshOnExpiry passes ONLY the raw attachment.url (without transform params) to refresh-urls,
        // and appends validated transform query params only onto the refreshed URL right before the GET
        const refreshedBytes = await download(makeAttachment(expiredMediaUrl, true), {
            maxBytes: 10,
            refreshOnExpiry: true,
            width: 640,
            quality: "lossless",
            format: "webp",
        })
        expect(refreshedBytes).toEqual(new Uint8Array([1, 2, 3]))
        expect(refreshPayloads).toEqual([{ attachment_urls: [expiredMediaUrl] }])
        const secondUrl = new URL(downloadUrls[1]!)
        expect(Object.fromEntries(secondUrl.searchParams)).toEqual({
            ex: "9",
            hm: "fresh",
            width: "640",
            quality: "lossless",
            format: "webp",
        })

        // Invalid transform params fail locally before any fetch
        const beforeInvalid = downloadUrls.length
        for (const badOptions of [
            { maxBytes: 10, width: 0 },
            { maxBytes: 10, height: 8193 },
            { maxBytes: 10, format: "bmp" },
            { maxBytes: 10, quality: "medium" },
            { maxBytes: 10, animated: "yes" },
            { maxBytes: 10, download: 1 },
            { maxBytes: 10, effort: 10 },
        ]) {
            await expect(download(makeAttachment(nestedUrl), badOptions)).rejects.toMatchObject({
                _tag: "AttachmentDownloadError",
                reason: "input",
            })
        }
        expect(downloadUrls).toHaveLength(beforeInvalid)
    },
)
