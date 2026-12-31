import { Cause, Effect, Exit, Scope } from "effect"
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest"
import {
    ConfigurationError,
    GatewayCloseCode,
    GatewayOpcode,
    IdentifyFlags,
    MemberListOps,
    createClient as createDefaultClient,
    type Client,
    type EventMap,
    type EventName,
    type GatewayRateLimited,
    type GuildCreate,
    type GuildMemberListUpdate,
    type GuildSync,
    type ShardReadyEvent,
    type StageAudienceListUpdate,
    type ThreadMemberListUpdate,
    type ThreadMembersUpdate,
    type VoiceState,
    type VoiceStateSnapshot,
} from "../../src/index.js"
import {
    GatewayCloseCode as NativeGatewayCloseCode,
    GatewayOpcode as NativeGatewayOpcode,
    IdentifyFlags as NativeIdentifyFlags,
    MemberListOps as NativeMemberListOps,
    createClient as createNativeClient,
    type Client as NativeClient,
} from "../../src/effect.js"
import { gatewayUrl, instanceConfiguration, InstanceResolver } from "../../src/internal/instance.js"
import { closeCodeInfo, CloseCode, Opcode } from "../../src/internal/protocol/gateway.js"
import { fixtures } from "../../src/testing.js"
import { describeBothApis, setup, type FixtureClientOptions } from "../support/both-apis.js"
import { sdkClock } from "../support/client-clock.js"
import { startGatewayServer, type GatewayServerOptions } from "../support/gateway-server.js"
import { hostedDiscoveryDocument, stubFetchWithHostedDiscovery } from "../support/hosted-discovery.js"
import { expectErr, settle } from "../support/settle.js"

vi.mock("ws", (original) => import("../support/ws-redirect.js").then((ws) => ws.redirectWebSocket(original)))
afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

type AnyClient = Client | NativeClient
const token = "fixture-only-not-a-credential"

async function start(
    mode: "default" | "native",
    options: FixtureClientOptions = {},
    serverOptions: GatewayServerOptions = {},
    beforeConnect?: (client: AnyClient) => void,
) {
    const server = await startGatewayServer({
        ready: (identify) => (identify.d?.shard ? { shard: identify.d.shard } : {}),
        ...serverOptions,
    })
    stubFetchWithHostedDiscovery(async () => Response.json({}))
    const client = (await setup(mode, options)) as AnyClient
    beforeConnect?.(client)
    return { server, client }
}

function listen<K extends EventName>(
    mode: "default" | "native",
    client: AnyClient,
    event: K,
    handler: (payload: EventMap[K]) => void,
) {
    if (mode === "default") {
        const sub = (client as Client).on(event, (payload) => {
            handler(payload)
        })
        onTestFinished(() => sub.close())
        return
    }
    const scope = Scope.makeUnsafe()
    onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)))
    Effect.runSync(
        (client as NativeClient)
            .on(event, (payload) =>
                Effect.sync(() => {
                    handler(payload)
                }),
            )
            .pipe(Scope.provide(scope)),
    )
}

async function readLocal<A>(mode: "default" | "native", run: () => A | Effect.Effect<A>): Promise<A> {
    if (mode === "default") return run() as A
    return await Effect.runPromise(run() as Effect.Effect<A>)
}

async function expectLocalConfigError(mode: "default" | "native", run: () => unknown): Promise<ConfigurationError> {
    if (mode === "default") {
        let caught: unknown
        try {
            run()
        } catch (error) {
            caught = error
        }
        expect(caught).toBeInstanceOf(ConfigurationError)
        return caught as ConfigurationError
    }
    const exit = await Effect.runPromiseExit(run() as Effect.Effect<unknown>)
    expect(Exit.isFailure(exit)).toBe(true)
    if (!Exit.isFailure(exit)) throw new Error("Expected Effect defect")
    const defect = Cause.squash(exit.cause)
    expect(defect).toBeInstanceOf(ConfigurationError)
    return defect as ConfigurationError
}

const guildSnapshotWire = (guildId: string, name: string, voiceChannelId: string, connectionId: string) => ({
    id: guildId,
    properties: fixtures.guild({ id: guildId, name, owner_id: "10" }),
    roles: [fixtures.role({ id: guildId, name: "@everyone" })],
    channels: [fixtures.channel({ id: voiceChannelId, guild_id: guildId, type: 2 })],
    emojis: [{ id: "801", name: "wave", animated: false }],
    stickers: [{ id: "901", name: "hello", animated: false, description: "", tags: [] }],
    threads: [fixtures.thread({ id: "701", guild_id: guildId, parent_id: voiceChannelId })],
    members: [
        fixtures.member({ user: fixtures.user({ id: "30", username: "fulluser" }), roles: [guildId] }),
        { user: { id: "31" }, roles: [], joined_at: "2026-01-01T00:00:00.000Z" },
    ],
    member_count: 2,
    online_count: 1,
    presences: [],
    voice_states: [
        {
            guild_id: guildId,
            channel_id: voiceChannelId,
            user_id: "30",
            connection_id: connectionId,
            session_id: "sess-1",
            mute: false,
            deaf: false,
            self_mute: false,
            self_deaf: false,
            is_mobile: false,
            suppress: false,
            request_to_speak_timestamp: null,
        },
    ],
    joined_at: "2026-01-01T00:00:00.000Z",
    unavailable: false,
})

