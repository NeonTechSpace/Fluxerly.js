import { setImmediate as turn } from "node:timers/promises"
import { Effect, Exit, Scope } from "effect"
import { err } from "neverthrow"
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest"
import { commands, guards, Permissions, type PermissionName, type PrefixCommandRejection } from "../../../src/index.js"
import { guards as nativeGuards } from "../../../src/effect.js"
import { createTestClient as createDefaultTestClient, fixtures } from "../../../src/testing.js"
import { createTestClient as createNativeTestClient } from "../../../src/effect-testing.js"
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
const moderator = String(Permissions.ManageMessages | Permissions.SendMessages)
const guildWire = { id: guildId, owner_id: "99", name: "fixture", features: [], icon: null }
const channelWire = {
    id: "20",
    guild_id: guildId,
    type: 0,
    name: "general",
    position: 0,
    parent_id: null,
    topic: null,
    last_message_id: null,
    last_pin_timestamp: null,
    rate_limit_per_user: 0,
    nsfw: false,
    permission_overwrites: [],
}
const roleWire = (id: string, permissions: string) => ({
    id,
    name: `role-${id}`,
    color: 0,
    position: 1,
    permissions,
    hoist: false,
    mentionable: false,
    hoist_position: null,
    unicode_emoji: null,
})
const memberWire = {
    user: { id: "30", username: "fixture", bot: false },
    roles: ["41"],
    joined_at: "2026-09-08T12:00:00Z",
    nick: null,
    avatar: null,
}

/** Answer the four permission reads for guild 40, where member 30 holds ManageMessages through role 41 */
function permissionRoutes(call: RecordedCall): Response | undefined {
    if (call.method !== "GET") return undefined
    if (call.path === `/api/v1/guilds/${guildId}`) return Response.json(guildWire)
    if (call.path === `/api/v1/guilds/${guildId}/members/30`) return Response.json(memberWire)
    if (call.path === `/api/v1/guilds/${guildId}/roles`)
        return Response.json([roleWire(guildId, "0"), roleWire("41", moderator)])
    if (call.path === "/api/v1/channels/20") return Response.json(channelWire)
    return undefined
}

/** A one-to-one conversation between the bot and member 30 */
const directMessageWire = (id: string) => ({
    id,
    type: 1,
    recipients: [
        {
            id: "30",
            username: "fixture",
            discriminator: "0001",
            global_name: null,
            avatar: null,
            avatar_color: null,
            flags: 0,
        },
    ],
    last_message_id: null,
})

/** A current-application response owned by the given user */
const applicationWire = (ownerId: string) => ({
    id: "1750000000000000000",
    name: "Fixture bot",
    icon: null,
    description: null,
    bot_public: true,
    bot_require_code_grant: false,
    verify_key: "compatibility-placeholder",
    owner: {
        id: ownerId,
        username: "owner",
        discriminator: "0001",
        global_name: null,
        avatar: null,
        avatar_color: null,
        flags: 0,
    },
})

/** A guild text channel whose wire data carries no permission_overwrites field */
const { permission_overwrites: _omitted, ...channelWithoutOverwrites } = channelWire

/** Answer a channel read with a private conversation, a guild channel or a failure, by channel ID */
function channelKinds(call: RecordedCall): Response | undefined {
    if (call.method !== "GET") return undefined
    for (const id of ["20", "21"])
        if (call.path === `/api/v1/channels/${id}`) return Response.json(directMessageWire(id))
    for (const id of ["22", "23"])
        if (call.path === `/api/v1/channels/${id}`) return Response.json({ ...channelWire, id })
    if (call.path === "/api/v1/channels/24") return Response.json({ message: "Internal", code: 0 }, { status: 400 })
    return undefined
}

/**
 * Answer thread reads: Thread 25 in channel 20, and thread 27 in channel 26, whose overwrite denies role 41
 * SendMessagesInThreads. Role 41 grants ManageMessages, SendMessages and SendMessagesInThreads
 */
function threadRoutes(call: RecordedCall): Response | undefined {
    if (call.method !== "GET") return undefined
    const { ManageMessages, SendMessages, SendMessagesInThreads } = Permissions
    if (call.path === `/api/v1/guilds/${guildId}/roles`)
        return Response.json([
            roleWire(guildId, "0"),
            roleWire("41", String(ManageMessages | SendMessages | SendMessagesInThreads)),
        ])
    for (const [id, parentId] of [
        ["25", "20"],
        ["27", "26"],
    ])
        if (call.path === `/api/v1/channels/${id}`)
            return Response.json(fixtures.thread({ id, guild_id: guildId, parent_id: parentId }))
    if (call.path === "/api/v1/channels/26")
        return Response.json({
            ...channelWire,
            id: "26",
            permission_overwrites: [{ id: "41", type: 0, allow: "0", deny: String(SendMessagesInThreads) }],
        })
    return undefined
}

