import { setImmediate as turn } from "node:timers/promises"
import { Effect } from "effect"
import { err, okAsync, type Result } from "neverthrow"
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest"
import { commands, guards, type Client, type MemberReference, type PrefixCommandRejection } from "../../../src/index.js"
import { guards as nativeGuards } from "../../../src/effect.js"
import { createTestBot as createDefaultTestBot } from "../../../src/testing.js"
import { createTestBot as createNativeTestBot } from "../../../src/effect-testing.js"
import { guardDenials } from "../../../src/internal/command-guards.js"
import { modes } from "../../support/both-apis.js"
import { settle } from "../../support/settle.js"
import {
    act,
    attach,
    commandFixture,
    configurationError,
    connect,
    createRouter,
    type RecordedCall,
} from "./command-fixture.js"

vi.mock("ws", (original) => import("../../support/ws-redirect.js").then((ws) => ws.redirectWebSocket(original)))

afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

const guildId = "40"
const botId = "99"
const actorId = "30"
const targetId = "50"

const roleWire = (id: string, position: number) => ({
    id,
    name: `role-${id}`,
    color: 0,
    position,
    permissions: "0",
    hoist: false,
    mentionable: false,
    hoist_position: null,
    unicode_emoji: null,
})

const memberWire = (id: string, roles: readonly string[], bot = false) => ({
    user: { id, username: `user-${id}`, bot },
    roles: [...roles],
    joined_at: "2026-09-08T12:00:00Z",
    nick: null,
    avatar: null,
})

interface HierarchyFixture {
    readonly ownerId?: string
    readonly actorRoles?: readonly string[]
    readonly botRoles?: readonly string[]
    readonly targetRoles?: readonly string[]
    readonly roles?: readonly ReturnType<typeof roleWire>[]
    readonly failPath?: string
    /** User IDs whose member reads answer as Fluxer does for someone outside the community */
    readonly absent?: readonly string[]
}

function hierarchyRoutes(config: HierarchyFixture = {}) {
    const roles = config.roles ?? [roleWire(guildId, 0), roleWire("101", 1), roleWire("102", 2), roleWire("103", 3)]
    const actorRoles = config.actorRoles ?? ["102"]
    const botRoles = config.botRoles ?? ["103"]
    const targetRoles = config.targetRoles ?? ["101"]
    const ownerId = config.ownerId ?? "1"
    return (call: RecordedCall): Response | undefined => {
        if (call.method !== "GET") return undefined
        if (config.failPath !== undefined && call.path === config.failPath)
            return Response.json({ message: "Unavailable", code: 0 }, { status: 500 })
        if (config.absent?.some((id) => call.path === `/api/v1/guilds/${guildId}/members/${id}`))
            return Response.json({ message: "Unknown Member", code: "UNKNOWN_MEMBER" }, { status: 404 })
        if (call.path === `/api/v1/guilds/${guildId}`)
            return Response.json({ id: guildId, owner_id: ownerId, name: "fixture", features: [], icon: null })
        if (call.path === `/api/v1/guilds/${guildId}/roles`) return Response.json(roles)
        if (call.path === `/api/v1/guilds/${guildId}/members/${actorId}`)
            return Response.json(memberWire(actorId, actorRoles))
        if (call.path === `/api/v1/guilds/${guildId}/members/${targetId}`)
            return Response.json(memberWire(targetId, targetRoles))
        if (
            call.path === `/api/v1/guilds/${guildId}/members/@me` ||
            call.path === `/api/v1/guilds/${guildId}/members/${botId}`
        )
            return Response.json(memberWire(botId, botRoles, true))
        return undefined
    }
}

