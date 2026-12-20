import { Cause, Effect, Exit, Scope } from "effect"
import { afterEach, expect, test, vi } from "vitest"
import {
    SdkDefect,
    hierarchy,
    createClient,
    type RoleHierarchyInput,
    type RoleManagementInput,
} from "../../../src/index.js"
import { createClient as createNative, hierarchy as nativeHierarchy } from "../../../src/effect.js"
import { GuildOperationError } from "../../../src/guilds.js"
import { modes } from "../../support/both-apis.js"
import { stubFetchWithHostedDiscovery } from "../../support/hosted-discovery.js"

const guild = (ownerId = "1") => ({ id: "20", ownerId, name: "fixture", features: [] })
const member = (userId: string, roleIds: readonly string[] = []) => ({
    guildId: "20",
    userId,
    username: `member-${userId}`,
    isBot: true,
    roleIds,
    joinedAt: "2026-09-08T12:00:00.000Z",
})
const role = (id: string, position: number, guildId = "20") => ({
    guildId,
    id,
    name: `role-${id}`,
    color: 0,
    position,
    permissions: 0n,
    hoist: false,
    mentionable: false,
    managed: false,
})
const input = (actor = member("2", ["100"]), target = member("3", ["101"])): RoleHierarchyInput => ({
    guild: guild(),
    actor,
    target,
    roles: [role("100", 2), role("101", 1)],
})

const wireRole = (id: string, position: number) => ({
    id,
    name: id === "20" ? "everyone" : `role-${id}`,
    color: 0,
    position,
    permissions: "0",
    hoist: false,
    mentionable: false,
})

function responseWithCleanupFailure(status: number, cleanup: unknown, cancelled?: () => void): Response {
    return new Response(
        new ReadableStream({
            cancel: () => {
                cancelled?.()
                throw cleanup
            },
        }),
        { status },
    )
}

afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

function value<A>(result: { readonly isOk: () => boolean; readonly value?: A; readonly error?: unknown }): A {
    if (!result.isOk()) throw result.error
    return result.value as A
}

function expectInputError(
    run: () => unknown,
    operation:
        | "hierarchy.compare"
        | "hierarchy.isAbove"
        | "hierarchy.canManage"
        | "hierarchy.highestRole"
        | "hierarchy.canManageRole",
) {
    let thrown: unknown
    try {
        run()
    } catch (error) {
        thrown = error
    }
    expect(thrown).toBeInstanceOf(GuildOperationError)
    expect(thrown).toMatchObject({
        _tag: "GuildOperationError",
        operation,
        reason: "input",
        outcome: "notDispatched",
        status: null,
        retryAfterMs: null,
    })
    expect(thrown).not.toHaveProperty("input")
}

test("compares positions then smaller numeric IDs for tied role hierarchy", () => {
    expect(hierarchy.compare(role("100", 2), role("101", 1))).toBe(1)
    expect(hierarchy.compare(role("101", 1), role("100", 2))).toBe(-1)
    expect(hierarchy.compare(role("100", 2), role("101", 2))).toBe(1)
    expect(hierarchy.compare(role("101", 2), role("100", 2))).toBe(-1)
    expect(hierarchy.compare(role("100", 2), role("100", 2))).toBe(0)
    expect(hierarchy.isAbove(role("100", 2), role("101", 2))).toBe(true)
    expect(hierarchy.isAbove(role("100", 2), role("100", 2))).toBe(false)
    expect(nativeHierarchy.compare(role("100", 2), role("101", 2))).toBe(1)
    expect(nativeHierarchy.isAbove(role("100", 2), role("100", 2))).toBe(false)
})

test("evaluates only target hierarchy with exact owner, self, tie and empty-role semantics", () => {
    expect(hierarchy.canManage(input())).toBe(true)
    expect(hierarchy.canManage(input(member("2", ["100"]), member("3", ["101"])))).toBe(true)
    expect(
        hierarchy.canManage({
            ...input(),
            roles: [role("100", 2), role("101", 2)],
        }),
    ).toBe(true)
    expect(
        hierarchy.canManage({
            ...input(),
            actor: member("2", ["101"]),
            target: member("3", ["100"]),
            roles: [role("100", 2), role("101", 2)],
        }),
    ).toBe(false)
    expect(hierarchy.canManage(input(member("2", ["100"]), member("3")))).toBe(true)
    expect(hierarchy.canManage(input(member("2"), member("3")))).toBe(false)
    expect(hierarchy.canManage(input(member("1"), member("3", ["101"])))).toBe(true)
    expect(hierarchy.canManage(input(member("2", ["100"]), member("1", ["101"])))).toBe(false)
    expect(hierarchy.canManage(input(member("2", ["100"]), member("2", ["100"])))).toBe(true)
    expect(nativeHierarchy.canManage(input(member("2"), member("3")))).toBe(false)
})

