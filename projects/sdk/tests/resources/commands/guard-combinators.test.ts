import { Context, Deferred, Effect, Exit, Fiber, Scope } from "effect"
import { afterEach, describe, expect, test, vi } from "vitest"
import {
    guards,
    type CooldownStore,
    type PrefixCommandGuardResult,
    type PrefixCommandRejection,
} from "../../../src/index.js"
import {
    commands as nativeCommands,
    guards as nativeGuards,
    type CooldownStore as NativeCooldownStore,
} from "../../../src/effect.js"
import { currentOwnedWorker, withOwnedWorker } from "../../../src/internal/client/ownership.js"
import { guardDenials, singleflightEffect } from "../../../src/internal/command-guards.js"
import { fiberRejectionScope, RejectionScope, withRejectionScope } from "../../../src/internal/rejection-scope.js"
import { fixtures } from "../../../src/testing.js"
import { modes } from "../../support/both-apis.js"
import { act, attach, commandFixture, configurationError, connect, createRouter } from "./command-fixture.js"

vi.mock("ws", (original) => import("../../support/ws-redirect.js").then((ws) => ws.redirectWebSocket(original)))

afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

const guildId = "40"

/** In-memory cooldown store that records every claim() call under a label */
function recordingStore(mode: "default" | "native", label: string, hits: string[]) {
    const deadlines = new Map<string, number>()
    const store = {
        claim: ({ key, durationMs }: { readonly key: string; readonly durationMs: number }) =>
            act(mode, () => {
                const nowMs = Date.now()
                hits.push(`${label}:${key}`)
                const until = deadlines.get(key)
                if (until !== undefined && until > nowMs) return { _tag: "CooldownActive" as const, retryAtMs: until }
                const retryAtMs = nowMs + durationMs
                deadlines.set(key, retryAtMs)
                return { _tag: "CooldownAcquired" as const, retryAtMs }
            }),
    }
    return store as unknown as CooldownStore
}

