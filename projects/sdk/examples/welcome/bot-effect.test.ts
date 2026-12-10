import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect } from "effect"
import { createTestBot, createTestWorld, type TestWorld } from "@neontechspace/fluxerly/effect/testing"
import { bot } from "./bot-effect.ts"

const starterRoleId = "100"

// The example logs failures through onError, so a test bot collects them instead, to check that nothing failed
const createReportingBot = (world: TestWorld, reported: string[]) =>
    createTestBot({ ...bot, world, onError: (report) => Effect.sync(() => void reported.push(report.describe())) })

test("a new member is welcomed with a mention and receives the starter role", async () => {
    const reported: string[] = []
    const world = createTestWorld()
    process.env.WELCOME_CHANNEL_ID = world.channel.id
    process.env.WELCOME_ROLE_ID = starterRoleId
    // Effect.scoped shuts the test bot down once the conversation ends
    const { newcomer, sent, failures } = await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const testBot = yield* createReportingBot(world, reported)
                testBot.rest.respond("PUT /guilds/:guild/members/:user/roles/:role", {})
                yield* testBot.ready()
                const newcomer = world.fixtures.user({ id: world.fixtures.nextId(), username: "newcomer" })
                yield* testBot.emit("GUILD_MEMBER_ADD", world.fixtures.member({ user: newcomer }))
                yield* testBot.idle()
                const sent = testBot.requests().filter((request) => request.method !== "GET")
                return { newcomer, sent, failures: testBot.failures() }
            }),
        ),
    )

    assert.deepEqual(failures, [])
    assert.deepEqual(reported, [])
    const [welcome, grant] = sent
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
    const { sent, failures } = await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const testBot = yield* createReportingBot(world, reported)
                yield* testBot.ready()
                const joiningBot = world.fixtures.user({ id: world.fixtures.nextId(), bot: true })
                yield* testBot.emit("GUILD_MEMBER_ADD", world.fixtures.member({ user: joiningBot }))
                yield* testBot.emit("GUILD_MEMBER_ADD", world.fixtures.member({ guild_id: world.fixtures.nextId() }))
                yield* testBot.idle()
                const sent = testBot.requests().filter((request) => request.method !== "GET")
                return { sent, failures: testBot.failures() }
            }),
        ),
    )

    assert.deepEqual(failures, [])
    assert.deepEqual(reported, [])
    assert.deepEqual(sent, [])
})
