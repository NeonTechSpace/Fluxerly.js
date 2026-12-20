import { Effect, Redacted } from "effect"
import {
    createTestBot,
    createTestClient,
    createTestWorld,
    recordedEffects,
    type RecordedEffect,
    type TestBotOptions,
    type TestClient,
    type TestClientOptions,
    type TestGatewayRoute,
    type TestPersonaName,
    type TestRequest,
    type TestRequestFile,
    type TestWorld,
    type WireMessage,
} from "@neontechspace/fluxerly/effect/testing"
import type { Message } from "@neontechspace/fluxerly/effect"

const options: TestClientOptions = { logging: { level: "warn" } }
export const selected: TestClient<Message> | undefined = undefined

/** Drive a !ping bot through the in-memory Fluxer and return the requests the respond handler answered */
export const pingTest: Effect.Effect<readonly TestRequest[]> = Effect.scoped(
    Effect.gen(function* () {
        const test = yield* createTestClient(options)
        const route = test.rest.respond("POST /channels/:id/messages", (request) => ({
            body: test.fixtures.message({ content: String((request.body as { content?: unknown }).content) }),
        }))
        const onceRoute = test.rest.respondOnce("GET /users/@me", { body: test.fixtures.botUser() })
        const gatewayRoute: TestGatewayRoute = test.gateway.onCommand(4, (command, controls) => {
            void command.d
            controls.emit("VOICE_SERVER_UPDATE", {
                connection_id: "conn-1",
                channel_id: "20",
                guild_id: "40",
                endpoint: "wss://voice.example.test",
                token: "voice-token",
            })
            controls.emitGatewayError({ code: "VOICE_CHANNEL_FULL", message: "Full" })
        })
        yield* test.client.on("messageCreate", (message) =>
            message.content === "!ping" ? test.client.messages.reply(message, { content: "Pong!" }) : Effect.void,
        )
        yield* test.ready()
        const ping: WireMessage = test.fixtures.message({ content: "!ping" })
        yield* test.emit("MESSAGE_CREATE", ping)
        const matched = yield* route.next({ timeoutMs: 5_000 })
        const file: TestRequestFile | undefined = matched.files[0]
        if (file !== undefined) {
            const raw: Uint8Array = file.bytes()
            const decoded: string = file.text()
            void [raw, decoded]
        }
        yield* test.idle()
        onceRoute.remove()
        gatewayRoute.remove()
        return route.requests()
    }).pipe(Effect.orDie),
)

/** Drive a world-backed native test bot with personas, say and react */
export const worldPersonaBotTest: Effect.Effect<readonly WireMessage[]> = Effect.scoped(
    Effect.gen(function* () {
        const world: TestWorld = createTestWorld()
        const bot = yield* createTestBot({
            world,
            commands: {
                prefix: "!",
                commands: {
                    ping: { execute: ({ reply }) => reply("Pong!") },
                },
            },
        })
        yield* bot.ready()
        const member: TestPersonaName = "member"
        const replies = yield* bot.say("!ping", { persona: member, timeoutMs: 5_000 })
        const effects: readonly RecordedEffect[] = recordedEffects(world, bot.requests(), replies)
        const access: bigint = world.permissionsFor(member, world.channel.id)
        void [access, effects, world.enforcePermissions, bot.requests()[0]?.outcome]
        const first = replies[0]
        if (first !== undefined) {
            yield* bot.react({ channelId: first.channel_id, id: first.id }, "👍", {
                persona: "moderator",
                action: "add",
                timeoutMs: 5_000,
            })
        }
        return replies
    }).pipe(Effect.orDie),
)

export const botOptions: TestBotOptions = {
    token: Redacted.make("fixture-only"),
    teardown: () => Effect.addFinalizer(() => Effect.void),
}

/** Exercise createTestBot with a Redacted token and a scoped teardown finalizer */
export const scopedTeardownBotTest: Effect.Effect<void> = Effect.scoped(
    Effect.gen(function* () {
        const bot = yield* createTestBot({
            token: Redacted.make("fixture-only"),
            teardown: () => Effect.addFinalizer(() => Effect.void),
        })
        yield* bot.ready()
        yield* bot.shutdown()
    }).pipe(Effect.orDie),
)
