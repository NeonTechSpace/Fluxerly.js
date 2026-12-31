import { Cause, Deferred, Effect, Exit, Scope } from "effect"
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest"
import {
    CancelledError,
    ClientClosedError,
    ConfigurationError,
    SdkDefect,
    VoiceError,
    describeError,
    errors,
    snowflakes,
    type Client,
    type EventName,
    type GatewayErrorEvent,
    type VoiceServerUpdate,
    type VoiceSignal,
} from "../../../src/index.js"
import type { Client as NativeClient } from "../../../src/effect.js"
import { decodeVoiceServerUpdate, decodeVoiceSignal } from "../../../src/internal/decode/voice.js"
import { maskPayload, maskText, maskValue } from "../../../src/internal/masking.js"
import { Opcode } from "../../../src/internal/protocol/gateway.js"
import { createTestClient } from "../../../src/testing.js"
import { describeBothApis, setup, type FixtureClientOptions, type Mode } from "../../support/both-apis.js"
import { sdkClock } from "../../support/client-clock.js"
import { startGatewayServer, type GatewayServer } from "../../support/gateway-server.js"
import { stubFetchWithHostedDiscovery } from "../../support/hosted-discovery.js"
import { captureLogs } from "../../support/log-capture.js"
import { expectErr, settle } from "../../support/settle.js"

vi.mock("ws", (original) => import("../../support/ws-redirect.js").then((ws) => ws.redirectWebSocket(original)))
afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

type AnyClient = Client | NativeClient

function guildForShard(targetShard: number, totalShards: number): string {
    // Snowflakes shift timestamp by 22 bits before modulo totalShards
    for (let index = 1n; index <= 64n; index++) {
        const id = String(index << 22n)
        if (snowflakes.shardFor(id, totalShards) === targetShard) return id
    }
    throw new Error(`No guild ID found for shard ${targetShard}/${totalShards}`)
}

async function connected(
    mode: Mode,
    options: FixtureClientOptions = {},
    serverOptions: Parameters<typeof startGatewayServer>[0] = {},
    beforeConnect?: (client: AnyClient) => void,
) {
    const server = await startGatewayServer(serverOptions)
    stubFetchWithHostedDiscovery(async () => Response.json({}))
    const client = (await setup(mode, options)) as AnyClient
    beforeConnect?.(client)
    await settle((client as Client).connect())
    return { server, client }
}

function subscribe<K extends EventName>(mode: Mode, client: AnyClient, event: K, received: unknown[]): void {
    if (mode === "default") {
        ;(client as Client).on(event, (payload) => {
            received.push(payload)
        })
        return
    }
    const scope = Scope.makeUnsafe()
    onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)))
    Effect.runSync(
        (client as NativeClient)
            .on(event, (payload) =>
                Effect.sync(() => {
                    received.push(payload)
                }),
            )
            .pipe(Scope.provide(scope)),
    )
}

function identifies(server: GatewayServer): Record<string, unknown>[] {
    return server.commandsWithOp(Opcode.identify).map((command) => command.d as Record<string, unknown>)
}