test("accepts the full public roles.fetchAll observation without caller filtering", async () => {
    stubFetchWithHostedDiscovery(async (url: string) => {
        expect(new URL(url).pathname).toBe("/api/v1/guilds/20/roles")
        return Response.json([wireRole("20", 0), wireRole("100", 2), wireRole("101", 1)])
    })
    const client = createClient({ token: "fixture" })
    try {
        const roles = (await client.roles.fetchAll("20"))._unsafeUnwrap()
        expect(roles.map((role) => role.id)).toEqual(["20", "100", "101"])
        expect(hierarchy.canManage({ ...input(), roles })).toBe(true)
    } finally {
        ;(await client.shutdown())._unsafeUnwrap()
    }
})

test("throws exact input errors for malformed, cross-guild, and incomplete snapshots in both entries", () => {
    for (const compare of [hierarchy.compare, nativeHierarchy.compare])
        expectInputError(() => compare(role("100", 2), role("101", 2, "21")), "hierarchy.compare")
    for (const isAbove of [hierarchy.isAbove, nativeHierarchy.isAbove])
        expectInputError(() => isAbove(role("100", 2), role("101", 2, "21")), "hierarchy.isAbove")

    const cases = [
        { ...input(), roles: [role("100", 2)] },
        { ...input(), roles: [role("100", 2), role("100", 1)] },
        { ...input(), roles: [role("100", 2), role("101", 1, "21")] },
        { ...input(), actor: member("2", ["20"]) },
        { ...input(), actor: member("2", ["100", "100"]) },
        { ...input(), target: { ...member("3", ["101"]), guildId: "21" } },
        { ...input(), guild: { ...guild(), ownerId: "invalid" } },
        { ...input(), roles: [role("100", -1), role("101", 1)] },
        { ...input(), roles: [role("100", 2_147_483_648), role("101", 1)] },
    ]
    for (const snapshot of cases)
        for (const canManage of [hierarchy.canManage, nativeHierarchy.canManage])
            expectInputError(() => canManage(snapshot as RoleHierarchyInput), "hierarchy.canManage")
})

test("native hierarchy input errors thrown inside Effect code become defects", async () => {
    const exit = await Effect.runPromiseExit(
        Effect.sync(() => nativeHierarchy.canManage({ ...input(), roles: [role("100", 2)] })),
    )
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit))
        expect(exit.cause.reasons.find((reason) => reason._tag === "Die")).toMatchObject({
            defect: { _tag: "GuildOperationError", operation: "hierarchy.canManage", reason: "input" },
        })
})

test.each(modes)("%s fetchCanManage reads four fresh inputs concurrently without cache authority", async (mode) => {
    const calls: string[] = []
    const releases: Array<(response: Response) => void> = []
    stubFetchWithHostedDiscovery((url: string) => {
        const path = new URL(url).pathname
        calls.push(path)
        return new Promise<Response>((resolve) => releases.push(resolve))
    })
    const response = (path: string) => {
        if (path.endsWith("/guilds/20"))
            return Response.json({ id: "20", owner_id: "99", name: "fixture", features: [] })
        if (path.endsWith("/members/@me"))
            return Response.json({
                user: { id: "2", username: "bot", bot: true },
                roles: ["100"],
                joined_at: "2026-09-08T12:00:00Z",
            })
        if (path.endsWith("/members/3"))
            return Response.json({
                user: { id: "3", username: "target" },
                roles: ["101"],
                joined_at: "2026-09-08T12:00:00Z",
            })
        if (path.endsWith("/roles")) return Response.json([wireRole("20", 0), wireRole("100", 2), wireRole("101", 1)])
        throw Error(`Unexpected request ${path}`)
    }
    const run = async () => {
        if (mode === "default") {
            const client = createClient({ token: "fixture" })
            try {
                return value(await client.members.fetchCanManage({ guildId: "20", userId: "3" }))
            } finally {
                value(await client.shutdown())
            }
        }
        return Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const client = yield* createNative({ token: "fixture" })
                    return yield* client.members.fetchCanManage({ guildId: "20", userId: "3" })
                }),
            ),
        )
    }
    const pending = run()
    await vi.waitFor(() => expect(calls).toHaveLength(4))
    for (let index = 0; index < releases.length; index++) releases[index]!(response(calls[index]!))
    await expect(pending).resolves.toBe(true)
    expect(new Set(calls)).toEqual(
        new Set([
            "/api/v1/guilds/20",
            "/api/v1/guilds/20/members/@me",
            "/api/v1/guilds/20/members/3",
            "/api/v1/guilds/20/roles",
        ]),
    )
})

