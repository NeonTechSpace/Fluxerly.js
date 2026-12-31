import { afterEach, expect, test, vi } from "vitest"
import { EmbedBuilder, type EmbedInput, type Message, type MessageInput } from "../../../src/index.js"
import { validateMessageInput } from "../../../src/core.js"
import { InputValidationFailure } from "../../../src/input-validation.js"
import { encodeEmbeds } from "../../../src/internal/embeds.js"
import { modes } from "../../support/both-apis.js"
import { driver, fixture, input, inputWire, media, rejectsInput, rejectsResponse, wire } from "./content-fixture.js"

vi.mock("ws", (original) => import("../../support/ws-redirect.js").then((ws) => ws.redirectWebSocket(original)))
afterEach(() => vi.unstubAllGlobals())

test.each(modes)(
    "%s sends every embed input field, replies, preserves omissions, replaces and clears",
    async (mode) => {
        const server = await fixture()
        const api = await driver(mode)
        const sent = await api.send({ embeds: [input] })
        expect(sent.content).toBe("")
        expect(sent.embeds[0]?.author?.iconUrl).toBe(input.author?.iconUrl)
        expect(server.requests[0]?.body).toMatchObject({
            embeds: [inputWire],
            allowed_mentions: { parse: [], users: [], roles: [], replied_user: false },
        })
        expect(server.requests[0]?.body).not.toHaveProperty("content")
        await api.reply({ embeds: [input] })
        expect(server.requests[1]?.body.message_reference).toEqual({ message_id: "10", channel_id: "20", type: 0 })
        const preserved = await api.edit({ content: "Updated text" })
        expect(preserved.embeds).toEqual(sent.embeds)
        expect(server.requests[2]?.body).not.toHaveProperty("embeds")
        const replacement = await api.edit({ embeds: [{ title: "Replacement" }] })
        expect(replacement.content).toBe("Updated text")
        expect(replacement.embeds).toEqual([{ type: "rich", title: "Replacement" }])
        expect(server.requests[3]?.body).not.toHaveProperty("content")
        expect((await api.edit({ content: "", embeds: [{ title: "Embed only" }] })).content).toBe("")
        // Fluxer refuses an edit without flags that has no visible content, embed or attachment, whatever the message
        // keeps, so clearing embeds alone fails locally
        await expect(api.edit({ embeds: [] })).rejects.toMatchObject({ reason: "input", status: null })
        expect((await api.edit({ content: "Plain text", embeds: [] })).embeds).toEqual([])
        expect(server.requests.map((r) => r.method)).not.toContain("GET")
        expect(server.requests.map((r) => r.url)).toEqual([
            "https://fluxer.com/api/v1/channels/20/messages",
            "https://fluxer.com/api/v1/channels/20/messages",
            ...Array.from({ length: 4 }, () => "https://fluxer.com/api/v1/channels/20/messages/10"),
        ])
    },
)

test.each(modes)("%s reads direct embed fields only from indexed array entries", async (mode) => {
    const server = await fixture()
    const api = await driver(mode)
    const fields = [{ name: "Indexed", value: "field" }]
    Object.defineProperty(fields, Symbol.iterator, {
        value: function* () {
            for (let index = 0; index < 26; index++) yield { name: `Iterator ${index}`, value: "field" }
        },
    })
    const input = { embeds: [{ fields }] }
    await api.send(input)
    await api.reply(input)
    await api.edit(input)
    expect(server.requests.map((request) => request.body.embeds?.[0]?.fields)).toEqual([
        [{ name: "Indexed", value: "field" }],
        [{ name: "Indexed", value: "field" }],
        [{ name: "Indexed", value: "field" }],
    ])
    const iteratorMaskedField = [{ name: "Indexed", value: 1 }]
    Object.defineProperty(iteratorMaskedField, Symbol.iterator, {
        value: function* () {
            yield { name: "Indexed", value: "field" }
        },
    })
    const before = server.requests.length
    await rejectsInput(api.send({ embeds: [{ fields: iteratorMaskedField }] } as unknown as MessageInput))
    expect(server.requests).toHaveLength(before)
})

