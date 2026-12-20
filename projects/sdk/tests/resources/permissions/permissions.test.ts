import { typedResult } from "../../support/settle.js"
import { setImmediate as turn } from "node:timers/promises"
import { Cause, Clock, Effect, Exit, Scope } from "effect"
import { afterEach, expect, onTestFinished, test, vi } from "vitest"
import {
    ChannelType,
    createClient,
    errors,
    GuildOperationError,
    Permissions,
    permissionBits,
    type ClientOptions,
    type RequestOptions,
    type PermissionFetchOptions,
    type GuildPublicThreadChannel,
    type PermissionInput,
    type PermissionTarget,
    type MemberReference,
} from "../../../src/index.js"
import { createTestClient, fixtures } from "../../../src/testing.js"
import { createClient as createNative, type ClientOptions as NativeClientOptions } from "../../../src/effect.js"
import { modes, type Mode } from "../../support/both-apis.js"
import { stubFetchWithHostedDiscovery } from "../../support/hosted-discovery.js"

const allPermissions = (1n << 64n) - 1n
const unknownPermission = 1n << 63n

afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

const guild = (ownerId = "99") => ({ id: "20", ownerId, name: "fixture", features: [], icon: null })
const member = (roleIds: readonly string[] = ["40"], userId = "30") => ({
    guildId: "20",
    userId,
    username: "fixture",
    isBot: true,
    roleIds,
    joinedAt: "2026-09-08T12:00:00Z",
    nickname: null,
    avatar: null,
})
const role = (id: string, permissions: bigint, guildId = "20") => ({
    guildId,
    id,
    name: `role-${id}`,
    color: 0,
    position: 1,
    permissions,
    hoist: false,
    mentionable: false,
    managed: false,
})
const channel = (overwrites: NonNullable<PermissionInput["channel"]>["permissionOverwrites"] = []) => ({
    id: "50",
    guildId: "20",
    type: 0 as const,
    permissionOverwrites: overwrites,
})
const input = (overwrites: NonNullable<PermissionInput["channel"]>["permissionOverwrites"] = []): PermissionInput => ({
    guild: guild(),
    member: member(),
    roles: [role("20", 1n << 1n), role("40", (1n << 2n) | unknownPermission)],
    channel: channel(overwrites),
})
const target: PermissionTarget = { guildId: "20", userId: "30", channelId: "50" }

const unwrap = <A, E>(value: { isErr(): boolean; value?: A; error?: E }): A => {
    if (value.isErr()) throw value.error
    return value.value!
}
async function run<A, E>(effect: Effect.Effect<A, E>, signal?: AbortSignal): Promise<A> {
    const result = await Effect.runPromise(typedResult(effect), signal ? { signal } : undefined)
    if (result._tag === "Failure") throw result.failure
    return result.success
}
function rest(handler: (url: string, init: RequestInit) => Promise<Response>) {
    stubFetchWithHostedDiscovery((url: string, init: RequestInit) => handler(url, init))
}
async function setup(mode: Mode) {
    const scope = Scope.makeUnsafe()
    const options = { token: "fixture", cache: { guilds: true, members: true, roles: true, channels: true } }
    const defaultApi = mode === "default" ? createClient(options as ClientOptions) : undefined
    const native =
        mode === "native"
            ? await run(createNative(options as NativeClientOptions).pipe(Scope.provide(scope)))
            : undefined
    const close = async () => (defaultApi ? unwrap(await defaultApi.shutdown()) : run(native!.shutdown()))
    onTestFinished(async () => {
        await close()
        await Effect.runPromise(Scope.close(scope, Exit.void))
    })
    return {
        defaultApi,
        native,
        calculate: (value: PermissionInput): bigint =>
            defaultApi ? defaultApi.permissions.calculate(value) : native!.permissions.calculate(value),
        fetch: async (value: PermissionTarget, options?: PermissionFetchOptions) =>
            defaultApi
                ? unwrap(await defaultApi.permissions.fetch(value, options))
                : run(native!.permissions.fetch(value, options)),
        fetchChannels: async (value: MemberReference, options?: RequestOptions) =>
            defaultApi
                ? unwrap(await defaultApi.permissions.fetchChannels(value, options))
                : run(native!.permissions.fetchChannels(value, options)),
        shutdown: close,
    }
}

test.each(modes)("%s calculates a bigint with owner/admin bypass and Fluxer overwrite precedence", async (mode) => {
    const api = await setup(mode)
    const overwrites = [
        { id: "20", type: "role" as const, allow: 1n << 3n, deny: 1n << 1n },
        { id: "40", type: "role" as const, allow: 1n << 3n, deny: (1n << 2n) | (1n << 3n) },
        { id: "30", type: "member" as const, allow: 1n << 4n, deny: 1n << 3n },
    ]
    const calculated = api.calculate(input(overwrites))
    expect(typeof calculated).toBe("bigint")
    expect(calculated).toBe(unknownPermission | (1n << 4n))

    const conflictingRoleOverwrites = [
        { id: "40", type: "role" as const, allow: 1n << 5n, deny: 0n },
        { id: "41", type: "role" as const, allow: 0n, deny: 1n << 5n },
    ]
    for (const roleOverwrites of [conflictingRoleOverwrites, [...conflictingRoleOverwrites].reverse()])
        expect(
            api.calculate({
                ...input(),
                member: member(["40", "41"]),
                roles: [role("20", 0n), role("40", 0n), role("41", 0n)],
                channel: channel(roleOverwrites),
            }),
        ).toBe(1n << 5n)

    expect(api.calculate({ ...input(), guild: guild("30") })).toBe(allPermissions)
    expect(
        api.calculate({
            ...input([{ id: "20", type: "role", allow: 0n, deny: allPermissions }]),
            roles: [role("20", 0n), role("40", Permissions.Administrator | unknownPermission)],
        }),
    ).toBe(allPermissions)
})

