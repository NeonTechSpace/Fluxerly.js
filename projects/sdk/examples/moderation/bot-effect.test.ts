import assert from "node:assert/strict"
import { test } from "node:test"
import * as Effect from "effect/Effect"
import { createTestBot, createTestWorld, type TestBot, type TestWorld } from "@neontechspace/fluxerly/effect/testing"
import { bot, simulateWorld } from "./bot-effect.ts"

// The example logs failures through onError, so a test bot collects them instead, to check that nothing failed
const createReportingBot = (world: TestWorld, reported: string[]) =>
    createTestBot({ ...bot, world, onError: (report) => Effect.sync(() => void reported.push(report.describe())) })

const kicks = (testBot: TestBot) => testBot.requests().filter((request) => request.method === "DELETE")

// Seed one extra role and member inside the test world to test role-hierarchy boundaries
function addRankedMember(world: TestWorld, roleName: string, position: number) {
    const role = world.fixtures.role({ name: roleName, position })
    const user = world.fixtures.user({ id: world.fixtures.nextId(), username: roleName.toLowerCase() })
    world.roles.set(role.id, role)
    world.users.set(user.id, user)
    world.members.set(user.id, world.fixtures.member({ guild_id: world.guild.id, user, roles: [role.id] }))
    return user.id
}

test("!kick removes the member with the reason and confirms", async () => {
    const reported: string[] = []
    const world = createTestWorld(simulateWorld)
    const target = world.personas.member.user.id
    // Effect.scoped shuts the test bot down once the conversation ends
    const { replies, kicked, failures } = await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const testBot = yield* createReportingBot(world, reported)

                yield* testBot.ready()
                // The seeded moderator persona holds KickMembers and outranks regular members, as does the bot
                const replies = yield* testBot.say(`!kick <@${target}> spam`, { persona: "moderator" })
                return { replies, kicked: kicks(testBot), failures: testBot.failures() }
            }),
        ),
    )

    assert.deepEqual(failures, [])
    assert.equal(world.members.has(target), false)
    assert.deepEqual(reported, [])
    assert.equal(kicked[0]?.path, `/guilds/${world.guild.id}/members/${target}`)
    assert.equal(kicked[0]?.headers["x-audit-log-reason"], "spam")
    assert.deepEqual(
        replies.map((message) => message.content),
        [`Kicked <@${target}>`],
    )
})

test("!kick needs the KickMembers permission", async () => {
    const reported: string[] = []
    const world = createTestWorld(simulateWorld)
    const target = addRankedMember(world, "Guests", 0)
    const { kicked, failures } = await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const testBot = yield* createReportingBot(world, reported)

                yield* testBot.ready()
                // The seeded member persona has no moderation permissions, so the permission guard stops the command
                yield* testBot.say(`!kick <@${target}>`, { persona: "member" })
                return { kicked: kicks(testBot), failures: testBot.failures() }
            }),
        ),
    )

    assert.deepEqual(failures, [])
    assert.deepEqual(reported, [])
    assert.deepEqual(kicked, [])
})

test("!kick refuses a member who ranks at or above the moderator", async () => {
    const reported: string[] = []
    const world = createTestWorld(simulateWorld)
    // Raise the Bot role above SeniorMod so only the moderator (position 2) is outranked
    const botRoleId = world.botMember.roles[0]!
    world.roles.set(botRoleId, { ...world.roles.get(botRoleId)!, position: 10 })
    const seniorMod = addRankedMember(world, "SeniorMod", 5)
    const { replies, kicked, failures } = await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const testBot = yield* createReportingBot(world, reported)

                yield* testBot.ready()
                const replies = yield* testBot.say(`!kick <@${seniorMod}>`, { persona: "moderator" })
                return { replies, kicked: kicks(testBot), failures: testBot.failures() }
            }),
        ),
    )

    assert.deepEqual(failures, [])
    assert.deepEqual(reported, [])
    assert.deepEqual(kicked, [])
    assert.deepEqual(
        replies.map((message) => message.content),
        ["That member ranks at or above the invoking member"],
    )
})

test("!kick refuses a member who ranks at or above the bot", async () => {
    const reported: string[] = []
    const world = createTestWorld(simulateWorld)
    // The community owner outranks everyone, while the seeded Bot role at position 3 ranks below Admins at position 20
    const admin = addRankedMember(world, "Admins", 20)
    const { replies, kicked, failures } = await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const testBot = yield* createReportingBot(world, reported)

                yield* testBot.ready()
                const replies = yield* testBot.say(`!kick <@${admin}>`, { persona: "owner" })
                return { replies, kicked: kicks(testBot), failures: testBot.failures() }
            }),
        ),
    )

    assert.deepEqual(failures, [])
    assert.deepEqual(reported, [])
    assert.deepEqual(kicked, [])
    assert.deepEqual(
        replies.map((message) => message.content),
        ["That member ranks at or above the bot"],
    )
})

test("!ban blocks the member and confirms", async () => {
    const reported: string[] = []
    const world = createTestWorld(simulateWorld)
    const target = world.personas.member.user.id
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const testBot = yield* createReportingBot(world, reported)
                yield* testBot.ready()
                const replies = yield* testBot.say(`!ban <@${target}> spam`, { persona: "moderator" })
                assert.deepEqual(testBot.failures(), [])
                assert.deepEqual(reported, [])
                assert.equal(world.bans.has(target), true)
                assert.equal(replies[0]?.content, `Banned <@${target}>`)
            }),
        ),
    )
})