const dmVoiceStateWire = (
    channelId: string,
    userId: string,
    connectionId: string,
    extra: Record<string, unknown> = {},
) => ({
    guild_id: null,
    channel_id: channelId,
    user_id: userId,
    connection_id: connectionId,
    session_id: `sess-${connectionId}`,
    mute: false,
    deaf: false,
    self_mute: false,
    self_deaf: false,
    is_mobile: true,
    suppress: false,
    request_to_speak_timestamp: null,
    member: null,
    ...extra,
})

describe("Public gateway protocol constants and close code 1002", () => {
    test("exports frozen GatewayOpcode, GatewayCloseCode, IdentifyFlags and MemberListOps identically in both APIs", () => {
        expect(Object.isFrozen(GatewayOpcode)).toBe(true)
        expect(Object.isFrozen(GatewayCloseCode)).toBe(true)
        expect(Object.isFrozen(IdentifyFlags)).toBe(true)
        expect(Object.isFrozen(MemberListOps)).toBe(true)

        expect(NativeGatewayOpcode).toBe(GatewayOpcode)
        expect(NativeGatewayCloseCode).toBe(GatewayCloseCode)
        expect(NativeIdentifyFlags).toBe(IdentifyFlags)
        expect(NativeMemberListOps).toBe(MemberListOps)

        expect(GatewayOpcode.MemberSubscriptions).toBe(14)
        expect(GatewayOpcode.RequestForumUnreads).toBe(28)
        expect(GatewayCloseCode.ProtocolError).toBe(1002)
        expect(GatewayCloseCode.RateLimited).toBe(4008)
        expect(IdentifyFlags).toEqual({
            DebounceMessageReactions: 2,
            ChannelThreads: 4,
            GuildVisits: 8,
            StageChannels: 16,
            Favorites: 32,
            StageVoiceStates: 64,
        })
        expect(MemberListOps).toEqual({ Sync: 0, Ordered: 1 })
        expect(closeCodeInfo(CloseCode.protocolError)).toMatchObject({
            name: "PROTOCOL_ERROR",
            action: "resume",
        })
    })
})

describe("Gateway URL query parameter preservation in instance discovery", () => {
    test("preserves custom query parameters on discovered ws/wss gateway URLs while rejecting HTTP queries", async () => {
        expect(gatewayUrl("wss://gateway.example.com/gw?cluster=eu&token=abc")).toBe(
            "wss://gateway.example.com/gw?cluster=eu&token=abc&v=1&encoding=json",
        )
        expect(gatewayUrl("wss://gateway.example.com/?region=us", "zstd-stream")).toBe(
            "wss://gateway.example.com/?region=us&v=1&encoding=json&compress=zstd-stream&stream=1",
        )

        const config = instanceConfiguration({ url: "https://api.example.com" })
        expect(config).not.toBeInstanceOf(ConfigurationError)
        const scope = Scope.makeUnsafe()
        onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)))

        const validDoc = {
            ...hostedDiscoveryDocument,
            endpoints: {
                ...hostedDiscoveryDocument.endpoints,
                gateway: "wss://gateway.example.com/gw/?cluster=eu&edge=1",
            },
        }
        const resolver = new InstanceResolver(config as Exclude<typeof config, ConfigurationError>, scope, {
            http: async () => Response.json(validDoc),
            now: () => 0,
        })
        const resolved = await Effect.runPromise(resolver.resolve())
        expect(resolved.gateway).toBe("wss://gateway.example.com/gw?cluster=eu&edge=1")
        expect(gatewayUrl(resolved.gateway)).toBe("wss://gateway.example.com/gw?cluster=eu&edge=1&v=1&encoding=json")

        const httpQueryResolver = new InstanceResolver(config as Exclude<typeof config, ConfigurationError>, scope, {
            http: async () =>
                Response.json({
                    ...validDoc,
                    endpoints: { ...validDoc.endpoints, api_public: "https://api.example.com/v1?bad=1" },
                }),
            now: () => 0,
        })
        const failed = await Effect.runPromiseExit(httpQueryResolver.resolve())
        expect(Exit.isFailure(failed)).toBe(true)
    })
})

