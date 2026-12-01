import { Effect, Exit, Scope } from "effect"
import { expect, onTestFinished, test } from "vitest"
import type { EditMessageInput, MessageInput } from "../../../src/index.js"
import { createTestClient as createDefaultTestClient } from "../../../src/testing.js"
import { createTestClient as createNativeTestClient } from "../../../src/effect-testing.js"
import { encodeAttachments } from "../../../src/internal/attachments.js"
import { InputValidationFailure } from "../../../src/input-validation.js"
import { modes, type Mode } from "../../support/both-apis.js"
import { settle } from "../../support/settle.js"

function byteStream(bytes: Uint8Array) {
    let emitted = false
    return {
        getReader() {
            return {
                async read() {
                    if (emitted) return { done: true as const, value: undefined }
                    emitted = true
                    return { done: false as const, value: bytes }
                },
                async cancel() {},
                releaseLock() {},
            }
        },
    }
}

async function open(mode: Mode) {
    const scope = Scope.makeUnsafe()
    const defaultTest = mode === "default" ? createDefaultTestClient() : undefined
    const nativeTest =
        mode === "native" ? await Effect.runPromise(createNativeTestClient().pipe(Scope.provide(scope))) : undefined
    onTestFinished(async () => {
        if (defaultTest) await defaultTest.shutdown()
        await Effect.runPromise(Scope.close(scope, Exit.void))
    })
    const test = (defaultTest ?? nativeTest)!
    return {
        fixtures: test.fixtures,
        rest: test.rest,
        send: (channelId: string, input: MessageInput) =>
            defaultTest
                ? settle(defaultTest.client.messages.send(channelId, input))
                : settle(nativeTest!.client.messages.send(channelId, input)),
        edit: (target: { readonly id: string; readonly channelId: string }, input: EditMessageInput) =>
            defaultTest
                ? settle(defaultTest.client.messages.edit(target, input))
                : settle(nativeTest!.client.messages.edit(target, input)),
    }
}

test("encodeAttachments accepts explicit undefined on disallowed union keys across every attachment variant", () => {
    const bytes = new Uint8Array([1, 2, 3])
    const file = new Blob([bytes])
    const stream = byteStream(bytes)

    const encodedBytes = encodeAttachments(
        [
            {
                id: undefined,
                data: bytes,
                file: undefined,
                stream: undefined,
                size: undefined,
                filename: "bytes.bin",
            },
        ],
        false,
    )
    expect(encodedBytes).not.toBeInstanceOf(InputValidationFailure)
    if (encodedBytes instanceof InputValidationFailure) return
    expect(encodedBytes.files).toMatchObject([{ filename: "bytes.bin", size: 3, source: { kind: "bytes" } }])

    const encodedFile = encodeAttachments(
        [
            {
                id: undefined,
                data: undefined,
                file,
                stream: undefined,
                size: undefined,
                filename: "file.bin",
            },
        ],
        false,
    )
    expect(encodedFile).not.toBeInstanceOf(InputValidationFailure)
    if (encodedFile instanceof InputValidationFailure) return
    expect(encodedFile.files).toMatchObject([{ filename: "file.bin", size: 3, source: { kind: "file" } }])

    const encodedStream = encodeAttachments(
        [
            {
                id: undefined,
                data: undefined,
                file: undefined,
                stream,
                size: 3,
                filename: "stream.bin",
            },
        ],
        false,
    )
    expect(encodedStream).not.toBeInstanceOf(InputValidationFailure)
    if (encodedStream instanceof InputValidationFailure) return
    expect(encodedStream.files).toMatchObject([{ filename: "stream.bin", size: 3, source: { kind: "stream" } }])

    const encodedRetained = encodeAttachments(
        [
            {
                id: "40",
                title: "Kept",
                description: undefined,
                data: undefined,
                file: undefined,
                stream: undefined,
                size: undefined,
                filename: undefined,
                contentType: undefined,
                spoiler: undefined,
                explicitMedia: undefined,
                duration: undefined,
                waveform: undefined,
            },
        ],
        true,
    )
    expect(encodedRetained).not.toBeInstanceOf(InputValidationFailure)
    if (encodedRetained instanceof InputValidationFailure) return
    expect(encodedRetained.metadata).toEqual([{ id: "40", title: "Kept" }])
    expect(encodedRetained.files).toEqual([])
})

