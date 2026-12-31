import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import { describe, expect, test } from "vitest"
import { ChannelType } from "../../src/channels.js"
import type { ConnectionState } from "../../src/client.js"
import { ClientClosedError } from "../../src/errors.js"
import type { VoiceState } from "../../src/events.js"
import { decodeGuildChannel } from "../../src/internal/channel-decode.js"
import { channelCreate, channelEdit } from "../../src/internal/channels.js"
import { BotIdentity } from "../../src/internal/client/identity.js"
import { invalidateDispatch, shardIntake } from "../../src/internal/client/intake.js"
import { EventBus } from "../../src/internal/events.js"
import { UserCache } from "../../src/internal/user-cache.js"
import { VoiceStateCache, voiceStateCacheKey } from "../../src/internal/voice-cache.js"
import {
    getCachedChannelVoiceStates,
    getCachedGuildVoiceStates,
    getCachedUserVoiceStates,
    getCachedVoiceState,
    getVoiceRegions,
    joinVoiceAndWait,
    type VoiceJoinWaitHost,
} from "../../src/internal/voice-workflow.js"
import { Opcode } from "../../src/internal/protocol/gateway.js"
import { VoiceError, type VoiceServerUpdate } from "../../src/voice.js"

function makeVoiceState(overrides: Partial<VoiceState> = {}): VoiceState {
    return Object.freeze({
        guildId: "100",
        channelId: "200",
        userId: "300",
        connectionId: "conn-1",
        isMuted: false,
        isDeafened: false,
        isSelfMuted: false,
        isSelfDeafened: false,
        isMobile: false,
        isSuppressed: false,
        requestToSpeakTimestamp: null,
        isSelfVideoOn: false,
        isSelfStreaming: false,
        isE2eeCapable: false,
        isPeerToPeer: false,
        isFluxerVoice: false,
        viewerStreamKeys: Object.freeze([]),
        ...overrides,
    })
}

describe("VoiceStateCache multi-connection semantics", () => {
    test("keeps multiple simultaneous connections per user per guild keyed by guildId:connectionId", () => {
        let now = 1_000
        const cache = new VoiceStateCache({ maxEntries: 1_000, maxBytes: 1_000_000, maxAgeMs: 60_000 }, () => now)
        const s1 = makeVoiceState({ connectionId: "desktop-α", channelId: "200" })
        const s2 = makeVoiceState({ connectionId: "phone-🚀", channelId: "201" })
        const s3 = makeVoiceState({ userId: "301", connectionId: "bot-main", channelId: "200" })

        cache.replaceGuild("100", [s1, s2, s3])
        expect(cache.get("100", "desktop-α")).toEqual(s1)
        expect(cache.get("100", "phone-🚀")).toEqual(s2)
        expect(cache.getGuild("100")).toHaveLength(3)
        expect(cache.getChannel("100", "200")).toHaveLength(2)
        expect(cache.getUser("100", "300")).toHaveLength(2)

        // Disconnect only one of user 300's connections via channelId: null
        cache.upsert(makeVoiceState({ connectionId: "desktop-α", channelId: null }))
        expect(cache.get("100", "desktop-α")).toBeUndefined()
        expect(cache.get("100", "phone-🚀")).toEqual(s2)
        expect(cache.getUser("100", "300")).toHaveLength(1)

        // deleteKey validates guildId as decimal snowflake and connectionId as 1..32 well-formed Unicode code points
        expect(cache.deleteKey(voiceStateCacheKey("100", "phone-🚀"))).toBe(true)
        expect(cache.get("100", "phone-🚀")).toBeUndefined()
        expect(() => cache.deleteKey("not-a-snowflake:conn-1")).toThrow(/ConfigurationError|voiceStates/)
        expect(() => cache.deleteKey("100:")).toThrow(/voiceStates/)
        expect(() => cache.deleteKey(`100:${"a".repeat(33)}`)).toThrow(/voiceStates/)
        expect(() => cache.deleteKey("100:\ud800")).toThrow(/voiceStates/)

        // 32 astral code points (64 UTF-16 code units) is valid
        const maxEmojiId = "😀".repeat(32)
        cache.upsert(makeVoiceState({ connectionId: maxEmojiId }))
        expect(cache.get("100", maxEmojiId)?.connectionId).toBe(maxEmojiId)
        expect(cache.deleteKey(`100:${maxEmojiId}`)).toBe(true)

        // clearShardGuilds clears only guilds matched by predicate
        cache.upsert(makeVoiceState({ guildId: "101", connectionId: "c1" }))
        cache.clearShardGuilds((guildId) => guildId === "100")
        expect(cache.getGuild("100")).toHaveLength(0)
        expect(cache.getGuild("101")).toHaveLength(1)

        // Export and import round-trip with live-touched fencing
        const snapshot = cache.exportEntries(10_000)
        expect(snapshot).toHaveLength(1)
        const restored = new VoiceStateCache({ maxEntries: 1_000, maxBytes: 1_000_000, maxAgeMs: 60_000 }, () => now)
        expect(restored.importEntries(snapshot, { wallNow: 10_000 }).imported).toBe(1)
        expect(restored.get("101", "c1")?.guildId).toBe("101")
        // Live touch blocks non-overwrite import
        restored.upsert(makeVoiceState({ guildId: "101", connectionId: "c1", isMuted: true }))
        expect(restored.importEntries(snapshot, { wallNow: 10_000 }).skipped).toBe(1)
        expect(restored.get("101", "c1")?.isMuted).toBe(true)

        // clear() resets live-touched fencing so a later non-overwrite import hydrates again
        restored.clear()
        expect(restored.get("101", "c1")).toBeUndefined()
        expect(restored.importEntries(snapshot, { wallNow: 10_000 }).imported).toBe(1)
        expect(restored.get("101", "c1")?.guildId).toBe("101")

        cache.close()
        restored.close()
    })

    test("guildChannelDelete intake evicts cached voice states in the deleted channel while keeping sibling channels", () => {
        const voiceStates = new VoiceStateCache({ maxEntries: 100, maxBytes: 100_000, maxAgeMs: 60_000 }, () => 1_000)
        voiceStates.upsert(makeVoiceState({ guildId: "100", channelId: "200", userId: "300", connectionId: "c-del" }))
        voiceStates.upsert(makeVoiceState({ guildId: "100", channelId: "201", userId: "301", connectionId: "c-keep" }))

        const userCache = new UserCache({}, () => 1_000)
        const intake = shardIntake({
            cache: undefined,
            resources: undefined,
            channelCache: undefined,
            userCache,
            voiceStates,
            logging: { log: () => {} } as never,
            botUserId: undefined,
            botUser: undefined,
        })
        intake.event("guildChannelDelete", {
            id: "200",
            guildId: "100",
            type: ChannelType.Voice,
            name: "Deleted Voice",
        } as never)

        expect(voiceStates.get("100", "c-del")).toBeUndefined()
        expect(voiceStates.get("100", "c-keep")?.channelId).toBe("201")
        userCache.close()
        voiceStates.close()
    })
})