describeBothApis(
    "Phase 2: Opcode 14, 4 decoded events, GUILD_CREATE collections and THREAD_MEMBERS_UPDATE presence",
    (mode) => {
        test("sends op 14 with syncNonce, memberListOps and empty-range unsubscribes, rejecting empty maps {}", async () => {
            const { server, client } = await start(mode)
            await settle(client.connect())

            await settle(
                client.gateway.updateSubscriptions({
                    "100": {
                        sync: true,
                        syncNonce: 77,
                        memberListOps: MemberListOps.Ordered,
                        memberListChannels: { "200": [] },
                        stageAudience: { "500": [] },
                    },
                }),
            )

            await vi.waitFor(() => expect(server.commandsWithOp(Opcode.memberSubscriptions)).toHaveLength(1))
            const frames = server.commandsWithOp(Opcode.memberSubscriptions)
            expect(frames.at(-1)?.d).toEqual({
                subscriptions: {
                    "100": {
                        sync: true,
                        sync_nonce: 77,
                        member_list_ops: 1,
                        member_list_channels: { "200": [] },
                        stage_audience: { "500": [] },
                    },
                },
            })

            const emptyMemberMap = await expectErr(
                client.gateway.updateSubscriptions({ "100": { memberListChannels: {} } }),
            )
            expect(emptyMemberMap).toMatchObject({
                _tag: "GatewaySendError",
                reason: "input",
                inputValidation: { constraint: "required" },
            })

            const emptyStageMap = await expectErr(client.gateway.updateSubscriptions({ "100": { stageAudience: {} } }))
            expect(emptyStageMap).toMatchObject({
                _tag: "GatewaySendError",
                reason: "input",
                inputValidation: { constraint: "required" },
            })
        })

        test("decodes all 4 op-14 events, GUILD_CREATE collections, GUILD_SYNC cache sync/evict, and THREAD_MEMBERS_UPDATE presence under ignoredEvents auto", async () => {
            const memberLists: GuildMemberListUpdate[] = []
            const threadLists: ThreadMemberListUpdate[] = []
            const stageLists: StageAudienceListUpdate[] = []
            const guildSyncs: GuildSync[] = []
            const guildCreates: GuildCreate[] = []
            const voiceSnapshots: VoiceStateSnapshot[] = []
            const threadMembersUpdates: ThreadMembersUpdate[] = []

            const { server, client } = await start(
                mode,
                {
                    gateway: { ignoredEvents: "auto" },
                    cache: {
                        guilds: true,
                        roles: true,
                        emojis: true,
                        stickers: true,
                        members: true,
                        channels: true,
                        messages: true,
                        voiceStates: true,
                    },
                },
                {},
                (c) => {
                    // Register none of the 4 op-14 events before connect so ignoredEvents: "auto" proves it keeps them
                    listen(mode, c, "guildCreate", (value) => guildCreates.push(value))
                    listen(mode, c, "voiceStateSnapshot", (value) => voiceSnapshots.push(value))
                    listen(mode, c, "threadMembersUpdate", (value) => threadMembersUpdates.push(value))
                },
            )
            await settle(client.connect())

            const identify = server.commandsWithOp(Opcode.identify)[0]?.d as { ignored_events?: readonly string[] }
            expect(identify.ignored_events ?? []).not.toContain("GUILD_MEMBER_LIST_UPDATE")
            expect(identify.ignored_events ?? []).not.toContain("THREAD_MEMBER_LIST_UPDATE")
            expect(identify.ignored_events ?? []).not.toContain("STAGE_AUDIENCE_LIST_UPDATE")
            expect(identify.ignored_events ?? []).not.toContain("GUILD_SYNC")

            listen(mode, client, "guildMemberListUpdate", (value) => memberLists.push(value))
            listen(mode, client, "threadMemberListUpdate", (value) => threadLists.push(value))
            listen(mode, client, "stageAudienceListUpdate", (value) => stageLists.push(value))
            listen(mode, client, "guildSync", (value) => guildSyncs.push(value))

            // 1. GUILD_CREATE exposes collections including partial startup member without fabricating username
            server.dispatch("GUILD_CREATE", guildSnapshotWire("100", "Initial", "200", "conn-init"))
            await vi.waitFor(() => expect(guildCreates).toHaveLength(1))
            expect(guildCreates[0]?.channels).toHaveLength(1)
            expect(guildCreates[0]?.roles).toHaveLength(1)
            expect(guildCreates[0]?.emojis).toHaveLength(1)
            expect(guildCreates[0]?.stickers).toHaveLength(1)
            expect(guildCreates[0]?.threads).toHaveLength(1)
            expect(guildCreates[0]?.members).toHaveLength(2)
            expect(guildCreates[0]?.members?.[1]).toMatchObject({ guildId: "100", userId: "31", roleIds: [] })
            expect("username" in (guildCreates[0]?.members?.[1] ?? {})).toBe(false)

            // 2. Available GUILD_SYNC replaces all guild caches and emits both guildSync and voiceStateSnapshot
            server.dispatch("GUILD_SYNC", guildSnapshotWire("100", "Synced", "201", "conn-sync"))
            await vi.waitFor(() => expect(guildSyncs).toHaveLength(1))
            expect(guildSyncs[0]).toMatchObject({ id: "100", name: "Synced", unavailable: false })
            expect(voiceSnapshots).toHaveLength(2)
            expect(await readLocal(mode, () => client.guilds.get("100"))).toMatchObject({ name: "Synced" })
            expect(await readLocal(mode, () => client.channels.get("200"))).toBeUndefined()
            expect(await readLocal(mode, () => client.channels.get("201"))).toMatchObject({ id: "201" })
            expect(await readLocal(mode, () => client.voice.getState("100", "conn-init"))).toBeUndefined()
            expect(await readLocal(mode, () => client.voice.getState("100", "conn-sync"))).toMatchObject({
                channelId: "201",
                connectionId: "conn-sync",
            })

            // 3. Unavailable GUILD_SYNC clears caches and emits unavailable GuildSync
            server.dispatch("GUILD_SYNC", { id: "100", unavailable: true, unavailable_hidden: true })
            await vi.waitFor(() => expect(guildSyncs).toHaveLength(2))
            expect(guildSyncs[1]).toEqual({ id: "100", unavailable: true, unavailableHidden: true })
            expect(await readLocal(mode, () => client.guilds.get("100"))).toBeUndefined()
            expect(await readLocal(mode, () => client.channels.get("201"))).toBeUndefined()
            expect(await readLocal(mode, () => client.voice.getState("100", "conn-sync"))).toBeUndefined()

            // 4. GUILD_MEMBER_LIST_UPDATE (SYNC + ordered ops)
            const memberPayload = {
                user: { id: "30", username: "alice" },
                roles: [],
                joined_at: "2026-01-01T00:00:00.000Z",
                presence: { status: "online", afk: false, mobile: true, custom_status: { text: "In call" } },
            }
            server.dispatch("GUILD_MEMBER_LIST_UPDATE", {
                guild_id: "100",
                id: "200",
                channel_id: "200",
                member_count: 5,
                online_count: 2,
                groups: [{ id: "online", count: 2 }],
                ops: [
                    {
                        op: "SYNC",
                        range: [0, 99],
                        items: [{ group: { id: "online", count: 2 } }, { member: memberPayload }],
                    },
                    { op: "INSERT", index: 1, item: { member: memberPayload } },
                    { op: "UPDATE", index: 1, item: { group: { id: "online", count: 3 } } },
                    { op: "DELETE", index: 2 },
                    { op: "INVALIDATE", range: [100, 199] },
                ],
            })
            await vi.waitFor(() => expect(memberLists).toHaveLength(1))
            expect(memberLists[0]?.ops.map((op) => op.op)).toEqual(["SYNC", "INSERT", "UPDATE", "DELETE", "INVALIDATE"])
            const syncOp = memberLists[0]?.ops[0]
            if (syncOp?.op === "SYNC") {
                expect(syncOp.items[1]?.presence).toMatchObject({
                    status: "online",
                    mobile: true,
                    afk: false,
                    customStatus: { text: "In call" },
                })
            }

            // 5. THREAD_MEMBER_LIST_UPDATE
            server.dispatch("THREAD_MEMBER_LIST_UPDATE", {
                guild_id: "100",
                thread_id: "701",
                members: [
                    {
                        user_id: "30",
                        join_timestamp: "2026-01-01T00:00:00.000Z",
                        flags: 0,
                        member: {
                            user: { id: "30", username: "alice" },
                            roles: [],
                            joined_at: "2026-01-01T00:00:00.000Z",
                        },
                        presence: { status: "idle", afk: true, mobile: false, custom_status: null },
                    },
                    {
                        user_id: "31",
                        join_timestamp: "2026-01-01T00:00:00.000Z",
                        flags: 0,
                        member: null,
                        presence: { status: "offline", afk: false, mobile: false, custom_status: null },
                    },
                ],
            })
            await vi.waitFor(() => expect(threadLists).toHaveLength(1))
            expect(threadLists[0]?.members).toHaveLength(2)
            expect(threadLists[0]?.members[0]?.presence).toMatchObject({ status: "idle", afk: true, mobile: false })
            expect(threadLists[0]?.members[1]?.member).toBeNull()

            // 6. STAGE_AUDIENCE_LIST_UPDATE
            server.dispatch("STAGE_AUDIENCE_LIST_UPDATE", {
                guild_id: "100",
                channel_id: "500",
                count: 2,
                ops: [
                    {
                        op: "SYNC",
                        range: [0, 99],
                        items: [
                            {
                                user_id: "30",
                                connection_id: "conn-stage-1",
                                suppress: false,
                                request_to_speak_timestamp: "2026-01-01T00:00:00.000Z",
                                moderator: true,
                                user: { username: "speaker", discriminator: "0001", bot: true },
                                nick: "Host",
                                avatar: "av-1",
                            },
                            {
                                user_id: "31",
                                connection_id: "conn-stage-2",
                                suppress: true,
                                user: {},
                            },
                        ],
                    },
                ],
            })
            await vi.waitFor(() => expect(stageLists).toHaveLength(1))
            expect(stageLists[0]?.ops[0]?.items[0]).toMatchObject({
                userId: "30",
                connectionId: "conn-stage-1",
                isSuppressed: false,
                isModerator: true,
                user: { username: "speaker", discriminator: "0001", isBot: true },
                nickname: "Host",
                avatar: "av-1",
            })
            expect(stageLists[0]?.ops[0]?.items[1]?.user).toEqual({})

            // 7. THREAD_MEMBERS_UPDATE decodes non-null presence
            server.dispatch("THREAD_MEMBERS_UPDATE", {
                id: "701",
                guild_id: "100",
                member_count: 1,
                added_members: [
                    {
                        id: "701",
                        user_id: "30",
                        join_timestamp: "2026-01-01T00:00:00.000Z",
                        flags: 1,
                        member: {
                            user: { id: "30", username: "alice" },
                            roles: [],
                            joined_at: "2026-01-01T00:00:00.000Z",
                        },
                        presence: { status: "dnd", afk: false, mobile: false, custom_status: { text: "Focus" } },
                    },
                ],
            })
            await vi.waitFor(() => expect(threadMembersUpdates).toHaveLength(1))
            expect(threadMembersUpdates[0]?.added[0]?.presence).toMatchObject({
                status: "dnd",
                customStatus: { text: "Focus" },
            })
        })
    },
)

