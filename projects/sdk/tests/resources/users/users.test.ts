import { setImmediate as turn } from "node:timers/promises"
import { Cause, Effect, Exit, Scope } from "effect"
import { afterEach, expect, onTestFinished, test, vi } from "vitest"
import {
    createClient,
    errors,
    type ClientOptions,
    type EventMap,
    type EventName,
    type RequestOptions,
    type ReplyInput,
} from "../../../src/index.js"
import { createClient as createNative, type ClientOptions as NativeClientOptions } from "../../../src/effect.js"
import { modes, type Mode } from "../../support/both-apis.js"
import { expectFailure, settle } from "../../support/settle.js"
import { driveSdkTime, sdkClock } from "../../support/client-clock.js"
import { monotonicClock } from "../../support/clock.js"
import { startGatewayServer } from "../../support/gateway-server.js"
import { stubFetchWithHostedDiscovery } from "../../support/hosted-discovery.js"
import { wsTarget } from "../../support/ws-redirect.js"

vi.mock("ws", (original) => import("../../support/ws-redirect.js").then((ws) => ws.redirectWebSocket(original)))

afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    wsTarget.sockets = []
})

const user = (id = "30", extra: Record<string, unknown> = {}) => ({
    id,
    username: "fixture",
    discriminator: "0001",
    global_name: "Fixture",
    avatar: "avatar-hash",
    avatar_color: 42,
    flags: 7,
    bot: true,
    system: false,
    email: "fixture-private@example.test",
    mfa_enabled: true,
    ...extra,
})
const directMessage = (id = "10", extra: Record<string, unknown> = {}) => ({
    id,
    type: 1,
    recipients: [user("30")],
    ...extra,
})
const group = (id = "11", extra: Record<string, unknown> = {}) => ({
    id,
    type: 3,
    recipients: [user("30"), user("31", { username: "second" })],
    name: "fixture group",
    icon: "group-icon",
    owner_id: "30",
    nicks: { "30": "owner", "31": "member" },
    last_message_id: "70",
    ...extra,
})
const callerOnlyGroup = (id = "12", extra: Record<string, unknown> = {}) => ({
    id,
    type: 3,
    name: "caller-only group",
    icon: null,
    owner_id: "99",
    nicks: {},
    last_message_id: null,
    ...extra,
})
const guildChannel = (id = "10") => ({ id, guild_id: "20", type: 0, name: "guild channel" })
const message = (id = "80", channelId = "10") => ({
    id,
    channel_id: channelId,
    content: "fixture",
    author: { id: "99", username: "fixture" },
})

test.each(modes)("%s projects frozen public users and private conversations without private fields", async (mode) => {
    const calls: string[] = []
    rest(async (url) => {
        const path = new URL(url).pathname
        calls.push(path)
        if (path === "/api/v1/users/@me")
            return Response.json(user("99", { global_name: null, avatar: null, avatar_color: null }))
        if (path === "/api/v1/users/30") return Response.json(user())
        if (path === "/api/v1/channels/10") return Response.json(directMessage())
        if (path === "/api/v1/channels/11") return Response.json(group())
        if (path === "/api/v1/users/@me/channels")
            return Response.json([directMessage(), group(), callerOnlyGroup(), { id: "13", type: 999 }])
        throw Error(`Unexpected request ${path}`)
    })
    const api = await setup(mode)

    const fetched = await api.fetchUser("30")
    const self = await api.fetchSelf()
    const dm = await api.fetchDirectMessage()
    const channels = await api.fetchAllDirectMessages()
    expect(fetched).toEqual({
        id: "30",
        username: "fixture",
        discriminator: "0001",
        displayName: "Fixture",
        avatar: "avatar-hash",
        avatarColor: 42,
        isBot: true,
        isSystem: false,
        flags: 7,
    })
    expect(self).toMatchObject({
        id: "99",
        displayName: null,
        avatar: null,
        avatarColor: null,
        email: "fixture-private@example.test",
        mfaEnabled: true,
    })
    expect(JSON.stringify({ fetched, dm, channels })).not.toContain("fixture-private@example.test")
    expect(dm).toEqual({
        id: "10",
        type: "dm",
        recipients: [fetched],
        name: null,
        icon: null,
        ownerId: null,
        nicknames: {},
        lastMessageId: null,
    })
    expect(channels[1]).toMatchObject({
        id: "11",
        type: "group",
        name: "fixture group",
        ownerId: "30",
        nicknames: { "30": "owner", "31": "member" },
        lastMessageId: "70",
    })
    expect(channels.map((channel) => channel.id)).toEqual(["10", "11", "12"])
    expect(channels[2]).toMatchObject({ id: "12", type: "group", recipients: [] })
    expect(
        Object.isFrozen(fetched) &&
            Object.isFrozen(dm) &&
            Object.isFrozen(dm.recipients) &&
            Object.isFrozen(dm.recipients[0]) &&
            Object.isFrozen(dm.nicknames) &&
            Object.isFrozen(channels),
    ).toBe(true)
    expect(() => Object.assign(fetched, { username: "changed" })).toThrow()
    expect(calls).toEqual([
        "/api/v1/users/30",
        "/api/v1/users/@me",
        "/api/v1/channels/10",
        "/api/v1/users/@me/channels",
    ])
})

test.each(modes)("%s checks fetched IDs and complete private-channel payloads", async (mode) => {
    let response: unknown = user("31")
    rest(async () => Response.json(response))
    const api = await setup(mode)

    await expect(api.fetchUser("30")).rejects.toMatchObject({
        _tag: "UserOperationError",
        operation: "users.fetch",
        reason: "response",
        outcome: "unknown",
    })
    response = guildChannel()
    await expect(api.fetchDirectMessage()).rejects.toMatchObject({
        operation: "directMessages.fetch",
        reason: "response",
    })
    response = directMessage("11")
    await expect(api.fetchDirectMessage()).rejects.toMatchObject({
        operation: "directMessages.fetch",
        reason: "response",
    })
    response = [directMessage(), { ...directMessage("11"), recipients: [user("30"), user("30")] }]
    await expect(api.fetchAllDirectMessages()).rejects.toMatchObject({
        operation: "directMessages.fetchAll",
        reason: "response",
    })
    response = user("30", { global_name: undefined })
    await expect(api.fetchUser("30")).rejects.toMatchObject({ operation: "users.fetch", reason: "response" })
})

