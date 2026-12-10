import assert from "node:assert/strict"
import { test } from "node:test"
import { createTestBot, createTestWorld } from "@neontechspace/fluxerly/testing"
import { bot } from "./bot.ts"

const starterRoleId = "100"

test("a new member is welcomed with a mention and receives the starter role", async () => {
    // The example logs failures through onError, so the test collects them to check that nothing failed
    const reported: string[] = []
    const world = createTestWorld()
    process.env.WELCOME_CHANNEL_ID = world.channel.id
    process.env.WELCOME_ROLE_ID = starterRoleId
    await using testBot = createTestBot({ ...bot, world, onError: (report) => void reported.push(report.describe()) })
    testBot.rest.respond("PUT /guilds/:guild/members/:user/roles/:role", {})
    await testBot.ready()
    const newcomer = world.fixtures.user({ id: world.fixtures.nextId(), username: "newcomer" })

    testBot.emit("GUILD_MEMBER_ADD", world.fixtures.member({ user: newcomer }))
    await testBot.idle()
    // Checked first, because a failed assertion and a failed cleanup together can hide the reason behind SuppressedError
    assert.deepEqual(testBot.failures(), [])
    assert.deepEqual(reported, [])
    const [welcome, grant] = testBot.requests().filter((request) => request.method !== "GET")
    assert.equal(welcome?.path, `/channels/${world.channel.id}/messages`)
    // Request bodies are JSON in Fluxer's wire shape
    const message = welcome?.body as { content: string; allowed_mentions: { users: string[] } }
    assert.equal(message.content, `Welcome, <@${newcomer.id}>!`)
    // Only the new member is notified
    assert.deepEqual(message.allowed_mentions.users, [newcomer.id])
    assert.equal(grant?.path, `/guilds/${world.guild.id}/members/${newcomer.id}/roles/${starterRoleId}`)
})

test("joining bots and joins in other communities get no welcome", async () => {
    const reported: string[] = []
    const world = createTestWorld()
    process.env.WELCOME_CHANNEL_ID = world.channel.id
    process.env.WELCOME_ROLE_ID = starterRoleId
    await using testBot = createTestBot({ ...bot, world, onError: (report) => void reported.push(report.describe()) })
    await testBot.ready()

    const joiningBot = world.fixtures.user({ id: world.fixtures.nextId(), bot: true })
    testBot.emit("GUILD_MEMBER_ADD", world.fixtures.member({ user: joiningBot }))
    testBot.emit("GUILD_MEMBER_ADD", world.fixtures.member({ guild_id: world.fixtures.nextId() }))
    await testBot.idle()
    assert.deepEqual(testBot.failures(), [])
    assert.deepEqual(reported, [])
    assert.deepEqual(
        testBot.requests().filter((request) => request.method !== "GET"),
        [],
    )
})
