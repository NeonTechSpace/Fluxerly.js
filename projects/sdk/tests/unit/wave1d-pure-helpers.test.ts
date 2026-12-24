import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { describe, expect, test } from "vitest"
import {
    AllowedMentions,
    AuditLogActions,
    ChannelOperationError,
    ChannelType,
    ConfigurationError,
    EmbedBuilder,
    EmbedLimits,
    GuildFeatureToggles,
    GuildFeatures,
    GuildOperationError,
    HelperError,
    MessageBuilder,
    MessageFlags,
    MessageLimits,
    Permissions,
    auditLogChanges,
    calculatePermissionsForRoles,
    format,
    groupChannelsByCategory,
    guildFeatures,
    hierarchy,
    permissionBits,
    reactions,
    snowflakes,
    sortChannels,
    type AuditLogEntry,
    type Guild,
    type GuildCategoryChannel,
    type GuildChannel,
    type GuildEmoji,
    type GuildMember,
    type GuildRole,
    type GuildStageChannel,
    type GuildTextChannel,
    type GuildPublicThreadChannel,
    type MessageReactionEmoji,
} from "../../src/index.js"
import { format as nativeFormat, snowflakes as nativeSnowflakes } from "../../src/effect.js"

const sampleGuild: Guild = {
    id: "100",
    name: "Test Guild",
    ownerId: "1",
    features: [GuildFeatures.AnimatedIcon, GuildFeatureToggles.VisitsEnabled, GuildFeatureToggles.CloneEmojiEnabled],
}

const makeRole = (id: string, position: number, permissions = 0n, hoistPosition?: number | null): GuildRole => ({
    id,
    guildId: "100",
    name: id === "100" ? "@everyone" : `role-${id}`,
    color: 0,
    position,
    ...(hoistPosition === undefined ? {} : { hoistPosition }),
    permissions,
    hoist: false,
    mentionable: false,
    managed: false,
})

const makeMember = (userId: string, roleIds: readonly string[]): GuildMember => ({
    guildId: "100",
    userId,
    username: `user-${userId}`,
    isBot: false,
    roleIds,
    joinedAt: "2026-01-01T00:00:00.000Z",
})

