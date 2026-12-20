import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { Effect, Scope } from "effect"
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest"
import {
    ChannelType,
    ConfigurationError,
    Permissions,
    createClient,
    onReactionAdd,
    type CacheSnapshot,
    type CacheSnapshotStore,
    type Client,
    type ClientOptions,
    type MessageCore,
    type MessageReaction,
} from "../../src/index.js"
import { createFixtures } from "../../src/testing.js"
import {
    createClient as createNativeClient,
    onReactionAdd as onNativeReactionAdd,
    type Client as NativeClient,
    type ClientOptions as NativeClientOptions,
} from "../../src/effect.js"
import { modes, type Mode } from "../support/both-apis.js"
import { waitUntil } from "../support/clock.js"
import { startGatewayServer } from "../support/gateway-server.js"
import { stubFetchWithHostedDiscovery } from "../support/hosted-discovery.js"
import { wsTarget } from "../support/ws-redirect.js"

vi.mock("ws", (original) => import("../support/ws-redirect.js").then((ws) => ws.redirectWebSocket(original)))

afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    wsTarget.sockets = []
})

const sdkRoot = join(dirname(fileURLToPath(import.meta.url)), "../..")

const wireUser = (id = "99", username = "bot", bot = true) => ({
    id,
    username,
    discriminator: "0001",
    global_name: null,
    avatar: null,
    avatar_color: null,
    bot,
    flags: 0,
})

const wireMember = (userId: string, roleIds: readonly string[], username = `user-${userId}`) => ({
    user: wireUser(userId, username, userId === "99"),
    nick: null,
    avatar: null,
    roles: [...roleIds],
    joined_at: "2026-09-08T12:00:00Z",
    deaf: false,
    mute: false,
})

const wireRole = (id: string, position: number, permissions: bigint) => ({
    id,
    name: `role-${id}`,
    color: 0,
    hoist: false,
    position,
    permissions: permissions.toString(),
    mentionable: false,
})

const wireGuild = (id = "20", ownerId = "10") => ({
    id,
    name: "Fixture guild",
    icon: null,
    banner: null,
    splash: null,
    embed_splash: null,
    splash_card_alignment: 0,
    vanity_url_code: null,
    owner_id: ownerId,
    system_channel_id: null,
    system_channel_flags: 0,
    rules_channel_id: null,
    afk_channel_id: null,
    afk_timeout: 300,
    features: [],
    verification_level: 0,
    default_message_notifications: 0,
    explicit_content_filter: 0,
    mfa_level: 0,
    nsfw_level: 0,
    nsfw: false,
    content_warning_level: 0,
    content_warning_text: null,
    disabled_operations: 0,
})

const wireGuildCreate = (
    id = "20",
    options: { readonly ownerId?: string; readonly channels?: unknown[]; readonly roles?: unknown[] } = {},
) => ({
    id,
    properties: wireGuild(id, options.ownerId ?? "10"),
    roles: options.roles ?? [wireRole(id, 0, 0n)],
    channels: options.channels ?? [],
    emojis: [],
    stickers: [],
    members: [],
    member_count: 1,
    online_count: 1,
    presences: [],
    voice_states: [],
    joined_at: "2026-01-01T00:00:00.000Z",
    unavailable: false,
})

const fx = createFixtures()

const wireChannel = (
    id: string,
    type: number,
    options: { readonly guildId?: string; readonly parentId?: string; readonly overwrites?: unknown[] } = {},
) => {
    if (
        type === ChannelType.PublicThread ||
        type === ChannelType.PrivateThread ||
        type === ChannelType.AnnouncementThread
    ) {
        return fx.thread({
            id,
            guild_id: options.guildId ?? "20",
            type: type as 10 | 11 | 12,
            parent_id: options.parentId ?? "50",
            name: `thread-${id}`,
        })
    }
    return {
        id,
        guild_id: options.guildId ?? "20",
        type,
        name: `chan-${id}`,
        topic: null,
        position: 0,
        parent_id: options.parentId ?? null,
        nsfw: false,
        rate_limit_per_user: 0,
        last_message_id: null,
        last_pin_timestamp: null,
        permission_overwrites: options.overwrites ?? [],
    }
}

