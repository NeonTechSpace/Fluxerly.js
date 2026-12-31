/*
 * Plain voice commands beside joinVoiceAndWait, and queued joins that are sent again.
 * One in-memory shard, a real EventBus and TestClock, so a call that ends without moving time ended at once
 */
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Random from "effect/Random"
import { TestClock } from "effect/testing"
import { describe, expect, test } from "vitest"
import type { ConnectionState } from "#sdk/client"
import type { VoiceServerUpdate } from "#sdk/voice"
import { nowMs } from "../../src/internal/clock.js"
import type { GatewayVoiceStateUpdate } from "../../src/internal/decode/voice.js"
import { EventBus } from "../../src/internal/events.js"
import type { SubmitFailure } from "../../src/internal/gateway/commands.js"
import {
    joinVoiceAndWait,
    reportsVoiceRefusal,
    submitVoiceState,
    type VoiceJoinWaitHost,
} from "../../src/internal/voice-workflow.js"

const guildId = "100"
const waited = "200"
const other = "201"
const third = "202"

function makeShard() {
    const events = new EventBus()
    const listeners = new Set<(state: ConnectionState) => void>()
    const sentChannels: (string | null)[] = []
    let state: ConnectionState = "Connected"
    /** What happens after a frame left and before its send completes */
    let duringSend: Effect.Effect<void> = Effect.void
    const connect =
        () =>
        (_op: number, d: unknown, sent?: () => void): Effect.Effect<void, SubmitFailure> =>
            Effect.sync(() => {
                sentChannels.push((d as GatewayVoiceStateUpdate).channel_id)
                sent?.()
            }).pipe(Effect.andThen(Effect.suspend(() => duringSend)))
    let submit = connect()
    let sessionEpoch = 1
    const host: VoiceJoinWaitHost = {
        state: {
            closingOrClosed: () => false,
            plan: { totalShards: 1 },
            shards: new Map([
                [
                    0,
                    {
                        get state() {
                            return state
                        },
                        get sessionEpoch() {
                            return sessionEpoch
                        },
                        get submit() {
                            return submit
                        },
                    },
                ],
            ]),
            subscribeGateway: (_guildId, listener) => {
                listeners.add(listener)
                listener(state)
                return () => {
                    listeners.delete(listener)
                }
            },
        },
        events,
    }
    const settle = Effect.gen(function* () {
        for (let turn = 0; turn < 4; turn++) yield* TestClock.adjust(0)
    })
    return {
        sentChannels,
        duringSend: (effect: Effect.Effect<void>) => {
            duringSend = effect
        },
        /** Whether the log may stay quiet about the next refusal, as the client asks before it delivers one */
        reported: (code: string) =>
            Clock.clockWith((clock) =>
                Effect.sync(
                    () =>
                        events.hasApplicationSources("gatewayError") ||
                        reportsVoiceRefusal(host.state, 0, { code }, nowMs(clock)),
                ),
            ),
        listening: () =>
            events.hasSources("voiceServerUpdate") ||
            events.hasSources("voiceJoinQueued") ||
            events.hasSources("gatewayError") ||
            listeners.size > 0,
        /** What voice.join and voice.updateState send */
        plain: (channelId: string, extra: Partial<GatewayVoiceStateUpdate> = {}) =>
            submitVoiceState(host, 0, submit, {
                guild_id: guildId,
                channel_id: channelId,
                self_mute: false,
                self_deaf: false,
                ...extra,
            }),
        join: (channelId: string, timeoutMs = 15_000) =>
            Effect.forkChild(Effect.result(joinVoiceAndWait(host, { guildId, channelId }, { timeoutMs }))).pipe(
                Effect.tap(settle),
            ),
        grant: (channelId: string, connectionId: string) => {
            const update: VoiceServerUpdate = Object.freeze({
                connectionId,
                channelId,
                guildId,
                endpoint: "wss://voice.fluxer.app",
                token: `token-${connectionId}`,
                p2p: false,
                iceServers: Object.freeze([]),
                e2eeKey: null,
                fluxerVoice: false,
                regionId: null,
                mediaTransport: null,
                room: null,
                shard: null,
            })
            return Effect.sync(() => events.offer("voiceServerUpdate", update, 64, 0)).pipe(Effect.andThen(settle))
        },
        /** The notice that a connection's server on the new voice system is gone */
        serverGone: (channelId: string, connectionId: string) => {
            const update: VoiceServerUpdate = Object.freeze({
                connectionId,
                channelId,
                guildId,
                endpoint: null,
                token: null,
                p2p: false,
                iceServers: Object.freeze([]),
                e2eeKey: null,
                fluxerVoice: true,
                regionId: null,
                mediaTransport: null,
                room: null,
                shard: null,
            })
            return Effect.sync(() => events.offer("voiceServerUpdate", update, 64, 0)).pipe(Effect.andThen(settle))
        },
        queued: (channelId: string, retryAfterMs: number) =>
            Effect.sync(() =>
                events.offer("voiceJoinQueued", Object.freeze({ guildId, channelId, retryAfterMs }), 48, 0),
            ).pipe(Effect.andThen(settle)),
        refuse: (code: string) =>
            Effect.sync(() => events.offer("gatewayError", { shardId: 0, d: { code, message: code } }, 32, 0)).pipe(
                Effect.andThen(settle),
            ),
        /** Lose the connection and come back with a Resume, or with a new session */
        reconnect: (session: "resumed" | "new") => {
            state = "Recovering"
            for (const listener of [...listeners]) listener(state)
            submit = connect()
            if (session === "new") sessionEpoch += 1
            state = "Connected"
        },
        advance: (ms: number) => TestClock.adjust(ms).pipe(Effect.andThen(settle)),
    }
}