describe("reactions pure helper and U+FE0F normalization", () => {
    const guildEmoji: GuildEmoji = {
        id: "500",
        guildId: "100",
        name: "party_time",
        animated: true,
        nsfw: false,
    }

    test("normalizeUnicode strips U+FE0F, U+000C, U+202E and surrounding whitespace", () => {
        expect(reactions.normalizeUnicode("⭐\ufe0f")).toBe("⭐")
        expect(reactions.normalizeUnicode("◀️")).toBe("◀")
        expect(reactions.normalizeUnicode("  👍\ufe0f\u000c\u202e ")).toBe("👍")
        expect(() => reactions.normalizeUnicode(123 as never)).toThrow(HelperError)
    })

    test("parse, key, matches and encode handle Unicode, markup, ReactionEmoji and GuildEmoji", () => {
        expect(reactions.parse("⭐\ufe0f")).toEqual({ kind: "unicode", name: "⭐\ufe0f" })
        expect(reactions.parse("<:party_time:500>")).toEqual({
            kind: "custom",
            name: "party_time",
            id: "500",
            animated: false,
        })
        expect(reactions.parse("<a:party_time:500>")).toEqual({
            kind: "custom",
            name: "party_time",
            id: "500",
            animated: true,
        })
        expect(reactions.parse(guildEmoji)).toEqual({
            kind: "custom",
            name: "party_time",
            id: "500",
            animated: true,
        })
        expect(reactions.parse(":wave:")).toBeUndefined()
        expect(reactions.parse("")).toBeUndefined()

        expect(reactions.key("⭐")).toBe("unicode:⭐")
        expect(reactions.key("⭐\ufe0f")).toBe("unicode:⭐")
        expect(reactions.key("<a:party_time:500>")).toBe("custom:500")
        expect(reactions.key(guildEmoji)).toBe("custom:500")
        expect(reactions.key(":bad:")).toBeUndefined()

        expect(reactions.matches("⭐", "⭐\ufe0f")).toBe(true)
        expect(reactions.matches("◀️", { name: "◀" })).toBe(true)
        expect(reactions.matches("<:party_time:500>", { name: "renamed", id: "500" })).toBe(true)
        expect(reactions.matches(guildEmoji, "<:other:500>")).toBe(true)
        expect(reactions.matches("👍", "👍🏽")).toBe(false)
        expect(reactions.matches("👍", { name: "👍", id: "50" })).toBe(false)
        expect(reactions.matches(":bad:", "👍")).toBe(false)

        expect(reactions.encode("⭐\ufe0f")).toBe(encodeURIComponent("⭐\ufe0f"))
        expect(reactions.encode("⭐")).toBe(encodeURIComponent("⭐"))
        expect(reactions.encode(guildEmoji)).toBe(encodeURIComponent("party_time:500"))
        expect(reactions.encode(":bad:")).toBeUndefined()

        // MessageReactionEmoji values with null id/animated work directly without manual conversion
        const summaryUnicode: MessageReactionEmoji = { name: "⭐", id: null }
        const summaryUnicodeNullAnim: MessageReactionEmoji = { name: "⭐", id: null, animated: null }
        const summaryUnicodeFalseAnim: MessageReactionEmoji = { name: "⭐", id: null, animated: false }
        const summaryCustomNullAnim: MessageReactionEmoji = { name: "party", id: "50", animated: null }
        expect(reactions.parse(summaryUnicode)).toEqual({ kind: "unicode", name: "⭐" })
        expect(reactions.parse(summaryUnicodeNullAnim)).toEqual({ kind: "unicode", name: "⭐" })
        expect(reactions.parse(summaryUnicodeFalseAnim)).toEqual({ kind: "unicode", name: "⭐" })
        expect(reactions.parse(summaryCustomNullAnim)).toEqual({
            kind: "custom",
            name: "party",
            id: "50",
            animated: false,
        })
        expect(reactions.parse({ name: "⭐", id: null, animated: true })).toBeUndefined()
        expect(reactions.key(summaryUnicode)).toBe("unicode:⭐")
        expect(reactions.key(summaryCustomNullAnim)).toBe("custom:50")
        expect(reactions.matches(summaryUnicode, "⭐\ufe0f")).toBe(true)
        expect(reactions.matches(summaryUnicodeFalseAnim, summaryUnicodeNullAnim)).toBe(true)
        expect(reactions.matches(summaryCustomNullAnim, "<:party:50>")).toBe(true)
        expect(reactions.encode(summaryUnicode)).toBe(encodeURIComponent("⭐"))
        expect(reactions.encode(summaryCustomNullAnim)).toBe(encodeURIComponent("party:50"))
    })
})

describe("reaction emoji spellings", () => {
    // Every spelling Fluxer's app can send that carries U+FE0F at the end, in the middle, or more than once
    const spelled = ["❤️", "✌️", "1️⃣", "☀️", "🏳️‍🌈", "👁️‍🗨️", "❤️‍🔥", "🕵️‍♂️"]

    // Fails on the old code: Parse and encode removed U+FE0F, so requests named a reaction Fluxer stores separately
    test.each(spelled)("keeps U+FE0F in %s for requests and ignores it for matching", (emoji) => {
        const plain = emoji.replaceAll("\ufe0f", "")
        expect(plain).not.toBe(emoji)
        for (const spelling of [emoji, plain]) {
            expect(decodeURIComponent(reactions.encode(spelling)!)).toBe(spelling)
            expect(reactions.parse({ name: spelling, id: null })).toEqual({ kind: "unicode", name: spelling })
            expect(reactions.key(spelling)).toBe(`unicode:${plain}`)
            expect(reactions.normalizeUnicode(spelling)).toBe(plain)
        }
        expect(reactions.matches(emoji, plain)).toBe(true)
        expect(reactions.matches(plain, { name: emoji })).toBe(true)
        expect(decodeURIComponent(reactions.encode(` \u202e${emoji}\u000c `)!)).toBe(emoji)
    })
})