test.each(modes)(
    "%s ignores overwrites for other members and roles the member lacks, in either order",
    async (mode) => {
        const api = await setup(mode)
        const bit = (position: number) => 1n << BigInt(position)
        const roles = [
            role("20", bit(1) | bit(6) | bit(7)),
            role("40", bit(2) | bit(8) | unknownPermission),
            // A role the member does not hold, whose own permissions must not leak into the result
            role("41", bit(9)),
        ]
        const related = [
            { id: "20", type: "role" as const, allow: bit(10), deny: bit(1) },
            { id: "40", type: "role" as const, allow: bit(11), deny: bit(2) },
            { id: "30", type: "member" as const, allow: bit(12), deny: bit(6) },
        ]
        // Each unrelated overwrite allows a bit that the right answer lacks and denies a bit that the right answer keeps
        const unrelated = [
            { id: "41", type: "role" as const, allow: bit(13), deny: bit(8) },
            { id: "31", type: "member" as const, allow: bit(14), deny: bit(10) },
            { id: "42", type: "role" as const, allow: bit(15), deny: bit(11) },
            { id: "32", type: "member" as const, allow: bit(16), deny: bit(12) },
        ]
        const expected = bit(7) | bit(8) | unknownPermission | bit(10) | bit(11) | bit(12)
        const calculate = (overwrites: typeof related) =>
            api.calculate({ ...input(), roles, channel: channel(overwrites) })

        expect(calculate(related)).toBe(expected)
        expect(calculate([...unrelated, ...related])).toBe(expected)
        expect(calculate([...related, ...unrelated])).toBe(expected)
        expect(calculate([...unrelated.slice(0, 2), ...related, ...unrelated.slice(2)].reverse())).toBe(expected)
        // Only unrelated overwrites leave the guild-level permissions untouched
        expect(calculate(unrelated)).toBe(bit(1) | bit(2) | bit(6) | bit(7) | bit(8) | unknownPermission)
    },
)

test.each(modes)("%s matches overwrites by type as well as ID", async (mode) => {
    const api = await setup(mode)
    const bit = (position: number) => 1n << BigInt(position)
    const roles = [role("20", bit(1) | bit(7)), role("40", bit(2) | unknownPermission)]
    // A member overwrite never acts as the everyone or role overwrite that shares its ID, and the reverse holds too
    const sameIdOtherType = [
        { id: "20", type: "member" as const, allow: bit(10), deny: bit(1) },
        { id: "40", type: "member" as const, allow: bit(11), deny: bit(2) },
        { id: "30", type: "role" as const, allow: bit(12), deny: bit(7) },
    ]
    const base = bit(1) | bit(2) | bit(7) | unknownPermission
    for (const overwrites of [sameIdOtherType, [...sameIdOtherType].reverse()])
        expect(api.calculate({ ...input(), roles, channel: channel(overwrites) })).toBe(base)
})

test.each(modes)(
    "%s throws GuildOperationError for incomplete, inconsistent, and malformed snapshots",
    async (mode) => {
        const api = await setup(mode)
        const incomplete = [
            { ...input(), roles: [role("40", 0n)] },
            { ...input(), member: member(["41"]) },
            { ...input(), roles: [role("20", 0n), role("40", -1n)] },
            { ...input(), channel: { ...channel(), guildId: "21" } },
            { ...input(), channel: { id: "50", guildId: "20", type: 0 } },
            {
                ...input(),
                channel: channel([
                    { id: "20", type: "role", allow: 0n, deny: 0n },
                    { id: "20", type: "role", allow: 0n, deny: 0n },
                ]),
            },
        ]
        // Both API styles throw synchronously rather than returning a failed Result or Effect
        for (const value of incomplete)
            expect(() => api.calculate(value as PermissionInput)).toThrow(
                expect.objectContaining({
                    _tag: "GuildOperationError",
                    operation: "permissions.calculate",
                    reason: "input",
                    outcome: "notDispatched",
                }),
            )
        expect(() => api.calculate(null as never)).toThrow(GuildOperationError)

        const sparse = input()
        // oxlint-disable-next-line typescript/no-array-delete -- the hole is the malformed input under test
        delete (sparse.member.roleIds as string[])[0]
        expect(() => api.calculate(sparse)).toThrow(
            expect.objectContaining({ operation: "permissions.calculate", reason: "input" }),
        )
    },
)

test.each(modes)("%s fetches every permission snapshot remotely without cache suppression", async (mode) => {
    const calls: string[] = []
    rest(async (url) => {
        const path = new URL(url).pathname
        calls.push(path)
        if (path.endsWith("/guilds/20")) return Response.json(wireGuild())
        if (path.endsWith("/members/30")) return Response.json(wireMember())
        if (path.endsWith("/roles")) return Response.json([wireRole("20", 2n), wireRole("40", unknownPermission | 4n)])
        if (path.endsWith("/channels/50"))
            return Response.json(wireChannel([{ id: "30", type: 1, allow: "16", deny: "4" }]))
        throw Error(`Unexpected request ${path}`)
    })
    const api = await setup(mode)
    expect(await api.fetch(target)).toBe(unknownPermission | 2n | 16n)
    expect(await api.fetch(target)).toBe(unknownPermission | 2n | 16n)
    expect(calls).toEqual([
        "/api/v1/guilds/20",
        "/api/v1/guilds/20/members/30",
        "/api/v1/guilds/20/roles",
        "/api/v1/channels/50",
        "/api/v1/guilds/20",
        "/api/v1/guilds/20/members/30",
        "/api/v1/guilds/20/roles",
        "/api/v1/channels/50",
    ])
})

test.each(modes)("%s copies the target before remote reads can observe a caller mutation", async (mode) => {
    let entered!: () => void
    let release!: () => void
    const firstRead = new Promise<void>((resolve) => {
        entered = resolve
    })
    const continueRead = new Promise<void>((resolve) => {
        release = resolve
    })
    const calls: string[] = []
    rest(async (url) => {
        const path = new URL(url).pathname
        calls.push(path)
        if (path.endsWith("/guilds/20")) {
            entered()
            await continueRead
            return Response.json(wireGuild())
        }
        if (path.endsWith("/members/30")) return Response.json(wireMember())
        if (path.endsWith("/roles")) return Response.json([wireRole("20", 2n), wireRole("40", 4n)])
        if (path.endsWith("/channels/50")) return Response.json(wireChannel([]))
        throw Error(`Read mutated target ${path}`)
    })
    const api = await setup(mode)
    const mutableTarget = { guildId: "20", userId: "30", channelId: "50" }
    const pending = api.fetch(mutableTarget)
    await firstRead
    mutableTarget.guildId = "21"
    mutableTarget.userId = "31"
    mutableTarget.channelId = "51"
    release()
    expect(await pending).toBe(6n)
    expect(calls).toEqual([
        "/api/v1/guilds/20",
        "/api/v1/guilds/20/members/30",
        "/api/v1/guilds/20/roles",
        "/api/v1/channels/50",
    ])
})