describe.each(modes)("%s built-in guards", (mode) => {
    // One untyped view of both guard sets, because a union of their overloaded members is not callable
    const guardSet: typeof guards = mode === "default" ? guards : (nativeGuards as unknown as typeof guards)

    test("guildOnly, dmOnly and ownerOnly deny with their reasons and allow matching messages", async () => {
        const remote = await commandFixture((call) =>
            call.method === "GET" && call.path === "/api/v1/channels/20"
                ? Response.json(directMessageWire("20"))
                : undefined,
        )
        const connected = await connect(mode)
        const executed: string[] = []
        const rejected: { name: string; rejection: PrefixCommandRejection }[] = []
        const command = (guard: unknown) => ({
            guard,
            onReject: ({ name }: { name: string }, rejection: PrefixCommandRejection) =>
                act(mode, () => void rejected.push({ name, rejection })),
            execute: ({ name, message }: { name: string; message: { id: string } }) =>
                act(mode, () => void executed.push(`${name}:${message.id}`)),
        })
        const router = createRouter(mode, { prefix: "!" }).registerMany({
            server: command(guardSet.guildOnly()),
            private: command(guardSet.dmOnly()),
            owner: command(guardSet.ownerOnly(["30", "31"])),
            other: command(guardSet.ownerOnly("32")),
        })
        const reports = await attach(connected, router, { concurrency: 1 })

        remote.deliver("!server")
        remote.deliver("!server", { guildId })
        remote.deliver("!private", { guildId })
        remote.deliver("!private")
        remote.deliver("!owner")
        remote.deliver("!other")
        await vi.waitFor(() => expect(executed.length + rejected.length).toBe(6))

        expect(executed).toEqual(["server:102", "private:104", "owner:105"])
        expect(rejected.map(({ name, rejection }) => [name, rejection._tag])).toEqual([
            ["server", "CommandGuardRejected"],
            ["private", "CommandGuardRejected"],
            ["other", "CommandGuardRejected"],
        ])
        // Each guard denies with its own reason. The wording is not a contract, so reasons are compared by source
        const reasons = rejected.map(({ rejection }) =>
            rejection._tag === "CommandGuardRejected" ? rejection.reason : undefined,
        )
        expect(reasons).toEqual([guardDenials.guildOnly, guardDenials.dmOnly, guardDenials.ownerOnly])
        expect(reports).toEqual([])
        // Only dmOnly on the guild-less message reads the channel. The guildId decides guildOnly without requests
        expect(remote.calls.map((call) => `${call.method} ${call.path}`)).toEqual(["GET /api/v1/channels/20"])
    })

    test("dmOnly allows only a confirmed private channel and denies guild channels without a guildId", async () => {
        const remote = await commandFixture(channelKinds)
        const connected = await connect(mode, { cache: { channels: true, directMessages: true } })
        const { client } = connected
        const executed: string[] = []
        const rejected: string[] = []
        const rejections: PrefixCommandRejection[] = []
        const router = createRouter(mode, { prefix: "!" }).register({
            name: "private",
            guard: guardSet.dmOnly(),
            onReject: ({ message }: { message: { channelId: string } }, rejection: PrefixCommandRejection) =>
                act(mode, () => {
                    rejections.push(rejection)
                    rejected.push(message.channelId)
                }),
            execute: ({ message }: { message: { channelId: string } }) =>
                act(mode, () => void executed.push(message.channelId)),
        })
        const reports = await attach(connected, router, { concurrency: 1 })

        // Channel 20 is a cached private conversation and channel 22 a cached guild channel
        await settle(client.directMessages.fetch("20"))
        await settle(client.channels.fetch("22"))
        expect(await settle(client.directMessages.get("20"))).toBeDefined()
        expect(await settle(client.channels.get("22"))).toBeDefined()
        remote.calls.length = 0

        remote.deliver("!private", { channelId: "20" })
        remote.deliver("!private", { channelId: "22" })
        await vi.waitFor(() => expect(executed.length + rejected.length).toBe(2))
        // Cached channels decide without requests
        expect(remote.calls).toEqual([])

        // An uncached channel is read once: a private conversation is allowed and then cached, a guild channel is denied
        remote.deliver("!private", { channelId: "21" })
        remote.deliver("!private", { channelId: "23" })
        remote.deliver("!private", { channelId: "21" })
        await vi.waitFor(() => expect(executed.length + rejected.length).toBe(5))
        expect(executed).toEqual(["20", "21", "21"])
        expect(rejected).toEqual(["22", "23"])
        expect(rejections).toEqual(Array(2).fill({ _tag: "CommandGuardRejected", reason: guardDenials.dmOnly }))
        expect(remote.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
            "GET /api/v1/channels/21",
            "GET /api/v1/channels/23",
        ])
        expect(reports).toEqual([])
    })

    test("dmOnly fails the command when the channel read fails, without running it", async () => {
        const remote = await commandFixture(channelKinds)
        const connected = await connect(mode)
        const executed: string[] = []
        const rejected: unknown[] = []
        const router = createRouter(mode, { prefix: "!" }).register({
            name: "private",
            guard: guardSet.dmOnly(),
            onReject: (_context: unknown, rejection: PrefixCommandRejection) =>
                act(mode, () => void rejected.push(rejection)),
            execute: () => act(mode, () => void executed.push("private")),
        })
        const reports = await attach(connected, router)
        remote.deliver("!private", { channelId: "24" })
        await vi.waitFor(() => expect(reports).toHaveLength(1))
        expect(reports[0]).toMatchObject({
            kind: "handler",
            command: "private",
            error: { _tag: "UserOperationError", operation: "directMessages.fetch" },
        })
        expect(executed).toEqual([])
        expect(rejected).toEqual([])
    })

    test("ownerOnly without IDs reads the application owner once per client and decides from it", async () => {
        const remote = await commandFixture((call) =>
            call.method === "GET" && call.path === "/api/v1/oauth2/applications/@me"
                ? Response.json(applicationWire("30"))
                : undefined,
        )
        const connected = await connect(mode)
        const executed: string[] = []
        const rejected: PrefixCommandRejection[] = []
        const router = createRouter(mode, { prefix: "!" }).register({
            name: "owner",
            guard: guardSet.ownerOnly(),
            onReject: (_context: unknown, rejection: PrefixCommandRejection) =>
                act(mode, () => void rejected.push(rejection)),
            execute: ({ message }: { message: { author: { id: string } } }) =>
                act(mode, () => void executed.push(message.author.id)),
        })
        const reports = await attach(connected, router, { concurrency: 1 })

        remote.deliver("!owner")
        remote.deliver("!owner", { authorId: "31" })
        remote.deliver("!owner")
        await vi.waitFor(() => expect(executed.length + rejected.length).toBe(3))

        expect(executed).toEqual(["30", "30"])
        expect(rejected).toEqual([{ _tag: "CommandGuardRejected", reason: guardDenials.ownerOnly }])
        expect(remote.calls.filter((call) => call.path === "/api/v1/oauth2/applications/@me")).toHaveLength(1)
        expect(reports).toEqual([])
    })

    test("ownerOnly without IDs fails the command when the owner read fails, and reads again next time", async () => {
        let available = false
        const remote = await commandFixture((call) =>
            call.method === "GET" && call.path === "/api/v1/oauth2/applications/@me"
                ? available
                    ? Response.json(applicationWire("30"))
                    : Response.json({ message: "Missing access", code: 0 }, { status: 403 })
                : undefined,
        )
        const connected = await connect(mode)
        const executed: string[] = []
        const rejected: unknown[] = []
        const router = createRouter(mode, { prefix: "!" }).register({
            name: "owner",
            guard: guardSet.ownerOnly(),
            onReject: (_context: unknown, rejection: PrefixCommandRejection) =>
                act(mode, () => void rejected.push(rejection)),
            execute: () => act(mode, () => void executed.push("owner")),
        })
        const reports = await attach(connected, router, { concurrency: 1 })

        remote.deliver("!owner")
        await vi.waitFor(() => expect(reports).toHaveLength(1))
        expect(reports[0]).toMatchObject({
            kind: "handler",
            command: "owner",
            error: { _tag: "BotApplicationOperationError", operation: "application.fetch", status: 403 },
        })
        expect(executed).toEqual([])

        available = true
        remote.deliver("!owner")
        await vi.waitFor(() => expect(executed).toEqual(["owner"]))
        expect(remote.calls.filter((call) => call.path === "/api/v1/oauth2/applications/@me")).toHaveLength(2)
        expect(rejected).toEqual([])
        expect(reports).toHaveLength(1)
    })

    test("guard settings are validated when the guard is created", () => {
        for (const owners of [undefined, [], "", "abc", ["01"], [30]])
            expect(configurationError(() => guardSet.ownerOnly(owners as never)).field).toBe("command")
        for (const names of [[], ["NotAPermission"], "BanMembers"]) {
            expect(configurationError(() => guardSet.requirePermissions(names as never)).field).toBe("command")
            expect(configurationError(() => guardSet.requireBotPermissions(names as never)).field).toBe("command")
        }
        for (const options of [null, [], { preferCache: "yes" }, { extra: true }]) {
            expect(
                configurationError(() => guardSet.requirePermissions(["ManageMessages"], options as never)).field,
            ).toBe("command")
            expect(
                configurationError(() => guardSet.requireBotPermissions(["ManageMessages"], options as never)).field,
            ).toBe("command")
            expect(configurationError(() => guardSet.guildOwnerOnly(options as never)).field).toBe("command")
        }
        for (const roleIds of [[], "", "41", ["abc"], ["01"], [41], new Array(1)])
            expect(configurationError(() => guardSet.requireRoles(roleIds as never)).field).toBe("command")
        for (const options of [null, [], { mode: "some" }, { preferCache: 1 }, { extra: true }])
            expect(configurationError(() => guardSet.requireRoles(["41"], options as never)).field).toBe("command")
    })

    test("requirePermissions fetches only uncached resources, then decides from the cache without requests", async () => {
        const remote = await commandFixture(permissionRoutes)
        const connected = await connect(mode, { cache: { guilds: true, members: true, roles: true, channels: true } })
        const { client } = connected
        const executed: string[] = []
        const rejected: PrefixCommandRejection[] = []
        const router = createRouter(mode, { prefix: "!" }).registerMany({
            purge: {
                guard: guardSet.requirePermissions(["ManageMessages"]),
                execute: () => act(mode, () => void executed.push("purge")),
            },
            ban: {
                guard: guardSet.requirePermissions(["BanMembers", "SendMessages", "KickMembers"]),
                onReject: (_context: unknown, rejection: PrefixCommandRejection) =>
                    act(mode, () => void rejected.push(rejection)),
                execute: () => act(mode, () => void executed.push("ban")),
            },
        })
        const reports = await attach(connected, router, { concurrency: 1 })

        // A guild snapshot caches the guild without its member or roles, so only those reads remain to be fetched
        remote.dispatch("GUILD_CREATE", {
            id: guildId,
            properties: guildWire,
            roles: [],
            channels: [channelWire],
            emojis: [],
            members: [],
            member_count: 1,
            joined_at: null,
        })
        const cached = async (): Promise<Record<string, boolean>> => ({
            [`/api/v1/guilds/${guildId}`]: (await settle(client.guilds.get(guildId))) !== undefined,
            [`/api/v1/guilds/${guildId}/members/30`]:
                (await settle(client.members.get({ guildId, userId: "30" }))) !== undefined,
            [`/api/v1/guilds/${guildId}/roles`]:
                (await settle(client.roles.get({ guildId, id: guildId }))) !== undefined &&
                (await settle(client.roles.get({ guildId, id: "41" }))) !== undefined,
            "/api/v1/channels/20": (await settle(client.channels.get("20"))) !== undefined,
        })
        await vi.waitFor(async () => expect((await cached())[`/api/v1/guilds/${guildId}`]).toBe(true))
        const before = await cached()
        const missing = Object.keys(before).filter((path) => !before[path])
        expect(missing).toContain(`/api/v1/guilds/${guildId}/members/30`)
        expect(missing).not.toContain(`/api/v1/guilds/${guildId}`)

        remote.deliver("!purge", { guildId })
        await vi.waitFor(() => expect(executed).toEqual(["purge"]))
        expect(remote.calls.map((call) => `${call.method} ${call.path}`).sort()).toEqual(
            missing.map((path) => `GET ${path}`).sort(),
        )
        expect(Object.values(await cached()).every(Boolean)).toBe(true)

        remote.deliver("!ban", { guildId })
        await vi.waitFor(() => expect(rejected).toHaveLength(1))
        expect(remote.calls).toHaveLength(missing.length)
        // The reason lists the missing names in the required order, without the permission the member holds
        expect(rejected).toEqual([
            { _tag: "CommandGuardRejected", reason: guardDenials.missing(["BanMembers", "KickMembers"]) },
        ])
        const reason = rejected[0]!._tag === "CommandGuardRejected" ? rejected[0]!.reason : undefined
        expect(reason).toContain("Ban members")
        expect(reason).toContain("Kick members")
        expect(reason).not.toContain("Send messages")
        expect(executed).toEqual(["purge"])
        expect(reports).toEqual([])
    })

    test("requirePermissions with preferCache false bypasses cached grants and reads fresh permissions remotely", async () => {
        let remoteRoles = [roleWire(guildId, "0"), roleWire("41", moderator)]
        const remote = await commandFixture((call) => {
            if (call.method === "GET" && call.path === `/api/v1/guilds/${guildId}/roles`)
                return Response.json(remoteRoles)
            return permissionRoutes(call)
        })
        const connected = await connect(mode, { cache: { guilds: true, members: true, roles: true, channels: true } })
        const executed: string[] = []
        const rejected: { name: string; rejection: PrefixCommandRejection }[] = []
        const router = createRouter(mode, { prefix: "!" }).registerMany({
            cached: {
                guard: guardSet.requirePermissions(["ManageMessages"]),
                onReject: ({ name }: { name: string }, rejection: PrefixCommandRejection) =>
                    act(mode, () => void rejected.push({ name, rejection })),
                execute: () => act(mode, () => void executed.push("cached")),
            },
            fresh: {
                guard: guardSet.requirePermissions(["ManageMessages"], { preferCache: false }),
                onReject: ({ name }: { name: string }, rejection: PrefixCommandRejection) =>
                    act(mode, () => void rejected.push({ name, rejection })),
                execute: () => act(mode, () => void executed.push("fresh")),
            },
        })
        const reports = await attach(connected, router, { concurrency: 1 })

        // First call populates the caches with ManageMessages granted on role 41
        remote.deliver("!cached", { guildId })
        await vi.waitFor(() => expect(executed).toEqual(["cached"]))
        const callsAfterPrime = remote.calls.length

        // Revoke ManageMessages remotely without a gateway event so the cache stays stale
        remoteRoles = [roleWire(guildId, "0"), roleWire("41", String(Permissions.SendMessages))]

        // Default preferCache: true reuses the cached grant without making remote requests
        remote.deliver("!cached", { guildId })
        await vi.waitFor(() => expect(executed).toEqual(["cached", "cached"]))
        expect(remote.calls).toHaveLength(callsAfterPrime)

        // preferCache: false fetches remotely, sees the revoked permission and denies
        remote.deliver("!fresh", { guildId })
        await vi.waitFor(() => expect(rejected).toHaveLength(1))
        expect(rejected[0]).toEqual({
            name: "fresh",
            rejection: { _tag: "CommandGuardRejected", reason: guardDenials.missing(["ManageMessages"]) },
        })
        expect(remote.calls.slice(callsAfterPrime).map((call) => call.path)).toContain(
            `/api/v1/guilds/${guildId}/roles`,
        )
        expect(executed).toEqual(["cached", "cached"])
        expect(reports).toEqual([])
    })

    test("requirePermissions denies a channel whose read has no overwrite list, as Fluxer always sends one", async () => {
        const remote = await commandFixture((call) =>
            call.method === "GET" && call.path === "/api/v1/channels/20"
                ? Response.json(channelWithoutOverwrites)
                : permissionRoutes(call),
        )
        const connected = await connect(mode)
        const executed: string[] = []
        const rejected: PrefixCommandRejection[] = []
        const router = createRouter(mode, { prefix: "!" }).registerMany({
            purge: {
                guard: guardSet.requirePermissions(["ManageMessages"]),
                onReject: (_context: unknown, rejection: PrefixCommandRejection) =>
                    act(mode, () => void rejected.push(rejection)),
                execute: () => act(mode, () => void executed.push("purge")),
            },
        })
        const reports = await attach(connected, router, { concurrency: 1 })
        remote.deliver("!purge", { guildId })
        await vi.waitFor(() => expect(rejected).toHaveLength(1))
        // The member holds the permission, but a missing list leaves the channel's overwrites unknown
        expect(rejected).toEqual([{ _tag: "CommandGuardRejected", reason: guardDenials.unconfirmedChannel }])
        expect(executed).toEqual([])
        expect(reports).toEqual([])
    })

    test("requirePermissions fails the command, rather than denying it, when the snapshots do not fit together", async () => {
        // The member holds role 77, which the role list lacks, as when a role is deleted between the two reads
        const remote = await commandFixture((call) =>
            call.method === "GET" && call.path === `/api/v1/guilds/${guildId}/members/30`
                ? Response.json({ ...memberWire, roles: ["41", "77"] })
                : permissionRoutes(call),
        )
        const connected = await connect(mode)
        const executed: string[] = []
        const rejected: PrefixCommandRejection[] = []
        const router = createRouter(mode, { prefix: "!" }).register({
            name: "purge",
            guard: guardSet.requirePermissions(["ManageMessages"]),
            onReject: (_context: unknown, rejection: PrefixCommandRejection) =>
                act(mode, () => void rejected.push(rejection)),
            execute: () => act(mode, () => void executed.push("purge")),
        })
        const reports = await attach(connected, router, { concurrency: 1 })
        remote.deliver("!purge", { guildId })
        await vi.waitFor(() => expect(reports).toHaveLength(1))
        expect(reports[0]).toMatchObject({ kind: "handler", command: "purge" })
        expect(rejected).toEqual([])
        expect(executed).toEqual([])
    })

    test("requirePermissions decides in a thread from its parent channel, where SendMessages follows SendMessagesInThreads", async () => {
        // Fluxer 4749eb7f calculates a thread in its parent channel (BaseChannelAuthService.getThreadChannelAuth with
        // threadViewPermissions), so the guard reads the thread and then its parent, five reads in all without caches
        const remote = await commandFixture((call) => threadRoutes(call) ?? permissionRoutes(call))
        const connected = await connect(mode)
        const executed: string[] = []
        const rejected: PrefixCommandRejection[] = []
        const command = (names: readonly PermissionName[]) => ({
            guard: guardSet.requirePermissions(names),
            onReject: (_context: unknown, rejection: PrefixCommandRejection) =>
                act(mode, () => void rejected.push(rejection)),
            execute: ({ name, message }: { name: string; message: { channelId: string } }) =>
                act(mode, () => void executed.push(`${name}:${message.channelId}`)),
        })
        const router = createRouter(mode, { prefix: "!" }).registerMany({
            send: command(["SendMessages"]),
            purge: command(["ManageMessages"]),
        })
        const reports = await attach(connected, router, { concurrency: 1 })
        remote.deliver("!send", { guildId, channelId: "25" })
        remote.deliver("!send", { guildId, channelId: "27" })
        remote.deliver("!purge", { guildId, channelId: "27" })
        await vi.waitFor(() => expect(executed.length + rejected.length + reports.length).toBe(3))
        // The parent of thread 27 denies SendMessagesInThreads, which takes SendMessages away in its threads only
        expect(executed).toEqual(["send:25", "purge:27"])
        expect(rejected).toEqual([{ _tag: "CommandGuardRejected", reason: guardDenials.missing(["SendMessages"]) }])
        expect(reports).toEqual([])
        const initial = (thread: string) =>
            [
                `/api/v1/guilds/${guildId}`,
                `/api/v1/guilds/${guildId}/members/30`,
                `/api/v1/guilds/${guildId}/roles`,
                `/api/v1/channels/${thread}`,
            ].toSorted()
        const paths = remote.calls.map((call) => call.path)
        expect(paths).toHaveLength(15)
        for (const [index, [thread, parent]] of (
            [
                ["25", "20"],
                ["27", "26"],
                ["27", "26"],
            ] as const
        ).entries()) {
            const group = paths.slice(index * 5, (index + 1) * 5)
            expect(group.slice(0, 4).toSorted()).toEqual(initial(thread))
            expect(group[4]).toBe(`/api/v1/channels/${parent}`)
        }
    })

    test("requirePermissions in a thread uses a cached thread and parent and reads only what the cache lacks", async () => {
        const remote = await commandFixture((call) => threadRoutes(call) ?? permissionRoutes(call))
        const connected = await connect(mode, { cache: { channels: true } })
        const { client } = connected
        const executed: string[] = []
        const rejected: PrefixCommandRejection[] = []
        const router = createRouter(mode, { prefix: "!" }).register({
            name: "send",
            guard: guardSet.requirePermissions(["SendMessages"]),
            onReject: (_context: unknown, rejection: PrefixCommandRejection) =>
                act(mode, () => void rejected.push(rejection)),
            execute: ({ message }: { message: { channelId: string } }) =>
                act(mode, () => void executed.push(message.channelId)),
        })
        const reports = await attach(connected, router, { concurrency: 1 })
        // Both threads are cached without overwrites, which a thread never has, and only the parent of thread 27 is cached
        for (const id of ["25", "27", "26"]) await settle(client.channels.fetch(id))
        for (const id of ["25", "27", "26"]) expect(await settle(client.channels.get(id))).toBeDefined()
        remote.calls.length = 0

        remote.deliver("!send", { guildId, channelId: "27" })
        remote.deliver("!send", { guildId, channelId: "25" })
        await vi.waitFor(() => expect(executed.length + rejected.length + reports.length).toBe(2))
        expect(executed).toEqual(["25"])
        expect(rejected).toEqual([{ _tag: "CommandGuardRejected", reason: guardDenials.missing(["SendMessages"]) }])
        expect(
            remote.calls.filter((call) => call.path.startsWith("/api/v1/channels/")).map((call) => call.path),
        ).toEqual(["/api/v1/channels/20"])
        expect(reports).toEqual([])
    })

    test("requirePermissions denies in an unknown channel type without overwrites, and decides a forum that has them", async () => {
        const future = { ...channelWithoutOverwrites, id: "27", type: 14 }
        const forum = { ...channelWire, id: "26", type: 15 }
        const remote = await commandFixture((call) => {
            if (call.method === "GET" && call.path === "/api/v1/channels/26") return Response.json(forum)
            if (call.method === "GET" && call.path === "/api/v1/channels/27") return Response.json(future)
            return permissionRoutes(call)
        })
        const connected = await connect(mode)
        const executed: string[] = []
        const rejected: PrefixCommandRejection[] = []
        const router = createRouter(mode, { prefix: "!" }).register({
            name: "purge",
            guard: guardSet.requirePermissions(["ManageMessages"]),
            onReject: (_context: unknown, rejection: PrefixCommandRejection) =>
                act(mode, () => void rejected.push(rejection)),
            execute: ({ message }: { message: { channelId: string } }) =>
                act(mode, () => void executed.push(message.channelId)),
        })
        const reports = await attach(connected, router, { concurrency: 1 })
        remote.deliver("!purge", { guildId, channelId: "26" })
        remote.deliver("!purge", { guildId, channelId: "27" })
        await vi.waitFor(() => expect(executed.length + rejected.length + reports.length).toBe(2))
        expect(rejected).toEqual([{ _tag: "CommandGuardRejected", reason: guardDenials.unconfirmedChannel }])
        expect(executed).toEqual(["26"])
        expect(reports).toEqual([])
    })

    test("requirePermissions reads a cached channel without overwrites again instead of ignoring its overwrites", async () => {
        const denyingChannel = {
            ...channelWire,
            permission_overwrites: [{ id: "41", type: 0, allow: "0", deny: String(Permissions.ManageMessages) }],
        }
        let channelRead: object = channelWithoutOverwrites
        const remote = await commandFixture((call) =>
            call.method === "GET" && call.path === "/api/v1/channels/20"
                ? Response.json(channelRead)
                : permissionRoutes(call),
        )
        const connected = await connect(mode, { cache: { channels: true } })
        const rejected: PrefixCommandRejection[] = []
        const router = createRouter(mode, { prefix: "!" }).register({
            name: "purge",
            guard: guardSet.requirePermissions(["ManageMessages"]),
            onReject: (_context: unknown, rejection: PrefixCommandRejection) =>
                act(mode, () => void rejected.push(rejection)),
            execute: () => act(mode, () => undefined),
        })
        const reports = await attach(connected, router)
        // The cache holds an observation of channel 20 without its overwrite list, and Fluxer now reports a deny
        await settle(connected.client.channels.fetch("20"))
        expect(await settle(connected.client.channels.get("20"))).not.toHaveProperty("permissionOverwrites")
        channelRead = denyingChannel
        remote.calls.length = 0

        remote.deliver("!purge", { guildId })
        await vi.waitFor(() => expect(rejected).toHaveLength(1))
        // The fresh read's role overwrite removes the permission that role 41 grants
        expect(rejected).toEqual([{ _tag: "CommandGuardRejected", reason: guardDenials.missing(["ManageMessages"]) }])
        expect(remote.calls.filter((call) => call.path === "/api/v1/channels/20")).toHaveLength(1)
        expect(reports).toEqual([])
    })

    test("requirePermissions denies direct messages without reading permissions", async () => {
        const remote = await commandFixture(permissionRoutes)
        const connected = await connect(mode)
        const rejected: PrefixCommandRejection[] = []
        const router = createRouter(mode, { prefix: "!" }).register({
            name: "purge",
            guard: guardSet.requirePermissions(["ManageMessages"]),
            onReject: (_context: unknown, rejection: PrefixCommandRejection) =>
                act(mode, () => void rejected.push(rejection)),
            execute: () => act(mode, () => undefined),
        })
        await attach(connected, router)
        remote.deliver("!purge")
        await vi.waitFor(() => expect(rejected).toHaveLength(1))
        expect(rejected).toEqual([{ _tag: "CommandGuardRejected", reason: guardDenials.guildOnly }])
        expect(remote.calls).toEqual([])
    })

    test("a failed permission read fails the command and is reported with its name", async () => {
        const remote = await commandFixture()
        const connected = await connect(mode)
        const executed: string[] = []
        const router = createRouter(mode, { prefix: "!" }).register({
            name: "purge",
            guard: guardSet.requirePermissions(["ManageMessages"]),
            execute: () => act(mode, () => void executed.push("purge")),
        })
        const reports = await attach(connected, router)
        remote.deliver("!purge", { guildId })
        await vi.waitFor(() => expect(reports).toHaveLength(1))
        expect(reports[0]).toMatchObject({ kind: "handler", command: "purge" })
        expect(executed).toEqual([])
    })

    test("requireBotPermissions checks the bot account rather than the author and caches the fetched self ID per client", async () => {
        // Bot ID 98 is distinct from guildWire.owner_id (99) and author 30 so permissions depend on the bot's own roles
        const botId = "98"
        const botMemberWire = {
            user: { id: botId, username: "bot", bot: true },
            roles: ["42"],
            joined_at: "2026-09-08T12:00:00Z",
            nick: null,
            avatar: null,
        }
        const remote = await commandFixture((call) => {
            if (call.method !== "GET") return undefined
            if (call.path === "/api/v1/users/@me")
                return Response.json(fixtures.user({ id: botId, username: "bot", bot: true }))
            if (call.path === `/api/v1/guilds/${guildId}/members/${botId}`) return Response.json(botMemberWire)
            if (call.path === `/api/v1/guilds/${guildId}/roles`)
                return Response.json([
                    roleWire(guildId, "0"),
                    // Author has role 41 (ManageMessages | SendMessages); bot has role 42 (SendMessages only)
                    roleWire("41", moderator),
                    roleWire("42", String(Permissions.SendMessages)),
                ])
            return permissionRoutes(call)
        })
        const connected = await connect(mode, { cache: { guilds: true, members: true, roles: true, channels: true } })
        const executed: string[] = []
        const rejected: { name: string; rejection: PrefixCommandRejection }[] = []
        const router = createRouter(mode, { prefix: "!" }).registerMany({
            speak: {
                guard: guardSet.requireBotPermissions(["SendMessages"]),
                onReject: ({ name }: { name: string }, rejection: PrefixCommandRejection) =>
                    act(mode, () => void rejected.push({ name, rejection })),
                execute: () => act(mode, () => void executed.push("speak")),
            },
            purge: {
                guard: guardSet.requireBotPermissions(["ManageMessages", "SendMessages"]),
                onReject: ({ name }: { name: string }, rejection: PrefixCommandRejection) =>
                    act(mode, () => void rejected.push({ name, rejection })),
                execute: () => act(mode, () => void executed.push("purge")),
            },
            fresh: {
                guard: guardSet.requireBotPermissions(["SendMessages"], { preferCache: false }),
                execute: () => act(mode, () => void executed.push("fresh")),
            },
        })
        const reports = await attach(connected, router, { concurrency: 1 })

        // Direct messages are denied before looking up self or permissions
        remote.deliver("!speak")
        await vi.waitFor(() => expect(rejected).toHaveLength(1))
        expect(rejected[0]).toEqual({
            name: "speak",
            rejection: { _tag: "CommandGuardRejected", reason: guardDenials.guildOnly },
        })
        expect(remote.calls).toEqual([])

        // First guild invocation fetches @me once and fills caches; second reuses cached self ID and cached resources
        remote.deliver("!speak", { guildId })
        remote.deliver("!purge", { guildId })
        await vi.waitFor(() => expect(executed.length + rejected.length).toBe(3))
        expect(executed).toEqual(["speak"])
        expect(rejected[1]).toEqual({
            name: "purge",
            rejection: { _tag: "CommandGuardRejected", reason: guardDenials.botMissing(["ManageMessages"]) },
        })
        expect(remote.calls.filter((call) => call.path === "/api/v1/users/@me")).toHaveLength(1)
        expect(remote.calls.filter((call) => call.path === `/api/v1/guilds/${guildId}/members/${botId}`)).toHaveLength(
            1,
        )
        // Never reads the invoking author's member record
        expect(remote.calls.filter((call) => call.path === `/api/v1/guilds/${guildId}/members/30`)).toHaveLength(0)

        // preferCache: false fetches permissions remotely again while still reusing the cached bot ID
        const callsBeforeFresh = remote.calls.length
        remote.deliver("!fresh", { guildId })
        await vi.waitFor(() => expect(executed).toEqual(["speak", "fresh"]))
        expect(remote.calls.slice(callsBeforeFresh).map((call) => call.path)).toContain(
            `/api/v1/guilds/${guildId}/members/${botId}`,
        )
        expect(remote.calls.filter((call) => call.path === "/api/v1/users/@me")).toHaveLength(1)
        expect(reports).toEqual([])
    })

    test("requireBotPermissions retries failed fetchSelf, denies unconfirmed channels, checks threads and uses READY self user", async () => {
        const botId = "98"
        let selfAvailable = false
        const remote = await commandFixture((call) => {
            if (call.method !== "GET") return undefined
            if (call.path === "/api/v1/users/@me")
                return selfAvailable
                    ? Response.json(fixtures.user({ id: botId, username: "bot", bot: true }))
                    : Response.json({ message: "Unavailable", code: 0 }, { status: 403 })
            if (call.path === `/api/v1/guilds/${guildId}/members/${botId}`)
                return Response.json({
                    user: { id: botId, username: "bot", bot: true },
                    roles: ["41"],
                    joined_at: "2026-09-08T12:00:00Z",
                    nick: null,
                    avatar: null,
                })
            if (call.path === "/api/v1/channels/28") return Response.json({ ...channelWithoutOverwrites, id: "28" })
            return threadRoutes(call) ?? permissionRoutes(call)
        })
        const connected = await connect(mode)
        const executed: string[] = []
        const rejected: PrefixCommandRejection[] = []
        const router = createRouter(mode, { prefix: "!" }).register({
            name: "send",
            guard: guardSet.requireBotPermissions(["SendMessages"]),
            onReject: (_context: unknown, rejection: PrefixCommandRejection) =>
                act(mode, () => void rejected.push(rejection)),
            execute: ({ message }: { message: { channelId: string } }) =>
                act(mode, () => void executed.push(message.channelId)),
        })
        const reports = await attach(connected, router, { concurrency: 1 })

        // Failed users.fetchSelf fails the command without caching anything
        remote.deliver("!send", { guildId })
        await vi.waitFor(() => expect(reports).toHaveLength(1))
        expect(reports[0]).toMatchObject({ kind: "handler", command: "send" })
        expect(executed).toEqual([])

        // Once self becomes available, the next invocation retries fetchSelf and caches the ID
        selfAvailable = true
        // Thread 25 allows SendMessages, thread 27 denies SendMessagesInThreads on its parent, channel 28 lacks overwrites
        remote.deliver("!send", { guildId, channelId: "25" })
        remote.deliver("!send", { guildId, channelId: "27" })
        remote.deliver("!send", { guildId, channelId: "28" })
        await vi.waitFor(() => expect(executed.length + rejected.length).toBe(3))
        expect(executed).toEqual(["25"])
        expect(rejected).toEqual([
            { _tag: "CommandGuardRejected", reason: guardDenials.botMissing(["SendMessages"]) },
            { _tag: "CommandGuardRejected", reason: guardDenials.unconfirmedChannel },
        ])
        expect(remote.calls.filter((call) => call.path === "/api/v1/users/@me")).toHaveLength(2)

        // When READY carries the bot user, users.getSelf avoids calling /users/@me altogether
        const readyExecuted: string[] = []
        const readyRouter = createRouter(mode, { prefix: "!" }).register({
            name: "send",
            guard: guardSet.requireBotPermissions(["SendMessages"]),
            execute: () => act(mode, () => void readyExecuted.push("ok")),
        })
        if (mode === "default") {
            const harness = createDefaultTestClient()
            onTestFinished(() => harness.shutdown())
            const readyBotId = harness.fixtures.botUser().id
            harness.rest.respond(`GET /guilds/${guildId}`, { body: guildWire })
            harness.rest.respond(`GET /guilds/${guildId}/members/${readyBotId}`, {
                body: { ...memberWire, user: harness.fixtures.botUser() },
            })
            harness.rest.respond(`GET /guilds/${guildId}/roles`, {
                body: [roleWire(guildId, "0"), roleWire("41", moderator)],
            })
            harness.rest.respond("GET /channels/20", { body: channelWire })
            await harness.ready()
            ;(readyRouter as unknown as { attach: (c: unknown) => void }).attach(harness.client)
            harness.emit(
                "MESSAGE_CREATE",
                harness.fixtures.message({ content: "!send", guild_id: guildId, channel_id: "20" }),
            )
            await vi.waitFor(() => expect(readyExecuted).toEqual(["ok"]))
            expect(harness.requests().filter((request) => request.path === "/api/v1/users/@me")).toEqual([])
        } else {
            const scope = Scope.makeUnsafe()
            onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)))
            const harness = await Effect.runPromise(createNativeTestClient().pipe(Scope.provide(scope)))
            const readyBotId = harness.fixtures.botUser().id
            harness.rest.respond(`GET /guilds/${guildId}`, { body: guildWire })
            harness.rest.respond(`GET /guilds/${guildId}/members/${readyBotId}`, {
                body: { ...memberWire, user: harness.fixtures.botUser() },
            })
            harness.rest.respond(`GET /guilds/${guildId}/roles`, {
                body: [roleWire(guildId, "0"), roleWire("41", moderator)],
            })
            harness.rest.respond("GET /channels/20", { body: channelWire })
            await Effect.runPromise(harness.ready())
            await Effect.runPromise(
                (readyRouter as unknown as { attach: (c: unknown) => Effect.Effect<void, never, Scope.Scope> })
                    .attach(harness.client)
                    .pipe(Scope.provide(scope)),
            )
            await Effect.runPromise(
                harness.emit(
                    "MESSAGE_CREATE",
                    harness.fixtures.message({ content: "!send", guild_id: guildId, channel_id: "20" }),
                ),
            )
            await vi.waitFor(() => expect(readyExecuted).toEqual(["ok"]))
            expect(harness.requests().filter((request) => request.path === "/api/v1/users/@me")).toEqual([])
        }
    })

    test("requireRoles checks any or all role IDs, honors preferCache, denies DMs and reports fetch failures", async () => {
        let failMember = false
        const remote = await commandFixture((call) => {
            if (call.method !== "GET") return undefined
            if (call.path === `/api/v1/guilds/${guildId}/members/30`)
                return failMember
                    ? Response.json({ message: "Missing", code: 0 }, { status: 403 })
                    : Response.json({ ...memberWire, roles: ["41", "42"] })
            return undefined
        })
        const connected = await connect(mode, { cache: { members: true } })
        const executed: string[] = []
        const rejected: { name: string; rejection: PrefixCommandRejection }[] = []
        const make = (guard: unknown) => ({
            guard,
            onReject: ({ name }: { name: string }, rejection: PrefixCommandRejection) =>
                act(mode, () => void rejected.push({ name, rejection })),
            execute: ({ name }: { name: string }) => act(mode, () => void executed.push(name)),
        })
        const router = createRouter(mode, { prefix: "!" }).registerMany({
            anyHit: make(guardSet.requireRoles(["42", "99"])),
            anyMiss: make(guardSet.requireRoles(["88", "99"])),
            allHit: make(guardSet.requireRoles(["41", "42"], { mode: "all" })),
            allMiss: make(guardSet.requireRoles(["41", "99"], { mode: "all" })),
            fresh: make(guardSet.requireRoles(["41"], { preferCache: false })),
        })
        const reports = await attach(connected, router, { concurrency: 1 })

        // Direct messages are denied without any HTTP request
        remote.deliver("!anyHit")
        await vi.waitFor(() => expect(rejected).toHaveLength(1))
        expect(rejected[0]).toEqual({
            name: "anyHit",
            rejection: { _tag: "CommandGuardRejected", reason: guardDenials.guildOnly },
        })
        expect(remote.calls).toEqual([])

        // First guild call fetches the member once and populates cache; subsequent preferCache: true calls make no requests
        remote.deliver("!anyHit", { guildId })
        remote.deliver("!anyMiss", { guildId })
        remote.deliver("!allHit", { guildId })
        remote.deliver("!allMiss", { guildId })
        await vi.waitFor(() => expect(executed.length + rejected.length).toBe(5))
        expect(executed).toEqual(["anyHit", "allHit"])
        expect(rejected.slice(1)).toEqual([
            { name: "anyMiss", rejection: { _tag: "CommandGuardRejected", reason: guardDenials.missingRoles("any") } },
            { name: "allMiss", rejection: { _tag: "CommandGuardRejected", reason: guardDenials.missingRoles("all") } },
        ])
        expect(remote.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
            `GET /api/v1/guilds/${guildId}/members/30`,
        ])

        // preferCache: false bypasses the member cache and fetches remotely again
        remote.deliver("!fresh", { guildId })
        await vi.waitFor(() => expect(executed).toEqual(["anyHit", "allHit", "fresh"]))
        expect(remote.calls).toHaveLength(2)

        // A failed remote fetch fails the command rather than denying it
        failMember = true
        remote.deliver("!fresh", { guildId })
        await vi.waitFor(() => expect(reports).toHaveLength(1))
        expect(reports[0]).toMatchObject({ kind: "handler", command: "fresh" })
    })

    test("guildOwnerOnly allows only the guild owner, honors preferCache, denies DMs and reports fetch failures", async () => {
        let failGuild = false
        const remote = await commandFixture((call) => {
            if (call.method !== "GET" || call.path !== `/api/v1/guilds/${guildId}`) return undefined
            return failGuild
                ? Response.json({ message: "Unavailable", code: 0 }, { status: 403 })
                : Response.json({ ...guildWire, owner_id: "30" })
        })
        const connected = await connect(mode, { cache: { guilds: true } })
        const executed: string[] = []
        const rejected: { name: string; rejection: PrefixCommandRejection }[] = []
        const make = (guard: unknown) => ({
            guard,
            onReject: ({ name }: { name: string }, rejection: PrefixCommandRejection) =>
                act(mode, () => void rejected.push({ name, rejection })),
            execute: ({ name, message }: { name: string; message: { author: { id: string } } }) =>
                act(mode, () => void executed.push(`${name}:${message.author.id}`)),
        })
        const router = createRouter(mode, { prefix: "!" }).registerMany({
            own: make(guardSet.guildOwnerOnly()),
            fresh: make(guardSet.guildOwnerOnly({ preferCache: false })),
        })
        const reports = await attach(connected, router, { concurrency: 1 })

        // Direct messages are denied without requests
        remote.deliver("!own")
        await vi.waitFor(() => expect(rejected).toHaveLength(1))
        expect(rejected[0]).toEqual({
            name: "own",
            rejection: { _tag: "CommandGuardRejected", reason: guardDenials.guildOnly },
        })
        expect(remote.calls).toEqual([])

        // First guild check fetches the guild and caches it; second call with non-owner reuses cache
        remote.deliver("!own", { guildId, authorId: "30" })
        remote.deliver("!own", { guildId, authorId: "31" })
        await vi.waitFor(() => expect(executed.length + rejected.length).toBe(3))
        expect(executed).toEqual(["own:30"])
        expect(rejected[1]).toEqual({
            name: "own",
            rejection: { _tag: "CommandGuardRejected", reason: guardDenials.guildOwnerOnly },
        })
        expect(remote.calls.map((call) => `${call.method} ${call.path}`)).toEqual([`GET /api/v1/guilds/${guildId}`])

        // preferCache: false fetches remotely even with the guild cached
        remote.deliver("!fresh", { guildId, authorId: "30" })
        await vi.waitFor(() => expect(executed).toEqual(["own:30", "fresh:30"]))
        expect(remote.calls).toHaveLength(2)

        // A failed remote fetch fails the command rather than denying it
        failGuild = true
        remote.deliver("!fresh", { guildId, authorId: "30" })
        await vi.waitFor(() => expect(reports).toHaveLength(1))
        expect(reports[0]).toMatchObject({ kind: "handler", command: "fresh" })
    })
})