/** Run one scenario on its own shard, with every random delay fixed by the seed */
const scenario = (run: (shard: ReturnType<typeof makeShard>) => Effect.Effect<void, SubmitFailure>) =>
    Effect.runPromise(
        Effect.suspend(() => run(makeShard())).pipe(
            Random.withSeed("voice"),
            Effect.provide(TestClock.layer({ warningDelay: "10 seconds" })),
        ),
    )

const granted = (connectionId: string) => ({ _tag: "Success", success: { connectionId } })
const refused = (gatewayErrorCode: string) => ({ _tag: "Failure", failure: { reason: "refused", gatewayErrorCode } })
const failed = (reason: string) => ({ _tag: "Failure", failure: { reason } })

describe("a voice server that is gone", () => {
    test("its notice for a channel answers neither a waiting join nor a plain one there", () =>
        scenario((shard) =>
            Effect.gen(function* () {
                yield* shard.plain(other)
                const join = yield* shard.join(waited)
                yield* shard.serverGone(waited, "lost")
                yield* shard.serverGone(other, "lost-too")
                expect(join.pollUnsafe()).toBeUndefined()
                // Whose refusal this is stays open while the plain join has no answer of its own
                yield* shard.refuse("VOICE_PERMISSION_DENIED")
                expect(join.pollUnsafe()).toBeUndefined()
                yield* shard.grant(waited, "next")
                expect(yield* Fiber.join(join)).toMatchObject(granted("next"))
            }),
        ))

    test("its notice leaves a plain join open when nothing waits", () =>
        scenario((shard) =>
            Effect.gen(function* () {
                yield* shard.plain(other)
                yield* shard.serverGone(other, "lost")
                expect(shard.listening()).toBe(true)
                const wait = yield* shard.join(waited)
                yield* shard.refuse("VOICE_PERMISSION_DENIED")
                expect(wait.pollUnsafe()).toBeUndefined()
                yield* shard.grant(other, "plain")
                expect(yield* Fiber.join(wait)).toMatchObject(refused("VOICE_PERMISSION_DENIED"))
            }),
        ))
})