test.each(modes)("%s preserves resource failures and rejects cross-guild remote snapshots", async (mode) => {
    const calls: string[] = []
    let channelAborted = false
    rest(async (url, init) => {
        const path = new URL(url).pathname
        calls.push(path)
        if (path.endsWith("/guilds/20")) return Response.json(wireGuild())
        if (path.endsWith("/members/30")) return Response.json(wireMember())
        // A rejection that is not retried keeps the test free of real retry backoff
        if (path.endsWith("/roles")) return Response.json({ message: "Missing access", code: 50001 }, { status: 403 })
        if (path.endsWith("/channels/50"))
            return new Promise<Response>((_resolve, reject) => {
                const abort = () => {
                    channelAborted = true
                    reject(new DOMException("Aborted", "AbortError"))
                }
                if (init.signal?.aborted) abort()
                else init.signal?.addEventListener("abort", abort, { once: true })
            })
        throw Error(`Unexpected request ${path}`)
    })
    const api = await setup(mode)
    await expect(api.fetch(target)).rejects.toMatchObject({
        _tag: "GuildOperationError",
        operation: "roles.fetchAll",
        reason: "rejected",
        status: 403,
    })
    expect(calls).toContain("/api/v1/guilds/20")
    expect(calls).toContain("/api/v1/guilds/20/members/30")
    expect(calls).toContain("/api/v1/guilds/20/roles")
    expect(channelAborted).toBe(true)

    rest(async (url) => {
        const path = new URL(url).pathname
        if (path.endsWith("/guilds/20")) return Response.json(wireGuild())
        if (path.endsWith("/members/30")) return Response.json(wireMember())
        if (path.endsWith("/roles")) return Response.json([wireRole("20", 0n), wireRole("40", 0n)])
        return Response.json(wireChannel([], "21"))
    })
    await expect(api.fetch(target)).rejects.toMatchObject({
        _tag: "GuildOperationError",
        operation: "permissions.fetch",
        reason: "response",
        // The calculation failure stays reachable, so the inconsistent field is still named
        cause: { inputValidation: { path: "input.channel" } },
    })
})

test.each(modes)("%s gives later permission reads only the shared deadline remainder", async (mode) => {
    vi.useFakeTimers({ now: 0, toFake: ["Date", "performance", "setTimeout", "clearTimeout"] })
    vi.spyOn(Effect.runSync(Clock.Clock), "monotonicTimeNanosUnsafe").mockImplementation(() =>
        BigInt(Math.floor(performance.now() * 1_000_000)),
    )
    let enteredMember!: () => void
    let enteredRoles!: () => void
    let rolesAborted = false
    const memberRead = new Promise<void>((resolve) => {
        enteredMember = resolve
    })
    const rolesRead = new Promise<void>((resolve) => {
        enteredRoles = resolve
    })
    rest(async (url, init) => {
        const path = new URL(url).pathname
        if (path.endsWith("/guilds/20")) return Response.json(wireGuild())
        if (path.endsWith("/channels/50")) return Response.json(wireChannel([]))
        if (path.endsWith("/members/30")) {
            enteredMember()
            await new Promise((resolve) => setTimeout(resolve, 40))
            return Response.json(wireMember())
        }
        if (!path.endsWith("/roles")) throw Error(`Unexpected request ${path}`)
        enteredRoles()
        return new Promise<Response>((_resolve, reject) => {
            const signal = init.signal as AbortSignal
            signal.addEventListener(
                "abort",
                () => {
                    rolesAborted = true
                    reject(new DOMException("Timed out", "AbortError"))
                },
                { once: true },
            )
        })
    })
    const api = await setup(mode)
    // With preferCache enabled, the role fetch starts only after the member's roleIds arrive and shares the remainder
    const pending = api.fetch(target, { timeoutMs: 50, preferCache: true }).then(
        () => undefined,
        (error) => error,
    )
    await memberRead
    await vi.advanceTimersByTimeAsync(40)
    await rolesRead
    await vi.advanceTimersByTimeAsync(11)
    expect(rolesAborted).toBe(true)
    expect(await pending).toMatchObject({
        _tag: "GuildOperationError",
        operation: "roles.fetchAll",
        reason: "timeout",
    })
})

test.each(modes)("%s permission fetch awaits request cleanup on cancellation", async (mode) => {
    let active = 0
    // The aborted requests finish their cleanup only when the test releases them
    const cleanup = Promise.withResolvers<void>()
    let aborted = 0
    rest(
        async (_url, init) =>
            new Promise<Response>((_resolve, reject) => {
                active++
                ;(init.signal as AbortSignal).addEventListener(
                    "abort",
                    () => {
                        aborted++
                        void cleanup.promise.then(() => {
                            active--
                            reject(new DOMException("Aborted", "AbortError"))
                        })
                    },
                    { once: true },
                )
            }),
    )
    // Prove the cancelled operation still waits for the held cleanup, then release it
    const release = async (pending: PromiseLike<unknown>) => {
        let settled = false
        const mark = () => {
            settled = true
        }
        void pending.then(mark, mark)
        await vi.waitFor(() => expect(aborted).toBe(4))
        // One host turn drains the promise jobs that would settle an operation not waiting for its cleanup
        await turn()
        expect(settled).toBe(false)
        cleanup.resolve()
    }
    const api = await setup(mode)
    try {
        const controller = new AbortController()
        if (api.native) {
            const pending = Effect.runPromiseExit(api.native.permissions.fetch(target), { signal: controller.signal })
            await vi.waitFor(() => expect(active).toBe(4))
            controller.abort()
            await release(pending)
            const failure = await pending
            expect(Exit.isFailure(failure) && Cause.hasInterruptsOnly(failure.cause)).toBe(true)
        } else {
            const pending = (async () => {
                const result = await api.defaultApi!.permissions.fetch(target, { signal: controller.signal })
                return result.isErr() ? result.error : undefined
            })()
            await vi.waitFor(() => expect(active).toBe(4))
            controller.abort()
            await release(pending)
            expect(await pending).toMatchObject({ _tag: "CancelledError" })
        }
        expect(active).toBe(0)
    } finally {
        // Release the held cleanup so a failed assertion does not stall client shutdown
        cleanup.resolve()
    }
})