describe.each(modes)("%s guard lists and verdicts", (mode) => {
    test("a guard list runs in order and stops at the first denial, whose reason reaches onReject", async () => {
        const remote = await commandFixture()
        const connected = await connect(mode)
        const calls: string[] = []
        const rejected: PrefixCommandRejection[] = []
        const guard = (name: string, verdict: boolean | { deny: string }) => () =>
            act(mode, () => {
                calls.push(name)
                return verdict
            })
        const router = createRouter(mode, { prefix: "!" }).registerMany({
            listed: {
                guard: [guard("first", true), guard("second", { deny: "Only on weekends" }), guard("third", true)],
                onReject: (_context: unknown, rejection: PrefixCommandRejection) =>
                    act(mode, () => void rejected.push(rejection)),
                execute: () => act(mode, () => void calls.push("execute")),
            },
            silent: {
                guard: [guard("silent", false)],
                onReject: (_context: unknown, rejection: PrefixCommandRejection) =>
                    act(mode, () => void rejected.push(rejection)),
                execute: () => act(mode, () => void calls.push("execute")),
            },
        })
        await attach(connected, router, { concurrency: 1 })
        remote.deliver("!listed")
        remote.deliver("!silent")
        await vi.waitFor(() => expect(rejected).toHaveLength(2))
        expect(calls).toEqual(["first", "second", "silent"])
        expect(rejected).toEqual([
            { _tag: "CommandGuardRejected", reason: "Only on weekends" },
            { _tag: "CommandGuardRejected" },
        ])
    })

    test("an invalid guard verdict is reported as a command failure without running the command", async () => {
        const remote = await commandFixture()
        const connected = await connect(mode)
        const executed: string[] = []
        const rejected: unknown[] = []
        const verdicts: Record<string, unknown> = { text: "yes", empty: { deny: "" }, number: 1 }
        let router = createRouter(mode, { prefix: "!" })
        for (const [name, verdict] of Object.entries(verdicts))
            router = router.register({
                name,
                guard: () => act(mode, () => verdict),
                onReject: () => act(mode, () => void rejected.push(name)),
                execute: () => act(mode, () => void executed.push(name)),
            })
        const reports = await attach(connected, router)
        for (const name of Object.keys(verdicts)) remote.deliver(`!${name}`)
        await vi.waitFor(() => expect(reports).toHaveLength(3))
        expect(reports.map((report) => report.command).sort()).toEqual(["empty", "number", "text"])
        expect(reports.every((report) => report.kind === "handler")).toBe(true)
        expect(executed).toEqual([])
        expect(rejected).toEqual([])
    })

    test("guard and guard-list shapes are validated at registration", () => {
        const router = createRouter(mode, { prefix: "!" })
        const execute = () => act(mode, () => undefined)
        for (const guard of [true, [true], "reply", [() => true, undefined]])
            expect(configurationError(() => router.register({ name: "ping", guard, execute })).field).toBe("commands")
    })
})

