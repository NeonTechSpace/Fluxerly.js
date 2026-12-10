import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect } from "effect"
import { Permissions } from "@neontechspace/fluxerly/effect"
import { createTestBot, createTestWorld, type TestBot, type TestWorld } from "@neontechspace/fluxerly/effect/testing"
import { bot } from "./bot-effect.ts"

// Setup reads the category and the staff role from these variables
const categoryId = "100"
const staffRoleId = "200"
process.env.TICKET_CATEGORY_ID = categoryId
process.env.TICKET_STAFF_ROLE_ID = staffRoleId

// The example logs failures through onError, so a test bot collects them instead, to check that nothing failed
const createReportingBot = (world: TestWorld, reported: string[]) =>
    createTestBot({ ...bot, world, onError: (report) => Effect.sync(() => void reported.push(report.describe())) })

// The seeded world already answers channel reads, so only channel creation needs a responder
function answerChannelCreate(testBot: TestBot) {
    const { fixtures, rest } = testBot
    return rest.respond(`POST /guilds/${fixtures.ids.guild}/channels`, (request) => ({
        body: fixtures.channel({ ...(request.body as object), id: fixtures.nextId() }),
    }))
}

test("!ticket opens a channel that only the member, the staff and the bot can see", async () => {
    const reported: string[] = []
    const world = createTestWorld()
    // Effect.scoped shuts the test bot down once the conversation ends
    const { replies, requests, failures } = await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const testBot = yield* createReportingBot(world, reported)
                const created = answerChannelCreate(testBot)
                yield* testBot.ready()
                const replies = yield* testBot.say("!ticket")
                return {
                    replies,
                    requests: created.requests(),
                    failures: testBot.failures(),
                }
            }),
        ),
    )

    assert.deepEqual(failures, [])
    assert.deepEqual(reported, [])
    const { ids } = world.fixtures
    // Request bodies are JSON in Fluxer's wire shape, where overwrite type 0 is a role and 1 a member
    const channel = requests[0]?.body as { name: string; parent_id: string; permission_overwrites: unknown[] }
    assert.equal(channel.name, `ticket-${ids.user}`)
    assert.equal(channel.parent_id, categoryId)
    // The everyone role, whose ID is the community's, may not view the channel. The staff, the member and the bot may
    const access = String(Permissions.ViewChannel | Permissions.SendMessages | Permissions.ReadMessageHistory)
    assert.deepEqual(channel.permission_overwrites, [
        { id: ids.guild, type: 0, allow: "0", deny: String(Permissions.ViewChannel) },
        { id: staffRoleId, type: 0, allow: access, deny: "0" },
        { id: ids.user, type: 1, allow: access, deny: "0" },
        { id: ids.bot, type: 1, allow: access, deny: "0" },
    ])
    // The bot greets the member in the new channel, then replies where the member asked
    assert.equal(replies.length, 2)
    assert.match(replies[1]?.content ?? "", /^Ticket opened: <#\d+>$/)
})

test("!ticket points to a ticket that is already open", async () => {
    const reported: string[] = []
    const world = createTestWorld()
    const open = world.fixtures.channel({
        id: world.fixtures.nextId(),
        name: `ticket-${world.fixtures.ids.user}`,
        parent_id: categoryId,
    })
    world.channels.set(open.id, open)
    const { replies, requests, failures } = await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const testBot = yield* createReportingBot(world, reported)
                const created = answerChannelCreate(testBot)
                yield* testBot.ready()
                const replies = yield* testBot.say("!ticket")
                return { replies, requests: created.requests(), failures: testBot.failures() }
            }),
        ),
    )

    assert.deepEqual(failures, [])
    assert.deepEqual(reported, [])
    assert.deepEqual(requests, [])
    assert.deepEqual(
        replies.map((message) => message.content),
        [`A ticket is already open: <#${open.id}>`],
    )
})

test("!close deletes only ticket channels", async () => {
    const reported: string[] = []
    const world = createTestWorld()
    const ticket = world.fixtures.channel({
        id: world.fixtures.nextId(),
        name: `ticket-${world.fixtures.ids.user}`,
        parent_id: categoryId,
    })
    world.channels.set(ticket.id, ticket)
    const { refused, deleted, failures } = await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const testBot = yield* createReportingBot(world, reported)
                testBot.rest.respond(`DELETE /channels/${ticket.id}`, {})
                yield* testBot.ready()
                // The default channel is not in the ticket category, so it stays
                const refused = yield* testBot.say("!close")
                yield* testBot.say("!close", { message: { channel_id: ticket.id } })
                const deleted = testBot
                    .requests()
                    .filter((request) => request.method === "DELETE")
                    .map((request) => request.path)
                return { refused, deleted, failures: testBot.failures() }
            }),
        ),
    )

    assert.deepEqual(failures, [])
    assert.deepEqual(reported, [])
    assert.deepEqual(
        refused.map((message) => message.content),
        ["Send !close inside a ticket channel"],
    )
    assert.deepEqual(deleted, [`/channels/${ticket.id}`])
})