describeBothApis("Phase 2: Unified DM voice, full opcode 4, Identify d.properties and presence afk/mobile", (mode) => {
    test("caches DM VOICE_STATE_UPDATE and CALL_* events, clears DM cache only on shard 0 new session", async () => {
        const clock = sdkClock()
        const receivedStates: VoiceState[] = []
        const shardSockets = new Map<number, (typeof server.sockets)[number]>()
        const { server, client } = await start(
            mode,
            {
                cache: { voiceStates: true },
                sharding: { totalShards: 2, shardIds: [0, 1], identify: { permit: async () => {} } },
                connection: { recovery: { minDelayMs: 100 } },
            },
            {
                onCommand: (command, socket) => {
                    if (command.op === Opcode.identify) {
                        const shardTuple = (command.d as { shard?: [number, number] }).shard
                        if (shardTuple) shardSockets.set(shardTuple[0], socket)
                    }
                },
            },
            (c) => {
                listen(mode, c, "voiceStateUpdate", (state) => receivedStates.push(state))
            },
        )
        await settle(client.connect())
        await vi.waitFor(() => expect(shardSockets.size).toBe(2))

        // CALL_CREATE seeds DM voice states in cache
        server.dispatch(
            "CALL_CREATE",
            {
                channel_id: "900",
                message_id: "901",
                region: "eu-west",
                ringing: [],
                voice_states: [dmVoiceStateWire("900", "30", "dm-conn-1")],
            },
            shardSockets.get(0),
        )
        await vi.waitFor(async () =>
            expect(await readLocal(mode, () => client.voice.getState(null, "dm-conn-1"))).toMatchObject({
                guildId: null,
                channelId: "900",
                userId: "30",
                member: null,
            }),
        )
        expect(await readLocal(mode, () => client.voice.getChannelStates(null, "900"))).toHaveLength(1)
        expect(await readLocal(mode, () => client.voice.getUserStates(null, "30"))).toHaveLength(1)
        expect(await readLocal(mode, () => client.voice.getGuildStates("100"))).toEqual([])

        // DM VOICE_STATE_UPDATE adds a second participant and emits voiceStateUpdate
        server.dispatch("VOICE_STATE_UPDATE", dmVoiceStateWire("900", "31", "dm-conn-2"), shardSockets.get(0))
        await vi.waitFor(() => expect(receivedStates).toHaveLength(1))
        expect(receivedStates[0]).toMatchObject({ guildId: null, connectionId: "dm-conn-2", member: null })
        expect(await readLocal(mode, () => client.voice.getChannelStates(null, "900"))).toHaveLength(2)

        // New session on shard 1 preserves shard 0 DM voice states
        server.send({ op: Opcode.invalidSession, d: false }, shardSockets.get(1))
        await clock.waiting(50)
        await clock.advance(50)
        await vi.waitFor(() => expect(server.commandsWithOp(Opcode.identify)).toHaveLength(3))
        expect(await readLocal(mode, () => client.voice.getChannelStates(null, "900"))).toHaveLength(2)

        // CALL_DELETE clears only that DM call channel
        server.dispatch("CALL_DELETE", { channel_id: "900" }, shardSockets.get(0))
        await vi.waitFor(async () =>
            expect(await readLocal(mode, () => client.voice.getChannelStates(null, "900"))).toEqual([]),
        )

        // Re-populate DM voice state, then start a new session on shard 0 -> clears DM voice states
        server.dispatch("VOICE_STATE_UPDATE", dmVoiceStateWire("900", "31", "dm-conn-3"), shardSockets.get(0))
        await vi.waitFor(async () =>
            expect(await readLocal(mode, () => client.voice.getState(null, "dm-conn-3"))).toBeDefined(),
        )
        server.send({ op: Opcode.invalidSession, d: false }, shardSockets.get(0))
        await clock.waiting(50)
        await clock.advance(50)
        await vi.waitFor(async () =>
            expect(await readLocal(mode, () => client.voice.getState(null, "dm-conn-3"))).toBeUndefined(),
        )
    })

    test("supports full opcode 4 fields, DM joinAndWait on shard 0, leaveCall and disconnectAll", async () => {
        const { server, client } = await start(mode, {
            sharding: { totalShards: 2, shardIds: [0, 1], identify: { permit: async () => {} } },
        })
        await settle(client.connect())

        // Join DM call with full op-4 fields and correlate VOICE_SERVER_UPDATE with guild_id: null
        const waitPromise = settle(
            client.voice.joinAndWait({
                guildId: null,
                channelId: "900",
                selfMute: true,
                selfDeaf: false,
                isMobile: true,
                viewerStreamKeys: ["dm:900:peer-1", "100:200:peer-2"],
                latitude: 37.7749,
                longitude: "-122.4194",
                p2p: true,
                fluxerVoice: true,
            }),
        )
        await vi.waitFor(() => expect(server.commandsWithOp(Opcode.voiceStateUpdate)).toHaveLength(1))
        expect(server.commandsWithOp(Opcode.voiceStateUpdate)[0]?.d).toEqual({
            guild_id: null,
            channel_id: "900",
            self_mute: true,
            self_deaf: false,
            is_mobile: true,
            viewer_stream_keys: ["dm:900:peer-1", "100:200:peer-2"],
            latitude: 37.7749,
            longitude: "-122.4194",
            p2p: true,
            fluxer_voice: true,
        })

        server.dispatch("VOICE_SERVER_UPDATE", {
            connection_id: "dm-conn-self",
            channel_id: "900",
            guild_id: null,
            endpoint: null,
            token: null,
            p2p: true,
            ice_servers: [{ urls: ["stun:stun.example.com:3478"] }],
        })
        const grant = await waitPromise
        expect(grant).toMatchObject({ guildId: null, channelId: "900", connectionId: "dm-conn-self", p2p: true })

        // leaveCall sends { guild_id: null, channel_id: null, connection_id } on shard 0
        await settle(client.voice.leaveCall("dm-conn-self"))
        await vi.waitFor(() => expect(server.commandsWithOp(Opcode.voiceStateUpdate)).toHaveLength(2))
        expect(server.commandsWithOp(Opcode.voiceStateUpdate).at(-1)?.d).toEqual({
            guild_id: null,
            channel_id: null,
            connection_id: "dm-conn-self",
            self_mute: false,
            self_deaf: false,
        })

        // disconnectAll with explicit shardId sends 1 frame, while omitting shardId sends on both ready shards
        const beforeSingle = server.commandsWithOp(Opcode.voiceStateUpdate).length
        await settle(client.voice.disconnectAll({ shardId: 1 }))
        await vi.waitFor(() => expect(server.commandsWithOp(Opcode.voiceStateUpdate)).toHaveLength(beforeSingle + 1))

        const beforeAll = server.commandsWithOp(Opcode.voiceStateUpdate).length
        await settle(client.voice.disconnectAll())
        await vi.waitFor(() => expect(server.commandsWithOp(Opcode.voiceStateUpdate)).toHaveLength(beforeAll + 2))

        // Unpaired coordinates and invalid stream keys fail locally with reason input
        expect(await expectErr(client.voice.join({ guildId: null, channelId: "900", latitude: 10 }))).toMatchObject({
            _tag: "VoiceError",
            reason: "input",
        })
        expect(
            await expectErr(
                client.voice.updateState({ guildId: null, channelId: "900", viewerStreamKeys: ["bad-key"] }),
            ),
        ).toMatchObject({ _tag: "VoiceError", reason: "input" })
        for (const send of [client.voice.join, client.voice.updateState] as const)
            expect(
                await expectErr(send({ guildId: null, channelId: "900", fluxerVoice: "yes" as unknown as boolean })),
            ).toMatchObject({ _tag: "VoiceError", reason: "input", inputValidation: { path: "fluxerVoice" } })
    })

    test("rejects DM voice commands with notOwned when client does not own shard 0", async () => {
        const { client } = await start(mode, { sharding: { totalShards: 2, shardIds: [1] } })
        await settle(client.connect())

        expect(await expectErr(client.voice.join({ guildId: null, channelId: "900" }))).toMatchObject({
            _tag: "VoiceError",
            reason: "notOwned",
            guildId: null,
            shardId: 0,
        })
        expect(await expectErr(client.voice.leaveCall("dm-conn-1"))).toMatchObject({
            _tag: "VoiceError",
            reason: "notOwned",
            guildId: null,
            shardId: 0,
        })
        expect(await expectErr(client.voice.disconnectAll({ shardId: 0 }))).toMatchObject({
            _tag: "VoiceError",
            reason: "notOwned",
            shardId: 0,
        })
    })

    test("encodes Identify d.properties and presence afk/mobile in Identify and opcode 3", async () => {
        const clock = sdkClock()
        const { server, client } = await start(mode, {
            gateway: {
                e2eeCapable: true,
                mobile: true,
                latitude: "51.5074",
                longitude: -0.1278,
                presence: { status: "idle", afk: true, mobile: true },
            },
        })
        await settle(client.connect())

        const identify = server.commandsWithOp(Opcode.identify)[0]?.d as Record<string, unknown>
        expect(identify.properties).toMatchObject({
            browser: "Fluxerly.js",
            device: "Fluxerly.js",
            e2ee_capable: true,
            mobile: true,
            latitude: "51.5074",
            longitude: -0.1278,
        })
        expect(identify.presence).toEqual({
            status: "idle",
            afk: true,
            mobile: true,
        })

        await vi.waitFor(() => expect(server.commandsWithOp(Opcode.presenceUpdate).length).toBeGreaterThanOrEqual(1))
        await settle(client.presence.set({ status: "dnd", afk: false, mobile: true }))
        await clock.advance(5_000)
        await vi.waitFor(() =>
            expect(server.commandsWithOp(Opcode.presenceUpdate).at(-1)?.d).toEqual({
                status: "dnd",
                afk: false,
                mobile: true,
            }),
        )

        // Invalid gateway properties fail client creation with ConfigurationError
        if (mode === "default") {
            expect(() => createDefaultClient({ token, gateway: { latitude: 10 } })).toThrow(ConfigurationError)
            expect(() => createDefaultClient({ token, gateway: { latitude: 95, longitude: 0 } })).toThrow(
                ConfigurationError,
            )
        } else {
            const scope = Scope.makeUnsafe()
            onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)))
            const exit = await Effect.runPromiseExit(
                createNativeClient({ token, gateway: { latitude: 10 } }).pipe(Scope.provide(scope)),
            )
            expect(Exit.isFailure(exit)).toBe(true)
            if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBeInstanceOf(ConfigurationError)
        }
    })
})