test.each(modes)(
    "%s fetchCanManage keeps a mapped remote failure as a defect beside a sibling response-cleanup defect",
    async (mode) => {
        const cleanup = new Error("private hierarchy sibling cleanup defect")
        let releaseGuild!: (response: Response) => void
        let releaseSibling!: (response: Response) => void
        let observeSiblingAbort!: () => void
        const siblingAborted = new Promise<void>((resolve) => {
            observeSiblingAbort = resolve
        })
        let ready!: () => void
        const started = new Promise<void>((resolve) => {
            ready = resolve
        })
        stubFetchWithHostedDiscovery((url: string, init: RequestInit) => {
            const path = new URL(url).pathname
            if (path.endsWith("/guilds/20")) return new Promise<Response>((resolve) => (releaseGuild = resolve))
            if (path.endsWith("/members/@me"))
                return new Promise<Response>((resolve) => {
                    releaseSibling = resolve
                    init.signal?.addEventListener("abort", observeSiblingAbort, { once: true })
                    ready()
                })
            if (path.endsWith("/members/3"))
                return Promise.resolve(
                    Response.json({
                        user: { id: "3", username: "target" },
                        roles: ["101"],
                        joined_at: "2026-09-08T12:00:00Z",
                    }),
                )
            return Promise.resolve(Response.json([wireRole("20", 0), wireRole("100", 2), wireRole("101", 1)]))
        })
        if (mode === "default") {
            const client = createClient({ token: "fixture" })
            try {
                const result = Promise.resolve(client.members.fetchCanManage({ guildId: "20", userId: "3" }))
                await started
                releaseGuild(new Response(null, { status: 401 }))
                await siblingAborted
                releaseSibling(responseWithCleanupFailure(200, cleanup))
                // Effect turns the mapped failure beside the cleanup defect into a defect, and the cleanup stays the cause
                const error = await result.catch((reason: unknown) => reason)
                expect(error).toMatchObject({
                    name: "SdkDefect",
                    operation: "members.fetchCanManage",
                    cause: cleanup,
                    reasons: expect.arrayContaining([
                        {
                            kind: "Defect",
                            origin: "sdk",
                            defect: expect.objectContaining({
                                _tag: "GuildOperationError",
                                operation: "members.fetchCanManage",
                                status: 401,
                            }),
                        },
                        expect.objectContaining({ kind: "Defect", defect: cleanup }),
                    ]),
                } satisfies Partial<SdkDefect>)
                expect((error as SdkDefect).reasons).toHaveLength(2)
            } finally {
                value(await client.shutdown())
            }
        } else {
            const scope = Scope.makeUnsafe()
            const client = await Effect.runPromise(createNative({ token: "fixture" }).pipe(Scope.provide(scope)))
            try {
                const result = Effect.runPromiseExit(client.members.fetchCanManage({ guildId: "20", userId: "3" }))
                await started
                releaseGuild(new Response(null, { status: 401 }))
                await siblingAborted
                releaseSibling(responseWithCleanupFailure(200, cleanup))
                const exit = await result
                expect(Exit.isFailure(exit)).toBe(true)
                if (Exit.isFailure(exit)) expect(exit.cause.reasons).toHaveLength(2)
                if (Exit.isFailure(exit))
                    expect(exit.cause.reasons).toEqual(
                        expect.arrayContaining([
                            expect.objectContaining({
                                _tag: "Die",
                                defect: expect.objectContaining({
                                    _tag: "GuildOperationError",
                                    operation: "members.fetchCanManage",
                                    status: 401,
                                }),
                            }),
                            expect.objectContaining({ _tag: "Die", defect: cleanup }),
                        ]),
                    )
            } finally {
                await Effect.runPromise(Scope.close(scope, Exit.void))
            }
        }
    },
)