test.each(modes)("%s opens conversations and opens the returned channel before sending", async (mode) => {
    const calls: { method: string; path: string; body: Record<string, unknown> | undefined }[] = []
    rest(async (url, init) => {
        const path = new URL(url).pathname
        const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined
        calls.push({ method: init.method!, path, body })
        if (path === "/api/v1/users/@me/channels" && body?.recipient_id === "30")
            return Response.json(directMessage("77"))
        if (path === "/api/v1/channels/77/messages") return Response.json(message("80", "77"))
        throw Error(`Unexpected request ${init.method} ${path}`)
    })
    const api = await setup(mode)

    expect((await api.open("30")).id).toBe("77")
    expect((await api.send("30", { content: "@everyone fixture" })).channelId).toBe("77")
    expect(calls.map(({ method, path }) => [method, path])).toEqual([
        ["POST", "/api/v1/users/@me/channels"],
        ["POST", "/api/v1/users/@me/channels"],
        ["POST", "/api/v1/channels/77/messages"],
    ])
    expect(calls[0]?.body).toEqual({ recipient_id: "30" })
    expect(calls[1]?.body).toEqual({ recipient_id: "30" })
    expect(calls[2]?.body).toMatchObject({
        content: "@everyone fixture",
        allowed_mentions: { parse: [], users: [], roles: [], replied_user: false },
    })
    expect(calls[2]?.body).not.toHaveProperty("message_reference")

    rest(async () => Response.json(directMessage("77", { recipients: [user("31")] })))
    await expect(api.open("30")).rejects.toMatchObject({ operation: "directMessages.open", reason: "response" })
})

test.each(modes)(
    "%s reads latest explicit private messages without cache admission or ambiguous omissions",
    async (mode) => {
        const calls: { method: string; path: string; body: unknown }[] = []
        rest(async (url, init) => {
            const path = new URL(url).pathname
            calls.push({ method: init.method!, path, body: JSON.parse(String(init.body)) })
            return Response.json({ "10": message("80", "10"), "11": null })
        })
        const api = await setup(mode, { directMessages: true })
        const result = await api.fetchLatestMessages(["10", "11", "12"])
        expect(calls).toEqual([
            {
                method: "POST",
                path: "/api/v1/users/@me/channels/messages/preload",
                body: { channels: ["10", "11", "12"] },
            },
        ])
        expect(result.messages["10"]?.id).toBe("80")
        expect(result.messages["11"]).toBeNull()
        expect(result.omittedChannelIds).toEqual(["12"])
        expect(
            Object.isFrozen(result) && Object.isFrozen(result.messages) && Object.isFrozen(result.omittedChannelIds),
        ).toBe(true)
        expect(await api.getDirectMessage("10")).toBeUndefined()
    },
)

test.each(modes)("%s reports a failed latest-message batch as a read that changed nothing", async (mode) => {
    let calls = 0
    rest(async () => {
        calls++
        throw new TypeError("fetch failed")
    })
    const api = await setup(mode)
    let failure: unknown
    try {
        await api.fetchLatestMessages(["10"])
    } catch (error) {
        failure = error
    }
    expect(failure).toMatchObject({ operation: "directMessages.fetchLatestMessages", reason: "network" })
    expect((failure as { details: { read?: boolean } }).details.read).toBe(true)
    expect(errors.isRetryable(failure)).toBe(true)
    expect(String((failure as Error).message)).not.toContain("may still have been applied")
    // The batch is not sent again automatically
    expect(calls).toBe(1)
})

test.each(modes)(
    "%s rejects invalid, extra and malformed latest-message batch responses before leaking private bodies",
    async (mode) => {
        let response: unknown = { "99": null }
        const fetch = vi.fn(async () => Response.json(response))
        stubFetchWithHostedDiscovery(fetch)
        const api = await setup(mode)
        for (const ids of [
            [],
            Array(1),
            ["bad"],
            ["10", "10"],
            Array(101)
                .fill("10")
                .map((id, index) => `${id}${index}`),
        ])
            await expect(api.fetchLatestMessages(ids)).rejects.toMatchObject({
                reason: "input",
                outcome: "notDispatched",
            })
        await expect(api.fetchLatestMessages(["10"])).rejects.toMatchObject({ reason: "response", outcome: "unknown" })
        response = { "10": { ...message("80", "11"), private_body: "do not expose" } }
        let failure: unknown
        try {
            await api.fetchLatestMessages(["10"])
        } catch (error) {
            failure = error
        }
        expect(failure).toMatchObject({ reason: "response", outcome: "unknown" })
        expect(JSON.stringify(failure)).not.toContain("do not expose")
    },
)

test.each(modes)("%s snapshots bounded latest-message channel IDs from indexed values", async (mode) => {
    const calls: unknown[] = []
    rest(async (_url, init) => {
        calls.push(JSON.parse(String(init.body)))
        return Response.json({ "10": null })
    })
    const api = await setup(mode)
    const channelIds = ["10"]
    Object.defineProperty(channelIds, Symbol.iterator, {
        value: () => {
            throw Error("Latest-message reads must not consume caller iterators")
        },
    })

    await api.fetchLatestMessages(channelIds)
    expect(calls).toEqual([{ channels: ["10"] }])

    let indexedReads = 0
    const invalid = ["10"]
    Object.defineProperty(invalid, "0", {
        get: () => {
            indexedReads++
            return "invalid"
        },
    })
    Object.defineProperty(invalid, Symbol.iterator, {
        value: () => {
            throw Error("Latest-message reads must reject indexed invalid values without iterating")
        },
    })
    await expect(api.fetchLatestMessages(invalid)).rejects.toMatchObject({ reason: "input", outcome: "notDispatched" })
    expect(indexedReads).toBe(1)
    expect(calls).toHaveLength(1)
})

test.each(modes)("%s cancels an admitted latest-message batch and releases its private read slot", async (mode) => {
    const clock = sdkClock()
    let aborted = false
    const dispatched = Promise.withResolvers<void>()
    rest(
        (_url, init) =>
            new Promise((_resolve, reject) => {
                dispatched.resolve()
                const abort = () => {
                    aborted = true
                    reject(init.signal?.reason)
                }
                if (init.signal?.aborted) abort()
                else init.signal?.addEventListener("abort", abort, { once: true })
            }),
    )
    const api = await setup(mode)
    const timedOut = expect(api.fetchLatestMessages(["10"], { timeoutMs: 25 })).rejects.toMatchObject({
        reason: "timeout",
    })
    await dispatched.promise
    await clock.waiting(25)
    await clock.advance(25)
    await timedOut
    expect(aborted).toBe(true)
    rest(async () => Response.json({ "10": null }))
    expect(await api.fetchLatestMessages(["10"])).toEqual({ messages: { "10": null }, omittedChannelIds: [] })
})