describe("joinVoiceAndWait workflow", () => {
    function makeHost() {
        const events = new EventBus()
        const stateListeners = new Set<(state: ConnectionState) => void>()
        let shardState: ConnectionState = "Connected"
        let closed = false
        const submitted: Array<{ op: number; d: unknown }> = []
        let onSubmit: (() => void) | undefined

        const host: VoiceJoinWaitHost = {
            state: {
                closingOrClosed: () => closed,
                plan: { totalShards: 1 },
                shards: new Map([
                    [
                        0,
                        {
                            get state() {
                                return shardState
                            },
                            submit: (op, d, sent) =>
                                Effect.sync(() => {
                                    submitted.push({ op, d })
                                    sent?.()
                                    onSubmit?.()
                                }),
                        },
                    ],
                ]),
                subscribeGateway: (_guildId, listener) => {
                    stateListeners.add(listener)
                    listener(shardState)
                    return () => {
                        stateListeners.delete(listener)
                    }
                },
            },
            events,
        }

        return {
            host,
            events,
            submitted,
            stateListeners,
            setOnSubmit: (fn: () => void) => {
                onSubmit = fn
            },
            setShardState: (next: ConnectionState) => {
                shardState = next
                if (next === "Closed") closed = true
                for (const listener of [...stateListeners]) listener(next)
            },
        }
    }

    test("registers listeners before sending opcode 4, resolves matching grant, and tears down all listeners", async () => {
        const harness = makeHost()
        const grant: VoiceServerUpdate = Object.freeze({
            connectionId: "conn-42",
            channelId: "200",
            guildId: "100",
            endpoint: "wss://voice.fluxer.app",
            token: "secret-voice-token",
            p2p: false,
            iceServers: Object.freeze([]),
            e2eeKey: null,
            fluxerVoice: false,
            regionId: null,
            mediaTransport: null,
            room: null,
            shard: null,
        })

        // Emit grant synchronously INSIDE submit to prove listeners were registered BEFORE opcode 4 was sent
        harness.setOnSubmit(() => {
            expect(harness.events.hasSources("voiceServerUpdate")).toBe(true)
            expect(harness.events.hasSources("voiceJoinQueued")).toBe(true)
            expect(harness.events.hasSources("gatewayError")).toBe(true)
            expect(harness.stateListeners.size).toBe(1)
            // Unrelated grant must be ignored
            harness.events.offer("voiceServerUpdate", { ...grant, channelId: "999" }, 64, 0)
            harness.events.offer("voiceServerUpdate", grant, 64, 0)
        })

        const result = await Effect.runPromise(
            joinVoiceAndWait(harness.host, { guildId: "100", channelId: "200", selfDeaf: true }, { timeoutMs: 2_000 }),
        )
        expect(result).toEqual(grant)
        expect(harness.submitted).toEqual([
            {
                op: Opcode.voiceStateUpdate,
                d: { guild_id: "100", channel_id: "200", self_mute: false, self_deaf: true },
            },
        ])
        // Every listener is torn down after exit
        expect(harness.events.hasSources("voiceServerUpdate")).toBe(false)
        expect(harness.events.hasSources("voiceJoinQueued")).toBe(false)
        expect(harness.events.hasSources("gatewayError")).toBe(false)
        expect(harness.stateListeners.size).toBe(0)
        harness.events.stop()
    })

    test("fails with VoiceError refused carrying gatewayErrorCode on VOICE_* refusal and cleans up", async () => {
        const harness = makeHost()
        harness.setOnSubmit(() => {
            // Non-VOICE error on same shard and VOICE error on another shard are ignored
            harness.events.offer("gatewayError", { shardId: 0, d: { code: "OTHER_ERROR", message: "nope" } }, 32, 0)
            harness.events.offer(
                "gatewayError",
                { shardId: 1, d: { code: "VOICE_CHANNEL_FULL", message: "other shard" } },
                32,
                1,
            )
            harness.events.offer(
                "gatewayError",
                { shardId: 0, d: { code: "VOICE_CHANNEL_FULL", message: "full" } },
                32,
                0,
            )
        })

        const exit = await Effect.runPromiseExit(
            joinVoiceAndWait(harness.host, { guildId: "100", channelId: "200" }, { timeoutMs: 2_000 }),
        )
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
            const failure = exit.cause.reasons[0]
            expect(failure?._tag).toBe("Fail")
            if (failure?._tag === "Fail") {
                expect(failure.error).toBeInstanceOf(VoiceError)
                expect(failure.error).toMatchObject({
                    operation: "voice.joinAndWait",
                    reason: "refused",
                    code: "voice.refused",
                    gatewayErrorCode: "VOICE_CHANNEL_FULL",
                    guildId: "100",
                    shardId: 0,
                })
            }
        }
        expect(harness.events.hasSources("voiceServerUpdate")).toBe(false)
        expect(harness.events.hasSources("gatewayError")).toBe(false)
        expect(harness.stateListeners.size).toBe(0)
        harness.events.stop()
    })

    test("fails with connectionLost on shard disconnect, timeout on deadline, and cleans up on interruption", async () => {
        // Disconnect
        const h1 = makeHost()
        h1.setOnSubmit(() => queueMicrotask(() => h1.setShardState("Recovering")))
        const e1 = await Effect.runPromiseExit(joinVoiceAndWait(h1.host, { guildId: "100", channelId: "200" }))
        expect(Exit.isFailure(e1)).toBe(true)
        if (Exit.isFailure(e1) && e1.cause.reasons[0]?._tag === "Fail")
            expect(e1.cause.reasons[0].error).toMatchObject({ reason: "connectionLost", code: "voice.connectionLost" })
        expect(h1.events.hasSources("voiceServerUpdate")).toBe(false)
        expect(h1.stateListeners.size).toBe(0)
        h1.events.stop()

        // Timeout after sending opcode 4 attaches the passive stale-join watcher until shard disconnect or late reply clears it
        const h2 = makeHost()
        const e2 = await Effect.runPromiseExit(
            joinVoiceAndWait(h2.host, { guildId: "100", channelId: "200" }, { timeoutMs: 25 }),
        )
        expect(Exit.isFailure(e2)).toBe(true)
        if (Exit.isFailure(e2) && e2.cause.reasons[0]?._tag === "Fail")
            expect(e2.cause.reasons[0].error).toMatchObject({ reason: "timeout", code: "voice.timeout" })
        expect(h2.events.hasSources("voiceServerUpdate")).toBe(true)
        expect(h2.events.hasSources("gatewayError")).toBe(true)
        expect(h2.stateListeners.size).toBe(1)
        h2.setShardState("Recovering")
        expect(h2.events.hasSources("voiceServerUpdate")).toBe(false)
        expect(h2.events.hasSources("gatewayError")).toBe(false)
        expect(h2.stateListeners.size).toBe(0)
        h2.events.stop()

        // Interruption after sending tears down the active join and releases the passive watcher on shard closure
        const h3 = makeHost()
        const fiber = Effect.runFork(
            joinVoiceAndWait(h3.host, { guildId: "100", channelId: "200" }, { timeoutMs: 5_000 }),
        )
        await new Promise((resolve) => setTimeout(resolve, 10))
        expect(h3.events.hasSources("voiceServerUpdate")).toBe(true)
        await Effect.runPromise(Fiber.interrupt(fiber))
        expect(h3.events.hasSources("voiceServerUpdate")).toBe(true)
        expect(h3.events.hasSources("gatewayError")).toBe(true)
        expect(h3.stateListeners.size).toBe(1)
        h3.setShardState("Closed")
        expect(h3.events.hasSources("voiceServerUpdate")).toBe(false)
        expect(h3.events.hasSources("gatewayError")).toBe(false)
        expect(h3.stateListeners.size).toBe(0)
        h3.events.stop()

        // Interruption before sending opcode 4 tears down every listener immediately without attaching a passive watcher
        const h4Events = new EventBus()
        const h4StateListeners = new Set<(state: ConnectionState) => void>()
        const h4Host: VoiceJoinWaitHost = {
            state: {
                closingOrClosed: () => false,
                plan: { totalShards: 1 },
                shards: new Map([
                    [
                        0,
                        {
                            state: "Connected" as ConnectionState,
                            submit: () => Effect.never,
                        },
                    ],
                ]),
                subscribeGateway: (_guildId, listener) => {
                    h4StateListeners.add(listener)
                    listener("Connected")
                    return () => {
                        h4StateListeners.delete(listener)
                    }
                },
            },
            events: h4Events,
        }
        const preSendFiber = Effect.runFork(
            joinVoiceAndWait(h4Host, { guildId: "100", channelId: "200" }, { timeoutMs: 5_000 }),
        )
        await new Promise((resolve) => setTimeout(resolve, 10))
        expect(h4Events.hasSources("voiceServerUpdate")).toBe(true)
        await Effect.runPromise(Fiber.interrupt(preSendFiber))
        expect(h4Events.hasSources("voiceServerUpdate")).toBe(false)
        expect(h4Events.hasSources("gatewayError")).toBe(false)
        expect(h4StateListeners.size).toBe(0)
        h4Events.stop()
    })

    test("serializes concurrent joins on the same shard so an uncorrelated GATEWAY_ERROR only fails its own join", async () => {
        const harness = makeHost()
        const grant1: VoiceServerUpdate = Object.freeze({
            connectionId: "conn-1",
            channelId: "200",
            guildId: "100",
            endpoint: "wss://voice.fluxer.app",
            token: "voice-token-1",
            p2p: false,
            iceServers: Object.freeze([]),
            e2eeKey: null,
            fluxerVoice: false,
            regionId: null,
            mediaTransport: null,
            room: null,
            shard: null,
        })

        let firstSubmittedResolve!: () => void
        const firstSubmitted = new Promise<void>((resolve) => {
            firstSubmittedResolve = resolve
        })
        let secondSubmittedResolve!: () => void
        const secondSubmitted = new Promise<void>((resolve) => {
            secondSubmittedResolve = resolve
        })

        harness.setOnSubmit(() => {
            if (harness.submitted.length === 1) firstSubmittedResolve()
            else if (harness.submitted.length === 2) secondSubmittedResolve()
        })

        const fiber1 = Effect.runFork(
            joinVoiceAndWait(harness.host, { guildId: "100", channelId: "200" }, { timeoutMs: 2_000 }),
        )
        const fiber2 = Effect.runFork(
            joinVoiceAndWait(harness.host, { guildId: "101", channelId: "201" }, { timeoutMs: 2_000 }),
        )

        await firstSubmitted
        await new Promise((resolve) => setTimeout(resolve, 15))
        // Second join on shard 0 waits for the shard permit instead of sending opcode 4 concurrently
        expect(harness.submitted).toHaveLength(1)
        expect(harness.submitted[0]).toMatchObject({
            op: Opcode.voiceStateUpdate,
            d: expect.objectContaining({ guild_id: "100", channel_id: "200" }),
        })

        // Deliver grant for join 1; only after join 1 finishes does join 2 send opcode 4
        harness.events.offer("voiceServerUpdate", grant1, 64, 0)
        expect(await Effect.runPromise(Fiber.join(fiber1))).toEqual(grant1)

        await secondSubmitted
        expect(harness.submitted).toHaveLength(2)
        expect(harness.submitted[1]).toMatchObject({
            op: Opcode.voiceStateUpdate,
            d: expect.objectContaining({ guild_id: "101", channel_id: "201" }),
        })

        // Uncorrelated STAGE_FULL refusal now belongs solely to join 2
        harness.events.offer("gatewayError", { shardId: 0, d: { code: "STAGE_FULL", message: "stage is full" } }, 32, 0)
        const exit2 = await Effect.runPromiseExit(Fiber.join(fiber2))
        expect(Exit.isFailure(exit2)).toBe(true)
        if (Exit.isFailure(exit2)) {
            const failure = exit2.cause.reasons[0]
            expect(failure?._tag).toBe("Fail")
            if (failure?._tag === "Fail") {
                expect(failure.error).toBeInstanceOf(VoiceError)
                expect(failure.error).toMatchObject({
                    operation: "voice.joinAndWait",
                    reason: "refused",
                    code: "voice.refused",
                    gatewayErrorCode: "STAGE_FULL",
                    guildId: "101",
                    shardId: 0,
                })
            }
        }
        expect(harness.events.hasSources("voiceServerUpdate")).toBe(false)
        expect(harness.events.hasSources("gatewayError")).toBe(false)
        expect(harness.stateListeners.size).toBe(0)
        harness.events.stop()
    })

    test("times out a queued join waiting on the shard permit without sending opcode 4 or disturbing the active join", async () => {
        const harness = makeHost()
        const grant1: VoiceServerUpdate = Object.freeze({
            connectionId: "conn-1",
            channelId: "200",
            guildId: "100",
            endpoint: "wss://voice.fluxer.app",
            token: "voice-token-1",
            p2p: false,
            iceServers: Object.freeze([]),
            e2eeKey: null,
            fluxerVoice: false,
            regionId: null,
            mediaTransport: null,
            room: null,
            shard: null,
        })

        let firstSubmittedResolve!: () => void
        const firstSubmitted = new Promise<void>((resolve) => {
            firstSubmittedResolve = resolve
        })
        harness.setOnSubmit(() => {
            if (harness.submitted.length === 1) firstSubmittedResolve()
        })

        const fiber1 = Effect.runFork(
            joinVoiceAndWait(harness.host, { guildId: "100", channelId: "200" }, { timeoutMs: 2_000 }),
        )
        await firstSubmitted

        const exit2 = await Effect.runPromiseExit(
            joinVoiceAndWait(harness.host, { guildId: "101", channelId: "201" }, { timeoutMs: 25 }),
        )
        expect(Exit.isFailure(exit2)).toBe(true)
        if (Exit.isFailure(exit2)) {
            const failure = exit2.cause.reasons[0]
            expect(failure?._tag).toBe("Fail")
            if (failure?._tag === "Fail") {
                expect(failure.error).toBeInstanceOf(VoiceError)
                expect(failure.error).toMatchObject({
                    operation: "voice.joinAndWait",
                    reason: "timeout",
                    code: "voice.timeout",
                    guildId: "101",
                    shardId: 0,
                })
            }
        }

        // Join 2 never sent opcode 4 and join 1 remains undisturbed until its grant arrives
        expect(harness.submitted).toHaveLength(1)
        expect(harness.events.hasSources("voiceServerUpdate")).toBe(true)
        harness.events.offer("voiceServerUpdate", grant1, 64, 0)
        expect(await Effect.runPromise(Fiber.join(fiber1))).toEqual(grant1)

        expect(harness.events.hasSources("voiceServerUpdate")).toBe(false)
        expect(harness.events.hasSources("gatewayError")).toBe(false)
        expect(harness.stateListeners.size).toBe(0)
        harness.events.stop()
    })

    test("allows concurrent joins on different shards without blocking each other", async () => {
        const events = new EventBus()
        const submitted: Array<{ shardId: number; d: unknown }> = []
        const makeShard = (shardId: number) => ({
            state: "Connected" as ConnectionState,
            submit: (_op: number, d: unknown, sent?: () => void) =>
                Effect.sync(() => {
                    submitted.push({ shardId, d })
                    sent?.()
                }),
        })
        const host: VoiceJoinWaitHost = {
            state: {
                closingOrClosed: () => false,
                plan: { totalShards: 2 },
                shards: new Map([
                    [0, makeShard(0)],
                    [1, makeShard(1)],
                ]),
                subscribeGateway: (_guildId, listener) => {
                    listener("Connected")
                    return () => {}
                },
            },
            events,
        }

        // Guild "100" routes to shard 0 and guild "4194304" (1 << 22) routes to shard 1
        const shard0Guild = "100"
        const shard1Guild = String(1n << 22n)
        const fiber0 = Effect.runFork(
            joinVoiceAndWait(host, { guildId: shard0Guild, channelId: "200" }, { timeoutMs: 2_000 }),
        )
        const fiber1 = Effect.runFork(
            joinVoiceAndWait(host, { guildId: shard1Guild, channelId: "201" }, { timeoutMs: 2_000 }),
        )

        await new Promise((resolve) => setTimeout(resolve, 15))
        expect(submitted).toHaveLength(2)
        expect(submitted.map((entry) => entry.shardId).sort()).toEqual([0, 1])

        const grant0: VoiceServerUpdate = Object.freeze({
            connectionId: "conn-s0",
            channelId: "200",
            guildId: shard0Guild,
            endpoint: "wss://voice0.fluxer.app",
            token: "token-0",
            p2p: false,
            iceServers: Object.freeze([]),
            e2eeKey: null,
            fluxerVoice: false,
            regionId: null,
            mediaTransport: null,
            room: null,
            shard: null,
        })
        const grant1: VoiceServerUpdate = Object.freeze({
            connectionId: "conn-s1",
            channelId: "201",
            guildId: shard1Guild,
            endpoint: "wss://voice1.fluxer.app",
            token: "token-1",
            p2p: false,
            iceServers: Object.freeze([]),
            e2eeKey: null,
            fluxerVoice: false,
            regionId: null,
            mediaTransport: null,
            room: null,
            shard: null,
        })
        events.offer("voiceServerUpdate", grant1, 64, 1)
        events.offer("voiceServerUpdate", grant0, 64, 0)
        expect(await Effect.runPromise(Fiber.join(fiber1))).toEqual(grant1)
        expect(await Effect.runPromise(Fiber.join(fiber0))).toEqual(grant0)
        expect(events.hasSources("voiceServerUpdate")).toBe(false)
        expect(events.hasSources("gatewayError")).toBe(false)
        events.stop()
    })

    test("ignores a late GATEWAY_ERROR from a timed-out join so the next join on the same shard succeeds", async () => {
        const harness = makeHost()
        const grant2: VoiceServerUpdate = Object.freeze({
            connectionId: "conn-2",
            channelId: "201",
            guildId: "101",
            endpoint: "wss://voice.fluxer.app",
            token: "voice-token-2",
            p2p: false,
            iceServers: Object.freeze([]),
            e2eeKey: null,
            fluxerVoice: false,
            regionId: null,
            mediaTransport: null,
            room: null,
            shard: null,
        })

        // Join 1 sends opcode 4 and times out before any gateway reply arrives
        const exit1 = await Effect.runPromiseExit(
            joinVoiceAndWait(harness.host, { guildId: "100", channelId: "200" }, { timeoutMs: 25 }),
        )
        expect(Exit.isFailure(exit1)).toBe(true)
        if (Exit.isFailure(exit1) && exit1.cause.reasons[0]?._tag === "Fail")
            expect(exit1.cause.reasons[0].error).toMatchObject({ reason: "timeout", guildId: "100" })

        let secondSubmittedResolve!: () => void
        const secondSubmitted = new Promise<void>((resolve) => {
            secondSubmittedResolve = resolve
        })
        harness.setOnSubmit(() => {
            if (harness.submitted.length === 2) secondSubmittedResolve()
        })

        // Join 2 starts on the same shard; a late STAGE_FULL from Join 1 must not fail Join 2
        const fiber2 = Effect.runFork(
            joinVoiceAndWait(harness.host, { guildId: "101", channelId: "201" }, { timeoutMs: 2_000 }),
        )
        await secondSubmitted
        harness.events.offer("gatewayError", { shardId: 0, d: { code: "STAGE_FULL", message: "late join 1" } }, 32, 0)
        await new Promise((resolve) => setTimeout(resolve, 10))
        expect(fiber2.pollUnsafe()).toBeUndefined()

        harness.events.offer("voiceServerUpdate", grant2, 64, 0)
        expect(await Effect.runPromise(Fiber.join(fiber2))).toEqual(grant2)
        expect(harness.events.hasSources("voiceServerUpdate")).toBe(false)
        expect(harness.events.hasSources("gatewayError")).toBe(false)
        expect(harness.stateListeners.size).toBe(0)
        harness.events.stop()
    })

    test("consumes one stale join on the first late GATEWAY_ERROR and fails the next join on a second GATEWAY_ERROR", async () => {
        const harness = makeHost()

        // Join 1 times out after sending opcode 4
        const exit1 = await Effect.runPromiseExit(
            joinVoiceAndWait(harness.host, { guildId: "100", channelId: "200" }, { timeoutMs: 25 }),
        )
        expect(Exit.isFailure(exit1)).toBe(true)

        let secondSubmittedResolve!: () => void
        const secondSubmitted = new Promise<void>((resolve) => {
            secondSubmittedResolve = resolve
        })
        harness.setOnSubmit(() => {
            if (harness.submitted.length === 2) secondSubmittedResolve()
        })

        const fiber2 = Effect.runFork(
            joinVoiceAndWait(harness.host, { guildId: "101", channelId: "201" }, { timeoutMs: 2_000 }),
        )
        await secondSubmitted

        // First refusal consumes Join 1's stale entry; second refusal belongs to Join 2
        harness.events.offer("gatewayError", { shardId: 0, d: { code: "STAGE_FULL", message: "late join 1" } }, 32, 0)
        await new Promise((resolve) => setTimeout(resolve, 10))
        expect(fiber2.pollUnsafe()).toBeUndefined()

        harness.events.offer(
            "gatewayError",
            { shardId: 0, d: { code: "VOICE_CHANNEL_FULL", message: "join 2 full" } },
            32,
            0,
        )
        const exit2 = await Effect.runPromiseExit(Fiber.join(fiber2))
        expect(Exit.isFailure(exit2)).toBe(true)
        if (Exit.isFailure(exit2)) {
            const failure = exit2.cause.reasons[0]
            expect(failure?._tag).toBe("Fail")
            if (failure?._tag === "Fail") {
                expect(failure.error).toBeInstanceOf(VoiceError)
                expect(failure.error).toMatchObject({
                    operation: "voice.joinAndWait",
                    reason: "refused",
                    code: "voice.refused",
                    gatewayErrorCode: "VOICE_CHANNEL_FULL",
                    guildId: "101",
                    shardId: 0,
                })
            }
        }
        expect(harness.events.hasSources("voiceServerUpdate")).toBe(false)
        expect(harness.events.hasSources("gatewayError")).toBe(false)
        expect(harness.stateListeners.size).toBe(0)
        harness.events.stop()
    })

    test("clears a timed-out join when its late VOICE_SERVER_UPDATE arrives passively or during the next join so a later GATEWAY_ERROR fails the next join immediately", async () => {
        const lateGrant1: VoiceServerUpdate = Object.freeze({
            connectionId: "conn-1",
            channelId: "200",
            guildId: "100",
            endpoint: "wss://voice.fluxer.app",
            token: "voice-token-1",
            p2p: false,
            iceServers: Object.freeze([]),
            e2eeKey: null,
            fluxerVoice: false,
            regionId: null,
            mediaTransport: null,
            room: null,
            shard: null,
        })

        // 1. Late VOICE_SERVER_UPDATE arrives between joins, clearing the stale entry via the passive watcher
        const h1 = makeHost()
        const exit1a = await Effect.runPromiseExit(
            joinVoiceAndWait(h1.host, { guildId: "100", channelId: "200" }, { timeoutMs: 25 }),
        )
        expect(Exit.isFailure(exit1a)).toBe(true)
        expect(h1.events.hasSources("voiceServerUpdate")).toBe(true)
        expect(h1.stateListeners.size).toBe(1)

        h1.events.offer("voiceServerUpdate", lateGrant1, 64, 0)
        // Passive watcher automatically unsubscribes once staleJoins empties
        expect(h1.events.hasSources("voiceServerUpdate")).toBe(false)
        expect(h1.events.hasSources("gatewayError")).toBe(false)
        expect(h1.stateListeners.size).toBe(0)

        h1.setOnSubmit(() => {
            h1.events.offer(
                "gatewayError",
                { shardId: 0, d: { code: "VOICE_PERMISSION_DENIED", message: "denied" } },
                32,
                0,
            )
        })
        const exit2a = await Effect.runPromiseExit(
            joinVoiceAndWait(h1.host, { guildId: "101", channelId: "201" }, { timeoutMs: 2_000 }),
        )
        expect(Exit.isFailure(exit2a)).toBe(true)
        if (Exit.isFailure(exit2a) && exit2a.cause.reasons[0]?._tag === "Fail") {
            expect(exit2a.cause.reasons[0].error).toMatchObject({
                operation: "voice.joinAndWait",
                reason: "refused",
                gatewayErrorCode: "VOICE_PERMISSION_DENIED",
                guildId: "101",
                shardId: 0,
            })
        }
        expect(h1.events.hasSources("voiceServerUpdate")).toBe(false)
        expect(h1.events.hasSources("gatewayError")).toBe(false)
        expect(h1.stateListeners.size).toBe(0)
        h1.events.stop()

        // 2. Late VOICE_SERVER_UPDATE arrives during Join 2 right before Join 2's GATEWAY_ERROR
        const h2 = makeHost()
        const exit1b = await Effect.runPromiseExit(
            joinVoiceAndWait(h2.host, { guildId: "100", channelId: "200" }, { timeoutMs: 25 }),
        )
        expect(Exit.isFailure(exit1b)).toBe(true)

        let secondSubmittedResolve!: () => void
        const secondSubmitted = new Promise<void>((resolve) => {
            secondSubmittedResolve = resolve
        })
        h2.setOnSubmit(() => {
            if (h2.submitted.length === 2) secondSubmittedResolve()
        })

        const fiber2b = Effect.runFork(
            joinVoiceAndWait(h2.host, { guildId: "101", channelId: "201" }, { timeoutMs: 2_000 }),
        )
        await secondSubmitted

        h2.events.offer("voiceServerUpdate", lateGrant1, 64, 0)
        h2.events.offer("gatewayError", { shardId: 0, d: { code: "VOICE_CHANNEL_FULL", message: "full" } }, 32, 0)
        const exit2b = await Effect.runPromiseExit(Fiber.join(fiber2b))
        expect(Exit.isFailure(exit2b)).toBe(true)
        if (Exit.isFailure(exit2b) && exit2b.cause.reasons[0]?._tag === "Fail") {
            expect(exit2b.cause.reasons[0].error).toMatchObject({
                operation: "voice.joinAndWait",
                reason: "refused",
                gatewayErrorCode: "VOICE_CHANNEL_FULL",
                guildId: "101",
                shardId: 0,
            })
        }
        expect(h2.events.hasSources("voiceServerUpdate")).toBe(false)
        expect(h2.events.hasSources("voiceJoinQueued")).toBe(false)
        expect(h2.events.hasSources("gatewayError")).toBe(false)
        expect(h2.stateListeners.size).toBe(0)
        h2.events.stop()
    })

    test("ignores a late same-channel VOICE_SERVER_UPDATE from a timed-out join and returns the fresh grant while emptying staleJoins", async () => {
        const harness = makeHost()
        const staleGrant: VoiceServerUpdate = Object.freeze({
            connectionId: "conn-stale",
            channelId: "200",
            guildId: "100",
            endpoint: "wss://voice.fluxer.app",
            token: "stale-tok",
            p2p: false,
            iceServers: Object.freeze([]),
            e2eeKey: null,
            fluxerVoice: false,
            regionId: null,
            mediaTransport: null,
            room: null,
            shard: null,
        })
        const freshGrant: VoiceServerUpdate = Object.freeze({
            connectionId: "conn-fresh",
            channelId: "200",
            guildId: "100",
            endpoint: "wss://voice.fluxer.app",
            token: "fresh-tok",
            p2p: false,
            iceServers: Object.freeze([]),
            e2eeKey: null,
            fluxerVoice: false,
            regionId: null,
            mediaTransport: null,
            room: null,
            shard: null,
        })

        // Join 1 to (100, 200) times out after sending opcode 4
        const exit1 = await Effect.runPromiseExit(
            joinVoiceAndWait(harness.host, { guildId: "100", channelId: "200" }, { timeoutMs: 25 }),
        )
        expect(Exit.isFailure(exit1)).toBe(true)
        if (Exit.isFailure(exit1) && exit1.cause.reasons[0]?._tag === "Fail")
            expect(exit1.cause.reasons[0].error).toMatchObject({ reason: "timeout", guildId: "100" })

        let secondSubmittedResolve!: () => void
        const secondSubmitted = new Promise<void>((resolve) => {
            secondSubmittedResolve = resolve
        })
        harness.setOnSubmit(() => {
            if (harness.submitted.length === 2) secondSubmittedResolve()
        })

        // Join 2 retries the exact same (100, 200) channel
        const fiber2 = Effect.runFork(
            joinVoiceAndWait(harness.host, { guildId: "100", channelId: "200" }, { timeoutMs: 2_000 }),
        )
        await secondSubmitted

        // Join 1's late VOICE_SERVER_UPDATE must consume the stale entry in FIFO order and NOT resolve Join 2
        harness.events.offer("voiceServerUpdate", staleGrant, 64, 0)
        await new Promise((resolve) => setTimeout(resolve, 10))
        expect(fiber2.pollUnsafe()).toBeUndefined()

        // Join 2 resolves with its own fresh VOICE_SERVER_UPDATE and empties staleJoins cleanly
        harness.events.offer("voiceServerUpdate", freshGrant, 64, 0)
        expect(await Effect.runPromise(Fiber.join(fiber2))).toEqual(freshGrant)
        expect(harness.events.hasSources("voiceServerUpdate")).toBe(false)
        expect(harness.events.hasSources("voiceJoinQueued")).toBe(false)
        expect(harness.events.hasSources("gatewayError")).toBe(false)
        expect(harness.stateListeners.size).toBe(0)
        harness.events.stop()
    })

    test("treats VOICE_JOIN_QUEUED as resolving the opcode 4 so a same-channel retry accepts its fresh grant and later joins see STAGE_FULL immediately", async () => {
        const harness = makeHost()
        const retryGrant: VoiceServerUpdate = Object.freeze({
            connectionId: "conn-stage-retry",
            channelId: "200",
            guildId: "100",
            endpoint: "wss://voice.fluxer.app",
            token: "stage-retry-tok",
            p2p: false,
            iceServers: Object.freeze([]),
            e2eeKey: null,
            fluxerVoice: false,
            regionId: null,
            mediaTransport: null,
            room: null,
            shard: null,
        })

        // Join 1 to stage (100, 200) receives VOICE_JOIN_QUEUED and times out; per Fluxer's contract, no grant or
        // refusal will arrive for Join 1 until the client retries after retry_after_ms
        harness.setOnSubmit(() => {
            if (harness.submitted.length === 1) {
                harness.events.offer(
                    "voiceJoinQueued",
                    Object.freeze({ guildId: "100", channelId: "200", retryAfterMs: 500 }),
                    48,
                    0,
                )
            }
        })
        const exit1 = await Effect.runPromiseExit(
            joinVoiceAndWait(harness.host, { guildId: "100", channelId: "200" }, { timeoutMs: 25 }),
        )
        expect(Exit.isFailure(exit1)).toBe(true)
        if (Exit.isFailure(exit1) && exit1.cause.reasons[0]?._tag === "Fail")
            expect(exit1.cause.reasons[0].error).toMatchObject({ reason: "timeout", guildId: "100" })
        // No phantom stale join or passive watcher remains attached after VOICE_JOIN_QUEUED
        expect(harness.events.hasSources("voiceServerUpdate")).toBe(false)
        expect(harness.events.hasSources("voiceJoinQueued")).toBe(false)
        expect(harness.events.hasSources("gatewayError")).toBe(false)
        expect(harness.stateListeners.size).toBe(0)

        // Retrying the same stage channel (100, 200) must accept the fresh VOICE_SERVER_UPDATE instead of discarding it
        harness.setOnSubmit(() => {
            if (harness.submitted.length === 2) {
                harness.events.offer("voiceServerUpdate", retryGrant, 64, 0)
            }
        })
        const grant = await Effect.runPromise(
            joinVoiceAndWait(harness.host, { guildId: "100", channelId: "200" }, { timeoutMs: 2_000 }),
        )
        expect(grant.token).toBe("stage-retry-tok")

        // A later join to (100, 201) receiving STAGE_FULL fails immediately with reason: "refused"
        harness.setOnSubmit(() => {
            if (harness.submitted.length === 3) {
                harness.events.offer(
                    "gatewayError",
                    { shardId: 0, d: { code: "STAGE_FULL", message: "stage is full" } },
                    32,
                    0,
                )
            }
        })
        const exit3 = await Effect.runPromiseExit(
            joinVoiceAndWait(harness.host, { guildId: "100", channelId: "201" }, { timeoutMs: 2_000 }),
        )
        expect(Exit.isFailure(exit3)).toBe(true)
        if (Exit.isFailure(exit3)) {
            const failure = exit3.cause.reasons[0]
            expect(failure?._tag).toBe("Fail")
            if (failure?._tag === "Fail") {
                expect(failure.error).toBeInstanceOf(VoiceError)
                expect(failure.error).toMatchObject({
                    operation: "voice.joinAndWait",
                    reason: "refused",
                    code: "voice.refused",
                    gatewayErrorCode: "STAGE_FULL",
                    guildId: "100",
                    shardId: 0,
                })
            }
        }
        expect(harness.events.hasSources("voiceServerUpdate")).toBe(false)
        expect(harness.events.hasSources("voiceJoinQueued")).toBe(false)
        expect(harness.events.hasSources("gatewayError")).toBe(false)
        expect(harness.stateListeners.size).toBe(0)
        harness.events.stop()
    })

    test("clears a timed-out join and tears down the passive watcher when VOICE_JOIN_QUEUED arrives passively", async () => {
        const harness = makeHost()
        const retryGrant: VoiceServerUpdate = Object.freeze({
            connectionId: "conn-stage-passive-retry",
            channelId: "200",
            guildId: "100",
            endpoint: "wss://voice.fluxer.app",
            token: "stage-passive-retry-tok",
            p2p: false,
            iceServers: Object.freeze([]),
            e2eeKey: null,
            fluxerVoice: false,
            regionId: null,
            mediaTransport: null,
            room: null,
            shard: null,
        })

        // Join 1 times out before VOICE_JOIN_QUEUED arrives
        const exit1 = await Effect.runPromiseExit(
            joinVoiceAndWait(harness.host, { guildId: "100", channelId: "200" }, { timeoutMs: 25 }),
        )
        expect(Exit.isFailure(exit1)).toBe(true)
        expect(harness.events.hasSources("voiceJoinQueued")).toBe(true)

        // Passive VOICE_JOIN_QUEUED clears the stale entry and detaches the passive watcher immediately
        harness.events.offer(
            "voiceJoinQueued",
            Object.freeze({ guildId: "100", channelId: "200", retryAfterMs: 500 }),
            48,
            0,
        )
        expect(harness.events.hasSources("voiceServerUpdate")).toBe(false)
        expect(harness.events.hasSources("voiceJoinQueued")).toBe(false)
        expect(harness.events.hasSources("gatewayError")).toBe(false)
        expect(harness.stateListeners.size).toBe(0)

        // Retrying the same stage channel (100, 200) succeeds with its fresh grant
        harness.setOnSubmit(() => {
            if (harness.submitted.length === 2) {
                harness.events.offer("voiceServerUpdate", retryGrant, 64, 0)
            }
        })
        const grant = await Effect.runPromise(
            joinVoiceAndWait(harness.host, { guildId: "100", channelId: "200" }, { timeoutMs: 2_000 }),
        )
        expect(grant.token).toBe("stage-passive-retry-tok")

        // Next join receiving GATEWAY_ERROR fails immediately with reason: "refused"
        harness.setOnSubmit(() => {
            if (harness.submitted.length === 3) {
                harness.events.offer(
                    "gatewayError",
                    { shardId: 0, d: { code: "STAGE_FULL", message: "stage is full" } },
                    32,
                    0,
                )
            }
        })
        const exit3 = await Effect.runPromiseExit(
            joinVoiceAndWait(harness.host, { guildId: "101", channelId: "201" }, { timeoutMs: 2_000 }),
        )
        expect(Exit.isFailure(exit3)).toBe(true)
        if (Exit.isFailure(exit3)) {
            const failure = exit3.cause.reasons[0]
            expect(failure?._tag).toBe("Fail")
            if (failure?._tag === "Fail") {
                expect(failure.error).toBeInstanceOf(VoiceError)
                expect(failure.error).toMatchObject({
                    operation: "voice.joinAndWait",
                    reason: "refused",
                    code: "voice.refused",
                    gatewayErrorCode: "STAGE_FULL",
                    guildId: "101",
                    shardId: 0,
                })
            }
        }
        harness.events.stop()
    })

    test("releases the shard permit immediately on VOICE_JOIN_QUEUED so a concurrent same-channel retry or other join never blocks behind Join 1's timeout", async () => {
        const harness = makeHost()
        const freshGrant: VoiceServerUpdate = Object.freeze({
            connectionId: "conn-concurrent-retry",
            channelId: "200",
            guildId: "100",
            endpoint: "wss://voice.fluxer.app",
            token: "concurrent-retry-tok",
            p2p: false,
            iceServers: Object.freeze([]),
            e2eeKey: null,
            fluxerVoice: false,
            regionId: null,
            mediaTransport: null,
            room: null,
            shard: null,
        })

        let firstSubmittedResolve!: () => void
        const firstSubmitted = new Promise<void>((resolve) => {
            firstSubmittedResolve = resolve
        })
        let secondSubmittedResolve!: () => void
        const secondSubmitted = new Promise<void>((resolve) => {
            secondSubmittedResolve = resolve
        })
        let thirdSubmittedResolve!: () => void
        const thirdSubmitted = new Promise<void>((resolve) => {
            thirdSubmittedResolve = resolve
        })

        harness.setOnSubmit(() => {
            if (harness.submitted.length === 1) {
                // Fluxer replies with VOICE_JOIN_QUEUED for Join 1 while Join 1 still has a 5s timeout remaining
                harness.events.offer(
                    "voiceJoinQueued",
                    Object.freeze({ guildId: "100", channelId: "200", retryAfterMs: 60_000 }),
                    48,
                    0,
                )
                firstSubmittedResolve()
            } else if (harness.submitted.length === 2) {
                secondSubmittedResolve()
            } else if (harness.submitted.length === 3) {
                thirdSubmittedResolve()
            }
        })

        // Start Join 1 with a long 5s timeout; it receives VOICE_JOIN_QUEUED and releases the shard permit immediately
        const fiber1 = Effect.runFork(
            joinVoiceAndWait(harness.host, { guildId: "100", channelId: "200" }, { timeoutMs: 5_000 }),
        )
        await firstSubmitted
        await new Promise((resolve) => setTimeout(resolve, 10))
        expect(fiber1.pollUnsafe()).toBeUndefined()

        // A concurrent join for another guild on the same shard acquires the permit immediately and its refusal does
        // not cross-fail Join 1 (Join 1 already stopped its errorSource on VOICE_JOIN_QUEUED)
        const otherGuildFiber = Effect.runFork(
            joinVoiceAndWait(harness.host, { guildId: "101", channelId: "201" }, { timeoutMs: 500 }),
        )
        await secondSubmitted
        harness.events.offer("gatewayError", { shardId: 0, d: { code: "STAGE_FULL", message: "other full" } }, 32, 0)
        const otherExit = await Effect.runPromiseExit(Fiber.join(otherGuildFiber))
        expect(Exit.isFailure(otherExit)).toBe(true)
        if (Exit.isFailure(otherExit) && otherExit.cause.reasons[0]?._tag === "Fail") {
            expect(otherExit.cause.reasons[0].error).toMatchObject({
                reason: "refused",
                gatewayErrorCode: "STAGE_FULL",
                guildId: "101",
            })
        }
        expect(fiber1.pollUnsafe()).toBeUndefined()

        // Concurrent same-channel retry Join 2 immediately acquires the shard permit, sends opcode 4 and resolves
        // with its fresh VOICE_SERVER_UPDATE without blocking on Join 1's remaining 5s timeout
        const retryFiber = Effect.runFork(
            joinVoiceAndWait(harness.host, { guildId: "100", channelId: "200" }, { timeoutMs: 500 }),
        )
        await thirdSubmitted
        expect(harness.submitted).toHaveLength(3)
        harness.events.offer("voiceServerUpdate", freshGrant, 64, 0)

        const retryGrant = await Effect.runPromise(Fiber.join(retryFiber))
        expect(retryGrant).toEqual(freshGrant)
        expect(await Effect.runPromise(Fiber.join(fiber1))).toEqual(freshGrant)
        expect(harness.events.hasSources("voiceServerUpdate")).toBe(false)
        expect(harness.events.hasSources("voiceJoinQueued")).toBe(false)
        expect(harness.events.hasSources("gatewayError")).toBe(false)
        expect(harness.stateListeners.size).toBe(0)
        harness.events.stop()
    })

    test("cancelling or interrupting a queued join while waiting or racing permit release never leaks the shard permit", async () => {
        const makeGrant = (guildId: string, channelId: string, token: string): VoiceServerUpdate =>
            Object.freeze({
                connectionId: `conn-${token}`,
                channelId,
                guildId,
                endpoint: "wss://voice.fluxer.app",
                token,
                p2p: false,
                iceServers: Object.freeze([]),
                e2eeKey: null,
                fluxerVoice: false,
                regionId: null,
                mediaTransport: null,
                room: null,
                shard: null,
            })

        // 1. Effect Fiber.interrupt: both while queued and racing permit release across tight microtask timings
        for (const mode of ["queued", "sync-release", "microtask-1", "microtask-2"] as const) {
            const harness = makeHost()
            let firstSubmittedResolve!: () => void
            const firstSubmitted = new Promise<void>((resolve) => {
                firstSubmittedResolve = resolve
            })
            harness.setOnSubmit(() => {
                if (harness.submitted.length === 1) firstSubmittedResolve()
            })

            const fiberA = Effect.runFork(
                joinVoiceAndWait(harness.host, { guildId: "100", channelId: "200" }, { timeoutMs: 2_000 }),
            )
            await firstSubmitted

            const fiberB = Effect.runFork(
                joinVoiceAndWait(harness.host, { guildId: "101", channelId: "201" }, { timeoutMs: 2_000 }),
            )
            await new Promise((resolve) => setTimeout(resolve, 10))
            expect(harness.submitted).toHaveLength(1)

            const grantA = makeGrant("100", "200", `a-${mode}`)
            if (mode === "queued") {
                await Effect.runPromise(Fiber.interrupt(fiberB))
                harness.events.offer("voiceServerUpdate", grantA, 64, 0)
            } else if (mode === "sync-release") {
                harness.events.offer("voiceServerUpdate", grantA, 64, 0)
                await Effect.runPromise(Fiber.interrupt(fiberB))
            } else if (mode === "microtask-1") {
                harness.events.offer("voiceServerUpdate", grantA, 64, 0)
                await Promise.resolve()
                await Effect.runPromise(Fiber.interrupt(fiberB))
            } else {
                harness.events.offer("voiceServerUpdate", grantA, 64, 0)
                await Promise.resolve()
                await Promise.resolve()
                await Effect.runPromise(Fiber.interrupt(fiberB))
            }
            expect(await Effect.runPromise(Fiber.join(fiberA))).toEqual(grantA)

            // If Join B managed to send opcode 4 before interruption, clear its stale grant before Join C
            if (harness.submitted.length === 2) {
                harness.events.offer("voiceServerUpdate", makeGrant("101", "201", `b-${mode}`), 64, 0)
            }

            const grantC = makeGrant("102", "202", `c-${mode}`)
            const submittedBeforeC = harness.submitted.length
            harness.setOnSubmit(() => {
                if (harness.submitted.length === submittedBeforeC + 1) {
                    harness.events.offer("voiceServerUpdate", grantC, 64, 0)
                }
            })
            const resultC = await Effect.runPromise(
                joinVoiceAndWait(harness.host, { guildId: "102", channelId: "202" }, { timeoutMs: 500 }),
            )
            expect(resultC).toEqual(grantC)
            expect(harness.submitted.length).toBe(submittedBeforeC + 1)
            expect(harness.events.hasSources("voiceServerUpdate")).toBe(false)
            expect(harness.events.hasSources("voiceJoinQueued")).toBe(false)
            expect(harness.events.hasSources("gatewayError")).toBe(false)
            expect(harness.stateListeners.size).toBe(0)
            harness.events.stop()
        }

        // 2. Default AbortController cancellation: both while queued and racing permit release
        for (const mode of ["queued", "sync-release", "microtask-1"] as const) {
            const harness = makeHost()
            let firstSubmittedResolve!: () => void
            const firstSubmitted = new Promise<void>((resolve) => {
                firstSubmittedResolve = resolve
            })
            harness.setOnSubmit(() => {
                if (harness.submitted.length === 1) firstSubmittedResolve()
            })

            const fiberA = Effect.runFork(
                joinVoiceAndWait(harness.host, { guildId: "100", channelId: "200" }, { timeoutMs: 2_000 }),
            )
            await firstSubmitted

            const controller = new AbortController()
            const promiseB = Effect.runPromiseExit(
                joinVoiceAndWait(
                    harness.host,
                    { guildId: "101", channelId: "201" },
                    { timeoutMs: 2_000, signal: controller.signal },
                    true,
                ),
                { signal: controller.signal },
            )
            await new Promise((resolve) => setTimeout(resolve, 10))
            expect(harness.submitted).toHaveLength(1)

            const grantA = makeGrant("100", "200", `abort-a-${mode}`)
            if (mode === "queued") {
                controller.abort()
                const exitB = await promiseB
                expect(Exit.isFailure(exitB)).toBe(true)
                harness.events.offer("voiceServerUpdate", grantA, 64, 0)
            } else if (mode === "sync-release") {
                harness.events.offer("voiceServerUpdate", grantA, 64, 0)
                controller.abort()
                const exitB = await promiseB
                expect(Exit.isFailure(exitB)).toBe(true)
            } else {
                harness.events.offer("voiceServerUpdate", grantA, 64, 0)
                await Promise.resolve()
                controller.abort()
                const exitB = await promiseB
                expect(Exit.isFailure(exitB)).toBe(true)
            }
            expect(await Effect.runPromise(Fiber.join(fiberA))).toEqual(grantA)

            if (harness.submitted.length === 2) {
                harness.events.offer("voiceServerUpdate", makeGrant("101", "201", `abort-b-${mode}`), 64, 0)
            }

            const grantC = makeGrant("102", "202", `abort-c-${mode}`)
            const submittedBeforeC = harness.submitted.length
            harness.setOnSubmit(() => {
                if (harness.submitted.length === submittedBeforeC + 1) {
                    harness.events.offer("voiceServerUpdate", grantC, 64, 0)
                }
            })
            const resultC = await Effect.runPromise(
                joinVoiceAndWait(harness.host, { guildId: "102", channelId: "202" }, { timeoutMs: 500 }),
            )
            expect(resultC).toEqual(grantC)
            expect(harness.submitted.length).toBe(submittedBeforeC + 1)
            expect(harness.events.hasSources("voiceServerUpdate")).toBe(false)
            expect(harness.events.hasSources("voiceJoinQueued")).toBe(false)
            expect(harness.events.hasSources("gatewayError")).toBe(false)
            expect(harness.stateListeners.size).toBe(0)
            harness.events.stop()
        }
    })

    test("same-tick late gatewayError, voiceServerUpdate or voiceJoinQueued after VOICE_JOIN_QUEUED still absorbs earlier stale joins", async () => {
        const makeGrant = (guildId: string, channelId: string, token: string): VoiceServerUpdate =>
            Object.freeze({
                connectionId: `conn-${token}`,
                channelId,
                guildId,
                endpoint: "wss://voice.fluxer.app",
                token,
                p2p: false,
                iceServers: Object.freeze([]),
                e2eeKey: null,
                fluxerVoice: false,
                regionId: null,
                mediaTransport: null,
                room: null,
                shard: null,
            })

        for (const lateKind of ["gatewayError", "voiceServerUpdate", "voiceJoinQueued"] as const) {
            const harness = makeHost()

            // Join 1 to (100, 200) times out after sending opcode 4, leaving one stale join on shard 0
            const exit1 = await Effect.runPromiseExit(
                joinVoiceAndWait(harness.host, { guildId: "100", channelId: "200" }, { timeoutMs: 25 }),
            )
            expect(Exit.isFailure(exit1)).toBe(true)

            let secondSubmittedResolve!: () => void
            const secondSubmitted = new Promise<void>((resolve) => {
                secondSubmittedResolve = resolve
            })
            let thirdSubmittedResolve!: () => void
            const thirdSubmitted = new Promise<void>((resolve) => {
                thirdSubmittedResolve = resolve
            })

            harness.setOnSubmit(() => {
                if (harness.submitted.length === 2) {
                    // Join 2 receives VOICE_JOIN_QUEUED followed in the exact same synchronous tick by Join 1's late reply
                    harness.events.offer(
                        "voiceJoinQueued",
                        Object.freeze({ guildId: "101", channelId: "201", retryAfterMs: 60_000 }),
                        48,
                        0,
                    )
                    if (lateKind === "gatewayError") {
                        harness.events.offer(
                            "gatewayError",
                            { shardId: 0, d: { code: "STAGE_FULL", message: "late join 1" } },
                            32,
                            0,
                        )
                    } else if (lateKind === "voiceServerUpdate") {
                        harness.events.offer("voiceServerUpdate", makeGrant("100", "200", "late-1"), 64, 0)
                    } else {
                        harness.events.offer(
                            "voiceJoinQueued",
                            Object.freeze({ guildId: "100", channelId: "200", retryAfterMs: 60_000 }),
                            48,
                            0,
                        )
                    }
                    secondSubmittedResolve()
                } else if (harness.submitted.length === 3) {
                    thirdSubmittedResolve()
                }
            })

            const fiber2 = Effect.runFork(
                joinVoiceAndWait(harness.host, { guildId: "101", channelId: "201" }, { timeoutMs: 2_000 }),
            )
            await secondSubmitted
            await new Promise((resolve) => setTimeout(resolve, 10))
            // Join 2 remains pending and unaffected by Join 1's late reply
            expect(fiber2.pollUnsafe()).toBeUndefined()

            // Join 3 acquires the released shard permit immediately and its VOICE_CHANNEL_FULL refusal must not be
            // swallowed by any leftover stale join from Join 1
            const fiber3 = Effect.runFork(
                joinVoiceAndWait(harness.host, { guildId: "102", channelId: "202" }, { timeoutMs: 500 }),
            )
            await thirdSubmitted
            harness.events.offer(
                "gatewayError",
                { shardId: 0, d: { code: "VOICE_CHANNEL_FULL", message: "join 3 full" } },
                32,
                0,
            )
            const exit3 = await Effect.runPromiseExit(Fiber.join(fiber3))
            expect(Exit.isFailure(exit3)).toBe(true)
            if (Exit.isFailure(exit3)) {
                const failure = exit3.cause.reasons[0]
                expect(failure?._tag).toBe("Fail")
                if (failure?._tag === "Fail") {
                    expect(failure.error).toBeInstanceOf(VoiceError)
                    expect(failure.error).toMatchObject({
                        operation: "voice.joinAndWait",
                        reason: "refused",
                        code: "voice.refused",
                        gatewayErrorCode: "VOICE_CHANNEL_FULL",
                        guildId: "102",
                        shardId: 0,
                    })
                }
            }

            // Join 2 still resolves cleanly once its own VOICE_SERVER_UPDATE arrives
            const grant2 = makeGrant("101", "201", `join2-${lateKind}`)
            harness.events.offer("voiceServerUpdate", grant2, 64, 0)
            expect(await Effect.runPromise(Fiber.join(fiber2))).toEqual(grant2)
            expect(harness.events.hasSources("voiceServerUpdate")).toBe(false)
            expect(harness.events.hasSources("voiceJoinQueued")).toBe(false)
            expect(harness.events.hasSources("gatewayError")).toBe(false)
            expect(harness.stateListeners.size).toBe(0)
            harness.events.stop()
        }
    })

    test("defers an opcode 12 refusal that consumes a stale join, reports refused on expiry while still tracking the expired join, clears it on VOICE_JOIN_QUEUED, and respects caller cancellation", async () => {
        const makeGrant = (guildId: string, channelId: string, token: string): VoiceServerUpdate =>
            Object.freeze({
                connectionId: `conn-${token}`,
                channelId,
                guildId,
                endpoint: "wss://voice.fluxer.app",
                token,
                p2p: false,
                iceServers: Object.freeze([]),
                e2eeKey: null,
                fluxerVoice: false,
                regionId: null,
                mediaTransport: null,
                room: null,
                shard: null,
            })

        // 1. Join 1 times out unanswered (silent Fluxer refusal); Join 2 sends opcode 4 and receives STAGE_FULL with no
        // further reply -> Join 2 fails with refused(STAGE_FULL) at deadline while keeping Join 2 tracked so a late
        // refusal from Join 2 cannot fail Join 3 immediately
        const h1 = makeHost()
        const exit1 = await Effect.runPromiseExit(
            joinVoiceAndWait(h1.host, { guildId: "100", channelId: "200" }, { timeoutMs: 25 }),
        )
        expect(Exit.isFailure(exit1)).toBe(true)
        if (Exit.isFailure(exit1) && exit1.cause.reasons[0]?._tag === "Fail")
            expect(exit1.cause.reasons[0].error).toMatchObject({ reason: "timeout", guildId: "100" })

        let join2SubmittedResolve!: () => void
        const join2Submitted = new Promise<void>((resolve) => {
            join2SubmittedResolve = resolve
        })
        let join3SubmittedResolve!: () => void
        const join3Submitted = new Promise<void>((resolve) => {
            join3SubmittedResolve = resolve
        })
        h1.setOnSubmit(() => {
            if (h1.submitted.length === 2) join2SubmittedResolve()
            else if (h1.submitted.length === 3) join3SubmittedResolve()
        })

        const fiber2 = Effect.runFork(
            joinVoiceAndWait(h1.host, { guildId: "101", channelId: "201" }, { timeoutMs: 40 }),
        )
        await join2Submitted
        h1.events.offer("gatewayError", { shardId: 0, d: { code: "STAGE_FULL", message: "stage is full" } }, 32, 0)
        // Deferred while waiting in case Join 2's own reply still arrives
        expect(fiber2.pollUnsafe()).toBeUndefined()

        const exit2 = await Effect.runPromiseExit(Fiber.join(fiber2))
        expect(Exit.isFailure(exit2)).toBe(true)
        if (Exit.isFailure(exit2)) {
            const failure = exit2.cause.reasons[0]
            expect(failure?._tag).toBe("Fail")
            if (failure?._tag === "Fail") {
                expect(failure.error).toBeInstanceOf(VoiceError)
                expect(failure.error).toMatchObject({
                    operation: "voice.joinAndWait",
                    reason: "refused",
                    code: "voice.refused",
                    gatewayErrorCode: "STAGE_FULL",
                    guildId: "101",
                    shardId: 0,
                })
            }
        }
        // Join 2 remains tracked via the passive watcher because the deferred refusal may have belonged to Join 1
        expect(h1.events.hasSources("gatewayError")).toBe(true)

        // If Join 2's own late refusal arrives while Join 3 is waiting, it must NOT fail Join 3 before Join 3's grant
        const fiber3 = Effect.runFork(
            joinVoiceAndWait(h1.host, { guildId: "102", channelId: "202" }, { timeoutMs: 2_000 }),
        )
        await join3Submitted
        h1.events.offer(
            "gatewayError",
            { shardId: 0, d: { code: "VOICE_CHANNEL_FULL", message: "late join 2 refusal" } },
            32,
            0,
        )
        await new Promise((resolve) => setTimeout(resolve, 10))
        expect(fiber3.pollUnsafe()).toBeUndefined()

        const grant3 = makeGrant("102", "202", "join3-after-late-join2")
        h1.events.offer("voiceServerUpdate", grant3, 64, 0)
        expect(await Effect.runPromise(Fiber.join(fiber3))).toEqual(grant3)
        expect(h1.events.hasSources("voiceServerUpdate")).toBe(false)
        expect(h1.events.hasSources("voiceJoinQueued")).toBe(false)
        expect(h1.events.hasSources("gatewayError")).toBe(false)
        expect(h1.stateListeners.size).toBe(0)
        h1.events.stop()

        // 1b. After an unanswered join and a genuine STAGE_FULL on the same stage channel, retrying the same stage
        // channel accepts its own fresh grant on the very first retry without discarding it or looping into timeouts
        const h1b = makeHost()
        await Effect.runPromiseExit(joinVoiceAndWait(h1b.host, { guildId: "100", channelId: "200" }, { timeoutMs: 25 }))
        let h1bJoin2SubmittedResolve!: () => void
        const h1bJoin2Submitted = new Promise<void>((resolve) => {
            h1bJoin2SubmittedResolve = resolve
        })
        const sameStageGrant = makeGrant("100", "200", "same-stage-fresh-retry")
        h1b.setOnSubmit(() => {
            if (h1b.submitted.length === 2) h1bJoin2SubmittedResolve()
            else if (h1b.submitted.length === 3) h1b.events.offer("voiceServerUpdate", sameStageGrant, 64, 0)
        })
        const h1bFiber2 = Effect.runFork(
            joinVoiceAndWait(h1b.host, { guildId: "100", channelId: "200" }, { timeoutMs: 40 }),
        )
        await h1bJoin2Submitted
        h1b.events.offer("gatewayError", { shardId: 0, d: { code: "STAGE_FULL", message: "stage full" } }, 32, 0)
        const h1bExit2 = await Effect.runPromiseExit(Fiber.join(h1bFiber2))
        expect(Exit.isFailure(h1bExit2)).toBe(true)
        if (Exit.isFailure(h1bExit2) && h1bExit2.cause.reasons[0]?._tag === "Fail") {
            expect(h1bExit2.cause.reasons[0].error).toMatchObject({
                reason: "refused",
                gatewayErrorCode: "STAGE_FULL",
                guildId: "100",
            })
        }
        const retryResult = await Effect.runPromise(
            joinVoiceAndWait(h1b.host, { guildId: "100", channelId: "200" }, { timeoutMs: 500 }),
        )
        expect(retryResult).toEqual(sameStageGrant)
        // One of the first two joins was refused, so the other one's late answer is the last that can come
        h1b.events.offer("gatewayError", { shardId: 0, d: { code: "STAGE_FULL", message: "stage full" } }, 32, 0)
        expect(h1b.events.hasSources("voiceServerUpdate")).toBe(false)
        expect(h1b.events.hasSources("voiceJoinQueued")).toBe(false)
        expect(h1b.events.hasSources("gatewayError")).toBe(false)
        expect(h1b.stateListeners.size).toBe(0)
        h1b.events.stop()

        // 2. Late STAGE_FULL followed by Join 2's VOICE_JOIN_QUEUED clears the deferred refusal, so a later expiry
        // reports timeout (NOT STAGE_FULL) and leaves zero listeners
        const h2 = makeHost()
        await Effect.runPromiseExit(joinVoiceAndWait(h2.host, { guildId: "100", channelId: "200" }, { timeoutMs: 25 }))
        let h2Join2SubmittedResolve!: () => void
        const h2Join2Submitted = new Promise<void>((resolve) => {
            h2Join2SubmittedResolve = resolve
        })
        h2.setOnSubmit(() => {
            if (h2.submitted.length === 2) h2Join2SubmittedResolve()
        })
        const h2Fiber2 = Effect.runFork(
            joinVoiceAndWait(h2.host, { guildId: "101", channelId: "201" }, { timeoutMs: 40 }),
        )
        await h2Join2Submitted
        h2.events.offer("gatewayError", { shardId: 0, d: { code: "STAGE_FULL", message: "late join 1" } }, 32, 0)
        h2.events.offer(
            "voiceJoinQueued",
            Object.freeze({ guildId: "101", channelId: "201", retryAfterMs: 500 }),
            48,
            0,
        )
        const h2Exit2 = await Effect.runPromiseExit(Fiber.join(h2Fiber2))
        expect(Exit.isFailure(h2Exit2)).toBe(true)
        if (Exit.isFailure(h2Exit2) && h2Exit2.cause.reasons[0]?._tag === "Fail") {
            expect(h2Exit2.cause.reasons[0].error).toMatchObject({
                operation: "voice.joinAndWait",
                reason: "timeout",
                code: "voice.timeout",
                guildId: "101",
                shardId: 0,
            })
        }
        expect(h2.events.hasSources("voiceServerUpdate")).toBe(false)
        expect(h2.events.hasSources("voiceJoinQueued")).toBe(false)
        expect(h2.events.hasSources("gatewayError")).toBe(false)
        expect(h2.stateListeners.size).toBe(0)
        h2.events.stop()

        // 3. Caller cancellation via Fiber.interrupt and AbortController while a refusal is deferred still cancels
        // rather than reporting refused, and hands off the shard permit cleanly
        for (const cancelMode of ["interrupt", "abort"] as const) {
            const h3 = makeHost()
            await Effect.runPromiseExit(
                joinVoiceAndWait(h3.host, { guildId: "100", channelId: "200" }, { timeoutMs: 25 }),
            )
            let h3Join2SubmittedResolve!: () => void
            const h3Join2Submitted = new Promise<void>((resolve) => {
                h3Join2SubmittedResolve = resolve
            })
            const grant3 = makeGrant("102", "202", `after-cancel-${cancelMode}`)
            h3.setOnSubmit(() => {
                if (h3.submitted.length === 2) h3Join2SubmittedResolve()
                else if (h3.submitted.length === 3) h3.events.offer("voiceServerUpdate", grant3, 64, 0)
            })

            if (cancelMode === "interrupt") {
                const fiber = Effect.runFork(
                    joinVoiceAndWait(h3.host, { guildId: "101", channelId: "201" }, { timeoutMs: 2_000 }),
                )
                await h3Join2Submitted
                h3.events.offer("gatewayError", { shardId: 0, d: { code: "STAGE_FULL", message: "deferred" } }, 32, 0)
                const cancelExit = await Effect.runPromise(
                    Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber))),
                )
                expect(Exit.isFailure(cancelExit)).toBe(true)
                if (Exit.isFailure(cancelExit)) {
                    expect(cancelExit.cause.reasons.every((reason) => reason._tag === "Interrupt")).toBe(true)
                }
            } else {
                const controller = new AbortController()
                const pending = Effect.runPromiseExit(
                    joinVoiceAndWait(
                        h3.host,
                        { guildId: "101", channelId: "201" },
                        { timeoutMs: 2_000, signal: controller.signal },
                        true,
                    ),
                    { signal: controller.signal },
                )
                await h3Join2Submitted
                h3.events.offer("gatewayError", { shardId: 0, d: { code: "STAGE_FULL", message: "deferred" } }, 32, 0)
                controller.abort()
                const cancelExit = await pending
                expect(Exit.isFailure(cancelExit)).toBe(true)
                if (Exit.isFailure(cancelExit)) {
                    expect(cancelExit.cause.reasons.every((reason) => reason._tag === "Interrupt")).toBe(true)
                }
            }

            // Next join acquires the released shard permit immediately and succeeds
            const result3 = await Effect.runPromise(
                joinVoiceAndWait(h3.host, { guildId: "102", channelId: "202" }, { timeoutMs: 500 }),
            )
            expect(result3).toEqual(grant3)
            h3.setShardState("Closed")
            expect(h3.events.hasSources("voiceServerUpdate")).toBe(false)
            expect(h3.events.hasSources("voiceJoinQueued")).toBe(false)
            expect(h3.events.hasSources("gatewayError")).toBe(false)
            expect(h3.stateListeners.size).toBe(0)
            h3.events.stop()
        }
    })

    test("absorbs a timed-out same-channel retry's late VOICE_SERVER_UPDATE so an earlier queued join only resolves on a fresh grant", async () => {
        const makeGrant = (token: string): VoiceServerUpdate =>
            Object.freeze({
                connectionId: `conn-${token}`,
                channelId: "200",
                guildId: "100",
                endpoint: "wss://voice.fluxer.app",
                token,
                p2p: false,
                iceServers: Object.freeze([]),
                e2eeKey: null,
                fluxerVoice: false,
                regionId: null,
                mediaTransport: null,
                room: null,
                shard: null,
            })

        // 1. Queued Join 1 + timed-out same-channel retry Join 2 -> late staleGrant is absorbed without resolving Join 1
        const h1 = makeHost()
        let firstSubmittedResolve!: () => void
        const firstSubmitted = new Promise<void>((resolve) => {
            firstSubmittedResolve = resolve
        })
        h1.setOnSubmit(() => {
            if (h1.submitted.length === 1) {
                h1.events.offer(
                    "voiceJoinQueued",
                    Object.freeze({ guildId: "100", channelId: "200", retryAfterMs: 60_000 }),
                    48,
                    0,
                )
                firstSubmittedResolve()
            }
        })

        const fiber1 = Effect.runFork(
            joinVoiceAndWait(h1.host, { guildId: "100", channelId: "200" }, { timeoutMs: 5_000 }),
        )
        await firstSubmitted
        await new Promise((resolve) => setTimeout(resolve, 10))
        expect(fiber1.pollUnsafe()).toBeUndefined()

        // Join 2 retries the exact same (100, 200) channel and times out, recording a stale join and passive watcher
        const exit2 = await Effect.runPromiseExit(
            joinVoiceAndWait(h1.host, { guildId: "100", channelId: "200" }, { timeoutMs: 25 }),
        )
        expect(Exit.isFailure(exit2)).toBe(true)
        if (Exit.isFailure(exit2) && exit2.cause.reasons[0]?._tag === "Fail")
            expect(exit2.cause.reasons[0].error).toMatchObject({ reason: "timeout", guildId: "100" })
        expect(h1.events.hasSources("gatewayError")).toBe(true)
        expect(h1.events.hasSources("voiceJoinQueued")).toBe(true)

        // Late VOICE_SERVER_UPDATE for (100, 200) must be absorbed by Join 2's stale entry and NOT resolve Join 1
        const staleGrant = makeGrant("stale-retry-grant")
        h1.events.offer("voiceServerUpdate", staleGrant, 64, 0)
        await new Promise((resolve) => setTimeout(resolve, 10))
        expect(fiber1.pollUnsafe()).toBeUndefined()
        // Passive watcher detached once staleJoins emptied, leaving only Join 1's grantSource
        expect(h1.events.hasSources("gatewayError")).toBe(false)
        expect(h1.events.hasSources("voiceJoinQueued")).toBe(false)
        expect(h1.events.hasSources("voiceServerUpdate")).toBe(true)

        // Fresh VOICE_SERVER_UPDATE resolves Join 1 cleanly and leaves zero listeners
        const freshGrant = makeGrant("fresh-grant")
        h1.events.offer("voiceServerUpdate", freshGrant, 64, 0)
        expect(await Effect.runPromise(Fiber.join(fiber1))).toEqual(freshGrant)
        expect(h1.events.hasSources("voiceServerUpdate")).toBe(false)
        expect(h1.events.hasSources("voiceJoinQueued")).toBe(false)
        expect(h1.events.hasSources("gatewayError")).toBe(false)
        expect(h1.stateListeners.size).toBe(0)
        h1.events.stop()

        // 2. Queued Join 1 + timed-out retry Join 2 + active retry Join 3 -> Join 2's late staleGrant is absorbed for
        // BOTH Join 1 and Join 3 without double-consuming, then freshGrant resolves both cleanly
        const h2 = makeHost()
        let h2FirstResolve!: () => void
        const h2First = new Promise<void>((resolve) => {
            h2FirstResolve = resolve
        })
        let h2ThirdResolve!: () => void
        const h2Third = new Promise<void>((resolve) => {
            h2ThirdResolve = resolve
        })
        h2.setOnSubmit(() => {
            if (h2.submitted.length === 1) {
                h2.events.offer(
                    "voiceJoinQueued",
                    Object.freeze({ guildId: "100", channelId: "200", retryAfterMs: 60_000 }),
                    48,
                    0,
                )
                h2FirstResolve()
            } else if (h2.submitted.length === 3) {
                h2ThirdResolve()
            }
        })

        const q1 = Effect.runFork(joinVoiceAndWait(h2.host, { guildId: "100", channelId: "200" }, { timeoutMs: 5_000 }))
        await h2First
        await new Promise((resolve) => setTimeout(resolve, 10))
        await Effect.runPromiseExit(joinVoiceAndWait(h2.host, { guildId: "100", channelId: "200" }, { timeoutMs: 25 }))

        const retry3 = Effect.runFork(
            joinVoiceAndWait(h2.host, { guildId: "100", channelId: "200" }, { timeoutMs: 2_000 }),
        )
        await h2Third

        h2.events.offer("voiceServerUpdate", makeGrant("stale-for-both"), 64, 0)
        await new Promise((resolve) => setTimeout(resolve, 10))
        expect(q1.pollUnsafe()).toBeUndefined()
        expect(retry3.pollUnsafe()).toBeUndefined()

        const freshBoth = makeGrant("fresh-for-both")
        h2.events.offer("voiceServerUpdate", freshBoth, 64, 0)
        expect(await Effect.runPromise(Fiber.join(retry3))).toEqual(freshBoth)
        expect(await Effect.runPromise(Fiber.join(q1))).toEqual(freshBoth)
        expect(h2.events.hasSources("voiceServerUpdate")).toBe(false)
        expect(h2.events.hasSources("voiceJoinQueued")).toBe(false)
        expect(h2.events.hasSources("gatewayError")).toBe(false)
        expect(h2.stateListeners.size).toBe(0)
        h2.events.stop()
    })
})