// The function threadViewPermissions in fluxer_common/js/fluxer-constants/src/ThreadPermissionUtils.ts calculates a thread in its
// parent channel, then sets SendMessages exactly when SendMessagesInThreads is set. The gateway's
// guild_thread_permissions:alias_permissions applies the same rule
const thread = (overrides: Partial<GuildPublicThreadChannel> = {}): GuildPublicThreadChannel => ({
    id: "60",
    guildId: "20",
    type: ChannelType.PublicThread,
    parentId: "50",
    ownerId: "30",
    name: "fixture-thread",
    archived: false,
    locked: false,
    autoArchiveMinutes: 4320,
    archiveTimestamp: "2026-10-01T00:00:00.000Z",
    createdAt: "2026-10-01T00:00:00.000Z",
    ...overrides,
})
const { ViewChannel, SendMessages, SendMessagesInThreads } = Permissions

test.each(modes)(
    "%s calculates a thread in its parent channel with SendMessages following SendMessagesInThreads",
    async (mode) => {
        const api = await setup(mode)
        const community = (roleBits: bigint) => ({
            guild: guild(),
            member: member(),
            roles: [role("20", ViewChannel), role("40", roleBits)],
        })
        const inThread = (roleBits: bigint, overwrites: Parameters<typeof channel>[0] = []): PermissionInput => ({
            ...community(roleBits),
            channel: thread(),
            parentChannel: channel(overwrites),
        })

        // SendMessagesInThreads alone lets the member send in the thread, though not in the parent channel itself
        expect(api.calculate(inThread(SendMessagesInThreads))).toBe(ViewChannel | SendMessagesInThreads | SendMessages)
        // A parent that denies SendMessagesInThreads removes sending in its threads, while the parent keeps SendMessages
        const sender = SendMessages | SendMessagesInThreads
        const denyInThreads = [{ id: "40", type: "role" as const, allow: 0n, deny: SendMessagesInThreads }]
        expect(api.calculate(inThread(sender, denyInThreads))).toBe(ViewChannel)
        expect(api.calculate({ ...community(sender), channel: channel(denyInThreads) })).toBe(
            ViewChannel | SendMessages,
        )
        // Fluxer ignores any overwrites on the thread itself, so only the parent's apply
        const hiding = [{ id: "20", type: "role" as const, allow: 0n, deny: ViewChannel }]
        expect(api.calculate({ ...inThread(sender), channel: thread({ permissionOverwrites: hiding }) })).toBe(
            ViewChannel | sender,
        )

        // The owner and Administrator keep every bit, even where the parent denies everything
        const denyAll = [{ id: "20", type: "role" as const, allow: 0n, deny: allPermissions }]
        expect(api.calculate({ ...inThread(0n, denyAll), guild: guild("30") })).toBe(allPermissions)
        expect(api.calculate(inThread(Permissions.Administrator, denyAll))).toBe(allPermissions)
    },
)

test.each(modes)("%s rejects a thread without its own parent channel", async (mode) => {
    const api = await setup(mode)
    const { channel: _channel, ...community } = input()
    const base = { ...community, channel: thread(), parentChannel: channel() }
    const failures: [unknown, string, string][] = [
        [{ ...community, channel: thread() }, "input.parentChannel", "required"],
        [{ ...base, parentChannel: { ...channel(), id: "51" } }, "input.parentChannel", "relationship"],
        [{ ...base, parentChannel: { ...channel(), guildId: "21" } }, "input.parentChannel", "format"],
        [{ ...base, parentChannel: { id: "50", guildId: "20", type: 0 } }, "input.parentChannel", "format"],
        [{ ...base, channel: thread({ guildId: "21" }) }, "input.channel", "format"],
        // A parent channel beside a channel that is not a thread, or without any channel, would be silently ignored
        [{ ...base, channel: channel() }, "input.parentChannel", "relationship"],
        [{ ...community, parentChannel: channel() }, "input.parentChannel", "relationship"],
    ]
    for (const [value, path, constraint] of failures)
        expect(() => api.calculate(value as PermissionInput)).toThrow(
            expect.objectContaining({
                operation: "permissions.calculate",
                reason: "input",
                inputValidation: expect.objectContaining({ path, constraint }),
            }),
        )
})

test.each(modes)(
    "%s fetches a thread's parent channel after the thread and calculates the thread rule",
    async (mode) => {
        const calls: string[] = []
        rest(async (url) => {
            const path = new URL(url).pathname
            calls.push(path)
            if (path.endsWith("/guilds/20")) return Response.json(wireGuild())
            if (path.endsWith("/members/30")) return Response.json(wireMember())
            if (path.endsWith("/roles"))
                return Response.json([
                    wireRole("20", ViewChannel),
                    wireRole("40", SendMessages | SendMessagesInThreads),
                ])
            if (path.endsWith("/channels/60")) return Response.json(wireThread())
            if (path.endsWith("/channels/50"))
                return Response.json(
                    wireChannel([{ id: "40", type: 0, allow: "0", deny: String(SendMessagesInThreads) }]),
                )
            throw Error(`Unexpected request ${path}`)
        })
        const api = await setup(mode)
        expect(await api.fetch({ ...target, channelId: "60" })).toBe(ViewChannel)
        expect(calls).toEqual([
            "/api/v1/guilds/20",
            "/api/v1/guilds/20/members/30",
            "/api/v1/guilds/20/roles",
            "/api/v1/channels/60",
            "/api/v1/channels/50",
        ])
    },
)