describeBothApis("client.voice signaling", (mode) => {
    test("join, updateState and leave send exact opcode 4 payloads with trimmed IDs and do not log gateway.commandSent", async () => {
        const logs = captureLogs()
        const { server, client } = await connected(mode, {
            logging: { ...logs.logging, level: "trace" },
        })
        const guildId = "1189375284394692608"
        const channelId = "1189375284394692610"
        const nextChannelId = "1189375284394692611"

        await settle((client as Client).voice.join({ guildId: ` ${guildId} `, channelId: ` ${channelId} ` }))
        await settle(
            (client as Client).voice.join({
                guildId,
                channelId,
                selfMute: true,
                selfDeaf: true,
                selfVideo: true,
                selfStream: false,
            }),
        )
        await settle(
            (client as Client).voice.updateState({
                guildId,
                channelId: nextChannelId,
                connectionId: "conn-42",
                selfMute: true,
                selfVideo: false,
                selfStream: true,
            }),
        )
        await settle(
            (client as Client).voice.updateState({
                guildId,
                channelId: null,
                connectionId: "conn-42",
            }),
        )
        await settle((client as Client).voice.leave(` ${guildId} `))

        await vi.waitFor(() => expect(server.commandsWithOp(Opcode.voiceStateUpdate)).toHaveLength(5))
        expect(server.commandsWithOp(Opcode.voiceStateUpdate).map((command) => command.d)).toEqual([
            {
                guild_id: guildId,
                channel_id: channelId,
                self_mute: false,
                self_deaf: false,
            },
            {
                guild_id: guildId,
                channel_id: channelId,
                self_mute: true,
                self_deaf: true,
                self_video: true,
                self_stream: false,
            },
            {
                guild_id: guildId,
                channel_id: nextChannelId,
                connection_id: "conn-42",
                self_mute: true,
                self_deaf: false,
                self_video: false,
                self_stream: true,
            },
            {
                guild_id: guildId,
                channel_id: null,
                connection_id: "conn-42",
                self_mute: false,
                self_deaf: false,
            },
            {
                guild_id: guildId,
                channel_id: null,
                self_mute: false,
                self_deaf: false,
            },
        ])
        expect(logs.withCode("gateway.commandSent")).toEqual([])
        expect(
            logs.withCode("gateway.send").filter((record) => record.fields?.opcode === Opcode.voiceStateUpdate),
        ).toHaveLength(5)
    })

    test("routes commands to the guild's owning shard and rejects unowned communities locally", async () => {
        const guildOnShard0 = guildForShard(0, 2)
        const guildOnShard1 = guildForShard(1, 2)
        const channelId = "1189375284394692610"

        // Multi-shard client owning both shards: routes each guild to its owning shard connection
        const { server: bothServer, client: bothClient } = await connected(
            mode,
            { sharding: { totalShards: 2, shardIds: [0, 1] } },
            { ready: (identify) => ({ shard: identify.d.shard }) },
        )
        const shardByConnection = new Map<number, number>()
        for (const identify of bothServer.commandsWithOp(Opcode.identify))
            shardByConnection.set(identify.connection, (identify.d.shard as [number, number])[0])

        await settle((bothClient as Client).voice.join({ guildId: guildOnShard0, channelId }))
        await settle((bothClient as Client).voice.join({ guildId: guildOnShard1, channelId }))
        await settle((bothClient as Client).voice.leave(guildOnShard1))

        await vi.waitFor(() => expect(bothServer.commandsWithOp(Opcode.voiceStateUpdate)).toHaveLength(3))
        const routed = bothServer.commandsWithOp(Opcode.voiceStateUpdate).map((command) => ({
            shard: shardByConnection.get(command.connection),
            guildId: command.d.guild_id,
            channelId: command.d.channel_id,
        }))
        expect(routed).toEqual([
            { shard: 0, guildId: guildOnShard0, channelId },
            { shard: 1, guildId: guildOnShard1, channelId },
            { shard: 1, guildId: guildOnShard1, channelId: null },
        ])

        // Partial-shard client owning only shard 1: rejects shard 0 guild without sending
        const { server: partialServer, client: partialClient } = await connected(
            mode,
            { sharding: { totalShards: 2, shardIds: [1] } },
            { ready: (identify) => ({ shard: identify.d.shard }) },
        )
        const before = partialServer.commandsWithOp(Opcode.voiceStateUpdate).length
        const joinErr = await expectErr((partialClient as Client).voice.join({ guildId: guildOnShard0, channelId }))
        expect(joinErr).toBeInstanceOf(VoiceError)
        expect(joinErr).toMatchObject({
            _tag: "VoiceError",
            operation: "voice.join",
            reason: "notOwned",
            code: "voice.notOwned",
            guildId: guildOnShard0,
            shardId: 0,
        })
        const leaveErr = await expectErr((partialClient as Client).voice.leave(guildOnShard0))
        expect(leaveErr).toMatchObject({ operation: "voice.leave", reason: "notOwned", shardId: 0 })
        const updateErr = await expectErr(
            (partialClient as Client).voice.updateState({ guildId: guildOnShard0, channelId: null }),
        )
        expect(updateErr).toMatchObject({ operation: "voice.updateState", reason: "notOwned", shardId: 0 })
        expect(partialServer.commandsWithOp(Opcode.voiceStateUpdate)).toHaveLength(before)
    })

    test("validates inputs, unknown keys, single-read getters and throwing getters without sending", async () => {
        const { server, client } = await connected(mode)
        const guildId = "1189375284394692608"
        const channelId = "1189375284394692610"
        const before = server.commandsWithOp(Opcode.voiceStateUpdate).length

        // Invalid join inputs
        const invalidJoins: readonly { readonly input: unknown; readonly path: string }[] = [
            { input: null, path: "input" },
            { input: { guildId: 123, channelId }, path: "guildId" },
            { input: { guildId: "0", channelId }, path: "guildId" },
            { input: { guildId: "9223372036854775808", channelId }, path: "guildId" },
            { input: { guildId, channelId: null }, path: "channelId" },
            { input: { guildId, channelId: "01" }, path: "channelId" },
            { input: { guildId, channelId, selfMute: "true" }, path: "selfMute" },
            { input: { guildId, channelId, selfDeaf: 1 }, path: "selfDeaf" },
            { input: { guildId, channelId, selfVideo: 0 }, path: "selfVideo" },
            { input: { guildId, channelId, selfStream: "no" }, path: "selfStream" },
            { input: { guildId, channelId, preferredRegion: "us" }, path: "input" },
        ]
        for (const { input, path } of invalidJoins) {
            const error = await expectErr((client as Client).voice.join(input as never))
            expect(error).toBeInstanceOf(VoiceError)
            expect(error).toMatchObject({
                operation: "voice.join",
                reason: "input",
                code: "voice.input",
                inputValidation: expect.objectContaining({ path }),
            })
        }

        // Invalid leave inputs
        for (const badGuild of ["", "0", "01", "-5", "9223372036854775808", 42]) {
            const error = await expectErr((client as Client).voice.leave(badGuild as never))
            expect(error).toMatchObject({
                operation: "voice.leave",
                reason: "input",
                inputValidation: expect.objectContaining({ path: "guildId" }),
            })
        }

        // Invalid updateState inputs
        const invalidUpdates: readonly { readonly input: unknown; readonly path: string }[] = [
            { input: "bad", path: "input" },
            { input: { guildId }, path: "channelId" },
            { input: { guildId, channelId: "0" }, path: "channelId" },
            { input: { guildId, channelId, connectionId: "" }, path: "connectionId" },
            { input: { guildId, channelId, connectionId: "   " }, path: "connectionId" },
            { input: { guildId, channelId, connectionId: 123 }, path: "connectionId" },
            { input: { guildId, channelId, connectionId: "x".repeat(65) }, path: "connectionId" },
            { input: { guildId, channelId, connectionId: "bad\uD800" }, path: "connectionId" },
            { input: { guildId, channelId, extraKey: true }, path: "input" },
        ]
        for (const { input, path } of invalidUpdates) {
            const error = await expectErr((client as Client).voice.updateState(input as never))
            expect(error).toMatchObject({
                operation: "voice.updateState",
                reason: "input",
                inputValidation: expect.objectContaining({ path }),
            })
        }
        expect(server.commandsWithOp(Opcode.voiceStateUpdate)).toHaveLength(before)

        // Single-read getters: validated values are the exact ones sent on the wire
        let guildReads = 0
        let channelReads = 0
        let muteReads = 0
        const singleReadInput = {
            get guildId() {
                return ++guildReads === 1 ? guildId : "999999999999999999"
            },
            get channelId() {
                return ++channelReads === 1 ? channelId : "888888888888888888"
            },
            get selfMute() {
                return ++muteReads === 1 ? true : false
            },
        }
        await settle((client as Client).voice.join(singleReadInput))
        expect({ guildReads, channelReads, muteReads }).toEqual({ guildReads: 1, channelReads: 1, muteReads: 1 })
        await vi.waitFor(() => expect(server.commandsWithOp(Opcode.voiceStateUpdate)).toHaveLength(before + 1))
        expect(server.commandsWithOp(Opcode.voiceStateUpdate).at(-1)!.d).toEqual({
            guild_id: guildId,
            channel_id: channelId,
            self_mute: true,
            self_deaf: false,
        })

        // Throwing getter surfaces as application defect
        const boom = new Error("getter exploded")
        const throwingInput = {
            get guildId(): string {
                throw boom
            },
            channelId,
        }
        if (mode === "default") {
            await expect((client as Client).voice.join(throwingInput)).rejects.toSatisfy(
                (error: unknown) =>
                    error instanceof SdkDefect && error.code === "application.defect" && error.cause === boom,
            )
        } else {
            const exit = await Effect.runPromiseExit((client as NativeClient).voice.join(throwingInput))
            expect(Exit.isFailure(exit)).toBe(true)
            if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBe(boom)
        }
    })

    test("fails with notReady when disconnected or recovering, and ClientClosedError after shutdown", async () => {
        const clock = sdkClock()
        stubFetchWithHostedDiscovery(async () => Response.json({}))
        const guildId = "1189375284394692608"
        const channelId = "1189375284394692610"

        // Before connect (explicit single shard)
        const disconnected = (await setup(mode)) as AnyClient
        const beforeConnectErr = await expectErr((disconnected as Client).voice.join({ guildId, channelId }))
        expect(beforeConnectErr).toMatchObject({
            _tag: "VoiceError",
            operation: "voice.join",
            reason: "notReady",
            guildId,
            shardId: 0,
        })

        // Before connect (automatic sharding has no shard plan yet)
        const autoClient = (await setup(mode, { sharding: "auto" })) as AnyClient
        const autoErr = await expectErr((autoClient as Client).voice.leave(guildId))
        expect(autoErr).toMatchObject({
            _tag: "VoiceError",
            operation: "voice.leave",
            reason: "notReady",
            guildId,
            shardId: null,
        })

        // Recovering shard fails with notReady, then succeeds after recovery
        const { server, client } = await connected(mode, {
            connection: { recovery: { minDelayMs: 1_000, maxDelayMs: 1_000 } },
        })
        server.closeCurrent(4000)
        await vi.waitFor(() => expect(client.state).toBe("Recovering"))
        const recoveringErr = await expectErr((client as Client).voice.join({ guildId, channelId }))
        expect(recoveringErr).toMatchObject({
            _tag: "VoiceError",
            operation: "voice.join",
            reason: "notReady",
            guildId,
            shardId: 0,
        })
        await clock.waiting(500)
        await clock.advance(500)
        await vi.waitFor(() => expect(client.state).toBe("Connected"))
        await settle((client as Client).voice.join({ guildId, channelId }))
        await vi.waitFor(() => expect(server.commandsWithOp(Opcode.voiceStateUpdate)).toHaveLength(1))

        // Closed client fails with ClientClosedError
        await settle((client as Client).shutdown())
        expect(await expectErr((client as Client).voice.join({ guildId, channelId }))).toBeInstanceOf(ClientClosedError)
        expect(await expectErr((client as Client).voice.leave(guildId))).toBeInstanceOf(ClientClosedError)
        expect(await expectErr((client as Client).voice.updateState({ guildId, channelId: null }))).toBeInstanceOf(
            ClientClosedError,
        )
    })

    test("delivers frozen voiceServerUpdate (SFU and P2P) and voiceSignal events and rejects malformed bodies without clearing caches", async () => {
        const logs = captureLogs()
        const grants: VoiceServerUpdate[] = []
        const signals: VoiceSignal[] = []
        const { server, client } = await connected(
            mode,
            { logging: logs.logging, cache: { guilds: true } },
            {},
            (c) => {
                subscribe(mode, c, "voiceServerUpdate", grants)
                subscribe(mode, c, "voiceSignal", signals)
            },
        )
        const guildId = "1189375284394692608"
        const channelId = "1189375284394692610"
        const userId = "1189375284394692700"

        // Seed guild cache to verify malformed voice dispatches never clear unrelated caches
        server.dispatch("GUILD_CREATE", {
            id: guildId,
            properties: {
                id: guildId,
                name: "Voice Guild",
                icon: null,
                banner: null,
                splash: null,
                embed_splash: null,
                splash_card_alignment: 0,
                vanity_url_code: null,
                owner_id: userId,
                system_channel_id: null,
                system_channel_flags: 0,
                rules_channel_id: null,
                afk_channel_id: null,
                afk_timeout: 300,
                features: [],
                verification_level: 0,
                mfa_level: 0,
                nsfw_level: 0,
                nsfw: false,
                content_warning_level: 0,
                content_warning_text: null,
                explicit_content_filter: 0,
                default_message_notifications: 0,
                disabled_operations: 0,
            },
            roles: [],
            channels: [],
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
        await vi.waitFor(async () => {
            const cached =
                mode === "default"
                    ? (client as Client).guilds.get(guildId)
                    : await Effect.runPromise((client as NativeClient).guilds.get(guildId))
            expect(cached?.name).toBe("Voice Guild")
        })

        // Server-relayed SFU grant with e2ee_key
        server.dispatch("VOICE_SERVER_UPDATE", {
            connection_id: "conn-sfu",
            channel_id: channelId,
            guild_id: guildId,
            endpoint: "wss://voice.example.test",
            token: "fixture-only-voice-token",
            e2ee_key: "fixture-only-e2ee-key",
        })
        // Peer-to-peer grant for a call (omitted guild_id) with ice_servers and e2ee_key
        server.dispatch("VOICE_SERVER_UPDATE", {
            connection_id: "conn-p2p",
            channel_id: channelId,
            p2p: true,
            ice_servers: [
                {
                    urls: ["stun:stun.example.test:3478"],
                    username: "ice-user",
                    credential: "fixture-only-ice-credential",
                },
            ],
            e2ee_key: "fixture-only-p2p-key",
        })
        // Grant for the new voice system, and the notice that its server is gone
        server.dispatch("VOICE_SERVER_UPDATE", {
            connection_id: "conn-new",
            channel_id: channelId,
            guild_id: guildId,
            endpoint: "wss://voice-1.example.test",
            token: "fixture-only-new-token",
            fluxer_voice: true,
            region_id: "eu-central",
            media_transport: { v: 1, candidates: [{ port: 443 }] },
        })
        server.dispatch("VOICE_SERVER_UPDATE", {
            connection_id: "conn-new",
            channel_id: channelId,
            guild_id: guildId,
            endpoint: null,
            token: "",
            fluxer_voice: true,
        })
        // Peer-to-peer signal with nested data
        server.dispatch("VOICE_SIGNAL", {
            guild_id: guildId,
            channel_id: channelId,
            from: "conn-peer-1",
            user_id: userId,
            data: { type: "offer", sdp: "v=0", nested: { candidates: ["a=candidate:1"] } },
        })
        // Call-scoped signal (omitted guild_id)
        server.dispatch("VOICE_SIGNAL", {
            channel_id: channelId,
            from: "conn-peer-2",
            user_id: userId,
            data: { type: "answer", sdp: "v=0" },
        })
        // Malformed voice dispatches must be skipped cleanly without clearing cached guilds
        server.dispatch("VOICE_SERVER_UPDATE", { connection_id: "", channel_id: channelId })
        // An empty token belongs only to the notice of the new system
        server.dispatch("VOICE_SERVER_UPDATE", { connection_id: "conn-sfu", channel_id: channelId, token: "" })
        server.dispatch("VOICE_SERVER_UPDATE", {
            connection_id: "conn-new",
            channel_id: channelId,
            fluxer_voice: true,
            media_transport: "quic",
        })
        server.dispatch("VOICE_SIGNAL", {
            channel_id: channelId,
            from: "conn-peer-1",
            user_id: userId,
            data: "not-obj",
        })

        await vi.waitFor(() => {
            expect(grants).toHaveLength(4)
            expect(signals).toHaveLength(2)
            expect(logs.withCode("gateway.dispatchRejected")).toHaveLength(4)
        })

        expect(grants[0]).toEqual({
            connectionId: "conn-sfu",
            channelId,
            guildId,
            endpoint: "wss://voice.example.test",
            token: "fixture-only-voice-token",
            p2p: false,
            iceServers: [],
            e2eeKey: "fixture-only-e2ee-key",
            room: null,
            shard: null,
            fluxerVoice: false,
            regionId: null,
            mediaTransport: null,
        })
        expect(Object.isFrozen(grants[0])).toBe(true)
        expect(Object.isFrozen(grants[0]!.iceServers)).toBe(true)

        expect(grants[1]).toEqual({
            connectionId: "conn-p2p",
            channelId,
            guildId: null,
            endpoint: null,
            token: null,
            p2p: true,
            iceServers: [
                {
                    urls: ["stun:stun.example.test:3478"],
                    username: "ice-user",
                    credential: "fixture-only-ice-credential",
                },
            ],
            e2eeKey: "fixture-only-p2p-key",
            room: null,
            shard: null,
            fluxerVoice: false,
            regionId: null,
            mediaTransport: null,
        })
        expect(Object.isFrozen(grants[1])).toBe(true)
        expect(Object.isFrozen(grants[1]!.iceServers[0])).toBe(true)
        expect(Object.isFrozen(grants[1]!.iceServers[0]!.urls)).toBe(true)

        expect(grants[2]).toMatchObject({
            endpoint: "wss://voice-1.example.test",
            token: "fixture-only-new-token",
            fluxerVoice: true,
            regionId: "eu-central",
            mediaTransport: { v: 1, candidates: [{ port: 443 }] },
        })
        expect(Object.isFrozen((grants[2]!.mediaTransport!.candidates as unknown[])[0])).toBe(true)
        expect(grants[3]).toMatchObject({ connectionId: "conn-new", endpoint: null, token: null, fluxerVoice: true })

        expect(signals[0]).toEqual({
            guildId,
            channelId,
            from: "conn-peer-1",
            userId,
            data: { type: "offer", sdp: "v=0", nested: { candidates: ["a=candidate:1"] } },
        })
        expect(Object.isFrozen(signals[0])).toBe(true)
        expect(Object.isFrozen(signals[0]!.data)).toBe(true)
        expect(Object.isFrozen((signals[0]!.data.nested as { candidates: string[] }).candidates)).toBe(true)
        expect(signals[1]).toEqual({
            guildId: null,
            channelId,
            from: "conn-peer-2",
            userId,
            data: { type: "answer", sdp: "v=0" },
        })

        // Guild cache stayed intact after malformed voice dispatches
        const cached =
            mode === "default"
                ? (client as Client).guilds.get(guildId)
                : await Effect.runPromise((client as NativeClient).guilds.get(guildId))
        expect(cached?.name).toBe("Voice Guild")
    })

    test("gateway.ignoredEvents auto keeps VOICE_SERVER_UPDATE and suppresses VOICE_SIGNAL until subscribed while staying active", async () => {
        const clock = sdkClock()
        const { server, client } = await connected(
            mode,
            {
                gateway: { ignoredEvents: "auto" },
                connection: { recovery: { minDelayMs: 100 } },
            },
            {},
            (c) => subscribe(mode, c, "messageCreate", []),
        )
        const firstIgnored = identifies(server)[0]!.ignored_events as string[]
        expect(firstIgnored).not.toContain("VOICE_SERVER_UPDATE")
        expect(firstIgnored).toContain("VOICE_SIGNAL")
        expect(firstIgnored).toContain("TYPING_START")

        // Subscribe to voiceSignal: VOICE_SIGNAL leaves ignored_events while unrelated events remain suppressed
        subscribe(mode, client, "voiceSignal", [])
        server.send({ op: Opcode.invalidSession, d: false }, server.sockets.at(-1))
        await clock.waiting(50)
        await clock.advance(50)
        await vi.waitFor(() => expect(identifies(server)).toHaveLength(2))
        const secondIgnored = identifies(server)[1]!.ignored_events as string[]
        expect(secondIgnored).not.toContain("VOICE_SERVER_UPDATE")
        expect(secondIgnored).not.toContain("VOICE_SIGNAL")
        expect(secondIgnored).toContain("TYPING_START")
    })

    test("gateway.ignoredEvents auto delivers post-connect voiceServerUpdate waits without a pre-connect listener", async () => {
        const guildId = "1189375284394692608"
        const channelId = "1189375284394692610"
        const { server, client } = await connected(
            mode,
            { gateway: { ignoredEvents: "auto" } },
            {
                onCommand: ({ op, d }) => {
                    if (op === Opcode.voiceStateUpdate && d.channel_id === channelId) {
                        server.dispatch("VOICE_SERVER_UPDATE", {
                            connection_id: "conn-post-connect",
                            channel_id: channelId,
                            guild_id: guildId,
                            endpoint: "wss://voice.example.test",
                            token: "fixture-only-voice-token",
                        })
                    }
                },
            },
            (c) => subscribe(mode, c, "messageCreate", []),
        )
        expect(identifies(server)[0]!.ignored_events).not.toContain("VOICE_SERVER_UPDATE")

        if (mode === "default") {
            const defaultClient = client as Client
            const controller = new AbortController()
            const grant = defaultClient.waitFor("voiceServerUpdate", {
                filter: (update) => update.guildId === guildId && update.channelId === channelId,
                timeoutMs: 10_000,
                signal: controller.signal,
            })
            const refusal = defaultClient.waitFor("gatewayError", {
                timeoutMs: 10_000,
                signal: controller.signal,
            })
            try {
                const joined = await defaultClient.voice.join({ guildId, channelId, selfDeaf: true })
                expect(joined.isOk()).toBe(true)
                const outcome = await Promise.race([
                    Promise.resolve(grant).then((result) => ({ kind: "grant" as const, result })),
                    Promise.resolve(refusal).then((result) => ({ kind: "refusal" as const, result })),
                ])
                expect(outcome.kind).toBe("grant")
                if (outcome.kind === "grant") {
                    expect(outcome.result.isOk()).toBe(true)
                    if (outcome.result.isOk())
                        expect(outcome.result.value).toMatchObject({
                            connectionId: "conn-post-connect",
                            guildId,
                            channelId,
                        })
                }
            } finally {
                controller.abort()
            }
            return
        }

        const nativeClient = client as NativeClient
        const outcome = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const settled = yield* Deferred.make<
                        | { readonly kind: "grant"; readonly grant: VoiceServerUpdate }
                        | { readonly kind: "refusal"; readonly refusal: GatewayErrorEvent }
                    >()
                    yield* nativeClient.on("voiceServerUpdate", (grant) =>
                        grant.guildId === guildId && grant.channelId === channelId
                            ? Deferred.succeed(settled, { kind: "grant", grant })
                            : Effect.void,
                    )
                    yield* nativeClient.on("gatewayError", (refusal) =>
                        Deferred.succeed(settled, { kind: "refusal", refusal }),
                    )
                    yield* nativeClient.voice.join({ guildId, channelId, selfDeaf: true })
                    return yield* Deferred.await(settled).pipe(Effect.timeout(10_000))
                }),
            ),
        )
        expect(outcome.kind).toBe("grant")
        if (outcome.kind === "grant")
            expect(outcome.grant).toMatchObject({
                connectionId: "conn-post-connect",
                guildId,
                channelId,
            })
    })

    test("voice join refusal resolves immediately without waiting for timeout and aborts/closes both listeners", async () => {
        const guildId = "1189375284394692608"
        const channelId = "1189375284394692610"
        const { client } = await connected(
            mode,
            { gateway: { ignoredEvents: "auto" } },
            {
                onCommand: ({ op, d }, socket) => {
                    if (op === Opcode.voiceStateUpdate && d.channel_id === channelId)
                        socket.send(
                            JSON.stringify({
                                op: Opcode.gatewayError,
                                d: { code: "VOICE_PERMISSION_DENIED", message: "Missing voice permission" },
                            }),
                        )
                },
            },
        )

        if (mode === "default") {
            const defaultClient = client as Client
            // Refused join resolves through gatewayError instead of hanging until timeoutMs
            const refusalController = new AbortController()
            const grant = defaultClient.waitFor("voiceServerUpdate", {
                filter: (update) => update.guildId === guildId && update.channelId === channelId,
                timeoutMs: 10_000,
                signal: refusalController.signal,
            })
            const refusal = defaultClient.waitFor("gatewayError", {
                timeoutMs: 10_000,
                signal: refusalController.signal,
            })
            try {
                const joined = await defaultClient.voice.join({ guildId, channelId, selfDeaf: true })
                expect(joined.isOk()).toBe(true)
                const outcome = await Promise.race([
                    Promise.resolve(grant).then((result) => ({ kind: "grant" as const, result })),
                    Promise.resolve(refusal).then((result) => ({ kind: "refusal" as const, result })),
                ])
                expect(outcome.kind).toBe("refusal")
                if (outcome.kind === "refusal") {
                    expect(outcome.result.isOk()).toBe(true)
                    if (outcome.result.isOk()) expect(outcome.result.value.d.code).toBe("VOICE_PERMISSION_DENIED")
                }
            } finally {
                refusalController.abort()
            }
            // Aborting on join error cancels both waits cleanly without leaking open sources
            const failedController = new AbortController()
            const leakedGrant = defaultClient.waitFor("voiceServerUpdate", {
                timeoutMs: 10_000,
                signal: failedController.signal,
            })
            const leakedRefusal = defaultClient.waitFor("gatewayError", {
                timeoutMs: 10_000,
                signal: failedController.signal,
            })
            try {
                const badJoin = await defaultClient.voice.join({ guildId: "0", channelId, selfDeaf: true })
                expect(badJoin.isErr()).toBe(true)
            } finally {
                failedController.abort()
            }
            expect((await leakedGrant).isErr()).toBe(true)
            expect((await leakedRefusal).isErr()).toBe(true)
            await vi.waitFor(() => expect(defaultClient.diagnostics().events.subscriptions).toBe(0))
            return
        }

        const nativeClient = client as NativeClient
        const outcome = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const settled = yield* Deferred.make<
                        | { readonly kind: "grant"; readonly grant: VoiceServerUpdate }
                        | { readonly kind: "refusal"; readonly refusal: GatewayErrorEvent }
                    >()
                    yield* nativeClient.on("voiceServerUpdate", (grant) =>
                        grant.guildId === guildId && grant.channelId === channelId
                            ? Deferred.succeed(settled, { kind: "grant", grant })
                            : Effect.void,
                    )
                    yield* nativeClient.on("gatewayError", (refusal) =>
                        Deferred.succeed(settled, { kind: "refusal", refusal }),
                    )
                    yield* nativeClient.voice.join({ guildId, channelId, selfDeaf: true })
                    return yield* Deferred.await(settled).pipe(Effect.timeout(10_000))
                }),
            ),
        )
        expect(outcome.kind).toBe("refusal")
        if (outcome.kind === "refusal") expect(outcome.refusal.d.code).toBe("VOICE_PERMISSION_DENIED")
        await vi.waitFor(() => expect(nativeClient.diagnostics().events.subscriptions).toBe(0))
    })

    test("joinVoiceChannel example ignores other-shard refusals, exits on client close and cleans up subscriptions", async () => {
        const guildOnShard0 = guildForShard(0, 2)
        const channelId = "1189375284394692610"

        type DefaultJoinOutcome =
            | { readonly kind: "grant"; readonly grant: VoiceServerUpdate }
            | { readonly kind: "refusal"; readonly refusal: GatewayErrorEvent }
            | { readonly kind: "closed" }
            | { readonly kind: "timeout" }

        const defaultJoin = async (client: Client, guildId: string, targetChannelId: string) => {
            const shardId = client.shardIdForGuild(guildId)
            const { promise: outcome, resolve: settle } = Promise.withResolvers<DefaultJoinOutcome>()
            const closeController = new AbortController()
            const grantSub = client.on("voiceServerUpdate", (grant) => {
                if (grant.guildId === guildId && grant.channelId === targetChannelId) settle({ kind: "grant", grant })
            })
            const refusalSub = client.on("gatewayError", (refusal) => {
                if (shardId !== undefined && refusal.shardId !== shardId) return
                settle({ kind: "refusal", refusal })
            })
            const timer = setTimeout(() => settle({ kind: "timeout" }), 10_000)
            const closed = client.waitForClose({ signal: closeController.signal }).then(
                (result) => {
                    if (result.isOk() || result.error._tag !== "CancelledError") settle({ kind: "closed" })
                },
                () => settle({ kind: "closed" }),
            )
            try {
                const joined = await client.voice.join({ guildId, channelId: targetChannelId, selfDeaf: true })
                if (joined.isErr()) return { kind: "joinFailed" as const, error: joined.error }
                return await outcome
            } finally {
                clearTimeout(timer)
                closeController.abort()
                grantSub.close()
                refusalSub.close()
                await Promise.allSettled([grantSub.waitForClose(), refusalSub.waitForClose(), closed])
            }
        }

        const nativeJoin = (client: NativeClient, guildId: string, targetChannelId: string) =>
            Effect.scoped(
                Effect.gen(function* () {
                    const shardId = client.shardIdForGuild(guildId)
                    const outcome = yield* Deferred.make<
                        | { readonly kind: "grant"; readonly grant: VoiceServerUpdate }
                        | { readonly kind: "refusal"; readonly refusal: GatewayErrorEvent }
                    >()
                    yield* client.on("voiceServerUpdate", (grant) =>
                        grant.guildId === guildId && grant.channelId === targetChannelId
                            ? Deferred.succeed(outcome, { kind: "grant", grant })
                            : Effect.void,
                    )
                    yield* client.on("gatewayError", (refusal) =>
                        shardId === undefined || refusal.shardId === shardId
                            ? Deferred.succeed(outcome, { kind: "refusal", refusal })
                            : Effect.void,
                    )
                    yield* client.voice.join({ guildId, channelId: targetChannelId, selfDeaf: true })
                    return yield* Effect.raceFirst(
                        Deferred.await(outcome),
                        client.waitForClose().pipe(Effect.as({ kind: "closed" as const })),
                    ).pipe(Effect.timeout(10_000))
                }),
            )

        // Multi-shard refusal on shard 1 must not cancel a join on shard 0
        const { server, client } = await connected(
            mode,
            { gateway: { ignoredEvents: "auto" }, sharding: { totalShards: 2, shardIds: [0, 1] } },
            {
                ready: (identify) => ({ shard: identify.d.shard }),
                onCommand: ({ op, d }, socket) => {
                    if (op !== Opcode.voiceStateUpdate || d.channel_id !== channelId) return
                    const otherSocket = server.sockets.find((candidate) => candidate !== socket)
                    otherSocket?.send(
                        JSON.stringify({
                            op: Opcode.gatewayError,
                            d: { code: "VOICE_PERMISSION_DENIED", message: "Other shard refusal" },
                        }),
                    )
                    server.dispatch(
                        "VOICE_SERVER_UPDATE",
                        {
                            connection_id: "conn-shard-0",
                            channel_id: channelId,
                            guild_id: guildOnShard0,
                            endpoint: "wss://voice.example.test",
                            token: "fixture-only-voice-token",
                        },
                        socket,
                    )
                },
            },
        )
        const grantOutcome =
            mode === "default"
                ? await defaultJoin(client as Client, guildOnShard0, channelId)
                : await Effect.runPromise(nativeJoin(client as NativeClient, guildOnShard0, channelId))
        expect(grantOutcome.kind).toBe("grant")
        if (grantOutcome.kind === "grant") expect(grantOutcome.grant.connectionId).toBe("conn-shard-0")
        await vi.waitFor(() => expect(client.diagnostics().events.subscriptions).toBe(0))

        // Closing the client mid-join resolves immediately with kind "closed" instead of waiting 10 seconds
        const { server: closeServer, client: closeClient } = await connected(mode, {
            gateway: { ignoredEvents: "auto" },
        })
        const pending =
            mode === "default"
                ? defaultJoin(closeClient as Client, guildOnShard0, channelId)
                : Effect.runPromise(nativeJoin(closeClient as NativeClient, guildOnShard0, channelId))
        await vi.waitFor(() => expect(closeServer.commandsWithOp(Opcode.voiceStateUpdate)).toHaveLength(1))
        await settle((closeClient as Client).shutdown())
        const closeOutcome = await pending
        expect(closeOutcome).toEqual({ kind: "closed" })
        await vi.waitFor(() => expect(closeClient.diagnostics().events.subscriptions).toBe(0))
    })

    test("pairs client.voice.join with opcode 12 gatewayError refusal frames without disconnecting the shard", async () => {
        const refusals: GatewayErrorEvent[] = []
        const guildId = "1189375284394692608"
        const channelId = "1189375284394692610"
        const { client } = await connected(
            mode,
            { gateway: { ignoredEvents: "auto" } },
            {
                onCommand: ({ op, d }, socket) => {
                    if (op === Opcode.voiceStateUpdate && d.channel_id === channelId)
                        socket.send(
                            JSON.stringify({
                                op: Opcode.gatewayError,
                                d: { code: "VOICE_CHANNEL_FULL", message: "Voice channel is full" },
                            }),
                        )
                },
            },
            (c) => subscribe(mode, c, "gatewayError", refusals),
        )
        await settle((client as Client).voice.join({ guildId, channelId }))
        await vi.waitFor(() => expect(refusals).toHaveLength(1))
        expect(refusals[0]).toEqual({
            shardId: 0,
            d: { code: "VOICE_CHANNEL_FULL", message: "Voice channel is full" },
        })
        expect(client.state).toBe("Connected")
    })
})

