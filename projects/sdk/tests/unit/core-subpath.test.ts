import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, test } from "vitest"
import { parseAst } from "vitest/node"
import * as core from "../../src/core.js"
import {
    AllowedMentions,
    AssetFormats,
    AssetQualities,
    AuditLogActions,
    ChannelType,
    ConfigurationError,
    EmbedBuilder,
    EmbedLimits,
    EmbedMediaFlags,
    FluxerlyError,
    GatewayCloseCode,
    GatewayOpcode,
    GuildFeatureToggles,
    GuildFeatures,
    GuildOperationError,
    HelperError,
    MessageAttachmentFlags,
    MessageBuilder,
    MessageEmbedTypes,
    MessageFlags,
    MessageLimits,
    MessageReferenceTypes,
    MessageType,
    OAuthScopes,
    Permissions,
    StagePrivacyLevel,
    TimestampStyles,
    UserFlags,
    WebhookType,
    assets,
    auditLogChanges,
    builders,
    calculatePermissions,
    calculatePermissionsForRoles,
    colors,
    createOAuthState,
    createPkce,
    createPkcePair,
    createState,
    display,
    format,
    groupChannelsByCategory,
    guildFeatures,
    hierarchy,
    isThreadChannel,
    links,
    parseFluxerMarkdown,
    parseWebhookUrl,
    permissionBits,
    reactions,
    renderCard,
    resolveMentions,
    snowflakes,
    sortChannels,
    text,
    validateMessageInput,
    voiceWaveform,
    type Guild,
    type GuildMember,
    type GuildPublicThreadChannel,
    type GuildRole,
    type GuildStageChannel,
    type GuildTextChannel,
} from "../../src/core.js"
import { SDK_HOMEPAGE } from "../../src/internal/sdk-version.js"
import { defaultUserAgent, resolveDefaultUserAgent } from "../../src/internal/transport/user-agent.js"

const sdkRoot = fileURLToPath(new URL("../../", import.meta.url))
const distRoot = resolve(sdkRoot, "dist")

function collectModuleSpecifiers(source: string): string[] {
    const ast = parseAst(source, { lang: "js" })
    const specs: string[] = []
    const walk = (node: unknown) => {
        if (!node || typeof node !== "object") return
        if (Array.isArray(node)) {
            for (const item of node) walk(item)
            return
        }
        const record = node as Record<string, unknown>
        const type = record.type
        if (
            (type === "ImportDeclaration" || type === "ExportNamedDeclaration" || type === "ExportAllDeclaration") &&
            record.source &&
            typeof (record.source as { value?: unknown }).value === "string"
        ) {
            specs.push((record.source as { value: string }).value)
        } else if (
            type === "ImportExpression" &&
            record.source &&
            (record.source as { type?: unknown }).type === "Literal" &&
            typeof (record.source as { value?: unknown }).value === "string"
        ) {
            specs.push((record.source as { value: string }).value)
        }
        for (const value of Object.values(record)) walk(value)
    }
    walk(ast)
    return specs
}

function collectTransitiveExternalImports(entryAbsPath: string): Map<string, string[]> {
    const visited = new Set<string>()
    const externals = new Map<string, string[]>()

    const visit = (filePath: string) => {
        if (visited.has(filePath)) return
        visited.add(filePath)
        const source = readFileSync(filePath, "utf8")
        for (const spec of collectModuleSpecifiers(source)) {
            if (spec.startsWith(".")) {
                const target = resolve(dirname(filePath), spec)
                if (existsSync(target)) visit(target)
                continue
            }
            if (spec.startsWith("#sdk/")) {
                const sub = spec.slice(5)
                const target = resolve(distRoot, sub.endsWith(".js") ? sub : `${sub}.js`)
                if (existsSync(target)) visit(target)
                continue
            }
            const list = externals.get(spec) ?? []
            list.push(filePath.slice(distRoot.length + 1).replaceAll("\\", "/"))
            externals.set(spec, list)
        }
    }

    visit(entryAbsPath)
    return externals
}

