import { expect, onTestFinished, test, vi } from "vitest"
import type { EventName } from "../../src/index.js"
import { createClient } from "../../src/index.js"
import { decodeGuildCreateDispatch } from "../../src/internal/subscription-events.js"
import { decodeGuildSoundsUpdate, decodeVoiceChannelEffect } from "../../src/internal/soundboard.js"
import { fixtures } from "../../src/testing.js"
import { startHostedLoopback } from "../support/instance.js"
import { settle } from "../support/settle.js"

vi.mock("ws", (original) => import("../support/ws-redirect.js").then((ws) => ws.redirectWebSocket(original)))

const sound = (extra: Record<string, unknown> = {}) => ({
    sound_id: "100",
    name: "Air horn",
    volume: 0.5,
    emoji_id: "400",
    emoji_name: null,
    guild_id: "200",
    available: true,
    user_id: "900",
    ...extra,
})
const decoded = {
    id: "100",
    name: "Air horn",
    volume: 0.5,
    emojiId: "400",
    emojiName: null,
    guildId: "200",
    available: true,
    creatorId: "900",
}
const effect = (extra: Record<string, unknown> = {}) => ({
    channel_id: "300",
    guild_id: "200",
    user_id: "900",
    animation_type: null,
    animation_id: 0,
    emoji: { id: null, name: "📯", animated: false },
    sound_id: "100",
    sound_volume: 1,
    ...extra,
})

test("soundboard changes and played sounds arrive as typed events, skipping malformed ones", async () => {
    const { gateway } = await startHostedLoopback({ gateway: { sessionId: "soundboard-events" } })
    const client = createClient({ token: "fixture-only-not-a-credential" })
    onTestFinished(async () => {
        await client.shutdown()
    })
    const received: [string, unknown][] = []
    const listen = (name: EventName) => client.on(name, (event) => void received.push([name, event]))
    for (const name of [
        "guildSoundboardSoundCreate",
        "guildSoundboardSoundUpdate",
        "guildSoundboardSoundDelete",
        "guildSoundboardSoundsUpdate",
        "voiceChannelEffectSend",
    ] as const)
        listen(name)
    await settle(client.connect())
    gateway.dispatch("GUILD_SOUNDBOARD_SOUND_CREATE", sound())
    gateway.dispatch("GUILD_SOUNDBOARD_SOUND_UPDATE", sound({ volume: 2 }))
    gateway.dispatch("GUILD_SOUNDBOARD_SOUND_UPDATE", sound({ available: false }))
    gateway.dispatch("GUILD_SOUNDBOARD_SOUNDS_UPDATE", { guild_id: "200", soundboard_sounds: [sound()] })
    gateway.dispatch("GUILD_SOUNDBOARD_SOUND_DELETE", { guild_id: "200", sound_id: "100" })
    gateway.dispatch("VOICE_CHANNEL_EFFECT_SEND", effect())
    await vi.waitFor(() => expect(received).toHaveLength(5))
    expect(new Map(received)).toEqual(
        new Map<string, unknown>([
            ["guildSoundboardSoundCreate", decoded],
            ["guildSoundboardSoundUpdate", { ...decoded, available: false }],
            ["guildSoundboardSoundsUpdate", { guildId: "200", changed: [decoded] }],
            ["guildSoundboardSoundDelete", { guildId: "200", id: "100" }],
            [
                "voiceChannelEffectSend",
                {
                    channelId: "300",
                    guildId: "200",
                    userId: "900",
                    soundId: "100",
                    volume: 1,
                    emoji: { id: null, name: "📯", animated: false },
                    animationType: null,
                    animationId: 0,
                },
            ],
        ]),
    )
    expect(client.diagnostics().counters.eventsDropped.malformed).toBe(1)
})

test("a community snapshot carries its sounds, and leaves them out when Fluxer does", () => {
    const guild = fixtures.guildCreate({ guild: { id: "200" } })
    expect(decodeGuildCreateDispatch(guild)?.guild.soundboardSounds).toBeUndefined()
    expect(decodeGuildCreateDispatch({ ...guild, soundboard_sounds: [sound()] })?.guild.soundboardSounds).toEqual([
        decoded,
    ])
    // A sound the SDK cannot read hides the list, not the community
    const malformed = decodeGuildCreateDispatch({ ...guild, soundboard_sounds: [sound({ volume: "loud" })] })
    expect(malformed?.guild.id).toBe("200")
    expect(malformed?.guild.soundboardSounds).toBeUndefined()
})

test.each([
    ["a sound of another community", () => decodeGuildSoundsUpdate({ guild_id: "201", soundboard_sounds: [sound()] })],
    ["a repeated sound", () => decodeGuildSoundsUpdate({ guild_id: "200", soundboard_sounds: [sound(), sound()] })],
    ["an effect without a sound", () => decodeVoiceChannelEffect(effect({ sound_id: undefined }))],
    ["an effect whose emoji has no name", () => decodeVoiceChannelEffect(effect({ emoji: { id: "400" } }))],
])("decoders reject %s", (_name, decode) => {
    expect(decode()).toBeUndefined()
})
