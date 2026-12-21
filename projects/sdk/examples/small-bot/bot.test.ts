import assert from "node:assert/strict"
import { test } from "node:test"
import { createTestBot, createTestWorld } from "@neontechspace/fluxerly/testing"
import { configureSimulate, simulateWorld } from "./bot.ts"

// Run the same offline setup as the simulator and collect failures that the bot usually logs
function createReportingBot(reported: string[], world = createTestWorld(simulateWorld)) {
    const { bot } = configureSimulate({ world })
    return createTestBot({
        ...bot,
        world,
        clock: "manual",
        onError: (report) => void reported.push(report.describe()),
    })
}

test("!ping and !greet reply", async (t) => {
    const reported: string[] = []
    const testBot = createReportingBot(reported)
    t.after(() => testBot.shutdown())
    await testBot.ready()

    const ping = await testBot.say("!ping")
    const greet = await testBot.say("!greet Ada Lovelace")
    assert.deepEqual(testBot.failures(), [])
    assert.deepEqual(reported, [])
    assert.deepEqual(
        ping.map((message) => message.content),
        ["Pong!"],
    )
    // The name argument takes the rest of the message
    assert.deepEqual(
        greet.map((message) => message.content),
        ["Hello, Ada Lovelace!"],
    )
})

test("!greet waits for its five-second cooldown", async (t) => {
    const reported: string[] = []
    // The manual clock moves only when the test advances it, so the cooldown ends without waiting five seconds
    const testBot = createReportingBot(reported)
    t.after(() => testBot.shutdown())
    await testBot.ready()

    await testBot.say("!greet Ada")
    // The second greeting comes during the cooldown, so the bot answers with the cooldown instead
    const early = await testBot.say("!greet Grace")
    await testBot.advance(5_000)
    const later = await testBot.say("!greet Grace")
    assert.deepEqual(testBot.failures(), [])
    assert.deepEqual(reported, [])
    assert.equal(early.length, 1)
    assert.notEqual(early[0]?.content, "Hello, Grace!")
    assert.deepEqual(
        later.map((message) => message.content),
        ["Hello, Grace!"],
    )
})

test("!announce posts a card for moderators and denies ordinary members", async (t) => {
    const reported: string[] = []

    const testBot = createReportingBot(reported)
    t.after(() => testBot.shutdown())
    await testBot.ready()
    const denied = await testBot.say("!announce The server moves on Friday", { persona: "member" })
    const allowed = await testBot.say("!announce The server moves on Friday", { persona: "moderator" })
    assert.deepEqual(testBot.failures(), [])
    assert.deepEqual(reported, [])
    assert.ok(denied.every((message) => message.embeds.length === 0))
    assert.partialDeepStrictEqual(allowed[0]?.embeds[0], {
        title: "Announcement",
        description: "The server moves on Friday",
    })
})

test("a new member receives a welcome in the simulated channel", async (t) => {
    const world = createTestWorld(simulateWorld)
    const reported: string[] = []
    const newcomer = world.personas.member
    const testBot = createReportingBot(reported, world)
    t.after(() => testBot.shutdown())
    await testBot.ready()
    testBot.emit("GUILD_MEMBER_ADD", newcomer.member!)
    await testBot.idle()
    assert.deepEqual(testBot.failures(), [])
    assert.deepEqual(reported, [])
    const [welcome] = world.messages.values()
    assert.equal(welcome?.channel_id, world.channel.id)
    assert.equal(welcome?.content, `Welcome, <@${newcomer.user.id}>!`)
})