test.each(modes)("%s fetchCanManage reports inputs it cannot evaluate as a failed read", async (mode) => {
    // The target holds a role the role list lacks, so the hierarchy cannot be evaluated
    stubFetchWithHostedDiscovery(async (url: string) => {
        const path = new URL(url).pathname
        if (path.endsWith("/guilds/20"))
            return Response.json({ id: "20", owner_id: "99", name: "fixture", features: [] })
        if (path.endsWith("/roles")) return Response.json([wireRole("20", 0), wireRole("100", 2)])
        const userId = path.endsWith("/members/@me") ? "2" : "3"
        return Response.json({
            user: { id: userId, username: "member" },
            roles: [userId === "2" ? "100" : "101"],
            joined_at: "2026-09-08T12:00:00Z",
        })
    })
    const target = { guildId: "20", userId: "3" }
    const failure =
        mode === "default"
            ? await (async () => {
                  const client = createClient({ token: "fixture" })
                  try {
                      const result = await client.members.fetchCanManage(target)
                      return result.isErr() ? result.error : undefined
                  } finally {
                      value(await client.shutdown())
                  }
              })()
            : await Effect.runPromise(
                  Effect.scoped(
                      Effect.gen(function* () {
                          const client = yield* createNative({ token: "fixture" })
                          return yield* Effect.flip(client.members.fetchCanManage(target))
                      }),
                  ),
              )
    expect(failure).toBeInstanceOf(GuildOperationError)
    expect(failure).toMatchObject({ reason: "response", details: { read: true } })
})

test.each(modes)("%s fetchCanManage checks the member named by actorUserId instead of the bot", async (mode) => {
    const calls: string[] = []
    stubFetchWithHostedDiscovery(async (url: string) => {
        const path = new URL(url).pathname
        calls.push(path)
        if (path.endsWith("/guilds/20"))
            return Response.json({ id: "20", owner_id: "99", name: "fixture", features: [] })
        // The moderator holds the lower role, so the answer depends on reading the moderator rather than the bot
        if (path.endsWith("/members/5"))
            return Response.json({
                user: { id: "5", username: "moderator" },
                roles: ["101"],
                joined_at: "2026-09-08T12:00:00Z",
            })
        if (path.endsWith("/members/3"))
            return Response.json({
                user: { id: "3", username: "target" },
                roles: ["100"],
                joined_at: "2026-09-08T12:00:00Z",
            })
        if (path.endsWith("/roles")) return Response.json([wireRole("20", 0), wireRole("100", 2), wireRole("101", 1)])
        throw Error(`Unexpected request ${path}`)
    })
    const target = { guildId: "20", userId: "3" }
    /** Run one check, returning its answer or its expected failure in either API style */
    const run = async (options: object): Promise<{ readonly answer?: boolean; readonly failure?: unknown }> => {
        if (mode === "default") {
            const client = createClient({ token: "fixture" })
            try {
                const result = await client.members.fetchCanManage(target, options)
                return result.isOk() ? { answer: result.value } : { failure: result.error }
            } finally {
                value(await client.shutdown())
            }
        }
        return Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const client = yield* createNative({ token: "fixture" })
                    return yield* client.members.fetchCanManage(target, options).pipe(
                        Effect.map((answer) => ({ answer })),
                        Effect.catch((failure) => Effect.succeed({ failure })),
                    )
                }),
            ),
        )
    }
    expect(await run({ actorUserId: "5" })).toEqual({ answer: false })
    expect(new Set(calls)).toEqual(
        new Set([
            "/api/v1/guilds/20",
            "/api/v1/guilds/20/members/5",
            "/api/v1/guilds/20/members/3",
            "/api/v1/guilds/20/roles",
        ]),
    )

    calls.length = 0
    expect((await run({ actorUserId: "moderator" })).failure).toMatchObject({
        operation: "members.fetchCanManage",
        reason: "input",
        inputValidation: { path: "options.actorUserId", constraint: "format" },
    })
    expect(calls).toEqual([])
})

