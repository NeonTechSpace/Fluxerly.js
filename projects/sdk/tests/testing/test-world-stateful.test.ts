import { describe, expect, test } from "vitest"
import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"
import { AuditLogActions, ChannelType, ConfigurationError, Permissions } from "../../src/index.js"
import { isWorldPersonaTimedOut } from "../../src/internal/testing/world-permissions.js"
import {
    createTestBot as createDefaultTestBot,
    createTestClient as createDefaultTestClient,
    createTestWorld,
} from "../../src/testing.js"
import {
    createTestBot as createNativeTestBot,
    createTestClient as createNativeTestClient,
} from "../../src/effect-testing.js"
import { expectErr, settle } from "../support/settle.js"

describe("TestWorld stateful CRUD routes and synthetic audit logs", () => {
    test("creates fresh group DMs and keeps one-to-one conversations separate", async () => {
        const world = createTestWorld({ syncGateway: true })
        await using api = createDefaultTestClient({ world })
        const { directMessages } = api.client
        const created: string[] = []
        api.client.on("directMessageCreate", (channel) => {
            if (channel.type === "group") created.push(channel.id)
        })
        await api.ready()
        const member = world.personas.member.user
        const solo = await settle(directMessages.openGroup([]))
        expect(solo).toMatchObject({ type: "group", ownerId: world.botUser.id, recipients: [] })
        const group = await settle(directMessages.openGroup([member.id]))
        const another = await settle(directMessages.openGroup([member.id]))
        expect(another.id).not.toBe(group.id)
        expect(world.snapshot().dmChannels[group.id]).toMatchObject({
            type: ChannelType.GroupDM,
            owner_id: world.botUser.id,
            recipients: [member],
        })
        expect(world.permissionsFor("member", group.id) & Permissions.SendMessages).toBe(Permissions.SendMessages)
        expect(world.permissionsFor("moderator", group.id)).toBe(0n)
        expect((await settle(api.client.messages.send(group.id, "Members only"))).channelId).toBe(group.id)
        expect(await settle(directMessages.fetch(group.id))).toEqual(group)
        const dm = await settle(directMessages.open(member.id))
        expect(dm.type).toBe("dm")
        expect(await settle(directMessages.open(member.id))).toEqual(dm)
        expect(await settle(directMessages.fetchAll())).toEqual(expect.arrayContaining([solo, group, another, dm]))
        await api.idle()
        expect(created).toEqual([solo.id, group.id, another.id])
    })

    test("rejects ineligible group recipients without creating a partial group", async () => {
        const world = createTestWorld({ personas: { outsider: { dm: true } } })
        await using api = createDefaultTestClient({ world })
        const { directMessages } = api.client
        const before = world.snapshot().dmChannels
        const member = world.personas.member.user.id
        for (const id of [world.personas.outsider!.user.id, world.fixtures.nextId()]) {
            expect(await expectErr(directMessages.openGroup([member, id]))).toMatchObject({
                status: 400,
                apiError: { code: "groupDmRecipientsNotAddable" },
            })
        }
        expect(await expectErr(directMessages.openGroup([world.botUser.id]))).toMatchObject({
            status: 400,
            apiError: { code: "invalidFormBody" },
        })
        expect(world.snapshot().dmChannels).toEqual(before)
    })

    test("supports role CRUD, member role assignment, edit, timeout, kick, ban and unban with audit logs", async () => {
        const world = createTestWorld({
            botPermissions:
                Permissions.ManageRoles |
                Permissions.ManageNicknames |
                Permissions.ModerateMembers |
                Permissions.KickMembers |
                Permissions.BanMembers |
                Permissions.ViewAuditLog,
        })
        await using test = createDefaultTestClient({ world })
        await test.ready()
        const { client } = test
        const guildId = world.guild.id
        const targetId = world.personas.member.user.id

        // Role CRUD
        const createdRole = await client.roles.create(guildId, { name: "Trial Mod", color: 0x00ff00 })
        expect(createdRole.isOk()).toBe(true)
        if (createdRole.isErr()) return
        expect(world.roles.get(createdRole.value.id)?.name).toBe("Trial Mod")

        const editedRole = await client.roles.edit(createdRole.value, { name: "Helper", mentionable: true })
        expect(editedRole.isOk()).toBe(true)
        if (editedRole.isErr()) return
        expect(editedRole.value.name).toBe("Helper")
        expect(world.roles.get(createdRole.value.id)?.mentionable).toBe(true)

        // Member roles
        const added = await client.members.addRole({ guildId, userId: targetId }, createdRole.value.id)
        expect(added.isOk()).toBe(true)
        expect(world.members.get(targetId)?.roles).toContain(createdRole.value.id)

        const removed = await client.members.removeRole({ guildId, userId: targetId }, createdRole.value.id)
        expect(removed.isOk()).toBe(true)
        expect(world.members.get(targetId)?.roles).not.toContain(createdRole.value.id)

        // Member edit and timeout
        const nicked = await client.members.edit({ guildId, userId: targetId }, { nickname: "Renamed" })
        expect(nicked.isOk()).toBe(true)
        expect(world.members.get(targetId)?.nick).toBe("Renamed")

        const timedOut = await client.members.timeout({ guildId, userId: targetId }, 60_000, {
            auditReason: "cooling off",
        })
        expect(timedOut.isOk()).toBe(true)
        const expiry = Date.parse(world.members.get(targetId)!.communication_disabled_until!)
        expect(world.permissionsFor("member", world.channel.id) & Permissions.SendMessages).toBe(
            Permissions.SendMessages,
        )
        expect(isWorldPersonaTimedOut(world, "member", expiry - 1)).toBe(true)
        expect(isWorldPersonaTimedOut(world, "member", expiry)).toBe(false)

        // Member kick
        const kicked = await client.members.kick({ guildId, userId: targetId }, { auditReason: "rule 1" })
        expect(kicked.isOk()).toBe(true)
        expect(world.members.has(targetId)).toBe(false)

        // Member ban, list, fetch and unban
        const modId = world.personas.moderator.user.id
        const banned = await client.members.ban({ guildId, userId: modId }, { reason: "compromised account" })
        expect(banned.isOk()).toBe(true)
        expect(world.members.has(modId)).toBe(false)
        expect(world.bans.has(modId)).toBe(true)

        const banRecord = await client.members.fetchBan({ guildId, userId: modId })
        expect(banRecord.isOk()).toBe(true)
        if (banRecord.isOk()) expect(banRecord.value.reason).toBe("compromised account")

        const bans = await client.members.fetchBans(guildId)
        expect(bans.isOk()).toBe(true)
        if (bans.isOk()) expect(bans.value.map((entry) => entry.user?.id)).toEqual([modId])

        const unbanned = await client.members.unban({ guildId, userId: modId }, { auditReason: "recovered" })
        expect(unbanned.isOk()).toBe(true)
        expect(world.bans.has(modId)).toBe(false)

        // Delete created role
        const deletedRole = await client.roles.delete(createdRole.value)
        expect(deletedRole.isOk()).toBe(true)
        expect(world.roles.has(createdRole.value.id)).toBe(false)

        // Audit logs capture every action and support filtering
        const allLogs = await client.auditLogs.fetchPage(guildId, { userId: world.botUser.id, limit: 50 })
        expect(allLogs.isOk()).toBe(true)
        if (allLogs.isErr()) return
        const actions = allLogs.value.entries.map((entry) => entry.actionType)
        expect(actions).toContain(AuditLogActions.RoleCreate)
        expect(actions).toContain(AuditLogActions.RoleUpdate)
        expect(actions).toContain(AuditLogActions.RoleDelete)
        expect(actions).toContain(AuditLogActions.MemberRoleUpdate)
        expect(actions).toContain(AuditLogActions.MemberUpdate)
        expect(actions).toContain(AuditLogActions.MemberKick)
        expect(actions).toContain(AuditLogActions.MemberBanAdd)
        expect(actions).toContain(AuditLogActions.MemberBanRemove)

        const banLogs = await client.auditLogs.fetchPage(guildId, { actionType: AuditLogActions.MemberBanAdd })
        expect(banLogs.isOk()).toBe(true)
        if (banLogs.isOk()) {
            expect(banLogs.value.entries).toHaveLength(1)
            expect(banLogs.value.entries[0]?.targetId).toBe(modId)
            expect(banLogs.value.entries[0]?.reason).toBe("compromised account")
        }
        expect(test.failures()).toEqual([])
    })

    test("supports channel CRUD, overwrites, pins, bulk message delete and threads", async () => {
        const world = createTestWorld({
            botPermissions:
                Permissions.ManageChannels |
                Permissions.ManageRoles |
                Permissions.PinMessages |
                Permissions.ManageMessages |
                Permissions.SendMessagesInThreads |
                Permissions.CreatePublicThreads,
        })
        await using test = createDefaultTestClient({ world })
        await test.ready()
        const { client } = test
        const guildId = world.guild.id

        // Channel CRUD and permission overwrites
        const createdChannel = await client.channels.create(guildId, {
            type: ChannelType.Text,
            name: "announcements",
            topic: "News",
        })
        expect(createdChannel.isOk()).toBe(true)
        if (createdChannel.isErr()) return
        const channelId = createdChannel.value.id
        expect(world.channels.get(channelId)?.name).toBe("announcements")

        const editedChannel = await client.channels.edit(channelId, { topic: "Updated topic" })
        expect(editedChannel.isOk()).toBe(true)
        if (editedChannel.isOk() && editedChannel.value.type === ChannelType.Text)
            expect(editedChannel.value.topic).toBe("Updated topic")

        const moderatorRole = world.personas.moderator.member!.roles[0]!
        const setOverwrite = await client.channels.setPermissionOverwrite(channelId, {
            id: moderatorRole,
            type: "role",
            allow: Permissions.ViewChannel,
            deny: Permissions.SendMessages,
        })
        expect(setOverwrite.isOk()).toBe(true)
        expect(world.channels.get(channelId)?.permission_overwrites).toEqual([
            {
                id: moderatorRole,
                type: 0,
                allow: String(Permissions.ViewChannel),
                deny: String(Permissions.SendMessages),
            },
        ])

        expect(world.permissionsFor("moderator", channelId) & Permissions.SendMessages).toBe(0n)
        const removedOverwrite = await client.channels.removePermissionOverwrite(channelId, moderatorRole)
        expect(removedOverwrite.isOk()).toBe(true)
        expect(world.permissionsFor("moderator", channelId) & Permissions.SendMessages).toBe(Permissions.SendMessages)
        expect(world.channels.get(channelId)?.permission_overwrites).toEqual([])

        // Messages, pins and bulk delete
        const msg1 = await client.messages.send(channelId, "first")
        const msg2 = await client.messages.send(channelId, "second")
        const msg3 = await client.messages.send(channelId, "third")
        expect(msg1.isOk() && msg2.isOk() && msg3.isOk()).toBe(true)
        if (msg1.isErr() || msg2.isErr() || msg3.isErr()) return

        expect((await client.messages.pin({ channelId, id: msg1.value.id })).isOk()).toBe(true)
        const pins = await client.messages.fetchPins(channelId)
        expect(pins.isOk()).toBe(true)
        if (pins.isOk()) expect(pins.value.items.map((item) => item.message.id)).toEqual([msg1.value.id])

        expect((await client.messages.unpin({ channelId, id: msg1.value.id })).isOk()).toBe(true)
        const pinsAfter = await client.messages.fetchPins(channelId)
        expect(pinsAfter.isOk() && pinsAfter.value.items).toEqual([])

        const bulk = await client.messages.deleteMany(channelId, [msg2.value.id, msg3.value.id])
        expect(bulk.isOk()).toBe(true)
        expect(world.messages.has(msg1.value.id)).toBe(true)
        expect(world.messages.has(msg2.value.id)).toBe(false)
        expect(world.messages.has(msg3.value.id)).toBe(false)

        // Threads
        const thread = await client.threads.create(channelId, { name: "incident-42" })
        expect(thread.isOk()).toBe(true)
        if (thread.isErr()) return
        expect(world.threads.has(thread.value.id)).toBe(true)
        expect(world.permissionsFor("member", thread.value.id) & Permissions.SendMessages).toBe(0n)
        const reply = await settle(client.messages.send(thread.value.id, "thread reply"))
        expect(reply.channelId).toBe(thread.value.id)

        const activeThreads = await client.threads.fetchActive(guildId)
        expect(activeThreads.isOk()).toBe(true)
        if (activeThreads.isOk()) expect(activeThreads.value.map((item) => item.id)).toContain(thread.value.id)

        // Deleting a channel also removes its threads as send targets, retaining history by default
        const deletedChannel = await client.channels.delete(channelId)
        expect(deletedChannel.isOk()).toBe(true)
        expect(world.channels.has(channelId)).toBe(false)
        expect(world.threads.has(thread.value.id)).toBe(false)
        const missing = { status: 404, apiError: { providerCode: "UNKNOWN_CHANNEL" } }
        for (const target of [msg1.value, reply]) {
            expect(() => world.permissionsFor("owner", target.channelId)).toThrow(TypeError)
            expect(await expectErr(client.messages.send(target.channelId, "after deletion"))).toMatchObject(missing)
            expect(await expectErr(client.messages.fetch(target))).toMatchObject(missing)
            expect(await expectErr(client.messages.edit(target, "new"))).toMatchObject(missing)
            expect(await expectErr(client.messages.addReaction(target, "👍"))).toMatchObject(missing)
            expect(await expectErr(client.messages.delete(target))).toMatchObject(missing)
            expect(world.messages.get(target.id)?.content).toBe(target.content)
            expect(world.reactions(target.id)).toHaveLength(0)
        }
        const written = [...world.messages.values()].filter((message) => message.type === 0).map(({ id }) => id)
        expect(written).toEqual([msg1.value.id, reply.id])
        expect(test.failures()).toEqual([])
    })
})