describe.each(modes)("%s guard singleflight, combinators, group hooks and cooldownStore", (mode) => {
    const guardSet: typeof guards = mode === "default" ? guards : (nativeGuards as unknown as typeof guards)

    test("ownerOnly coalesces concurrent application fetches and retries after a failed lookup", async () => {
        const releaseFirst = Promise.withResolvers<Response>()
        let appCalls = 0
        const remote = await commandFixture((call) => {
            if (call.method !== "GET" || call.path !== "/api/v1/oauth2/applications/@me") return undefined
            appCalls += 1
            if (appCalls === 1) return releaseFirst.promise
            return Response.json({
                id: "1750000000000000000",
                name: "Fixture bot",
                icon: null,
                description: null,
                bot_public: true,
                bot_require_code_grant: false,
                verify_key: "compatibility-placeholder",
                owner: {
                    id: "30",
                    username: "owner",
                    discriminator: "0001",
                    global_name: null,
                    avatar: null,
                    avatar_color: null,
                    flags: 0,
                },
            })
        })
        const connected = await connect(mode)
        const executed: string[] = []
        const router = createRouter(mode, { prefix: "!" }).register({
            name: "secret",
            guard: guardSet.ownerOnly(),
            execute: ({ args }: { args: readonly string[] }) => act(mode, () => void executed.push(args[0] ?? "")),
        })
        const reports = await attach(connected, router)

        // Two concurrent invocations share a single /oauth2/applications/@me fetch
        remote.deliver("!secret first", { guildId, authorId: "30" })
        remote.deliver("!secret second", { guildId, authorId: "30" })
        await vi.waitFor(() => expect(appCalls).toBe(1))

        // First fetch fails with non-retryable 403: both invocations share the 1 fetch and the failure is NOT cached
        releaseFirst.resolve(Response.json({ message: "Forbidden", code: 0 }, { status: 403 }))
        await vi.waitFor(() => expect(reports).toHaveLength(2))
        expect(appCalls).toBe(1)
        expect(executed).toEqual([])

        // Subsequent invocation retries, succeeds, and caches the owner ID for later invocations
        remote.deliver("!secret third", { guildId, authorId: "30" })
        await vi.waitFor(() => expect(executed).toEqual(["third"]))
        expect(appCalls).toBe(2)

        remote.deliver("!secret fourth", { guildId, authorId: "30" })
        await vi.waitFor(() => expect(executed).toEqual(["third", "fourth"]))
        expect(appCalls).toBe(2)
    })

    test("requireBotPermissions coalesces concurrent users.fetchSelf calls and retries after failure", async () => {
        const releaseFirst = Promise.withResolvers<Response>()
        let selfCalls = 0
        const remote = await commandFixture((call) => {
            if (call.method !== "GET") return undefined
            if (call.path === "/api/v1/users/@me") {
                selfCalls += 1
                if (selfCalls === 1) return releaseFirst.promise
                return Response.json(fixtures.user({ id: "99", username: "bot", bot: true }))
            }
            if (call.path === "/api/v1/channels/20")
                return Response.json({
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
                })
            if (call.path === `/api/v1/guilds/${guildId}`)
                return Response.json({ id: guildId, owner_id: "99", name: "fixture", features: [], icon: null })
            if (call.path === `/api/v1/guilds/${guildId}/roles`)
                return Response.json([
                    {
                        id: guildId,
                        name: "@everyone",
                        color: 0,
                        position: 0,
                        permissions: "8",
                        hoist: false,
                        mentionable: false,
                        hoist_position: null,
                        unicode_emoji: null,
                    },
                ])
            if (call.path === `/api/v1/guilds/${guildId}/members/99`)
                return Response.json({
                    user: { id: "99", username: "bot", bot: true },
                    roles: [],
                    joined_at: "2026-09-08T12:00:00Z",
                    nick: null,
                    avatar: null,
                })
            return undefined
        })
        const connected = await connect(mode)
        const executed: string[] = []
        const router = createRouter(mode, { prefix: "!" }).register({
            name: "purge",
            guard: guardSet.requireBotPermissions(["ManageMessages"]),
            execute: ({ args }: { args: readonly string[] }) => act(mode, () => void executed.push(args[0] ?? "")),
        })
        const reports = await attach(connected, router)

        remote.deliver("!purge one", { guildId, authorId: "30" })
        remote.deliver("!purge two", { guildId, authorId: "30" })
        await vi.waitFor(() => expect(selfCalls).toBe(1))

        releaseFirst.resolve(Response.json({ message: "Forbidden", code: 0 }, { status: 403 }))
        await vi.waitFor(() => expect(reports).toHaveLength(2))
        expect(selfCalls).toBe(1)

        remote.deliver("!purge three", { guildId, authorId: "30" })
        await vi.waitFor(() => expect(executed).toEqual(["three"]))
        expect(selfCalls).toBe(2)

        // Subsequent invocation reuses cached self ID without calling /users/@me again
        remote.deliver("!purge four", { guildId, authorId: "30" })
        await vi.waitFor(() => expect(executed).toEqual(["three", "four"]))
        expect(selfCalls).toBe(2)
    })

    test("channelOnly allows configured channels, denies others and validates inputs", async () => {
        expect(configurationError(() => guardSet.channelOnly("" as never)).field).toBe("command")
        expect(configurationError(() => guardSet.channelOnly("   ")).field).toBe("command")
        expect(configurationError(() => guardSet.channelOnly([] as never)).field).toBe("command")
        expect(configurationError(() => guardSet.channelOnly([123 as never])).field).toBe("command")
        expect(configurationError(() => guardSet.channelOnly(42 as never)).field).toBe("command")

        const remote = await commandFixture()
        const connected = await connect(mode)
        const executed: string[] = []
        const rejections: PrefixCommandRejection[] = []
        const router = createRouter(mode, { prefix: "!" })
            .register({
                name: "single",
                guard: guardSet.channelOnly("20"),
                onReject: (_ctx: unknown, rejection: PrefixCommandRejection) =>
                    act(mode, () => void rejections.push(rejection)),
                execute: ({ message }: { message: { channelId: string } }) =>
                    act(mode, () => void executed.push(`single:${message.channelId}`)),
            })
            .register({
                name: "multi",
                guard: guardSet.channelOnly(["20", "21"]),
                onReject: (_ctx: unknown, rejection: PrefixCommandRejection) =>
                    act(mode, () => void rejections.push(rejection)),
                execute: ({ message }: { message: { channelId: string } }) =>
                    act(mode, () => void executed.push(`multi:${message.channelId}`)),
            })
        await attach(connected, router)

        remote.deliver("!single", { channelId: "20" })
        remote.deliver("!single", { channelId: "21" })
        remote.deliver("!multi", { channelId: "21" })
        remote.deliver("!multi", { channelId: "22" })
        await vi.waitFor(() => expect(executed).toHaveLength(2))
        await vi.waitFor(() => expect(rejections).toHaveLength(2))
        expect(executed).toEqual(["single:20", "multi:21"])
        expect(rejections).toEqual([
            { _tag: "CommandGuardRejected", reason: guardDenials.channelOnly },
            { _tag: "CommandGuardRejected", reason: guardDenials.channelOnly },
        ])
    })

    test("all, any and not short-circuit, honor deny options and reject invalid inputs at creation", async () => {
        expect(configurationError(() => guardSet.all([] as never)).field).toBe("command")
        expect(configurationError(() => guardSet.all("bad" as never)).field).toBe("command")
        expect(configurationError(() => guardSet.all([123 as never])).field).toBe("command")
        expect(configurationError(() => guardSet.any([] as never)).field).toBe("command")
        expect(configurationError(() => guardSet.any([() => true] as never, { deny: "   " })).field).toBe("command")
        expect(configurationError(() => guardSet.any([() => true] as never, { extra: true } as never)).field).toBe(
            "command",
        )
        expect(configurationError(() => guardSet.not(123 as never)).field).toBe("command")
        expect(configurationError(() => guardSet.not((() => true) as never, { deny: "" })).field).toBe("command")

        const remote = await commandFixture()
        const connected = await connect(mode)
        const trace: string[] = []
        const rejections: PrefixCommandRejection[] = []
        const executed: string[] = []
        const recordRejection = (_ctx: unknown, rejection: PrefixCommandRejection) =>
            act(mode, () => void rejections.push(rejection))

        const guardAct = (body: () => PrefixCommandGuardResult) =>
            act(mode, body) as PrefixCommandGuardResult | PromiseLike<PrefixCommandGuardResult>

        const router = createRouter(mode, { prefix: "!" })
            .register({
                name: "allcmd",
                guard: guardSet.all([
                    guardSet.guildOnly(),
                    ({ message }: { message: { channelId: string } }) =>
                        guardAct(() => {
                            trace.push(`all-second:${message.channelId}`)
                            return message.channelId === "20" ? true : { deny: "Wrong channel" }
                        }),
                ]),
                onReject: recordRejection,
                execute: () => act(mode, () => void executed.push("allcmd")),
            })
            .register({
                name: "anycmd",
                guard: guardSet.any(
                    [
                        ({ message }: { message: { author: { id: string } } }) =>
                            guardAct(() => {
                                trace.push(`any-first:${message.author.id}`)
                                return message.author.id === "1" ? true : { deny: "First denied" }
                            }),
                        ({ message }: { message: { author: { id: string } } }) =>
                            guardAct(() => {
                                trace.push(`any-second:${message.author.id}`)
                                return message.author.id === "2" ? true : { deny: "Second denied" }
                            }),
                    ],
                    { deny: "Must be user 1 or 2" },
                ),
                onReject: recordRejection,
                execute: ({ message }: { message: { author: { id: string } } }) =>
                    act(mode, () => void executed.push(`anycmd:${message.author.id}`)),
            })
            .register({
                name: "notcmd",
                guard: guardSet.not(guardSet.channelOnly("99"), { deny: "Not allowed in channel 99" }),
                onReject: recordRejection,
                execute: () => act(mode, () => void executed.push("notcmd")),
            })
        await attach(connected, router, { concurrency: 1 })

        // all short-circuits on first deny (DM fails guildOnly without running second guard)
        remote.deliver("!allcmd", { channelId: "20" })
        remote.deliver("!allcmd", { guildId, channelId: "21" })
        remote.deliver("!allcmd", { guildId, channelId: "20" })

        // any short-circuits on first allow (author "1" skips second), uses custom deny when all deny
        remote.deliver("!anycmd", { guildId, authorId: "1" })
        remote.deliver("!anycmd", { guildId, authorId: "2" })
        remote.deliver("!anycmd", { guildId, authorId: "3" })

        // not flips channelOnly("99")
        remote.deliver("!notcmd", { channelId: "99" })
        remote.deliver("!notcmd", { channelId: "20" })

        await vi.waitFor(() => expect(executed).toEqual(["allcmd", "anycmd:1", "anycmd:2", "notcmd"]))
        await vi.waitFor(() => expect(rejections).toHaveLength(4))
        expect(rejections).toEqual([
            { _tag: "CommandGuardRejected", reason: guardDenials.guildOnly },
            { _tag: "CommandGuardRejected", reason: "Wrong channel" },
            { _tag: "CommandGuardRejected", reason: "Must be user 1 or 2" },
            { _tag: "CommandGuardRejected", reason: "Not allowed in channel 99" },
        ])
        expect(trace).toEqual([
            "all-second:21",
            "all-second:20",
            "any-first:1",
            "any-first:2",
            "any-second:2",
            "any-first:3",
            "any-second:3",
        ])
    })

    test("inline group guard and cooldown run outermost-to-innermost, stay out of metadata and honor cooldownStore precedence", async () => {
        expect(configurationError(() => createRouter(mode, { prefix: "!", cooldownStore: {} as never })).field).toBe(
            "cooldownStore",
        )

        const remote = await commandFixture()
        const connected = await connect(mode)
        const trace: string[] = []
        const storeHits: string[] = []
        const rejections: PrefixCommandRejection[] = []
        const routerStore = recordingStore(mode, "router", storeHits)
        const groupStore = recordingStore(mode, "group", storeHits)
        const cmdStore = recordingStore(mode, "cmd", storeHits)

        const router = createRouter(mode, { prefix: "!", cooldownStore: routerStore })
            .registerGroup({
                name: "mod",
                description: "Moderation commands",
                guard: () =>
                    act(mode, () => {
                        trace.push("group:mod:guard")
                        return true
                    }),
                cooldown: { durationMs: 60_000, per: "user" },
            })
            .registerGroup(
                {
                    name: "roles",
                    description: "Role commands",
                    guard: ({ message }: { message: { author: { id: string } } }) =>
                        act(mode, () => {
                            trace.push("group:mod roles:guard")
                            return message.author.id === "39" ? { deny: "Blocked by subgroup" } : true
                        }),
                    cooldown: { durationMs: 60_000, per: "user", store: groupStore },
                },
                { group: ["mod"] },
            )
            .register(
                {
                    name: "add",
                    guard: () =>
                        act(mode, () => {
                            trace.push("cmd:add:guard")
                            return true
                        }),
                    cooldown: { durationMs: 60_000, per: "user", store: cmdStore },
                    onReject: (_ctx: unknown, rejection: PrefixCommandRejection) =>
                        act(mode, () => void rejections.push(rejection)),
                    execute: () => act(mode, () => void trace.push("cmd:add:execute")),
                },
                { group: ["mod", "roles"] },
            )
            .register(
                {
                    name: "remove",
                    onReject: (_ctx: unknown, rejection: PrefixCommandRejection) =>
                        act(mode, () => void rejections.push(rejection)),
                    execute: () => act(mode, () => void trace.push("cmd:remove:execute")),
                },
                { group: ["mod", "roles"] },
            )
            .register(
                {
                    name: "ping",
                    cooldown: { durationMs: 60_000, per: "user" },
                    onReject: (_ctx: unknown, rejection: PrefixCommandRejection) =>
                        act(mode, () => void rejections.push(rejection)),
                    execute: () => act(mode, () => void trace.push("cmd:ping:execute")),
                },
                { group: ["mod"] },
            )

        // Group metadata stays callback-free
        expect((router as unknown as { readonly groups: readonly Record<string, unknown>[] }).groups).toEqual([
            { name: "mod", description: "Moderation commands", kind: "group", path: ["mod"] },
            { name: "roles", description: "Role commands", kind: "group", path: ["mod", "roles"] },
        ])
        for (const group of (router as unknown as { readonly groups: readonly Record<string, unknown>[] }).groups) {
            expect("guard" in group).toBe(false)
            expect("cooldown" in group).toBe(false)
        }

        await attach(connected, router)

        // Blocked author fails subgroup guard after outer group guard and does NOT consume any cooldown
        remote.deliver("!mod roles add", { guildId, authorId: "39" })
        await vi.waitFor(() => expect(rejections).toHaveLength(1))
        expect(rejections[0]).toEqual({ _tag: "CommandGuardRejected", reason: "Blocked by subgroup" })
        expect(trace).toEqual(["group:mod:guard", "group:mod roles:guard"])
        expect(storeHits).toEqual([])

        // Allowed author runs outermost -> innermost guards, then outer group cooldown (routerStore),
        // subgroup cooldown (groupStore), command cooldown (cmdStore), then execute
        trace.length = 0
        remote.deliver("!mod roles add", { guildId, authorId: "30" })
        await vi.waitFor(() => expect(trace).toContain("cmd:add:execute"))
        expect(trace).toEqual(["group:mod:guard", "group:mod roles:guard", "cmd:add:guard", "cmd:add:execute"])
        expect(storeHits).toEqual([
            'router:[["mod"],"user:30"]',
            'group:[["mod","roles"],"user:30"]',
            'cmd:[["mod","roles","add"],"user:30"]',
        ])

        // Sibling command under "mod roles" for the same author hits shared outer group cooldown
        remote.deliver("!mod roles remove", { guildId, authorId: "30" })
        await vi.waitFor(() => expect(rejections).toHaveLength(2))
        expect(rejections[1]?.["_tag"]).toBe("CommandCooldownActive")

        // A different author runs "mod ping": both outer group cooldown and command cooldown use routerStore
        storeHits.length = 0
        remote.deliver("!mod ping", { guildId, authorId: "31" })
        await vi.waitFor(() => expect(trace).toContain("cmd:ping:execute"))
        expect(storeHits).toEqual(['router:[["mod"],"user:31"]', 'router:[["mod","ping"],"user:31"]'])
    })
})