test("a default guard returning an Err result is reported like a thrown error", async () => {
    const remote = await commandFixture()
    const connected = await connect("default")
    const failure = new Error("guard lookup failed")
    const executed: string[] = []
    const router = createRouter("default", { prefix: "!" }).register({
        name: "ping",
        guard: async () => err(failure),
        execute: () => void executed.push("ping"),
    })
    const reports = await attach(connected, router)
    remote.deliver("!ping")
    await vi.waitFor(() => expect(reports).toHaveLength(1))
    expect(reports[0]).toMatchObject({ kind: "handler", command: "ping", error: failure })
    expect(executed).toEqual([])
})

test("a native guard failure is reported with the command name", async () => {
    const remote = await commandFixture()
    const connected = await connect("native")
    const failure = new Error("guard lookup failed")
    const router = createRouter("native", { prefix: "!" }).register({
        name: "ping",
        guard: () => Effect.fail(failure),
        execute: () => Effect.void,
    })
    const reports = await attach(connected, router)
    remote.deliver("!ping")
    await vi.waitFor(() => expect(reports).toHaveLength(1))
    expect(reports[0]).toMatchObject({ kind: "handler", command: "ping", error: failure })
})

test("default multi-guard commands do not run subsequent guards after cancellation", async () => {
    const remote = await commandFixture()
    const connected = await connect("default")
    const firstEntered = Promise.withResolvers<void>()
    const releaseFirst = Promise.withResolvers<boolean>()
    let guardSignal: AbortSignal | undefined
    let secondCalls = 0
    let executeCalls = 0
    const router = commands.create({ prefix: "!" }).register({
        name: "gated",
        guard: [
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

    remote.deliver("!gated")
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
