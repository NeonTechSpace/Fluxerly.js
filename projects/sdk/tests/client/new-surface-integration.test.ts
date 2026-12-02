import { Effect, Fiber, Stream } from "effect"
import { describe, expect, test } from "vitest"
import { StagePrivacyLevel } from "../../src/index.js"
import { createTestClient, createTestWorld } from "../../src/testing.js"
import { createTestClient as createEffectTestClient } from "../../src/effect-testing.js"

describe("wired client surfaces across default and Effect APIs", () => {
    test("singleflight getOrFetch coalesces concurrent cold reads and serves enabled caches", async () => {
        const world = createTestWorld()
        let guildFetches = 0
        let roleListFetches = 0

        await using testClient = createTestClient({
            world,
            cache: { guilds: { maxEntries: 16 }, roles: { maxEntries: 32 }, messages: { maxEntries: 16 } },
        })
        testClient.rest.respond({ method: "GET", path: `/guilds/${world.guild.id}` }, () => {
            guildFetches += 1
            return { status: 200, body: world.guild }
        })
        testClient.rest.respond({ method: "GET", path: `/guilds/${world.guild.id}/roles` }, () => {
            roleListFetches += 1
            return { status: 200, body: [...world.roles.values()] }
        })

        const [first, second] = await Promise.all([
            testClient.client.guilds.getOrFetch(world.guild.id),
            testClient.client.guilds.getOrFetch(world.guild.id),
        ])
        expect(first.isOk() && second.isOk()).toBe(true)
        expect(guildFetches).toBe(1)

        const cached = await testClient.client.guilds.getOrFetch(world.guild.id)
        expect(cached.isOk()).toBe(true)
        expect(guildFetches).toBe(1)

        const [rolesA, rolesB] = await Promise.all([
            testClient.client.roles.getAllOrFetch(world.guild.id),
            testClient.client.roles.getAllOrFetch(world.guild.id),
        ])
        expect(rolesA.isOk() && rolesB.isOk()).toBe(true)
        expect(roleListFetches).toBe(1)
    })

    test("client.stages CRUD and voice REST endpoints work end to end", async () => {
        const world = createTestWorld()
        const stageChannelId = "7770001"
        const stageWire = {
            id: "8880001",
            guild_id: world.guild.id,
            channel_id: stageChannelId,
            topic: "Release Q&A",
            privacy_level: StagePrivacyLevel.GuildOnly,
            discoverable_disabled: true,
            guild_scheduled_event_id: null,
        }
        const voiceWire = {
            guild_id: world.guild.id,
            channel_id: stageChannelId,
            user_id: world.botUser.id,
            connection_id: "conn-1",
            session_id: "sess-1",
            mute: false,
            deaf: false,
            self_mute: false,
            self_deaf: false,
            self_video: false,
            self_stream: false,
            is_mobile: false,
            suppress: true,
            request_to_speak_timestamp: null,
            version: 1,
        }

        await using testClient = createTestClient({ world })
        testClient.rest.respond({ method: "POST", path: "/stage-instances" }, { status: 200, body: stageWire })
        testClient.rest.respond(
            { method: "GET", path: `/stage-instances/${stageChannelId}` },
            { status: 200, body: stageWire },
        )
        testClient.rest.respond(
            { method: "PATCH", path: `/stage-instances/${stageChannelId}` },
            { status: 200, body: { ...stageWire, topic: "Updated Q&A" } },
        )
        testClient.rest.respond({ method: "DELETE", path: `/stage-instances/${stageChannelId}` }, { status: 204 })
        testClient.rest.respond(
            { method: "GET", path: `/guilds/${world.guild.id}/voice-states/@me` },
            { status: 200, body: voiceWire },
        )
        testClient.rest.respond(
            { method: "PATCH", path: `/guilds/${world.guild.id}/voice-states/@me` },
            { status: 204 },
        )
        testClient.rest.respond(
            { method: "PATCH", path: `/guilds/${world.guild.id}/voice-states/${world.personas.member.user.id}` },
            { status: 204 },
        )

        const created = await testClient.client.stages.create({
            channelId: stageChannelId,
            topic: "Release Q&A",
        })
        expect(created.isOk()).toBe(true)
        if (created.isOk()) expect(created.value.topic).toBe("Release Q&A")

        const fetched = await testClient.client.stages.fetch(stageChannelId)
        expect(fetched.isOk()).toBe(true)

        const edited = await testClient.client.stages.edit(stageChannelId, { topic: "Updated Q&A" })
        expect(edited.isOk()).toBe(true)
        if (edited.isOk()) expect(edited.value.topic).toBe("Updated Q&A")

        const ended = await testClient.client.stages.delete(stageChannelId, { disconnectAll: true })
        expect(ended.isOk()).toBe(true)

        const selfVoice = await testClient.client.voice.fetchSelfState(world.guild.id)
        expect(selfVoice.isOk()).toBe(true)
        if (selfVoice.isOk()) expect(selfVoice.value.requestToSpeakTimestamp).toBeNull()

        const handRaised = await testClient.client.voice.updateSelfState(world.guild.id, {
            channelId: stageChannelId,
            requestToSpeakTimestamp: "2026-12-02T10:00:00Z",
        })
        expect(handRaised.isOk()).toBe(true)

        const invited = await testClient.client.voice.updateUserState(
            { guildId: world.guild.id, userId: world.personas.member.user.id },
            { channelId: stageChannelId, suppress: false },
        )
        expect(invited.isOk()).toBe(true)
    })

    test("subscribe({ includeContext: true }), cache snapshot export/import and gateway op28/op14 work on default and Effect", async () => {
        await using testClient = createTestClient({
            cache: { guilds: { maxEntries: 16 }, voiceStates: { maxEntries: 32 } },
        })
        await testClient.ready()

        const subscription = testClient.client.subscribe("messageCreate", { includeContext: true })
        try {
            testClient.emit("MESSAGE_CREATE", testClient.fixtures.message({ content: "ctx check" }))
            const delivery = await subscription.next()
            expect(delivery.isOk()).toBe(true)
            if (delivery.isOk() && delivery.value !== null) {
                expect(delivery.value.payload.content).toBe("ctx check")
                expect(delivery.value.context.shardId).toBe(0)
                expect(delivery.value.context.receivedBytes).toBeGreaterThan(0)
            }
        } finally {
            await subscription[Symbol.asyncDispose]()
        }

        const forumReq = await testClient.client.gateway.requestForumUnreads({
            guildId: testClient.fixtures.ids.guild,
            channelId: testClient.fixtures.ids.channel,
            threads: [{ threadId: "991001" }],
        })
        expect(forumReq.isOk()).toBe(true)

        const lazyReq = await testClient.client.gateway.updateSubscriptions({
            [testClient.fixtures.ids.guild]: { typing: true, threads: true },
        })
        expect(lazyReq.isOk()).toBe(true)
        expect(testClient.commands().some((cmd) => cmd.op === 28)).toBe(true)
        expect(testClient.commands().some((cmd) => cmd.op === 14)).toBe(true)

        const snapshot = testClient.client.cache.exportSnapshot()
        expect(snapshot.version).toBe(1)

        await using restored = createTestClient({
            cache: { guilds: { maxEntries: 16 }, voiceStates: { maxEntries: 32 } },
        })
        const report = restored.client.cache.importSnapshot(snapshot)
        expect(report.rejected).toBe(false)

        const effectResult = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const fx = yield* createEffectTestClient()
                    yield* fx.ready()
                    const stream = fx.client.subscribe("messageCreate", { includeContext: true })
                    const fiber = yield* Stream.runHead(stream).pipe(Effect.forkScoped)
                    yield* Effect.yieldNow
                    yield* fx.emit("MESSAGE_CREATE", fx.fixtures.message({ content: "effect ctx" }))
                    return yield* Fiber.await(fiber)
                }),
            ),
        )
        expect(effectResult._tag).toBe("Success")
    })
})
