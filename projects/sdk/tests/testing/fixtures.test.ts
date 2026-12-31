import { expect, test } from "vitest"
import {
    snowflakes,
    type Guild,
    type GuildChannel,
    type GuildMember,
    type GuildRole,
    type GuildThreadChannel,
    type GuildVoiceState,
    type Message,
    type User,
} from "../../src/index.js"
import { createFixtures, createModelFixtures, fixtures } from "../../src/testing.js"
import { decodeAttachments } from "../../src/internal/attachments.js"
import { decodeAuditLogEntry } from "../../src/internal/audit-logs.js"
import { decodeChannelEvent, decodeGuildChannel, decodeThread } from "../../src/internal/channel-decode.js"
import {
    decodeGuild,
    decodeGuildEvent,
    decodeGuildLifecycleEvent,
    decodeMember,
    decodeVoiceState,
} from "../../src/internal/guilds.js"
import { decodeInviteMetadata } from "../../src/internal/invites.js"
import { decodeMessage } from "../../src/internal/message.js"
import { decodeReaction } from "../../src/internal/reactions.js"
import { decodeStageInstance } from "../../src/internal/stages.js"
import { decodeDirectMessage, decodeUser } from "../../src/internal/users.js"
import { decodeVoiceServerUpdate, decodeVoiceSignal } from "../../src/internal/decode/voice.js"

// Wire round trips through JSON, as the fake gateway and HTTP transport deliver them
const wire = <A>(value: A): unknown => JSON.parse(JSON.stringify(value))

test("every fixture builder produces a wire payload the SDK's real decoders accept", () => {
    const set = createFixtures()
    const { ids } = set
    expect(decodeUser(wire(set.user()))).toMatchObject({ id: ids.user, isBot: false })
    expect(decodeUser(wire(set.botUser()))).toMatchObject({ id: ids.bot, isBot: true })
    expect(decodeGuild(wire(set.guild()))).toMatchObject({
        id: ids.guild,
        ownerId: ids.user,
        systemChannelId: ids.channel,
        maxStageVideoChannelUsers: 300,
    })
    expect(set.guild().max_stage_video_channel_users).toBe(300)
    expect(decodeGuildLifecycleEvent("GUILD_UPDATE", wire(set.guild({ name: "Renamed" })))).toMatchObject({
        name: "Renamed",
    })
    expect(decodeGuildLifecycleEvent("GUILD_CREATE", wire(set.guildCreate()))).toMatchObject({
        id: ids.guild,
        isNewJoin: false,
    })
    expect(decodeChannelEvent("CHANNEL_CREATE", wire(set.channel()))).toMatchObject({
        id: ids.channel,
        guildId: ids.guild,
        type: 0,
    })
    expect(decodeThread(wire(set.thread()))).toMatchObject({
        type: 11,
        guildId: ids.guild,
        parentId: ids.channel,
        ownerId: ids.user,
        archived: false,
    })
    // A private thread needs invitable, which the builder adds to its default metadata
    expect(decodeThread(wire(set.thread({ type: 12 })))).toMatchObject({ type: 12, invitable: true })
    expect(decodeChannelEvent("CHANNEL_CREATE", wire(set.forumChannel()))).toMatchObject({
        type: 15,
        guildId: ids.guild,
        availableTags: [],
        defaultForumLayout: 0,
    })
    const media = wire(set.forumChannel({ type: 16 }))
    expect(media).not.toHaveProperty("default_forum_layout")
    expect(decodeChannelEvent("CHANNEL_CREATE", media)).toMatchObject({ type: 16, defaultTagSetting: "match_some" })
    expect(set.guildCreate().threads).toEqual([])
    const role = set.role({ permissions: String(1n << 40n) })
    expect(decodeGuildEvent("GUILD_ROLE_CREATE", wire({ guild_id: ids.guild, role }))).toMatchObject({
        id: role.id,
        guildId: ids.guild,
        permissions: 1n << 40n,
    })
    expect(decodeGuildEvent("GUILD_MEMBER_ADD", wire(set.member({ roles: [role.id] })))).toMatchObject({
        guildId: ids.guild,
        userId: ids.user,
        roleIds: [role.id],
    })
    // Member reads carry no guild_id, and the membership in GUILD_CREATE drops it as Fluxer does
    const { guild_id: _, ...memberRead } = set.member()
    expect(decodeMember(wire(memberRead), ids.guild)).toMatchObject({ userId: ids.user })
    expect(set.guildCreate().members[0]).not.toHaveProperty("guild_id")
    const message = set.message({ content: "hello" })
    expect(decodeMessage(wire(message))).toMatchObject({
        id: message.id,
        channelId: ids.channel,
        guildId: ids.guild,
        content: "hello",
        author: { id: ids.user },
    })
    expect(decodeVoiceServerUpdate(wire(set.voiceServerUpdate()))).toMatchObject({
        connectionId: "fixture-voice-connection",
        channelId: ids.channel,
        guildId: ids.guild,
        endpoint: "wss://voice.example.test",
        token: "fixture-only-voice-token",
        p2p: false,
        iceServers: [],
        e2eeKey: null,
        fluxerVoice: false,
        regionId: null,
        mediaTransport: null,
    })
    expect(decodeVoiceSignal(wire(set.voiceSignal()))).toMatchObject({
        guildId: ids.guild,
        channelId: ids.channel,
        from: "fixture-peer-connection",
        userId: ids.user,
        data: { type: "offer", sdp: "v=0" },
    })
    expect(decodeDirectMessage(wire(set.dmChannel()))).toMatchObject({
        type: "dm",
        recipients: [expect.objectContaining({ id: ids.user })],
    })
    const overwrite = set.overwrite({ id: ids.guild, type: 0, allow: "1024", deny: "2048" })
    expect(decodeGuildChannel(wire(set.channel({ permission_overwrites: [overwrite] })))).toMatchObject({
        id: ids.channel,
        permissionOverwrites: [{ id: ids.guild, type: "role", allow: 1024n, deny: 2048n }],
    })
    expect(decodeAuditLogEntry(wire(set.auditLogEntry({ action_type: 22, reason: "spam" })))).toMatchObject({
        actionType: 22,
        userId: ids.user,
        targetId: ids.guild,
        reason: "spam",
    })
    expect(decodeVoiceState(wire(set.voiceState()), ids.guild)).toMatchObject({
        guildId: ids.guild,
        channelId: ids.channel,
        userId: ids.user,
        sessionId: "fixture-voice-session",
    })
    expect(decodeStageInstance(wire(set.stageInstance({ topic: "Town Hall" })))).toMatchObject({
        channelId: ids.channel,
        topic: "Town Hall",
    })
    expect(decodeInviteMetadata(wire(set.invite({ code: "abc123" })))).toMatchObject({
        code: "abc123",
        uses: 0,
        maxUses: 0,
    })
    const chunk = set.memberChunk()
    expect(chunk).not.toHaveProperty("presences")
    expect(chunk.members[0]).not.toHaveProperty("guild_id")
    expect(decodeMember(wire(chunk.members[0]), ids.guild)).toMatchObject({ userId: ids.user })
    expect(decodeAttachments(wire([set.attachment({ filename: "report.png", size: 256 })]))).toEqual([
        expect.objectContaining({ filename: "report.png", size: 256 }),
    ])
    expect(decodeReaction("MESSAGE_REACTION_ADD", wire(set.reactionAdd()))).toMatchObject({
        userId: ids.user,
        channelId: ids.channel,
        guildId: ids.guild,
        emoji: { name: "👍" },
    })
})