describe("core subpath exports, SDK version parity and Web Crypto PKCE", () => {
    test("exports pure constants, helpers, builders, errors and runtime functions", () => {
        expect(Object.values(core).some((value) => typeof value === "function")).toBe(true)
        expect(Permissions.Administrator).toBe(1n << 3n)
        expect(ChannelType.Text).toBe(0)
        expect(isThreadChannel({ type: ChannelType.PublicThread } as GuildPublicThreadChannel)).toBe(true)
        expect(MessageFlags.SuppressEmbeds).toBe(4)
        expect(MessageType.Reply).toBe(19)
        expect(UserFlags.Staff).toBeTypeOf("number")
        expect(AuditLogActions.GuildUpdate).toBeTypeOf("number")
        expect(GuildFeatures.AnimatedIcon).toBeTypeOf("string")
        expect(GuildFeatureToggles.VisitsEnabled).toBeTypeOf("string")
        expect(OAuthScopes.Identify).toBe("identify")
        expect(WebhookType.Incoming).toBe(1)
        expect(StagePrivacyLevel.GuildOnly).toBeTypeOf("number")
        expect(TimestampStyles.RelativeTime).toBe("R")
        expect(AssetFormats.Webp).toBe("webp")
        expect(AssetQualities.High).toBe("high")
        expect(GatewayOpcode.Dispatch).toBe(0)
        expect(GatewayCloseCode.AuthenticationFailed).toBe(4004)
        expect(AllowedMentions.none.everyone).toBe(false)
        expect(MessageLimits.content).toBe(4_000)
        expect(EmbedLimits.totalCharacters).toBe(6_000)
        expect(MessageAttachmentFlags.IsSpoiler).toBe(8)
        expect(EmbedMediaFlags.IsAnimated).toBe(32)
        expect(MessageEmbedTypes.Rich).toBe("rich")
        expect(MessageReferenceTypes.Forward).toBe(1)

        expect(permissionBits.has(Permissions.SendMessages, "SendMessages")).toBe(true)
        expect(colors.parse("#ff8800")).toBe(0xff8800)
        expect(colors.tryParse("#ff8800")).toEqual({ ok: true, value: 0xff8800 })
        expect(colors.tryParse("bad").ok).toBe(false)
        expect(format.tryParseMention("<@123>")).toEqual({ ok: true, value: { kind: "user", id: "123" } })
        expect(snowflakes.tryParse("123")).toEqual({ ok: true, value: 123n })
        expect(display.name({ username: "alice", displayName: "Alice" })).toBe("Alice")
        expect(text.truncate("abcdef", { maxLength: 4 })).toBe("abc…")
        expect(links.channel({ id: "2", guildId: "1" })).toBe("https://fluxer.com/channels/1/2")
        expect(assets.defaultAvatar("12")).toBe("https://fluxerstatic.com/avatars/0.png")
        expect(voiceWaveform([0, 0.5, -0.5, 1], 48_000).duration).toBeGreaterThan(0)
        expect(builders.embed().title("Hi").build()).toEqual({ title: "Hi" })
        expect(new MessageBuilder().content("Hi").build()).toEqual({ content: "Hi" })
        expect(parseWebhookUrl("https://fluxer.com/api/webhooks/12345/secret_tok")).toEqual({
            id: "12345",
            token: "secret_tok",
        })
        expect(hierarchy).toBeDefined()
        expect(reactions).toBeDefined()
        expect(auditLogChanges).toBeDefined()
        expect(sortChannels).toBeTypeOf("function")
        expect(groupChannelsByCategory).toBeTypeOf("function")
        expect(guildFeatures).toBeDefined()
        expect(calculatePermissionsForRoles).toBeTypeOf("function")
        expect(new ConfigurationError("configuration", "bad")).toBeInstanceOf(FluxerlyError)
        expect(new HelperError("colors.parse", "color")).toBeInstanceOf(FluxerlyError)
    })

    test("defaultUserAgent reads live package.json metadata on Node.js and falls back cleanly without getBuiltinModule", () => {
        const manifest = JSON.parse(readFileSync(resolve(sdkRoot, "package.json"), "utf8")) as {
            version: string
            homepage: string
        }
        expect(SDK_HOMEPAGE).toBe(manifest.homepage)
        const liveUserAgent = defaultUserAgent()
        expect(liveUserAgent).toBe(`Fluxerly.js/${manifest.version} (+${manifest.homepage})`)

        const originalDescriptor = Object.getOwnPropertyDescriptor(process, "getBuiltinModule")
        try {
            Object.defineProperty(process, "getBuiltinModule", {
                value: undefined,
                configurable: true,
                writable: true,
            })
            expect(resolveDefaultUserAgent()).toBe(`Fluxerly.js/unknown (+${SDK_HOMEPAGE})`)

            Object.defineProperty(process, "getBuiltinModule", {
                value: () => ({
                    readFileSync: () =>
                        JSON.stringify({ version: "bad version", homepage: "http://insecure.example/" }),
                }),
                configurable: true,
                writable: true,
            })
            expect(resolveDefaultUserAgent()).toBe(`Fluxerly.js/unknown (+${SDK_HOMEPAGE})`)

            Object.defineProperty(process, "getBuiltinModule", {
                value: () => {
                    throw new Error("fs unavailable")
                },
                configurable: true,
                writable: true,
            })
            expect(resolveDefaultUserAgent()).toBe(`Fluxerly.js/unknown (+${SDK_HOMEPAGE})`)

            Object.defineProperty(process, "getBuiltinModule", {
                value: () => ({
                    readFileSync: () =>
                        JSON.stringify({
                            name: "@neontechspace/fluxerly",
                            version: "1008.0.0-nightly.20261210.1",
                            homepage: "https://custom.example/",
                        }),
                }),
                configurable: true,
                writable: true,
            })
            expect(resolveDefaultUserAgent()).toBe("Fluxerly.js/1008.0.0-nightly.20261210.1 (+https://custom.example/)")

            // Unrelated host app package.json (wrong or missing name) must never leak into User-Agent
            for (const foreign of [
                { name: "unrelated-host-app", version: "9.9.9", homepage: "https://host.example/" },
                { version: "9.9.9", homepage: "https://host.example/" },
            ]) {
                Object.defineProperty(process, "getBuiltinModule", {
                    value: () => ({ readFileSync: () => JSON.stringify(foreign) }),
                    configurable: true,
                    writable: true,
                })
                expect(resolveDefaultUserAgent()).toBe(`Fluxerly.js/unknown (+${SDK_HOMEPAGE})`)
            }

            // RFC 9110 syntax: parens/backslashes in version or homepage are rejected, and oversized values fall back
            Object.defineProperty(process, "getBuiltinModule", {
                value: () => ({
                    readFileSync: () =>
                        JSON.stringify({
                            name: "@neontechspace/fluxerly",
                            version: "1.0.0) (Injected/1",
                            homepage: "https://custom.example/a)b",
                        }),
                }),
                configurable: true,
                writable: true,
            })
            expect(resolveDefaultUserAgent()).toBe(`Fluxerly.js/unknown (+${SDK_HOMEPAGE})`)

            Object.defineProperty(process, "getBuiltinModule", {
                value: () => ({
                    readFileSync: () =>
                        JSON.stringify({
                            name: "@neontechspace/fluxerly",
                            version: "1.0.0",
                            homepage: `https://custom.example/${"a".repeat(600)}`,
                        }),
                }),
                configurable: true,
                writable: true,
            })
            expect(resolveDefaultUserAgent()).toBe(`Fluxerly.js/1.0.0 (+${SDK_HOMEPAGE})`)

            Object.defineProperty(process, "getBuiltinModule", {
                value: () => ({
                    readFileSync: () =>
                        JSON.stringify({
                            name: "@neontechspace/fluxerly",
                            version: `1.0.${"0".repeat(600)}`,
                            homepage: "https://custom.example/",
                        }),
                }),
                configurable: true,
                writable: true,
            })
            expect(resolveDefaultUserAgent()).toBe(`Fluxerly.js/unknown (+${SDK_HOMEPAGE})`)
        } finally {
            if (originalDescriptor) Object.defineProperty(process, "getBuiltinModule", originalDescriptor)
            else delete (process as { getBuiltinModule?: unknown }).getBuiltinModule
        }

        // Cached defaultUserAgent keeps the live Node.js value without leaking test overrides
        expect(defaultUserAgent()).toBe(liveUserAgent)
    })

    test("Web Crypto PKCE and OAuth state match node:crypto SHA-256 base64url exactly", () => {
        const seenVerifiers = new Set<string>()
        const seenStates = new Set<string>()
        for (let iteration = 0; iteration < 20; iteration += 1) {
            const pair = iteration % 2 === 0 ? createPkcePair() : createPkce()
            expect(Object.isFrozen(pair)).toBe(true)
            expect(pair.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/)
            expect(pair.challenge).toMatch(/^[A-Za-z0-9_-]{43}$/)
            const expectedChallenge = createHash("sha256").update(pair.verifier).digest("base64url")
            expect(pair.challenge).toBe(expectedChallenge)
            expect(seenVerifiers.has(pair.verifier)).toBe(false)
            seenVerifiers.add(pair.verifier)

            const state = iteration % 2 === 0 ? createOAuthState() : createState()
            expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/)
            expect(seenStates.has(state)).toBe(false)
            seenStates.add(state)
        }
    })
})