describe.each(modes)("%s afterParse guards", (mode) => {
    const guardSet: typeof guards = mode === "default" ? guards : (nativeGuards as unknown as typeof guards)

    test("runs guard, converts arguments, runs afterParse list in order, claims cooldown and then executes", async () => {
        const remote = await commandFixture()
        const connected = await connect(mode)
        const trace: string[] = []
        const seenValues: unknown[] = []
        const router = createRouter(mode, { prefix: "!" }).register({
            name: "promote",
            arguments: { count: { type: "integer" } },
            guard: (context: { values?: unknown }) =>
                act(mode, () => {
                    trace.push(`guard:${"values" in context ? "hasValues" : "raw"}`)
                    return true
                }),
            afterParse: [
                ({ values }: { values: { count: number } }) =>
                    act(mode, () => {
                        trace.push(`afterParse1:${values.count}`)
                        return true
                    }),
                ({ values }: { values: { count: number } }) =>
                    act(mode, () => {
                        trace.push(`afterParse2:${values.count}`)
                        seenValues.push(values)
                        return true
                    }),
            ],
            cooldown: {
                durationMs: 60_000,
                key: ({ values }: { values: { count: number } }) => {
                    trace.push(`cooldownKey:${values.count}`)
                    return String(values.count)
                },
            },
            execute: ({ values }: { values: { count: number } }) =>
                act(mode, () => {
                    trace.push(`execute:${values.count}`)
                }),
        })
        const reports = await attach(connected, router)

        remote.deliver("!promote 7", { guildId })
        await vi.waitFor(() => expect(trace).toHaveLength(5))
        expect(trace).toEqual(["guard:raw", "afterParse1:7", "afterParse2:7", "cooldownKey:7", "execute:7"])
        expect(seenValues).toEqual([{ count: 7 }])
        expect(reports).toEqual([])
    })

    test("afterParse denial emits CommandGuardRejected, invokes onReject without values, skips remaining guards, execute and cooldown", async () => {
        const remote = await commandFixture()
        const connected = await connect(mode)
        const executed: number[] = []
        const secondRan: number[] = []
        const rejections: { rejection: PrefixCommandRejection; hasValues: boolean }[] = []

        const router = createRouter(mode, { prefix: "!" }).register({
            name: "limit",
            arguments: { count: { type: "integer" } },
            cooldown: { durationMs: 60_000, per: "user" },
            afterParse: [
                ({ values }: { values: { count: number } }) =>
                    act(mode, () => {
                        if (values.count < 0) return false
                        if (values.count > 10) return { deny: "Limit is 10" }
                        return true
                    }),
                ({ values }: { values: { count: number } }) =>
                    act(mode, () => {
                        secondRan.push(values.count)
                        return true
                    }),
            ],
            onReject: (context: object, rejection: PrefixCommandRejection) =>
                act(mode, () => {
                    rejections.push({ rejection, hasValues: "values" in context })
                }),
            execute: ({ values }: { values: { count: number } }) =>
                act(mode, () => {
                    executed.push(values.count)
                }),
        })
        const reports = await attach(connected, router)

        // Reasoned denial does not run second guard, execute or consume cooldown
        remote.deliver("!limit 20", { guildId })
        await vi.waitFor(() => expect(rejections).toHaveLength(1))
        expect(rejections[0]).toEqual({
            rejection: { _tag: "CommandGuardRejected", reason: "Limit is 10" },
            hasValues: false,
        })
        expect(secondRan).toEqual([])
        expect(executed).toEqual([])

        // Silent denial (false) also emits CommandGuardRejected without a reason and leaves cooldown untouched
        remote.deliver("!limit -1", { guildId })
        await vi.waitFor(() => expect(rejections).toHaveLength(2))
        expect(rejections[1]).toEqual({
            rejection: { _tag: "CommandGuardRejected", reason: undefined },
            hasValues: false,
        })

        // Immediately following valid call succeeds because neither denial consumed the 60s cooldown
        remote.deliver("!limit 5", { guildId })
        await vi.waitFor(() => expect(executed).toEqual([5]))
        expect(secondRan).toEqual([5])

        // A second valid call now hits the cooldown that the allowed call claimed
        remote.deliver("!limit 6", { guildId })
        await vi.waitFor(() => expect(rejections).toHaveLength(3))
        expect(rejections[2]?.rejection._tag).toBe("CommandCooldownActive")
        expect(reports).toEqual([])
    })

    test("onReject reply sends afterParse denial reason with suppression, and stays silent for false", async () => {
        const remote = await commandFixture()
        const connected = await connect(mode)
        const router = createRouter(mode, { prefix: "!", onReject: "reply" }).register({
            name: "check",
            arguments: { value: { type: "text" } },
            afterParse: ({ values }: { values: { value: string } }) =>
                act(mode, () => {
                    if (values.value === "silent") return false
                    if (values.value === "blocked") return { deny: "Blocked value" }
                    return true
                }),
            execute: () => act(mode, () => undefined),
        })
        const reports = await attach(connected, router)

        remote.deliver("!check silent", { guildId })
        remote.deliver("!check blocked", { guildId })
        remote.deliver("!check blocked", { guildId })
        await vi.waitFor(() => expect(remote.replies()).toEqual(["Blocked value"]))
        // Let the second blocked denial finish; 5-second suppression keeps the reply count at 1
        await vi.waitFor(() => expect(connected.logs.withCode("commands.rejected")).toHaveLength(3))
        expect(remote.replies()).toEqual(["Blocked value"])
        expect(reports).toEqual([])
    })

    test("pre-parse guard denial and argument rejection skip afterParse", async () => {
        const remote = await commandFixture()
        const connected = await connect(mode)
        let afterParseCalls = 0
        const rejections: PrefixCommandRejection[] = []
        const router = createRouter(mode, { prefix: "!" }).register({
            name: "gated",
            guard: guardSet.guildOnly(),
            arguments: { count: { type: "integer" } },
            afterParse: () =>
                act(mode, () => {
                    afterParseCalls += 1
                    return true
                }),
            onReject: (_context: unknown, rejection: PrefixCommandRejection) =>
                act(mode, () => {
                    rejections.push(rejection)
                }),
            execute: () => act(mode, () => undefined),
        })
        await attach(connected, router)

        // DM fails pre-parse guard
        remote.deliver("!gated 5")
        // Non-integer fails argument conversion
        remote.deliver("!gated nope", { guildId })
        await vi.waitFor(() => expect(rejections).toHaveLength(2))
        expect(rejections.map((item) => item._tag)).toEqual(["CommandGuardRejected", "CommandArgumentRejected"])
        expect(afterParseCalls).toBe(0)
    })

    test("validates afterParse at registration and reports runtime failures with the command name", async () => {
        const router = createRouter(mode, { prefix: "!" })
        const badNonFn = configurationError(() =>
            router.register({ name: "a", afterParse: "nope" as never, execute: () => act(mode, () => undefined) }),
        )
        expect(badNonFn.field).toBe("commands")

        const badElement = configurationError(() =>
            router.register({ name: "b", afterParse: [123 as never], execute: () => act(mode, () => undefined) }),
        )
        expect(badElement.field).toBe("commands")

        const sparse = new Array(1)
        const badSparse = configurationError(() =>
            router.register({ name: "c", afterParse: sparse as never, execute: () => act(mode, () => undefined) }),
        )
        expect(badSparse.field).toBe("commands")

        const remote = await commandFixture()
        const connected = await connect(mode)
        const failure = new Error("afterParse exploded")
        let executed = 0
        const wired = router
            .register({
                name: "badverdict",
                afterParse: () => act(mode, () => 42 as never),
                execute: () => act(mode, () => void (executed += 1)),
            })
            .register({
                name: "boom",
                cooldown: { durationMs: 60_000 },
                afterParse: () => (mode === "default" ? err(failure) : Effect.fail(failure)),
                execute: () => act(mode, () => void (executed += 1)),
            })
        const reports = await attach(connected, wired)

        remote.deliver("!badverdict", { guildId })
        remote.deliver("!boom", { guildId })
        await vi.waitFor(() => expect(reports).toHaveLength(2))
        expect(reports.map((report) => report.command).toSorted()).toEqual(["badverdict", "boom"])
        expect(executed).toBe(0)
    })

    test("guards.canManage allows when both actor and bot outrank target, and denies appropriately", async () => {
        // Case 1: Both actor (pos 2) and bot (pos 3) outrank target (pos 1) -> allowed
        const allowFixture = await commandFixture(hierarchyRoutes())
        const allowConnected = await connect(mode)
        const executed: string[] = []
        const allowRouter = createRouter(mode, { prefix: "!", onReject: "reply" }).registerMany({
            kick: {
                guard: guardSet.guildOnly(),
                arguments: { member: { type: "member" } },
                afterParse: guardSet.canManage("member"),
                execute: ({ values }: { values: { member: { userId: string } } }) =>
                    act(mode, () => void executed.push(values.member.userId)),
            },
        })
        const allowReports = await attach(allowConnected, allowRouter)
        allowFixture.deliver(`!kick <@${targetId}>`, { guildId, authorId: actorId })
        await vi.waitFor(() => expect(executed).toEqual([targetId]))
        expect(allowFixture.replies()).toEqual([])
        expect(allowReports).toEqual([])

        // Shared hierarchy workflow fetches guild, roles, target, actor and bot at most once each (5 GET calls, not 8)
        const getPaths = allowFixture.calls.filter((call) => call.method === "GET").map((call) => call.path)
        expect(getPaths).toHaveLength(5)
        expect(new Set(getPaths)).toEqual(
            new Set([
                `/api/v1/guilds/${guildId}`,
                `/api/v1/guilds/${guildId}/roles`,
                `/api/v1/guilds/${guildId}/members/${targetId}`,
                `/api/v1/guilds/${guildId}/members/${actorId}`,
                `/api/v1/guilds/${guildId}/members/@me`,
            ]),
        )
    })

    test("guards.canManage deduplicates when actor targets themselves and falls back for synthetic mock clients", async () => {
        // When actor === target, actor member is fetched once (4 GET calls total, not 5 or 8) and Fluxer hierarchy allows self-management when bot outranks target
        const selfFixture = await commandFixture(
            hierarchyRoutes({ actorRoles: ["102"], botRoles: ["103"], targetRoles: ["102"] }),
        )
        const selfConnected = await connect(mode)
        const executed: string[] = []
        await attach(
            selfConnected,
            createRouter(mode, { prefix: "!" }).register({
                name: "kick",
                arguments: { member: { type: "member" } },
                afterParse: guardSet.canManage("member"),
                execute: ({ values }: { values: { member: { userId: string } } }) =>
                    act(mode, () => void executed.push(values.member.userId)),
            }),
        )
        selfFixture.deliver(`!kick <@${actorId}>`, { guildId, authorId: actorId })
        await vi.waitFor(() => expect(executed).toEqual([actorId]))
        const selfGets = selfFixture.calls.filter((call) => call.method === "GET").map((call) => call.path)
        expect(selfGets).toHaveLength(4)

        // Synthetic mock client without an internal ClientOwner still works through client.members.fetchCanManage
        const calls: Array<{ readonly actor: string | undefined; readonly target: string }> = []
        const mockClient = {
            members: {
                fetchCanManage: (
                    member: { readonly guildId: string; readonly userId: string },
                    options?: { readonly actorUserId?: string },
                ) => {
                    calls.push({ actor: options?.actorUserId, target: member.userId })
                    return mode === "default" ? okAsync(true) : Effect.succeed(true)
                },
            },
        }
        const guard = guardSet.canManage("member")
        const context = {
            client: mockClient,
            message: { guildId, author: { id: actorId } },
            values: { member: { guildId, userId: targetId } },
            signal: new AbortController().signal,
        }
        const verdict =
            mode === "default"
                ? await (guard as (input: unknown) => Promise<unknown>)(context)
                : await Effect.runPromise(
                      (guard as unknown as (input: unknown) => Effect.Effect<unknown, unknown>)(context),
                  )
        expect(verdict).toBe(true)
        expect(calls).toEqual([
            { actor: actorId, target: targetId },
            { actor: undefined, target: targetId },
        ])
    })

    test("guards.canManage denies actor-outranked first and bot-outranked second", async () => {
        // Target (pos 3) outranks BOTH actor (pos 1) and bot (pos 2): actor denial takes precedence
        const bothFail = await commandFixture(
            hierarchyRoutes({ actorRoles: ["101"], botRoles: ["102"], targetRoles: ["103"] }),
        )
        const connectedA = await connect(mode)
        let ranA = 0
        const routerA = createRouter(mode, { prefix: "!", onReject: "reply" }).register({
            name: "kick",
            arguments: { target: { type: "member" } },
            afterParse: guardSet.canManage("target"),
            execute: () => act(mode, () => void (ranA += 1)),
        })
        const reportsA = await attach(connectedA, routerA)
        bothFail.deliver(`!kick <@${targetId}>`, { guildId, authorId: actorId })
        await vi.waitFor(() => expect(bothFail.replies()).toEqual([guardDenials.cannotManageActor]))
        expect(ranA).toBe(0)
        expect(reportsA).toEqual([])

        // Actor is guild owner (outranks target pos 3), while bot (pos 2) does not -> bot denial
        const botFail = await commandFixture(
            hierarchyRoutes({ ownerId: actorId, actorRoles: [], botRoles: ["102"], targetRoles: ["103"] }),
        )
        const connectedB = await connect(mode)
        let ranB = 0
        const routerB = createRouter(mode, { prefix: "!", onReject: "reply" }).register({
            name: "kick",
            arguments: { target: { type: "member" } },
            afterParse: guardSet.canManage("target"),
            execute: () => act(mode, () => void (ranB += 1)),
        })
        const reportsB = await attach(connectedB, routerB)
        botFail.deliver(`!kick <@${targetId}>`, { guildId, authorId: actorId })
        await vi.waitFor(() => expect(botFail.replies()).toEqual([guardDenials.cannotManageBot]))
        expect(ranB).toBe(0)
        expect(reportsB).toEqual([])
    })

    test("guards.canManage checkBot: false and checkActor: false skip the disabled check", async () => {
        // Actor (pos 3) outranks target (pos 2), bot (pos 1) does NOT -> checkBot: false allows and skips @me fetch
        const actorOnlyFixture = await commandFixture(
            hierarchyRoutes({ actorRoles: ["103"], botRoles: ["101"], targetRoles: ["102"] }),
        )
        const connectedA = await connect(mode)
        let ranA = 0
        await attach(
            connectedA,
            createRouter(mode, { prefix: "!" }).register({
                name: "kick",
                arguments: { member: { type: "member" } },
                afterParse: guardSet.canManage("member", { checkBot: false }),
                execute: () => act(mode, () => void (ranA += 1)),
            }),
        )
        actorOnlyFixture.deliver(`!kick <@${targetId}>`, { guildId, authorId: actorId })
        await vi.waitFor(() => expect(ranA).toBe(1))
        expect(actorOnlyFixture.calls.some((call) => call.path.endsWith("/members/@me"))).toBe(false)

        // Bot (pos 3) outranks target (pos 2), actor (pos 1) does NOT -> checkActor: false allows and skips actor fetch
        const botOnlyFixture = await commandFixture(
            hierarchyRoutes({ actorRoles: ["101"], botRoles: ["103"], targetRoles: ["102"] }),
        )
        const connectedB = await connect(mode)
        let ranB = 0
        await attach(
            connectedB,
            createRouter(mode, { prefix: "!" }).register({
                name: "kick",
                arguments: { member: { type: "member" } },
                afterParse: guardSet.canManage("member", { checkActor: false }),
                execute: () => act(mode, () => void (ranB += 1)),
            }),
        )
        botOnlyFixture.deliver(`!kick <@${targetId}>`, { guildId, authorId: actorId })
        await vi.waitFor(() => expect(ranB).toBe(1))
        expect(botOnlyFixture.calls.some((call) => call.path.endsWith(`/members/${actorId}`))).toBe(false)
    })

    /** Run one guarded command and return whether it executed, its replies and the reported failures */
    async function runGuarded(routes: Parameters<typeof commandFixture>[0], options?: object, target = targetId) {
        const remote = await commandFixture(routes)
        const connected = await connect(mode)
        let executed = 0
        const reports = await attach(
            connected,
            createRouter(mode, { prefix: "!", onReject: "reply" }).register({
                name: "ban",
                arguments: { member: { type: "member" } },
                afterParse: guardSet.canManage("member", options),
                execute: () => act(mode, () => void (executed += 1)),
            }),
        )
        remote.deliver(`!ban <@${target}>`, { guildId, authorId: actorId })
        await vi.waitFor(() => expect(executed + remote.replies().length + reports.length).toBe(1))
        return { executed, replies: remote.replies(), reports, calls: remote.calls }
    }

    test.each([[undefined], [{ checkBot: false }], [{ checkActor: false }], [{ preferCache: false }]])(
        "guards.canManage with %j lets a command reach someone who left the community",
        async (options) => {
            const { executed, replies, reports } = await runGuarded(hierarchyRoutes({ absent: [targetId] }), options)
            expect({ executed, replies, reports }).toEqual({ executed: 1, replies: [], reports: [] })
        },
    )

    test("guards.canManage passes no one unless Fluxer says that exactly the target is missing", async () => {
        const memberPath = (id: string) => `/api/v1/guilds/${guildId}/members/${id}`
        const base = hierarchyRoutes({ absent: [targetId] })
        const refusing = (path: string, status: number, code: string) => (call: RecordedCall) =>
            call.method === "GET" && call.path === path
                ? Response.json({ message: "No", code }, { status })
                : base(call)
        const present = hierarchyRoutes()
        let targetReads = 0
        const rows: readonly (readonly [string, Parameters<typeof runGuarded>[0], string?])[] = [
            ["the invoking member is missing too", hierarchyRoutes({ absent: [targetId, actorId] })],
            ["only the invoking member is missing", hierarchyRoutes({ absent: [actorId] })],
            ["the invoking member names themselves and left", hierarchyRoutes({ absent: [actorId] }), actorId],
            ["only the bot is missing", hierarchyRoutes({ absent: ["@me"] })],
            ["the community is unknown", refusing(memberPath(targetId), 404, "UNKNOWN_GUILD")],
            ["the user is unknown", refusing(memberPath(targetId), 404, "UNKNOWN_USER")],
            ["reading the target is forbidden", refusing(memberPath(targetId), 403, "MISSING_ACCESS")],
            ["reading the target fails", refusing(memberPath(targetId), 500, "GENERAL_ERROR")],
            [
                "the target joins again before the second read",
                (call) => {
                    if (call.path === memberPath(targetId) && ++targetReads === 1) return base(call)
                    return present(call)
                },
            ],
        ]
        for (const [name, routes, target] of rows) {
            const { executed, reports } = await runGuarded(routes, undefined, target)
            expect([name, executed, reports.length]).toEqual([name, 0, 1])
            vi.unstubAllGlobals()
        }
    })

    test("guards.canManage allows omitted optional member without requests and denies direct messages", async () => {
        const remote = await commandFixture()
        const connected = await connect(mode)
        const executed: unknown[] = []
        const rejected: PrefixCommandRejection[] = []
        const router = createRouter(mode, { prefix: "!" }).register({
            name: "inspect",
            arguments: { member: { type: "member", optional: true } },
            afterParse: guardSet.canManage("member"),
            onReject: (_context: unknown, rejection: PrefixCommandRejection) =>
                act(mode, () => void rejected.push(rejection)),
            execute: ({ values }: { values: { member: unknown } }) =>
                act(mode, () => void executed.push(values.member)),
        })
        const reports = await attach(connected, router)

        // In DM (no guildId), denies with guildOnly without HTTP traffic
        remote.deliver("!inspect", { authorId: actorId })
        await vi.waitFor(() => expect(rejected).toHaveLength(1))
        expect(rejected[0]).toEqual({
            _tag: "CommandGuardRejected",
            reason: guardDenials.guildOnly,
        })

        // In guild with optional member omitted, allows without HTTP traffic
        remote.deliver("!inspect", { guildId, authorId: actorId })
        await vi.waitFor(() => expect(executed).toEqual([undefined]))
        expect(remote.calls).toEqual([])
        expect(reports).toEqual([])
    })

    test("guards.canManage respects preferCache and reports fetch failures and runtime misuse with command name", async () => {
        const remote = await commandFixture(
            hierarchyRoutes({ failPath: `/api/v1/guilds/${guildId}/members/${targetId}` }),
        )
        const connected = await connect(mode)
        let executed = 0
        const router = createRouter(mode, { prefix: "!" })
            .register({
                name: "failfetch",
                arguments: { member: { type: "member" } },
                afterParse: guardSet.canManage("member", { preferCache: false }),
                execute: () => act(mode, () => void (executed += 1)),
            })
            .register({
                name: "preparse",
                guard: guardSet.canManage("member") as never,
                execute: () => act(mode, () => void (executed += 1)),
            })
            .register({
                name: "missingarg",
                arguments: { other: { type: "text" } },
                afterParse: guardSet.canManage("member") as never,
                execute: () => act(mode, () => void (executed += 1)),
            })
            .register({
                name: "wrongtype",
                arguments: { member: { type: "text" } },
                afterParse: guardSet.canManage("member") as never,
                execute: () => act(mode, () => void (executed += 1)),
            })
        const reports = await attach(connected, router)

        remote.deliver(`!failfetch <@${targetId}>`, { guildId, authorId: actorId })
        remote.deliver("!preparse", { guildId, authorId: actorId })
        remote.deliver("!missingarg hello", { guildId, authorId: actorId })
        remote.deliver("!wrongtype hello", { guildId, authorId: actorId })
        await vi.waitFor(() => expect(reports).toHaveLength(4))
        expect(reports.map((report) => report.command).toSorted()).toEqual([
            "failfetch",
            "missingarg",
            "preparse",
            "wrongtype",
        ])
        expect(executed).toBe(0)
    })

    test("guards.canManage validates argumentName and options at creation time", () => {
        expect(configurationError(() => guardSet.canManage("" as never)).field).toBe("command")
        expect(configurationError(() => guardSet.canManage("   ")).field).toBe("command")
        expect(configurationError(() => guardSet.canManage(123 as never)).field).toBe("command")
        expect(configurationError(() => guardSet.canManage("member", null as never)).field).toBe("command")
        expect(configurationError(() => guardSet.canManage("member", [] as never)).field).toBe("command")
        expect(configurationError(() => guardSet.canManage("member", { extra: true } as never)).field).toBe("command")
        const sym = Symbol("x")
        expect(configurationError(() => guardSet.canManage("member", { [sym]: true } as never)).field).toBe("command")
        expect(configurationError(() => guardSet.canManage("member", { checkBot: "yes" as never })).field).toBe(
            "command",
        )
        expect(configurationError(() => guardSet.canManage("member", { checkActor: 1 as never })).field).toBe("command")
        expect(configurationError(() => guardSet.canManage("member", { preferCache: 0 as never })).field).toBe(
            "command",
        )
        expect(
            configurationError(() => guardSet.canManage("member", { checkBot: false, checkActor: false })).field,
        ).toBe("command")
    })

    test("guards.canManage uses enabled caches by default and bypasses them with preferCache: false", async () => {
        if (mode === "default") {
            const testBot = createDefaultTestBot({
                cache: { guilds: true, roles: true, members: true },
                commands: {
                    prefix: "!",
                    commands: {
                        cached: {
                            arguments: { member: { type: "member" } },
                            afterParse: guards.canManage("member"),
                            execute: ({ reply }) => reply("ok"),
                        },
                        fresh: {
                            arguments: { member: { type: "member" } },
                            afterParse: guards.canManage("member", { preferCache: false }),
                            execute: ({ reply }) => reply("ok"),
                        },
                    },
                },
            })
            onTestFinished(() => testBot.shutdown())
            const { fixtures, rest } = testBot
            const { guild, user } = fixtures.ids
            const target = fixtures.nextId()
            const modRole = fixtures.role({ name: "Mod", position: 2 })
            const botRole = fixtures.role({ name: "Bot", position: 3 })
            const targetRole = fixtures.role({ name: "Member", position: 1 })
            rest.respond(`GET /guilds/${guild}`, { body: fixtures.guild({ owner_id: fixtures.nextId() }) })
            rest.respond(`GET /guilds/${guild}/roles`, {
                body: [fixtures.role({ id: guild }), modRole, botRole, targetRole],
            })
            rest.respond(`GET /guilds/${guild}/members/${user}`, {
                body: fixtures.member({ user: fixtures.user({ id: user }), roles: [modRole.id] }),
            })
            rest.respond(`GET /guilds/${guild}/members/@me`, {
                body: fixtures.member({ user: fixtures.botUser(), roles: [botRole.id] }),
            })
            rest.respond(`GET /guilds/${guild}/members/${target}`, {
                body: fixtures.member({ user: fixtures.user({ id: target }), roles: [targetRole.id] }),
            })
            await testBot.ready()

            const readPaths = () =>
                testBot
                    .requests()
                    .filter((request) => request.method === "GET")
                    .map((request) => request.path)
            await testBot.say(`!cached <@${target}>`)
            const afterWarmup = readPaths()
            expect(afterWarmup.length).toBeGreaterThan(0)

            // Once populated, cached calls reuse guild, roles, actor, bot and target with zero extra GET reads
            await testBot.say(`!cached <@${target}>`)
            const afterSecond = readPaths()
            await testBot.say(`!cached <@${target}>`)
            expect(readPaths().slice(afterSecond.length)).toEqual([])

            // preferCache: false fetches remotely again
            await testBot.say(`!fresh <@${target}>`)
            expect(readPaths().length).toBeGreaterThan(afterSecond.length)
            expect(testBot.failures()).toEqual([])
            return
        }

        await settle(
            Effect.scoped(
                Effect.gen(function* () {
                    const testBot = yield* createNativeTestBot({
                        cache: { guilds: true, roles: true, members: true },
                        commands: {
                            prefix: "!",
                            commands: {
                                cached: {
                                    arguments: { member: { type: "member" } },
                                    afterParse: nativeGuards.canManage("member"),
                                    execute: ({ reply }) => reply("ok"),
                                },
                                fresh: {
                                    arguments: { member: { type: "member" } },
                                    afterParse: nativeGuards.canManage("member", { preferCache: false }),
                                    execute: ({ reply }) => reply("ok"),
                                },
                            },
                        },
                    })
                    const { fixtures, rest } = testBot
                    const { guild, user } = fixtures.ids
                    const target = fixtures.nextId()
                    const modRole = fixtures.role({ name: "Mod", position: 2 })
                    const botRole = fixtures.role({ name: "Bot", position: 3 })
                    const targetRole = fixtures.role({ name: "Member", position: 1 })
                    rest.respond(`GET /guilds/${guild}`, { body: fixtures.guild({ owner_id: fixtures.nextId() }) })
                    rest.respond(`GET /guilds/${guild}/roles`, {
                        body: [fixtures.role({ id: guild }), modRole, botRole, targetRole],
                    })
                    rest.respond(`GET /guilds/${guild}/members/${user}`, {
                        body: fixtures.member({ user: fixtures.user({ id: user }), roles: [modRole.id] }),
                    })
                    rest.respond(`GET /guilds/${guild}/members/@me`, {
                        body: fixtures.member({ user: fixtures.botUser(), roles: [botRole.id] }),
                    })
                    rest.respond(`GET /guilds/${guild}/members/${target}`, {
                        body: fixtures.member({ user: fixtures.user({ id: target }), roles: [targetRole.id] }),
                    })
                    yield* testBot.ready()

                    const readPaths = () =>
                        testBot
                            .requests()
                            .filter((request) => request.method === "GET")
                            .map((request) => request.path)
                    yield* testBot.say(`!cached <@${target}>`)
                    const afterWarmup = readPaths()
                    expect(afterWarmup.length).toBeGreaterThan(0)

                    yield* testBot.say(`!cached <@${target}>`)
                    const afterSecond = readPaths()
                    yield* testBot.say(`!cached <@${target}>`)
                    expect(readPaths().slice(afterSecond.length)).toEqual([])

                    yield* testBot.say(`!fresh <@${target}>`)
                    expect(readPaths().length).toBeGreaterThan(afterSecond.length)
                    expect(testBot.failures()).toEqual([])
                }),
            ),
        )
    })

    test("createTestBot runs afterParse guards including guards.canManage end to end", async () => {
        if (mode === "default") {
            const testBot = createDefaultTestBot({
                commands: {
                    prefix: "!",
                    commands: {
                        kick: {
                            guard: guards.guildOnly(),
                            arguments: { member: { type: "member" } },
                            afterParse: guards.canManage("member"),
                            execute: ({ message, values, reply }) =>
                                reply(`${message.guildId}:${values.member.userId}`),
                        },
                    },
                },
            })
            onTestFinished(() => testBot.shutdown())
            const { fixtures, rest } = testBot
            const { guild, user } = fixtures.ids
            const target = fixtures.nextId()
            const modRole = fixtures.role({ name: "Mod", position: 2 })
            const botRole = fixtures.role({ name: "Bot", position: 3 })
            const targetRole = fixtures.role({ name: "Member", position: 1 })
            rest.respond(`GET /guilds/${guild}`, { body: fixtures.guild({ owner_id: fixtures.nextId() }) })
            rest.respond(`GET /guilds/${guild}/roles`, {
                body: [fixtures.role({ id: guild }), modRole, botRole, targetRole],
            })
            rest.respond(`GET /guilds/${guild}/members/${user}`, {
                body: fixtures.member({ user: fixtures.user({ id: user }), roles: [modRole.id] }),
            })
            rest.respond(`GET /guilds/${guild}/members/@me`, {
                body: fixtures.member({ user: fixtures.botUser(), roles: [botRole.id] }),
            })
            rest.respond(`GET /guilds/${guild}/members/${target}`, {
                body: fixtures.member({ user: fixtures.user({ id: target }), roles: [targetRole.id] }),
            })
            await testBot.ready()
            const replies = await testBot.say(`!kick <@${target}>`)
            expect(testBot.failures()).toEqual([])
            expect(replies.map((item) => item.content)).toEqual([`${guild}:${target}`])
            return
        }

        const replies = await settle(
            Effect.scoped(
                Effect.gen(function* () {
                    const testBot = yield* createNativeTestBot({
                        commands: {
                            prefix: "!",
                            commands: {
                                kick: {
                                    guard: nativeGuards.guildOnly(),
                                    arguments: { member: { type: "member" } },
                                    afterParse: nativeGuards.canManage("member"),
                                    execute: ({ message, values, reply }) =>
                                        reply(`${message.guildId}:${values.member.userId}`),
                                },
                            },
                        },
                    })
                    const { fixtures, rest } = testBot
                    const { guild, user } = fixtures.ids
                    const target = fixtures.nextId()
                    const modRole = fixtures.role({ name: "Mod", position: 2 })
                    const botRole = fixtures.role({ name: "Bot", position: 3 })
                    const targetRole = fixtures.role({ name: "Member", position: 1 })
                    rest.respond(`GET /guilds/${guild}`, { body: fixtures.guild({ owner_id: fixtures.nextId() }) })
                    rest.respond(`GET /guilds/${guild}/roles`, {
                        body: [fixtures.role({ id: guild }), modRole, botRole, targetRole],
                    })
                    rest.respond(`GET /guilds/${guild}/members/${user}`, {
                        body: fixtures.member({ user: fixtures.user({ id: user }), roles: [modRole.id] }),
                    })
                    rest.respond(`GET /guilds/${guild}/members/@me`, {
                        body: fixtures.member({ user: fixtures.botUser(), roles: [botRole.id] }),
                    })
                    rest.respond(`GET /guilds/${guild}/members/${target}`, {
                        body: fixtures.member({ user: fixtures.user({ id: target }), roles: [targetRole.id] }),
                    })
                    yield* testBot.ready()
                    const out = yield* testBot.say(`!kick <@${target}>`)
                    expect(testBot.failures()).toEqual([])
                    return out.map((item) => item.content)
                }),
            ),
        )
        expect(replies).toHaveLength(1)
        expect(replies[0]).toMatch(/^\d+:\d+$/)
    })
})

