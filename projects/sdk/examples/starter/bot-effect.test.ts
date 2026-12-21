import assert from "node:assert/strict"
import { test } from "node:test"
import * as Effect from "effect/Effect"
import { createTestBot } from "@neontechspace/fluxerly/effect/testing"
import { bot, simulateWorld } from "./bot-effect.ts"

// createTestBot runs the bot against an in-memory Fluxer, so no token or network is needed
test("the bot answers !ping with Pong! and ignores other messages", async () => {
    // Effect.scoped shuts the test bot down once the conversation ends
    const { ping, hello } = await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const testBot = yield* createTestBot({ ...bot, world: simulateWorld })
                yield* testBot.ready()
                // The say method sends a message as a user and returns the messages the bot sent in response
                return { ping: yield* testBot.say("!ping"), hello: yield* testBot.say("hello") }
            }),
        ),
    )

    assert.deepEqual(
        ping.map((message) => message.content),
        ["Pong!"],
    )
    assert.deepEqual(hello, [])
})