const management = (actor = member("2", ["100"]), target = role("101", 1)): RoleManagementInput => ({
    guild: guild(),
    actor,
    role: target,
    roles: [role("20", 0), role("100", 2), role("101", 1), role("102", 3)],
})

test.each([
    ["default", hierarchy],
    ["native", nativeHierarchy],
])("%s highestRole picks the highest explicit role and ignores the everyone role", (_mode, helpers) => {
    const roles = [role("20", 0), role("100", 2), role("101", 1), role("102", 2)]
    expect(helpers.highestRole(member("2", ["101", "100"]), roles)).toBe(roles[1])
    // Equal positions rank the smaller ID higher, whatever the order of the member's roles
    expect(helpers.highestRole(member("2", ["102", "100"]), roles)).toBe(roles[1])
    expect(helpers.highestRole(member("2", ["100", "102"]), roles)).toBe(roles[1])
    // A member with no explicit roles has no rank, with or without the everyone role in the list
    expect(helpers.highestRole(member("2"), roles)).toBeUndefined()
    expect(helpers.highestRole(member("2"), [])).toBeUndefined()
})

test.each([
    ["default", hierarchy],
    ["native", nativeHierarchy],
])("%s canManageRole checks rank alone, with owner, tie and own-role rules", (_mode, helpers) => {
    // Position 2 outranks position 1, and the target role need not be in the list
    expect(helpers.canManageRole(management())).toBe(true)
    expect(helpers.canManageRole({ ...management(), role: role("500", 1) })).toBe(true)
    expect(helpers.canManageRole({ ...management(), role: role("102", 3) })).toBe(false)
    // The owner passes without any role, and a member with no roles fails
    expect(helpers.canManageRole(management(member("1"), role("102", 3)))).toBe(true)
    expect(helpers.canManageRole(management(member("2"), role("101", 1)))).toBe(false)
    // At an equal position the smaller ID ranks higher
    expect(helpers.canManageRole({ ...management(), role: role("99", 2) })).toBe(false)
    expect(helpers.canManageRole({ ...management(), role: role("101", 2) })).toBe(true)
    // Holding the target role as the highest role is not enough, and the everyone role ranks lowest
    expect(helpers.canManageRole({ ...management(), role: role("100", 2) })).toBe(false)
    expect(helpers.canManageRole({ ...management(), role: role("20", 0) })).toBe(true)
})

test("canManageRole gives Administrator no rank, because Fluxer applies rank to every non-owner", () => {
    const administrator = { ...role("100", 1), permissions: 1n << 3n }
    const above = role("101", 5)
    expect(
        hierarchy.canManageRole({
            guild: guild(),
            actor: member("2", ["100"]),
            role: above,
            roles: [administrator, above],
        }),
    ).toBe(false)
})

test("highestRole and canManageRole reject malformed input in both APIs", () => {
    const roles = [role("20", 0), role("100", 2)]
    for (const helpers of [hierarchy, nativeHierarchy]) {
        const bad: (() => unknown)[] = [
            // Roles that do not cover the member's roles
            () => helpers.highestRole(member("2", ["100", "101"]), roles),
            // Duplicate, cross-community and malformed role snapshots
            () => helpers.highestRole(member("2", ["100"]), [...roles, role("100", 2)]),
            () => helpers.highestRole(member("2", ["100"]), [role("100", 2, "21")]),
            () => helpers.highestRole(member("2", ["100"]), [role("100", -1)]),
            () => helpers.highestRole(member("2", ["100"]), "roles" as never),
            // A member that lists the everyone role, or belongs to another community
            () => helpers.highestRole(member("2", ["20", "100"]), roles),
            () => helpers.highestRole({ ...member("2", ["100"]), guildId: "21" }, roles),
            () => helpers.highestRole(undefined as never, roles),
        ]
        for (const run of bad) expectInputError(run, "hierarchy.highestRole")
        const input = management()
        const badInput: RoleManagementInput[] = [
            { ...input, actor: member("2", ["100", "103"]) },
            { ...input, roles: [...input.roles, role("100", 2)] },
            { ...input, roles: [role("100", 2, "21")] },
            { ...input, actor: member("2", ["20", "100"]) },
            { ...input, actor: { ...member("2", ["100"]), guildId: "21" } },
            { ...input, role: role("101", 1, "21") },
            { ...input, role: { ...role("101", 1), position: 1.5 } },
            { ...input, guild: { ...guild(), id: "21" } },
            { ...input, guild: undefined as never },
            undefined as never,
        ]
        for (const value of badInput) expectInputError(() => helpers.canManageRole(value), "hierarchy.canManageRole")
    }
})

