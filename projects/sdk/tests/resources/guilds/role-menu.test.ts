import { Effect, Exit, Scope } from "effect"
import { expect, onTestFinished, test } from "vitest"
import { createTestClient as createDefaultTestClient } from "../../../src/testing.js"
import { createTestClient as createNativeTestClient } from "../../../src/effect-testing.js"
import { modes, type Mode } from "../../support/both-apis.js"
import { settle } from "../../support/settle.js"

async function setup(mode: Mode) {
    const options = { cache: { guilds: true } } as const
    const scope = Scope.makeUnsafe()
    const defaultTest = mode === "default" ? createDefaultTestClient(options) : undefined
    const nativeTest =
        mode === "native"
            ? await Effect.runPromise(createNativeTestClient(options).pipe(Scope.provide(scope)))
            : undefined
    onTestFinished(async () => {
        if (defaultTest) await defaultTest.shutdown()
        await Effect.runPromise(Scope.close(scope, Exit.void))
    })
    return (defaultTest ?? nativeTest)!
}

test.each(modes)("%s replaces self-assignable sections, then adds and removes a bot role", async (mode) => {
    const api = await setup(mode)
    const roles = [{ id: "77", description: "Blue" }]
    const section = { id: "55", content: "Choose", roles, max_roles: 1, required_role_ids: ["33"] }
    const saved = api.rest.respond("PUT /guilds/10/self-assignable-roles", { body: [section] })
    const sections = await settle(
        api.client.guilds.setSelfAssignableRoles(
            "10",
            [{ content: "Choose", roles, maxRoles: 1, requiredRoleIds: ["33"] }],
            { auditReason: "Demo" },
        ),
    )
    expect(saved.requests()[0]).toMatchObject({
        body: { sections: [{ content: "Choose", roles, max_roles: 1, required_role_ids: ["33"] }] },
        headers: { "x-audit-log-reason": "Demo" },
    })
    expect(sections[0]).toEqual({ id: "55", content: "Choose", roles, maxRoles: 1, requiredRoleIds: ["33"] })
    expect(Object.isFrozen(sections[0]?.roles[0])).toBe(true)
    expect(await settle(api.client.guilds.get("55"))).toBeUndefined()
    const route = "/guilds/10/members/@me/roles/77"
    api.rest.respond("PUT " + route, { status: 204 })
    api.rest.respond("DELETE " + route, { status: 204 })
    await settle(api.client.members.addSelfRole("10", "77"))
    await settle(api.client.members.removeSelfRole("10", "77"))
    await expect(settle(api.client.guilds.setSelfAssignableRoles("10", [{ roles: [] }]))).rejects.toMatchObject({
        reason: "input",
    })
    expect(api.requests()).toHaveLength(3)
})

test.each(modes)("%s reads saved sections on guild fetch and clears the whole list explicitly", async (mode) => {
    const api = await setup(mode)
    const guild = {
        ...api.fixtures.guild({ id: "10" }),
        self_assignable_role_sections: [
            {
                id: "50",
                content: "",
                roles: [{ id: "66", description: "Blue" }],
                max_roles: null,
                required_role_ids: [],
            },
        ],
    }
    api.rest.respond("GET /guilds/10", { body: guild })
    const received = await settle(api.client.guilds.fetch("10"))
    expect(received.selfAssignableRoleSections).toEqual([
        { id: "50", content: "", roles: [{ id: "66", description: "Blue" }], maxRoles: null, requiredRoleIds: [] },
    ])
    const clear = api.rest.respond("PUT /guilds/10/self-assignable-roles", { body: [] })
    expect(await settle(api.client.guilds.setSelfAssignableRoles("10", []))).toEqual([])
    expect(clear.requests()[0]?.body).toEqual({ sections: [] })
    expect(await settle(api.client.guilds.get("10"))).toBeUndefined()
})

test.each(modes)("%s refreshes guild role choices after a deletion, even with only guild caching", async (mode) => {
    const api = await setup(mode)
    await settle(api.ready())
    const guild = {
        ...api.fixtures.guild({ id: "10" }),
        self_assignable_role_sections: [
            {
                id: "50",
                content: "",
                roles: [{ id: "66", description: "Blue" }],
                max_roles: null,
                required_role_ids: [],
            },
        ],
    }
    api.rest.respond("GET /guilds/10", { body: guild })
    await settle(api.client.guilds.fetch("10"))
    expect(await settle(api.client.guilds.get("10"))).toBeDefined()
    api.rest.respond("DELETE /guilds/10/roles/66", { status: 204 })
    await settle(api.client.roles.delete({ guildId: "10", id: "66" }))
    expect(await settle(api.client.guilds.get("10"))).toBeUndefined()
    await settle(api.client.guilds.fetch("10"))
    expect(await settle(api.client.guilds.get("10"))).toBeDefined()
    await settle(api.emit("GUILD_ROLE_DELETE", { guild_id: "10", role_id: "66" }))
    expect(await settle(api.client.guilds.get("10"))).toBeUndefined()
})

const blue = {
    id: "50",
    content: "Team",
    roles: [{ id: "66", description: "Blue" }],
    max_roles: 1,
    required_role_ids: ["21"],
}
const times = {
    id: "51",
    content: "Time",
    roles: [{ id: "67", description: "Evening" }],
    max_roles: null,
    required_role_ids: [],
}