test("createModelFixtures and fixtures.decoded return typed frozen SDK models with zero casts", () => {
    const models = createModelFixtures()
    const user: User = models.user({ username: "alice" })
    const bot: User = models.botUser()
    const guild: Guild = models.guild({ name: "Neon" })
    const channel: GuildChannel = models.channel({ name: "mod-log" })
    const thread: GuildThreadChannel = models.thread({ name: "incident" })
    const privateThread: GuildThreadChannel = models.thread({ type: 12, invitable: false })
    const role: GuildRole = models.role({ name: "Moderator", permissions: 4n })
    const member: GuildMember = models.member({ roleIds: [role.id], nickname: "Alice" })
    const message: Message = models.message({ content: "!ban @user", author: user, member })
    const voiceState: GuildVoiceState = models.voiceState({ isSelfMuted: true })

    expect(Object.isFrozen(user)).toBe(true)
    expect(user.username).toBe("alice")
    expect(bot.isBot).toBe(true)
    expect(guild.name).toBe("Neon")
    expect(guild.maxStageVideoChannelUsers).toBe(300)
    expect(channel.name).toBe("mod-log")
    expect(thread.type).toBe(11)
    expect(privateThread.type).toBe(12)
    expect(role.permissions).toBe(4n)
    expect(member.roleIds).toEqual([role.id])
    expect(message.content).toBe("!ban @user")
    expect(message.author.id).toBe(user.id)
    expect(voiceState.isSelfMuted).toBe(true)

    const set = createFixtures()
    expect(set.decoded.ids).toEqual(set.ids)
    expect(set.decoded.user().id).toBe(set.ids.user)
    expect(fixtures.decoded.botUser().isBot).toBe(true)
})

test("fixture sets produce the same increasing snowflake IDs in the same call order", () => {
    const first = createFixtures()
    const second = createFixtures()
    const ids = [first.message().id, first.role().id, first.nextId()]
    expect([second.message().id, second.role().id, second.nextId()]).toEqual(ids)
    expect(second.ids).toEqual(first.ids)
    const all = [...Object.values(first.ids), ...ids]
    expect(new Set(all).size).toBe(all.length)
    expect(all.map(BigInt)).toEqual(all.map(BigInt).toSorted((left, right) => (left < right ? -1 : 1)))
    expect(all.every((id) => snowflakes.createdAt(id).toISOString() === "2026-01-01T00:00:00.000Z")).toBe(true)
    // The shared set continues its own sequence without affecting independent sets
    expect(fixtures.message().id).not.toBe(fixtures.message().id)
})

test("overrides replace wire fields, add fields the SDK does not model and leave out fields set to undefined", () => {
    const set = createFixtures()
    const direct = set.message({ guild_id: undefined, flags: 4, custom_field: "kept" })
    const payload = wire(direct) as Record<string, unknown>
    expect(payload).not.toHaveProperty("guild_id")
    expect(payload).toMatchObject({ flags: 4, custom_field: "kept" })
    expect(decodeMessage(payload)).not.toHaveProperty("guildId")
    const joined = wire(set.guildCreate({ guild: { id: "99", name: "Other" }, unavailable: undefined }))
    expect(joined).toMatchObject({ id: "99", properties: { id: "99", name: "Other" } })
    expect(decodeGuildLifecycleEvent("GUILD_CREATE", joined)).toMatchObject({ id: "99", isNewJoin: true })
    expect(() => set.user("not an object" as never)).toThrow(TypeError)
})
