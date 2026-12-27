import { Effect, Exit, Scope } from "effect"
import { expect, onTestFinished, test } from "vitest"
import type { EventContext, EventMap, RawDispatchEvent } from "../../../src/events.js"
import type { ShardingOptions } from "../../../src/index.js"
import { createTestClient as createDefaultTestClient } from "../../../src/testing.js"
import { createTestClient as createNativeTestClient } from "../../../src/effect-testing.js"
import { describeBothApis, type Mode } from "../../support/both-apis.js"

type AccountEvent = "entranceSoundPlay" | "voiceChannelEffectSend"

/** The two dispatches Fluxer sends to the bot's account, with wire bodies as its API builds them */
const dispatches = [
    {
        event: "entranceSoundPlay",
        type: "ENTRANCE_SOUND_PLAY",
        body: {
            user_id: "30",
            channel_id: "20",
            sound_id: "90",
            hash: "abc123",
            url: "https://fluxerusercontent.com/sounds/90.ogg",
            duration_ms: 1_250,
            content_type: "audio/ogg",
        },
    },
    {
        event: "voiceChannelEffectSend",
        type: "VOICE_CHANNEL_EFFECT_SEND",
        body: {
            user_id: "30",
            channel_id: "20",
            emoji: null,
            animation_type: null,
            animation_id: 0,
            sound_id: "90",
            sound_volume: 1,
        },
    },
] as const satisfies readonly { readonly event: AccountEvent; readonly type: string; readonly body: object }[]

/** A community that Fluxer routes to this shard of any plan with more shards */
const guildOn = (shardId: number) => String(BigInt(shardId) << 22n)

// An identify coordinator replaces the SDK's one-second spacing between shards, which keeps these tests fast
const identify = { permit: async () => {} }

/**
 * Connect a test client with this shard plan, emit one dispatch and return what one event's handler and the raw event
 * received once the client is idle
 */
async function received(
    mode: Mode,
    sharding: ShardingOptions,
    dispatch: (typeof dispatches)[number],
    guildId: unknown,
) {
    const delivered: { readonly guildId: string | null; readonly shardId: number }[] = []
    const copies: number[] = []
    const onEvent = (event: EventMap[AccountEvent], context: EventContext) =>
        void delivered.push({ guildId: event.guildId, shardId: context.shardId })
    const onRaw = (raw: RawDispatchEvent) => {
        if (raw.t === dispatch.type) copies.push(raw.shardId)
    }
    const body = { ...dispatch.body, guild_id: guildId }
    if (mode === "default") {
        await using driver = createDefaultTestClient({ sharding })
        driver.client.on(dispatch.event, (event, _signal, context) => onEvent(event, context))
        driver.client.on("raw", onRaw)
        await driver.ready()
        driver.emit(dispatch.type, body)
        await driver.idle()
    } else {
        const scope = Scope.makeUnsafe()
        onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)))
        await Effect.runPromise(
            Effect.gen(function* () {
                const driver = yield* createNativeTestClient({ sharding } as never)
                yield* driver.client.on(dispatch.event, (event, context) => Effect.sync(() => onEvent(event, context)))
                yield* driver.client.on("raw", (raw) => Effect.sync(() => onRaw(raw)))
                yield* driver.ready()
                yield* driver.emit(dispatch.type, body)
                yield* driver.idle()
            }).pipe(Scope.provide(scope)),
        )
    }
    return { delivered, copies: copies.toSorted() }
}

describeBothApis("events Fluxer sends to the bot's account", (mode) => {
    test.each(dispatches)("$event of a community arrives once, from the shard that owns it", async (dispatch) => {
        const guildId = guildOn(2)
        const { delivered, copies } = await received(mode, { totalShards: 3, identify }, dispatch, guildId)
        expect(delivered).toEqual([{ guildId, shardId: 2 }])
        // The raw event keeps the copy each shard received
        expect(copies).toEqual([0, 1, 2])
    })

    test.each(dispatches)("$event of a private call arrives once, from shard 0", async (dispatch) => {
        const { delivered, copies } = await received(mode, { totalShards: 3, identify }, dispatch, null)
        expect(delivered).toEqual([{ guildId: null, shardId: 0 }])
        expect(copies).toEqual([0])
    })

    test.each(dispatches)(
        "$event reaches a client that runs only some shards for their communities",
        async (dispatch) => {
            const sharding = { totalShards: 4, shardIds: [1, 3], identify }
            const guildId = guildOn(3)
            const { delivered } = await received(mode, sharding, dispatch, guildId)
            expect(delivered).toEqual([{ guildId, shardId: 3 }])
        },
    )

    test.each(dispatches)("$event stays out of a client that does not run the community's shard", async (dispatch) => {
        const sharding = { totalShards: 4, shardIds: [1, 3], identify }
        const { delivered, copies } = await received(mode, sharding, dispatch, guildOn(2))
        expect(delivered).toEqual([])
        expect(copies).toEqual([1, 3])
    })

    test.each(dispatches)("$event reaches a client without shards", async (dispatch) => {
        const { delivered } = await received(mode, { totalShards: 1 }, dispatch, guildOn(2))
        expect(delivered).toEqual([{ guildId: guildOn(2), shardId: 0 }])
    })
})