test.each(modes)("%s sends embed fields with empty names and values unchanged, as Fluxer accepts", async (mode) => {
    const server = await fixture()
    const api = await driver(mode)
    // Fluxer trims before measuring, so a blank name counts as empty and a padded 256-unit name still fits
    const fields = [
        { name: "Status", value: "" },
        { name: "", value: "Online" },
        { name: "", value: "" },
        { name: " \u000c ", value: " " },
        { name: ` ${"x".repeat(256)} `, value: "x".repeat(1024) },
    ]
    await api.send({ embeds: [{ fields }] })
    await api.reply({ embeds: [{ fields }] })
    await api.edit({ embeds: [{ fields }] })
    expect(server.requests.map((request) => request.body.embeds?.[0]?.fields)).toEqual([fields, fields, fields])
})

test.each(modes)("%s sends plain embed colors as decimal integers, including on replies and edits", async (mode) => {
    const server = await fixture()
    const api = await driver(mode)
    const copied = EmbedBuilder.from({ color: "123456" })
    expect(copied.build().color).toBe("123456")
    const sent = await api.send({ embeds: [copied, new EmbedBuilder().color("123456")] })
    expect(sent.embeds.map((embed) => embed.color)).toEqual([123456, 0x123456])
    await api.reply({ embeds: [{ color: "-0" }] })
    await api.edit({ embeds: [{ color: " +016777215 " }] })
    expect(server.requests.map(({ body }) => body.embeds[0].color)).toEqual([123456, 0, 0xffffff])
})

test.each(modes)("%s preserves valid leap-day offset and 24:00 embed timestamps", async (mode) => {
    const server = await fixture()
    const api = await driver(mode)
    const timestamp = "2024-02-29T24:00:00+14:00"
    await api.send({ embeds: [{ timestamp }] })
    expect(server.requests[0]?.body.embeds?.[0]?.timestamp).toBe(timestamp)
})

test.each(modes)(
    "%s projects received-only metadata through fetch/history/cache and freezes every nested object",
    async (mode) => {
        await fixture()
        const api = await driver(mode)
        const fetched = await api.fetch()
        const embed = fetched.embeds[0]!
        expect(embed).toMatchObject({
            type: "future-preview",
            author: { proxyIconUrl: "https://example.com/proxy-author" },
            footer: { proxyIconUrl: "https://example.com/proxy-footer" },
            provider: { name: "Provider", url: "https://example.com" },
            html: "<div>Fixture</div>",
            htmlWidth: 640,
            htmlHeight: 480,
            nsfw: false,
            children: [{ type: "image" }],
        })
        const mappedMedia = {
            url: media.url,
            proxyUrl: media.proxy_url,
            contentType: media.content_type,
            contentHash: media.content_hash,
            width: 640,
            height: 480,
            description: "Media",
            placeholder: "fixture-base64",
            duration: 12,
            flags: 8,
        }
        for (const item of [embed.image, embed.thumbnail, embed.video, embed.audio, embed.children?.[0]?.image])
            expect(item).toEqual(mappedMedia)
        expect(embed).not.toHaveProperty("ignored")
        const frozen = (value: unknown) => {
            if (value && typeof value === "object") {
                expect(Object.isFrozen(value)).toBe(true)
                Object.values(value).forEach(frozen)
            }
        }
        frozen(fetched)
        expect(await api.get()).toEqual(fetched)
        expect(await api.history()).toEqual([fetched])
    },
)

test.each(modes)(
    "%s normalizes optional nulls without fabricating metadata and rejects malformed embed responses",
    async (mode) => {
        const server = await fixture()
        const api = await driver(mode)
        for (const absent of [undefined, null, []]) {
            server.set(wire(absent))
            expect((await api.fetch()).embeds).toEqual([])
        }
        server.set(wire([{ type: "rich", title: null, fields: null, author: { name: "Author", icon_url: null } }]))
        expect((await api.fetch()).embeds).toEqual([{ type: "rich", author: { name: "Author" } }])
        // Fluxer leaves flags out of media stored without them (fluxer_messages/src/types.rs:312-313 at 0098958f), which
        // reads as no flags, while flags of the wrong type still fail
        server.set(wire([{ type: "image", image: { url: "x" }, thumbnail: { url: "y", flags: 32 } }]))
        expect((await api.fetch()).embeds).toEqual([
            { type: "image", image: { url: "x", flags: 0 }, thumbnail: { url: "y", flags: 32 } },
        ])
        // Field-type rows are covered by the decoder table. These rows cover a missing type, media with flags of the
        // wrong type, more than one child and an impossible calendar date
        for (const bad of [
            [{}],
            [{ type: "rich", image: { url: "x", flags: "0" } }],
            [{ type: "rich", children: [{ type: "x" }, { type: "y" }] }],
            [{ type: "rich", timestamp: "2025-02-29T00:00:00.000Z" }],
        ]) {
            server.set(wire(bad))
            await rejectsResponse(api.fetch())
            await rejectsResponse(api.history())
        }
    },
)

