import { Effect, Exit, Scope } from "effect"
import { expect, onTestFinished, test } from "vitest"
import { Permissions } from "../../src/index.js"
import { createTestClient as createNative } from "../../src/effect-testing.js"
import { createTestClient, createTestWorld, type TestWorld } from "../../src/testing.js"
import { modes, type Mode } from "../support/both-apis.js"
import { expectErr, settle } from "../support/settle.js"

async function open(mode: Mode, world: TestWorld) {
    if (mode === "default") {
        const api = createTestClient({ world })
        onTestFinished(() => api.shutdown())
        return api.client
    }
    const scope = Scope.makeUnsafe()
    onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)))
    return (await Effect.runPromise(createNative({ world }).pipe(Scope.provide(scope)))).client
}

const editor = Permissions.ManageGuild | Permissions.ManageRoles
const features = ["SELF_ASSIGNABLE_ROLES", "SELF_ASSIGNABLE_ROLES_ENABLED"]

test.each(modes)(
    "%s refuses manual bot-role writes, keeps managed roles on replacement and cleans up on departure",
    async (mode) => {
        const world = createTestWorld({
            botPermissions: editor | Permissions.KickMembers | Permissions.BanMembers,
            roles: [
                { id: "80", name: "Other Bot", position: 1, managed: true, tags: { bot_id: "90" } },
                { id: "81", name: "Normal", position: 1 },
                { id: "82", name: "Departed Bot", position: 1, managed: true, tags: { bot_id: "91" } },
            ],
            personas: { other: { user: { id: "90", bot: true }, roles: ["80", "81"] } },
        })
        const { roles, members } = await open(mode, world)
        const guildId = world.guild.id
        const bot = { guildId, userId: "90" }
        const target = { guildId, userId: world.personas.member.user.id }
        const denied = { status: 403, apiError: { providerCode: "MANAGED_ROLE_CANNOT_BE_ASSIGNED" } }
        expect(await expectErr(members.addRole(target, "80"))).toMatchObject(denied)
        expect(await expectErr(members.removeRole(bot, "80"))).toMatchObject(denied)
        expect(await expectErr(members.setRoles(target, ["81", "80"]))).toMatchObject(denied)
        expect(await expectErr(roles.delete({ guildId, id: "80" }))).toMatchObject({
            status: 403,
            apiError: { providerCode: "MANAGED_ROLE_CANNOT_BE_DELETED" },
        })
        expect(world.members.get(target.userId)?.roles).toEqual([])
        expect(world.auditLogs).toHaveLength(0)
        await settle(roles.delete({ guildId, id: "82" }))
        expect(world.roles.has("82")).toBe(false)
        expect((await settle(members.setRoles(bot, []))).roleIds).toEqual(["80"])
        expect((await settle(members.setRoles(bot, ["80", "81"]))).roleIds).toEqual(["80", "81"])
        if (mode === "default") await settle(members.kick(bot))
        else await settle(members.ban(bot))
        expect(world.roles.has("80")).toBe(false)
        expect(world.roles.has("81")).toBe(true)
    },
)

test("raw section saves normalize text and reject malformed changes without replacing the saved choices", async () => {
    const world = createTestWorld({ guild: { features }, botPermissions: editor, roles: [{ id: "70", position: 1 }] })
    await using api = createTestClient({ world })
    const save = (section: unknown) =>
        api.client.rest.request({
            method: "PUT",
            path: `/guilds/${world.guild.id}/self-assignable-roles`,
            body: { sections: [section] },
        })
    const valid = { content: "  Colors ", roles: [{ id: 70, description: "  Blue " }] }
    await settle(save(valid))
    for (const change of [
        { roles: [null] },
        { roles: [{ id: 70, description: "x".repeat(101) }] },
        { max_roles: 0 },
        { required_role_ids: [null] },
    ])
        expect(await expectErr(save({ ...valid, ...change }))).toMatchObject({
            status: 400,
            apiError: { providerCode: "INVALID_FORM_BODY" },
        })
    expect(world.guild.self_assignable_role_sections).toMatchObject([
        { content: "Colors", roles: [{ id: "70", description: "Blue" }] },
    ])
})

