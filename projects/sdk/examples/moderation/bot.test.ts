import assert from "node:assert/strict"
import { test } from "node:test"
import { createTestBot, createTestWorld, type TestBot, type TestWorld } from "@neontechspace/fluxerly/testing"
import { bot, simulateWorld } from "./bot.ts"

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

test("!kick removes the member with the reason and confirms", async (t) => {
    // The example logs failures through onError, so the test collects them to check that nothing failed
    const reported: string[] = []
    const world = createTestWorld(simulateWorld)
    const testBot = createTestBot({ ...bot, world, onError: (report) => void reported.push(report.describe()) })
    t.after(() => testBot.shutdown())

    await testBot.ready()
    const target = world.personas.member.user.id

    // The seeded moderator persona holds KickMembers and outranks regular members, as does the bot
    const replies = await testBot.say(`!kick <@${target}> spam`, { persona: "moderator" })
    assert.deepEqual(testBot.failures(), [])
    assert.equal(world.members.has(target), false)
    assert.deepEqual(reported, [])
    const [kick] = kicks(testBot)
    assert.equal(kick?.path, `/guilds/${world.guild.id}/members/${target}`)
    assert.equal(kick?.headers["x-audit-log-reason"], "spam")
    assert.deepEqual(
        replies.map((message) => message.content),
        [`Kicked <@${target}>`],
    )
})

test("!kick needs the KickMembers permission", async (t) => {
    const reported: string[] = []
    const world = createTestWorld(simulateWorld)
    const testBot = createTestBot({ ...bot, world, onError: (report) => void reported.push(report.describe()) })
    t.after(() => testBot.shutdown())

    await testBot.ready()
    const target = addRankedMember(world, "Guests", 0)

    // The seeded member persona has no moderation permissions, so the permission guard stops the command
    await testBot.say(`!kick <@${target}>`, { persona: "member" })
    assert.deepEqual(testBot.failures(), [])
    assert.deepEqual(reported, [])
    assert.deepEqual(kicks(testBot), [])
})

test("!kick refuses a member who ranks at or above the moderator", async (t) => {
    const reported: string[] = []
    const world = createTestWorld(simulateWorld)
    // Raise the Bot role above SeniorMod so only the moderator (position 2) is outranked
    const botRoleId = world.botMember.roles[0]!
    world.roles.set(botRoleId, { ...world.roles.get(botRoleId)!, position: 10 })
    const seniorMod = addRankedMember(world, "SeniorMod", 5)
    const testBot = createTestBot({ ...bot, world, onError: (report) => void reported.push(report.describe()) })
    t.after(() => testBot.shutdown())

    await testBot.ready()

    const replies = await testBot.say(`!kick <@${seniorMod}>`, { persona: "moderator" })
    assert.deepEqual(testBot.failures(), [])
    assert.deepEqual(reported, [])
    assert.deepEqual(kicks(testBot), [])
    assert.deepEqual(
        replies.map((message) => message.content),
        ["That member ranks at or above the invoking member"],
    )
})

test("!kick refuses a member who ranks at or above the bot", async (t) => {
    const reported: string[] = []
    const world = createTestWorld(simulateWorld)
    // The community owner outranks everyone, while the seeded Bot role at position 3 ranks below Admins at position 20
    const admin = addRankedMember(world, "Admins", 20)
    const testBot = createTestBot({ ...bot, world, onError: (report) => void reported.push(report.describe()) })
    t.after(() => testBot.shutdown())

    await testBot.ready()

    const replies = await testBot.say(`!kick <@${admin}>`, { persona: "owner" })
    assert.deepEqual(testBot.failures(), [])
    assert.deepEqual(reported, [])
    assert.deepEqual(kicks(testBot), [])
    assert.deepEqual(
        replies.map((message) => message.content),
        ["That member ranks at or above the bot"],
    )
})

test("!ban blocks the member and confirms", async (t) => {
    const reported: string[] = []
    const world = createTestWorld(simulateWorld)
    const target = world.personas.member.user.id

    const testBot = createTestBot({ ...bot, world, onError: (report) => void reported.push(report.describe()) })
    t.after(() => testBot.shutdown())
    await testBot.ready()
    const replies = await testBot.say(`!ban <@${target}> spam`, { persona: "moderator" })
    assert.deepEqual(testBot.failures(), [])
    assert.deepEqual(reported, [])
    assert.equal(world.bans.has(target), true)
    assert.equal(replies[0]?.content, `Banned <@${target}>`)
})