test.each(modes)("%s gives a thread's parent read only the shared deadline remainder", async (mode) => {
    vi.useFakeTimers({ now: 0, toFake: ["Date", "performance", "setTimeout", "clearTimeout"] })
    vi.spyOn(Effect.runSync(Clock.Clock), "monotonicTimeNanosUnsafe").mockImplementation(() =>
        BigInt(Math.floor(performance.now() * 1_000_000)),
    )
    const threadRead = Promise.withResolvers<void>()
    const parentRead = Promise.withResolvers<void>()
    let parentAborted = false
    rest(async (url, init) => {
        const path = new URL(url).pathname
        if (path.endsWith("/guilds/20")) return Response.json(wireGuild())
        if (path.endsWith("/members/30")) return Response.json(wireMember())
        if (path.endsWith("/roles")) return Response.json([wireRole("20", 0n), wireRole("40", 0n)])
        if (path.endsWith("/channels/60")) {
            threadRead.resolve()
            await new Promise((resolve) => setTimeout(resolve, 40))
            return Response.json(wireThread())
        }
        if (!path.endsWith("/channels/50")) throw Error(`Unexpected request ${path}`)
        parentRead.resolve()
        return new Promise<Response>((_resolve, reject) => {
            ;(init.signal as AbortSignal).addEventListener(
                "abort",
                () => {
                    parentAborted = true
                    reject(new DOMException("Timed out", "AbortError"))
                },
                { once: true },
            )
        })
    })
    const api = await setup(mode)
    const pending = api.fetch({ ...target, channelId: "60" }, { timeoutMs: 50 }).then(
        () => undefined,
        (error) => error,
    )
    await threadRead.promise
    await vi.advanceTimersByTimeAsync(40)
    await parentRead.promise
    // The parent read has 10 ms left of the 50 ms deadline, not a deadline of its own
    await vi.advanceTimersByTimeAsync(11)
    expect(parentAborted).toBe(true)
    expect(await pending).toMatchObject({
        _tag: "ChannelOperationError",
        operation: "channels.fetch",
        reason: "timeout",
    })
})

// permissions.fetch with preferCache: Each observation comes from an enabled cache when it can be used
function cacheRest(options: { channelOverwrites?: readonly unknown[] | undefined; channelType?: number } = {}) {
    const calls: string[] = []
    let roleReads = 0
    rest(async (url) => {
        const path = new URL(url).pathname.replace("/api/v1", "")
        calls.push(path)
        if (path === "/guilds/20") return Response.json(wireGuild())
        if (path === "/guilds/20/members/30") return Response.json(wireMember())
        if (path === "/guilds/20/members/31") return Response.json(wireMember("31", ["40", "41"]))
        // Role 41 appears only from the second list read, so a first read leaves it uncached
        if (path === "/guilds/20/roles")
            return Response.json([
                wireRole("20", 2n),
                wireRole("40", 4n),
                ...(++roleReads > 1 ? [wireRole("41", 16n)] : []),
            ])
        if (path === "/channels/60") return Response.json(wireThread())
        if (path === "/channels/50")
            return Response.json({
                ...wireChannel("channelOverwrites" in options ? options.channelOverwrites : []),
                ...(options.channelType === undefined ? {} : { type: options.channelType }),
            })
        throw Error(`Unexpected request ${path}`)
    })
    return calls
}

test.each(modes)("%s preferCache makes no requests when every observation is cached", async (mode) => {
    const calls = cacheRest()
    const api = await setup(mode)
    const fresh = await api.fetch(target)
    expect(calls).toHaveLength(4)
    expect(await api.fetch(target, { preferCache: true })).toBe(fresh)
    expect(await api.fetch({ guildId: "20", userId: "30" }, { preferCache: true })).toBe(fresh)
    expect(calls).toHaveLength(4)
    // The default stays a fresh read, and an explicit false matches it
    await api.fetch(target)
    await api.fetch(target, { preferCache: false })
    expect(calls).toHaveLength(12)
})

test.each(modes)("%s preferCache fetches only what the caches lack, with one list read for roles", async (mode) => {
    const calls = cacheRest()
    const api = await setup(mode)
    await api.fetch(target)
    calls.length = 0
    // Member 31 holds role 41, which no cache has, so one list read replaces every role lookup
    expect(await api.fetch({ ...target, userId: "31" }, { preferCache: true })).toBe(2n | 4n | 16n)
    expect(calls).toEqual(["/guilds/20/members/31", "/guilds/20/roles"])
    calls.length = 0
    // Role 41 is cached now, so the same member needs no further request
    expect(await api.fetch({ ...target, userId: "31" }, { preferCache: true })).toBe(2n | 4n | 16n)
    expect(calls).toEqual([])
})

test.each(modes)("%s preferCache reads a cached channel again when it lacks its overwrite list", async (mode) => {
    const calls = cacheRest({ channelOverwrites: undefined })
    const api = await setup(mode)
    // The fresh read caches a channel without its overwrite list, which cannot settle the calculation
    await expect(api.fetch(target)).rejects.toMatchObject({ operation: "permissions.fetch", reason: "response" })
    calls.length = 0
    // The cached channel is not used, so it is read again and still fails, rather than reading as "no overwrites"
    await expect(api.fetch(target, { preferCache: true })).rejects.toMatchObject({
        operation: "permissions.fetch",
        reason: "response",
    })
    expect(calls).toEqual(["/channels/50"])
})

test.each(modes)("%s a channel of a known type without overwrites fails as a response on both paths", async (mode) => {
    cacheRest({ channelOverwrites: undefined })
    const api = await setup(mode)
    for (const options of [undefined, { preferCache: true }])
        await expect(api.fetch(target, options)).rejects.toMatchObject({
            _tag: "GuildOperationError",
            operation: "permissions.fetch",
            reason: "response",
        })
})

test.each(modes)(
    "%s a channel without overwrites fails as an unknown-outcome read that names the channel",
    async (mode) => {
        cacheRest({ channelOverwrites: undefined })
        const api = await setup(mode)
        const failure = await api.fetch(target).then(
            () => undefined,
            (error: unknown) => error as GuildOperationError,
        )
        // The channel read was sent and answered, so the failure is a read with an unknown outcome and is not retryable
        expect(failure).toMatchObject({
            reason: "response",
            outcome: "unknown",
            details: { channelId: "50", read: true, responseField: "permissionOverwrites" },
        })
        expect(failure?.hint).toEqual(expect.any(String))
        expect(errors.isRetryable(failure)).toBe(false)
    },
)