test.each(modes)(
    "%s previews a frozen role menu, keeping untouched sections and checking the latest version before writing",
    async (mode) => {
        const api = await setup(mode)
        const guild = { ...api.fixtures.guild({ id: "10" }), self_assignable_role_sections: [blue, times] }
        const get = api.rest.respond("GET /guilds/10", { body: guild })
        const roles = [{ id: "68", description: "Red" }]
        const plan = await settle(
            api.client.guilds.previewSelfAssignableRoles("10", { upsert: [{ id: "50", content: "Team", roles }] }),
        )
        roles[0]!.id = "99"
        expect(plan).toMatchObject({
            guildId: "10",
            removedRoleIds: ["66"],
            addedRoleIds: ["68"],
            removedSectionIds: [],
            changedRequirementSectionIds: ["50"],
            emptySectionIds: [],
        })
        expect(Object.isFrozen(plan.after[0]?.roles[0])).toBe(true)
        expect(get.requests()).toHaveLength(1)
        const red = { ...blue, roles: [{ id: "68", description: "Red" }], max_roles: null, required_role_ids: [] }
        const put = api.rest.respond("PUT /guilds/10/self-assignable-roles", { body: [red, times] })
        await settle(api.client.guilds.applySelfAssignableRoles(plan, { auditReason: "Team" }))
        expect(get.requests()).toHaveLength(2)
        expect(put.requests()[0]).toMatchObject({
            body: { sections: [red, times] },
            headers: { "x-audit-log-reason": "Team" },
        })
        await expect(settle(api.client.guilds.applySelfAssignableRoles(plan))).rejects.toMatchObject({
            outcome: "notDispatched",
        })
        expect(put.requests()).toHaveLength(1)
    },
)

test.each(modes)(
    "%s refuses changed, foreign, missing and incomplete role menus without sending a write",
    async (mode) => {
        const api = await setup(mode)
        const guild = { ...api.fixtures.guild({ id: "10" }), self_assignable_role_sections: [blue, times] }
        api.rest.respond("GET /guilds/10", { body: guild })
        const plan = await settle(api.client.guilds.previewSelfAssignableRoles("10", { replace: [] }))
        expect(plan.removedSectionIds).toEqual(["50", "51"])
        const other = await setup(mode)
        await expect(settle(other.client.guilds.applySelfAssignableRoles(plan))).rejects.toMatchObject({
            outcome: "notDispatched",
        })
        expect(other.requests()).toHaveLength(0)
        api.rest.respond("GET /guilds/10", {
            body: { ...guild, self_assignable_role_sections: [{ ...blue, roles: [] }, times] },
        })
        await expect(settle(api.client.guilds.applySelfAssignableRoles(plan))).rejects.toMatchObject({
            outcome: "notDispatched",
            inputValidation: { path: "preview" },
        })
        const blocked = await settle(
            api.client.guilds.previewSelfAssignableRoles("10", { upsert: [{ roles: [{ id: "88" }] }] }),
        )
        expect(blocked.emptySectionIds).toEqual(["50"])
        await expect(settle(api.client.guilds.applySelfAssignableRoles(blocked))).rejects.toMatchObject({
            outcome: "notDispatched",
        })
        const repaired = await settle(api.client.guilds.previewSelfAssignableRoles("10", { remove: ["50"] }))
        expect(repaired.emptySectionIds).toEqual([])
        expect(repaired.after).toHaveLength(1)
        api.rest.respond("GET /guilds/10", {
            body: api.fixtures.guild({ id: "10", self_assignable_role_sections: undefined }),
        })
        await expect(settle(api.client.guilds.previewSelfAssignableRoles("10", { replace: [] }))).rejects.toMatchObject(
            { reason: "input" },
        )
        expect(api.requests().every((req) => req.method === "GET")).toBe(true)
    },
)

test.each(modes)("%s rejects conflicting menu edits, duplicate choices and failed reads", async (mode) => {
    const api = await setup(mode)
    const upsert = [{ id: "50", roles: [{ id: "66" }] }]
    await expect(
        settle(api.client.guilds.previewSelfAssignableRoles("10", { remove: ["50"], upsert })),
    ).rejects.toMatchObject({ outcome: "notDispatched" })
    expect(api.requests()).toEqual([])
    api.rest.respond("GET /guilds/10", {
        body: { ...api.fixtures.guild({ id: "10" }), self_assignable_role_sections: [blue] },
    })
    await expect(
        settle(api.client.guilds.previewSelfAssignableRoles("10", { upsert: [{ roles: [{ id: "66" }] }] })),
    ).rejects.toMatchObject({ reason: "input" })
    const plan = await settle(api.client.guilds.previewSelfAssignableRoles("10", { remove: ["50"] }))
    api.rest.respond("GET /guilds/10", { status: 403, body: { code: "MISSING_ACCESS", message: "Denied" } })
    await expect(settle(api.client.guilds.applySelfAssignableRoles(plan))).rejects.toMatchObject({ status: 403 })
    expect(api.requests().every((req) => req.method === "GET")).toBe(true)
})