test.each(modes)(
    "%s exposes a preview provider as a name and link only, since Fluxer sends no provider icon",
    async (mode) => {
        const server = await fixture()
        const api = await driver(mode)
        // Fluxer's provider holds a name and URL. Icon fields, which an author has, must not appear on a provider
        server.set(
            wire([
                {
                    type: "link",
                    provider: {
                        name: "Provider",
                        url: "https://example.com",
                        icon_url: "https://example.com/icon",
                        proxy_icon_url: "https://example.com/proxy-icon",
                    },
                },
            ]),
        )
        const provider = (await api.fetch()).embeds[0]?.provider
        expect(provider).toEqual({ name: "Provider", url: "https://example.com" })
        // @ts-expect-error A provider has no icon, so its type must not offer one
        void provider?.iconUrl

        server.set(wire([{ type: "link", provider: { name: "Provider", url: null } }]))
        expect((await api.fetch()).embeds[0]?.provider).toEqual({ name: "Provider" })
    },
)

test.each(modes)("%s sends an embed without values, which message sends and edits accept", async (mode) => {
    const server = await fixture()
    const api = await driver(mode)
    // Channel message routes parse the raw body, so an empty embed object stays an object Fluxer accepts
    // (MessageRequestParser.ts:383-402, MessageRequestSchemas.ts:100-120)
    await api.send({ content: "Text", embeds: [{}] })
    await api.edit({ content: "Text", embeds: [{}, { title: "" }] })
    expect(server.requests.map((request) => request.body.embeds)).toEqual([[{}], [{}, { title: "" }]])
})

test.each(modes)(
    "%s accepts embed sub-objects whose required field is empty on sends, replies and edits",
    async (mode) => {
        const server = await fixture()
        const api = await driver(mode)
        // Fluxer's MessageEmbed*Schema transforms empty required author, footer, image and thumbnail fields to undefined
        // (fluxer_common/js/fluxer-schema/src/domains/message/MessageRequestSchemas.ts:39-89)
        const embed = {
            title: "Kept",
            author: { name: "", url: "not a URL", iconUrl: "javascript:void 0" },
            footer: { text: "", iconUrl: "not a URL" },
            image: { url: "", description: "Unchecked" },
            thumbnail: { url: "", description: "Unchecked" },
        }
        await api.send({ embeds: [embed] })
        await api.reply({ embeds: [embed] })
        await api.edit({ embeds: [embed] })
        expect(server.requests).toHaveLength(3)
        // Whitespace-only values are not empty strings and remain rejected locally
        await rejectsInput(api.send({ embeds: [{ title: "Kept", author: { name: " " } }] }))
        await rejectsInput(api.send({ embeds: [{ title: "Kept", footer: { text: " " } }] }))
        await rejectsInput(api.send({ embeds: [{ title: "Kept", image: { url: " " } }] }))
        expect(server.requests).toHaveLength(3)
    },
)

test.each(modes)(
    "%s sends exact empty strings on optional embed URL and description fields, and rejects whitespace",
    async (mode) => {
        const server = await fixture()
        const api = await driver(mode)
        // Fluxer preprocesses exact "" to undefined through omitEmptyString on these optional fields
        // (fluxer_common/js/fluxer-schema/src/domains/message/MessageRequestSchemas.ts:50-108)
        const embed: EmbedInput = {
            title: "Kept",
            description: "",
            url: "",
            author: { name: "Author", url: "", iconUrl: "" },
            footer: { text: "Footer", iconUrl: "" },
            image: { url: "https://example.com/a.png", description: "" },
            thumbnail: { url: "https://example.com/b.png", description: "" },
        }
        await api.send({ embeds: [embed] })
        await api.reply({ embeds: [embed] })
        await api.edit({ embeds: [embed] })
        expect(server.requests).toHaveLength(3)
        expect(server.requests[0]!.body.embeds).toEqual([
            {
                title: "Kept",
                description: "",
                url: "",
                author: { name: "Author", url: "", icon_url: "" },
                footer: { text: "Footer", icon_url: "" },
                image: { url: "https://example.com/a.png", description: "" },
                thumbnail: { url: "https://example.com/b.png", description: "" },
            },
        ])
        // Whitespace-only strings are not exact "" and remain rejected locally
        for (const blank of [
            { url: " " },
            { description: " " },
            { author: { name: "Author", url: " " } },
            { author: { name: "Author", iconUrl: " " } },
            { footer: { text: "Footer", iconUrl: " " } },
            { image: { url: "https://example.com/a.png", description: " " } },
            { thumbnail: { url: "https://example.com/b.png", description: " " } },
        ] satisfies EmbedInput[])
            await rejectsInput(api.send({ embeds: [{ title: "Kept", ...blank }] }))
        expect(server.requests).toHaveLength(3)
    },
)