describeBothApis("Phase 2: READY metadata, private_channels seeding, getSessionId and RATE_LIMITED", (mode) => {
    test("seeds DM cache from READY.private_channels, emits shardReady and exposes getReadyInfo/getSessionId without leaking sessionId into diagnostics", async () => {
        const readyEvents: ShardReadyEvent[] = []
        let cachedDuringReady: unknown

        const { client } = await start(
            mode,
            { cache: { directMessages: true } },
            {
                autoReady: false,
                onCommand: (command, socket) => {
                    if (command.op !== Opcode.identify) return
                    socket.send(
                        JSON.stringify({
                            op: Opcode.dispatch,
                            s: 1,
                            t: "READY",
                            d: {
                                v: 1,
                                session_id: "secret-session-id-42",
                                user: { id: "50", username: "botuser", discriminator: "0001", bot: true },
                                guilds: [
                                    { id: "100", unavailable: true },
                                    { id: "101", unavailable: true },
                                ],
                                rtc_regions: [{ id: "eu-west", name: "EU West", emoji: "🇪🇺" }],
                                country_code: "DE",
                                geoip_country_code: "NL",
                                latitude: "52.52",
                                longitude: "13.405",
                                stage_channels: true,
                                stage_channels_everyone: true,
                                private_channels: [
                                    {
                                        id: "900",
                                        type: 1,
                                        recipients: [fixtures.user({ id: "30", username: "friend" })],
                                    },
                                ],
                            },
                        }),
                    )
                },
            },
            (c) => {
                listen(mode, c, "shardReady", (event) => {
                    readyEvents.push(event)
                    if (mode === "default") cachedDuringReady = (c as Client).directMessages.get("900")
                })
            },
        )

        expect(await readLocal(mode, () => client.gateway.getReadyInfo())).toBeUndefined()
        expect(await readLocal(mode, () => client.gateway.getSessionId())).toBeUndefined()

        await settle(client.connect())
        await vi.waitFor(() => expect(readyEvents).toHaveLength(1))

        if (mode === "default") expect(cachedDuringReady).toMatchObject({ id: "900", type: "dm" })
        expect(await readLocal(mode, () => client.directMessages.get("900"))).toMatchObject({ id: "900", type: "dm" })

        const info = await readLocal(mode, () => client.gateway.getReadyInfo())
        expect(info).toMatchObject({
            shardId: 0,
            version: 1,
            guildCount: 2,
            countryCode: "DE",
            geoipCountryCode: "NL",
            latitude: "52.52",
            longitude: "13.405",
            stageChannels: true,
            stageChannelsEveryone: true,
            rtcRegions: [{ id: "eu-west", name: "EU West", emoji: "🇪🇺" }],
        })
        expect("sessionId" in (info ?? {})).toBe(false)
        expect("privateChannels" in (info ?? {})).toBe(false)
        expect(readyEvents[0]?.privateChannels).toHaveLength(1)

        expect(await readLocal(mode, () => client.gateway.getSessionId())).toBe("secret-session-id-42")
        // Verify sessionId stays strictly out of ShardState and ClientDiagnostics
        const diagnosticsJson = JSON.stringify({ shards: client.shards, diagnostics: client.diagnostics() })
        expect(diagnosticsJson).not.toContain("secret-session-id-42")

        // Invalid shardId throws (default) or dies (native) with ConfigurationError
        const badShard = await expectLocalConfigError(mode, () => client.gateway.getReadyInfo(-1))
        expect(badShard.field).toBe("shardId")
        const badSessionShard = await expectLocalConfigError(mode, () => client.gateway.getSessionId(1.5))
        expect(badSessionShard.field).toBe("shardId")

        // Closed client returns undefined
        await settle(client.shutdown())
        expect(await readLocal(mode, () => client.gateway.getReadyInfo())).toBeUndefined()
        expect(await readLocal(mode, () => client.gateway.getSessionId())).toBeUndefined()
    })

    test.each([
        {
            label: "both flags true",
            wire: { stage_channels: true, stage_channels_everyone: true },
            expected: { stageChannels: true, stageChannelsEveryone: true },
        },
        {
            label: "instance enabled and everyone false",
            wire: { stage_channels: true, stage_channels_everyone: false },
            expected: { stageChannels: true, stageChannelsEveryone: false },
        },
        {
            label: "instance enabled and everyone omitted",
            wire: { stage_channels: true },
            expected: { stageChannels: true, stageChannelsEveryone: false },
        },
        {
            label: "both flags omitted",
            wire: {},
            expected: { stageChannels: false, stageChannelsEveryone: false },
        },
        {
            label: "every stage voice state granted",
            wire: { stage_channels: true, stage_channels_everyone: true, stage_voice_states: true },
            expected: { stageChannels: true, stageChannelsEveryone: true, stageVoiceStates: true },
        },
        {
            label: "stage_channels false clamps stage_channels_everyone true to false",
            wire: { stage_channels: false, stage_channels_everyone: true },
            expected: { stageChannels: false, stageChannelsEveryone: false },
        },
    ])("decodes READY stageChannelsEveryone accurately when $label", async ({ wire, expected }) => {
        const readyEvents: ShardReadyEvent[] = []
        const { client } = await start(
            mode,
            {},
            {
                autoReady: false,
                onCommand: (command, socket) => {
                    if (command.op !== Opcode.identify) return
                    socket.send(
                        JSON.stringify({
                            op: Opcode.dispatch,
                            s: 1,
                            t: "READY",
                            d: {
                                v: 1,
                                session_id: "stage-flags-session",
                                user: { id: "50", username: "botuser", discriminator: "0001", bot: true },
                                guilds: [],
                                ...wire,
                            },
                        }),
                    )
                },
            },
            (c) => {
                listen(mode, c, "shardReady", (event) => {
                    readyEvents.push(event)
                })
            },
        )

        await settle(client.connect())
        await vi.waitFor(() => expect(readyEvents).toHaveLength(1))

        expect(readyEvents[0]).toMatchObject(expected)
        expect(await readLocal(mode, () => client.gateway.getReadyInfo())).toMatchObject(expected)
        await settle(client.shutdown())
    })

    test("emits rateLimited for both pre-READY opcode 2 and post-READY opcode 8 dispatches", async () => {
        const events: GatewayRateLimited[] = []
        let attempts = 0
        const { server, client } = await start(
            mode,
            { connection: { recovery: { minDelayMs: 100 } } },
            {
                autoReady: false,
                onCommand: (command, socket) => {
                    if (command.op !== Opcode.identify) return
                    attempts += 1
                    if (attempts === 1) {
                        socket.send(
                            JSON.stringify({
                                op: Opcode.dispatch,
                                t: "RATE_LIMITED",
                                d: { opcode: 2, retry_after: 0.05, meta: {} },
                            }),
                        )
                        socket.close(4008, "Identify limited")
                        return
                    }
                    socket.send(
                        JSON.stringify({
                            op: Opcode.dispatch,
                            s: 1,
                            t: "READY",
                            d: { session_id: "sess-after-limit", user: { id: "50", username: "bot" } },
                        }),
                    )
                },
            },
            (c) => {
                listen(mode, c, "rateLimited", (event) => events.push(event))
            },
        )

        await settle(client.connect())
        await vi.waitFor(() => expect(events).toHaveLength(1))
        expect(events[0]).toEqual({
            shardId: 0,
            opcode: 2,
            retryAfterMs: 50,
            meta: {},
        })

        // Post-READY op-8 RATE_LIMITED also emits rateLimited with guildId, nonce and frozen meta
        server.dispatch("RATE_LIMITED", {
            opcode: 8,
            retry_after: 2.5,
            meta: { guild_id: "100", nonce: "chunk-nonce-1", extra: { nested: true } },
        })
        await vi.waitFor(() => expect(events).toHaveLength(2))
        expect(events[1]).toEqual({
            shardId: 0,
            opcode: 8,
            retryAfterMs: 2_500,
            guildId: "100",
            nonce: "chunk-nonce-1",
            meta: { guild_id: "100", nonce: "chunk-nonce-1", extra: { nested: true } },
        })
        expect(Object.isFrozen(events[1]?.meta)).toBe(true)
        expect(Object.isFrozen(events[1]?.meta.extra)).toBe(true)
    })
})