describe("TestWorld multi-guild support", () => {
    test("seeds multiple guilds via options.guilds and world.addGuild and serves GET /users/@me/guilds", async () => {
        const world = createTestWorld({
            guild: { name: "Primary" },
            guilds: [{ guild: { name: "Secondary" } }],
        })
        const added = world.addGuild({ guild: { name: "Added Later" }, botPermissions: Permissions.ManageRoles })

        await using test = createDefaultTestClient({ world })
        await test.ready()

        const page = await test.client.guilds.fetchPage()
        expect(page.isOk()).toBe(true)
        if (page.isErr()) return
        expect(page.value.map((guild) => guild.name)).toEqual(["Primary", "Secondary", "Added Later"])

        // Each guild has isolated channels and roles
        const roleInAdded = await test.client.roles.create(added.guild.id, { name: "Isolated Role" })
        expect(roleInAdded.isOk()).toBe(true)
        if (roleInAdded.isOk()) {
            expect(added.roles.has(roleInAdded.value.id)).toBe(true)
            expect(world.roles.has(roleInAdded.value.id)).toBe(false)
        }
        expect(world.getGuild(added.guild.id)).toBe(added)
        expect(test.failures()).toEqual([])
    })

    test("automatic sharding starts a second shard once the world has more than 1,000 communities", async () => {
        // The primary community makes 1,001
        const world = createTestWorld({ guilds: Array.from({ length: 1_000 }, () => ({})) })
        await using test = createDefaultTestClient({
            world,
            sharding: { totalShards: "auto", identify: { permit: async () => {} } },
        })
        await test.ready()
        expect(test.client.shards.map((shard) => shard.shardId)).toEqual([0, 1])
    })
})