// Fluxer reads embed times with DateTimeType (fluxer_common/js/fluxer-schema/src/primitives/QueryValidators.ts:36-44 at
// dceea4e2). Fails on the old code: Only a string with a Z or ±hh:mm offset was accepted
test.each(modes)("%s sends every embed time form Fluxer accepts as given", async (mode) => {
    const server = await fixture()
    const api = await driver(mode)
    for (const timestamp of [
        "2026-09-08T14:30:00",
        "2026-09-08T14:30:00.25+0200",
        "2026-09-08T14:30:00Z",
        "9999-12-31T23:59:59",
        "9999-12-31T23:59:59.999Z",
        "0000-01-01T00:00:00Z",
        0,
        1_788_877_800_000,
        253_402_300_799_999,
    ]) {
        const embeds = [{ title: "Timed", timestamp }] as unknown as EmbedInput[]
        expect(validateMessageInput({ embeds })).toEqual([])
        // The fixture echoes the embed, while Fluxer answers with a full timestamp, so only the requests are read here
        await Promise.allSettled([api.send({ embeds }), api.edit({ embeds })])
        const sent = server.requests.splice(0)
        expect(sent).toHaveLength(2)
        for (const request of sent) expect(request.body.embeds).toEqual(embeds)
    }
})

test.each(modes)("%s rejects invalid input before dispatch without exposing private embed contents", async (mode) => {
    const server = await fixture()
    const api = await driver(mode)
    const invalid = [
        { type: "rich" },
        { title: null },
        { title: "x".repeat(257) },
        { color: -1 },
        { color: 0x1000000 },
        { color: 0.5 },
        { color: "" },
        { color: "0x123456" },
        { color: "1.5" },
        { timestamp: "yesterday" },
        { timestamp: "2025-02-29T00:00:00.000Z" },
        { timestamp: "2026-09-08" },
        { timestamp: -1 },
        { timestamp: 1.5 },
        { timestamp: 253_402_300_800_000 },
        { timestamp: "9999-12-31T23:59:59-00:01" },
        { timestamp: "0000-01-01T00:00:00+00:01" },
        { url: "javascript:alert(1)" },
        { image: { url: "attachment://file.png" } },
        // Timestamp does not use omitEmptyString, so empty timestamps stay invalid on sends, replies and channel edits
        { timestamp: "" },
        { footer: { text: "x", unknown: true } },
        { image: {} },
        { fields: [{ name: "n" }] },
        { fields: [{ name: "x".repeat(257), value: "v" }] },
        { fields: [{ name: "n", value: "x".repeat(1025) }] },
        { fields: [{ name: "n", value: "v", inline: null }] },
        { fields: Array.from({ length: 26 }, () => ({ name: "n", value: "v" })) },
    ]
    for (const embed of invalid) {
        const body = { embeds: [{ description: "private-fixture-sentinel", ...embed }] } as { embeds: EmbedInput[] }
        // An edit without attachments may name a file the message already has, so only sends need a new upload
        const existingFile = embed.image?.url === "attachment://file.png"
        for (const operation of [
            () => api.send(body),
            () => api.reply(body),
            ...(existingFile ? [] : [() => api.edit(body)]),
        ]) {
            const error = await operation().then(
                () => undefined,
                (error) => error,
            )
            expect(error).toMatchObject({ reason: "input", outcome: "notDispatched" })
            expect(String(error)).not.toContain("private-fixture-sentinel")
        }
    }
    for (const body of [{}, { embeds: null }, { embeds: [] }, { content: "", embeds: [] }])
        await rejectsInput(api.send(body as MessageInput))
    expect(server.requests).toEqual([])
    await api.send({ embeds: Array.from({ length: 11 }, () => ({ title: "Instance-owned count limit" })) })
    expect(server.requests).toHaveLength(1)
})

