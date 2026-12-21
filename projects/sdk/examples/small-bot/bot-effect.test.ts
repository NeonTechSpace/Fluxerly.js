import assert from "node:assert/strict"
import { test } from "node:test"
import * as Effect from "effect/Effect"
import { TestClock } from "effect/testing"
import { createTestBot, createTestWorld } from "@neontechspace/fluxerly/effect/testing"
import { configureSimulate, simulateWorld } from "./bot-effect.ts"

// Run the same offline setup as the simulator and collect failures that the bot usually logs
function createReportingBot(reported: string[], world = createTestWorld(simulateWorld)) {
    const { bot } = configureSimulate({ world })
    return createTestBot({
        ...bot,
        world,
        onError: (report) => Effect.sync(() => void reported.push(report.describe())),
    })
}

test("!ping and !greet reply", async () => {
    const reported: string[] = []
    // Effect.scoped shuts the test bot down once the conversation ends
    const { ping, greet, failures } = await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const testBot = yield* createReportingBot(reported)
                yield* testBot.ready()
                const ping = yield* testBot.say("!ping")
                const greet = yield* testBot.say("!greet Ada Lovelace")
                return { ping, greet, failures: testBot.failures() }
            }),
        ),
    )

    assert.deepEqual(failures, [])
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

test("!greet waits for its five-second cooldown", async () => {
    const reported: string[] = []
    // TestClock moves only when the test adjusts it, so the cooldown ends without waiting five seconds
    const { early, later, failures } = await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const testBot = yield* createReportingBot(reported)
                yield* testBot.ready()
                yield* testBot.say("!greet Ada")
                // The second greeting comes during the cooldown, so the bot answers with the cooldown instead
                const early = yield* testBot.say("!greet Grace")
                yield* TestClock.adjust("5 seconds")
                const later = yield* testBot.say("!greet Grace")
                return { early, later, failures: testBot.failures() }
            }),
        ).pipe(Effect.provide(TestClock.layer())),
    )

    assert.deepEqual(failures, [])
    assert.deepEqual(reported, [])
    assert.equal(early.length, 1)
    assert.notEqual(early[0]?.content, "Hello, Grace!")
    assert.deepEqual(
        later.map((message) => message.content),
        ["Hello, Grace!"],
    )
})

test("!announce posts a card for moderators and denies ordinary members", async () => {
    const reported: string[] = []
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const testBot = yield* createReportingBot(reported)
                yield* testBot.ready()
                const denied = yield* testBot.say("!announce The server moves on Friday", { persona: "member" })
                const allowed = yield* testBot.say("!announce The server moves on Friday", { persona: "moderator" })
                assert.deepEqual(testBot.failures(), [])
                assert.deepEqual(reported, [])
                assert.ok(denied.every((message) => message.embeds.length === 0))
                assert.partialDeepStrictEqual(allowed[0]?.embeds[0], {
                    title: "Announcement",
                    description: "The server moves on Friday",
                })
            }),
        ),
    )
})

test("a new member receives a welcome in the simulated channel", async () => {
    const world = createTestWorld(simulateWorld)
    const reported: string[] = []
    const newcomer = world.personas.member
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const testBot = yield* createReportingBot(reported, world)
                yield* testBot.ready()
                yield* testBot.emit("GUILD_MEMBER_ADD", newcomer.member!)
                yield* testBot.idle()
                assert.deepEqual(testBot.failures(), [])
            }),
        ),
    )
    assert.deepEqual(reported, [])
    const [welcome] = world.messages.values()
    assert.equal(welcome?.channel_id, world.channel.id)
    assert.equal(welcome?.content, `Welcome, <@${newcomer.user.id}>!`)
})