test("encodeAttachments rejects multiple defined sources, missing sources, non-undefined disallowed keys and unknown keys", () => {
    const bytes = new Uint8Array([1, 2])
    const file = new Blob([bytes])
    const stream = byteStream(bytes)

    // Multiple defined sources are rejected
    for (const multi of [
        { data: bytes, file, filename: "a.bin" },
        { data: bytes, stream, size: 2, filename: "a.bin" },
        { file, stream, size: 2, filename: "a.bin" },
        { data: bytes, file, stream, size: 2, filename: "a.bin" },
    ]) {
        const failure = encodeAttachments([multi], false)
        expect(failure).toBeInstanceOf(InputValidationFailure)
        expect((failure as InputValidationFailure).detail).toMatchObject({
            path: "attachments[]",
            constraint: "allowedFields",
        })
    }

    // Zero defined sources (even when keys exist with undefined) fail with required
    const missing = encodeAttachments(
        [{ data: undefined, file: undefined, stream: undefined, filename: "a.bin" }],
        false,
    )
    expect(missing).toBeInstanceOf(InputValidationFailure)
    expect((missing as InputValidationFailure).detail).toMatchObject({
        path: "attachments[]",
        constraint: "required",
    })

    // Non-undefined keys disallowed for the chosen variant still fail
    for (const [entry, edit] of [
        [{ data: bytes, size: 2, filename: "a.bin" }, false],
        [{ file, size: 2, filename: "a.bin" }, false],
        [{ id: "40", filename: "a.bin" }, true],
        [{ id: "40", explicitMedia: true }, true],
        [{ id: "40", data: bytes }, true],
    ] as const) {
        const failure = encodeAttachments([entry], edit)
        expect(failure).toBeInstanceOf(InputValidationFailure)
        expect((failure as InputValidationFailure).detail).toMatchObject({
            path: "attachments[]",
            constraint: "allowedFields",
        })
    }

    // Genuinely unknown or misspelled keys fail even when their value is undefined
    for (const [entry, edit] of [
        [{ data: bytes, filename: "a.bin", bogus: undefined }, false],
        [{ file, filename: "a.bin", fileName: undefined }, false],
        [{ stream, size: 2, filename: "a.bin", extra: undefined }, false],
        [{ id: "40", bogus: undefined }, true],
        [{ filename: "a.bin", bogus: undefined }, false],
    ] as const) {
        const failure = encodeAttachments([entry], edit)
        expect(failure).toBeInstanceOf(InputValidationFailure)
        expect((failure as InputValidationFailure).detail).toMatchObject({
            path: "attachments[]",
            constraint: "allowedFields",
        })
    }
})

test("encodeAttachments reads getter-backed source fields at most once", () => {
    const reads = { data: 0, file: 0, stream: 0, size: 0, id: 0 }
    const bytes = new Uint8Array([9])
    const entry = { filename: "once.bin" }
    Object.defineProperties(entry, {
        id: {
            enumerable: true,
            get: () => {
                reads.id += 1
                return undefined
            },
        },
        data: {
            enumerable: true,
            get: () => {
                reads.data += 1
                return bytes
            },
        },
        file: {
            enumerable: true,
            get: () => {
                reads.file += 1
                return undefined
            },
        },
        stream: {
            enumerable: true,
            get: () => {
                reads.stream += 1
                return undefined
            },
        },
        size: {
            enumerable: true,
            get: () => {
                reads.size += 1
                return undefined
            },
        },
    })
    const encoded = encodeAttachments([entry], false)
    expect(encoded).not.toBeInstanceOf(InputValidationFailure)
    expect(reads).toEqual({ id: 1, data: 1, file: 1, stream: 1, size: 1 })
})

test.each(modes)("%s messages.edit accepts retained attachment with explicit undefined upload keys", async (mode) => {
    const api = await open(mode)
    const edited = api.rest.respond("PATCH /channels/:id/messages/:id", {
        body: api.fixtures.message({ id: "400", channel_id: "300", content: "updated" }),
    })
    await api.edit(
        { id: "400", channelId: "300" },
        {
            content: "updated",
            attachments: [
                {
                    id: "40",
                    title: "Kept",
                    data: undefined,
                    file: undefined,
                    stream: undefined,
                    size: undefined,
                    filename: undefined,
                    explicitMedia: undefined,
                } as never,
            ],
        },
    )
    expect(edited.requests().map((request) => request.body)).toEqual([
        {
            content: "updated",
            allowed_mentions: { parse: [], users: [], roles: [], replied_user: false },
            attachments: [{ id: "40", title: "Kept" }],
        },
    ])
})