describe("plain voice commands beside joinVoiceAndWait", () => {
    test("a plain join granted before the first wait on the shard leaves a refusal of that wait clear", () =>
        scenario((shard) =>
            Effect.gen(function* () {
                yield* shard.plain(other)
                yield* shard.grant(other, "plain")
                expect(shard.listening()).toBe(false)
                const refusedWait = yield* shard.join(waited)
                const next = yield* shard.join(third)
                yield* shard.refuse("VOICE_PERMISSION_DENIED")
                expect(refusedWait.pollUnsafe()).toBeDefined()
                expect(yield* Fiber.join(refusedWait)).toMatchObject(refused("VOICE_PERMISSION_DENIED"))
                expect(shard.sentChannels).toEqual([other, waited, third])
                yield* shard.grant(third, "next")
                expect(yield* Fiber.join(next)).toMatchObject(granted("next"))
            }),
        ))

    test("a reply that arrives while a plain join is still being sent is counted", () =>
        scenario((shard) =>
            Effect.gen(function* () {
                shard.duringSend(shard.grant(other, "at-once"))
                yield* shard.plain(other)
                shard.duringSend(Effect.void)
                expect(shard.listening()).toBe(false)
                const wait = yield* shard.join(waited)
                yield* shard.refuse("VOICE_CHANNEL_FULL")
                expect(wait.pollUnsafe()).toBeDefined()
                expect(yield* Fiber.join(wait)).toMatchObject(refused("VOICE_CHANNEL_FULL"))
            }),
        ))

    test("the grant of the other join shows that a deferred refusal was the waiting join's own", () =>
        scenario((shard) =>
            Effect.gen(function* () {
                yield* shard.plain(other)
                const wait = yield* shard.join(waited)
                const next = yield* shard.join(third)
                yield* shard.refuse("VOICE_PERMISSION_DENIED")
                expect(wait.pollUnsafe()).toBeUndefined()
                yield* shard.grant(other, "plain")
                expect(wait.pollUnsafe()).toBeDefined()
                expect(yield* Fiber.join(wait)).toMatchObject(refused("VOICE_PERMISSION_DENIED"))
                yield* shard.grant(third, "next")
                expect(yield* Fiber.join(next)).toMatchObject(granted("next"))
                expect(shard.listening()).toBe(false)
            }),
        ))

    test("a deferred refusal stays open while a second earlier join could own it", () =>
        scenario((shard) =>
            Effect.gen(function* () {
                yield* shard.plain(other)
                yield* shard.plain(third)
                const wait = yield* shard.join(waited)
                yield* shard.refuse("VOICE_PERMISSION_DENIED")
                yield* shard.grant(other, "first-plain")
                expect(wait.pollUnsafe()).toBeUndefined()
                yield* shard.queued(third, 1_000)
                expect(wait.pollUnsafe()).toBeDefined()
                expect(yield* Fiber.join(wait)).toMatchObject(refused("VOICE_PERMISSION_DENIED"))
            }),
        ))

    test("refused waits in a row stop deferring each other 30 seconds after the unanswered plain join", () =>
        scenario((shard) =>
            Effect.gen(function* () {
                yield* shard.plain(other)
                for (let call = 1; call <= 2; call++) {
                    const wait = yield* shard.join(waited)
                    yield* shard.refuse("VOICE_PERMISSION_DENIED")
                    expect(wait.pollUnsafe()).toBeUndefined()
                    yield* shard.advance(15_000)
                    expect(yield* Fiber.join(wait)).toMatchObject(refused("VOICE_PERMISSION_DENIED"))
                }
                const wait = yield* shard.join(waited)
                yield* shard.refuse("VOICE_PERMISSION_DENIED")
                expect(wait.pollUnsafe()).toBeDefined()
                expect(yield* Fiber.join(wait)).toMatchObject(refused("VOICE_PERMISSION_DENIED"))
            }),
        ))

    test("only the refusal of a plain join is left to the log", () =>
        scenario((shard) =>
            Effect.gen(function* () {
                expect(yield* shard.reported("VOICE_CHANNEL_FULL")).toBe(false)
                const wait = yield* shard.join(waited)
                expect(yield* shard.reported("VOICE_CHANNEL_FULL")).toBe(true)
                expect(yield* shard.reported("OTHER_ERROR")).toBe(false)
                yield* shard.grant(waited, "waited")
                yield* Fiber.join(wait)
                yield* shard.plain(other)
                expect(yield* shard.reported("VOICE_CHANNEL_FULL")).toBe(false)
                const beside = yield* shard.join(waited)
                expect(yield* shard.reported("VOICE_CHANNEL_FULL")).toBe(false)
                yield* Fiber.interrupt(beside)
            }),
        ))

    test("a refusal that could belong to an ended wait is left to the log too", () =>
        scenario((shard) =>
            Effect.gen(function* () {
                const wait = yield* shard.join(waited, 1_000)
                yield* shard.advance(1_000)
                expect(yield* Fiber.join(wait)).toMatchObject(failed("timeout"))
                expect(yield* shard.reported("VOICE_CHANNEL_FULL")).toBe(false)
                const next = yield* shard.join(other, 60_000)
                expect(yield* shard.reported("VOICE_CHANNEL_FULL")).toBe(false)
                yield* shard.advance(30_000)
                expect(yield* shard.reported("VOICE_CHANNEL_FULL")).toBe(true)
                yield* Fiber.interrupt(next)
                yield* shard.advance(600_000)
                expect(yield* shard.reported("VOICE_CHANNEL_FULL")).toBe(false)
            }),
        ))

    test("two plain joins answered out of order leave nothing that defers a later refusal", () =>
        scenario((shard) =>
            Effect.gen(function* () {
                yield* shard.plain(other)
                yield* shard.plain(third)
                yield* shard.refuse("VOICE_CHANNEL_FULL")
                yield* shard.grant(other, "first")
                expect(shard.listening()).toBe(false)
                const wait = yield* shard.join(waited)
                yield* shard.refuse("VOICE_PERMISSION_DENIED")
                expect(wait.pollUnsafe()).toBeDefined()
                expect(yield* Fiber.join(wait)).toMatchObject(refused("VOICE_PERMISSION_DENIED"))
            }),
        ))

    test("two refusals and a grant for three open joins refuse the wait with the later code", () =>
        scenario((shard) =>
            Effect.gen(function* () {
                yield* shard.plain(other)
                yield* shard.plain(third)
                const wait = yield* shard.join(waited)
                yield* shard.refuse("VOICE_CHANNEL_FULL")
                yield* shard.refuse("VOICE_PERMISSION_DENIED")
                expect(wait.pollUnsafe()).toBeUndefined()
                yield* shard.grant(other, "first")
                expect(wait.pollUnsafe()).toBeDefined()
                expect(yield* Fiber.join(wait)).toMatchObject(refused("VOICE_PERMISSION_DENIED"))
                expect(shard.listening()).toBe(false)
            }),
        ))

    test("an unclear refusal is reported once Fluxer no longer answers the other join, however long the timeout", () =>
        scenario((shard) =>
            Effect.gen(function* () {
                yield* shard.plain(other)
                yield* shard.advance(10_000)
                const wait = yield* shard.join(waited, 90_000)
                yield* shard.refuse("VOICE_CHANNEL_FULL")
                yield* shard.advance(19_999)
                expect(wait.pollUnsafe()).toBeUndefined()
                yield* shard.advance(1)
                expect(wait.pollUnsafe()).toBeDefined()
                expect(yield* Fiber.join(wait)).toMatchObject(refused("VOICE_CHANNEL_FULL"))
            }),
        ))

    test("an unanswered plain join sent before the wait defers a refusal until the deadline reports it", () =>
        scenario((shard) =>
            Effect.gen(function* () {
                yield* shard.plain(other)
                const wait = yield* shard.join(waited, 5_000)
                yield* shard.refuse("VOICE_CHANNEL_FULL")
                expect(wait.pollUnsafe()).toBeUndefined()
                yield* shard.advance(5_000)
                expect(yield* Fiber.join(wait)).toMatchObject(refused("VOICE_CHANNEL_FULL"))
            }),
        ))

    test("a plain join sent during the wait defers a refusal, and a second refusal ends the wait", () =>
        scenario((shard) =>
            Effect.gen(function* () {
                const wait = yield* shard.join(waited)
                yield* shard.plain(other)
                yield* shard.refuse("VOICE_PERMISSION_DENIED")
                expect(wait.pollUnsafe()).toBeUndefined()
                yield* shard.refuse("VOICE_CHANNEL_FULL")
                expect(yield* Fiber.join(wait)).toMatchObject(refused("VOICE_PERMISSION_DENIED"))
                expect(shard.listening()).toBe(false)
            }),
        ))

    test("a plain join granted during the wait no longer defers a refusal", () =>
        scenario((shard) =>
            Effect.gen(function* () {
                yield* shard.plain(other)
                const wait = yield* shard.join(waited)
                yield* shard.grant(other, "plain")
                expect(wait.pollUnsafe()).toBeUndefined()
                yield* shard.refuse("VOICE_CHANNEL_FULL")
                expect(yield* Fiber.join(wait)).toMatchObject(refused("VOICE_CHANNEL_FULL"))
            }),
        ))

    test("a plain join granted between two waits no longer defers a refusal", () =>
        scenario((shard) =>
            Effect.gen(function* () {
                const first = yield* shard.join(waited)
                yield* shard.grant(waited, "first")
                expect(yield* Fiber.join(first)).toMatchObject(granted("first"))

                yield* shard.plain(other)
                yield* shard.grant(other, "plain")
                expect(shard.listening()).toBe(false)

                const second = yield* shard.join(third)
                yield* shard.refuse("VOICE_CHANNEL_FULL")
                expect(yield* Fiber.join(second)).toMatchObject(refused("VOICE_CHANNEL_FULL"))
            }),
        ))

    test("a plain join granted after the wait ended leaves no listener", () =>
        scenario((shard) =>
            Effect.gen(function* () {
                yield* shard.plain(other)
                const wait = yield* shard.join(waited)
                yield* shard.grant(waited, "waited")
                expect(yield* Fiber.join(wait)).toMatchObject(granted("waited"))
                expect(shard.listening()).toBe(true)
                yield* shard.grant(other, "plain")
                expect(shard.listening()).toBe(false)
            }),
        ))

    test("a plain join to the waited channel never takes the grant, and its open reply cannot fail the next wait", () =>
        scenario((shard) =>
            Effect.gen(function* () {
                yield* shard.plain(waited)
                const first = yield* shard.join(waited)
                const second = yield* shard.join(other)
                yield* shard.grant(waited, "one-of-two")
                expect(yield* Fiber.join(first)).toMatchObject(granted("one-of-two"))

                yield* shard.refuse("VOICE_CONNECTION_LIMIT_REACHED")
                expect(second.pollUnsafe()).toBeUndefined()
                yield* shard.grant(other, "second")
                expect(yield* Fiber.join(second)).toMatchObject(granted("second"))
                expect(shard.listening()).toBe(false)
            }),
        ))

    test("a plain join that Fluxer never answers stops deferring refusals after 30 seconds", () =>
        scenario((shard) =>
            Effect.gen(function* () {
                yield* shard.plain(other)
                yield* shard.advance(30_000)
                const wait = yield* shard.join(waited)
                yield* shard.refuse("VOICE_CHANNEL_FULL")
                expect(yield* Fiber.join(wait)).toMatchObject(refused("VOICE_CHANNEL_FULL"))
                expect(shard.listening()).toBe(false)
            }),
        ))

    test("a plain join of an earlier session defers no refusal, while a resumed session still answers it", () =>
        scenario((shard) =>
            Effect.gen(function* () {
                yield* shard.plain(other)
                shard.reconnect("resumed")
                const first = yield* shard.join(waited)
                yield* shard.refuse("VOICE_CHANNEL_FULL")
                expect(first.pollUnsafe()).toBeUndefined()
                yield* shard.grant(waited, "first")
                expect(yield* Fiber.join(first)).toMatchObject(granted("first"))

                yield* shard.plain(other)
                shard.reconnect("new")
                const second = yield* shard.join(waited)
                yield* shard.refuse("VOICE_CHANNEL_FULL")
                expect(second.pollUnsafe()).toBeDefined()
                expect(yield* Fiber.join(second)).toMatchObject(refused("VOICE_CHANNEL_FULL"))
            }),
        ))

    test("a plain join that is sent again after its refusal never fails another wait", () =>
        scenario((shard) =>
            Effect.gen(function* () {
                yield* shard.plain(other)
                const wait = yield* shard.join(waited)
                yield* shard.refuse("VOICE_CHANNEL_FULL")
                yield* shard.plain(other)
                yield* shard.grant(other, "again")
                expect(wait.pollUnsafe()).toBeUndefined()
                yield* shard.grant(waited, "waited")
                expect(yield* Fiber.join(wait)).toMatchObject(granted("waited"))
                expect(shard.listening()).toBe(false)
            }),
        ))

    test("a refused channel move leaves the connection in its old channel", () =>
        scenario((shard) =>
            Effect.gen(function* () {
                const first = yield* shard.join(waited)
                yield* shard.grant(waited, "known")
                yield* Fiber.join(first)
                yield* shard.plain(other, { connection_id: "known" })
                yield* shard.refuse("VOICE_CHANNEL_FULL")
                yield* shard.plain(waited, { connection_id: "known", self_mute: true })
                expect(shard.listening()).toBe(false)
            }),
        ))

    test("an update that moves a known connection to another channel defers a refusal", () =>
        scenario((shard) =>
            Effect.gen(function* () {
                const first = yield* shard.join(waited)
                yield* shard.grant(waited, "known")
                yield* Fiber.join(first)
                const second = yield* shard.join(other)
                yield* shard.plain(third, { connection_id: "known" })
                yield* shard.refuse("VOICE_PERMISSION_DENIED")
                expect(second.pollUnsafe()).toBeUndefined()
                yield* shard.grant(other, "second")
                expect(yield* Fiber.join(second)).toMatchObject(granted("second"))
            }),
        ))

    test("an update that keeps the channel defers a refusal only with its camera on", () =>
        scenario((shard) =>
            Effect.gen(function* () {
                const first = yield* shard.join(waited)
                yield* shard.grant(waited, "known")
                yield* Fiber.join(first)
                yield* shard.plain(waited, { connection_id: "known", self_mute: true })
                expect(shard.listening()).toBe(false)

                const second = yield* shard.join(other)
                yield* shard.plain(waited, { connection_id: "known", self_video: true })
                yield* shard.refuse("VOICE_CAMERA_USER_LIMIT")
                expect(second.pollUnsafe()).toBeUndefined()
                yield* shard.grant(other, "second")
                expect(yield* Fiber.join(second)).toMatchObject(granted("second"))
            }),
        ))
})