test.each(modes)("%s preferCache uses a cached thread and its cached parent without requests", async (mode) => {
    const calls = cacheRest()
    const api = await setup(mode)
    const threadTarget = { ...target, channelId: "60" }
    await api.fetch(threadTarget)
    calls.length = 0
    expect(await api.fetch(threadTarget, { preferCache: true })).toBe(2n | 4n)
    expect(calls).toEqual([])
})

test.each(modes)("%s preferCache reads only the thread when its parent channel is cached", async (mode) => {
    const calls = cacheRest()
    const api = await setup(mode)
    await api.fetch(target)
    calls.length = 0
    expect(await api.fetch({ ...target, channelId: "60" }, { preferCache: true })).toBe(2n | 4n)
    expect(calls.filter((call) => call.startsWith("/channels/"))).toEqual(["/channels/60"])
})

test.each(modes)(
    "%s a channel of an unknown type without overwrites fails as a response on both paths",
    async (mode) => {
        cacheRest({ channelOverwrites: undefined, channelType: 99 })
        const api = await setup(mode)
        for (const options of [undefined, { preferCache: true }])
            await expect(api.fetch(target, options)).rejects.toMatchObject({
                _tag: "GuildOperationError",
                operation: "permissions.fetch",
                reason: "response",
            })
    },
)

test.each(modes)(
    "%s preferCache fails with ClientClosedError on a closed client, even when all is cached",
    async (mode) => {
        cacheRest()
        const api = await setup(mode)
        await api.fetch(target)
        await api.shutdown()
        // No request was sent, so the closure reports the same outcome as a fresh read that finds the client closed
        const expected = { _tag: "ClientClosedError", outcome: "notDispatched" }
        await expect(api.fetch(target, { preferCache: true })).rejects.toMatchObject(expected)
        await expect(api.fetch(target)).rejects.toMatchObject(expected)
    },
)

test.each(modes)("%s preferCache rejects a value that is not a boolean", async (mode) => {
    const calls = cacheRest()
    const api = await setup(mode)
    for (const preferCache of ["yes", 1, null])
        await expect(api.fetch(target, { preferCache } as never)).rejects.toMatchObject({
            _tag: "GuildOperationError",
            operation: "permissions.fetch",
            reason: "input",
            inputValidation: { path: "options.preferCache" },
        })
    expect(calls).toEqual([])
})

const wireThread = () => fixtures.thread({ id: "60", guild_id: "20", parent_id: "50", owner_id: "30" })
const wireGuild = () => ({ id: "20", owner_id: "99", name: "fixture", features: [], icon: null })
const wireMember = (userId = "30", roles: readonly string[] = ["40"]) => ({
    user: { id: userId, username: "fixture", bot: true },
    roles,
    joined_at: "2026-09-08T12:00:00Z",
    nick: null,
    avatar: null,
})
const wireRole = (id: string, permissions: bigint) => ({
    id,
    name: `role-${id}`,
    color: 0,
    position: 1,
    permissions: String(permissions),
    hoist: false,
    mentionable: false,
})
const wireChannel = (permissionOverwrites: readonly unknown[] | undefined, guildId = "20") => ({
    id: "50",
    guild_id: guildId,
    type: 0,
    ...(permissionOverwrites === undefined ? {} : { permission_overwrites: permissionOverwrites }),
})

const listedChannel = (id: string, permissionOverwrites: readonly unknown[] | undefined, type = 0) => ({
    id,
    guild_id: "20",
    type,
    ...(permissionOverwrites === undefined ? {} : { permission_overwrites: permissionOverwrites }),
})

/** Serve one community with the given channel list, and record the paths that were read */
function listRest(
    channels: () => readonly unknown[],
    roles = [wireRole("20", 2n), wireRole("40", unknownPermission | 4n)],
) {
    const calls: string[] = []
    rest(async (url) => {
        const path = new URL(url).pathname
        calls.push(path)
        if (path.endsWith("/guilds/20")) return Response.json(wireGuild())
        const memberId = /\/members\/(\d+)$/.exec(path)?.[1]
        if (memberId !== undefined) return Response.json(wireMember(memberId))
        if (path.endsWith("/roles")) return Response.json(roles)
        if (path.endsWith("/guilds/20/channels")) return Response.json(channels())
        throw Error(`Unexpected request ${path}`)
    })
    return calls
}
const channelTarget: MemberReference = { guildId: "20", userId: "30" }

test.each(modes)(
    "%s fetchChannels reads each list once and calculates every listed channel in Fluxer's order",
    async (mode) => {
        const calls = listRest(() => [
            listedChannel("52", [{ id: "30", type: 1, allow: "16", deny: "4" }]),
            listedChannel("50", []),
            listedChannel("51", [{ id: "20", type: 0, allow: "0", deny: "2" }], 4),
        ])
        const api = await setup(mode)
        const result = await api.fetchChannels(channelTarget)
        expect(calls).toEqual([
            "/api/v1/guilds/20",
            "/api/v1/guilds/20/members/30",
            "/api/v1/guilds/20/roles",
            "/api/v1/guilds/20/channels",
        ])
        expect(result.map(({ channel }) => channel.id)).toEqual(["52", "50", "51"])
        expect(result.map(({ permissions }) => permissions)).toEqual([
            unknownPermission | 2n | 16n,
            unknownPermission | 2n | 4n,
            unknownPermission | 4n,
        ])
        // Each entry is what calculate gives for that channel, and the result is frozen
        for (const { channel, permissions } of result) {
            expect(permissions).toBe(
                api.calculate({
                    guild: guild(),
                    member: member(),
                    roles: [role("20", 2n), role("40", unknownPermission | 4n)],
                    channel,
                }),
            )
            expect(Object.isFrozen(channel)).toBe(true)
            expect(Object.isFrozen(result[0])).toBe(true)
        }
        expect(Object.isFrozen(result)).toBe(true)
        // Nothing is cached for the next call, so it reads the same four resources again
        await api.fetchChannels(channelTarget)
        expect(calls).toHaveLength(8)
    },
)