describe("TestWorld permissions, role hierarchy, personas and capability enforcement", () => {
    test("the default bot can send ordinary messages but needs grants for privileged actions", async () => {
        const world = createTestWorld()
        expect(world.enforcePermissions).toBe(true)
        await using api = createDefaultTestClient({ world })
        const greeting = await settle(api.client.messages.send(world.channel.id, { embeds: [{ title: "Hi" }] }))
        await settle(api.client.messages.addReaction(greeting, "👍"))
        expect(
            await expectErr(api.client.channels.create(world.guild.id, { type: ChannelType.Text, name: "staff" })),
        ).toMatchObject({ status: 403 })
        expect(await expectErr(api.client.roles.create(world.guild.id, { name: "Helper" }))).toMatchObject({
            status: 403,
        })
        expect(world.channels.size).toBe(1)
        expect(world.auditLogs).toEqual([])

        const sandbox = world.addGuild({ botPermissions: Permissions.ManageChannels })
        await settle(api.client.channels.create(sandbox.guild.id, { type: ChannelType.Text, name: "staff" }))
        expect(sandbox.channels.size).toBe(2)
        expect(await expectErr(api.client.roles.create(sandbox.guild.id, { name: "Still denied" }))).toMatchObject({
            status: 403,
        })
    })

    test("permission reads notice a changed rule inside a frozen list of channel overwrites", () => {
        const world = createTestWorld()
        const rule = { id: world.guild.id, type: 0, allow: "0", deny: "0" }
        const { id } = world.channel
        world.channels.set(id, { ...world.channel, permission_overwrites: Object.freeze([rule]) })
        const visible = () => world.permissionsFor("member", id) & Permissions.ViewChannel
        expect(visible()).toBe(Permissions.ViewChannel)
        rule.deny = String(Permissions.ViewChannel)
        expect(visible()).toBe(0n)
    })

    test("losing channel access or membership blocks reads and sends, including on earlier messages", async () => {
        const world = createTestWorld({
            channels: [
                {
                    id: "200",
                    name: "staff",
                    permission_overwrites: [
                        { id: "@everyone", type: 0, allow: "0", deny: String(Permissions.ViewChannel) },
                    ],
                },
            ],
            messages: [{ id: "101", channel_id: "200", content: "private" }],
        })
        await using api = createDefaultTestClient({ world })
        const { messages } = api.client
        const previous = await settle(messages.send(world.channel.id, "before removal"))
        const assertBlocked = async (target: { channelId: string; id: string }, status: number) => {
            expect(await expectErr(messages.fetch(target))).toMatchObject({ status })
            expect(await expectErr(messages.fetchHistory(target.channelId))).toMatchObject({ status })
            expect(await expectErr(messages.send(target.channelId, "blocked"))).toMatchObject({ status })
        }
        // Fluxer calls a hidden channel unknown, and refuses a bot that is no longer in the community
        await assertBlocked({ channelId: "200", id: "101" }, 404)
        world.members.delete(world.botUser.id)
        await assertBlocked(previous, 403)
        expect(world.messages.size).toBe(2)
    })

    test("permissionsFor rechecks membership, role grants and ticket visibility at the time of each call", async () => {
        const world = createTestWorld({
            botPermissions: Permissions.ManageChannels | Permissions.ManageRoles,
            personas: { outsider: {} },
        })
        await using api = createDefaultTestClient({ world })
        const guildId = world.guild.id
        const staffId = world.personas.moderator.member!.roles[0]!
        const { ViewChannel } = Permissions
        const ticket = await settle(
            api.client.channels.create(guildId, {
                type: ChannelType.Text,
                name: "private-ticket",
                permissionOverwrites: [
                    { id: guildId, type: "role", deny: ViewChannel, allow: 0n },
                    { id: staffId, type: "role", allow: ViewChannel, deny: 0n },
                    { id: world.personas.member.user.id, type: "member", allow: ViewChannel, deny: 0n },
                    { id: world.botUser.id, type: "member", allow: ViewChannel, deny: 0n },
                ],
            }),
        )
        const visible = (name: string) => (world.permissionsFor(name, ticket.id) & ViewChannel) !== 0n
        expect(visible("member")).toBe(true)
        expect(visible("moderator")).toBe(true)
        expect(visible("owner")).toBe(true)
        expect(visible("outsider")).toBe(false)
        expect(visible("dm")).toBe(false)
        expect(() => visible("misspelled")).toThrow(TypeError)
        const userId = world.personas.outsider!.user.id
        await settle(api.client.members.addRole({ guildId, userId }, staffId))
        expect(visible("outsider")).toBe(true)
        await settle(api.client.members.removeRole({ guildId, userId }, staffId))
        expect(visible("outsider")).toBe(false)
        world.members.delete(world.personas.member.user.id)
        expect(visible("member")).toBe(false)
    })

    test("only explicit opt-outs skip hierarchy, even Administrator cannot grant a higher role", async () => {
        for (const options of [{ enforcePermissions: false }, { botPermissions: Permissions.Administrator }]) {
            const higher = "500000000000000001"
            const world = createTestWorld({
                ...options,
                roles: [{ id: higher, name: "Senior Staff", position: 10, permissions: "0" }],
            })
            await using api = createDefaultTestClient({ world })
            const role = await settle(api.client.roles.create(world.guild.id, { name: "Allowed" }))
            expect(world.roles.has(role.id)).toBe(true)
            const member = { guildId: world.guild.id, userId: world.personas.member.user.id }
            const grant = api.client.members.addRole(member, higher)
            if (options.enforcePermissions === false) await settle(grant)
            else expect(await expectErr(grant)).toMatchObject({ status: 403 })
            expect(world.members.get(member.userId)?.roles.includes(higher)).toBe(options.enforcePermissions === false)
        }
    })

    test("permissions, role hierarchy, owner protection and channel overwrites apply by default", async () => {
        const highRoleId = "500000000000000001"
        const lowRoleId = "500000000000000002"
        const world = createTestWorld({
            botPermissions: Permissions.ViewChannel | Permissions.BanMembers | Permissions.PinMessages,
            botPosition: 5,
            roles: [
                { id: highRoleId, name: "Senior Staff", position: 10, permissions: "0" },
                { id: lowRoleId, name: "Member Plus", position: 2, permissions: "0" },
            ],
            overwrites: [{ id: "@everyone", type: "role", deny: Permissions.PinMessages }],
            personas: {
                senior: { user: { username: "senior" }, roles: ["Senior Staff"] },
                raider: { user: { username: "raider" }, roles: [lowRoleId] },
            },
        })
        await using bot = createDefaultTestBot({
            world,
            commands: {
                prefix: "!",
                commands: {
                    whoami: { execute: ({ message, reply }) => reply(message.author.username) },
                },
            },
        })
        await bot.ready()

        // Custom persona speaks via bot.say
        const [raiderReply] = await bot.say("!whoami", { persona: "raider" })
        expect(raiderReply?.content).toBe("raider")

        const guildId = world.guild.id
        // Missing ManageRoles -> 403 MISSING_PERMISSIONS
        const createRole = await bot.client.roles.create(guildId, { name: "Denied" })
        expect(createRole.isErr()).toBe(true)
        if (createRole.isErr())
            expect(createRole.error).toMatchObject({ status: 403, apiError: { providerCode: "MISSING_PERMISSIONS" } })

        // Higher-role member cannot be banned due to hierarchy -> 403 MISSING_PERMISSIONS
        const banSenior = await bot.client.members.ban({ guildId, userId: world.personas.senior!.user.id })
        expect(banSenior.isErr()).toBe(true)
        if (banSenior.isErr())
            expect(banSenior.error).toMatchObject({ status: 403, apiError: { providerCode: "MISSING_PERMISSIONS" } })

        // Community owner cannot be banned -> 403 MISSING_PERMISSIONS
        const banOwner = await bot.client.members.ban({ guildId, userId: world.personas.owner.user.id })
        expect(banOwner.isErr()).toBe(true)
        if (banOwner.isErr())
            expect(banOwner.error).toMatchObject({ status: 403, apiError: { providerCode: "MISSING_PERMISSIONS" } })

        // Channel overwrite denies PinMessages -> pin fails with 403 MISSING_PERMISSIONS
        const seededMsg = world.fixtures.message({ channel_id: world.channel.id, guild_id: guildId, content: "note" })
        world.messages.set(seededMsg.id, seededMsg)
        const pinDenied = await bot.client.messages.pin({ channelId: world.channel.id, id: seededMsg.id })
        expect(pinDenied.isErr()).toBe(true)
        if (pinDenied.isErr())
            expect(pinDenied.error).toMatchObject({ status: 403, apiError: { providerCode: "MISSING_PERMISSIONS" } })

        // Lower-role member CAN be banned -> 204
        const banRaider = await bot.client.members.ban({ guildId, userId: world.personas.raider!.user.id })
        expect(banRaider.isOk()).toBe(true)
        expect(world.bans.has(world.personas.raider!.user.id)).toBe(true)
        expect(bot.failures()).toEqual([])
    })

    test("enforceCapabilities flags undeclared writes in reject and record modes", async () => {
        const rejectWorld = createTestWorld({
            botPermissions: Permissions.BanMembers,
            enforceCapabilities: { permissions: Permissions.ViewChannel | Permissions.SendMessages },
        })
        await using rejectClient = createDefaultTestClient({ world: rejectWorld })
        await rejectClient.ready()

        const banned = await rejectClient.client.members.ban({
            guildId: rejectWorld.guild.id,
            userId: rejectWorld.personas.member.user.id,
        })
        expect(banned.isErr()).toBe(true)
        if (banned.isErr())
            expect(banned.error).toMatchObject({ status: 403, apiError: { providerCode: "MISSING_PERMISSIONS" } })
        expect(rejectWorld.capabilityViolations()).toEqual([
            expect.objectContaining({
                method: "PUT",
                missingPermissions: ["BanMembers"],
            }),
        ])
        expect(rejectWorld.bans.size).toBe(0)

        const recordWorld = createTestWorld({
            botPermissions: Permissions.BanMembers,
            enforceCapabilities: { permissions: Permissions.ViewChannel | Permissions.SendMessages, mode: "record" },
        })
        await using recordClient = createDefaultTestClient({ world: recordWorld })
        await recordClient.ready()

        const recordedBan = await recordClient.client.members.ban({
            guildId: recordWorld.guild.id,
            userId: recordWorld.personas.member.user.id,
        })
        expect(recordedBan.isOk()).toBe(true)
        expect(recordWorld.bans.size).toBe(1)
        expect(recordWorld.capabilityViolations()).toHaveLength(1)
    })
})