describe("a repeated joinVoiceAndWait to the same channel", () => {
    test("takes a single grant for both joins three seconds later", () =>
        scenario((shard) =>
            Effect.gen(function* () {
                const first = yield* shard.join(waited)
                yield* shard.advance(15_000)
                expect(yield* Fiber.join(first)).toMatchObject(failed("timeout"))
                const second = yield* shard.join(waited, 90_000)
                const next = yield* shard.join(third)
                yield* shard.advance(5_000)
                yield* shard.grant(waited, "held-seat")
                yield* shard.advance(2_999)
                expect(second.pollUnsafe()).toBeUndefined()
                yield* shard.advance(1)
                expect(second.pollUnsafe()).toBeDefined()
                expect(yield* Fiber.join(second)).toMatchObject(granted("held-seat"))
                yield* shard.grant(third, "next")
                expect(yield* Fiber.join(next)).toMatchObject(granted("next"))
            }),
        ))

    test.each(["refusal first", "grant first"])("returns its channel's only grant beside a refusal, %s", (order) =>
        scenario((shard) =>
            Effect.gen(function* () {
                const first = yield* shard.join(waited, 1_000)
                yield* shard.advance(1_000)
                yield* Fiber.join(first)
                const second = yield* shard.join(waited)
                if (order === "refusal first") yield* shard.refuse("STAGE_FULL")
                yield* shard.grant(waited, "seat")
                if (order === "grant first") yield* shard.refuse("STAGE_FULL")
                expect(second.pollUnsafe()).toBeDefined()
                expect(yield* Fiber.join(second)).toMatchObject(granted("seat"))
                expect(shard.listening()).toBe(false)
            }),
        ),
    )

    test("sends again when the channel's only queued notice arrives beside a refusal", () =>
        scenario((shard) =>
            Effect.gen(function* () {
                const first = yield* shard.join(waited, 1_000)
                yield* shard.advance(1_000)
                yield* Fiber.join(first)
                const second = yield* shard.join(waited)
                yield* shard.refuse("STAGE_FULL")
                yield* shard.queued(waited, 1_000)
                yield* shard.advance(1_250)
                expect(shard.sentChannels).toEqual([waited, waited, waited])
                yield* shard.grant(waited, "seat")
                expect(yield* Fiber.join(second)).toMatchObject(granted("seat"))
            }),
        ))

    test("prefers the grant of its own send", () =>
        scenario((shard) =>
            Effect.gen(function* () {
                const first = yield* shard.join(waited)
                yield* shard.advance(15_000)
                yield* Fiber.join(first)
                const second = yield* shard.join(waited)
                yield* shard.grant(waited, "late")
                yield* shard.grant(waited, "own")
                expect(yield* Fiber.join(second)).toMatchObject(granted("own"))
                expect(shard.listening()).toBe(false)
            }),
        ))
})

