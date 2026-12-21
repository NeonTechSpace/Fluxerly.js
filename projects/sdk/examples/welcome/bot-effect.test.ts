import assert from "node:assert/strict"
import { test } from "node:test"
import * as Effect from "effect/Effect"
import { Permissions } from "@neontechspace/fluxerly/effect"
import { createTestBot, createTestWorld } from "@neontechspace/fluxerly/effect/testing"
import { configureSimulate, simulateWorld } from "./bot-effect.ts"

for (const assignRole of [false, true]) {
    const mode = assignRole ? "and assigns the starter role" : "without a role grant"
    test(`a new member receives the welcome card ${mode}`, async () => {
        const world = createTestWorld({
            ...simulateWorld,
            botPermissions: simulateWorld.botPermissions | (assignRole ? Permissions.ManageRoles : 0n),
        })
        const role = world.fixtures.role({ id: "100", name: "Newcomers", position: 1 })
        world.roles.set(role.id, role)
        const { bot } = configureSimulate({ world, starterRoleId: assignRole ? role.id : undefined })
        const reported: string[] = []
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const testBot = yield* createTestBot({
                        ...bot,
                        world,
                        onError: (report) => Effect.sync(() => void reported.push(report.describe())),
                    })
                    yield* testBot.ready()

                    const newcomer = world.personas.member
                    yield* testBot.emit("GUILD_MEMBER_ADD", newcomer.member!)
                    yield* testBot.idle()
                    assert.deepEqual(testBot.failures(), [])
                    assert.deepEqual(reported, [])
                    const sent = testBot.requests().filter((request) => request.method !== "GET")
                    const [welcome, grant] = sent
                    assert.equal(sent.length, assignRole ? 2 : 1)
                    assert.equal(welcome?.path, `/channels/${world.channel.id}/messages`)
                    // Only the new member should be notified
                    const message = welcome?.body as { allowed_mentions: { users: string[] } }
                    assert.deepEqual(message.allowed_mentions.users, [newcomer.user.id])
                    const [card] = world.messages.values()
                    assert.equal(card?.content, `Welcome, <@${newcomer.user.id}>!`)
                    assert.partialDeepStrictEqual(card?.embeds[0], {
                        title: "Welcome!",
                        description: "Read the rules, pick a nickname and say hello",
                    })
                    if (assignRole)
                        assert.equal(
                            grant?.path,
                            `/guilds/${world.guild.id}/members/${newcomer.user.id}/roles/${role.id}`,
                        )
                    assert.equal(world.members.get(newcomer.user.id)?.roles.includes(role.id), assignRole)
                }),
            ),
        )
    })
}

test("joining bots and joins in other communities get no welcome", async () => {
    const world = createTestWorld(simulateWorld)
    const { bot } = configureSimulate({ world })
    const reported: string[] = []
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const testBot = yield* createTestBot({
                    ...bot,
                    world,
                    onError: (report) => Effect.sync(() => void reported.push(report.describe())),
                })
                yield* testBot.ready()

                const joiningBot = world.fixtures.user({ id: world.fixtures.nextId(), bot: true })
                yield* testBot.emit("GUILD_MEMBER_ADD", world.fixtures.member({ user: joiningBot }))
                yield* testBot.emit("GUILD_MEMBER_ADD", world.fixtures.member({ guild_id: world.fixtures.nextId() }))
                yield* testBot.idle()
                assert.deepEqual(testBot.failures(), [])
                assert.deepEqual(reported, [])
                assert.deepEqual(
                    testBot.requests().filter((request) => request.method !== "GET"),
                    [],
                )
            }),
        ),
    )
})
