// oxlint-disable no-constant-condition -- if (false) statements hold compile-time type checks that must never run
import { afterEach, expect, onTestFinished, test, vi } from "vitest"
import {
    builders,
    ConfigurationError,
    createClient,
    createWebhookClient,
    EmbedBuilder,
    HelperError,
    MessageBuilder,
    MessageFlags,
    type AllowedMentions,
    type MissingMessageBody,
    type AttachmentInput,
    type EmbedAuthorInput,
    type EmbedFieldInput,
    type EmbedFooterInput,
    type EmbedInput,
    type EmbedMediaInput,
    type MessageInput,
    type MessageReference,
} from "../../src/index.js"
import { decodeEmbeds } from "../../src/internal/embeds.js"
import {
    builders as nativeBuilders,
    createClient as createNative,
    createWebhookClient as createNativeWebhook,
    MessageBuilder as NativeMessageBuilder,
} from "../../src/effect.js"
import { createTestBot as createDefaultTestBot } from "../../src/testing.js"
import { createTestBot as createNativeTestBot } from "../../src/effect-testing.js"
import { fixtures } from "../../src/internal/testing/fixtures.js"
import { Effect, Exit, Scope } from "effect"
import { modes, setup } from "../support/both-apis.js"
import { hostedDiscoveryDocument, stubFetchWithHostedDiscovery } from "../support/hosted-discovery.js"
import { expectErr, settle } from "../support/settle.js"

afterEach(() => vi.unstubAllGlobals())

test("EmbedBuilder.field rejects the removed boolean argument and a non-boolean inline", () => {
    for (const options of [true, "yes", null, { inline: "yes" }]) {
        let thrown: unknown
        try {
            builders.embed().field("State", "queued", options as never)
        } catch (error) {
            thrown = error
        }
        expect(thrown).toMatchObject({ _tag: "ConfigurationError", field: "embedField" })
        expect((thrown as ConfigurationError).hint).toContain("{ inline: true }")
    }
    expect(builders.embed().field("State", "queued", { inline: false }).build().fields).toEqual([
        { name: "State", value: "queued", inline: false },
    ])
})

test("builders produce independent default plain-input snapshots without taking attachment-byte ownership", () => {
    const bytes = new Uint8Array([1, 2, 3])
    const embed = builders.embed().title("Initial").field("State", "queued", { inline: true })
    const message = builders
        .message()
        .content("hello")
        .embed(embed)
        .attachment({ data: bytes, filename: "fixture.txt" })
        .allowedMentions({ users: ["1"], roles: ["2"] })

    const first: MessageInput = message.build()
    embed.title("Later").field("State", "sent")
    message
        .content("updated")
        .embed(embed)
        .allowedMentions({ users: ["3"] })
    const second: MessageInput = message.build()

    expect(first).toEqual({
        content: "hello",
        embeds: [{ title: "Initial", fields: [{ name: "State", value: "queued", inline: true }] }],
        attachments: [{ data: bytes, filename: "fixture.txt" }],
        allowedMentions: { users: ["1"], roles: ["2"] },
    })
    expect(second.embeds).toEqual([
        { title: "Initial", fields: [{ name: "State", value: "queued", inline: true }] },
        {
            title: "Later",
            fields: [
                { name: "State", value: "queued", inline: true },
                { name: "State", value: "sent" },
            ],
        },
    ])
    expect(first.attachments![0]).not.toBe(message.build().attachments![0])
    expect(first.attachments![0]!.data).toBe(bytes)
    expect(first.allowedMentions!.users).not.toBe(second.allowedMentions!.users)
    expect(Object.isFrozen(first)).toBe(false)
})

test("the native entry exports the same builders, which snapshot raw embed inputs", () => {
    expect(nativeBuilders).toBe(builders)
    const raw = {
        title: "Raw",
        author: { name: "Author" },
        fields: [{ name: "Field", value: "value" }],
    } satisfies EmbedInput
    const payload = builders.message().embed(raw).build()
    raw.author!.name = "Changed"
    raw.fields[0]!.value = "changed"

    expect(payload).toEqual({
        embeds: [{ title: "Raw", author: { name: "Author" }, fields: [{ name: "Field", value: "value" }] }],
    })
})

test("embed color converts number, hex and RGB input and rejects the rest with HelperError", () => {
    const embed = () => builders.embed()
    expect(embed().color(0xff8800).build()).toEqual({ color: 0xff8800 })
    expect(embed().color("#ff8800").build()).toEqual({ color: 0xff8800 })
    expect(embed().color([255, 136, 0]).build()).toEqual({ color: 0xff8800 })
    expect(embed().color(0).build()).toEqual({ color: 0 })
    for (const invalid of ["#ff88", "orange", [256, 0, 0], [1, 2], -1, 0x1000000, 1.5, NaN])
        expect(() => embed().color(invalid as never)).toThrow(
            expect.objectContaining({ _tag: "HelperError", operation: "embed.color", reason: "color" }),
        )
    const failure = (() => {
        try {
            embed().color("orange")
        } catch (error) {
            return error
        }
    })()
    expect(failure).toBeInstanceOf(HelperError)
})