test.each(modes)("%s rejects invalid user and conversation operations before dispatch", async (mode) => {
    const fetch = vi.fn()
    stubFetchWithHostedDiscovery(fetch)
    const api = await setup(mode)
    for (const operation of [
        () => api.fetchUser("bad"),
        () => api.fetchSelf({ timeoutMs: 0 }),
        ...(api.native ? [] : [() => api.getUser("bad")]),
        () => api.open("bad"),
        () => api.fetchDirectMessage("bad"),
        ...(api.native ? [] : [() => api.getDirectMessage("bad")]),
        () => api.editGroup("10", {}),
        () => api.editGroup("10", { icon: "https://example.test/icon.png" }),
        () => api.editGroup("10", { nicknames: { bad: "name" } }),
        () => api.closeDirectMessage("bad"),
        () => api.removeRecipient("10", "bad"),
    ])
        await expect(operation()).rejects.toMatchObject({ outcome: "notDispatched" })
    if (api.native)
        for (const operation of [api.native.users.get("bad"), api.native.directMessages.get("bad")]) {
            const cause = await expectFailure<unknown, never>(operation)
            expect(cause.reasons).toEqual([
                expect.objectContaining({ _tag: "Die", defect: expect.objectContaining({ outcome: "notDispatched" }) }),
            ])
        }
    // The explanation names the invalid group field, because the path is the whole input
    for (const [input, field] of [
        [{ name: " " }, "name"],
        [{ icon: "https://example.test/icon.png" }, "icon"],
        [{ ownerId: "bad" }, "owner"],
    ] as const)
        await expect(api.editGroup("10", input as never)).rejects.toMatchObject({
            outcome: "notDispatched",
            inputValidation: { path: "input", explanation: expect.stringContaining(field) },
        })
    await expect(api.send("bad", { content: "fixture" })).rejects.toMatchObject({
        _tag: "MessageError",
        outcome: "notDispatched",
    })
    await expect(
        api.send("30", { content: "fixture", messageReference: { id: "80", channelId: "10" } } as never),
    ).rejects.toMatchObject({ _tag: "MessageError", outcome: "notDispatched" })
    expect(fetch).not.toHaveBeenCalled()
})

test.each(modes)(
    "%s preflights group mutations and never writes a guild channel or wrong conversation type",
    async (mode) => {
        const calls: { method: string; path: string; body: unknown }[] = []
        let channel: unknown = group("10")
        rest(async (url, init) => {
            const path = new URL(url).pathname
            calls.push({ method: init.method!, path, body: init.body ? JSON.parse(String(init.body)) : undefined })
            if (init.method === "GET") return Response.json(channel)
            if (init.method === "PATCH")
                return Response.json(group("10", { name: "edited", owner_id: "31", nicks: { "30": "owner" } }))
            return new Response(null, { status: 204 })
        })
        const api = await setup(mode, { directMessages: true })

        await api.fetchDirectMessage()
        await api.editGroup("10", { name: "edited", ownerId: "31", nicknames: { "31": null } })
        await api.closeDirectMessage("10")
        await api.removeRecipient("10", "31")
        expect(calls.map(({ method, path }) => [method, path])).toEqual([
            ["GET", "/api/v1/channels/10"],
            ["GET", "/api/v1/channels/10"],
            ["PATCH", "/api/v1/channels/10"],
            ["GET", "/api/v1/channels/10"],
            ["DELETE", "/api/v1/channels/10"],
            ["GET", "/api/v1/channels/10"],
            ["DELETE", "/api/v1/channels/10/recipients/31"],
        ])
        expect(calls[2]?.body).toEqual({ name: "edited", owner_id: "31", nicks: { "31": null } })
        expect(await api.getDirectMessage()).toBeUndefined()

        calls.length = 0
        channel = guildChannel()
        await expect(api.closeDirectMessage()).rejects.toMatchObject({
            operation: "directMessages.close",
            reason: "response",
            outcome: "unknown",
        })
        expect(calls).toEqual([{ method: "GET", path: "/api/v1/channels/10", body: undefined }])
        channel = directMessage()
        await expect(api.editGroup("10", { name: "edited" })).rejects.toMatchObject({
            operation: "directMessages.editGroup",
            reason: "input",
        })
        await expect(api.removeRecipient("10", "30")).rejects.toMatchObject({
            operation: "directMessages.removeRecipient",
            reason: "input",
            outcome: "notDispatched",
        })
        expect(calls.map(({ method, path }) => [method, path])).toEqual([
            ["GET", "/api/v1/channels/10"],
            ["GET", "/api/v1/channels/10"],
            ["GET", "/api/v1/channels/10"],
        ])
    },
)

test.each(modes)("%s sets, clears and omits a group name without other group changes", async (mode) => {
    const bodies: Record<string, unknown>[] = []
    let name: string | null = "fixture group"
    rest(async (url, init) => {
        const path = new URL(url).pathname
        if (init.method === "GET") return Response.json(group("10", { name }))
        if (init.method === "PATCH") {
            const body = JSON.parse(String(init.body)) as Record<string, unknown>
            bodies.push(body)
            if (Object.hasOwn(body, "name")) name = body.name as string | null
            return Response.json(group("10", { name, ...(body.icon === undefined ? {} : { icon: body.icon }) }))
        }
        throw Error(`Unexpected request ${init.method} ${path}`)
    })
    const api = await setup(mode)

    expect((await api.editGroup("10", { name: "renamed" })).name).toBe("renamed")
    expect(bodies.at(-1)).toEqual({ name: "renamed" })
    expect((await api.editGroup("10", { name: null })).name).toBeNull()
    expect(bodies.at(-1)).toEqual({ name: null })
    expect((await api.editGroup("10", { icon: null })).name).toBeNull()
    expect(bodies.at(-1)).toEqual({ icon: null })
})

