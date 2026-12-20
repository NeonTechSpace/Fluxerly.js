import assert from "node:assert/strict"
import { test } from "node:test"
import { channelLabel, channelView, describeWorldChanges } from "../src/lib/playground-world.ts"
import type { SandboxWorld } from "../src/playground-runtime/protocol.ts"

const lobby = {
    id: "1",
    name: "general",
    viewers: ["member", "moderator", "outsider"],
    writers: ["member", "moderator", "outsider"],
} as const
const ticket = {
    id: "2",
    name: "ticket-123",
    viewers: ["member", "moderator"],
    writers: ["moderator"],
    reactors: ["member"],
} as const
const world: SandboxWorld = {
    guildId: "9",
    channelId: lobby.id,
    dmChannelId: "3",
    members: [{ id: "123", persona: "member", name: "Ada", roles: [] }],
    channels: [lobby, ticket],
    roles: [{ id: "45", name: "Notifications" }],
    bans: [],
    botPermissions: [],
    clockAvailable: true,
    clockMs: 0,
}

test("private room selection survives persona changes, isolates direct messages and falls back on deletion", () => {
    assert.deepEqual(channelView(world, ticket.id, "outsider"), {
        id: ticket.id,
        readable: false,
        writable: false,
        canReact: false,
    })
    assert.deepEqual(channelView(world, ticket.id, "member"), {
        id: ticket.id,
        readable: true,
        writable: false,
        canReact: true,
    })
    assert.deepEqual(channelView(world, ticket.id, "moderator"), {
        id: ticket.id,
        readable: true,
        writable: true,
        canReact: false,
    })
    assert.equal(channelView(world, ticket.id, "dm").id, world.dmChannelId)
    assert.equal(channelView({ ...world, channels: [lobby] }, ticket.id, "member").id, lobby.id)
    assert.equal(channelView(world, world.dmChannelId, "member").id, lobby.id)
    assert.equal(channelView({ ...world, channels: [] }, ticket.id, "member").writable, false)
})

test("announcements reflect actual changes even when a command does not reply", () => {
    const updated = {
        ...world,
        channels: [lobby],
        members: world.members.map((member) => ({ ...member, roles: ["45"] })),
    }
    const label = channelLabel(world, ticket.name)
    assert.ok(label.includes("member"))
    assert.equal(channelLabel(world, "ticket-unknown"), "ticket-unknown")
    assert.equal(ticket.name, "ticket-123")
    for (const changes of [describeWorldChanges(world, updated), describeWorldChanges(updated, world)]) {
        assert.equal(changes.length, 2)
        assert.ok(changes.some((change) => change.includes(label)))
        assert.ok(changes.some((change) => change.includes("Notifications")))
    }
    assert.deepEqual(describeWorldChanges(updated, updated), [])
    assert.deepEqual(describeWorldChanges(world, { ...updated, guildId: "another" }), [])
    const kicked = { ...updated, members: [] }
    assert.notDeepEqual(
        describeWorldChanges(updated, kicked),
        describeWorldChanges(updated, { ...kicked, bans: ["123"] }),
    )
})
