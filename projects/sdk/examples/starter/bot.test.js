import assert from "node:assert/strict"
import { test } from "node:test"
import { createTestBot } from "@neontechspace/fluxerly/testing"
import { bot, simulateWorld } from "./bot.js"

// createTestBot runs the bot against an in-memory Fluxer, so no token or network is needed
test("the bot answers !ping with Pong! and ignores other messages", async (t) => {
    const testBot = createTestBot({ ...bot, world: simulateWorld })
    t.after(() => testBot.shutdown())
    await testBot.ready()

    // The say method sends a message as a user and returns the messages the bot sent in response
    const replies = await testBot.say("!ping")
    assert.deepEqual(testBot.failures(), [])
    assert.deepEqual(
        replies.map((message) => message.content),
        ["Pong!"],
    )
    assert.deepEqual(await testBot.say("hello"), [])
})