test.each(modes)("%s uses one deadline across mutation preflight and write", async (mode) => {
    const clock = sdkClock()
    const calls: string[] = []
    const preflight = Promise.withResolvers<void>()
    rest(async (url, init) => {
        calls.push(`${init.method} ${new URL(url).pathname}`)
        if (init.method === "GET") {
            preflight.resolve()
            // The preflight stays pending until the shared deadline aborts it, so only the deadline can prevent the write
            await new Promise((resolve) => init.signal!.addEventListener("abort", resolve, { once: true }))
            throw init.signal!.reason
        }
        return Response.json(group())
    })
    const api = await setup(mode)
    const timedOut = expect(api.editGroup("10", { name: "edited" }, { timeoutMs: 500 })).rejects.toMatchObject({
        operation: "directMessages.editGroup",
        reason: "timeout",
    })
    await preflight.promise
    await clock.waiting(500)
    await clock.advance(500)
    await timedOut
    expect(calls).toEqual(["GET /api/v1/channels/10"])
})

test.each(modes)("%s keeps user and direct-message caches opt-in, bounded and expiring", async (mode) => {
    rest(async (url) => {
        const path = new URL(url).pathname
        if (path.startsWith("/api/v1/users/")) return Response.json(user(path.split("/").at(-1)!))
        return Response.json(directMessage(path.split("/").at(-1)!))
    })
    const disabled = await setup(mode)
    await disabled.fetchUser("30")
    await disabled.fetchDirectMessage()
    expect(await disabled.getUser()).toBeUndefined()
    expect(await disabled.getDirectMessage()).toBeUndefined()

    const settings = { maxEntries: 1, maxBytes: 4_194_304 }
    const cached = await setup(mode, { users: settings, directMessages: settings })
    settings.maxEntries = 99
    const first = await cached.fetchUser("30")
    await cached.fetchUser("31")
    expect(await cached.getUser("30")).toBeUndefined()
    expect(await cached.getUser("31")).toBeDefined()
    const firstDm = await cached.fetchDirectMessage("10")
    await cached.fetchDirectMessage("11")
    expect(await cached.getDirectMessage("10")).toBeUndefined()
    expect(await cached.getDirectMessage("11")).toBeDefined()
    expect(first.id).toBe("30")
    expect(firstDm.id).toBe("10")

    // Lookups check expiry against the client's logical Clock, so moving it forward replaces a host sleep
    const clock = monotonicClock()
    const expiring = await setup(mode, { users: { maxAgeMs: 60_000 }, directMessages: { maxAgeMs: 0 } })
    await expiring.fetchUser("30")
    await expiring.fetchDirectMessage()
    expect(await expiring.getDirectMessage()).toBeUndefined()
    expect(await expiring.getUser()).toBeDefined()
    clock.advance(60_000)
    expect(await expiring.getUser()).toBeUndefined()
})

test.each(modes)("%s caches overlapping unrelated user and direct-message fetches", async (mode) => {
    const releases = new Map<string, () => void>()
    rest(async (url) => {
        const path = new URL(url).pathname
        await new Promise<void>((resolve) => releases.set(path, resolve))
        const id = path.split("/").at(-1)!
        return Response.json(path.startsWith("/api/v1/users/") ? user(id) : directMessage(id))
    })
    const api = await setup(mode, { users: true, directMessages: true })
    const pending = [
        api.fetchUser("30"),
        api.fetchUser("31"),
        api.fetchDirectMessage("10"),
        api.fetchDirectMessage("11"),
    ]
    await vi.waitFor(() => expect(releases.size).toBe(4))
    for (const path of ["/api/v1/channels/11", "/api/v1/users/31", "/api/v1/channels/10", "/api/v1/users/30"])
        releases.get(path)!()
    await Promise.all(pending)

    expect((await api.getUser("30"))?.id).toBe("30")
    expect((await api.getUser("31"))?.id).toBe("31")
    expect((await api.getDirectMessage("10"))?.id).toBe("10")
    expect((await api.getDirectMessage("11"))?.id).toBe("11")
})

test.each(modes)(
    "%s promotes user and direct-message cache lookups without promoting diagnostics or enumeration",
    async (mode) => {
        rest(async (url) => {
            const path = new URL(url).pathname
            if (path.startsWith("/api/v1/users/")) return Response.json(user(path.split("/").at(-1)!))
            return Response.json(directMessage(path.split("/").at(-1)!))
        })
        const settings = { maxEntries: 2, maxBytes: 4_194_304 }
        const lru = await setup(mode, { users: settings, directMessages: settings })

        await lru.fetchUser("30")
        await lru.fetchUser("31")
        const userBytes = lru.diagnostics().caches.users.accountedBytes
        expect((await lru.getUser("30"))?.id).toBe("30")
        expect(lru.diagnostics().caches.users.accountedBytes).toBe(userBytes)
        await lru.fetchUser("32")
        expect(await lru.getUser("31")).toBeUndefined()
        expect((await lru.getUser("30"))?.id).toBe("30")
        expect((await lru.getUser("32"))?.id).toBe("32")
        expect(lru.diagnostics().caches.users).toMatchObject({
            retainedEntries: 2,
            maxEntries: 2,
            maxBytes: 4_194_304,
        })

        await lru.fetchDirectMessage("10")
        await lru.fetchDirectMessage("11")
        const directMessageBytes = lru.diagnostics().caches.directMessages.accountedBytes
        expect((await lru.getDirectMessage("10"))?.id).toBe("10")
        expect(lru.diagnostics().caches.directMessages.accountedBytes).toBe(directMessageBytes)
        await lru.fetchDirectMessage("12")
        expect(await lru.getDirectMessage("11")).toBeUndefined()
        expect((await lru.getDirectMessage("10"))?.id).toBe("10")
        expect((await lru.getDirectMessage("12"))?.id).toBe("12")
        expect(lru.diagnostics().caches.directMessages).toMatchObject({
            retainedEntries: 2,
            maxEntries: 2,
            maxBytes: 4_194_304,
        })

        const observed = await setup(mode, { users: settings, directMessages: settings })
        await observed.fetchUser("40")
        await observed.fetchUser("41")
        expect((await observed.cacheEntries("users")).map((entry) => entry.id)).toEqual(["40", "41"])
        expect(observed.diagnostics().caches.users.retainedEntries).toBe(2)
        await observed.fetchUser("42")
        expect(await observed.getUser("40")).toBeUndefined()
        expect((await observed.getUser("41"))?.id).toBe("41")

        await observed.fetchDirectMessage("20")
        await observed.fetchDirectMessage("21")
        expect((await observed.cacheEntries("directMessages")).map((entry) => entry.id)).toEqual(["20", "21"])
        expect(observed.diagnostics().caches.directMessages.retainedEntries).toBe(2)
        await observed.fetchDirectMessage("22")
        expect(await observed.getDirectMessage("20")).toBeUndefined()
        expect((await observed.getDirectMessage("21"))?.id).toBe("21")
    },
)