describe("pure calculatePermissions without Effect", () => {
    const guild: Guild = { id: "100", name: "Guild", ownerId: "1", features: [] }
    const everyone: GuildRole = {
        id: "100",
        guildId: "100",
        name: "@everyone",
        color: 0,
        position: 0,
        permissions: Permissions.ViewChannel | Permissions.SendMessages,
        hoist: false,
        mentionable: false,
        managed: false,
    }
    const mod: GuildRole = {
        id: "101",
        guildId: "100",
        name: "Mod",
        color: 0,
        position: 2,
        permissions: Permissions.ManageMessages | Permissions.SendMessagesInThreads | Permissions.Speak,
        hoist: false,
        mentionable: false,
        managed: false,
    }
    const admin: GuildRole = {
        id: "102",
        guildId: "100",
        name: "Admin",
        color: 0,
        position: 5,
        permissions: Permissions.Administrator,
        hoist: false,
        mentionable: false,
        managed: false,
    }
    const textChannel: GuildTextChannel = {
        id: "200",
        guildId: "100",
        type: ChannelType.Text,
        name: "general",
        permissionOverwrites: [
            { id: "100", type: "role", allow: 0n, deny: Permissions.SendMessages },
            { id: "101", type: "role", allow: Permissions.SendMessages, deny: 0n },
            { id: "50", type: "member", allow: Permissions.ManageChannels, deny: Permissions.ManageMessages },
        ],
    }
    const threadChannel: GuildPublicThreadChannel = {
        id: "201",
        guildId: "100",
        parentId: "200",
        type: ChannelType.PublicThread,
        name: "thread",
        ownerId: "1",
        archived: false,
        locked: false,
        autoArchiveMinutes: 60,
        archiveTimestamp: "2026-01-01T00:00:00.000Z",
        createdAt: "2026-01-01T00:00:00.000Z",
    }
    const stageChannel: GuildStageChannel = {
        id: "202",
        guildId: "100",
        type: ChannelType.Stage,
        name: "stage",
        permissionOverwrites: [],
    }
    const makeMember = (userId: string, roleIds: readonly string[]): GuildMember => ({
        guildId: "100",
        userId,
        username: `user-${userId}`,
        isBot: false,
        roleIds,
        joinedAt: "2026-01-01T00:00:00.000Z",
    })

    test("handles guild owner, Administrator, member/role overwrites, threads and stage masks", () => {
        expect(calculatePermissions({ guild, member: makeMember("1", []), roles: [everyone] })).toBe((1n << 64n) - 1n)
        expect(
            calculatePermissions({
                guild,
                member: makeMember("9", ["102"]),
                roles: [everyone, admin],
                channel: textChannel,
            }),
        ).toBe((1n << 64n) - 1n)

        // Member overwrite beats role overwrite (allows ManageChannels, denies ManageMessages)
        expect(
            calculatePermissions({
                guild,
                member: makeMember("50", ["101"]),
                roles: [everyone, mod],
                channel: textChannel,
            }),
        ).toBe(
            Permissions.ViewChannel |
                Permissions.SendMessages |
                Permissions.SendMessagesInThreads |
                Permissions.Speak |
                Permissions.ManageChannels,
        )

        // Thread clears SendMessages when SendMessagesInThreads is absent
        expect(
            calculatePermissions({
                guild,
                member: makeMember("60", []),
                roles: [everyone],
                channel: threadChannel,
                parentChannel: textChannel,
            }),
        ).toBe(Permissions.ViewChannel)

        // Stage channel clears Speak
        expect(
            calculatePermissions({
                guild,
                member: makeMember("60", ["101"]),
                roles: [everyone, mod],
                channel: stageChannel,
            }),
        ).toBe(
            Permissions.ViewChannel |
                Permissions.SendMessages |
                Permissions.ManageMessages |
                Permissions.SendMessagesInThreads,
        )

        expect(() =>
            calculatePermissions({
                guild,
                member: makeMember("60", ["999"]),
                roles: [everyone],
            }),
        ).toThrow(GuildOperationError)
    })
})