test.each(modes)("%s permits elevated choices and checks rank only when opening them to more members", async (mode) => {
    const world = createTestWorld({
        guild: { features },
        botPermissions: editor,
        roles: [
            { id: "70", position: 1, permissions: String(Permissions.BanMembers) },
            { id: "71", position: 1 },
            { id: "72", position: 1 },
        ],
    })
    const { guilds } = await open(mode, world)
    const guild = world.guild.id
    const roles = [{ id: "70" }]
    const [saved] = await settle(guilds.setSelfAssignableRoles(guild, [{ roles, requiredRoleIds: ["71", "71", "72"] }]))
    expect(saved?.requiredRoleIds).toEqual(["71", "72"])
    world.roles.set("70", { ...world.roles.get("70")!, position: 8 })
    const [narrow] = await settle(guilds.setSelfAssignableRoles(guild, [{ ...saved!, requiredRoleIds: ["71"] }]))
    expect(narrow?.id).toBe(saved?.id)
    for (const requiredRoleIds of [[], ["71", "72"]]) {
        expect(await expectErr(guilds.setSelfAssignableRoles(guild, [{ ...narrow!, requiredRoleIds }]))).toMatchObject({
            status: 400,
            apiError: {
                providerCode: "INVALID_FORM_BODY",
                validationErrors: [
                    {
                        path: "sections.0.required_role_ids",
                        providerCode: "SELF_ASSIGNABLE_ROLE_ABOVE_EDITOR",
                    },
                ],
            },
        })
    }
    expect((await settle(guilds.fetch(guild))).selfAssignableRoleSections).toEqual([narrow])
})

test.each(modes)(
    "%s removal still works after losing eligibility, while adding again needs a prerequisite",
    async (mode) => {
        const world = createTestWorld({
            guild: {
                features: ["SELF_ASSIGNABLE_ROLES_ENABLED"],
                self_assignable_role_sections: [
                    {
                        id: "60",
                        content: "",
                        roles: [{ id: "70", description: "" }],
                        required_role_ids: ["71"],
                        max_roles: null,
                    },
                ],
            },
            roles: [
                { id: "70", position: 1, permissions: String(Permissions.KickMembers) },
                { id: "71", position: 1 },
            ],
        })
        const { members } = await open(mode, world)
        const id = world.guild.id
        const original = world.botMember
        world.members.set(world.botUser.id, { ...original, roles: [...original.roles, "71"] })
        await settle(members.addSelfRole(id, "70"))
        expect(world.botMember.roles).toContain("70")
        world.members.set(world.botUser.id, { ...world.botMember, roles: [...original.roles, "70"] })
        await settle(members.removeSelfRole(id, "70"))
        expect(world.botMember.roles).toEqual(original.roles)
        expect(await expectErr(members.addSelfRole(id, "70"))).toMatchObject({ status: 403 })
    },
)

test("role section saves require enrollment and report validation failures in order with a 25-error cap", async () => {
    const world = createTestWorld({ botPermissions: editor })
    const { guilds } = await open("default", world)
    expect(await expectErr(guilds.setSelfAssignableRoles(world.guild.id, []))).toMatchObject({
        status: 403,
        apiError: { providerCode: "SELF_ASSIGNABLE_ROLES_UNAVAILABLE" },
    })
    const { guild } = world.addGuild({
        guild: { features },
        botPermissions: editor,
        roles: [{ id: "80", position: 8 }],
    })
    expect(
        await expectErr(
            guilds.setSelfAssignableRoles(guild.id, [
                { roles: [{ id: "80" }, { id: "80" }, { id: "99" }], requiredRoleIds: ["88"] },
            ]),
        ),
    ).toMatchObject({
        status: 400,
        apiError: {
            validationErrors: [
                { path: "sections.0.roles.1.id", providerCode: "DUPLICATE_SELF_ASSIGNABLE_ROLE" },
                { path: "sections.0.roles.2.id", providerCode: "INVALID_ROLE_ID" },
                { path: "sections.0.required_role_ids.0", providerCode: "INVALID_ROLE_ID" },
                { path: "sections.0.roles.0.id", providerCode: "SELF_ASSIGNABLE_ROLE_ABOVE_EDITOR" },
                { path: "sections.0.roles.1.id", providerCode: "SELF_ASSIGNABLE_ROLE_ABOVE_EDITOR" },
            ],
        },
    })
    const roles = Array.from({ length: 25 }, (_, i) => ({ id: String(i + 100) }))
    const error = await expectErr(guilds.setSelfAssignableRoles(guild.id, [{ roles }, { roles }]))
    expect("apiError" in error && error.apiError?.validationErrors).toHaveLength(25)
})
