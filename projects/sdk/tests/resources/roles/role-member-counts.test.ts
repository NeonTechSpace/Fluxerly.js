import { Effect, Exit, Scope } from "effect"
import { expect, onTestFinished, test } from "vitest"
import { Permissions } from "../../../src/index.js"
import { createTestClient, createTestWorld, type TestWorld } from "../../../src/testing.js"
import { createTestClient as createNativeTestClient } from "../../../src/effect-testing.js"
import { describeBothApis, type Mode } from "../../support/both-apis.js"
import { expectErr, settle } from "../../support/settle.js"

async function open(mode: Mode, world?: TestWorld) {
    const options = { cache: { roles: true, members: true }, ...(world && { world }) } as const
    if (mode === "default") {
        const test = createTestClient(options)
        onTestFinished(() => test.shutdown())
        return test
    }
    const scope = Scope.makeUnsafe()
    onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)))
    return Effect.runPromise(createNativeTestClient(options).pipe(Scope.provide(scope)))
}

describeBothApis("roles.fetchMemberCounts", (mode) => {
    test("reads current assignments for this guild, including bots and unused roles, without a gateway or member scan", async () => {
        const world = createTestWorld({
            botPermissions: Permissions.ManageRoles,
            roles: [
                { id: "50", name: "Books", position: 1 },
                { id: "51", name: "Music", position: 1 },
            ],
            personas: { listener: { roles: ["51"] }, fan: { roles: ["51"] } },
        })
        const guildId = world.guild.id
        const { client, requests } = await open(mode, world)
        const first = await settle(client.roles.fetchMemberCounts(`  ${guildId} `))
        expect(first).toEqual({
            50: 0,
            51: 2,
            [world.botMember.roles[0]!]: 1,
            [world.personas.moderator.member!.roles[0]!]: 1,
        })
        expect(Object.hasOwn(first, guildId)).toBe(false)
        expect(Object.isFrozen(first)).toBe(true)
        expect(requests().map(({ method, path }) => `${method} ${path}`)).toEqual([
            `GET /guilds/${guildId}/roles/member-counts`,
        ])
        const member = { guildId, userId: world.personas.member.user.id }
        await settle(client.members.addRole(member, "50"))
        const second = await settle(client.roles.fetchMemberCounts(guildId))
        expect(second["50"]).toBe(1)
        expect(first["50"]).toBe(0)
    })

    test("enforces ManageRoles on each guild and recovers after denial", async () => {
        const world = createTestWorld()
        const other = world.addGuild({
            botPermissions: Permissions.Administrator,
            roles: [{ id: "72", name: "Guests" }],
        })
        const { client } = await open(mode, world)
        expect(await expectErr(client.roles.fetchMemberCounts(world.guild.id))).toMatchObject({
            _tag: "GuildOperationError",
            operation: "roles.fetchMemberCounts",
            reason: "rejected",
            status: 403,
            details: { requiredPermissions: ["ManageRoles"] },
        })
        expect(await expectErr(client.roles.fetchMemberCounts("99"))).toMatchObject({ reason: "notFound", status: 404 })
        const counts = await settle(client.roles.fetchMemberCounts(other.guild.id))
        expect(counts["72"]).toBe(0)
        expect(counts[world.botMember.roles[0]!]).toBeUndefined()
    })

    test("rejects malformed identifiers and audit options locally, then validates the entire response", async () => {
        const api = await open(mode)
        const { roles } = api.client
        const invalidOptions = { timeoutMs: 1000, auditReason: "not a write" }
        for (const error of [
            await expectErr(roles.fetchMemberCounts("01")),
            await expectErr(roles.fetchMemberCounts("20", invalidOptions)),
        ])
            expect(error).toMatchObject({ reason: "input", outcome: "notDispatched" })
        expect(api.requests()).toHaveLength(0)
        const path = "GET /guilds/20/roles/member-counts"
        for (const body of [
            [],
            { 20: 2 },
            { " 21": 1 },
            { "9223372036854775808": 1 },
            { 21: 0, 22: -1 },
            { 21: 1.5 },
            { 21: "1" },
            { 21: Number.MAX_SAFE_INTEGER + 1 },
        ]) {
            api.rest.respondOnce(path, { body })
            expect(await expectErr(roles.fetchMemberCounts("20"))).toMatchObject({
                operation: "roles.fetchMemberCounts",
                reason: "response",
                status: 200,
            })
        }
        const valid = { "9223372036854775807": Number.MAX_SAFE_INTEGER, 21: 0 }
        api.rest.respondOnce(path, { body: valid })
        expect(await settle(roles.fetchMemberCounts("20"))).toEqual(valid)
        api.rest.respondOnce(path, { body: {} })
        expect(await settle(roles.fetchMemberCounts("20"))).toEqual({})
    })
})