describe("parseFluxerMarkdown and resolveMentions", () => {
    test("parses rich inline formatting, code blocks, mentions, timestamps, custom emojis and safe HTTPS links", () => {
        const sample = [
            "**bold** *italic* _underItalic_ __underline__ ~~strike~~ ||secret|| ***both***",
            "snake_case_word \\*escaped\\* `inline` ``with ` tick``",
            "<@123> <@!456> <#789> <@&101> <t:1700000000:R> <t:1700000000> <:wave:222> <a:spin:333>",
            "Visit https://fluxer.com/docs/intro. And (https://en.wikipedia.org/wiki/Flux_(software)) and <https://example.com/a>!",
            "```ts\nconst ok = true\n```",
        ].join(" ")
        const ast = parseFluxerMarkdown(sample)
        expect(Object.isFrozen(ast)).toBe(true)

        expect(ast.some((n) => n.type === "bold")).toBe(true)
        expect(ast.some((n) => n.type === "italic")).toBe(true)
        expect(ast.some((n) => n.type === "underline")).toBe(true)
        expect(ast.some((n) => n.type === "strikethrough")).toBe(true)
        expect(ast.some((n) => n.type === "spoiler")).toBe(true)
        expect(ast.some((n) => n.type === "inlineCode" && n.code === "inline")).toBe(true)
        expect(ast.some((n) => n.type === "inlineCode" && n.code === "with ` tick")).toBe(true)
        expect(ast.some((n) => n.type === "codeBlock" && n.language === "ts" && n.code === "const ok = true")).toBe(
            true,
        )
        expect(ast.some((n) => n.type === "text" && n.value.includes("snake_case_word *escaped*"))).toBe(true)

        const mentions = ast.filter((n) => n.type === "mention")
        expect(mentions).toEqual([
            { type: "mention", kind: "user", id: "123" },
            { type: "mention", kind: "user", id: "456" },
            { type: "mention", kind: "channel", id: "789" },
            { type: "mention", kind: "role", id: "101" },
        ])

        const timestamps = ast.filter((n) => n.type === "timestamp")
        expect(timestamps).toEqual([
            { type: "timestamp", unixSeconds: 1_700_000_000, style: "R" },
            { type: "timestamp", unixSeconds: 1_700_000_000, style: "f" },
        ])

        const emojis = ast.filter((n) => n.type === "customEmoji")
        expect(emojis).toEqual([
            { type: "customEmoji", name: "wave", id: "222", animated: false },
            { type: "customEmoji", name: "spin", id: "333", animated: true },
        ])

        const urlNodes = ast.filter((n) => n.type === "link")
        expect(urlNodes.map((n) => n.href)).toEqual([
            "https://fluxer.com/docs/intro",
            "https://en.wikipedia.org/wiki/Flux_(software)",
            "https://example.com/a",
        ])
    })

    test("keeps unsafe URI schemes and deeply nested formatting SSR-safe", () => {
        const unsafe =
            "javascript:alert(1) data:text/html,<script>x</script> http://insecure.example <javascript:void(0)> https://user:pass@secret.example"
        const ast = parseFluxerMarkdown(unsafe)
        expect(ast.every((node) => node.type === "text")).toBe(true)

        const deep = `${"**".repeat(40)}deep${"**".repeat(40)}`
        const deepAst = parseFluxerMarkdown(deep)
        expect(deepAst.length).toBeGreaterThan(0)
        expect(() => parseFluxerMarkdown(123 as never)).toThrow(ConfigurationError)
    })

    test("resolveMentions replaces mentions outside code spans and blocks using maps, records and callbacks", () => {
        const input = "Hi <@123> <@!456> in <#789> for <@&101> and `<@123>` plus ```\n<#789>\n``` and <@999>"
        const resolved = resolveMentions(input, {
            users: new Map([
                ["123", "Alice"],
                ["456", "Bob"],
            ]),
            channels: { "789": "announcements" },
            roles: (id) => (id === "101" ? "Mods" : undefined),
        })
        expect(resolved).toBe(
            "Hi @Alice @Bob in #announcements for @Mods and `<@123>` plus ```\n<#789>\n``` and <@999>",
        )
        expect(() => resolveMentions(123 as never, {})).toThrow(ConfigurationError)
        expect(() => resolveMentions("ok", null as never)).toThrow(ConfigurationError)
    })
})