test.each(modes)(
    "%s roles.fetchCanManage evaluates owner, higher, equal, tied, lower, everyone and explicit actors",
    async (mode) => {
        const calls: string[] = []
        let ownerId = "1"
        let selfRoles: readonly string[] = ["100"]
        let actorRoles: readonly string[] = ["101"]
        let rolesPayload = [
            wireRole("20", 0),
            wireRole("99", 2),
            wireRole("100", 2),
            wireRole("101", 1),
            wireRole("102", 3),
        ]
        stubFetchWithHostedDiscovery(async (url: string) => {
            const path = new URL(url).pathname
            calls.push(path)
            if (path === "/api/v1/guilds/20")
                return Response.json({ id: "20", owner_id: ownerId, name: "fixture", features: [] })
            if (path === "/api/v1/guilds/20/members/@me")
                return Response.json({
                    user: { id: "2", username: "bot", bot: true },
                    roles: selfRoles,
                    joined_at: "2026-09-08T12:00:00.000Z",
                })
            if (path === "/api/v1/guilds/20/members/1")
                return Response.json({
                    user: { id: "1", username: "owner" },
                    roles: [],
                    joined_at: "2026-09-08T12:00:00.000Z",
                })
            if (path === "/api/v1/guilds/20/members/5")
                return Response.json({
                    user: { id: "5", username: "mod" },
                    roles: actorRoles,
                    joined_at: "2026-09-08T12:00:00.000Z",
                })
            if (path === "/api/v1/guilds/20/roles") return Response.json(rolesPayload)
            return new Response(null, { status: 404 })
        })

        const run = async (
            target: { guildId: string; id: string },
            options?: { actorUserId?: string; preferCache?: boolean; timeoutMs?: number },
        ) => {
            if (mode === "default") {
                const client = createClient({ token: "fixture" })
                try {
                    const result = await client.roles.fetchCanManage(target, options)
                    return result.isOk() ? { answer: result.value } : { failure: result.error }
                } finally {
                    await client.shutdown()
                }
            }
            return Effect.runPromise(
                Effect.scoped(
                    Effect.gen(function* () {
                        const client = yield* createNative({ token: "fixture" })
                        return yield* client.roles.fetchCanManage(target, options).pipe(
                            Effect.match({
                                onFailure: (failure) => ({ failure }),
                                onSuccess: (answer) => ({ answer }),
                            }),
                        )
                    }),
                ),
            )
        }

        // Bot holds role 100 (pos 2): Manages lower role 101 (pos 1) and everyone role 20 (pos 0)
        expect(await run({ guildId: "20", id: "101" })).toEqual({ answer: true })
        expect(new Set(calls)).toEqual(
            new Set(["/api/v1/guilds/20", "/api/v1/guilds/20/members/@me", "/api/v1/guilds/20/roles"]),
        )
        expect(await run({ guildId: "20", id: "20" })).toEqual({ answer: true })
        // Same role (100), higher tied ID (99 at pos 2 < 100), and higher pos (102 at pos 3) are not manageable
        expect(await run({ guildId: "20", id: "100" })).toEqual({ answer: false })
        expect(await run({ guildId: "20", id: "99" })).toEqual({ answer: false })
        expect(await run({ guildId: "20", id: "102" })).toEqual({ answer: false })

        // Explicit moderator actor (user 5) with role 101 (pos 1) vs role 100 (pos 2)
        calls.length = 0
        expect(await run({ guildId: "20", id: "100" }, { actorUserId: "5" })).toEqual({ answer: false })
        expect(new Set(calls)).toEqual(
            new Set(["/api/v1/guilds/20", "/api/v1/guilds/20/members/5", "/api/v1/guilds/20/roles"]),
        )

        // Community owner manages any role, including highest and everyone, with no explicit roles
        expect(await run({ guildId: "20", id: "102" }, { actorUserId: "1" })).toEqual({ answer: true })
        expect(await run({ guildId: "20", id: "20" }, { actorUserId: "1" })).toEqual({ answer: true })

        // Non-owner with no explicit roles cannot manage even the everyone role
        selfRoles = []
        expect(await run({ guildId: "20", id: "20" })).toEqual({ answer: false })
        selfRoles = ["100"]

        // Missing role fails with notFound
        expect((await run({ guildId: "20", id: "999" })).failure).toMatchObject({
            _tag: "GuildOperationError",
            operation: "roles.fetchCanManage",
            reason: "notFound",
            outcome: "rejected",
            details: expect.objectContaining({ read: true }),
        })

        // Local input validation rejects before sending any request
        calls.length = 0
        expect((await run({ guildId: "bad", id: "101" })).failure).toMatchObject({
            _tag: "GuildOperationError",
            operation: "roles.fetchCanManage",
            reason: "input",
            outcome: "notDispatched",
            inputValidation: { path: "role.guildId", constraint: "format" },
        })
        expect((await run({ guildId: "20", id: "bad" })).failure).toMatchObject({
            _tag: "GuildOperationError",
            operation: "roles.fetchCanManage",
            reason: "input",
            outcome: "notDispatched",
            inputValidation: { path: "role.id", constraint: "format" },
        })
        expect(
            (await run({ guildId: "20", id: "101" }, { preferCache: "yes" as unknown as boolean })).failure,
        ).toMatchObject({
            _tag: "GuildOperationError",
            operation: "roles.fetchCanManage",
            reason: "input",
            outcome: "notDispatched",
            inputValidation: { path: "options.preferCache", constraint: "type" },
        })
        expect(calls).toEqual([])

        // Remote failure is wrapped under roles.fetchCanManage
        ownerId = "1"
        actorRoles = ["101"]
        rolesPayload = [wireRole("20", 0)]
        expect((await run({ guildId: "20", id: "20" }, { actorUserId: "404" })).failure).toMatchObject({
            _tag: "GuildOperationError",
            operation: "roles.fetchCanManage",
            reason: "notFound",
            outcome: "rejected",
            status: 404,
        })
    },
)

