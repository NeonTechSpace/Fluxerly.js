import {
    createTestBot,
    createTestClient,
    createTestWorld,
    recordedEffects,
    type RecordedEffect,
    fixtures,
    type Fixtures,
    type TestClient,
    type TestClientOptions,
    type TestGatewayRoute,
    type TestPersonaName,
    type TestRequest,
    type TestRequestFile,
    type TestResponder,
    type TestWorld,
    type WireMessage,
} from "@neontechspace/fluxerly/testing"
import type { Message } from "@neontechspace/fluxerly"

// Compiled with ES2024 and Node.js types only: the default testing declarations must not need Effect or DOM types
const options: TestClientOptions<["attachments"]> = { messageFields: ["attachments"], logging: { level: "warn" } }
export const selected: TestClient<Message> | undefined = undefined
export const shared: Fixtures = fixtures

/** Drive a !ping bot through the in-memory Fluxer and return the requests the respond handler answered */
export async function pingTest(): Promise<readonly TestRequest[]> {
    const test = createTestClient(options)
    try {
        const reply: TestResponder = (request) => ({
            body: test.fixtures.message({ content: String((request.body as { content?: unknown }).content) }),
        })
        const route = test.rest.respond("POST /channels/:id/messages", reply)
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
        test.client.on("messageCreate", (message) =>
            message.content === "!ping" ? test.client.messages.reply(message, { content: "Pong!" }) : undefined,
        )
        await test.ready()
        const ping: WireMessage = test.fixtures.message({ content: "!ping" })
        test.emit("MESSAGE_CREATE", ping, { shardId: 0 })
        const matched = await route.next({ timeoutMs: 5_000 })
        const file: TestRequestFile | undefined = matched.files[0]
        if (file !== undefined) {
            const raw: Uint8Array = file.bytes()
            const decoded: string = file.text()
            void [raw, decoded]
        }
        await test.idle()
        onceRoute.remove()
        gatewayRoute.remove()
        return route.requests()
    } finally {
        await test.shutdown()
    }
}

/** Drive a world-backed test bot with personas, say and react */
export async function worldPersonaBotTest(): Promise<readonly WireMessage[]> {
    const world: TestWorld = createTestWorld()
    await using bot = createTestBot({
        world,
        commands: {
            prefix: "!",
            commands: {
                ping: { execute: ({ reply }) => reply("Pong!") },
            },
        },
    })
    await bot.ready()
    const member: TestPersonaName = "member"
    const replies = await bot.say("!ping", { persona: member, timeoutMs: 5_000 })
    const effects: readonly RecordedEffect[] = recordedEffects(world, bot.requests(), replies)
    const access: bigint = world.permissionsFor(member, world.channel.id)
    void [access, effects, world.enforcePermissions, bot.requests()[0]?.outcome]
    const first = replies[0]
    if (first !== undefined) {
        await bot.react({ channelId: first.channel_id, id: first.id }, "👍", {
            persona: "moderator",
            action: "add",
            timeoutMs: 5_000,
        })
    }
    return replies
}