describe("renderCard and validateMessageInput", () => {
    test("renderCard splits >1024-char field values into continued fields and defaults allowedMentions to none", () => {
        const longValue = `${"word ".repeat(300)}end`
        const rendered = renderCard({
            title: "Deployment Report",
            color: "#3d66b8",
            fields: [{ name: "Logs", value: longValue, inline: true }],
            footer: "Build #42",
        })
        expect(rendered.mode).toBe("embed")
        expect(rendered.messages).toHaveLength(1)
        const [message] = rendered.messages
        expect(message!.allowedMentions).toEqual(AllowedMentions.none)
        const [embed] = message!.embeds as readonly {
            fields?: readonly { name: string; value: string }[]
            color?: number
        }[]
        expect(embed!.color).toBe(0x3d66b8)
        expect(embed!.fields!.length).toBeGreaterThan(1)
        expect(embed!.fields![0]!.name).toBe("Logs")
        expect(embed!.fields![1]!.name).toBe("Logs (continued)")
        for (const field of embed!.fields!) expect(field.value.length).toBeLessThanOrEqual(EmbedLimits.fieldValue)
        expect(validateMessageInput(message)).toEqual([])
    })

    test("renderCard spills >25 fields and >6000 embed chars across multiple embeds and valid messages", () => {
        const fields = Array.from({ length: 30 }, (_, index) => ({
            name: `Field ${index + 1}`,
            value: "x".repeat(300),
        }))
        const rendered = renderCard({
            title: "Large Audit",
            description: "Summary",
            color: 0x00aa88,
            fields,
            footer: "Done",
        })
        expect(rendered.mode).toBe("embed")
        expect(rendered.messages.length).toBeGreaterThan(1)
        for (const message of rendered.messages) {
            expect(message.allowedMentions).toEqual(AllowedMentions.none)
            expect(validateMessageInput(message)).toEqual([])
            const embeds = message.embeds ?? []
            expect(embeds.length).toBeLessThanOrEqual(MessageLimits.embeds)
            for (const embed of embeds) {
                const plain = embed instanceof EmbedBuilder ? embed.build() : embed
                expect((plain.fields ?? []).length).toBeLessThanOrEqual(EmbedLimits.fields)
            }
        }
    })

    test("renderCard text mode splits at 2000 and 4000 boundaries and defaults allowedMentions to none", () => {
        const body = "paragraph text ".repeat(350)
        const split2k = renderCard(
            { title: "Alert", description: body, footer: "System" },
            { mode: "text", maxTextLength: 2_000 },
        )
        expect(split2k.mode).toBe("text")
        expect(split2k.messages.length).toBeGreaterThan(2)
        for (const message of split2k.messages) {
            expect((message.content as string).length).toBeLessThanOrEqual(2_000)
            expect(message.allowedMentions).toEqual(AllowedMentions.none)
            expect(validateMessageInput(message)).toEqual([])
        }

        const split4k = renderCard({ title: "Alert", description: body }, { mode: "text", maxTextLength: 4_000 })
        expect(split4k.messages.length).toBeLessThan(split2k.messages.length)
        for (const message of split4k.messages) {
            expect((message.content as string).length).toBeLessThanOrEqual(4_000)
        }
    })

    test("validateMessageInput returns all structured form issues matching Fluxer limits", () => {
        expect(validateMessageInput("Hello Fluxer")).toEqual([])
        expect(validateMessageInput({ embeds: [{ color: " +016777215 " }, { color: "1e2" }] })).toEqual([
            expect.objectContaining({ path: "embeds[1].color", code: "range" }),
        ])
        expect(
            validateMessageInput(new MessageBuilder().embed(new EmbedBuilder().title("Card").color("#112233"))),
        ).toEqual([])

        const issues = validateMessageInput({
            content: "a".repeat(4_001),
            embeds: [
                {
                    title: "t".repeat(257),
                    color: 0x1_000_000,
                    timestamp: "2026-04-31T00:00:00Z",
                    url: "javascript:alert(1)",
                    fields: Array.from({ length: 26 }, () => ({ name: "n", value: "v".repeat(1_025) })),
                    extraReadOnly: true,
                },
            ],
            stickerIds: ["1", "2", "3", "bad"],
            allowedMentions: { everyone: true, users: ["123"] },
            nonce: "x".repeat(33),
            flags: MessageFlags.Crossposted,
            unknownTopLevel: 1,
        })
        const paths = new Set(issues.map((issue) => issue.path))
        expect(paths.has("unknownTopLevel")).toBe(true)
        expect(paths.has("content")).toBe(true)
        expect(paths.has("embeds[0].title")).toBe(true)
        expect(paths.has("embeds[0].color")).toBe(true)
        expect(paths.has("embeds[0].timestamp")).toBe(true)
        expect(paths.has("embeds[0].url")).toBe(true)
        expect(paths.has("embeds[0].fields")).toBe(true)
        expect(paths.has("embeds[0].fields[0].value")).toBe(true)
        expect(paths.has("embeds[0].extraReadOnly")).toBe(true)
        expect(paths.has("embeds")).toBe(true)
        expect(paths.has("stickerIds")).toBe(true)
        expect(paths.has("stickerIds[3]")).toBe(true)
        expect(paths.has("allowedMentions")).toBe(true)
        expect(paths.has("nonce")).toBe(true)
        expect(paths.has("flags")).toBe(true)

        // Invisible-only message fails body required rule
        const invisibleIssues = validateMessageInput({ content: "\u200b   " })
        expect(invisibleIssues).toContainEqual(expect.objectContaining({ path: "input", code: "required" }))
    })
})

describe("dist/core.js transitive zero-dependency audit", () => {
    test("dist/core.js and pure transport modules have zero transitive node:*, ws, effect or neverthrow imports", () => {
        const targets = [
            "core.js",
            "oauth.js",
            "internal/markdown.js",
            "internal/cards.js",
            "internal/sdk-version.js",
            "internal/transport/user-agent.js",
            "internal/transport/http.js",
        ]
        for (const rel of targets) {
            const fullPath = resolve(distRoot, rel)
            expect(existsSync(fullPath), `${rel} must be built before running core audit`).toBe(true)
            const externals = collectTransitiveExternalImports(fullPath)
            for (const [spec, fromFiles] of externals) {
                const forbidden =
                    spec.startsWith("node:") ||
                    spec === "ws" ||
                    spec === "effect" ||
                    spec.startsWith("effect/") ||
                    spec === "neverthrow"
                expect(forbidden, `${rel} must not transitively import ${spec} (from ${fromFiles.join(", ")})`).toBe(
                    false,
                )
            }
            expect(externals.size, `${rel} must have zero external dependencies`).toBe(0)
        }
    })
})