test.each(modes)("%s prevents an overlapping stale user read from replacing a gateway observation", async (mode) => {
    const dispatch = await gateway()
    let delayed = false
    let started = false
    let release!: () => void
    rest(async () => {
        if (!delayed) return Response.json(user())
        started = true
        await new Promise<void>((resolve) => {
            release = resolve
        })
        return Response.json(user("30", { username: "stale read" }))
    })
    const api = await setup(mode, { users: true })
    await api.connect()
    await api.fetchUser()
    delayed = true
    const reading = api.fetchUser()
    await vi.waitFor(() => expect(started).toBe(true))
    dispatch("USER_UPDATE", user("30", { username: "gateway observation" }))
    await vi.waitFor(async () => expect((await api.getUser())?.username).toBe("gateway observation"))
    release()
    await reading
    expect((await api.getUser())?.username).toBe("gateway observation")
})

test.each(modes)("%s prevents group-edit cache races from retaining stale reads", async (mode) => {
    for (const clear of [false, true])
        for (const completion of ["readFirst", "writeFirst"] as const) {
            let patchStarted = false
            let readStarted = false
            let completedConflictingRead = false
            let releasePatch: (() => void) | undefined
            let releaseRead: (() => void) | undefined
            rest(async (url, init) => {
                const path = new URL(url).pathname
                if (path !== "/api/v1/channels/10") throw Error(`Unexpected request ${init.method} ${path}`)
                if (init.method === "PATCH") {
                    patchStarted = true
                    await new Promise<void>((resolve) => {
                        releasePatch = resolve
                    })
                    return Response.json(group("10", { name: "after" }))
                }
                if (!patchStarted) return Response.json(group("10", { name: "before" }))
                if (!completedConflictingRead) {
                    completedConflictingRead = true
                    readStarted = true
                    await new Promise<void>((resolve) => {
                        releaseRead = resolve
                    })
                    return Response.json(group("10", { name: "before" }))
                }
                return Response.json(group("10", { name: "after" }))
            })
            const api = await setup(mode, { directMessages: true })
            const editing = api.editGroup("10", { name: "after" })
            void editing.catch(() => {})
            let reading: ReturnType<typeof api.fetchDirectMessage> | undefined
            try {
                await vi.waitFor(() => expect(patchStarted).toBe(true))
                if (clear) api.clearCache()
                reading = api.fetchDirectMessage("10")
                void reading.catch(() => {})
                await vi.waitFor(() => expect(readStarted).toBe(true))

                if (completion === "readFirst") {
                    releaseRead!()
                    expect((await reading).name).toBe("before")
                    releasePatch!()
                    expect((await editing).name).toBe("after")
                } else {
                    releasePatch!()
                    expect((await editing).name).toBe("after")
                    releaseRead!()
                    expect((await reading).name).toBe("before")
                }
                const cached = await api.getDirectMessage()
                expect(cached === undefined || cached.name === "after").toBe(true)
                expect((await api.fetchDirectMessage("10")).name).toBe("after")
                expect((await api.getDirectMessage())?.name).toBe("after")
            } finally {
                releaseRead?.()
                releasePatch?.()
                await Promise.allSettled([editing, ...(reading ? [reading] : [])])
            }
        }
})

test.each(modes)("%s keeps successful close and recipient removal from retaining overlapping reads", async (mode) => {
    for (const mutation of ["close", "removeRecipient"] as const) {
        let deleteStarted = false
        let readStarted = false
        let requests = 0
        let releaseDelete: (() => void) | undefined
        let releaseRead: (() => void) | undefined
        const snapshot = mutation === "close" ? directMessage() : group("10")
        rest(async (url, init) => {
            const path = new URL(url).pathname
            if (++requests === 1) {
                if (path !== "/api/v1/channels/10") throw Error(`Unexpected request ${init.method} ${path}`)
                return Response.json(snapshot)
            }
            if (requests === 2) {
                const expected = mutation === "close" ? "/api/v1/channels/10" : "/api/v1/channels/10/recipients/31"
                if (path !== expected) throw Error(`Unexpected request ${init.method} ${path}`)
                deleteStarted = true
                await new Promise<void>((resolve) => {
                    releaseDelete = resolve
                })
                return new Response(null, { status: 204 })
            }
            if (requests !== 3 || path !== "/api/v1/channels/10")
                throw Error(`Unexpected request ${init.method} ${path}`)
            readStarted = true
            await new Promise<void>((resolve) => {
                releaseRead = resolve
            })
            return Response.json(snapshot)
        })
        const api = await setup(mode, { directMessages: true })
        const closing = mutation === "close" ? api.closeDirectMessage() : api.removeRecipient("10", "31")
        void closing.catch(() => {})
        let reading: ReturnType<typeof api.fetchDirectMessage> | undefined
        try {
            await vi.waitFor(() => expect(deleteStarted).toBe(true))
            reading = api.fetchDirectMessage()
            void reading.catch(() => {})
            await vi.waitFor(() => expect(readStarted).toBe(true))
            releaseDelete!()
            await expect(closing).resolves.toBeUndefined()
            expect(await api.getDirectMessage()).toBeUndefined()
            releaseRead!()
            expect((await reading).id).toBe("10")
            expect(await api.getDirectMessage()).toBeUndefined()
        } finally {
            releaseRead?.()
            releaseDelete?.()
            await Promise.allSettled([closing, ...(reading ? [reading] : [])])
        }
    }
})

test.each(modes)("%s keeps other cached private channels when a conversation opens by user ID", async (mode) => {
    let opening = "success" as "success" | "failure"
    rest(async (url, init) => {
        const path = new URL(url).pathname
        const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined
        if (path === "/api/v1/channels/10") return Response.json(directMessage("10"))
        if (path === "/api/v1/users/@me/channels") {
            if (opening === "failure") throw Error("fixture opening failure")
            return Response.json(directMessage("12", { recipients: [user("31")] }))
        }
        if (path === "/api/v1/channels/12/messages") return Response.json(message("80", "12"))
        throw Error(`Unexpected request ${init.method} ${path} ${JSON.stringify(body)}`)
    })
    const api = await setup(mode, { directMessages: true })

    await api.fetchDirectMessage("10")
    expect((await api.open("31")).id).toBe("12")
    expect((await api.getDirectMessage("10"))?.id).toBe("10")
    expect((await api.getDirectMessage("12"))?.id).toBe("12")
    expect((await api.send("31", { content: "fixture" })).channelId).toBe("12")
    expect((await api.getDirectMessage("10"))?.id).toBe("10")

    // A failed opening names no channel, so it clears the whole direct-message cache
    opening = "failure"
    await expect(api.open("31")).rejects.toMatchObject({ operation: "directMessages.open" })
    expect(await api.getDirectMessage("10")).toBeUndefined()
    expect(await api.getDirectMessage("12")).toBeUndefined()
})