test("embed timestamp converts Date and epoch input, keeps strings and rejects invalid times", () => {
    const embed = () => builders.embed()
    const instant = "2023-11-14T22:13:20.000Z"
    expect(embed().timestamp(new Date(instant)).build()).toEqual({ timestamp: instant })
    expect(embed().timestamp(Date.parse(instant)).build()).toEqual({ timestamp: instant })
    expect(embed().timestamp(0).build()).toEqual({ timestamp: "1970-01-01T00:00:00.000Z" })
    // Strings stay unchanged for the message operation to validate
    expect(embed().timestamp("2023-11-14T22:13:20+01:00").build()).toEqual({ timestamp: "2023-11-14T22:13:20+01:00" })
    expect(embed().timestamp("not a time").build()).toEqual({ timestamp: "not a time" })
    for (const invalid of [new Date(Number.NaN), Number.NaN, Infinity, 8.64e15 + 1]) {
        const builder = embed()
        let failure: unknown
        try {
            builder.timestamp(invalid)
        } catch (error) {
            failure = error
        }
        expect(failure).toBeInstanceOf(HelperError)
        expect(failure).toMatchObject({ operation: "embed.timestamp", reason: "time" })
        expect(builder.build()).toEqual({})
    }
})

test("an empty message builder cannot build until a body field is selected", () => {
    const empty = builders.message()
    const missing: MissingMessageBody = empty.build
    expect(typeof missing).toBe("function")
    // @ts-expect-error A message builder needs content, an embed, an attachment or a sticker before build
    if (false) empty.build()
    // @ts-expect-error Empty variadic calls cannot claim that a body was selected
    if (false) empty.addEmbeds().build()
    // @ts-expect-error Empty variadic calls cannot claim that a body was selected
    if (false) empty.addAttachments().build()
    // @ts-expect-error Empty variadic calls cannot claim that a body was selected
    if (false) empty.addStickers().build()
    const sticker: MessageInput = empty.sticker("7").build()
    expect(sticker).toEqual({ stickerIds: ["7"] })
})

test("direct message builders keep their body state internal across both public entries", () => {
    const direct = new MessageBuilder()
    const nativeDirect = new NativeMessageBuilder()

    // @ts-expect-error MessageBuilder's body state is not caller-selectable
    if (false) new MessageBuilder<true>().build()
    // @ts-expect-error A boolean type argument cannot make an empty builder buildable
    if (false) new MessageBuilder<boolean>().build()
    // @ts-expect-error A union type argument cannot make an empty builder buildable
    if (false) new MessageBuilder<true | false>().build()
    // @ts-expect-error A never type argument cannot make an empty builder buildable
    if (false) new MessageBuilder<never>().build()

    expect(NativeMessageBuilder).toBe(MessageBuilder)
    expect(direct).toBeInstanceOf(MessageBuilder)
    expect(nativeDirect).toBeInstanceOf(MessageBuilder)
    expect((direct as unknown as { build(): object }).build()).toEqual({})
})

test("builders snapshot supported structural getter fields across both public entries", async () => {
    class GetterAuthor implements EmbedAuthorInput {
        readonly #name: string

        constructor(name: string) {
            this.#name = name
        }

        get name() {
            return this.#name
        }

        get url() {
            return "https://example.com/author"
        }
    }

    class GetterFooter implements EmbedFooterInput {
        get text() {
            return "Footer"
        }
    }

    class GetterMedia implements EmbedMediaInput {
        readonly #url: string

        constructor(url: string) {
            this.#url = url
        }

        get url() {
            return this.#url
        }

        get description() {
            return "Alternative text"
        }
    }

    class GetterField implements EmbedFieldInput {
        get name() {
            return "Field"
        }

        get value() {
            return "Value"
        }

        get inline() {
            return true
        }
    }

    class GetterEmbed implements EmbedInput {
        readonly #author = new GetterAuthor("Author")

        get title() {
            return "Getter title"
        }

        get author() {
            return this.#author
        }

        get fields() {
            return [new GetterField()]
        }
    }

    class OwnHiddenEmbed implements EmbedInput {
        declare readonly title: string

        constructor() {
            Object.defineProperty(this, "title", { value: "Own non-enumerable title" })
        }
    }

    class GetterAttachment {
        constructor(readonly data: Uint8Array) {}

        get filename() {
            return "getter.txt"
        }

        get title() {
            return "Getter attachment"
        }
    }

    class GetterMentions implements AllowedMentions {
        get users() {
            return ["1"]
        }

        get roles() {
            return ["2"]
        }

        get everyone() {
            return false
        }

        get repliedUser() {
            return true
        }
    }

    class GetterReference implements MessageReference {
        get id() {
            return "3"
        }

        get channelId() {
            return "20"
        }
    }

    const bytes = new Uint8Array([1, 2, 3])
    const message = builders
        .message()
        .embed(new GetterEmbed())
        .addEmbeds(new GetterEmbed())
        .attachment(new GetterAttachment(bytes) satisfies AttachmentInput)
        .allowedMentions(new GetterMentions())
        .reference(new GetterReference())
        .build()

    expect(message).toEqual({
        embeds: [
            {
                title: "Getter title",
                author: { name: "Author", url: "https://example.com/author" },
                fields: [{ name: "Field", value: "Value", inline: true }],
            },
            {
                title: "Getter title",
                author: { name: "Author", url: "https://example.com/author" },
                fields: [{ name: "Field", value: "Value", inline: true }],
            },
        ],
        attachments: [{ data: bytes, filename: "getter.txt", title: "Getter attachment" }],
        allowedMentions: { users: ["1"], roles: ["2"], everyone: false, repliedUser: true },
        messageReference: { id: "3", channelId: "20" },
    })
    expect(message.attachments![0]!.data).toBe(bytes)

    expect(
        builders
            .embed()
            .author(new GetterAuthor("Author"))
            .footer(new GetterFooter())
            .image(new GetterMedia("https://example.com/image.png"))
            .thumbnail(new GetterMedia("https://example.com/thumbnail.png"))
            .addFields(new GetterField())
            .build(),
    ).toEqual({
        author: { name: "Author", url: "https://example.com/author" },
        footer: { text: "Footer" },
        image: { url: "https://example.com/image.png", description: "Alternative text" },
        thumbnail: { url: "https://example.com/thumbnail.png", description: "Alternative text" },
        fields: [{ name: "Field", value: "Value", inline: true }],
    })

    const hiddenTitle = new OwnHiddenEmbed()
    const directInput: MessageInput = { embeds: [new GetterEmbed(), hiddenTitle] }
    const expectedEmbeds = [
        {
            title: "Getter title",
            author: { name: "Author", url: "https://example.com/author" },
            fields: [{ name: "Field", value: "Value", inline: true }],
        },
        { title: "Own non-enumerable title" },
    ]
    const requests: { embeds?: unknown }[] = []
    vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = input instanceof Request ? input.url : String(input)
            if (url === "https://fluxer.com/.well-known/fluxer") {
                if (init?.method !== "GET") throw new Error(`Unexpected fetch: ${init?.method} ${url}`)
                return Response.json(hostedDiscoveryDocument)
            }
            if (url !== "https://fluxer.com/api/v1/channels/20/messages" || init?.method !== "POST")
                throw new Error(`Unexpected fetch: ${init?.method} ${url}`)
            if (typeof init?.body !== "string") throw new Error("Message fetch body must be JSON text")
            requests.push(JSON.parse(init.body) as { embeds?: unknown })
            return new Response(
                JSON.stringify({ id: "10", channel_id: "20", content: "", author: { id: "30", username: "fixture" } }),
                { headers: { "content-type": "application/json" } },
            )
        }),
    )

    const defaultClient = createClient({ token: "fixture-only-not-a-credential" })
    try {
        const direct = await defaultClient.messages.send("20", directInput)
        if (direct.isErr()) throw direct.error
        const built = await defaultClient.messages.send(
            "20",
            builders.message().addEmbeds(new GetterEmbed(), hiddenTitle).build(),
        )
        if (built.isErr()) throw built.error
    } finally {
        await defaultClient.shutdown()
    }

    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const client = yield* createNative({ token: "fixture-only-not-a-credential" })
                yield* client.messages.send("20", directInput)
                yield* client.messages.send(
                    "20",
                    nativeBuilders.message().addEmbeds(new GetterEmbed(), hiddenTitle).build(),
                )
            }),
        ),
    )

    expect(requests.map((request) => request.embeds)).toEqual([
        expectedEmbeds,
        expectedEmbeds,
        expectedEmbeds,
        expectedEmbeds,
    ])
})