test.each(modes)(
    "%s gateway collectors retain the original embed snapshot after edit and cache replacement",
    async (mode) => {
        await fixture()
        const api = await driver(mode)
        await api.connect()
        const wait = await api.collect({ filter: (message) => message.embeds[0]?.title === "Original" })
        const sent = await api.send({ embeds: [{ title: "Original", fields: [{ name: "n", value: "v" }] }] })
        const collected = await wait()
        expect(collected.messages[0]).toEqual(sent)
        await api.edit({ embeds: [{ title: "Edited" }] })
        await vi.waitFor(async () => expect((await api.get())?.embeds[0]?.title).toBe("Edited"))
        expect(collected.messages[0]?.embeds[0]?.title).toBe("Original")
        expect(Object.isFrozen(collected.messages[0]?.embeds[0]?.fields?.[0])).toBe(true)
    },
)

test.each(modes)("%s counts embed bytes in cache and collector retention", async (mode) => {
    const server = await fixture()
    const api = await driver(mode, 250)
    await api.connect()
    const wait = await api.collect({ maxBytes: 250 })
    const outcome = wait().catch((error) => error)
    server.set(wire([{ type: "rich", description: "x".repeat(500) }]))
    server.deliver("MESSAGE_CREATE")
    expect(await outcome).toMatchObject({ _tag: "CollectorError", reason: "overflow" })
    await api.fetch()
    expect(await api.get()).toBeUndefined()
})

test.each(modes)("%s rejects malformed embed updates through the existing protocol failure boundary", async (mode) => {
    const server = await fixture()
    const api = await driver(mode)
    const received: Message[] = []
    await api.updates((message) => received.push(message))
    await api.connect()
    const original = await api.fetch()
    server.set(wire([{ type: "rich", fields: "invalid" }]))
    server.deliver("MESSAGE_UPDATE")
    expect(await api.closed()).toMatchObject({ _tag: "ConnectionError", reason: "protocol" })
    expect(received).toEqual([])
    expect(original.embeds[0]?.type).toBe("future-preview")
})

const embedWithUndefinedReadOnlyKeys = {
    ...input,
    type: undefined,
    provider: undefined,
    video: undefined,
    audio: undefined,
    html: undefined,
    htmlWidth: undefined,
    htmlHeight: undefined,
    nsfw: undefined,
    children: undefined,
    author: { ...input.author!, proxyIconUrl: undefined },
    footer: { ...input.footer!, proxyIconUrl: undefined },
    image: {
        ...input.image!,
        proxyUrl: undefined,
        contentType: undefined,
        contentHash: undefined,
        width: undefined,
        height: undefined,
        placeholder: undefined,
        duration: undefined,
        flags: undefined,
    },
    thumbnail: {
        ...input.thumbnail!,
        proxyUrl: undefined,
        contentType: undefined,
        contentHash: undefined,
        width: undefined,
        height: undefined,
        placeholder: undefined,
        duration: undefined,
        flags: undefined,
    },
}

test("encodeEmbeds accepts explicit undefined for server-only read-only keys across embed inputs", () => {
    const encoded = encodeEmbeds([embedWithUndefinedReadOnlyKeys])
    expect(encoded).not.toBeInstanceOf(InputValidationFailure)
    expect(encoded).toEqual([inputWire])
})