async function runOp<A>(mode: Mode, call: () => unknown): Promise<A> {
    if (mode === "default") {
        const result = (await call()) as { isErr(): boolean; value: A; error: unknown }
        if (result.isErr()) throw result.error
        return result.value
    }
    return await Effect.runPromise(call() as Effect.Effect<A, unknown>)
}

async function openClient(
    mode: Mode,
    options: Omit<ClientOptions, "token"> = {},
): Promise<{
    readonly client: Client | NativeClient
    readonly scope?: Scope.Closeable
    readonly shutdown: () => Promise<void>
}> {
    if (mode === "default") {
        const client = createClient({ token: "fixture-only", ...options })
        const shutdown = async () => {
            await client.shutdown()
        }
        onTestFinished(shutdown)
        return { client, shutdown }
    }
    const scope = Scope.makeUnsafe()
    const client = await Effect.runPromise(
        createNativeClient({ token: "fixture-only", ...(options as Omit<NativeClientOptions, "token">) }).pipe(
            Scope.provide(scope),
        ),
    )
    const shutdown = async () => {
        await Effect.runPromise(Scope.close(scope, Effect.runSyncExit(Effect.void)))
    }
    onTestFinished(shutdown)
    return { client, scope, shutdown }
}

test("binding native/operations/shared modules never import neverthrow and default declarations stay Effect-free", () => {
    for (const rel of [
        "src/internal/binding/native.ts",
        "src/internal/binding/operations.ts",
        "src/internal/binding/shared.ts",
        "dist/internal/binding/native.js",
        "dist/internal/binding/operations.js",
        "dist/internal/binding/shared.js",
    ]) {
        const text = readFileSync(join(sdkRoot, rel), "utf8")
        expect(text, `${rel} must not import neverthrow`).not.toMatch(/from\s+["']neverthrow["']/)
    }
    for (const rel of [
        "dist/index.d.ts",
        "dist/api/default/client.d.ts",
        "dist/api/default/cache.d.ts",
        "dist/api/default/channels.d.ts",
        "dist/api/default/members.d.ts",
        "dist/api/default/permissions.d.ts",
        "dist/api/default/presence.d.ts",
        "dist/api/default/users.d.ts",
        "dist/api/default/voice.d.ts",
        "dist/api/default/guards.d.ts",
    ]) {
        const text = readFileSync(join(sdkRoot, rel), "utf8")
        expect(text, `${rel} must not leak Effect types`).not.toMatch(/from\s+["']effect|import\(["']effect/)
    }
})

describe.each(modes)("%s Wave 2-A client operations", (mode) => {
    test("users.getOrFetchSelf and members.getOrFetchSelf serve cached entries and singleflight misses", async () => {
        const releaseUser = Promise.withResolvers<Response>()
        const releaseMember = Promise.withResolvers<Response>()
        let userCalls = 0
        let memberCalls = 0
        stubFetchWithHostedDiscovery(async (url) => {
            const path = new URL(url).pathname
            if (path === "/api/v1/users/@me") {
                userCalls += 1
                return releaseUser.promise
            }
            if (path === "/api/v1/guilds/20/members/@me") {
                memberCalls += 1
                return releaseMember.promise
            }
            return Response.json({ message: "Not found", code: 0 }, { status: 404 })
        })

        const { client } = await openClient(mode, { cache: { users: true, members: true } })
        const u1 = runOp<{ id: string }>(mode, () => client.users.getOrFetchSelf())
        const u2 = runOp<{ id: string }>(mode, () => client.users.getOrFetchSelf())
        await waitUntil(() => userCalls === 1)
        releaseUser.resolve(Response.json(wireUser("99", "bot")))
        const [firstUser, secondUser] = await Promise.all([u1, u2])
        expect(firstUser.id).toBe("99")
        expect(secondUser.id).toBe("99")
        expect(userCalls).toBe(1)

        // Second call hits cached self user with zero extra REST calls
        const cachedUser = await runOp<{ id: string }>(mode, () => client.users.getOrFetchSelf())
        expect(cachedUser.id).toBe("99")
        expect(userCalls).toBe(1)

        // Concurrent members.getOrFetchSelf calls coalesce into one REST fetch
        const m1 = runOp<{ userId: string }>(mode, () => client.members.getOrFetchSelf("20"))
        const m2 = runOp<{ userId: string }>(mode, () => client.members.getOrFetchSelf("20"))
        await waitUntil(() => memberCalls === 1)
        releaseMember.resolve(Response.json(wireMember("99", ["40"])))
        const [firstMember, secondMember] = await Promise.all([m1, m2])
        expect(firstMember.userId).toBe("99")
        expect(secondMember.userId).toBe("99")
        expect(memberCalls).toBe(1)

        // Cached self member now hits cache without REST
        const cachedMember = await runOp<{ userId: string }>(mode, () => client.members.getOrFetchSelf("20"))
        expect(cachedMember.userId).toBe("99")
        expect(memberCalls).toBe(1)
    })

    test("channels.getAllOrFetch singleflights misses and reuses complete guild caches, and getChildThreads lists cached threads", async () => {
        const gateway = await startGatewayServer({ sessionId: "chan-test" })
        const releaseList = Promise.withResolvers<void>()
        let listCalls = 0
        stubFetchWithHostedDiscovery(async (url) => {
            const path = new URL(url).pathname
            if (path === "/api/v1/guilds/20/channels") {
                listCalls += 1
                await releaseList.promise
                return Response.json([
                    wireChannel("50", ChannelType.Text, { overwrites: [] }),
                    wireChannel("51", ChannelType.Text, { overwrites: [] }),
                ])
            }
            return Response.json({ message: "Not found", code: 0 }, { status: 404 })
        })

        const { client } = await openClient(mode, { cache: { channels: true } })
        await runOp(mode, () => client.connect())
        // Wait for live guild session so channel list reads mark the guild complete
        gateway.deliverNow("GUILD_CREATE", wireGuildCreate("20", { channels: [] }))
        // Clear channels so getAllOrFetch misses and fetches via REST
        client.cache.clear("channels")

        const p1 = runOp<readonly { id: string }[]>(mode, () => client.channels.getAllOrFetch("20"))
        const p2 = runOp<readonly { id: string }[]>(mode, () => client.channels.getAllOrFetch("20"))
        await waitUntil(() => listCalls === 1)
        releaseList.resolve()
        const [first, second] = await Promise.all([p1, p2])
        expect(first.map((c) => c.id)).toEqual(["50", "51"])
        expect(second.map((c) => c.id)).toEqual(["50", "51"])
        expect(listCalls).toBe(1)

        // Guild channel cache is now complete on the live session so getAllOrFetch returns without REST
        const cached = await runOp<readonly { id: string }[]>(mode, () => client.channels.getAllOrFetch("20"))
        expect(cached.map((c) => c.id)).toEqual(["50", "51"])
        expect(listCalls).toBe(1)

        // Receive a thread under parent 50 to exercise channels.getChildThreads
        gateway.deliverNow("CHANNEL_CREATE", wireChannel("70", ChannelType.PublicThread, { parentId: "50" }))
        await waitUntil(async () => {
            const threads =
                mode === "default"
                    ? (client as Client).channels.getChildThreads("50")
                    : await Effect.runPromise((client as NativeClient).channels.getChildThreads("50"))
            return threads.length === 1
        })
        const threads =
            mode === "default"
                ? (client as Client).channels.getChildThreads("50")
                : await Effect.runPromise((client as NativeClient).channels.getChildThreads("50"))
        expect(threads.map((t) => t.id)).toEqual(["70"])
    })

    test("voice.isGuildSynced tracks GUILD_CREATE and GUILD_DELETE lifecycle", async () => {
        const gateway = await startGatewayServer({ sessionId: "voice-sync" })
        stubFetchWithHostedDiscovery(async () => Response.json({ message: "Not found", code: 0 }, { status: 404 }))
        const { client } = await openClient(mode, { cache: { voiceStates: true } })
        await runOp(mode, () => client.connect())

        const isSynced = async (guildId: string) =>
            mode === "default"
                ? (client as Client).voice.isGuildSynced(guildId)
                : await Effect.runPromise((client as NativeClient).voice.isGuildSynced(guildId))

        expect(await isSynced("20")).toBe(false)
        gateway.deliverNow("GUILD_CREATE", wireGuildCreate("20"))
        await waitUntil(() => isSynced("20"))
        expect(await isSynced("20")).toBe(true)

        gateway.deliverNow("GUILD_DELETE", { id: "20" })
        await waitUntil(async () => !(await isSynced("20")))
        expect(await isSynced("20")).toBe(false)
    })

    test("permissions.calculateForRoles, permissions.fetchSnapshot and members.fetchCanManageBoth compute authority accurately", async () => {
        let roleFetches = 0
        stubFetchWithHostedDiscovery(async (url) => {
            const path = new URL(url).pathname
            if (path === "/api/v1/guilds/20") return Response.json(wireGuild("20", "10"))
            if (path === "/api/v1/guilds/20/roles") {
                roleFetches += 1
                return Response.json([
                    wireRole("20", 0, Permissions.ViewChannel),
                    wireRole("41", 5, Permissions.KickMembers | Permissions.SendMessagesInThreads),
                    wireRole("42", 10, Permissions.BanMembers),
                    wireRole("43", 2, Permissions.SendMessages),
                ])
            }
            if (path === "/api/v1/guilds/20/members/30") return Response.json(wireMember("30", ["41"]))
            if (path === "/api/v1/guilds/20/members/99" || path === "/api/v1/guilds/20/members/@me")
                return Response.json(wireMember("99", ["42"]))
            if (path === "/api/v1/guilds/20/members/40") return Response.json(wireMember("40", ["43"]))
            if (path === "/api/v1/channels/50")
                return Response.json(wireChannel("50", ChannelType.Text, { overwrites: [] }))
            if (path === "/api/v1/channels/70")
                return Response.json(wireChannel("70", ChannelType.PublicThread, { parentId: "50" }))
            if (path === "/api/v1/users/@me") return Response.json(wireUser("99", "bot"))
            return Response.json({ message: "Not found", code: 0 }, { status: 404 })
        })

        const { client } = await openClient(mode, { cache: "full" })

        // Pure calculateForRoles without a GuildMember snapshot
        const roleBits = client.permissions.calculateForRoles({
            guild: { id: "20" },
            roleIds: ["41"],
            roles: [
                {
                    guildId: "20",
                    id: "20",
                    name: "@everyone",
                    color: 0,
                    position: 0,
                    permissions: Permissions.ViewChannel,
                    hoist: false,
                    mentionable: false,
                    managed: false,
                },
                {
                    guildId: "20",
                    id: "41",
                    name: "mod",
                    color: 0,
                    position: 5,
                    permissions: Permissions.KickMembers | Permissions.SendMessagesInThreads,
                    hoist: false,
                    mentionable: false,
                    managed: false,
                },
            ],
            channel: {
                id: "70",
                guildId: "20",
                type: ChannelType.PublicThread,
                parentId: "50",
                ownerId: "10",
                name: "thread-70",
                archived: false,
                locked: false,
                autoArchiveMinutes: 4320,
                archiveTimestamp: "2026-01-01T00:00:00.000Z",
                createdAt: "2026-01-01T00:00:00.000Z",
            },
            parentChannel: { id: "50", guildId: "20", type: ChannelType.Text, permissionOverwrites: [] },
        })
        expect(roleBits & Permissions.KickMembers).toBe(Permissions.KickMembers)
        expect(roleBits & Permissions.SendMessages).toBe(Permissions.SendMessages)

        // fetchSnapshot loads guild, roles, actor, bot, target, thread + parentChannel, bits, and hierarchy in one pass
        const snapshot = await runOp<{
            guild: { id: string }
            actor: { userId: string }
            bot: { userId: string }
            target?: { userId: string }
            channel?: { id: string }
            parentChannel?: { id: string }
            actorBits: bigint
            botBits: bigint
            targetBits?: bigint
            actorCanManageTarget?: boolean
            botCanManageTarget?: boolean
        }>(mode, () =>
            client.permissions.fetchSnapshot({
                guildId: "20",
                actorId: "30",
                targetId: "40",
                channelId: "70",
                preferCache: true,
            }),
        )
        expect(snapshot.guild.id).toBe("20")
        expect(snapshot.actor.userId).toBe("30")
        expect(snapshot.bot.userId).toBe("99")
        expect(snapshot.target?.userId).toBe("40")
        expect(snapshot.channel?.id).toBe("70")
        expect(snapshot.parentChannel?.id).toBe("50")
        expect(snapshot.actorBits & Permissions.KickMembers).toBe(Permissions.KickMembers)
        expect(snapshot.actorBits & Permissions.SendMessages).toBe(Permissions.SendMessages)
        expect(snapshot.botBits & Permissions.BanMembers).toBe(Permissions.BanMembers)
        expect(snapshot.targetBits).toBeDefined()
        expect(snapshot.actorCanManageTarget).toBe(true)
        expect(snapshot.botCanManageTarget).toBe(true)
        expect(roleFetches).toBe(1)

        // members.fetchCanManageBoth reuses cached hierarchy cleanly when preferCache is true
        const manageBoth = await runOp<{ actorCanManage: boolean; botCanManage: boolean }>(mode, () =>
            client.members.fetchCanManageBoth({
                guildId: "20",
                actorId: "40",
                targetId: "30",
                preferCache: true,
            }),
        )
        expect(manageBoth).toEqual({ actorCanManage: false, botCanManage: true })
        expect(roleFetches).toBe(1)
    })

    test("cache.exportSnapshot({ kinds }) filters kinds and lifecycle snapshot sync skips excluded kinds", async () => {
        const gateway = await startGatewayServer({ sessionId: "snap-kinds" })
        stubFetchWithHostedDiscovery(async () => Response.json({ message: "Not found", code: 0 }, { status: 404 }))
        const savedSnapshots: CacheSnapshot<MessageCore>[] = []
        const store: CacheSnapshotStore = {
            load: async () => undefined,
            save: async (_scope, snapshot) => {
                savedSnapshots.push(snapshot)
            },
        }
        const { client, shutdown } = await openClient(mode, {
            cache: {
                guilds: true,
                channels: true,
                users: true,
                snapshotStore: { store, kinds: ["guilds"] },
            },
        })
        await runOp(mode, () => client.connect())
        gateway.deliverNow(
            "GUILD_CREATE",
            wireGuildCreate("20", {
                channels: [wireChannel("50", ChannelType.Text, { overwrites: [] })],
            }),
        )
        await waitUntil(async () => {
            const g =
                mode === "default"
                    ? (client as Client).guilds.get("20")
                    : await Effect.runPromise((client as NativeClient).guilds.get("20"))
            return g !== undefined
        })

        const filtered = client.cache.exportSnapshot({ kinds: ["guilds"] })
        expect(filtered.entries.guilds?.length).toBe(1)
        expect(filtered.entries.channels).toBeUndefined()

        const all = client.cache.exportSnapshot()
        expect(all.entries.guilds?.length).toBe(1)
        expect(all.entries.channels?.length).toBe(1)

        await shutdown()
        expect(savedSnapshots.length).toBeGreaterThanOrEqual(1)
        const shutdownSnap = savedSnapshots.at(-1)!
        expect(shutdownSnap.entries.guilds?.length).toBe(1)
        expect(shutdownSnap.entries.channels).toBeUndefined()
    })

    test("presence.set supports { force: true } to resend identical presence updates", async () => {
        const gateway = await startGatewayServer({ sessionId: "presence-force" })
        stubFetchWithHostedDiscovery(async () => Response.json({ message: "Not found", code: 0 }, { status: 404 }))
        const { client } = await openClient(mode)
        await runOp(mode, () => client.connect())

        const status = { status: "online" as const, customStatus: { text: "Working" } }
        await runOp(mode, () => client.presence.set(status))
        await waitUntil(() => gateway.commandsWithOp(3).length === 1)

        // Identical presence without force is deduplicated
        await runOp(mode, () => client.presence.set(status))
        await new Promise((resolve) => setTimeout(resolve, 25))
        expect(gateway.commandsWithOp(3)).toHaveLength(1)

        // With { force: true }, the identical presence is sent again
        await runOp(mode, () => client.presence.set(status, { force: true }))
        await waitUntil(() => gateway.commandsWithOp(3).length === 2)
        expect(gateway.commandsWithOp(3)).toHaveLength(2)
    })

    test("ClientOptions.cache accepts CacheProfile shorthand strings", async () => {
        const gateway = await startGatewayServer({ sessionId: "cache-profile" })
        stubFetchWithHostedDiscovery(async () => Response.json({ message: "Not found", code: 0 }, { status: 404 }))
        const { client } = await openClient(mode, { cache: "balanced" })
        await runOp(mode, () => client.connect())
        gateway.deliverNow(
            "GUILD_CREATE",
            wireGuildCreate("20", {
                channels: [wireChannel("50", ChannelType.Text, { overwrites: [] })],
            }),
        )
        await waitUntil(async () => {
            const g =
                mode === "default"
                    ? (client as Client).guilds.get("20")
                    : await Effect.runPromise((client as NativeClient).guilds.get("20"))
            return g !== undefined
        })
        const channel =
            mode === "default"
                ? (client as Client).channels.get("50")
                : await Effect.runPromise((client as NativeClient).channels.get("50"))
        expect(channel?.id).toBe("50")
    })

    test("onReactionAdd combines single and batch reaction events and supports ignoreSelf", async () => {
        const gateway = await startGatewayServer({
            sessionId: "react-helper",
            ready: () => ({ user: wireUser("99", "bot") }),
        })
        stubFetchWithHostedDiscovery(async () => Response.json({ message: "Not found", code: 0 }, { status: 404 }))
        const { client, scope } = await openClient(mode, { cache: { users: true } })

        const seen: MessageReaction[] = []
        if (mode === "default") {
            const sub = onReactionAdd(
                client as Client,
                (reaction) => {
                    seen.push(reaction)
                },
                { ignoreSelf: true },
            )
            onTestFinished(async () => {
                await sub.close()
            })
        } else {
            await Effect.runPromise(
                onNativeReactionAdd(
                    client as NativeClient,
                    (reaction) =>
                        Effect.sync(() => {
                            seen.push(reaction)
                        }),
                    { ignoreSelf: true },
                ).pipe(Scope.provide(scope!)),
            )
        }

        await runOp(mode, () => client.connect())
        const selfId =
            mode === "default"
                ? (client as Client).users.getSelf()!.id
                : (await Effect.runPromise((client as NativeClient).users.getSelf()))!.id
        expect(selfId).toBe("99")

        gateway.deliverNow("MESSAGE_REACTION_ADD", {
            user_id: selfId,
            channel_id: "50",
            message_id: "100",
            guild_id: "20",
            emoji: { name: "🔥" },
        })
        gateway.deliverNow("MESSAGE_REACTION_ADD", {
            user_id: "30",
            channel_id: "50",
            message_id: "100",
            guild_id: "20",
            emoji: { name: "🔥" },
        })
        gateway.deliverNow("MESSAGE_REACTION_ADD_MANY", {
            channel_id: "50",
            message_id: "100",
            guild_id: "20",
            reactions: [
                { user_id: selfId, emoji: { name: "👍" } },
                { user_id: "31", emoji: { name: "🎉" } },
                { user_id: "32", emoji: { name: "🚀" } },
            ],
        })

        await waitUntil(() => seen.length === 3)
        expect(seen.map((item) => [item.userId, item.emoji.name, item.id, item.channelId])).toEqual([
            ["30", "🔥", "100", "50"],
            ["31", "🎉", "100", "50"],
            ["32", "🚀", "100", "50"],
        ])
        expect(Object.isFrozen(seen[1])).toBe(true)

        // Invalid options reject with ConfigurationError
        if (mode === "default") {
            expect(() => onReactionAdd(client as Client, () => undefined, { ignoreSelf: "yes" as never })).toThrow(
                ConfigurationError,
            )
        } else {
            const exit = await Effect.runPromiseExit(
                onNativeReactionAdd(client as NativeClient, () => Effect.void, {
                    ignoreSelf: "yes" as never,
                }).pipe(Scope.provide(scope!)),
            )
            expect(exit._tag).toBe("Failure")
        }
    })
})