class UnknownEmbed implements EmbedInput {
    readonly unsupported = true

    get title() {
        return "Known title"
    }
}

type BuilderValidationRow = {
    readonly label: string
    readonly input: (entry: typeof builders) => MessageInput
    readonly path: string
    readonly constraint: string
}

const mentionSelections = [
    { label: "a string", path: "allowedMentions.users", value: { users: "2222222222222222222" } },
    { label: "a string", path: "allowedMentions.roles", value: { roles: "2222222222222222222" } },
    { label: "a Set", path: "allowedMentions.users", value: { users: new Set(["2222222222222222222"]) } },
    { label: "a Set", path: "allowedMentions.roles", value: { roles: new Set(["2222222222222222222"]) } },
] as const

const nestedInputs = [
    ...[null, {}, "fields"].map((fields) => ({
        label: `embed fields ${JSON.stringify(fields)}`,
        path: "embeds[].fields",
        direct: { embeds: [{ fields }] } as unknown as MessageInput,
        built: (entry: typeof builders) =>
            entry
                .message()
                .embed({ fields } as unknown as EmbedInput)
                .build(),
    })),
    ...[null, []].map((allowedMentions) => ({
        label: `allowedMentions ${JSON.stringify(allowedMentions)}`,
        path: "allowedMentions",
        direct: { content: "x", allowedMentions } as unknown as MessageInput,
        built: (entry: typeof builders) =>
            entry
                .message()
                .content("x")
                .allowedMentions(allowedMentions as unknown as AllowedMentions)
                .build(),
    })),
    {
        label: "embed null",
        path: "embeds[]",
        direct: { embeds: [null] } as unknown as MessageInput,
        built: (entry: typeof builders) =>
            entry
                .message()
                .embed(null as unknown as EmbedInput)
                .build(),
    },
]

const builderValidationRows: readonly BuilderValidationRow[] = [
    {
        label: "a built embed with an unknown own field",
        input: (entry) => entry.message().embed(new UnknownEmbed()).build(),
        path: "embeds[]",
        constraint: "allowedFields",
    },
    ...mentionSelections.map(({ label, path, value }) => ({
        label: `built ${path} as ${label}`,
        input: (entry: typeof builders) =>
            entry
                .message()
                .content("x")
                .allowedMentions(value as unknown as AllowedMentions)
                .build(),
        path,
        constraint: "type",
    })),
    ...nestedInputs.flatMap(({ label, path, direct, built }) => [
        { label: `direct ${label}`, input: () => direct, path, constraint: "type" },
        { label: `built ${label}`, input: built, path, constraint: "type" },
    ]),
]

// Builders pass malformed or unknown input through unchanged, so the send operation owns its rejection
test.each(modes.flatMap((mode) => builderValidationRows.map((row) => ({ mode, ...row }))))(
    "$mode send rejects $label at $path with $constraint before fetch",
    async ({ mode, input, path, constraint }) => {
        const fetch = vi.fn(async () => {
            throw new Error("Operation validation must reject the input before a request")
        })
        vi.stubGlobal("fetch", fetch)
        const client = await setup(mode)
        const message = input(mode === "default" ? builders : nativeBuilders)

        expect(await expectErr(client.messages.send("20", message))).toMatchObject({
            _tag: "MessageError",
            reason: "input",
            inputValidation: { path, constraint },
        })
        expect(fetch).not.toHaveBeenCalled()
    },
)