// SDK time stands still unless a test advances it, so a call that settles without that settled at once
describeBothApis("client.voice.joinAndWait beside other voice commands", (mode) => {
    const guildId = "1189375284394692608"
    const waited = "1189375284394692610"
    const other = "1189375284394692611"

    async function start() {
        const clock = sdkClock()
        const { server, client } = await connected(mode)
        const voice = (client as Client).voice
        const sent = () => server.commandsWithOp(Opcode.voiceStateUpdate).map((command) => command.d)
        /** Run one voice command until the gateway received its frame */
        const send = async <T>(command: () => T): Promise<{ readonly running: T }> => {
            const before = sent().length
            const running = command()
            await vi.waitFor(() => expect(sent()).toHaveLength(before + 1))
            return { running }
        }
        return {
            clock,
            client,
            sent,
            join: (channelId: string) => send(() => settle(voice.join({ guildId, channelId }))),
            update: (channelId: string, connectionId: string) =>
                send(() => settle(voice.updateState({ guildId, channelId, connectionId, selfMute: true }))),
            joinAndWait: (channelId: string, timeoutMs = 15_000) =>
                send(() =>
                    settle(voice.joinAndWait({ guildId, channelId }, { timeoutMs })).then(
                        (grant) => ({ grant }),
                        (error: unknown) => ({ error }),
                    ),
                ),
            grant: (channelId: string, connectionId: string) =>
                server.dispatch("VOICE_SERVER_UPDATE", {
                    connection_id: connectionId,
                    channel_id: channelId,
                    guild_id: guildId,
                    endpoint: "wss://voice.example.invalid",
                    token: "voice-token",
                }),
            queued: (retryAfterMs: number) =>
                server.dispatch("VOICE_JOIN_QUEUED", {
                    guild_id: guildId,
                    channel_id: waited,
                    retry_after_ms: retryAfterMs,
                }),
            refuse: (code: string) => server.send({ op: Opcode.gatewayError, d: { code, message: code } }),
        }
    }

    test("takes its own grant after another join was refused", async () => {
        const shard = await start()
        await shard.join(other)
        const wait = await shard.joinAndWait(waited)
        shard.refuse("VOICE_PERMISSION_DENIED")
        shard.grant(waited, "conn-waited")
        expect(await wait.running).toMatchObject({ grant: { connectionId: "conn-waited", channelId: waited } })
    })

    test("takes its own grant after a channel move was refused", async () => {
        const shard = await start()
        await shard.update(other, "conn-moving")
        const wait = await shard.joinAndWait(waited)
        shard.refuse("VOICE_PERMISSION_DENIED")
        shard.grant(waited, "conn-waited")
        expect(await wait.running).toMatchObject({ grant: { connectionId: "conn-waited", channelId: waited } })
    })

    test("fails at once on a refusal while no other join is open", async () => {
        const shard = await start()
        const wait = await shard.joinAndWait(waited)
        shard.refuse("VOICE_CHANNEL_FULL")
        expect(await wait.running).toMatchObject({
            error: { reason: "refused", gatewayErrorCode: "VOICE_CHANNEL_FULL" },
        })
    })

    test("fails at once on a refusal after a mute change of a joined connection", async () => {
        const shard = await start()
        const joined = await shard.joinAndWait(waited)
        shard.grant(waited, "conn-joined")
        expect(await joined.running).toMatchObject({ grant: { connectionId: "conn-joined" } })
        await shard.update(waited, "conn-joined")
        expect(shard.client.diagnostics().events.subscriptions).toBe(0)

        const wait = await shard.joinAndWait(other)
        shard.refuse("VOICE_CHANNEL_FULL")
        expect(await wait.running).toMatchObject({
            error: { reason: "refused", gatewayErrorCode: "VOICE_CHANNEL_FULL" },
        })
    })

    test("sends a queued stage join again and returns the grant of the second send", async () => {
        const shard = await start()
        const wait = await shard.joinAndWait(waited)
        shard.queued(1_000)
        // Half of the 250 ms random range, as the SDK clock fixes randomness at 0.5
        await shard.clock.waiting(1_125)
        expect(shard.sent()).toHaveLength(1)
        await shard.clock.advance(1_125)
        await vi.waitFor(() => expect(shard.sent()).toHaveLength(2))
        expect(shard.sent()[1]).toEqual(shard.sent()[0])
        shard.grant(waited, "conn-seated")
        expect(await wait.running).toMatchObject({ grant: { connectionId: "conn-seated" } })
        expect(shard.client.diagnostics().events.subscriptions).toBe(0)
    })

    test("fails with timeout when a stage join is still queued at the deadline", async () => {
        const shard = await start()
        const wait = await shard.joinAndWait(waited, 3_000)
        shard.queued(1_000)
        await shard.clock.waiting(1_125)
        await shard.clock.advance(1_125)
        await vi.waitFor(() => expect(shard.sent()).toHaveLength(2))
        shard.queued(5_000)
        await shard.clock.waiting(5_125)
        await shard.clock.advance(1_875)
        expect(await wait.running).toMatchObject({ error: { reason: "timeout" } })
        expect(shard.sent()).toHaveLength(2)
        expect(shard.client.diagnostics().events.subscriptions).toBe(0)
    })
})