describe("joinVoiceAndWait after VOICE_JOIN_QUEUED", () => {
    test("sends the join again after the wait Fluxer asked for and at most 250 ms more", () =>
        scenario((shard) =>
            Effect.gen(function* () {
                const wait = yield* shard.join(waited)
                yield* shard.queued(waited, 1_000)
                yield* shard.advance(999)
                expect(shard.sentChannels).toEqual([waited])
                yield* shard.advance(251)
                expect(shard.sentChannels).toEqual([waited, waited])
                yield* shard.grant(waited, "seated")
                expect(yield* Fiber.join(wait)).toMatchObject(granted("seated"))
                expect(shard.listening()).toBe(false)
            }),
        ))

    test("keeps sending while queued and fails with timeout at the deadline", () =>
        scenario((shard) =>
            Effect.gen(function* () {
                const wait = yield* shard.join(waited, 5_000)
                for (let sends = 1; sends <= 3; sends++) {
                    expect(shard.sentChannels).toHaveLength(sends)
                    yield* shard.queued(waited, 1_000)
                    yield* shard.advance(1_250)
                }
                expect(wait.pollUnsafe()).toBeUndefined()
                yield* shard.queued(waited, 60_000)
                yield* shard.advance(1_250)
                expect(yield* Fiber.join(wait)).toMatchObject(failed("timeout"))
                expect(shard.listening()).toBe(false)
            }),
        ))

    test("a refusal of the second send fails the call", () =>
        scenario((shard) =>
            Effect.gen(function* () {
                const wait = yield* shard.join(waited)
                yield* shard.queued(waited, 1_000)
                yield* shard.advance(1_250)
                yield* shard.refuse("STAGE_FULL")
                expect(yield* Fiber.join(wait)).toMatchObject(refused("STAGE_FULL"))
            }),
        ))

    test("the second send waits until another join on the shard is answered", () =>
        scenario((shard) =>
            Effect.gen(function* () {
                const queued = yield* shard.join(waited)
                yield* shard.queued(waited, 1_000)
                const second = yield* shard.join(other)
                yield* shard.advance(1_250)
                expect(shard.sentChannels).toEqual([waited, other])

                yield* shard.refuse("VOICE_CHANNEL_FULL")
                expect(yield* Fiber.join(second)).toMatchObject(refused("VOICE_CHANNEL_FULL"))
                expect(shard.sentChannels).toEqual([waited, other, waited])
                yield* shard.grant(waited, "seated")
                expect(yield* Fiber.join(queued)).toMatchObject(granted("seated"))
            }),
        ))

    test("a grant during the queue wait ends the call without another send", () =>
        scenario((shard) =>
            Effect.gen(function* () {
                const wait = yield* shard.join(waited)
                yield* shard.queued(waited, 1_000)
                yield* shard.grant(waited, "early")
                expect(yield* Fiber.join(wait)).toMatchObject(granted("early"))
                yield* shard.advance(5_000)
                expect(shard.sentChannels).toEqual([waited])
                expect(shard.listening()).toBe(false)
            }),
        ))

    test("a lost connection during the queue wait fails with connectionLost", () =>
        scenario((shard) =>
            Effect.gen(function* () {
                const wait = yield* shard.join(waited)
                yield* shard.queued(waited, 1_000)
                shard.reconnect("resumed")
                expect(yield* Fiber.join(wait)).toMatchObject(failed("connectionLost"))
                expect(shard.listening()).toBe(false)
            }),
        ))

    test("a second send left unanswered at the deadline defers the refusal of the next join", () =>
        scenario((shard) =>
            Effect.gen(function* () {
                const queued = yield* shard.join(waited, 2_000)
                yield* shard.queued(waited, 1_000)
                yield* shard.advance(2_000)
                expect(shard.sentChannels).toHaveLength(2)
                expect(yield* Fiber.join(queued)).toMatchObject(failed("timeout"))

                const next = yield* shard.join(other)
                yield* shard.refuse("STAGE_FULL")
                expect(next.pollUnsafe()).toBeUndefined()
                yield* shard.grant(other, "next")
                expect(yield* Fiber.join(next)).toMatchObject(granted("next"))
            }),
        ))
})