test.each(modes)("%s fetchChannels gives an owner or an Administrator every bit in every channel", async (mode) => {
    listRest(
        () => [listedChannel("50", [{ id: "20", type: 0, allow: "0", deny: String(allPermissions & ~(1n << 63n)) }])],
        [wireRole("20", 0n), wireRole("40", Permissions.Administrator)],
    )
    const api = await setup(mode)
    expect((await api.fetchChannels(channelTarget)).map(({ permissions }) => permissions)).toEqual([allPermissions])
    // The community owner, user 99, has no role and still gets every bit
    listRest(() => [listedChannel("50", [])], [wireRole("20", 0n), wireRole("40", 0n)])
    expect((await api.fetchChannels({ guildId: "20", userId: "99" })).map(({ permissions }) => permissions)).toEqual([
        allPermissions,
    ])
})

test.each(modes)("%s fetchChannels returns an empty list for a community without channels", async (mode) => {
    listRest(() => [])
    const api = await setup(mode)
    expect(await api.fetchChannels(channelTarget)).toEqual([])
})

test.each(modes)("%s fetchChannels leaves out a thread that appears in the list", async (mode) => {
    listRest(() => [listedChannel("50", []), wireThread()])
    const api = await setup(mode)
    expect((await api.fetchChannels(channelTarget)).map(({ channel }) => channel.id)).toEqual(["50"])
})

test.each(modes)("%s fetchChannels fails when a listed channel lacks its overwrite list", async (mode) => {
    listRest(() => [listedChannel("50", []), listedChannel("51", undefined)])
    const api = await setup(mode)
    const failure = await api.fetchChannels(channelTarget).then(
        () => undefined,
        (error: unknown) => error as GuildOperationError,
    )
    expect(failure).toMatchObject({
        _tag: "GuildOperationError",
        operation: "permissions.fetchChannels",
        reason: "response",
        outcome: "unknown",
        details: { channelId: "51", read: true, responseField: "permissionOverwrites" },
    })
    expect(errors.isRetryable(failure)).toBe(false)
})

test.each(modes)(
    "%s fetchChannels preserves resource failures and rejects invalid input before any read",
    async (mode) => {
        const calls = listRest(() => [])
        const api = await setup(mode)
        for (const [value, path] of [
            [{ guildId: "20" }, "target.userId"],
            [{ guildId: "x", userId: "30" }, "target.guildId"],
            // A channel belongs to fetch, and the list covers them all
            [{ ...channelTarget, channelId: "50" }, "target"],
            [null, "target"],
        ] as const)
            await expect(api.fetchChannels(value as never)).rejects.toMatchObject({
                _tag: "GuildOperationError",
                operation: "permissions.fetchChannels",
                reason: "input",
                inputValidation: { path: expect.stringContaining(path) },
            })
        for (const options of [{ preferCache: true }, { timeoutMs: 0 }, { timeoutMs: 1.5 }, "options"])
            await expect(api.fetchChannels(channelTarget, options as never)).rejects.toMatchObject({
                operation: "permissions.fetchChannels",
                reason: "input",
            })
        expect(calls).toEqual([])
        rest(async (url) => {
            const path = new URL(url).pathname
            if (path.endsWith("/guilds/20")) return Response.json(wireGuild())
            if (path.endsWith("/members/30")) return Response.json(wireMember())
            if (path.endsWith("/roles")) return Response.json([wireRole("20", 0n), wireRole("40", 0n)])
            return Response.json({ message: "Missing access", code: 50001 }, { status: 403 })
        })
        await expect(api.fetchChannels(channelTarget)).rejects.toMatchObject({
            _tag: "ChannelOperationError",
            operation: "channels.fetchAll",
            reason: "rejected",
            status: 403,
        })
    },
)

test.each(modes)("%s fetchChannels gives the channel list only the shared deadline remainder", async (mode) => {
    vi.useFakeTimers({ now: 0, toFake: ["Date", "performance", "setTimeout", "clearTimeout"] })
    vi.spyOn(Effect.runSync(Clock.Clock), "monotonicTimeNanosUnsafe").mockImplementation(() =>
        BigInt(Math.floor(performance.now() * 1_000_000)),
    )
    let enteredList!: () => void
    let listAborted = false
    const listRead = new Promise<void>((resolve) => {
        enteredList = resolve
    })
    rest(async (url, init) => {
        const path = new URL(url).pathname
        if (path.endsWith("/guilds/20")) {
            await new Promise((resolve) => setTimeout(resolve, 40))
            return Response.json(wireGuild())
        }
        if (path.endsWith("/members/30")) return Response.json(wireMember())
        if (path.endsWith("/roles")) return Response.json([wireRole("20", 0n), wireRole("40", 0n)])
        enteredList()
        return new Promise<Response>((_resolve, reject) => {
            ;(init.signal as AbortSignal).addEventListener(
                "abort",
                () => {
                    listAborted = true
                    reject(new DOMException("Timed out", "AbortError"))
                },
                { once: true },
            )
        })
    })
    const api = await setup(mode)
    const pending = api.fetchChannels(channelTarget, { timeoutMs: 50 }).then(
        () => undefined,
        (error) => error,
    )
    await vi.advanceTimersByTimeAsync(40)
    await listRead
    await vi.advanceTimersByTimeAsync(11)
    expect(listAborted).toBe(true)
    expect(await pending).toMatchObject({ operation: "channels.fetchAll", reason: "timeout" })
})