test.each(modes)(
    "%s roles.fetchCanManage and members.fetchCanManage reuse enabled caches only when preferCache is true",
    async (mode) => {
        const calls: string[] = []
        stubFetchWithHostedDiscovery(async (url: string) => {
            const path = new URL(url).pathname
            calls.push(path)
            if (path === "/api/v1/guilds/20")
                return Response.json({ id: "20", owner_id: "1", name: "fixture", features: [] })
            if (path === "/api/v1/guilds/20/members/@me")
                return Response.json({
                    user: { id: "2", username: "bot", bot: true },
                    roles: ["100"],
                    joined_at: "2026-09-08T12:00:00.000Z",
                })
            if (path === "/api/v1/guilds/20/members/3")
                return Response.json({
                    user: { id: "3", username: "target" },
                    roles: ["101"],
                    joined_at: "2026-09-08T12:00:00.000Z",
                })
            if (path === "/api/v1/guilds/20/roles")
                return Response.json([wireRole("20", 0), wireRole("100", 2), wireRole("101", 1)])
            return new Response(null, { status: 404 })
        })

        const cache = { guilds: true, members: true, roles: true } as const
        if (mode === "default") {
            const client = createClient({ token: "fixture", cache })
            try {
                // Warm caches through fresh default calls
                expect(value(await client.roles.fetchCanManage({ guildId: "20", id: "101" }))).toBe(true)
                expect(value(await client.members.fetchCanManage({ guildId: "20", userId: "3" }))).toBe(true)
                expect(calls.length).toBeGreaterThan(0)

                // preferCache: true reuses guild, member and role caches with zero HTTP calls
                calls.length = 0
                expect(
                    value(await client.roles.fetchCanManage({ guildId: "20", id: "101" }, { preferCache: true })),
                ).toBe(true)
                expect(
                    value(await client.members.fetchCanManage({ guildId: "20", userId: "3" }, { preferCache: true })),
                ).toBe(true)
                expect(calls).toEqual([])

                // Evicting one needed role causes only roles.fetchAll to run under preferCache: true
                client.cache.delete("roles", "20:101")
                expect(
                    value(await client.roles.fetchCanManage({ guildId: "20", id: "101" }, { preferCache: true })),
                ).toBe(true)
                expect(calls).toEqual(["/api/v1/guilds/20/roles"])

                // Default (without preferCache) still fetches fresh
                calls.length = 0
                expect(value(await client.roles.fetchCanManage({ guildId: "20", id: "101" }))).toBe(true)
                expect(calls.length).toBe(3)

                // Closed client returns ClientClosedError even when preferCache is true
                await client.shutdown()
                const closed = await client.roles.fetchCanManage({ guildId: "20", id: "101" }, { preferCache: true })
                expect(closed.isErr() && closed.error).toMatchObject({
                    _tag: "ClientClosedError",
                    outcome: "notDispatched",
                })
            } finally {
                await client.shutdown()
            }
        } else {
            const scope = Scope.makeUnsafe()
            const client = await Effect.runPromise(createNative({ token: "fixture", cache }).pipe(Scope.provide(scope)))
            try {
                expect(await Effect.runPromise(client.roles.fetchCanManage({ guildId: "20", id: "101" }))).toBe(true)
                expect(await Effect.runPromise(client.members.fetchCanManage({ guildId: "20", userId: "3" }))).toBe(
                    true,
                )

                calls.length = 0
                expect(
                    await Effect.runPromise(
                        client.roles.fetchCanManage({ guildId: "20", id: "101" }, { preferCache: true }),
                    ),
                ).toBe(true)
                expect(
                    await Effect.runPromise(
                        client.members.fetchCanManage({ guildId: "20", userId: "3" }, { preferCache: true }),
                    ),
                ).toBe(true)
                expect(calls).toEqual([])

                client.cache.delete("roles", "20:101")
                expect(
                    await Effect.runPromise(
                        client.roles.fetchCanManage({ guildId: "20", id: "101" }, { preferCache: true }),
                    ),
                ).toBe(true)
                expect(calls).toEqual(["/api/v1/guilds/20/roles"])

                await Effect.runPromise(client.shutdown())
                const closed = await Effect.runPromiseExit(
                    client.roles.fetchCanManage({ guildId: "20", id: "101" }, { preferCache: true }),
                )
                expect(Exit.isFailure(closed)).toBe(true)
                if (Exit.isFailure(closed)) {
                    const fail = Cause.findErrorOption(closed.cause)
                    expect(fail._tag === "Some" && fail.value).toMatchObject({
                        _tag: "ClientClosedError",
                        outcome: "notDispatched",
                    })
                }
            } finally {
                await Effect.runPromise(Scope.close(scope, Exit.void))
            }
        }
    },
)