test("encodeEmbeds rejects defined server-only keys and unknown keys even when undefined", () => {
    const embedSupported =
        "Supported fields are title, description, url, color, timestamp, author, footer, image, thumbnail, fields"
    const authorSupported = "Supported fields are name, url, iconUrl"
    const footerSupported = "Supported fields are text, iconUrl"
    const mediaSupported = "Supported fields are url, description"
    const fieldSupported = "Supported fields are name, value, inline"

    const definedTopLevelCases = [
        ["type", "rich"],
        ["provider", null],
        ["video", { url: "https://example.com/v.mp4" }],
        ["audio", { url: "https://example.com/a.mp3" }],
        ["html", ""],
        ["htmlWidth", 0],
        ["htmlHeight", 0],
        ["nsfw", false],
        ["children", []],
    ] as const
    for (const [key, value] of definedTopLevelCases) {
        const failure = encodeEmbeds([{ title: "Kept", [key]: value }])
        expect(failure).toBeInstanceOf(InputValidationFailure)
        expect((failure as InputValidationFailure).detail).toMatchObject({
            path: "embeds[]",
            constraint: "allowedFields",
        })
        expect((failure as InputValidationFailure).detail.explanation).toContain(
            `Unsupported field "${key}" in an embed.`,
        )
        expect((failure as InputValidationFailure).detail.explanation).toContain(embedSupported)
    }

    for (const value of ["https://example.com/p.png", "", null]) {
        const authorFailure = encodeEmbeds([{ author: { name: "Author", proxyIconUrl: value } }])
        expect(authorFailure).toBeInstanceOf(InputValidationFailure)
        expect((authorFailure as InputValidationFailure).detail).toMatchObject({
            path: "embeds[].author",
            constraint: "allowedFields",
        })
        expect((authorFailure as InputValidationFailure).detail.explanation).toContain(
            'Unsupported field "proxyIconUrl" in the embed author.',
        )
        expect((authorFailure as InputValidationFailure).detail.explanation).toContain(authorSupported)

        const footerFailure = encodeEmbeds([{ footer: { text: "Footer", proxyIconUrl: value } }])
        expect(footerFailure).toBeInstanceOf(InputValidationFailure)
        expect((footerFailure as InputValidationFailure).detail).toMatchObject({
            path: "embeds[].footer",
            constraint: "allowedFields",
        })
        expect((footerFailure as InputValidationFailure).detail.explanation).toContain(
            'Unsupported field "proxyIconUrl" in the embed footer.',
        )
        expect((footerFailure as InputValidationFailure).detail.explanation).toContain(footerSupported)
    }

    const definedMediaCases = [
        ["proxyUrl", ""],
        ["contentType", "image/png"],
        ["contentHash", "hash"],
        ["width", 0],
        ["height", 0],
        ["placeholder", ""],
        ["duration", 0],
        ["flags", 0],
        ["flags", null],
    ] as const
    for (const slot of ["image", "thumbnail"] as const) {
        for (const [key, value] of definedMediaCases) {
            const failure = encodeEmbeds([{ [slot]: { url: "https://example.com/a.png", [key]: value } }])
            expect(failure).toBeInstanceOf(InputValidationFailure)
            expect((failure as InputValidationFailure).detail).toMatchObject({
                path: `embeds[].${slot}`,
                constraint: "allowedFields",
            })
            expect((failure as InputValidationFailure).detail.explanation).toContain(
                `Unsupported field "${key}" in the embed ${slot}.`,
            )
            expect((failure as InputValidationFailure).detail.explanation).toContain(mediaSupported)
        }
    }

    const protoUndefined: Record<string, unknown> = { title: "Kept" }
    Object.defineProperty(protoUndefined, "__proto__", { value: undefined, enumerable: true })
    const unknownUndefinedCases = [
        [{ title: "Kept", bogus: undefined }, "embeds[]", "bogus", embedSupported],
        [{ title: "Kept", typo: undefined }, "embeds[]", "typo", embedSupported],
        [{ title: "Kept", colour: undefined }, "embeds[]", "colour", embedSupported],
        [protoUndefined, "embeds[]", "__proto__", embedSupported],
        [{ author: { name: "Author", bogus: undefined } }, "embeds[].author", "bogus", authorSupported],
        [{ author: { name: "Author", proxyUrl: undefined } }, "embeds[].author", "proxyUrl", authorSupported],
        [{ footer: { text: "Footer", bogus: undefined } }, "embeds[].footer", "bogus", footerSupported],
        [{ footer: { text: "Footer", url: undefined } }, "embeds[].footer", "url", footerSupported],
        [{ image: { url: "https://example.com/a.png", bogus: undefined } }, "embeds[].image", "bogus", mediaSupported],
        [
            { thumbnail: { url: "https://example.com/t.png", proxyIconUrl: undefined } },
            "embeds[].thumbnail",
            "proxyIconUrl",
            mediaSupported,
        ],
        [{ fields: [{ name: "n", value: "v", bogus: undefined }] }, "embeds[].fields[]", "bogus", fieldSupported],
        [{ fields: [{ name: "n", value: "v", type: undefined }] }, "embeds[].fields[]", "type", fieldSupported],
    ] as const
    for (const [embed, path, key, supported] of unknownUndefinedCases) {
        const failure = encodeEmbeds([embed])
        expect(failure).toBeInstanceOf(InputValidationFailure)
        expect((failure as InputValidationFailure).detail).toMatchObject({ path, constraint: "allowedFields" })
        expect((failure as InputValidationFailure).detail.explanation).toContain(`"${key}"`)
        expect((failure as InputValidationFailure).detail.explanation).toContain(supported)
    }

    const typoFailure = encodeEmbeds([{ title: "Kept", typo: undefined }]) as InputValidationFailure
    expect(typoFailure.detail.explanation).not.toContain('Did you mean "type"?')
    const colourFailure = encodeEmbeds([{ title: "Kept", colour: undefined }]) as InputValidationFailure
    expect(colourFailure.detail.explanation).toContain('Did you mean "color"?')
})

