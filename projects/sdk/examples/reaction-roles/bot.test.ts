import assert from "node:assert/strict"
import { test } from "node:test"
import { createTestWorld, createTestBot, type TestBot } from "@neontechspace/fluxerly/testing"
import { simulateWorld, configureSimulate } from "./bot.ts"

// The role message and opt-in role come from the offline setup in configureSimulate
const messageId = "100"
const roleId = "101"

function createReportingBot(reported: string[], world = createTestWorld(simulateWorld)) {
    const { bot } = configureSimulate({ world })
    return createTestBot({ ...bot, world, onError: (report) => void reported.push(report.describe()) })
}

// A reaction event as Fluxer sends it, by default the default author's ✅ on the role message
function reaction(testBot: TestBot, overrides: { userId?: string; emoji?: string } = {}) {
    const { guild, channel, user } = testBot.fixtures.ids
    return {
        guild_id: guild,
        channel_id: channel,
        message_id: messageId,
        user_id: overrides.userId ?? user,
        emoji: { name: overrides.emoji ?? "✅" },
    }
}

const roleChanges = (testBot: TestBot) =>
    testBot
        .requests()
        .filter((request) => request.path.includes("/roles/"))
        .map((request) => `${request.method} ${request.path}`)

test("reacting grants the role and removing the reaction takes it back", async (t) => {
    const world = createTestWorld(simulateWorld)
    const userId = world.personas.member.user.id
    const reported: string[] = []

    const testBot = createReportingBot(reported, world)
    t.after(() => testBot.shutdown())
    await testBot.ready()
    assert.ok(world.reactions(messageId).some((entry) => entry.byBot && entry.emoji === "✅"))
    await testBot.react(messageId, "✅", { persona: "member" })
    assert.equal(world.members.get(userId)?.roles.includes(roleId), true)
    await testBot.react(messageId, "✅", { persona: "member", action: "remove" })
    assert.equal(world.members.get(userId)?.roles.includes(roleId), false)
    assert.deepEqual(testBot.failures(), [])
    assert.deepEqual(reported, [])
    const member = `/guilds/${world.guild.id}/members/${userId}/roles/${roleId}`
    assert.deepEqual(roleChanges(testBot), [`PUT ${member}`, `DELETE ${member}`])
})

test("other emoji and the bot's own reaction change no role", async (t) => {
    const reported: string[] = []
    const testBot = createReportingBot(reported)
    t.after(() => testBot.shutdown())
    await testBot.ready()

    testBot.emit("MESSAGE_REACTION_ADD", reaction(testBot, { emoji: "🎉" }))
    testBot.emit("MESSAGE_REACTION_ADD", reaction(testBot, { userId: testBot.fixtures.ids.bot }))
    await testBot.idle()
    assert.deepEqual(testBot.failures(), [])
    assert.deepEqual(reported, [])
    assert.deepEqual(roleChanges(testBot), [])
})

// A response the test sends only once it calls release, so a request stays in flight meanwhile
function held() {
    let release!: () => void
    let arrive!: () => void
    const released = new Promise<void>((done) => (release = done))
    const arrived = new Promise<void>((done) => (arrive = done))
    return { release, arrived, answer: () => (arrive(), released.then(() => ({}))) }
}

// The client works on setImmediate, so these turns let it hand an event to its handler and send what that handler
// sends. No clock is involved, and correct code passes however few turns run
async function turns(count = 50) {
    for (let turn = 0; turn < count; turn++) await new Promise((done) => setImmediate(done))
}

test("a member who takes the reaction back while their add waits behind another member's ends without the role", async (t) => {
    const world = createTestWorld(simulateWorld)
    const reported: string[] = []
    const testBot = createReportingBot(reported, world)
    t.after(() => testBot.shutdown())
    await testBot.ready()
    const { guild, user: first } = testBot.fixtures.ids
    const second = world.personas.member.user.id
    const firstAdd = held()
    testBot.rest.respond(`PUT /guilds/${guild}/members/${first}/roles/${roleId}`, firstAdd.answer)

    // The second member's add waits behind the first member's, which Fluxer has not answered yet
    testBot.emit("MESSAGE_REACTION_ADD", reaction(testBot))
    testBot.emit("MESSAGE_REACTION_ADD", reaction(testBot, { userId: second }))
    testBot.emit("MESSAGE_REACTION_REMOVE", reaction(testBot, { userId: second }))
    await turns()
    firstAdd.release()
    await testBot.idle()
    assert.deepEqual(testBot.failures(), [])
    assert.deepEqual(reported, [])
    assert.equal(world.members.get(world.personas.member.user.id)?.roles.includes(roleId), false)
    const member = `/guilds/${guild}/members/${second}/roles/${roleId}`
    assert.equal(
        roleChanges(testBot).findLast((change) => change.endsWith(member)),
        `DELETE ${member}`,
    )
})

test("a removal waits for the member's own add in flight to finish", async (t) => {
    const reported: string[] = []
    const testBot = createReportingBot(reported)
    t.after(() => testBot.shutdown())
    await testBot.ready()
    const { guild, user } = testBot.fixtures.ids
    const member = `/guilds/${guild}/members/${user}/roles/${roleId}`
    const add = held()
    let added = false
    let removedEarly = false
    testBot.rest.respond(`PUT ${member}`, () => add.answer().then((response) => ((added = true), response)))
    testBot.rest.respond(`DELETE ${member}`, () => ((removedEarly = !added), {}))

    testBot.emit("MESSAGE_REACTION_ADD", reaction(testBot))
    await add.arrived
    testBot.emit("MESSAGE_REACTION_REMOVE", reaction(testBot))
    await turns()
    add.release()
    await testBot.idle()
    assert.deepEqual(testBot.failures(), [])
    assert.deepEqual(reported, [])
    assert.equal(removedEarly, false)
    assert.deepEqual(roleChanges(testBot), [`PUT ${member}`, `DELETE ${member}`])
})