// The sendableChannels examples on fetchChannels use this filter: Administrator grants every bit, so only the type check
// keeps a category, forum or link out of a list of places that accept messages
test("the sendable-channels filter of the fetchChannels examples keeps only channels that accept messages", async () => {
    await using bot = createTestClient()
    const { guild, bot: botId } = bot.fixtures.ids
    const channels = [
        { id: "1", type: ChannelType.Text },
        { id: "2", type: ChannelType.Voice },
        { id: "3", type: ChannelType.Category },
        { id: "4", type: ChannelType.Forum },
        { id: "5", type: ChannelType.Link },
    ].map((channel) => bot.fixtures.channel({ ...channel, guild_id: guild, permission_overwrites: [] }))
    bot.rest.respond(`GET /guilds/${guild}`, { body: bot.fixtures.guild({ owner_id: "999" }) })
    bot.rest.respond(`GET /guilds/${guild}/members/${botId}`, {
        body: bot.fixtures.member({ user: bot.fixtures.botUser() }),
    })
    bot.rest.respond(`GET /guilds/${guild}/roles`, {
        body: [bot.fixtures.role({ id: guild, permissions: String(Permissions.Administrator) })],
    })
    bot.rest.respond(`GET /guilds/${guild}/channels`, { body: channels })
    const result = await bot.client.permissions.fetchChannels({ guildId: guild, userId: botId })
    if (result.isErr()) throw result.error
    const sendable = result.value
        .filter(
            ({ channel, permissions }) =>
                (channel.type === ChannelType.Text ||
                    channel.type === ChannelType.Voice ||
                    channel.type === ChannelType.Announcement) &&
                permissionBits.hasAll(permissions, ["ViewChannel", "SendMessages"]),
        )
        .map(({ channel }) => channel.id)
    expect(sendable).toEqual(["1", "2"])
})

test.each(modes)("%s fetch dispatches independent permission reads concurrently", async (mode) => {
    const barrier = Promise.withResolvers<void>()
    const started: string[] = []
    rest(async (url, init) => {
        const path = new URL(url).pathname
        started.push(path)
        if (started.length === 4) barrier.resolve()
        const abort = () => barrier.reject(new Error("Concurrent fetch aborted"))
        init.signal?.addEventListener("abort", abort, { once: true })
        try {
            await barrier.promise
        } finally {
            init.signal?.removeEventListener("abort", abort)
        }
        if (path.endsWith("/guilds/20")) return Response.json(wireGuild())
        if (path.endsWith("/members/30")) return Response.json(wireMember())
        if (path.endsWith("/roles")) return Response.json([wireRole("20", 2n), wireRole("40", 4n)])
        if (path.endsWith("/channels/50")) return Response.json(wireChannel([]))
        throw Error(`Unexpected request ${path}`)
    })
    const api = await setup(mode)
    expect(await api.fetch(target, { timeoutMs: 1_000 })).toBe(6n)
    expect(started).toHaveLength(4)
})

test.each(modes)(
    "%s fetchChannels dispatches independent reads concurrently, cancels siblings on failure and awaits cleanup on cancellation",
    async (mode) => {
        const barrier = Promise.withResolvers<void>()
        const started: string[] = []
        rest(async (url, init) => {
            const path = new URL(url).pathname
            started.push(path)
            if (started.length === 4) barrier.resolve()
            const abort = () => barrier.reject(new Error("Concurrent fetchChannels aborted"))
            init.signal?.addEventListener("abort", abort, { once: true })
            try {
                await barrier.promise
            } finally {
                init.signal?.removeEventListener("abort", abort)
            }
            if (path.endsWith("/guilds/20")) return Response.json(wireGuild())
            if (path.endsWith("/members/30")) return Response.json(wireMember())
            if (path.endsWith("/roles")) return Response.json([wireRole("20", 2n), wireRole("40", 4n)])
            if (path.endsWith("/guilds/20/channels")) return Response.json([listedChannel("50", [])])
            throw Error(`Unexpected request ${path}`)
        })
        const api = await setup(mode)
        const result = await api.fetchChannels(channelTarget, { timeoutMs: 1_000 })
        expect(started).toHaveLength(4)
        expect(result.map(({ channel, permissions }) => [channel.id, permissions])).toEqual([["50", 6n]])

        // A failure in one read aborts all 3 sibling reads and preserves the failing resource error
        const failureBarrier = Promise.withResolvers<void>()
        let failureStarted = 0
        let siblingsAborted = 0
        rest(async (url, init) => {
            const path = new URL(url).pathname
            if (++failureStarted === 4) failureBarrier.resolve()
            await failureBarrier.promise
            if (path.endsWith("/guilds/20/channels"))
                return Response.json({ message: "Missing access", code: 50001 }, { status: 403 })
            return new Promise<Response>((_resolve, reject) => {
                const abort = () => {
                    siblingsAborted++
                    reject(new DOMException("Sibling cancelled", "AbortError"))
                }
                if (init.signal?.aborted) abort()
                else init.signal?.addEventListener("abort", abort, { once: true })
            })
        })
        await expect(api.fetchChannels(channelTarget)).rejects.toMatchObject({
            _tag: "ChannelOperationError",
            operation: "channels.fetchAll",
            reason: "rejected",
            status: 403,
        })
        expect(siblingsAborted).toBe(3)

        // Caller cancellation aborts all 4 concurrent reads and waits for their cleanup before settling
        let active = 0
        let aborted = 0
        const cleanup = Promise.withResolvers<void>()
        rest(
            async (_url, init) =>
                new Promise<Response>((_resolve, reject) => {
                    active++
                    ;(init.signal as AbortSignal).addEventListener(
                        "abort",
                        () => {
                            aborted++
                            void cleanup.promise.then(() => {
                                active--
                                reject(new DOMException("Aborted", "AbortError"))
                            })
                        },
                        { once: true },
                    )
                }),
        )
        try {
            const controller = new AbortController()
            let settled = false
            const pending = api.native
                ? Effect.runPromiseExit(api.native.permissions.fetchChannels(channelTarget), {
                      signal: controller.signal,
                  })
                : api.defaultApi!.permissions.fetchChannels(channelTarget, { signal: controller.signal })
            void pending.then(
                () => {
                    settled = true
                },
                () => {
                    settled = true
                },
            )
            await vi.waitFor(() => expect(active).toBe(4))
            controller.abort()
            await vi.waitFor(() => expect(aborted).toBe(4))
            await turn()
            expect(settled).toBe(false)
            cleanup.resolve()
            const final = await pending
            if (api.native) {
                const exit = final as Exit.Exit<unknown, unknown>
                expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
            } else {
                const res = final as { isErr(): boolean; error?: unknown }
                expect(res.isErr() && res.error).toMatchObject({ _tag: "CancelledError" })
            }
            expect(active).toBe(0)
        } finally {
            cleanup.resolve()
        }
    },
)