test("structural getter failures escape builder calls", () => {
    const failure = new Error("getter failure")
    const author: EmbedAuthorInput = Object.create(null, {
        name: {
            get() {
                throw failure
            },
        },
    })

    expect(() => builders.embed().author(author)).toThrow(failure)
})

test.each(modes)(
    "%s accepts ready MessageBuilder directly in send, reply, directMessages.send and WebhookClient.send while rejecting empty builders",
    async (mode) => {
        const bodies: Array<{ path: string; body: Record<string, unknown> }> = []
        const fixtureMessage = {
            id: "100",
            channel_id: "20",
            content: "built",
            author: { id: "30", username: "bot", bot: true },
        }
        stubFetchWithHostedDiscovery(async (url, init) => {
            const path = new URL(url).pathname
            if (path === "/api/v1/users/@me/channels") {
                return Response.json({
                    id: "20",
                    type: 1,
                    recipients: [fixtures.user({ id: "40" })],
                })
            }
            bodies.push({ path, body: JSON.parse(String(init.body)) as Record<string, unknown> })
            return Response.json(
                path.startsWith("/api/v1/webhooks/") ? { ...fixtureMessage, webhook_id: "90" } : fixtureMessage,
            )
        })

        const client = await setup(mode)
        const embed = builders.embed().title("Status")
        const ready = builders.message().content("Built once").embed(embed)

        // Compile-time guard: empty MessageBuilder<false> cannot be passed directly
        if (false) {
            const empty = builders.message()
            // @ts-expect-error Empty MessageBuilder<false> must select a body before send
            void client.messages.send("20", empty)
            // @ts-expect-error Empty MessageBuilder<false> must select a body before reply
            void client.messages.reply({ id: "10", channelId: "20" }, empty)
            // @ts-expect-error Empty MessageBuilder<false> must select a body before directMessages.send
            void client.directMessages.send("40", empty)
        }

        const sendOp = client.messages.send("20", ready)
        const replyOp = client.messages.reply({ id: "10", channelId: "20" }, ready)
        const dmOp = client.directMessages.send("40", ready)
        await settle(sendOp)
        await settle(replyOp)
        await settle(dmOp)

        // Mutating the builder after sending does not alter already-built payloads
        ready.content("Mutated later")

        const scope = Scope.makeUnsafe()
        const webhook =
            mode === "default"
                ? createWebhookClient({ id: "90", token: "fixture-webhook-token" })
                : await Effect.runPromise(
                      createNativeWebhook({ id: "90", token: "fixture-webhook-token" }).pipe(Scope.provide(scope)),
                  )
        onTestFinished(async () => {
            if (mode === "default") await (webhook as ReturnType<typeof createWebhookClient>).shutdown()
            await Effect.runPromise(Scope.close(scope, Exit.void))
        })
        if (false) {
            // @ts-expect-error Empty MessageBuilder<false> must select a body before webhook send
            void webhook.send(builders.message())
        }
        await settle(webhook.send(builders.message().content("From webhook")))

        expect(bodies.map((entry) => entry.path)).toEqual([
            "/api/v1/channels/20/messages",
            "/api/v1/channels/20/messages",
            "/api/v1/channels/20/messages",
            "/api/v1/webhooks/90/fixture-webhook-token",
        ])
        expect(bodies[0]!.body).toMatchObject({ content: "Built once", embeds: [{ title: "Status" }] })
        expect(bodies[1]!.body).toMatchObject({
            content: "Built once",
            message_reference: { message_id: "10", channel_id: "20" },
        })
        expect(bodies[2]!.body).toMatchObject({ content: "Built once" })
        expect(bodies[3]!.body).toMatchObject({ content: "From webhook" })

        // Runtime guard: an empty MessageBuilder cast past TypeScript fails local input validation before fetch
        const emptyRuntime = builders.message() as unknown as MessageBuilder<true>
        expect(await expectErr(client.messages.send("20", emptyRuntime))).toMatchObject({
            _tag: "MessageError",
            reason: "input",
        })
        expect(await expectErr(client.messages.reply({ id: "10", channelId: "20" }, emptyRuntime))).toMatchObject({
            _tag: "MessageError",
            reason: "input",
        })
        expect(await expectErr(webhook.send(emptyRuntime))).toMatchObject({
            _tag: "WebhookOperationError",
            reason: "input",
        })
    },
)

test.each(modes)("%s accepts ready MessageBuilder directly in bot event and command reply callbacks", async (mode) => {
    if (mode === "default") {
        const bot = createDefaultTestBot({
            events: {
                messageCreate: ({ message, reply }) => {
                    if (message.content === "hi") return reply(builders.message().content("Event reply"))
                },
            },
            commands: {
                prefix: "!",
                commands: {
                    ping: {
                        execute: ({ reply }) => reply(builders.message().content("Command reply")),
                    },
                },
            },
        })
        onTestFinished(() => bot.shutdown())
        await bot.ready()
        expect((await bot.say("hi")).map((entry) => entry.content)).toEqual(["Event reply"])
        expect((await bot.say("!ping")).map((entry) => entry.content)).toEqual(["Command reply"])
        return
    }
    const scope = Scope.makeUnsafe()
    onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)))
    const bot = await Effect.runPromise(
        createNativeTestBot({
            events: {
                messageCreate: ({ message, reply }) =>
                    message.content === "hi" ? reply(builders.message().content("Event reply")) : Effect.void,
            },
            commands: {
                prefix: "!",
                commands: {
                    ping: {
                        execute: ({ reply }) => reply(builders.message().content("Command reply")),
                    },
                },
            },
        }).pipe(Scope.provide(scope)),
    )
    await Effect.runPromise(bot.ready())
    expect((await Effect.runPromise(bot.say("hi"))).map((entry) => entry.content)).toEqual(["Event reply"])
    expect((await Effect.runPromise(bot.say("!ping"))).map((entry) => entry.content)).toEqual(["Command reply"])
})

