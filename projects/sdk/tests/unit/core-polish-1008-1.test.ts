import { Cause, Effect, Exit } from "effect"
import { afterEach, describe, expect, test, vi } from "vitest"
import { createInstanceAssets } from "../../src/assets.js"
import * as core from "../../src/core.js"
import * as native from "../../src/effect.js"
import * as defaultApi from "../../src/index.js"
import { maskValue } from "../../src/internal/masking.js"
import { threadCpuMs } from "../support/cpu-time.js"

const userId = "1750000000000000000"
const guildId = "1750000000000000001"
const channelId = "1750000000000000002"
const roleId = "1750000000000000003"
const webhookId = "1750000000000000004"
const emojiId = "1750000000000000005"

afterEach(() => {
    vi.unstubAllGlobals()
})

describe("assets max hash length and non-throwing tryAssets", () => {
    test("tryAssets mirrors every assets method across core, default and effect entry points", () => {
        const assetKeys = Object.keys(core.assets).toSorted()
        expect(Object.keys(core.tryAssets).toSorted()).toEqual(assetKeys)
        expect(Object.keys(defaultApi.tryAssets).toSorted()).toEqual(assetKeys)
        expect(Object.keys(native.tryAssets).toSorted()).toEqual(assetKeys)
        expect(assetKeys).toHaveLength(19)

        const user = { id: userId, avatar: "avatar_hash" }
        const profile = { user: { id: userId }, profile: { banner: "banner_hash" } }
        const member = {
            guildId,
            userId,
            avatar: "member_avatar",
            banner: "member_banner",
            profileFlags: 0,
        }
        const guild = {
            id: guildId,
            icon: "icon_hash",
            banner: "guild_banner",
            splash: "splash_hash",
            embedSplash: "embed_hash",
        }
        const dm = { id: channelId, icon: "dm_icon" }
        const webhook = { id: webhookId, avatar: "wh_avatar" }
        const badge = { asset: "badge_hash", assetUrl: null, smallAsset: "badge_small" }
        const role = { id: roleId, icon: "role_icon" }
        const emoji = { id: emojiId, animated: true }
        const sticker = { id: emojiId, animated: false }

        const cases: readonly Readonly<{
            name: keyof core.AssetHelpers
            expected: string | null | undefined
            runCore: () => core.CoreResult<string | null | undefined, core.AssetUrlError>
            runDefault: () => defaultApi.Result<string | null | undefined, core.AssetUrlError>
            runNative: () => Effect.Effect<string | null | undefined, core.AssetUrlError>
        }>[] = [
            {
                name: "soundboardSound",
                expected: core.assets.soundboardSound(emoji),
                runCore: () => core.tryAssets.soundboardSound(emoji),
                runDefault: () => defaultApi.tryAssets.soundboardSound(emoji),
                runNative: () => native.tryAssets.soundboardSound(emoji),
            },
            {
                name: "userBanner",
                expected: core.assets.userBanner(profile),
                runCore: () => core.tryAssets.userBanner(profile),
                runDefault: () => defaultApi.tryAssets.userBanner(profile),
                runNative: () => native.tryAssets.userBanner(profile),
            },
            {
                name: "avatar",
                expected: core.assets.avatar(user),
                runCore: () => core.tryAssets.avatar(user),
                runDefault: () => defaultApi.tryAssets.avatar(user),
                runNative: () => native.tryAssets.avatar(user),
            },
            {
                name: "defaultAvatar",
                expected: core.assets.defaultAvatar(userId),
                runCore: () => core.tryAssets.defaultAvatar(userId),
                runDefault: () => defaultApi.tryAssets.defaultAvatar(userId),
                runNative: () => native.tryAssets.defaultAvatar(userId),
            },
            {
                name: "displayAvatar",
                expected: core.assets.displayAvatar(user),
                runCore: () => core.tryAssets.displayAvatar(user),
                runDefault: () => defaultApi.tryAssets.displayAvatar(user),
                runNative: () => native.tryAssets.displayAvatar(user),
            },
            {
                name: "memberAvatar",
                expected: core.assets.memberAvatar(member),
                runCore: () => core.tryAssets.memberAvatar(member),
                runDefault: () => defaultApi.tryAssets.memberAvatar(member),
                runNative: () => native.tryAssets.memberAvatar(member),
            },
            {
                name: "memberBanner",
                expected: core.assets.memberBanner(member),
                runCore: () => core.tryAssets.memberBanner(member),
                runDefault: () => defaultApi.tryAssets.memberBanner(member),
                runNative: () => native.tryAssets.memberBanner(member),
            },
            {
                name: "displayMemberAvatar",
                expected: core.assets.displayMemberAvatar(user, member),
                runCore: () => core.tryAssets.displayMemberAvatar(user, member),
                runDefault: () => defaultApi.tryAssets.displayMemberAvatar(user, member),
                runNative: () => native.tryAssets.displayMemberAvatar(user, member),
            },
            {
                name: "displayMemberBanner",
                expected: core.assets.displayMemberBanner(profile, member),
                runCore: () => core.tryAssets.displayMemberBanner(profile, member),
                runDefault: () => defaultApi.tryAssets.displayMemberBanner(profile, member),
                runNative: () => native.tryAssets.displayMemberBanner(profile, member),
            },
            {
                name: "directMessageIcon",
                expected: core.assets.directMessageIcon(dm),
                runCore: () => core.tryAssets.directMessageIcon(dm),
                runDefault: () => defaultApi.tryAssets.directMessageIcon(dm),
                runNative: () => native.tryAssets.directMessageIcon(dm),
            },
            {
                name: "webhookAvatar",
                expected: core.assets.webhookAvatar(webhook),
                runCore: () => core.tryAssets.webhookAvatar(webhook),
                runDefault: () => defaultApi.tryAssets.webhookAvatar(webhook),
                runNative: () => native.tryAssets.webhookAvatar(webhook),
            },
            {
                name: "profileBadge",
                expected: core.assets.profileBadge(badge),
                runCore: () => core.tryAssets.profileBadge(badge),
                runDefault: () => defaultApi.tryAssets.profileBadge(badge),
                runNative: () => native.tryAssets.profileBadge(badge),
            },
            {
                name: "roleIcon",
                expected: core.assets.roleIcon(role),
                runCore: () => core.tryAssets.roleIcon(role),
                runDefault: () => defaultApi.tryAssets.roleIcon(role),
                runNative: () => native.tryAssets.roleIcon(role),
            },
            {
                name: "guildIcon",
                expected: core.assets.guildIcon(guild),
                runCore: () => core.tryAssets.guildIcon(guild),
                runDefault: () => defaultApi.tryAssets.guildIcon(guild),
                runNative: () => native.tryAssets.guildIcon(guild),
            },
            {
                name: "guildBanner",
                expected: core.assets.guildBanner(guild),
                runCore: () => core.tryAssets.guildBanner(guild),
                runDefault: () => defaultApi.tryAssets.guildBanner(guild),
                runNative: () => native.tryAssets.guildBanner(guild),
            },
            {
                name: "guildSplash",
                expected: core.assets.guildSplash(guild),
                runCore: () => core.tryAssets.guildSplash(guild),
                runDefault: () => defaultApi.tryAssets.guildSplash(guild),
                runNative: () => native.tryAssets.guildSplash(guild),
            },
            {
                name: "guildEmbedSplash",
                expected: core.assets.guildEmbedSplash(guild),
                runCore: () => core.tryAssets.guildEmbedSplash(guild),
                runDefault: () => defaultApi.tryAssets.guildEmbedSplash(guild),
                runNative: () => native.tryAssets.guildEmbedSplash(guild),
            },
            {
                name: "emoji",
                expected: core.assets.emoji(emoji),
                runCore: () => core.tryAssets.emoji(emoji),
                runDefault: () => defaultApi.tryAssets.emoji(emoji),
                runNative: () => native.tryAssets.emoji(emoji),
            },
            {
                name: "sticker",
                expected: core.assets.sticker(sticker),
                runCore: () => core.tryAssets.sticker(sticker),
                runDefault: () => defaultApi.tryAssets.sticker(sticker),
                runNative: () => native.tryAssets.sticker(sticker),
            },
        ]

        expect(cases).toHaveLength(19)
        for (const item of cases) {
            expect(item.runCore(), `core.${item.name}`).toEqual({ ok: true, value: item.expected })
            const def = item.runDefault()
            expect(def.isOk(), `default.${item.name}`).toBe(true)
            if (def.isOk()) expect(def.value, `default.${item.name}`).toBe(item.expected)
            expect(Effect.runSync(item.runNative()), `native.${item.name}`).toBe(item.expected)
        }
    })

    test("reports hash length > 128 and invalid inputs as typed failures without throwing", () => {
        const hash128 = "a".repeat(128)
        const hash129 = "a".repeat(129)

        expect(core.tryAssets.avatar({ id: userId, avatar: hash128 })).toEqual({
            ok: true,
            value: `https://fluxerusercontent.com/avatars/${userId}/${hash128}.webp`,
        })

        const coreFail = core.tryAssets.avatar({ id: userId, avatar: hash129 })
        expect(coreFail.ok).toBe(false)
        if (!coreFail.ok) {
            expect(coreFail.error).toBeInstanceOf(core.AssetUrlError)
            expect(coreFail.error.operation).toBe("assets.avatar")
            expect(coreFail.error.reason).toBe("hash")
            expect(coreFail.error.message.endsWith(".")).toBe(false)
        }

        const defaultFail = defaultApi.tryAssets.defaultAvatar("bad-id")
        expect(defaultFail.isErr()).toBe(true)
        if (defaultFail.isErr()) {
            expect(defaultFail.error).toBeInstanceOf(defaultApi.AssetUrlError)
            expect(defaultFail.error.reason).toBe("id")
        }

        // Native Effect tryAssets puts AssetUrlError in the typed failure channel, not as a defect
        const nativeExit = Effect.runSyncExit(native.tryAssets.avatar({ id: userId, avatar: hash129 }))
        expect(Exit.isFailure(nativeExit)).toBe(true)
        if (Exit.isFailure(nativeExit)) {
            const failure = Cause.findErrorOption(nativeExit.cause)
            expect(failure._tag).toBe("Some")
            if (failure._tag === "Some") {
                expect(failure.value).toBeInstanceOf(native.AssetUrlError)
                expect(failure.value.reason).toBe("hash")
            }
        }
    })

    test("createInstanceTryAssets binds custom media and static CDN bases without throwing", () => {
        const instanceTryAssets = core.createInstanceTryAssets("https://media.example", "https://static.example")
        expect(Object.isFrozen(instanceTryAssets)).toBe(true)

        expect(instanceTryAssets.avatar({ id: userId, avatar: "abc123" })).toEqual({
            ok: true,
            value: `https://media.example/avatars/${userId}/abc123.webp`,
        })
        expect(instanceTryAssets.defaultAvatar(userId)).toEqual({
            ok: true,
            value: `https://static.example/avatars/${BigInt(userId) % 6n}.png`,
        })
        expect(instanceTryAssets.avatar({ id: userId, avatar: null })).toEqual({ ok: true, value: null })
        expect(instanceTryAssets.guildIcon({ id: guildId })).toEqual({ ok: true, value: undefined })
        expect(
            instanceTryAssets.profileBadge({
                asset: null,
                assetUrl: "https://external.example/custom.png",
            }),
        ).toEqual({
            ok: true,
            value: "https://external.example/custom.png",
        })

        const fail = instanceTryAssets.avatar({ id: userId, avatar: "a".repeat(129) })
        expect(fail.ok).toBe(false)
        if (!fail.ok) expect(fail.error.reason).toBe("hash")
    })
})