test.each(modes)("%s roles.fetchCanManage cancels cleanly", async (mode) => {
    let started = 0
    stubFetchWithHostedDiscovery(
        (_url: string, init: RequestInit) =>
            new Promise<Response>((_resolve, reject) => {
                started += 1
                init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
            }),
    )
    const controller = new AbortController()
    if (mode === "default") {
        const client = createClient({ token: "fixture" })
        try {
            const pending = client.roles.fetchCanManage({ guildId: "20", id: "101" }, { signal: controller.signal })
            await vi.waitFor(() => expect(started).toBeGreaterThan(0))
            controller.abort()
            const result = await pending
            expect(result.isErr() && result.error).toMatchObject({ _tag: "CancelledError" })
        } finally {
            await client.shutdown()
        }
    } else {
        const scope = Scope.makeUnsafe()
        const client = await Effect.runPromise(createNative({ token: "fixture" }).pipe(Scope.provide(scope)))
        try {
            const pending = Effect.runPromiseExit(client.roles.fetchCanManage({ guildId: "20", id: "101" }), {
                signal: controller.signal,
            })
            await vi.waitFor(() => expect(started).toBeGreaterThan(0))
            controller.abort()
            const exit = await pending
            expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
        } finally {
            await Effect.runPromise(Scope.close(scope, Exit.void))
        }
    }
})