test("MessageBuilder tts, nonce, suppressEmbeds and suppressNotifications set and clear delivery options", () => {
    expect(builders.message().content("hi").tts().build()).toEqual({ content: "hi", tts: true })
    expect(builders.message().content("hi").tts(false).build()).toEqual({ content: "hi", tts: false })
    expect(builders.message().content("hi").tts(undefined).build()).toEqual({ content: "hi", tts: true })
    for (const invalid of ["yes", 1, null, {}]) {
        expect(() => builders.message().tts(invalid as never)).toThrow(
            expect.objectContaining({ _tag: "ConfigurationError", field: "tts" }),
        )
    }

    expect(builders.message().content("hi").nonce("req-1").build()).toEqual({ content: "hi", nonce: "req-1" })
    expect(builders.message().content("hi").nonce(42).build()).toEqual({ content: "hi", nonce: 42 })

    expect(builders.message().content("hi").suppressEmbeds().build()).toEqual({
        content: "hi",
        flags: MessageFlags.SuppressEmbeds,
    })
    expect(builders.message().content("hi").suppressNotifications().build()).toEqual({
        content: "hi",
        flags: MessageFlags.SuppressNotifications,
    })
    expect(builders.message().content("hi").suppressEmbeds().suppressNotifications().build()).toEqual({
        content: "hi",
        flags: MessageFlags.SuppressEmbeds | MessageFlags.SuppressNotifications,
    })
    expect(
        builders.message().content("hi").suppressEmbeds().suppressNotifications().suppressEmbeds(false).build(),
    ).toEqual({
        content: "hi",
        flags: MessageFlags.SuppressNotifications,
    })
    expect(
        builders.message().content("hi").suppressEmbeds().suppressNotifications().suppressNotifications(false).build(),
    ).toEqual({
        content: "hi",
        flags: MessageFlags.SuppressEmbeds,
    })
    expect(builders.message().content("hi").suppressEmbeds().suppressEmbeds(false).build()).toEqual({
        content: "hi",
        flags: 0,
    })
    expect(builders.message().content("hi").suppressEmbeds(false).build()).toEqual({ content: "hi", flags: 0 })
    expect(builders.message().content("hi").flags(MessageFlags.SuppressEmbeds).suppressNotifications().build()).toEqual(
        {
            content: "hi",
            flags: MessageFlags.SuppressEmbeds | MessageFlags.SuppressNotifications,
        },
    )
    for (const invalid of ["yes", 1, null, {}]) {
        expect(() => builders.message().suppressEmbeds(invalid as never)).toThrow(
            expect.objectContaining({ _tag: "ConfigurationError", field: "flags" }),
        )
        expect(() => builders.message().suppressNotifications(invalid as never)).toThrow(
            expect.objectContaining({ _tag: "ConfigurationError", field: "flags" }),
        )
    }
})

test("MessageBuilder.addEmbeds accepts dynamic arrays while keeping body state accurate", () => {
    const dynamic: EmbedBuilder[] = [builders.embed().title("One"), builders.embed().title("Two")]
    const emptyList: EmbedInput[] = []
    const nonEmptyTuple: readonly [EmbedBuilder, ...EmbedBuilder[]] = [builders.embed().title("Tuple")]

    // Dynamic arrays compile after body selection, and empty dynamic arrays add nothing
    expect(
        builders
            .message()
            .content("hi")
            .addEmbeds(...dynamic)
            .build(),
    ).toEqual({
        content: "hi",
        embeds: [{ title: "One" }, { title: "Two" }],
    })
    expect(
        builders
            .message()
            .content("hi")
            .addEmbeds(...emptyList)
            .build(),
    ).toEqual({ content: "hi" })

    // Static non-empty arguments and tuples make the builder buildable
    expect(builders.message().addEmbeds(builders.embed().title("Single")).build()).toEqual({
        embeds: [{ title: "Single" }],
    })
    expect(
        builders
            .message()
            .addEmbeds(...nonEmptyTuple)
            .build(),
    ).toEqual({ embeds: [{ title: "Tuple" }] })

    // Dynamic spread on an empty builder compiles, but cannot build until a guaranteed body is selected
    const maybeBody = builders.message().addEmbeds(...dynamic)
    // @ts-expect-error A dynamic array might be empty, so build still requires a guaranteed body
    if (false) maybeBody.build()
    expect(maybeBody.content("now buildable").build()).toEqual({
        content: "now buildable",
        embeds: [{ title: "One" }, { title: "Two" }],
    })
})