test.each(modes)("%s invalidates direct-message cache races around nested send opening", async (mode) => {
    let opening = "success" as "success" | "failure"
    let openStarted = false
    let readStarted = false
    let completedConflictingRead = false
    let releaseOpen: (() => void) | undefined
    let releaseRead: (() => void) | undefined
    rest(async (url, init) => {
        const path = new URL(url).pathname
        if (path === "/api/v1/users/@me/channels") {
            if (opening === "failure") throw Error("fixture opening failure")
            openStarted = true
            await new Promise<void>((resolve) => {
                releaseOpen = resolve
            })
            return Response.json(directMessage("10", { last_message_id: "71" }))
        }
        if (path === "/api/v1/channels/10") {
            if (!completedConflictingRead) {
                completedConflictingRead = true
                readStarted = true
                await new Promise<void>((resolve) => {
                    releaseRead = resolve
                })
                return Response.json(directMessage("10", { last_message_id: "70" }))
            }
            return Response.json(directMessage("10", { last_message_id: "71" }))
        }
        if (path === "/api/v1/channels/10/messages") return Response.json(message("80", "10"))
        throw Error(`Unexpected request ${init.method} ${path}`)
    })
    const api = await setup(mode, { directMessages: true })
    const sending = api.send("30", { content: "fixture" })
    void sending.catch(() => {})
    let reading: ReturnType<typeof api.fetchDirectMessage> | undefined
    try {
        await vi.waitFor(() => expect(openStarted).toBe(true))
        reading = api.fetchDirectMessage("10")
        void reading.catch(() => {})
        await vi.waitFor(() => expect(readStarted).toBe(true))
        releaseRead!()
        expect((await reading).lastMessageId).toBe("70")
        releaseOpen!()
        expect((await sending).channelId).toBe("10")
        expect(await api.getDirectMessage("10")).toBeUndefined()
        expect((await api.fetchDirectMessage("10")).lastMessageId).toBe("71")

        opening = "failure"
        await expect(api.send("30", { content: "fixture" })).rejects.toMatchObject({
            _tag: "MessageError",
            reason: "network",
            outcome: "notDispatched",
        })
        expect(await api.getDirectMessage("10")).toBeUndefined()
    } finally {
        releaseRead?.()
        releaseOpen?.()
        await Promise.allSettled([sending, ...(reading ? [reading] : [])])
    }
})

test.each(modes)("%s reports the DM-opening rejection when send cannot reach message creation", async (mode) => {
    const calls: string[] = []
    rest(async (url) => {
        calls.push(new URL(url).pathname)
        return Response.json(
            { code: "CAPTCHA_REQUIRED", message: "private provider explanation", unreviewed: "private extra data" },
            { status: 400 },
        )
    })
    const api = await setup(mode)
    const error = await api.send("30", { content: "private submitted message" }).catch((failure) => failure)
    expect(error).toMatchObject({
        _tag: "MessageError",
        reason: "rejected",
        outcome: "notDispatched",
        status: 400,
        apiError: { code: "captchaRequired", providerCode: "CAPTCHA_REQUIRED" },
    })
    expect(JSON.stringify(error) + error.message).not.toContain("private")
    expect(calls).toEqual(["/api/v1/users/@me/channels"])
})

test.each(modes)("%s retries reads but never repeats uncertain conversation writes or sends", async (mode) => {
    const clock = sdkClock()
    const api = await setup(mode)
    let calls = 0
    rest(async () => {
        if (++calls === 1) throw Error("private read failure")
        return Response.json(user())
    })
    expect((await driveSdkTime(clock, api.fetchUser())).id).toBe("30")
    expect(calls).toBe(2)

    calls = 0
    rest(async () => {
        calls++
        throw Error("private open failure")
    })
    await expect(api.open("30")).rejects.toMatchObject({
        _tag: "UserOperationError",
        operation: "directMessages.open",
        reason: "network",
        outcome: "unknown",
    })
    expect(calls).toBe(1)

    const paths: string[] = []
    rest(async (url) => {
        paths.push(new URL(url).pathname)
        if (paths.length === 1) return Response.json(directMessage("77"))
        throw Error("private send failure")
    })
    const error = await api.send("30", { content: "fixture" }).catch((failure) => failure)
    expect(error).toMatchObject({ _tag: "MessageError", reason: "network", outcome: "unknown" })
    expect(JSON.stringify(error)).not.toContain("private send failure")
    expect(paths).toEqual(["/api/v1/users/@me/channels", "/api/v1/channels/77/messages"])
})

test.each(modes)(
    "%s waits for direct-message send cancellation cleanup and rejects work after shutdown",
    async (mode) => {
        let active = false
        let cleaned = false
        // The aborted send finishes its cleanup only when the test releases it
        const cleanup = Promise.withResolvers<void>()
        let aborted = false
        rest(
            (url, init) =>
                new Promise<Response>((resolve, reject) => {
                    if (new URL(url).pathname === "/api/v1/users/@me/channels") {
                        resolve(Response.json(directMessage("77")))
                        return
                    }
                    active = true
                    init.signal?.addEventListener(
                        "abort",
                        () => {
                            aborted = true
                            void cleanup.promise.then(() => {
                                cleaned = true
                                reject(Error("fixture cancellation"))
                            })
                        },
                        { once: true },
                    )
                }),
        )
        const api = await setup(mode)
        try {
            const controller = new AbortController()
            const pending = api.native
                ? Effect.runPromiseExit(api.native.directMessages.send("30", { content: "fixture" }), {
                      signal: controller.signal,
                  })
                : api.send("30", { content: "fixture" }, { signal: controller.signal }).catch((error) => error)
            let settled = false
            void pending.finally(() => {
                settled = true
            })
            await vi.waitFor(() => expect(active).toBe(true))
            controller.abort()
            await vi.waitFor(() => expect(aborted).toBe(true))
            // One host turn drains the promise jobs that would settle a send not waiting for its cleanup
            await turn()
            expect(settled).toBe(false)
            cleanup.resolve()
            const error = await pending
            if (mode === "default") expect(error).toMatchObject({ _tag: "CancelledError" })
            else expect(Exit.isFailure(error) && Cause.hasInterruptsOnly(error.cause)).toBe(true)
            expect(cleaned).toBe(true)
        } finally {
            // Release the held cleanup so a failed assertion does not stall client shutdown
            cleanup.resolve()
        }

        await api.close()
        await expect(api.fetchUser()).rejects.toMatchObject({ _tag: "ClientClosedError" })
        await expect(api.send("30", { content: "fixture" })).rejects.toMatchObject({ _tag: "ClientClosedError" })
    },
)