test("native router tracks Effect services required by router cooldownStore and group guard/cooldown", async () => {
    class AuditTag extends Context.Service<AuditTag, { readonly record: (entry: string) => void }>()("AuditTag") {}
    const entries: string[] = []
    const store: NativeCooldownStore<never, AuditTag> = {
        claim: ({ key, durationMs }) =>
            Effect.gen(function* () {
                const audit = yield* AuditTag
                audit.record(`store:${key}`)
                return { _tag: "CooldownAcquired" as const, retryAtMs: Date.now() + durationMs }
            }),
    }
    const router = nativeCommands
        .create({ prefix: "!", cooldownStore: store })
        .registerGroup({
            name: "admin",
            guard: () =>
                Effect.gen(function* () {
                    const audit = yield* AuditTag
                    audit.record("group-guard")
                    return true as const
                }),
            cooldown: { durationMs: 1_000, per: "user" },
        })
        .register(
            {
                name: "status",
                execute: () =>
                    Effect.gen(function* () {
                        const audit = yield* AuditTag
                        audit.record("execute")
                    }),
            },
            { group: ["admin"] },
        )

    const remote = await commandFixture()
    const connected = await connect("native")
    const scope = Scope.makeUnsafe()
    try {
        await Effect.runPromise(
            router
                .attach(connected.client)
                .pipe(
                    Effect.provideService(AuditTag, { record: (entry) => entries.push(entry) }),
                    Scope.provide(scope),
                ),
        )
        remote.deliver("!admin status", { guildId, authorId: "30" })
        await vi.waitFor(() => expect(entries).toEqual(["group-guard", 'store:[["admin"],"user:30"]', "execute"]))
    } finally {
        await Effect.runPromise(Scope.close(scope, Exit.void))
    }
})