describe("auditLogChanges pure helpers", () => {
    test("roleDiff computes added and removed role IDs from full-list roles changes", () => {
        const diff = auditLogChanges.roleDiff([
            { key: "nick", oldValue: "a", newValue: "b" },
            { key: "roles", oldValue: ["10", "20", "30"], newValue: ["20", "40", "40"] },
        ])
        expect(diff).toEqual({ added: ["40"], removed: ["10", "30"] })
        expect(Object.isFrozen(diff)).toBe(true)
        expect(auditLogChanges.roleDiff(undefined)).toEqual({ added: [], removed: [] })
    })

    test("permissionDiff normalizes SCREAMING_SNAKE names, PascalCase names and bitfields", () => {
        const fromNames = auditLogChanges.permissionDiff([
            {
                key: "permissions_diff",
                newValue: {
                    added: ["MANAGE_GUILD", "USE_VAD", "SendTtsMessages", "UPDATE_RTC_REGION"],
                    removed: ["KICK_MEMBERS", "VIEW_CHANNEL_MEMBERS"],
                },
            },
        ])
        expect(fromNames.added).toEqual(["ManageGuild", "SendTtsMessages", "UseVad", "UpdateRtcRegion"])
        expect(fromNames.removed).toEqual(["KickMembers", "ViewChannelMembers"])
        expect(fromNames.addedBits).toBe(
            Permissions.ManageGuild | Permissions.SendTtsMessages | Permissions.UseVad | Permissions.UpdateRtcRegion,
        )
        expect(fromNames.removedBits).toBe(Permissions.KickMembers | Permissions.ViewChannelMembers)

        const fromBits = auditLogChanges.permissionDiff([
            {
                key: "permissions",
                oldValue: (Permissions.ViewChannel | Permissions.SendMessages).toString(),
                newValue: (Permissions.ViewChannel | Permissions.ManageMessages | (1n << 60n)).toString(),
            },
        ])
        expect(fromBits.added).toEqual(["ManageMessages"])
        expect(fromBits.removed).toEqual(["SendMessages"])
        expect(fromBits.addedBits).toBe(Permissions.ManageMessages | (1n << 60n))
        expect(fromBits.removedBits).toBe(Permissions.SendMessages)

        // Numeric bitfields and allow fallback also work
        const numeric = auditLogChanges.permissionDiff([{ key: "allow", oldValue: 0, newValue: 2048 }])
        expect(numeric.added).toEqual(["SendMessages"])
        expect(numeric.addedBits).toBe(Permissions.SendMessages)
        expect(Object.hasOwn(numeric, "denied")).toBe(false)

        // Partial { added } / { removed } objects work on both permissions_diff and permissions, and deny attaches denied
        const partialPermissions = auditLogChanges.permissionDiff([
            { key: "permissions", newValue: { added: ["MANAGE_GUILD"] } as never },
        ])
        expect(partialPermissions.added).toEqual(["ManageGuild"])
        expect(partialPermissions.removed).toEqual([])
        const overwriteDiff = auditLogChanges.permissionDiff([
            { key: "allow", oldValue: "0", newValue: Permissions.ViewChannel.toString() },
            {
                key: "deny",
                oldValue: Permissions.AddReactions.toString(),
                newValue: Permissions.SendMessages.toString(),
            },
        ])
        expect(overwriteDiff.added).toEqual(["ViewChannel"])
        expect(overwriteDiff.denied).toEqual({
            added: ["SendMessages"],
            removed: ["AddReactions"],
            addedBits: Permissions.SendMessages,
            removedBits: Permissions.AddReactions,
        })
    })

    test("overwriteTarget extracts target ID and type only for overwrite actions", () => {
        const roleEntry: AuditLogEntry = {
            id: "1",
            actionType: AuditLogActions.ChannelOverwriteCreate,
            targetId: "50",
            options: { id: "50", type: 0, channelId: "200" },
        }
        const memberFromChanges: AuditLogEntry = {
            id: "2",
            actionType: AuditLogActions.ChannelOverwriteDelete,
            changes: [
                { key: "id", oldValue: "99" },
                { key: "type", oldValue: "1" },
            ],
        }
        const uppercaseRoleFromChanges: AuditLogEntry = {
            id: "4",
            actionType: AuditLogActions.ChannelOverwriteUpdate,
            targetId: "77",
            changes: [{ key: "type", newValue: " ROLE " }],
        }
        const omittedTypeEntry: AuditLogEntry = {
            id: "5",
            actionType: AuditLogActions.ChannelOverwriteUpdate,
            targetId: "88",
        }
        const channelCreate: AuditLogEntry = {
            id: "3",
            actionType: AuditLogActions.ChannelCreate,
            targetId: "200",
            options: { type: 0 },
        }
        expect(auditLogChanges.overwriteTarget(roleEntry)).toEqual({ id: "50", type: "role" })
        expect(auditLogChanges.overwriteTarget(memberFromChanges)).toEqual({ id: "99", type: "member" })
        expect(auditLogChanges.overwriteTarget(uppercaseRoleFromChanges)).toEqual({ id: "77", type: "role" })
        expect(auditLogChanges.overwriteTarget(omittedTypeEntry)).toBeUndefined()
        expect(auditLogChanges.overwriteTarget(omittedTypeEntry, { defaultType: "member" })).toEqual({
            id: "88",
            type: "member",
        })
        expect(auditLogChanges.overwriteTarget(channelCreate)).toBeUndefined()
    })
})