describe("voice signaling default options, decoder bounds and secret masking", () => {
    test("default API checks options.signal and rejects unknown voice command options", async () => {
        await using harness = createTestClient()
        await harness.ready()
        const guildId = harness.fixtures.ids.guild
        const channelId = harness.fixtures.ids.channel

        const badOption = await harness.client.voice.join({ guildId, channelId }, { timeoutMs: 5_000 } as never)
        expect(badOption.isErr()).toBe(true)
        if (badOption.isErr())
            expect(badOption.error).toMatchObject({
                _tag: "VoiceError",
                operation: "voice.join",
                reason: "input",
                guildId,
                inputValidation: expect.objectContaining({ path: "options" }),
            })

        const badSignal = await harness.client.voice.leave(guildId, { signal: "not-a-signal" as never })
        expect(badSignal.isErr()).toBe(true)
        if (badSignal.isErr()) expect(badSignal.error).toBeInstanceOf(ConfigurationError)

        const aborted = await harness.client.voice.updateState(
            { guildId, channelId: null },
            { signal: AbortSignal.abort() },
        )
        expect(aborted.isErr()).toBe(true)
        if (aborted.isErr()) expect(aborted.error).toBeInstanceOf(CancelledError)
        expect(harness.commands().filter((command) => command.op === Opcode.voiceStateUpdate)).toEqual([])
    })

    test("voiceSignal decoder rejects deeply nested or cyclic data and keeps Object.prototype clean on __proto__", () => {
        // __proto__ inside relayed data stays an own data property without mutating prototypes
        const parsed = JSON.parse(
            '{"guild_id":"10","channel_id":"20","from":"peer-1","user_id":"30","data":{"__proto__":{"polluted":true},"type":"offer"}}',
        ) as unknown
        const decoded = decodeVoiceSignal(parsed)
        expect(decoded).toBeDefined()
        expect(({} as Record<string, unknown>).polluted).toBeUndefined()
        expect(Object.getPrototypeOf(decoded!.data)).toBe(Object.prototype)
        expect(Object.isFrozen(decoded!.data)).toBe(true)

        // Deeply nested data above the depth limit is rejected cleanly without stack overflow
        let deep: Record<string, unknown> = { leaf: true }
        for (let depth = 0; depth < 80; depth++) deep = { nested: deep }
        expect(decodeVoiceSignal({ channel_id: "20", from: "peer-1", user_id: "30", data: deep })).toBeUndefined()

        // Non-finite numbers are rejected
        expect(
            decodeVoiceSignal({ channel_id: "20", from: "peer-1", user_id: "30", data: { score: Number.NaN } }),
        ).toBeUndefined()
    })

    test("masks VoiceServerUpdate token, e2eeKey and ICE credential across payloads, inspected values and errors", () => {
        const tokenCanary = "voice-token-canary-987654321"
        const keyCanary = "voice-e2ee-key-canary-123456"
        const iceCanary = "voice-ice-cred-canary-555555"

        const grant = decodeVoiceServerUpdate({
            connection_id: "conn-mask",
            channel_id: "20",
            guild_id: "10",
            endpoint: "wss://voice.example.test",
            token: tokenCanary,
            p2p: true,
            ice_servers: [{ urls: ["stun:stun.example.test:3478"], username: "ice-user", credential: iceCanary }],
            e2ee_key: keyCanary,
        })
        expect(grant).toBeDefined()

        const wireGrant = {
            op: 0,
            t: "VOICE_SERVER_UPDATE",
            d: {
                connection_id: "conn-mask",
                channel_id: "20",
                guild_id: "10",
                endpoint: "wss://voice.example.test",
                token: tokenCanary,
                ice_servers: [{ urls: ["stun:stun.example.test:3478"], username: "ice-user", credential: iceCanary }],
                e2ee_key: keyCanary,
            },
        }

        for (const output of [
            maskPayload(grant),
            maskPayload(wireGrant),
            maskValue(grant),
            maskText(JSON.stringify(grant)),
            maskText(JSON.stringify(wireGrant)),
            describeError(new Error("voice grant leaked", { cause: grant })),
        ]) {
            expect(output).not.toContain(tokenCanary)
            expect(output).not.toContain(keyCanary)
            expect(output).not.toContain(iceCanary)
            expect(output).toContain("conn-mask")
        }
    })

    test("VoiceError integrates with errors.isRetryable", () => {
        expect(errors.isRetryable(new VoiceError({ operation: "voice.join", reason: "busy" }))).toBe(true)
        expect(errors.isRetryable(new VoiceError({ operation: "voice.join", reason: "input" }))).toBe(false)
        expect(errors.isRetryable(new VoiceError({ operation: "voice.join", reason: "notOwned" }))).toBe(false)
        expect(errors.isRetryable(new VoiceError({ operation: "voice.join", reason: "notReady" }))).toBe(false)
    })
})