test.each(modes)(
    "%s a shutdown while the private conversation opens reports the message as not dispatched",
    async (mode) => {
        const opening = Promise.withResolvers<void>()
        const paths: string[] = []
        rest((url, init) => {
            paths.push(new URL(url).pathname)
            opening.resolve()
            return new Promise<Response>((_resolve, reject) =>
                init.signal!.addEventListener("abort", () => reject(init.signal!.reason)),
            )
        })
        const api = await setup(mode)
        const pending = api.send("30", { content: "fixture" }).catch((error: unknown) => error)
        await opening.promise
        await api.close()
        // Opening the conversation is preparation, so the message itself was never sent
        expect(await pending).toMatchObject({
            _tag: "ClientClosedError",
            outcome: "notDispatched",
            details: { outcome: "notDispatched" },
        })
        expect(paths).toEqual(["/api/v1/users/@me/channels"])
    },
)

test.each(modes)("%s delivers complete private events and resolves cache conflicts before handlers", async (mode) => {
    const dispatch = await gateway()
    rest(async (url) => {
        const path = new URL(url).pathname
        if (path === "/api/v1/users/30") return Response.json(user())
        if (path === "/api/v1/channels/10") return Response.json(directMessage())
        throw Error(`Unexpected request ${path}`)
    })
    const api = await setup(mode, { users: true, directMessages: true })
    await api.fetchUser()
    await api.fetchDirectMessage()
    await api.connect()
    const seen: { event: EventName; value: unknown; cached: unknown }[] = []
    for (const event of [
        "userUpdate",
        "directMessageCreate",
        "directMessageUpdate",
        "directMessageRecipientAdd",
        "directMessageRecipientRemove",
        "directMessageDelete",
    ] as const)
        await api.on(event, async (value) => {
            const id = "channelId" in value ? value.channelId : value.id
            const cached = event === "userUpdate" ? await api.getUser(id) : await api.getDirectMessage(id)
            seen.push({ event, value, cached })
        })

    dispatch("USER_UPDATE", user("30", { username: "event user" }))
    await vi.waitFor(() => expect(seen).toHaveLength(1))
    dispatch("CHANNEL_CREATE", directMessage("40", { name: "created" }))
    await vi.waitFor(() => expect(seen).toHaveLength(2))
    dispatch("CHANNEL_UPDATE", directMessage("40", { name: "updated" }))
    await vi.waitFor(() => expect(seen).toHaveLength(3))
    dispatch("CHANNEL_RECIPIENT_ADD", { channel_id: "40", user: { id: "31" } })
    await vi.waitFor(() => expect(seen).toHaveLength(4))
    dispatch("CHANNEL_RECIPIENT_REMOVE", { channel_id: "40", user: { id: "31" } })
    await vi.waitFor(() => expect(seen).toHaveLength(5))
    dispatch("CHANNEL_DELETE", directMessage("40"))
    await vi.waitFor(() => expect(seen).toHaveLength(6))
    expect(seen.map(({ event }) => event)).toEqual([
        "userUpdate",
        "directMessageCreate",
        "directMessageUpdate",
        "directMessageRecipientAdd",
        "directMessageRecipientRemove",
        "directMessageDelete",
    ])
    expect(seen[0]?.cached).toMatchObject({ username: "event user" })
    expect(seen[1]?.cached).toMatchObject({ name: "created" })
    expect(seen[2]?.cached).toMatchObject({ name: "updated" })
    expect(seen.slice(3).every(({ cached }) => cached === undefined)).toBe(true)
    expect(Object.isFrozen(seen[0]?.value) && Object.isFrozen(seen[1]?.value)).toBe(true)
    expect(await api.getDirectMessage("10")).toBeUndefined()
    expect(await api.getUser()).toMatchObject({ username: "event user" })
})

test.each(modes)("%s keeps the account-wide reply mention preference on users and recipients", async (mode) => {
    rest(async (url) => {
        const path = new URL(url).pathname
        if (path === "/api/v1/users/30") return Response.json(user("30", { mention_flags: 2 }))
        if (path === "/api/v1/users/31") return Response.json(user("31"))
        // A preference Fluxer adds later is left out instead of failing the read
        if (path === "/api/v1/users/32") return Response.json(user("32", { mention_flags: 3 }))
        if (path === "/api/v1/channels/11")
            return Response.json(
                group("11", {
                    recipients: [user("30", { mention_flags: 1 }), user("31"), user("32", { mention_flags: 7 })],
                }),
            )
        throw Error(`Unexpected request ${path}`)
    })
    const api = await setup(mode)
    expect(await api.fetchUser("30")).toMatchObject({ id: "30", mentionFlags: 2 })
    expect(await api.fetchUser("31")).not.toHaveProperty("mentionFlags")
    const fetched = await api.fetchDirectMessage("11")
    expect(fetched.recipients[0]).toMatchObject({ id: "30", mentionFlags: 1 })
    expect(fetched.recipients[1]).not.toHaveProperty("mentionFlags")
    const unknown = await api.fetchUser("32")
    expect(unknown).toMatchObject({ id: "32" })
    expect(unknown).not.toHaveProperty("mentionFlags")
    expect(fetched.recipients[2]).toMatchObject({ id: "32" })
    expect(fetched.recipients[2]).not.toHaveProperty("mentionFlags")
})