describe("READY.rtc_regions, voice read helpers and VoiceChannel.rtcP2p", () => {
    test("BotIdentity decodes and freezes READY.rtc_regions and preserves previous snapshot on malformed updates", async () => {
        const identity = new BotIdentity()
        expect(await Effect.runPromise(identity.getRtcRegions())).toEqual([])

        identity.observeReady(
            {
                rtc_regions: [
                    { id: "us-east", name: "US East", emoji: "🇺🇸" },
                    { id: "eu-west", name: "EU West", emoji: "🇪🇺" },
                ],
            },
            0,
        )
        const regions = await Effect.runPromise(identity.getRtcRegions())
        expect(regions).toEqual([
            { id: "us-east", name: "US East", emoji: "🇺🇸" },
            { id: "eu-west", name: "EU West", emoji: "🇪🇺" },
        ])
        expect(Object.isFrozen(regions)).toBe(true)
        expect(Object.isFrozen(regions[0])).toBe(true)

        // Malformed or omitted rtc_regions keeps previous snapshot
        identity.observeReady({ rtc_regions: [{ id: 123 }] }, 0)
        expect(await Effect.runPromise(identity.getRtcRegions())).toEqual(regions)
        identity.observeReady({}, 0)
        expect(await Effect.runPromise(identity.getRtcRegions())).toEqual(regions)

        const readHost = {
            state: { closingOrClosed: () => false },
            voiceStates: undefined,
            getRtcRegions: () => identity.getRtcRegions(),
        }
        expect(await Effect.runPromise(getVoiceRegions(readHost))).toEqual(regions)
        expect(await Effect.runPromise(getCachedVoiceState(readHost, "100", "conn-1"))).toBeUndefined()
        expect(await Effect.runPromise(getCachedGuildVoiceStates(readHost, "100"))).toEqual([])
        expect(await Effect.runPromise(getCachedChannelVoiceStates(readHost, "100", "200"))).toEqual([])
        expect(await Effect.runPromise(getCachedUserVoiceStates(readHost, "100", "300"))).toEqual([])

        // On a closed client, voice.getState validates guildId and connectionId before reporting ClientClosedError,
        // matching getGuildStates, getChannelStates and getUserStates
        const closedHost = {
            state: { closingOrClosed: () => true },
            voiceStates: undefined,
            getRtcRegions: () => identity.getRtcRegions(),
        }
        const badGuildExit = await Effect.runPromiseExit(getCachedVoiceState(closedHost, "not-a-snowflake", "conn-1"))
        expect(Exit.isFailure(badGuildExit)).toBe(true)
        if (Exit.isFailure(badGuildExit) && badGuildExit.cause.reasons[0]?._tag === "Fail") {
            expect(badGuildExit.cause.reasons[0].error).toBeInstanceOf(VoiceError)
            expect(badGuildExit.cause.reasons[0].error).toMatchObject({
                operation: "voice.getState",
                reason: "input",
                inputValidation: expect.objectContaining({ path: "guildId" }),
            })
        }

        const badConnExit = await Effect.runPromiseExit(getCachedVoiceState(closedHost, "100", ""))
        expect(Exit.isFailure(badConnExit)).toBe(true)
        if (Exit.isFailure(badConnExit) && badConnExit.cause.reasons[0]?._tag === "Fail") {
            expect(badConnExit.cause.reasons[0].error).toBeInstanceOf(VoiceError)
            expect(badConnExit.cause.reasons[0].error).toMatchObject({
                operation: "voice.getState",
                reason: "input",
                inputValidation: expect.objectContaining({ path: "connectionId" }),
            })
        }

        const validClosedExit = await Effect.runPromiseExit(getCachedVoiceState(closedHost, "100", "conn-1"))
        expect(Exit.isFailure(validClosedExit)).toBe(true)
        if (Exit.isFailure(validClosedExit) && validClosedExit.cause.reasons[0]?._tag === "Fail") {
            expect(validClosedExit.cause.reasons[0].error).toBeInstanceOf(ClientClosedError)
        }
    })

    test("VoiceChannel decodes rtc_p2p and allows rtcP2p on edit only", () => {
        const decoded = decodeGuildChannel({
            id: "200",
            guild_id: "100",
            type: ChannelType.Voice,
            name: "Lounge",
            rtc_region: "us-east",
            rtc_p2p: true,
        })
        expect(decoded).toMatchObject({ type: ChannelType.Voice, rtcRegion: "us-east", rtcP2p: true })
        expect(
            decodeGuildChannel({ id: "200", guild_id: "100", type: ChannelType.Voice, name: "Bad", rtc_p2p: "yes" }),
        ).toBeUndefined()

        const edit = channelEdit("200", { rtcP2p: true })
        expect(edit).not.toHaveProperty("detail")
        if ("json" in edit) expect(JSON.parse(edit.json!)).toEqual({ rtc_p2p: true })

        const badEdit = channelEdit("200", { rtcP2p: "yes" as unknown as boolean })
        expect(badEdit).toHaveProperty("detail.path", "rtcP2p")

        const badCreate = channelCreate("100", {
            type: ChannelType.Voice,
            name: "Voice",
            rtcP2p: true,
        } as unknown as Parameters<typeof channelCreate>[1])
        expect(badCreate).toHaveProperty("detail.constraint", "allowedFields")
    })

    test("malformed CHANNEL_DELETE and VOICE_STATE_UPDATE without guild_id evict voiceStates and preserve live-touch fences", () => {
        const cache = new VoiceStateCache({ maxEntries: 32, maxBytes: 65_536, maxAgeMs: null }, () => 0)
        const userCache = new UserCache({}, () => 0)
        const caches = {
            cache: undefined,
            resources: undefined,
            channelCache: undefined,
            userCache,
            voiceStates: cache,
            logging: { log: () => undefined } as never,
            botUserId: undefined,
            botUser: undefined,
        }
        const s1 = makeVoiceState({ guildId: "100", channelId: "200", userId: "300", connectionId: "conn-1" })
        const s2 = makeVoiceState({ guildId: "100", channelId: "201", userId: "301", connectionId: "conn-2" })
        cache.upsert(s1)
        cache.upsert(s2)

        // 1. Malformed CHANNEL_DELETE without guild_id but with readable channel id evicts only that channel and fences it
        invalidateDispatch(caches, "CHANNEL_DELETE", { id: "200" })
        expect(cache.peek("100", "conn-1")).toBeUndefined()
        expect(cache.peek("100", "conn-2")).toEqual(s2)
        const rehydrateChannel = cache.importEntries(
            [{ key: voiceStateCacheKey("100", "conn-1"), value: s1, expiresAt: null }],
            { overwriteExisting: false, wallNow: 0 },
        )
        expect(rehydrateChannel.imported).toBe(0)
        expect(cache.peek("100", "conn-1")).toBeUndefined()

        // 2. Malformed CHANNEL_DELETE without guild_id or readable id gaps voiceStates while preserving live-touch fences
        invalidateDispatch(caches, "CHANNEL_DELETE", { bad: true })
        expect(cache.peek("100", "conn-2")).toBeUndefined()
        const rehydrateAfterUnreadable = cache.importEntries(
            [{ key: voiceStateCacheKey("100", "conn-2"), value: s2, expiresAt: null }],
            { overwriteExisting: false, wallNow: 0 },
        )
        expect(rehydrateAfterUnreadable.imported).toBe(0)

        // 3. Malformed VOICE_STATE_UPDATE without guild_id calls gap() (clearing entries WITHOUT wiping live-touch fences)
        const freshCache = new VoiceStateCache({ maxEntries: 32, maxBytes: 65_536, maxAgeMs: null }, () => 0)
        const s3 = makeVoiceState({ guildId: "100", channelId: "202", userId: "302", connectionId: "conn-3" })
        freshCache.upsert(s3)
        invalidateDispatch({ ...caches, voiceStates: freshCache }, "VOICE_STATE_UPDATE", { channel_id: "202" })
        expect(freshCache.peek("100", "conn-3")).toBeUndefined()
        const blocked = freshCache.importEntries(
            [
                {
                    key: voiceStateCacheKey("100", "conn-new"),
                    value: makeVoiceState({
                        guildId: "100",
                        channelId: "202",
                        userId: "303",
                        connectionId: "conn-new",
                    }),
                    expiresAt: null,
                },
            ],
            { overwriteExisting: false, wallNow: 0 },
        )
        expect(blocked.imported).toBe(0)
        expect(freshCache.peek("100", "conn-new")).toBeUndefined()
    })
})