describe("calculatePermissionsForRoles and new permissionBits helpers", () => {
    const everyone = makeRole("100", 0, Permissions.ViewChannel | Permissions.SendMessages)
    const mod = makeRole("101", 2, Permissions.ManageMessages | Permissions.SendMessagesInThreads)
    const admin = makeRole("102", 5, Permissions.Administrator)

    const textChannel: GuildTextChannel = {
        id: "200",
        guildId: "100",
        type: ChannelType.Text,
        name: "general",
        permissionOverwrites: [
            { id: "100", type: "role", allow: 0n, deny: Permissions.SendMessages },
            { id: "101", type: "role", allow: Permissions.SendMessages, deny: 0n },
            { id: "999", type: "member", allow: Permissions.ManageChannels, deny: 0n },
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

    test("calculates @everyone alone, combined roles, overwrites, threads, stage masks and Administrator", () => {
        // @everyone alone at guild level
        expect(
            calculatePermissionsForRoles({
                guild: { id: "100" },
                roleIds: [],
                roles: [everyone, mod],
            }),
        ).toBe(Permissions.ViewChannel | Permissions.SendMessages)

        // @everyone alone in channel with SendMessages denied
        expect(
            calculatePermissionsForRoles({
                guild: { id: "100" },
                roleIds: [],
                roles: [everyone, mod],
                channel: textChannel,
            }),
        ).toBe(Permissions.ViewChannel)

        // @everyone + mod: role overwrite restores SendMessages, member overwrite ignored
        expect(
            calculatePermissionsForRoles({
                guild: { id: "100" },
                roleIds: ["101"],
                roles: [everyone, mod],
                channel: textChannel,
            }),
        ).toBe(
            Permissions.ViewChannel |
                Permissions.SendMessages |
                Permissions.ManageMessages |
                Permissions.SendMessagesInThreads,
        )

        // Thread: SendMessages follows SendMessagesInThreads in parent
        expect(
            calculatePermissionsForRoles({
                guild: { id: "100" },
                roleIds: [],
                roles: [everyone, mod],
                channel: threadChannel,
                parentChannel: textChannel,
            }),
        ).toBe(Permissions.ViewChannel)

        // Stage channel clears Speak / UseVad
        const speaker = makeRole("103", 1, Permissions.Speak | Permissions.RequestToSpeak)
        expect(
            calculatePermissionsForRoles({
                guild: { id: "100" },
                roleIds: ["103"],
                roles: [everyone, speaker],
                channel: stageChannel,
            }),
        ).toBe(Permissions.ViewChannel | Permissions.SendMessages | Permissions.RequestToSpeak)

        // Administrator grants all 64 bits
        expect(
            calculatePermissionsForRoles({
                guild: { id: "100" },
                roleIds: ["102"],
                roles: [everyone, admin],
                channel: textChannel,
            }),
        ).toBe((1n << 64n) - 1n)

        // Rejects guild.id in roleIds and missing parentChannel for thread
        expect(() =>
            calculatePermissionsForRoles({
                guild: { id: "100" },
                roleIds: ["100"],
                roles: [everyone],
            }),
        ).toThrow(GuildOperationError)
        expect(() =>
            calculatePermissionsForRoles({
                guild: { id: "100" },
                roleIds: [],
                roles: [everyone],
                channel: threadChannel,
            }),
        ).toThrow(GuildOperationError)
    })

    test("permissionBits.isName, isEmptyOverwrite and overwriteSatisfies validate inputs and return exact results", () => {
        expect(permissionBits.isName("ManageGuild")).toBe(true)
        expect(permissionBits.isName("NotAPermission")).toBe(false)
        expect(permissionBits.isName("toString")).toBe(false)
        expect(permissionBits.isName(42)).toBe(false)

        expect(permissionBits.isEmptyOverwrite({ allow: 0n, deny: 0n })).toBe(true)
        expect(permissionBits.isEmptyOverwrite({ allow: Permissions.SendMessages, deny: 0n })).toBe(false)
        expect(() => permissionBits.isEmptyOverwrite(undefined as never)).toThrow(HelperError)

        expect(
            permissionBits.overwriteSatisfies(
                { allow: Permissions.ViewChannel | Permissions.SendMessages, deny: Permissions.AddReactions },
                { allow: Permissions.ViewChannel, deny: Permissions.AddReactions },
            ),
        ).toBe(true)
        expect(permissionBits.overwriteSatisfies(undefined, { allow: 0n, deny: 0n })).toBe(true)
        expect(permissionBits.overwriteSatisfies(undefined, { allow: Permissions.ViewChannel, deny: 0n })).toBe(false)
        expect(() => permissionBits.overwriteSatisfies({ allow: 0n, deny: 0n }, undefined as never)).toThrow(
            HelperError,
        )
    })
})

describe("role hierarchy additions, channel sorting/grouping and guildFeatures", () => {
    const everyone = makeRole("100", 0)
    const low = makeRole("103", 1, 0n, 10)
    const mid = makeRole("102", 2, 0n, 5)
    const high = makeRole("101", 3, 0n, null)

    test("hierarchy.compareDisplay, sort, isEveryoneRole and partitionManageableRoles", () => {
        // hoistPosition overrides position (10 > 5 > 3), ties fall back to hierarchy.compare
        expect(hierarchy.compareDisplay(low, mid)).toBe(1)
        expect(hierarchy.compareDisplay(mid, high)).toBe(1)
        const tiedA = makeRole("200", 4, 0n, 5)
        const tiedB = makeRole("201", 2, 0n, 5)
        expect(hierarchy.compareDisplay(tiedA, tiedB)).toBe(1)

        const unsorted = [everyone, low, high, mid]
        const sorted = hierarchy.sort(unsorted)
        expect(sorted.map((r) => r.id)).toEqual(["101", "102", "103", "100"])
        expect(unsorted.map((r) => r.id)).toEqual(["100", "103", "101", "102"])
        expect(Object.isFrozen(sorted)).toBe(true)

        expect(hierarchy.isEveryoneRole(everyone, "100")).toBe(true)
        expect(hierarchy.isEveryoneRole(low, "100")).toBe(false)
        expect(hierarchy.isEveryoneRole({ id: "100", guildId: "999" }, "100")).toBe(false)

        const partitioned = hierarchy.partitionManageableRoles({
            guild: sampleGuild,
            actor: makeMember("50", ["102"]),
            roleIds: ["103", "101", "102", "999", "103", "100"],
            roles: [everyone, low, mid, high],
        })
        expect(partitioned.manageable.map((r) => r.id)).toEqual(["103", "100"])
        expect(partitioned.unmanageable.map((r) => r.id)).toEqual(["101", "102"])
        expect(partitioned.missing).toEqual(["999"])
    })

    test("sortChannels and groupChannelsByCategory follow canonical (position, BigInt(id)) order with orphans top-level", () => {
        const catB: GuildCategoryChannel = {
            id: "20",
            guildId: "100",
            type: ChannelType.Category,
            name: "Cat B",
            position: 1,
        }
        const catA: GuildCategoryChannel = {
            id: "10",
            guildId: "100",
            type: ChannelType.Category,
            name: "Cat A",
            position: 1,
        }
        const catEmpty: GuildCategoryChannel = {
            id: "30",
            guildId: "100",
            type: ChannelType.Category,
            name: "Empty",
            position: 2,
        }
        const topLevel: GuildTextChannel = {
            id: "5",
            guildId: "100",
            type: ChannelType.Text,
            name: "rules",
            position: 0,
            parentId: null,
        }
        const orphan: GuildTextChannel = {
            id: "4",
            guildId: "100",
            type: ChannelType.Text,
            name: "orphan",
            position: 0,
            parentId: "9999",
        }
        const child2: GuildTextChannel = {
            id: "12",
            guildId: "100",
            type: ChannelType.Text,
            name: "c2",
            position: 2,
            parentId: "10",
        }
        const child1: GuildTextChannel = {
            id: "11",
            guildId: "100",
            type: ChannelType.Text,
            name: "c1",
            position: 1,
            parentId: "10",
        }

        const input: readonly GuildChannel[] = [catEmpty, child2, catB, topLevel, orphan, catA, child1]
        const sorted = sortChannels(input)
        expect(sorted.map((c) => c.id)).toEqual(["4", "5", "10", "11", "20", "12", "30"])
        expect(Object.isFrozen(sorted)).toBe(true)

        const groups = groupChannelsByCategory(input)
        expect(groups.map((g) => ({ cat: g.category?.id ?? null, children: g.channels.map((c) => c.id) }))).toEqual([
            { cat: null, children: ["4", "5"] },
            { cat: "10", children: ["11", "12"] },
            { cat: "20", children: [] },
            { cat: "30", children: [] },
        ])
        expect(() => sortChannels("not-an-array" as never)).toThrow(ChannelOperationError)
    })

    test("guildFeatures.toggles and patch preserve unrelated bot-toggleable flags and reject invalid patches", () => {
        expect(guildFeatures.toggles(sampleGuild.features)).toEqual([
            GuildFeatureToggles.VisitsEnabled,
            GuildFeatureToggles.CloneEmojiEnabled,
        ])
        const patched = guildFeatures.patch(sampleGuild.features, {
            enable: [GuildFeatureToggles.InvitesDisabled],
            disable: [GuildFeatureToggles.CloneEmojiEnabled],
        })
        expect(patched).toEqual([GuildFeatureToggles.VisitsEnabled, GuildFeatureToggles.InvitesDisabled])

        expect(() =>
            guildFeatures.patch(sampleGuild.features, {
                enable: [GuildFeatureToggles.VisitsEnabled],
                disable: [GuildFeatureToggles.VisitsEnabled],
            }),
        ).toThrow(GuildOperationError)
        expect(() =>
            guildFeatures.patch(sampleGuild.features, {
                enable: ["ANIMATED_ICON" as never],
            }),
        ).toThrow(GuildOperationError)
    })
})

describe("format additions, snowflakes.tryCreatedAt, limits, AllowedMentions.none and MessageBuilder.from/clone", () => {
    test("format.codeBlock, inlineCode, duration and stripMentions handle tricky edge cases", () => {
        expect(format.codeBlock("const a = 1", "ts")).toBe("```ts\nconst a = 1\n```")
        expect(format.codeBlock("contains ``` triple", "md")).toBe("````md\ncontains ``` triple\n````")
        expect(format.codeBlock("", "js")).toBe("```js\n```")
        expect(() => format.codeBlock("x", "ts\ninjected")).toThrow(HelperError)
        expect(() => format.codeBlock("x", "ts`")).toThrow(HelperError)

        expect(format.inlineCode("hello")).toBe("`hello`")
        expect(format.inlineCode("a`b")).toBe("``a`b``")
        expect(format.inlineCode("a``b")).toBe("`a\\`\\`b`")
        expect(format.inlineCode("`wrapped`")).toBe("`\\`wrapped\\``")
        expect(format.inlineCode(" padded ")).toBe("` padded `")
        expect(format.inlineCode("")).toBe("\\`\\`")

        expect(format.duration(0)).toBe("0ms")
        expect(format.duration(450)).toBe("450ms")
        expect(format.duration(1_000)).toBe("1s")
        expect(format.duration(1_500)).toBe("1.5s")
        expect(format.duration(59_950)).toBe("1m")
        expect(format.duration(90_000)).toBe("1m 30s")
        expect(format.duration(3_661_000)).toBe("1h 1m 1s")
        expect(format.duration(90_061_000)).toBe("1d 1h 1m 1s")
        expect(() => format.duration(-1)).toThrow(HelperError)
        expect(() => format.duration(Number.NaN)).toThrow(HelperError)

        expect(format.stripMentions("hi <@123> <@!456> <@&789> @everyone @here in <#111>")).toBe("hi      in <#111>")
        expect(format.stripMentions("@every@everyoneone <@<@123>456>")).toBe(" ")
        expect(() => format.stripMentions(null as never)).toThrow(HelperError)

        // Native and default share identical references for non-try format helpers
        expect(nativeFormat.codeBlock).toBe(format.codeBlock)
        expect(nativeFormat.inlineCode).toBe(format.inlineCode)
        expect(nativeFormat.duration).toBe(format.duration)
        expect(nativeFormat.stripMentions).toBe(format.stripMentions)
    })

    test("snowflakes.tryCreatedAt works in both default Result and native Effect APIs", () => {
        const id = snowflakes.boundary(new Date("2026-05-01T12:00:00.000Z"))
        const okResult = snowflakes.tryCreatedAt(id)
        expect(okResult.isOk()).toBe(true)
        if (okResult.isOk()) expect(okResult.value.toISOString()).toBe("2026-05-01T12:00:00.000Z")

        const badResult = snowflakes.tryCreatedAt("not-a-snowflake")
        expect(badResult.isErr()).toBe(true)
        if (badResult.isErr()) expect(badResult.error.operation).toBe("snowflakes.createdAt")

        const okEffect = Effect.runSync(nativeSnowflakes.tryCreatedAt(id))
        expect(okEffect.toISOString()).toBe("2026-05-01T12:00:00.000Z")
        const badExit = Effect.runSyncExit(nativeSnowflakes.tryCreatedAt("not-a-snowflake"))
        expect(Exit.isFailure(badExit)).toBe(true)
    })

    test("AllowedMentions.none, MessageLimits and EmbedLimits are frozen and match Fluxer limits", () => {
        const none: AllowedMentions = AllowedMentions.none
        expect(none).toEqual({ users: [], roles: [], everyone: false, repliedUser: false })
        expect(Object.isFrozen(AllowedMentions)).toBe(true)
        expect(Object.isFrozen(AllowedMentions.none)).toBe(true)
        expect(Object.isFrozen(AllowedMentions.none.users)).toBe(true)

        expect(Object.isFrozen(MessageLimits)).toBe(true)
        expect(MessageLimits.content).toBe(4_000)
        expect(MessageLimits.embeds).toBe(10)
        expect(MessageLimits.stickers).toBe(3)
        expect(MessageLimits.mentionUsers).toBe(100)
        expect(MessageLimits.nonce).toBe(32)
        expect(MessageLimits.bulkDeleteMax).toBe(100)

        expect(Object.isFrozen(EmbedLimits)).toBe(true)
        expect(EmbedLimits.title).toBe(256)
        expect(EmbedLimits.description).toBe(4_096)
        expect(EmbedLimits.fields).toBe(25)
        expect(EmbedLimits.totalCharacters).toBe(6_000)
        expect(EmbedLimits.colorMax).toBe(0xffffff)
    })

    test("MessageBuilder.from and clone produce independent deep copies and reject invalid shapes", () => {
        const original = new MessageBuilder()
            .content("hello")
            .embed(new EmbedBuilder().title("Card").field("A", "1"))
            .sticker("55")
            .allowedMentions({ users: ["10"], everyone: false })
            .reference({ id: "900", channelId: "200" })
            .suppressEmbeds()
            .nonce("n1")
            .tts(true)

        const cloned = original.clone()
        cloned.content("changed").sticker("66").allowedMentions(AllowedMentions.none)

        const origBuilt = original.build()
        const cloneBuilt = cloned.build()
        expect(origBuilt.content).toBe("hello")
        expect(origBuilt.stickerIds).toEqual(["55"])
        expect(origBuilt.allowedMentions).toEqual({ users: ["10"], everyone: false })
        expect(cloneBuilt.content).toBe("changed")
        expect(cloneBuilt.stickerIds).toEqual(["55", "66"])
        expect(cloneBuilt.allowedMentions).toEqual({ users: [], roles: [], everyone: false, repliedUser: false })
        expect(cloneBuilt.flags).toBe(MessageFlags.SuppressEmbeds)

        const fromString = MessageBuilder.from("quick")
        expect(fromString.build()).toEqual({ content: "quick" })

        const inputEmbeds = [new EmbedBuilder().title("T1")]
        const inputObj = {
            content: "base",
            embeds: inputEmbeds,
            stickerIds: ["1"],
            allowedMentions: { roles: ["2"] },
        }
        const fromInput = MessageBuilder.from(inputObj)
        inputObj.stickerIds.push("2")
        inputObj.allowedMentions.roles.push("3")
        expect(fromInput.build()).toEqual({
            content: "base",
            embeds: [{ title: "T1" }],
            stickerIds: ["1"],
            allowedMentions: { roles: ["2"] },
        })

        expect(() => MessageBuilder.from(42 as never)).toThrow(ConfigurationError)
        expect(() => MessageBuilder.from({ embeds: "bad" } as never)).toThrow(ConfigurationError)
        expect(() => MessageBuilder.from({ attachments: "bad" } as never)).toThrow(ConfigurationError)
        expect(() => MessageBuilder.from({ stickerIds: "bad" } as never)).toThrow(ConfigurationError)
    })
})

describe("zero-dependency pure module isolation", () => {
    const distRoot = fileURLToPath(new URL("../../dist/", import.meta.url))
    const pureModules = [
        "errors.js",
        "helpers.js",
        "colors.js",
        "text.js",
        "assets.js",
        "builders.js",
        "messages.js",
        "embeds.js",
        "reactions.js",
        "audit-logs.js",
        "permissions.js",
        "role-hierarchy.js",
        "internal/role-hierarchy.js",
        "channels.js",
        "guilds.js",
        "internal/suggest.js",
        "internal/masking.js",
    ]

    test("built pure modules contain zero imports of neverthrow, effect or node:*", () => {
        for (const rel of pureModules) {
            const source = readFileSync(`${distRoot}${rel}`, "utf8")
            const imports = [...source.matchAll(/^\s*import\s+[\s\S]*?from\s+["']([^"']+)["']/gm)].map((m) => m[1]!)
            for (const spec of imports) {
                expect(spec, `${rel} must not import neverthrow`).not.toBe("neverthrow")
                expect(spec === "effect" || spec.startsWith("effect/"), `${rel} must not import ${spec}`).toBe(false)
                expect(spec.startsWith("node:"), `${rel} must not import ${spec}`).toBe(false)
            }
        }
        expect(readFileSync(`${distRoot}api/effect/helpers.js`, "utf8")).not.toContain("neverthrow")
        expect(readFileSync(`${distRoot}api/effect/helpers.d.ts`, "utf8")).not.toContain("neverthrow")
        const errorsDts = readFileSync(`${distRoot}errors.d.ts`, "utf8")
        expect(errorsDts).not.toMatch(/(?:\bfrom\s+|\bimport\(\s*|^import\s+)["']effect(?:\/|["'])/m)
    })
})