describe("TestWorld syncGateway, default op-8 member chunks, snapshot() and bot.turn()", () => {
    test("poll privacy is fixed on send, with deterministic closing and no simulated voters", async () => {
        const world = createTestWorld({
            botPermissions: Permissions.SendPolls | Permissions.ManageChannels | Permissions.SeeVotesOnAnonymousPolls,
        })
        await using test = createDefaultTestClient({ world })
        const { messages, channels } = test.client
        const send = () =>
            messages.send(world.channel.id, {
                poll: { question: "Time?", answers: [{ text: "Now" }], anonymousVoting: true },
            })
        const first = await send()
        if (first.isErr()) throw first.error
        expect(first.value.poll?.results).toEqual({ isFinalized: false, totalVotes: 0 })
        expect((await channels.edit(world.channel.id, { moderatorsSeeAnonymousVotes: true })).isOk()).toBe(true)
        const second = await send()
        if (second.isErr()) throw second.error
        expect(second.value.poll?.moderatorsSeeVotes).toBe(true)
        expect((await messages.fetchPollVoters(second.value, 1)).isErr()).toBe(true)
        const ended = await messages.endPoll(first.value)
        if (ended.isErr()) throw ended.error
        expect(ended.value.poll?.results?.isFinalized).toBe(true)
        expect((await messages.fetchPollVoters(first.value, 1)).isErr()).toBe(true)
        expect((await messages.endPoll(first.value)).isErr()).toBe(true)
        expect((await messages.endPoll(second.value)).isOk()).toBe(true)
        expect((await messages.fetchPollVoters(second.value, 1)).isOk()).toBe(true)
    })

    test("self-assignable roles reject managed choices and swap single selections on the bot", async () => {
        const world = createTestWorld({
            guild: { features: ["SELF_ASSIGNABLE_ROLES", "SELF_ASSIGNABLE_ROLES_ENABLED"] },
            botPermissions: Permissions.ManageGuild | Permissions.ManageRoles,
        })
        await using test = createDefaultTestClient({ world })
        const { members, guilds, roles } = test.client
        const guild = world.guild.id
        const create = async (name: string) => {
            const role = await roles.create(guild, { name })
            if (role.isErr()) throw role.error
            return { id: role.value.id }
        }
        const red = await create("Red")
        const blue = await create("Blue")
        const managed = { id: world.botMember.roles[0]! }
        expect(world.roles.get(managed.id)).toMatchObject({ managed: true, tags: { bot_id: world.botUser.id } })
        expect(await expectErr(guilds.setSelfAssignableRoles(guild, [{ roles: [managed] }]))).toMatchObject({
            status: 400,
            apiError: {
                validationErrors: expect.arrayContaining([
                    expect.objectContaining({ providerCode: "SELF_ASSIGNABLE_ROLE_MANAGED" }),
                ]),
            },
        })
        const saved = await guilds.setSelfAssignableRoles(guild, [{ roles: [red, blue], maxRoles: 1 }])
        if (saved.isErr()) throw saved.error
        const read = await guilds.fetch(guild)
        if (read.isErr()) throw read.error
        expect(read.value.selfAssignableRoleSections).toEqual(saved.value)
        expect((await members.addSelfRole(guild, red.id)).isOk()).toBe(true)
        expect(world.botMember.roles).toContain(red.id)
        expect((await members.addSelfRole(guild, blue.id)).isOk()).toBe(true)
        expect(world.botMember.roles).not.toContain(red.id)
        expect(world.botMember.roles).toContain(blue.id)
        expect((await members.removeSelfRole(guild, blue.id)).isOk()).toBe(true)
        expect(world.botMember.roles).toEqual([managed.id])
        const gated = await guilds.setSelfAssignableRoles(guild, [{ roles: [blue], requiredRoleIds: [red.id] }])
        if (gated.isErr()) throw gated.error
        expect((await roles.delete({ guildId: guild, id: red.id })).isOk()).toBe(true)
        expect(world.guild.self_assignable_role_sections?.[0]?.required_role_ids).toEqual([red.id])
        const retained = await settle(guilds.setSelfAssignableRoles(guild, gated.value))
        expect(retained).toEqual(gated.value)
    })

    test("reaction writes dispatch only for a changed user, while clearing an emoji always reports it", async () => {
        const world = createTestWorld({ syncGateway: true, botPermissions: Permissions.ManageMessages })
        await using test = createDefaultTestClient({ world })
        const seen: string[] = []
        const { client } = test
        client.on("messageReactionAdd", () => {
            seen.push("add")
        })
        client.on("messageReactionRemove", () => {
            seen.push("remove")
        })
        client.on("messageReactionRemoveEmoji", () => {
            seen.push("clear")
        })
        await test.ready()
        const sent = await client.messages.send(world.channel.id, "Reactions")
        if (sent.isErr()) throw sent.error
        const msg = sent.value
        for (let i = 0; i < 2; i++) expect((await client.messages.addReaction(msg, "👍")).isOk()).toBe(true)
        expect((await client.messages.removeUserReaction(msg, "👍", world.personas.member.user.id)).isOk()).toBe(true)
        for (let i = 0; i < 2; i++) expect((await client.messages.removeReaction(msg, "👍")).isOk()).toBe(true)
        expect((await client.messages.clearReaction(msg, "👍")).isOk()).toBe(true)
        await test.idle()
        expect(seen).toEqual(["add", "remove", "clear"])
    })

    test.each(["oldest", "newest"])(
        "a shared world keeps the open gateway when the %s client closes first",
        async (order) => {
            const world = createTestWorld({ syncGateway: true })
            await using observer = createDefaultTestClient()
            const seen: string[] = []
            const uninstall = world.install(observer.rest, { emit: (type) => seen.push(type) })
            await using first = createDefaultTestClient({ world, cache: { guilds: true } })
            await using second = createDefaultTestClient({ world, cache: { guilds: true } })
            await first.ready()
            await second.ready()
            const [closing, remaining] = order === "oldest" ? [first, second] : [second, first]
            await closing.shutdown()
            const added = world.addGuild()
            await remaining.idle()
            expect(remaining.client.guilds.get(added.guild.id)).toBeDefined()
            expect(seen).toEqual([])

            await remaining.shutdown()
            world.addGuild()
            expect(seen).toEqual(["GUILD_CREATE"])
            uninstall()
            world.addGuild()
            expect(seen).toEqual(["GUILD_CREATE"])
        },
    )

    test("a failed client creation cannot take over an open world's gateway", async () => {
        const world = createTestWorld({ syncGateway: true })
        await using test = createDefaultTestClient({ world, cache: { guilds: true } })
        await test.ready()
        expect(() => createDefaultTestClient({ world, token: "" })).toThrow(ConfigurationError)
        const added = world.addGuild()
        await test.idle()
        expect(test.client.guilds.get(added.guild.id)).toBeDefined()
    })

    test("syncGateway seeds GUILD_CREATE on ready() and dispatches mutations to client caches and handlers", async () => {
        const world = createTestWorld({
            syncGateway: true,
            botPermissions: Permissions.ManageChannels | Permissions.ManageRoles,
        })
        await using test = createDefaultTestClient({
            world,
            cache: { guilds: true, channels: true, roles: true, members: true, messages: true },
        })
        const channelUpdates: string[] = []
        const deletedIds: string[] = []
        const memberRoleCounts: number[] = []
        test.client.on("guildChannelUpdate", (channel) => {
            if ("topic" in channel) channelUpdates.push(channel.topic ?? "")
        })
        test.client.on("messageDelete", (event) => {
            deletedIds.push(event.id)
        })
        test.client.on("guildMemberUpdate", (member) => {
            memberRoleCounts.push(member.roleIds.length)
        })

        await test.ready()
        // Caches hydrated automatically from GUILD_CREATE without manual emit
        expect(test.client.guilds.get(world.guild.id)?.name).toBe(world.guild.name)
        expect(test.client.channels.get(world.channel.id)?.name).toBe(world.channel.name)
        expect(
            test.client.members.get({ guildId: world.guild.id, userId: world.personas.member.user.id }),
        ).toBeDefined()

        await test.client.channels.edit(world.channel.id, { topic: "Live synced" })
        const sent = await test.client.messages.send(world.channel.id, "ephemeral")
        expect(sent.isOk()).toBe(true)
        if (sent.isOk()) await test.client.messages.delete({ channelId: world.channel.id, id: sent.value.id })
        const newRole = await test.client.roles.create(world.guild.id, { name: "Synced Role" })
        if (newRole.isOk()) {
            await test.client.members.addRole(
                { guildId: world.guild.id, userId: world.personas.member.user.id },
                newRole.value.id,
            )
        }
        await test.idle()

        expect(channelUpdates).toEqual(["Live synced"])
        expect(test.client.channels.get(world.channel.id)).toMatchObject({ topic: "Live synced" })
        if (sent.isOk()) expect(deletedIds).toEqual([sent.value.id])
        expect(memberRoleCounts).toContain(1)
        expect(test.failures()).toEqual([])
    })

    test("default op-8 GUILD_MEMBERS_CHUNK responder answers member streams from world.members and can be overridden", async () => {
        const world = createTestWorld()
        await using test = createDefaultTestClient({ world })
        await test.ready()

        const allIds: string[] = []
        for await (const chunk of test.client.members.iterateChunks(world.guild.id, { all: true })) {
            expect(chunk.isOk()).toBe(true)
            if (chunk.isOk()) allIds.push(...chunk.value.members.map((m) => m.userId))
        }
        expect(new Set(allIds)).toEqual(new Set(world.members.keys()))

        const missingId = "999999999999999999"
        const queried: string[] = []
        const omitted: string[] = []
        for await (const chunk of test.client.members.iterateChunks(world.guild.id, {
            userIds: [world.personas.owner.user.id, missingId],
        })) {
            expect(chunk.isOk()).toBe(true)
            if (chunk.isOk()) {
                queried.push(...chunk.value.members.map((m) => m.userId))
                if (chunk.value.omittedUserIds) omitted.push(...chunk.value.omittedUserIds)
            }
        }
        expect(queried).toEqual([world.personas.owner.user.id])
        expect(omitted).toEqual([missingId])

        // Native Effect client also works with default op-8 responder
        const nativeIds = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const native = yield* createNativeTestClient({ world: createTestWorld() })
                    yield* native.ready()
                    const chunks = yield* Stream.runCollect(
                        native.client.members.iterateChunks(native.world!.guild.id, { query: "mod" }),
                    )
                    return [...chunks].flatMap((chunk) => chunk.members.map((m) => m.user?.username))
                }),
            ),
        )
        expect(nativeIds).toEqual(["moderator"])
        expect(test.failures()).toEqual([])
    })

    test("world.snapshot() returns an immutable snapshot and bot.turn() summarizes high-level actions in both APIs", async () => {
        const world = createTestWorld({
            botPermissions:
                Permissions.ManageMessages |
                Permissions.ManageRoles |
                Permissions.ManageChannels |
                Permissions.KickMembers |
                Permissions.BanMembers,
        })
        const roleToAdd = world.fixtures.role({ name: "Muted", position: 1 })
        world.roles.set(roleToAdd.id, roleToAdd)

        await using bot = createDefaultTestBot({
            world,
            commands: {
                prefix: "!",
                commands: {
                    moderate: {
                        execute: async ({ client, message, reply }) => {
                            const posted = await reply("Actioning...")
                            if (posted.isOk()) await client.messages.edit(posted.value, "Done")
                            await client.messages.addReaction(message, "👍")
                            await client.messages.delete(message)
                            await client.members.addRole(
                                { guildId: world.guild.id, userId: world.personas.member.user.id },
                                roleToAdd.id,
                            )
                            await client.channels.edit(world.channel.id, { topic: "Locked" })
                            await client.members.kick(
                                { guildId: world.guild.id, userId: world.personas.member.user.id },
                                { auditReason: "spam" },
                            )
                            await client.members.ban(
                                { guildId: world.guild.id, userId: world.personas.moderator.user.id },
                                { reason: "raid" },
                            )
                        },
                    },
                },
            },
        })
        await bot.ready()

        const beforeSnapshot = world.snapshot()
        expect(Object.isFrozen(beforeSnapshot)).toBe(true)
        expect(Object.keys(beforeSnapshot.bans)).toEqual([])

        const turn = await bot.turn("!moderate", { persona: "owner" })
        expect(turn.message.content).toBe("!moderate")
        expect(turn.replies.map((m) => m.content)).toEqual(["Actioning..."])
        expect(turn.edits.map((m) => m.content)).toEqual(["Done"])
        expect(turn.reactions).toEqual([
            { channelId: world.channel.id, messageId: turn.message.id, emoji: "👍", action: "add", userId: "@me" },
        ])
        expect(turn.deletions).toEqual([{ channelId: world.channel.id, messageId: turn.message.id }])
        expect(turn.roleChanges).toEqual([
            { guildId: world.guild.id, userId: world.personas.member.user.id, roleId: roleToAdd.id, action: "add" },
        ])
        expect(turn.channelEdits).toEqual([{ channelId: world.channel.id, action: "edit", body: { topic: "Locked" } }])
        expect(turn.kicks).toEqual([{ guildId: world.guild.id, userId: world.personas.member.user.id, reason: "spam" }])
        expect(turn.bans).toEqual([
            { guildId: world.guild.id, userId: world.personas.moderator.user.id, action: "ban", reason: "raid" },
        ])

        const afterSnapshot = world.snapshot()
        expect(Object.keys(afterSnapshot.bans)).toEqual([world.personas.moderator.user.id])
        expect(Object.keys(beforeSnapshot.bans)).toEqual([])
        expect(bot.failures()).toEqual([])

        // Native Effect TestBot.turn() matches
        const nativeTurn = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const nativeBot = yield* createNativeTestBot({
                        world: true,
                        commands: {
                            prefix: "!",
                            commands: {
                                ping: {
                                    execute: ({ reply }) => reply("Pong!"),
                                },
                            },
                        },
                    })
                    yield* nativeBot.ready()
                    return yield* nativeBot.turn("!ping")
                }),
            ),
        )
        expect(nativeTurn.message.content).toBe("!ping")
        expect(nativeTurn.replies.map((m) => m.content)).toEqual(["Pong!"])
        expect(nativeTurn.bans).toEqual([])
    })
})