test("default multi-afterParse commands do not run subsequent afterParse guards after cancellation", async () => {
    const remote = await commandFixture()
    const connected = await connect("default")
    const firstEntered = Promise.withResolvers<void>()
    const releaseFirst = Promise.withResolvers<boolean>()
    let guardSignal: AbortSignal | undefined
    let secondCalls = 0
    let executeCalls = 0
    const router = commands.create({ prefix: "!" }).register({
        name: "limit",
        arguments: { count: { type: "integer" } },
        afterParse: [
            (context) => {
                guardSignal = context.signal
                firstEntered.resolve()
                return releaseFirst.promise
            },
            () => {
                secondCalls++
                return true
            },
        ],
        execute: () => {
            executeCalls++
        },
    })
    const subscription = router.attach(connected.client)

    remote.deliver("!limit 5", { guildId })
    await firstEntered.promise
    expect(guardSignal!.aborted).toBe(false)

    subscription.close()
    expect((await subscription.waitForClose()).isOk()).toBe(true)
    expect(guardSignal!.aborted).toBe(true)

    releaseFirst.resolve(true)
    for (let index = 0; index < 5; index++) await turn()
    expect(secondCalls).toBe(0)
    expect(executeCalls).toBe(0)
})

test("a guarded action that needs a member still fails for someone who left", async () => {
    const outcomes: Record<string, boolean> = {}
    const guarded = (name: string, action: (client: Client, target: MemberReference) => unknown) => ({
        arguments: { member: { type: "member" as const } },
        afterParse: guards.canManage("member"),
        execute: async ({ client, values }: { client: Client; values: { member: MemberReference } }) => {
            outcomes[name] = ((await action(client, values.member)) as Result<unknown, unknown>).isOk()
        },
    })
    const bot = createDefaultTestBot({
        commands: {
            prefix: "!",
            commands: {
                ban: guarded("ban", (client, target) => client.members.ban(target)),
                kick: guarded("kick", (client, target) => client.members.kick(target)),
                timeout: guarded("timeout", (client, target) => client.members.timeout(target, 60_000)),
            },
        },
        world: { botPermissions: 8n },
    })
    onTestFinished(() => bot.shutdown())
    await bot.ready()
    const left = bot.world!.personas.member.user!.id
    expect((await bot.client.members.kick({ guildId: bot.world!.guild.id, userId: left })).isOk()).toBe(true)
    for (const name of ["kick", "timeout", "ban"]) await bot.say(`!${name} <@${left}>`, { persona: "owner" })
    expect(outcomes).toEqual({ kick: false, timeout: false, ban: true })
})