describe("snowflakes.isValid Fluxer parity", () => {
    test("keeps 0 and surrounding whitespace valid while rejecting invalid IDs", () => {
        expect(core.snowflakes.isValid("0")).toBe(true)
        expect(core.snowflakes.isValid("  12345  ")).toBe(true)
        expect(core.snowflakes.isValid("9223372036854775807")).toBe(true)
        expect(core.snowflakes.isValid("01")).toBe(false)
        expect(core.snowflakes.isValid("")).toBe(false)
        expect(core.snowflakes.isValid(123)).toBe(false)
    })
})

describe("parseFluxerMarkdown masked links and nested bold/italic", () => {
    test("parses plain, formatted, balanced-paren and angle-bracketed masked HTTPS links", () => {
        expect(core.parseFluxerMarkdown("[Docs](https://fluxer.com/docs)")).toEqual([
            { type: "link", href: "https://fluxer.com/docs", label: "Docs" },
        ])

        const formatted = core.parseFluxerMarkdown("[**bold** and *italic*](https://fluxer.com/docs)")
        expect(formatted).toEqual([
            {
                type: "link",
                href: "https://fluxer.com/docs",
                label: "**bold** and *italic*",
                children: [
                    { type: "bold", children: [{ type: "text", value: "bold" }] },
                    { type: "text", value: " and " },
                    { type: "italic", children: [{ type: "text", value: "italic" }] },
                ],
            },
        ])
        expect(Object.isFrozen(formatted[0])).toBe(true)
        if (formatted[0]?.type === "link") {
            expect(Object.isFrozen(formatted[0].children)).toBe(true)
        }

        expect(core.parseFluxerMarkdown("[Wiki](https://en.wikipedia.org/wiki/Fluxer_(app))")).toEqual([
            {
                type: "link",
                href: "https://en.wikipedia.org/wiki/Fluxer_(app)",
                label: "Wiki",
            },
        ])

        expect(core.parseFluxerMarkdown("[Nested](https://example.com/a(b(c)))")).toEqual([
            {
                type: "link",
                href: "https://example.com/a(b(c))",
                label: "Nested",
            },
        ])

        expect(core.parseFluxerMarkdown("[Angle](<https://example.com/a(b>)")).toEqual([
            {
                type: "link",
                href: "https://example.com/a(b",
                label: "Angle",
            },
        ])

        // Fluxer ends the label at the first bracket, even inside inline code
        expect(core.parseFluxerMarkdown("[`code ] inside`](https://fluxer.com/docs)")).toEqual([
            { type: "text", value: "[" },
            { type: "inlineCode", code: "code ] inside" },
            { type: "text", value: "](" },
            { type: "link", href: "https://fluxer.com/docs", label: "https://fluxer.com/docs" },
            { type: "text", value: ")" },
        ])
        expect(core.parseFluxerMarkdown("[`code \\] inside`](https://fluxer.com/docs)")).toMatchObject([
            { type: "link", children: [{ type: "inlineCode", code: "code \\] inside" }] },
        ])

        expect(core.parseFluxerMarkdown("[foo \\] bar](https://fluxer.com/docs)")).toEqual([
            {
                type: "link",
                href: "https://fluxer.com/docs",
                label: "foo \\] bar",
                children: [{ type: "text", value: "foo ] bar" }],
            },
        ])

        expect(core.parseFluxerMarkdown("[[tag] title](https://fluxer.com/docs)")).toEqual([
            {
                type: "link",
                href: "https://fluxer.com/docs",
                label: "[tag] title",
            },
        ])

        expect(core.parseFluxerMarkdown("[unmatched [bar](https://fluxer.com/docs)")).toEqual([
            { type: "text", value: "[unmatched " },
            { type: "link", href: "https://fluxer.com/docs", label: "bar" },
        ])

        expect(core.parseFluxerMarkdown("**[Docs](https://fluxer.com/docs)**")).toEqual([
            {
                type: "bold",
                children: [{ type: "link", href: "https://fluxer.com/docs", label: "Docs" }],
            },
        ])
    })

    test("keeps unsafe masked link URLs inert plain text and prevents nested links", () => {
        for (const unsafe of [
            "[click](javascript:alert(1))",
            "[click](data:text/html,<script>alert(1)</script>)",
            "[click](http://insecure.example/path)",
            "[click](https://user:pass@secret.example/path)",
            "[click](vbscript:alert(1))",
        ]) {
            const ast = core.parseFluxerMarkdown(unsafe)
            expect(
                ast.every((node) => node.type === "text"),
                unsafe,
            ).toBe(true)
        }

        const nested = core.parseFluxerMarkdown("[[inner](https://a.example)](https://b.example)")
        expect(nested).toEqual([
            {
                type: "link",
                href: "https://b.example/",
                label: "[inner](https://a.example)",
            },
        ])

        const bareInside = core.parseFluxerMarkdown("[visit https://a.example](https://b.example)")
        expect(bareInside).toEqual([
            {
                type: "link",
                href: "https://b.example/",
                label: "visit https://a.example",
            },
        ])
    })

    test("parses **bold *nested*** and preserves sibling star-delimiter forms", () => {
        expect(core.parseFluxerMarkdown("**bold *nested***")).toEqual([
            {
                type: "bold",
                children: [
                    { type: "text", value: "bold " },
                    { type: "italic", children: [{ type: "text", value: "nested" }] },
                ],
            },
        ])

        expect(core.parseFluxerMarkdown("*italic **nested***")).toEqual([
            {
                type: "italic",
                children: [
                    { type: "text", value: "italic " },
                    { type: "bold", children: [{ type: "text", value: "nested" }] },
                ],
            },
        ])

        expect(core.parseFluxerMarkdown("***bold italic***")).toEqual([
            {
                type: "bold",
                children: [{ type: "italic", children: [{ type: "text", value: "bold italic" }] }],
            },
        ])

        expect(core.parseFluxerMarkdown("**bold**")).toEqual([
            { type: "bold", children: [{ type: "text", value: "bold" }] },
        ])

        expect(core.parseFluxerMarkdown("**bold***")).toEqual([
            { type: "bold", children: [{ type: "text", value: "bold" }] },
            { type: "text", value: "*" },
        ])

        expect(core.parseFluxerMarkdown("**a *b* and *c***")).toEqual([
            {
                type: "bold",
                children: [
                    { type: "text", value: "a " },
                    { type: "italic", children: [{ type: "text", value: "b" }] },
                    { type: "text", value: " and " },
                    { type: "italic", children: [{ type: "text", value: "c" }] },
                ],
            },
        ])

        expect(core.parseFluxerMarkdown("**a * b***")).toEqual([
            { type: "bold", children: [{ type: "text", value: "a * b" }] },
            { type: "text", value: "*" },
        ])

        expect(core.parseFluxerMarkdown("**\\*escaped***")).toEqual([
            { type: "bold", children: [{ type: "text", value: "*escaped" }] },
            { type: "text", value: "*" },
        ])

        expect(core.parseFluxerMarkdown("**`code *` text***")).toEqual([
            {
                type: "bold",
                children: [
                    { type: "inlineCode", code: "code *" },
                    { type: "text", value: " text" },
                ],
            },
            { type: "text", value: "*" },
        ])

        expect(core.parseFluxerMarkdown("****")).toEqual([{ type: "text", value: "****" }])
    })

    test("handles RT-2 URL/span-aware bold, masked links, backslashes, whitespace labels and nested stars", () => {
        // Bare URL with * inside bold does not mutate href
        expect(core.parseFluxerMarkdown("**a https://fluxer.com/a*b***")).toEqual([
            {
                type: "bold",
                children: [
                    { type: "text", value: "a " },
                    { type: "link", href: "https://fluxer.com/a*b", label: "https://fluxer.com/a*b" },
                ],
            },
            { type: "text", value: "*" },
        ])

        // Masked link with * in label or URL does not flip bold's openSingleStar
        expect(core.parseFluxerMarkdown("**a [b*](https://fluxer.com)***")).toEqual([
            {
                type: "bold",
                children: [
                    { type: "text", value: "a " },
                    { type: "link", href: "https://fluxer.com/", label: "b*" },
                ],
            },
            { type: "text", value: "*" },
        ])
        expect(core.parseFluxerMarkdown("**a [click](https://fluxer.com/a*b)***")).toEqual([
            {
                type: "bold",
                children: [
                    { type: "text", value: "a " },
                    { type: "link", href: "https://fluxer.com/a*b", label: "click" },
                ],
            },
            { type: "text", value: "*" },
        ])
        expect(core.parseFluxerMarkdown("**a [b*](https://fluxer.com)x*c***")).toEqual([
            {
                type: "bold",
                children: [
                    { type: "text", value: "a " },
                    { type: "link", href: "https://fluxer.com/", label: "b*" },
                    { type: "text", value: "x" },
                    { type: "italic", children: [{ type: "text", value: "c" }] },
                ],
            },
        ])

        // Angle links and nested non-star spans keep trailing * outside bold
        for (const text of ["**a <https://fluxer.com/a*b>***", "**a ||b*||***", "**a ~~b*~~***", "**a __b*__***"]) {
            const ast = core.parseFluxerMarkdown(text)
            expect(ast.at(-1), text).toEqual({ type: "text", value: "*" })
        }

        // Masked links and angle links containing formatting delimiters stay intact inside containers
        expect(core.parseFluxerMarkdown("**[click](https://fluxer.com/a**b)**")).toEqual([
            {
                type: "bold",
                children: [{ type: "link", href: "https://fluxer.com/a**b", label: "click" }],
            },
        ])
        expect(core.parseFluxerMarkdown("**a <https://fluxer.com/a**b>**")).toEqual([
            {
                type: "bold",
                children: [
                    { type: "text", value: "a " },
                    { type: "link", href: "https://fluxer.com/a**b", label: "https://fluxer.com/a**b" },
                ],
            },
        ])

        // Backslashes in masked link URLs stay inert plain text
        expect(core.parseFluxerMarkdown("[a](https://fluxer.com/\\))")).toEqual([
            { type: "text", value: "[a](https://fluxer.com/))" },
        ])

        // Whitespace-only masked link labels are not turned into invisible masked links
        expect(core.parseFluxerMarkdown("[   ](https://fluxer.com)")).toEqual([
            { type: "text", value: "[   ](" },
            { type: "link", href: "https://fluxer.com/", label: "https://fluxer.com" },
            { type: "text", value: ")" },
        ])
        expect(core.parseFluxerMarkdown("[\t\n](https://fluxer.com)")).toEqual([
            { type: "text", value: "[\t\n](" },
            { type: "link", href: "https://fluxer.com/", label: "https://fluxer.com" },
            { type: "text", value: ")" },
        ])

        // Bare URLs inside single-star italic close cleanly before trailing punctuation or text
        expect(core.parseFluxerMarkdown("*see https://example.com*.")).toEqual([
            {
                type: "italic",
                children: [
                    { type: "text", value: "see " },
                    { type: "link", href: "https://example.com/", label: "https://example.com" },
                ],
            },
            { type: "text", value: "." },
        ])
        expect(core.parseFluxerMarkdown("*https://x.com*a")).toEqual([
            { type: "italic", children: [{ type: "link", href: "https://x.com/", label: "https://x.com" }] },
            { type: "text", value: "a" },
        ])
        expect(core.parseFluxerMarkdown("*https://x.com*, ok")).toEqual([
            { type: "italic", children: [{ type: "link", href: "https://x.com/", label: "https://x.com" }] },
            { type: "text", value: ", ok" },
        ])
        expect(core.parseFluxerMarkdown("*https://x.com*https://x.com")).toEqual([
            { type: "italic", children: [{ type: "link", href: "https://x.com/", label: "https://x.com" }] },
            { type: "link", href: "https://x.com/", label: "https://x.com" },
        ])
        // Angle-bracketed and masked URLs protect literal * inside italic
        expect(core.parseFluxerMarkdown("*a <https://fluxer.com/a*b>*")).toEqual([
            {
                type: "italic",
                children: [
                    { type: "text", value: "a " },
                    { type: "link", href: "https://fluxer.com/a*b", label: "https://fluxer.com/a*b" },
                ],
            },
        ])

        // Overlapping non-star spans do not swallow single-star italic closers
        expect(core.parseFluxerMarkdown("*a __b* c__")).toEqual([
            { type: "italic", children: [{ type: "text", value: "a __b" }] },
            { type: "text", value: " c__" },
        ])
        expect(core.parseFluxerMarkdown("*a ||b* c||")).toEqual([
            { type: "italic", children: [{ type: "text", value: "a ||b" }] },
            { type: "text", value: " c||" },
        ])
        expect(core.parseFluxerMarkdown("*a ~~b* c~~")).toEqual([
            { type: "italic", children: [{ type: "text", value: "a ~~b" }] },
            { type: "text", value: " c~~" },
        ])

        // Star delimiter nesting edge cases
        expect(core.parseFluxerMarkdown("*a ***")).toEqual([{ type: "text", value: "*a ***" }])
        expect(core.parseFluxerMarkdown("*italic ***nested*** text*")).toEqual([
            {
                type: "italic",
                children: [
                    { type: "text", value: "italic " },
                    { type: "bold", children: [{ type: "italic", children: [{ type: "text", value: "nested" }] }] },
                    { type: "text", value: " text" },
                ],
            },
        ])
        expect(core.parseFluxerMarkdown("***a** b*")).toEqual([
            {
                type: "italic",
                children: [
                    { type: "bold", children: [{ type: "text", value: "a" }] },
                    { type: "text", value: " b" },
                ],
            },
        ])
        expect(core.parseFluxerMarkdown("***a* b**")).toEqual([
            {
                type: "bold",
                children: [
                    { type: "italic", children: [{ type: "text", value: "a" }] },
                    { type: "text", value: " b" },
                ],
            },
        ])
        expect(core.parseFluxerMarkdown("***a*a**")).toEqual([
            {
                type: "bold",
                children: [
                    { type: "italic", children: [{ type: "text", value: "a" }] },
                    { type: "text", value: "a" },
                ],
            },
        ])
        expect(core.parseFluxerMarkdown("***a* and *b***")).toEqual([
            {
                type: "bold",
                children: [
                    { type: "italic", children: [{ type: "text", value: "a" }] },
                    { type: "text", value: " and " },
                    { type: "italic", children: [{ type: "text", value: "b" }] },
                ],
            },
        ])
        expect(core.parseFluxerMarkdown("***a** and **b***")).toEqual([
            {
                type: "italic",
                children: [
                    { type: "bold", children: [{ type: "text", value: "a" }] },
                    { type: "text", value: " and " },
                    { type: "bold", children: [{ type: "text", value: "b" }] },
                ],
            },
        ])
        expect(core.parseFluxerMarkdown("**a ***b*** c**")).toEqual([
            {
                type: "bold",
                children: [
                    { type: "text", value: "a " },
                    { type: "bold", children: [{ type: "italic", children: [{ type: "text", value: "b" }] }] },
                    { type: "text", value: " c" },
                ],
            },
        ])
        expect(core.parseFluxerMarkdown("*a *b*")).toEqual([
            { type: "text", value: "*a " },
            { type: "italic", children: [{ type: "text", value: "b" }] },
        ])
        expect(core.parseFluxerMarkdown("***a ***b*** *")).toEqual([
            { type: "text", value: "***a " },
            { type: "bold", children: [{ type: "italic", children: [{ type: "text", value: "b" }] }] },
            { type: "text", value: " *" },
        ])
        expect(core.parseFluxerMarkdown("**a ***b** c***")).toEqual([
            { type: "text", value: "**a " },
            {
                type: "italic",
                children: [
                    { type: "bold", children: [{ type: "text", value: "b" }] },
                    { type: "text", value: " c**" },
                ],
            },
        ])
    })

    test("createInstanceAssets and createInstanceTryAssets validate bases and block origin-prefix spoofing", () => {
        for (const bad of [
            "javascript:alert(1)",
            "data:text/html,x",
            "https://media.example?x=1",
            "https://media.example#frag",
            "https://user:pass@media.example",
            "https://media.example/a/../b",
            "https:/cdn.example.com/x/../a://b",
            "https://cdn.example.com/a b",
            "https://media.example\\path",
            " https://media.example ",
            "",
            null as never,
            123 as never,
        ]) {
            expect(() => createInstanceAssets(bad, "https://static.example")).toThrow(defaultApi.ConfigurationError)
            expect(() => core.createInstanceTryAssets(bad, "https://static.example")).toThrow(core.ConfigurationError)
            expect(() => core.createInstanceTryAssets("https://media.example", bad)).toThrow(core.ConfigurationError)
        }

        // Trailing slashes are stripped cleanly without producing double slashes
        const normalizedTry = core.createInstanceTryAssets("https://media.example/", "https://static.example/")
        expect(normalizedTry.avatar({ id: "123456789012345678", avatar: "abc" })).toEqual({
            ok: true,
            value: "https://media.example/avatars/123456789012345678/abc.webp",
        })
        expect(normalizedTry.defaultAvatar("123456789012345678")).toEqual({
            ok: true,
            value: "https://static.example/avatars/0.png",
        })

        // Origin-prefix lookalikes are NOT rewritten
        const spoofedMedia = "https://fluxerusercontent.com.evil.com/x.png"
        const spoofedStatic = "https://fluxerstatic.com.evil.com/x.png"
        const boundAssets = createInstanceAssets("https://media.example", "https://static.example")
        expect(boundAssets.profileBadge({ asset: null, assetUrl: spoofedMedia })).toBe(spoofedMedia)
        expect(boundAssets.profileBadge({ asset: null, assetUrl: spoofedStatic })).toBe(spoofedStatic)
        expect(normalizedTry.profileBadge({ asset: null, assetUrl: spoofedMedia })).toEqual({
            ok: true,
            value: spoofedMedia,
        })
        expect(normalizedTry.profileBadge({ asset: null, assetUrl: spoofedStatic })).toEqual({
            ok: true,
            value: spoofedStatic,
        })
    })

    test("handles adversarial masked-link and star inputs in linear time", () => {
        const payloads = [
            "[a](".repeat(20_000),
            "[".repeat(50_000),
            "[a](<https://x ".repeat(64_000),
            `${"[a](<https://x ".repeat(64_000)}>)`,
            "[a](https://example.com/".repeat(5_000),
            `${"[a](https://example.com/".repeat(5_000)})`,
            `${"[".repeat(10_000)}a${"]".repeat(10_000)}`,
            "*".repeat(50_000),
            "**a *b".repeat(5_000),
            "**a *".repeat(8_000),
            `${"***a ".repeat(8_000)} *`,
            `${"*a ***b*** "}${"***c ".repeat(8_000)} *`,
            "**a ***b*** *".repeat(3_000),
            "**||".repeat(20_000),
            "**~~".repeat(20_000),
            "**__".repeat(20_000),
            "**https://x ".repeat(20_000),
            "**[a](https://x) ".repeat(20_000),
        ]
        for (const payload of payloads) {
            const start = threadCpuMs()
            const ast = core.parseFluxerMarkdown(payload)
            const elapsedMs = threadCpuMs() - start
            expect(ast.length).toBeGreaterThan(0)
            expect(elapsedMs).toBeLessThan(1_000)
        }
    })
})

describe("masking globalThis.Buffer safety and pure constant sharing", () => {
    test("formats Buffers when present and falls back cleanly when globalThis.Buffer is absent", () => {
        expect(maskValue(Buffer.from([0xde, 0xad, 0xbe, 0xef]))).toBe("<Buffer de ad be ef>")

        vi.stubGlobal("Buffer", undefined)
        expect(maskValue(new Uint8Array([1, 2, 3]))).toBe("Uint8Array(3) [ 1, 2, 3 ]")
    })

    test("shares exact frozen Permissions and TimestampStyles instances across core, default and effect", () => {
        expect(core.Permissions).toBe(defaultApi.Permissions)
        expect(core.Permissions).toBe(native.Permissions)
        expect(Object.isFrozen(core.Permissions)).toBe(true)

        expect(core.TimestampStyles).toBe(defaultApi.TimestampStyles)
        expect(core.TimestampStyles).toBe(native.TimestampStyles)
        expect(Object.isFrozen(core.TimestampStyles)).toBe(true)
    })
})