test("MessageBuilder.addAttachments and addStickers accept dynamic arrays while keeping body state accurate", () => {
    const fileOne: AttachmentInput = { data: new Uint8Array([1]), filename: "one.txt" }
    const fileTwo: AttachmentInput = { data: new Uint8Array([2]), filename: "two.txt" }
    const dynamicFiles: AttachmentInput[] = [fileOne, fileTwo]
    const emptyFiles: AttachmentInput[] = []
    const nonEmptyFiles: readonly [AttachmentInput, ...AttachmentInput[]] = [fileOne]

    const dynamicStickers: string[] = ["101", "102"]
    const emptyStickers: string[] = []
    const nonEmptyStickers: readonly [string, ...string[]] = ["103"]

    // Dynamic arrays compile after body selection, and empty dynamic arrays add nothing
    expect(
        builders
            .message()
            .content("Hi")
            .addAttachments(...dynamicFiles)
            .addStickers(...dynamicStickers)
            .build(),
    ).toEqual({
        content: "Hi",
        attachments: [fileOne, fileTwo],
        stickerIds: ["101", "102"],
    })
    expect(
        builders
            .message()
            .content("Hi")
            .addAttachments(...emptyFiles)
            .addStickers(...emptyStickers)
            .build(),
    ).toEqual({ content: "Hi" })

    // Static non-empty arguments and tuples make an empty builder buildable
    expect(builders.message().addAttachments(fileOne).build()).toEqual({ attachments: [fileOne] })
    expect(
        builders
            .message()
            .addAttachments(...nonEmptyFiles)
            .build(),
    ).toEqual({ attachments: [fileOne] })
    expect(builders.message().addStickers("101").build()).toEqual({ stickerIds: ["101"] })
    expect(
        builders
            .message()
            .addStickers(...nonEmptyStickers)
            .build(),
    ).toEqual({ stickerIds: ["103"] })

    // Dynamic spreads on an empty builder compile, but stay unbuildable until a guaranteed body is selected
    const maybeAttachments = builders.message().addAttachments(...dynamicFiles)
    // @ts-expect-error A dynamic attachment array might be empty, so build still requires a guaranteed body
    if (false) maybeAttachments.build()
    expect(maybeAttachments.content("now buildable").build()).toEqual({
        content: "now buildable",
        attachments: [fileOne, fileTwo],
    })

    const maybeStickers = builders.message().addStickers(...dynamicStickers)
    // @ts-expect-error A dynamic sticker array might be empty, so build still requires a guaranteed body
    if (false) maybeStickers.build()
    expect(maybeStickers.content("now buildable").build()).toEqual({
        content: "now buildable",
        stickerIds: ["101", "102"],
    })
})

test("EmbedBuilder.from, clone and string shorthands copy independently", () => {
    const source: EmbedInput = {
        title: "Original",
        description: "Body",
        url: "https://example.com",
        color: 0x336699,
        timestamp: "2026-09-08T12:00:00.000Z",
        author: { name: "Author", url: "https://example.com/a", iconUrl: "https://example.com/ai.png" },
        footer: { text: "Footer", iconUrl: "https://example.com/fi.png" },
        image: { url: "https://example.com/img.png", description: "Img" },
        thumbnail: { url: "https://example.com/thumb.png", description: "Thumb" },
        fields: [{ name: "Status", value: "Ok", inline: true }],
    }
    const fromPlain = EmbedBuilder.from(source)
    ;(source.author as { name: string }).name = "Mutated"
    ;(source.footer as { text: string }).text = "Mutated"
    ;(source.image as { url: string }).url = "https://example.com/mutated.png"
    ;(source.thumbnail as { url: string }).url = "https://example.com/mutated.png"
    ;(source.fields as unknown as { value: string }[])[0]!.value = "Mutated"

    const cloned = fromPlain.clone()
    const fromBuilder = EmbedBuilder.from(fromPlain)
    fromPlain.title("Changed").field("Extra", "Value")

    const expectedOriginal: EmbedInput = {
        title: "Original",
        description: "Body",
        url: "https://example.com",
        color: 0x336699,
        timestamp: "2026-09-08T12:00:00.000Z",
        author: { name: "Author", url: "https://example.com/a", iconUrl: "https://example.com/ai.png" },
        footer: { text: "Footer", iconUrl: "https://example.com/fi.png" },
        image: { url: "https://example.com/img.png", description: "Img" },
        thumbnail: { url: "https://example.com/thumb.png", description: "Thumb" },
        fields: [{ name: "Status", value: "Ok", inline: true }],
    }
    expect(cloned.build()).toEqual(expectedOriginal)
    expect(fromBuilder.build()).toEqual(expectedOriginal)
    expect(fromPlain.build().title).toBe("Changed")
    expect(fromPlain.build().fields).toHaveLength(2)

    for (const invalid of [null, undefined, "text", 42, [], { fields: "not-array" }]) {
        expect(() => EmbedBuilder.from(invalid as never)).toThrow(
            expect.objectContaining({ _tag: "ConfigurationError", field: "embed" }),
        )
    }

    expect(
        builders
            .embed()
            .image("https://example.com/banner.png")
            .thumbnail("https://example.com/icon.png")
            .footer("Page 1 of 3")
            .build(),
    ).toEqual({
        image: { url: "https://example.com/banner.png" },
        thumbnail: { url: "https://example.com/icon.png" },
        footer: { text: "Page 1 of 3" },
    })
})