test("default guards.all, guards.any and guards.not stop immediately when context.signal aborts", async () => {
    const makeContext = (signal: AbortSignal) => ({ signal }) as Parameters<ReturnType<typeof guards.all>>[0]

    // Pre-aborted signal skips all inner guards across all, any and not
    const preAborted = new AbortController()
    preAborted.abort()
    const called: string[] = []
    expect(
        await guards.all([
            () => {
                called.push("all-1")
                return true
            },
        ])(makeContext(preAborted.signal)),
    ).toBe(false)
    expect(
        await guards.any([
            () => {
                called.push("any-1")
                return true
            },
        ])(makeContext(preAborted.signal)),
    ).toBe(false)
    expect(
        await guards.not(() => {
            called.push("not-1")
            return false
        })(makeContext(preAborted.signal)),
    ).toBe(false)
    expect(called).toEqual([])

    // Aborting while an earlier async guard is pending prevents subsequent guards from running in all()
    const allAbort = new AbortController()
    const allFirst = Promise.withResolvers<boolean>()
    let allSecondCalled = false
    const allPending = guards.all([
        () => allFirst.promise,
        () => {
            allSecondCalled = true
            return true
        },
    ])(makeContext(allAbort.signal))
    allAbort.abort()
    allFirst.resolve(true)
    expect(await allPending).toBe(false)
    expect(allSecondCalled).toBe(false)

    // Aborting while an earlier async guard is pending prevents subsequent guards from running in any()
    const anyAbort = new AbortController()
    const anyFirst = Promise.withResolvers<boolean>()
    let anySecondCalled = false
    const anyPending = guards.any([
        () => anyFirst.promise,
        () => {
            anySecondCalled = true
            return true
        },
    ])(makeContext(anyAbort.signal))
    anyAbort.abort()
    anyFirst.resolve(false)
    expect(await anyPending).toBe(false)
    expect(anySecondCalled).toBe(false)

    // Aborting inside not(asyncGuard) does not invert an aborted false into true
    const notAbort = new AbortController()
    const notInner = Promise.withResolvers<boolean>()
    const notPending = guards.not(() => notInner.promise)(makeContext(notAbort.signal))
    notAbort.abort()
    notInner.resolve(false)
    expect(await notPending).toBe(false)

    // Synchronous guards that abort context.signal also short-circuit to false across all, any and not
    const syncAllAbort = new AbortController()
    let syncAllSecondCalled = false
    expect(
        guards.all([
            () => {
                syncAllAbort.abort()
                return true
            },
            () => {
                syncAllSecondCalled = true
                return true
            },
        ])(makeContext(syncAllAbort.signal)),
    ).toBe(false)
    expect(syncAllSecondCalled).toBe(false)

    const syncAllSingleAbort = new AbortController()
    expect(
        guards.all([
            () => {
                syncAllSingleAbort.abort()
                return true
            },
        ])(makeContext(syncAllSingleAbort.signal)),
    ).toBe(false)

    const syncAnyAbort = new AbortController()
    expect(
        guards.any([
            () => {
                syncAnyAbort.abort()
                return true
            },
        ])(makeContext(syncAnyAbort.signal)),
    ).toBe(false)

    const syncNotAbort = new AbortController()
    expect(
        guards.not(() => {
            syncNotAbort.abort()
            return false
        })(makeContext(syncNotAbort.signal)),
    ).toBe(false)
})