test.each(modes)("%s keeps the group adult flag and last pin time from reads and channel updates", async (mode) => {
    const dispatch = await gateway()
    rest(async (url) => {
        const path = new URL(url).pathname
        if (path === "/api/v1/channels/11")
            return Response.json(group("11", { nsfw: true, last_pin_timestamp: "2026-09-09T12:00:00.000Z" }))
        if (path === "/api/v1/channels/10") return Response.json(directMessage("10", { last_pin_timestamp: null }))
        throw Error(`Unexpected request ${path}`)
    })
    const api = await setup(mode)
    expect(await api.fetchDirectMessage("11")).toMatchObject({
        type: "group",
        nsfw: true,
        lastPinTimestamp: "2026-09-09T12:00:00.000Z",
    })
    const direct = await api.fetchDirectMessage("10")
    expect(direct).toMatchObject({ type: "dm", lastPinTimestamp: null })
    expect(direct).not.toHaveProperty("nsfw")
    await api.connect()
    const updates: unknown[] = []
    await api.on("directMessageUpdate", (value) => {
        updates.push(value)
    })
    dispatch("CHANNEL_UPDATE", group("11", { nsfw: true, last_pin_timestamp: "2026-09-10T08:30:00.000Z" }))
    await vi.waitFor(() => expect(updates).toHaveLength(1))
    expect(updates[0]).toMatchObject({ id: "11", nsfw: true, lastPinTimestamp: "2026-09-10T08:30:00.000Z" })
})

test.each(modes)("%s carries the added account's identity on a recipient change", async (mode) => {
    const dispatch = await gateway()
    rest(async (url) => {
        throw Error(`Unexpected request ${new URL(url).pathname}`)
    })
    const api = await setup(mode)
    await api.connect()
    const added: EventMap["directMessageRecipientAdd"][] = []
    await api.on("directMessageRecipientAdd", (value) => {
        added.push(value)
    })
    // Fluxer sends the account's public user, without private fields
    const { email: _email, mfa_enabled: _mfa, ...publicUser } = user("31", { username: "newcomer", global_name: "New" })
    dispatch("CHANNEL_RECIPIENT_ADD", { channel_id: "40", user: publicUser })
    dispatch("CHANNEL_RECIPIENT_ADD", { channel_id: "40", user: { id: "32" } })
    await vi.waitFor(() => expect(added).toHaveLength(2))
    expect(added[0]).toMatchObject({
        channelId: "40",
        userId: "31",
        user: { id: "31", username: "newcomer", displayName: "New", discriminator: "0001" },
    })
    expect(added[1]).toEqual({ channelId: "40", userId: "32" })
})

function rest(handler: (url: string, init: RequestInit) => Promise<Response>) {
    stubFetchWithHostedDiscovery((url: string, init: RequestInit) =>
        url.endsWith("/gateway/bot")
            ? Promise.resolve(Response.json({ url: "wss://gateway.fluxer.com" }))
            : handler(url, init),
    )
}

async function setup(mode: Mode, cache?: ClientOptions["cache"]) {
    const scope = Scope.makeUnsafe()
    const options = cache === undefined ? { token: "fixture" } : { token: "fixture", cache }
    const defaultApi = mode === "default" ? createClient(options) : undefined
    const native =
        mode === "native"
            ? await Effect.runPromise(createNative(options as NativeClientOptions).pipe(Scope.provide(scope)))
            : undefined
    const close = async () => (defaultApi ? settle(defaultApi.shutdown()) : settle(native!.shutdown()))
    onTestFinished(async () => {
        await close()
        await Effect.runPromise(Scope.close(scope, Exit.void))
    })
    return {
        defaultApi,
        native,
        close,
        connect: async () => (defaultApi ? settle(defaultApi.connect()) : settle(native!.connect())),
        diagnostics: () => (defaultApi ? defaultApi.diagnostics() : native!.diagnostics()),
        clearCache: () => {
            if (defaultApi) defaultApi.cache.clear()
            else native!.cache.clear()
        },
        cacheEntries: async (kind: "users" | "directMessages") =>
            defaultApi ? defaultApi.cache.entries(kind) : settle(native!.cache.entries(kind)),
        getUser: async (id = "30") => (defaultApi ? defaultApi.users.get(id) : settle(native!.users.get(id))),
        getDirectMessage: async (id = "10") =>
            defaultApi ? defaultApi.directMessages.get(id) : settle(native!.directMessages.get(id)),
        fetchUser: async (id = "30", options?: RequestOptions) =>
            defaultApi ? settle(defaultApi.users.fetch(id, options)) : settle(native!.users.fetch(id, options)),
        fetchSelf: async (options?: RequestOptions) =>
            defaultApi ? settle(defaultApi.users.fetchSelf(options)) : settle(native!.users.fetchSelf(options)),
        open: async (id = "30", options?: RequestOptions) =>
            defaultApi
                ? settle(defaultApi.directMessages.open(id, options))
                : settle(native!.directMessages.open(id, options)),
        fetchDirectMessage: async (id = "10", options?: RequestOptions) =>
            defaultApi
                ? settle(defaultApi.directMessages.fetch(id, options))
                : settle(native!.directMessages.fetch(id, options)),
        fetchAllDirectMessages: async (options?: RequestOptions) =>
            defaultApi
                ? settle(defaultApi.directMessages.fetchAll(options))
                : settle(native!.directMessages.fetchAll(options)),
        fetchLatestMessages: async (ids: readonly string[], options?: RequestOptions) =>
            defaultApi
                ? settle(defaultApi.directMessages.fetchLatestMessages(ids, options))
                : settle(native!.directMessages.fetchLatestMessages(ids, options)),
        editGroup: async (id: string, input: Record<string, unknown>, options?: RequestOptions) =>
            defaultApi
                ? settle(defaultApi.directMessages.editGroup(id, input, options))
                : settle(native!.directMessages.editGroup(id, input, options)),
        closeDirectMessage: async (id = "10", options?: RequestOptions) =>
            defaultApi
                ? settle(defaultApi.directMessages.close(id, options))
                : settle(native!.directMessages.close(id, options)),
        removeRecipient: async (id: string, userId: string, options?: RequestOptions) =>
            defaultApi
                ? settle(defaultApi.directMessages.removeRecipient(id, userId, options))
                : settle(native!.directMessages.removeRecipient(id, userId, options)),
        send: async (id: string, input: ReplyInput, options?: RequestOptions) =>
            defaultApi
                ? settle(defaultApi.directMessages.send(id, input, options))
                : settle(native!.directMessages.send(id, input, options)),
        on: async <K extends EventName>(event: K, handler: (value: EventMap[K]) => void | Promise<void>) =>
            defaultApi
                ? defaultApi.on(event, handler)
                : settle(
                      native!
                          .on(event, (value) => Effect.promise(() => Promise.resolve(handler(value))))
                          .pipe(Scope.provide(scope)),
                  ),
    }
}

async function gateway() {
    const server = await startGatewayServer({ heartbeatIntervalMs: 600_000, sessionId: "fixture" })
    return (event: string, data: unknown) => server.dispatch(event, data)
}