test.each(modes)(
    "%s round-trips a full received Embed through EmbedBuilder.from into messages.send and messages.edit cleanly",
    async (mode) => {
        const decoded = decodeEmbeds([
            {
                type: "rich",
                title: "Original",
                description: "Body",
                url: "https://example.com/post",
                color: 0x336699,
                timestamp: "2026-09-08T12:00:00.000Z",
                author: {
                    name: "Author",
                    url: "https://example.com/author",
                    icon_url: "https://example.com/author.png",
                    proxy_icon_url: "https://media.example.com/proxy-author.png",
                },
                footer: {
                    text: "Footer",
                    icon_url: "https://example.com/footer.png",
                    proxy_icon_url: "https://media.example.com/proxy-footer.png",
                },
                image: {
                    url: "https://example.com/image.png",
                    proxy_url: "https://media.example.com/proxy-image.png",
                    content_type: "image/png",
                    content_hash: "abc123",
                    width: 800,
                    height: 600,
                    description: "Banner",
                    placeholder: "base64-placeholder",
                    duration: 0,
                    flags: 32,
                },
                thumbnail: {
                    url: "https://example.com/thumb.png",
                    proxy_url: "https://media.example.com/proxy-thumb.png",
                    width: 128,
                    height: 128,
                    description: "Thumb",
                    flags: 0,
                },
                fields: [{ name: "Status", value: "Ok", inline: true }],
                provider: { name: "Example", url: "https://example.com" },
                video: {
                    url: "https://example.com/video.mp4",
                    proxy_url: "https://media.example.com/proxy-video.mp4",
                    duration: 15,
                    flags: 0,
                },
                audio: {
                    url: "https://example.com/audio.mp3",
                    duration: 45,
                    flags: 0,
                },
                html: "<div>Preview</div>",
                html_width: 640,
                html_height: 480,
                nsfw: false,
                children: [
                    {
                        type: "image",
                        image: { url: "https://example.com/child.png", width: 320, height: 240, flags: 0 },
                    },
                ],
            },
        ])
        expect(decoded).toHaveLength(1)
        const received = decoded![0]!

        const rebuilt = EmbedBuilder.from(received).title("Updated")
        const built = rebuilt.build()
        expect(built).toEqual({
            title: "Updated",
            description: "Body",
            url: "https://example.com/post",
            color: 0x336699,
            timestamp: "2026-09-08T12:00:00.000Z",
            author: {
                name: "Author",
                url: "https://example.com/author",
                iconUrl: "https://example.com/author.png",
            },
            footer: {
                text: "Footer",
                iconUrl: "https://example.com/footer.png",
            },
            image: { url: "https://example.com/image.png", description: "Banner" },
            thumbnail: { url: "https://example.com/thumb.png", description: "Thumb" },
            fields: [{ name: "Status", value: "Ok", inline: true }],
        })
        expect(built).not.toHaveProperty("type")
        expect(built).not.toHaveProperty("provider")
        expect(built).not.toHaveProperty("video")
        expect(built).not.toHaveProperty("audio")
        expect(built).not.toHaveProperty("children")
        expect(built.author).not.toHaveProperty("proxyIconUrl")
        expect(built.footer).not.toHaveProperty("proxyIconUrl")
        expect(built.image).not.toHaveProperty("flags")
        expect(built.image).not.toHaveProperty("proxyUrl")
        expect(built.thumbnail).not.toHaveProperty("width")

        const sentBodies: { method: string; body: Record<string, unknown> }[] = []
        stubFetchWithHostedDiscovery(async (_url, init) => {
            sentBodies.push({
                method: init.method ?? "GET",
                body: JSON.parse(String(init.body)) as Record<string, unknown>,
            })
            return Response.json({
                id: "100",
                channel_id: "20",
                content: "",
                author: { id: "30", username: "bot", bot: true },
            })
        })
        const client = await setup(mode)

        // Compile-time guard: received Embed and nested received objects cannot be passed or spread as EmbedInput
        if (false) {
            // @ts-expect-error Received Embed carries server-only read fields
            void client.messages.send("20", { embeds: [received] })
            // @ts-expect-error Spreading a received Embed retains server-only read fields
            void client.messages.send("20", { embeds: [{ ...received, title: "New" }] })
            // @ts-expect-error Received EmbedMedia carries server-only fields such as flags and proxyUrl
            void client.messages.send("20", { embeds: [{ image: received.image! }] })
            // @ts-expect-error Received EmbedMedia carries server-only fields on thumbnail as well
            void client.messages.send("20", { embeds: [{ thumbnail: received.thumbnail! }] })
            // @ts-expect-error Received EmbedAuthor carries server-only proxyIconUrl
            void client.messages.send("20", { embeds: [{ author: received.author! }] })
            // @ts-expect-error Received EmbedFooter carries server-only proxyIconUrl
            void client.messages.send("20", { embeds: [{ footer: received.footer! }] })
            // @ts-expect-error MessageBuilder.embed requires EmbedInput or EmbedBuilder rather than raw received Embed
            void builders.message().embed(received)
            // @ts-expect-error MessageBuilder.addEmbeds requires EmbedInput or EmbedBuilder rather than raw received Embed
            void builders.message().addEmbeds(received)
        }

        await settle(client.messages.send("20", { embeds: [built] }))
        await settle(client.messages.edit({ id: "100", channelId: "20" }, { embeds: [rebuilt] }))
        await settle(
            client.messages.send(
                "20",
                builders
                    .message()
                    .embed(EmbedBuilder.from(received))
                    .embed(EmbedBuilder.from(received.children![0]!))
                    .embed(
                        builders
                            .embed()
                            .author(received.author!)
                            .footer(received.footer!)
                            .image(received.image!)
                            .thumbnail(received.thumbnail!),
                    ),
            ),
        )
        expect(sentBodies.map((entry) => entry.method)).toEqual(["POST", "PATCH", "POST"])
        expect(sentBodies[0]!.body.embeds).toEqual([
            {
                title: "Updated",
                description: "Body",
                url: "https://example.com/post",
                color: 0x336699,
                timestamp: "2026-09-08T12:00:00.000Z",
                author: {
                    name: "Author",
                    url: "https://example.com/author",
                    icon_url: "https://example.com/author.png",
                },
                footer: { text: "Footer", icon_url: "https://example.com/footer.png" },
                image: { url: "https://example.com/image.png", description: "Banner" },
                thumbnail: { url: "https://example.com/thumb.png", description: "Thumb" },
                fields: [{ name: "Status", value: "Ok", inline: true }],
            },
        ])
        expect(sentBodies[1]!.body.embeds).toEqual(sentBodies[0]!.body.embeds)

        // Unknown user-supplied nested and top-level keys still surface as local allowedFields validation errors
        const badNested = EmbedBuilder.from({
            title: "Bad",
            author: { name: "Author", icon_url: "https://example.com/a.png" } as never,
        })
        expect(await expectErr(client.messages.send("20", { embeds: [badNested] }))).toMatchObject({
            _tag: "MessageError",
            reason: "input",
            inputValidation: { path: "embeds[].author", constraint: "allowedFields" },
        })
        const badTopLevel = EmbedBuilder.from({ title: "Bad", colour: 0xff0000 } as never)
        expect(await expectErr(client.messages.send("20", { embeds: [badTopLevel] }))).toMatchObject({
            _tag: "MessageError",
            reason: "input",
            inputValidation: { path: "embeds[]", constraint: "allowedFields" },
        })
        expect(await expectErr(client.messages.send("20", { embeds: [badTopLevel.clone()] }))).toMatchObject({
            _tag: "MessageError",
            reason: "input",
            inputValidation: { path: "embeds[]", constraint: "allowedFields" },
        })
    },
)