test("singleflightEffect interrupts the shared load when the last waiter leaves and isolates caller context", async () => {
    const cache = new WeakMap<object, string>()
    const inFlight = new WeakMap<object, never>()
    const client = {}

    // 1. Interrupting one of two waiters keeps the shared load running; interrupting the last waiter interrupts load immediately
    const started = Deferred.makeUnsafe<void>()
    const loadInterrupted = Deferred.makeUnsafe<void>()
    let loadCalls = 0
    await Effect.runPromise(
        Effect.gen(function* () {
            const call = () =>
                singleflightEffect(cache, inFlight, client, () => {
                    loadCalls += 1
                    return Deferred.succeed(started, undefined).pipe(
                        Effect.andThen(Effect.never),
                        Effect.onInterrupt(() => Deferred.succeed(loadInterrupted, undefined)),
                    )
                })
            const waiter1 = yield* Effect.forkChild(call())
            yield* Deferred.await(started)
            const waiter2 = yield* Effect.forkChild(call())
            yield* Effect.yieldNow
            expect(loadCalls).toBe(1)

            // Interrupting waiter 1 leaves waiter 2 active, so load must NOT be interrupted
            yield* Fiber.interrupt(waiter1)
            expect(yield* Deferred.isDone(loadInterrupted)).toBe(false)

            // Interrupting waiter 2 (last waiter) interrupts load immediately and clears inFlight without caching
            yield* Fiber.interrupt(waiter2)
            yield* Deferred.await(loadInterrupted)
            expect(inFlight.has(client)).toBe(false)
            expect(cache.has(client)).toBe(false)

            // Subsequent call starts a fresh load and caches the result
            const value = yield* singleflightEffect(cache, inFlight, client, () => Effect.succeed("owner-42"))
            expect(value).toBe("owner-42")
            expect(cache.get(client)).toBe("owner-42")
        }),
    )

    // 2. Shared load does NOT inherit Caller 1's RejectionScope or OwnedWorker
    const contextCache = new WeakMap<object, string>()
    const contextInFlight = new WeakMap<object, never>()
    const contextClient = {}
    let observedRejectionScope: unknown = "unset"
    let observedOwnedWorker: unknown = "unset"
    const callerRejectionScope = new RejectionScope()
    try {
        await Effect.runPromise(
            Effect.withFiber((callerFiber) =>
                withRejectionScope(
                    withOwnedWorker(
                        singleflightEffect(contextCache, contextInFlight, contextClient, () =>
                            Effect.withFiber((loadFiber) =>
                                Effect.sync(() => {
                                    observedRejectionScope = fiberRejectionScope(loadFiber.context)
                                    observedOwnedWorker = currentOwnedWorker(loadFiber.context)
                                    return "isolated-owner"
                                }),
                            ),
                        ),
                        {
                            kind: "handler",
                            owner: {},
                            fiber: callerFiber,
                            onSelfShutdown: () => {},
                        },
                    ),
                    callerRejectionScope,
                ),
            ),
        )
    } finally {
        callerRejectionScope.end()
    }
    expect(observedRejectionScope).toBeUndefined()
    expect(observedOwnedWorker).toBeUndefined()
})
