import assert from "node:assert/strict"
import { test } from "node:test"
import * as Effect from "effect/Effect"
import { Permissions } from "@neontechspace/fluxerly/effect"
import { createTestBot, createTestWorld } from "@neontechspace/fluxerly/effect/testing"
import { configureSimulate, simulateWorld } from "./bot-effect.ts"

test("!ticket opens a private channel that staff can close", async () => {
    const world = createTestWorld(simulateWorld)
    const { bot } = configureSimulate({ world })
    const reported: string[] = []
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const testBot = yield* createTestBot({
                    ...bot,
                    world,
                    onError: (report) => Effect.sync(() => void reported.push(report.describe())),
                })
                yield* testBot.ready()

                // The owner always has access. Use two ordinary members to exercise the channel overrides
                const replies = yield* testBot.say("!ticket", { persona: "member" })
                assert.deepEqual(testBot.failures(), [])
                assert.deepEqual(reported, [])
                assert.equal(replies.length, 2)
                const channelId = replies[0]!.channel_id
                const channel = world.channels.get(channelId)
                const { member, moderator, outsider } = world.personas
                assert.equal(channel?.name, `ticket-${member.user.id}`)
                assert.equal(channel?.parent_id, "100")
                assert.equal(replies[1]?.channel_id, world.channel.id)
                assert.equal(replies[1]?.content, `Ticket opened: <#${channelId}>`)

                const access = Permissions.ViewChannel | Permissions.SendMessages | Permissions.ReadMessageHistory
                // A public allow or a grant to another role must fail even if our outsider lacks that role
                assert.deepEqual(channel?.permission_overwrites, [
                    { id: world.guild.id, type: 0, allow: "0", deny: String(Permissions.ViewChannel) },
                    { id: moderator.member?.roles[0], type: 0, allow: String(access), deny: "0" },
                    { id: member.user.id, type: 1, allow: String(access), deny: "0" },
                    { id: world.botUser.id, type: 1, allow: String(access), deny: "0" },
                ])
                for (const userId of [member.user.id, moderator.user.id, world.botUser.id, outsider!.user.id]) {
                    const bits = yield* testBot.client.permissions.fetch({ guildId: world.guild.id, channelId, userId })
                    if (userId === outsider!.user.id)
                        assert.equal(bits & Permissions.ViewChannel, 0n, "Another member can see the ticket")
                    else assert.equal(bits & access, access)
                }

                // A ticket name outside the category or another channel inside it must never be enough to delete it
                for (const other of [
                    world.fixtures.channel({ id: world.fixtures.nextId(), name: "ticket-123" }),
                    world.fixtures.channel({ id: world.fixtures.nextId(), name: "staff", parent_id: "100" }),
                ]) {
                    world.channels.set(other.id, other)
                    const refused = yield* testBot.say("!close", {
                        persona: "moderator",
                        message: { channel_id: other.id },
                    })
                    assert.deepEqual(
                        refused.map((message) => message.content),
                        ["Send !close inside a ticket channel"],
                    )
                    assert.equal(world.channels.has(other.id), true)
                }
                yield* testBot.say("!close", { persona: "moderator", message: { channel_id: channelId } })
                assert.deepEqual(testBot.failures(), [])
                assert.deepEqual(reported, [])
                assert.equal(world.channels.has(channelId), false)
                assert.equal(world.channels.has(world.channel.id), true)
                assert.deepEqual(
                    testBot
                        .requests()
                        .filter((request) => request.method === "DELETE")
                        .map((request) => request.path),
                    [`/channels/${channelId}`],
                )
            }),
        ),
    )
})

test("!ticket points to a ticket that is already open", async () => {
    const world = createTestWorld(simulateWorld)
    const { bot } = configureSimulate({ world })
    const open = world.fixtures.channel({
        id: world.fixtures.nextId(),
        name: `ticket-${world.personas.member.user.id}`,
        parent_id: "100",
    })
    world.channels.set(open.id, open)
    const reported: string[] = []
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const testBot = yield* createTestBot({
                    ...bot,
                    world,
                    onError: (report) => Effect.sync(() => void reported.push(report.describe())),
                })
                yield* testBot.ready()

                const replies = yield* testBot.say("!ticket", { persona: "member" })
                assert.deepEqual(testBot.failures(), [])
                assert.deepEqual(reported, [])
                assert.equal(
                    testBot
                        .requests()
                        .some(
                            (request) =>
                                request.method === "POST" && request.path === `/guilds/${world.guild.id}/channels`,
                        ),
                    false,
                )
                assert.deepEqual(
                    replies.map((message) => message.content),
                    [`A ticket is already open: <#${open.id}>`],
                )
            }),
        ),
    )
})
