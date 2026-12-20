import { expect, test } from "vitest"
import { ChannelType, Permissions } from "../../src/index.js"
import { createTestClient, createTestWorld, recordedEffects } from "../../src/testing.js"
import { settle } from "../support/settle.js"

test("recordings retain accepted sends and edits across deletion, including destinations, polls and reactions", async () => {
    const world = createTestWorld()
    await using api = createTestClient({ world })
    const { messages } = api.client
    const channelId = world.channel.id
    const card = await settle(messages.send(channelId, { embeds: [{ title: "Roster" }] }))
    await settle(messages.edit(card, "Ready"))
    await settle(messages.delete(card))
    const ballot = await settle(
        messages.send(channelId, {
            poll: { question: "When?", answers: [{ text: "Friday" }, { text: "Saturday" }] },
        }),
    )
    await settle(messages.addReaction(ballot, "👍"))
    await settle(messages.endPoll(ballot))
    const effects = recordedEffects(world, api.requests())
    expect(effects).toMatchObject([
        { kind: "reply", target: `POST /channels/${channelId}/messages`, data: { embeds: [{ title: "Roster" }] } },
        { kind: "edit", target: `PATCH /channels/${channelId}/messages/$message1`, data: { content: "Ready" } },
        { kind: "delete", target: `DELETE /channels/${channelId}/messages/$message1`, data: { removed: true } },
        { kind: "reply", data: { poll: { question: { text: "When?" } } } },
        { kind: "reaction", data: { reactions: [{ emoji: "👍", byBot: true }] } },
        { kind: "poll", data: { poll: { results: { is_finalized: true } } } },
    ])
})

test("role and moderation recordings check actual membership after each step and keep failed writes separate", async () => {
    const world = createTestWorld({
        botPermissions:
            Permissions.ManageRoles | Permissions.ModerateMembers | Permissions.KickMembers | Permissions.BanMembers,
    })
    await using api = createTestClient({ world })
    const { roles, members } = api.client
    const guildId = world.guild.id
    const member = { guildId, userId: world.personas.member.user.id }
    let before = 0
    function step() {
        const requests = api.requests()
        const effects = recordedEffects(world, requests.slice(before), [], {
            previousRequests: requests.slice(0, before),
        })
        before = requests.length
        return effects
    }
    const role = await settle(roles.create(guildId, { name: "Approved" }))
    expect(step()).toMatchObject([{ kind: "role", data: { name: "Approved" } }])
    await settle(members.addRole(member, role.id))
    const grant = step()
    expect(grant).toMatchObject([
        {
            kind: "member",
            target: `PUT /guilds/${guildId}/members/${member.userId}/roles/$role1`,
            data: { roles: expect.arrayContaining(["$role1"]) },
        },
    ])
    await settle(members.removeRole(member, role.id))
    // A fake success leaves the role missing even though the method, path and status are identical.
    step()
    api.rest.respondOnce("PUT /guilds/:guildId/members/:userId/roles/:roleId", { status: 204 })
    await settle(members.addRole(member, role.id))
    const unchanged = step()
    expect(unchanged[0]?.target).toEqual(grant[0]?.target)
    expect(unchanged[0]?.data.roles).not.toContain("$role1")
    await settle(members.timeout(member, 60_000))
    expect(step()).toMatchObject([{ kind: "member", data: { timedOut: true } }])
    await settle(members.kick(member))
    expect(step()).toMatchObject([{ kind: "member", data: { absent: true } }])
    await settle(members.ban(member))
    expect(step()).toMatchObject([{ kind: "ban", data: { banned: true, member: false } }])
    const denied = await members.ban({ guildId, userId: world.personas.owner.user.id })
    expect(denied.isErr()).toBe(true)
    expect(step()).toMatchObject([{ kind: "failure", data: { status: 403 } }])
})

test("recordings refer to created channels across steps independently of unrelated generated IDs", async () => {
    async function record(extra: boolean) {
        const world = createTestWorld({ botPermissions: Permissions.ManageChannels })
        await using api = createTestClient({ world })
        if (extra) world.fixtures.nextId()
        const channel = await settle(
            api.client.channels.create(world.guild.id, { name: "new", type: ChannelType.Text }),
        )
        const previous = api.requests()
        await settle(api.client.messages.send(channel.id, `Open <#${channel.id}>`))
        return {
            id: channel.id,
            effects: recordedEffects(world, api.requests().slice(previous.length), [], { previousRequests: previous }),
        }
    }
    const first = await record(false)
    const second = await record(true)
    expect(first.id).not.toBe(second.id)
    expect(first.effects).toMatchObject([
        { kind: "reply", target: "POST /channels/$channel1/messages", data: { content: "Open <#$channel1>" } },
    ])
    expect(first.effects).toEqual(second.effects)
})

test("recordings mask credentials in nested cards and edits before producing a replay snapshot", async () => {
    const world = createTestWorld()
    await using api = createTestClient({ world })
    const { messages } = api.client
    const secret = "sample-recording-canary"
    const custom = "sample-custom-value"
    const sent = await settle(
        messages.send(world.channel.id, { embeds: [{ title: custom, description: `password=${secret}` }] }),
    )
    await settle(messages.edit(sent, `Authorization: Bearer ${secret}`))
    const actions = recordedEffects(world, api.requests(), [], { secrets: [custom] })
    expect(actions.map((action) => action.kind)).toEqual(["reply", "edit"])
    expect(actions[0]?.data.embeds).toMatchObject([{ title: "[redacted]" }])
    expect(JSON.stringify(actions)).not.toContain(secret)
})

test("the same attachment sent to another group DM with the same generated ID is a different delivery", async () => {
    async function record(persona: "member" | "moderator") {
        const world = createTestWorld()
        await using api = createTestClient({ world })
        const recipient = world.personas[persona].user.id
        const group = await settle(api.client.directMessages.openGroup([recipient]))
        await settle(
            api.client.messages.send(group.id, {
                attachments: [
                    {
                        filename: "notes.txt",
                        contentType: "text/plain",
                        data: new TextEncoder().encode("private notes"),
                    },
                ],
            }),
        )
        const effects = recordedEffects(world, api.requests())
        expect(effects).toMatchObject([
            {
                kind: "reply",
                target: "POST /channels/$dm1/messages",
                data: {
                    files: [{ filename: "notes.txt", size: 13, contentType: "text/plain" }],
                    direct: { recipients: [recipient] },
                },
            },
        ])
        expect(JSON.stringify(effects)).not.toContain("private notes")
        return { id: group.id, effects }
    }
    const original = await record("member")
    const changed = await record("moderator")
    expect(changed.id).toBe(original.id)
    expect(changed.effects).not.toEqual(original.effects)
})

test("thread creation and subsequent replies share one stable target", async () => {
    const world = createTestWorld({
        botPermissions: Permissions.CreatePublicThreads | Permissions.SendMessagesInThreads,
    })
    await using api = createTestClient({ world })
    const thread = await settle(api.client.threads.create(world.channel.id, { name: "help" }))
    await settle(api.client.messages.send(thread.id, "Details"))
    expect(recordedEffects(world, api.requests())).toMatchObject([
        {
            kind: "channel",
            data: { name: "help", parent: world.channel.id, viewers: expect.arrayContaining(["owner"]) },
        },
        { kind: "reply", target: "POST /channels/$thread1/messages", data: { content: "Details" } },
    ])
})