test("encodeEmbeds reads getter-backed read-only and writable embed fields at most once", () => {
    const flipping = (fields: Record<string, readonly [first: unknown, later: unknown]>) => {
        const target: Record<string, unknown> = {}
        const reads: Record<string, number> = {}
        for (const [key, [first, later]] of Object.entries(fields)) {
            reads[key] = 0
            Object.defineProperty(target, key, {
                enumerable: true,
                get() {
                    reads[key] = (reads[key] ?? 0) + 1
                    return reads[key] === 1 ? first : later
                },
            })
        }
        return { target, reads }
    }

    const author = flipping({
        name: ["Author", "Changed"],
        proxyIconUrl: [undefined, "https://example.com/proxy-author.png"],
    })
    const footer = flipping({
        text: ["Footer", "Changed"],
        proxyIconUrl: [undefined, "https://example.com/proxy-footer.png"],
    })
    const image = flipping({
        url: ["https://example.com/image.png", "https://example.com/changed.png"],
        proxyUrl: [undefined, "https://example.com/proxy-image.png"],
        flags: [undefined, 32],
    })
    const thumbnail = flipping({
        url: ["https://example.com/thumb.png", "https://example.com/changed.png"],
        width: [undefined, 128],
        height: [undefined, 128],
    })
    const embed = flipping({
        title: ["Kept", "Changed"],
        type: [undefined, "rich"],
        nsfw: [undefined, true],
        video: [undefined, { url: "https://example.com/video.mp4" }],
        author: [author.target, { name: "Later" }],
        footer: [footer.target, { text: "Later" }],
        image: [image.target, { url: "https://example.com/later.png" }],
        thumbnail: [thumbnail.target, { url: "https://example.com/later.png" }],
    })

    const encoded = encodeEmbeds([embed.target])
    expect(encoded).toEqual([
        {
            title: "Kept",
            author: { name: "Author" },
            footer: { text: "Footer" },
            image: { url: "https://example.com/image.png" },
            thumbnail: { url: "https://example.com/thumb.png" },
        },
    ])
    expect(embed.reads).toEqual({
        title: 1,
        type: 1,
        nsfw: 1,
        video: 1,
        author: 1,
        footer: 1,
        image: 1,
        thumbnail: 1,
    })
    expect(author.reads).toEqual({ name: 1, proxyIconUrl: 1 })
    expect(footer.reads).toEqual({ text: 1, proxyIconUrl: 1 })
    expect(image.reads).toEqual({ url: 1, proxyUrl: 1, flags: 1 })
    expect(thumbnail.reads).toEqual({ url: 1, width: 1, height: 1 })

    const rejected = flipping({
        type: ["rich", undefined],
        title: ["Kept", "Changed"],
    })
    const failure = encodeEmbeds([rejected.target])
    expect(failure).toBeInstanceOf(InputValidationFailure)
    expect((failure as InputValidationFailure).detail).toMatchObject({
        path: "embeds[]",
        constraint: "allowedFields",
    })
    expect(rejected.reads).toEqual({ type: 1, title: 0 })
})

test.each(modes)("%s sends and edits embeds with explicit undefined on server-only read-only keys", async (mode) => {
    const server = await fixture()
    const api = await driver(mode)
    await api.send({ embeds: [embedWithUndefinedReadOnlyKeys as unknown as EmbedInput] })
    await api.edit({ embeds: [embedWithUndefinedReadOnlyKeys as unknown as EmbedInput] })
    expect(server.requests.map((request) => request.body.embeds)).toEqual([[inputWire], [inputWire]])
})