test.each(modes)(
    "%s MessageBuilder.embed, addEmbeds and build preserve server-only embed keys for local validation while EmbedBuilder.from strips them",
    async (mode) => {
        const fetch = vi.fn(async () =>
            Response.json({
                id: "100",
                channel_id: "20",
                content: "",
                author: { id: "30", username: "bot", bot: true },
            }),
        )
        vi.stubGlobal("fetch", fetch)
        const client = await setup(mode)
        const entry = mode === "default" ? builders : nativeBuilders

        const rawServerEmbed = {
            video: { url: "https://example.com/v.mp4" },
            nsfw: true,
            image: { url: "https://example.com/a.png", width: 400, flags: 32 },
        }

        // MessageBuilder.embed and build preserve both top-level and nested server-only keys
        const viaEmbedBuilder = entry.message().embed(rawServerEmbed as unknown as EmbedInput)
        const builtViaEmbed = viaEmbedBuilder.build()
        expect(builtViaEmbed).toEqual({ embeds: [rawServerEmbed] })
        expect(await expectErr(client.messages.send("20", builtViaEmbed))).toMatchObject({
            _tag: "MessageError",
            reason: "input",
            inputValidation: { path: "embeds[]", constraint: "allowedFields" },
        })
        expect(await expectErr(client.messages.send("20", viaEmbedBuilder))).toMatchObject({
            _tag: "MessageError",
            reason: "input",
            inputValidation: { path: "embeds[]", constraint: "allowedFields" },
        })

        // MessageBuilder.addEmbeds preserves server-only keys the same way
        const viaAddEmbeds = entry.message().addEmbeds(rawServerEmbed as unknown as EmbedInput)
        expect(viaAddEmbeds.build()).toEqual({ embeds: [rawServerEmbed] })
        expect(await expectErr(client.messages.send("20", viaAddEmbeds))).toMatchObject({
            _tag: "MessageError",
            reason: "input",
            inputValidation: { path: "embeds[]", constraint: "allowedFields" },
        })

        // Nested-only server read-only keys also stay intact so local validation rejects their exact nested path
        const nestedReadOnlyCases = [
            {
                path: "embeds[].image",
                embed: { image: { url: "https://example.com/a.png", width: 400, flags: 32 } },
            },
            {
                path: "embeds[].thumbnail",
                embed: { thumbnail: { url: "https://example.com/t.png", proxyUrl: "https://media.example.com/t.png" } },
            },
            {
                path: "embeds[].author",
                embed: { author: { name: "Author", proxyIconUrl: "https://media.example.com/a.png" } },
            },
            {
                path: "embeds[].footer",
                embed: { footer: { text: "Footer", proxyIconUrl: "https://media.example.com/f.png" } },
            },
        ] as const
        for (const { path, embed } of nestedReadOnlyCases) {
            const built = entry
                .message()
                .embed(embed as unknown as EmbedInput)
                .build()
            expect(built).toEqual({ embeds: [embed] })
            expect(await expectErr(client.messages.send("20", built))).toMatchObject({
                _tag: "MessageError",
                reason: "input",
                inputValidation: { path, constraint: "allowedFields" },
            })
        }

        // Own __proto__ keys stay own data properties and getters are read only once
        const protoPayload = JSON.parse('{"title":"Proto","__proto__":{"polluted":true}}') as EmbedInput
        const builtProto = entry.message().embed(protoPayload).build()
        expect(Object.hasOwn(builtProto.embeds![0]!, "__proto__")).toBe(true)
        expect(Object.getPrototypeOf(builtProto.embeds![0]!)).toBe(Object.prototype)
        expect(await expectErr(client.messages.send("20", builtProto))).toMatchObject({
            _tag: "MessageError",
            reason: "input",
            inputValidation: { path: "embeds[]", constraint: "allowedFields" },
        })

        let reads = 0
        const singleReadEmbed = {
            get video() {
                reads += 1
                return { url: "https://example.com/v.mp4" }
            },
        }
        const singleReadBuilt = entry
            .message()
            .embed(singleReadEmbed as unknown as EmbedInput)
            .build()
        expect(reads).toBe(1)
        expect(singleReadBuilt).toEqual({ embeds: [{ video: { url: "https://example.com/v.mp4" } }] })
        expect(fetch).not.toHaveBeenCalled()

        // Copying a received Embed through EmbedBuilder.from strips read-only keys so MessageBuilder.embed sends cleanly
        const received = decodeEmbeds([
            {
                type: "rich",
                title: "Received",
                video: { url: "https://example.com/v.mp4", flags: 0 },
                nsfw: true,
                image: { url: "https://example.com/a.png", width: 400, flags: 32 },
            },
        ])![0]!
        stubFetchWithHostedDiscovery(async () =>
            Response.json({
                id: "100",
                channel_id: "20",
                content: "",
                author: { id: "30", username: "bot", bot: true },
            }),
        )
        const sent = await settle(client.messages.send("20", entry.message().embed(EmbedBuilder.from(received))))
        expect(sent.id).toBe("100")
    },
)
