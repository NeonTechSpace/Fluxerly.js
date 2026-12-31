import { Effect, Exit, Scope } from "effect"
import { expect, onTestFinished, test } from "vitest"
import { assets, AssetUrlError, errors } from "../../../src/index.js"
import { createInstanceAssets } from "../../../src/assets.js"
import { createTestClient as createDefaultTestClient } from "../../../src/testing.js"
import { createTestClient as createNativeTestClient } from "../../../src/effect-testing.js"
import { modes, type Mode } from "../../support/both-apis.js"
import { expectErr, settle } from "../../support/settle.js"

async function open(mode: Mode) {
    if (mode === "default") {
        const test = createDefaultTestClient()
        onTestFinished(() => test.shutdown())
        return test
    }
    const scope = Scope.makeUnsafe()
    onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)))
    return Effect.runPromise(createNativeTestClient().pipe(Scope.provide(scope)))
}

const sound = "aW1hZ2U="
const target = { guildId: "200", id: "100" }
const wire = (extra: Record<string, unknown> = {}) => ({
    sound_id: "100",
    name: "Air horn",
    volume: 0.5,
    emoji_id: null,
    emoji_name: "📯",
    guild_id: "200",
    available: true,
    ...extra,
})
const decoded = {
    id: "100",
    name: "Air horn",
    volume: 0.5,
    emojiId: null,
    emojiName: "📯",
    guildId: "200",
    available: true,
}

test.each(modes)("%s lists community sounds with the uploader's ID when Fluxer sends the uploader", async (mode) => {
    const api = await open(mode)
    api.rest.respond("GET /guilds/200/soundboard-sounds", {
        body: { items: [wire({ user: { id: "900", username: "private" } }), wire({ sound_id: "101" })] },
    })
    const listed = await settle(api.client.soundboard.fetchAll("200"))
    expect(listed).toEqual([
        { ...decoded, creatorId: "900" },
        { ...decoded, id: "101" },
    ])
    expect(Object.isFrozen(listed) && Object.isFrozen(listed[0])).toBe(true)
})

test.each(modes)("%s reads the default sounds, which belong to no community", async (mode) => {
    const api = await open(mode)
    api.rest.respond("GET /soundboard-default-sounds", {
        body: [wire({ sound_id: "1", name: "Quack", volume: 1, guild_id: undefined })],
    })
    const [quack] = await settle(api.client.soundboard.fetchDefaults())
    expect(quack).toEqual({
        id: "1",
        name: "Quack",
        volume: 1,
        emojiId: null,
        emojiName: "📯",
        available: true,
    })
})

test.each(modes)("%s adds a sound with an audit reason and only the given fields", async (mode) => {
    const api = await open(mode)
    const created = api.rest.respond("POST /guilds/200/soundboard-sounds", { body: wire({ user: { id: "900" } }) })
    const result = await settle(
        api.client.soundboard.create("200", { name: "Air horn", sound, emojiName: "📯" }, { auditReason: "Party" }),
    )
    expect(result).toEqual({ ...decoded, creatorId: "900" })
    const [request] = created.requests()
    expect(request?.body).toEqual({ name: "Air horn", sound, emoji_name: "📯" })
    expect(request?.headers["x-audit-log-reason"]).toBe("Party")
})

test.each(modes)("%s edits only the given fields and reads an empty emoji as none", async (mode) => {
    const api = await open(mode)
    const edited = api.rest.respond("PATCH /guilds/200/soundboard-sounds/100", { body: wire({ emoji_name: null }) })
    await settle(api.client.soundboard.edit(target, { volume: null, emojiId: "", emojiName: null }))
    expect(edited.requests()[0]?.body).toEqual({ volume: null, emoji_id: null, emoji_name: null })
})

test.each(modes)("%s rejects an answer about another sound", async (mode) => {
    const api = await open(mode)
    api.rest.respond("GET /guilds/200/soundboard-sounds/100", { body: wire({ sound_id: "101" }) })
    expect(await expectErr(api.client.soundboard.fetch(target))).toMatchObject({
        _tag: "GuildOperationError",
        operation: "soundboard.fetch",
        reason: "response",
    })
})

test.each(modes)("%s deletes a sound and names a missing one", async (mode) => {
    const api = await open(mode)
    api.rest.respond("DELETE /guilds/200/soundboard-sounds/100", { status: 204 })
    expect(await settle(api.client.soundboard.delete(target))).toBeUndefined()
    api.rest.respond("DELETE /guilds/200/soundboard-sounds/101", {
        status: 404,
        body: { code: "UNKNOWN_SOUNDBOARD_SOUND", message: "Unknown soundboard sound." },
    })
    const missing = await expectErr(api.client.soundboard.delete({ ...target, id: "101" }))
    expect(errors.isNotFound(missing, "soundboardSound")).toBe(true)
    expect(errors.isNotFound(missing, "guild")).toBe(false)
})

test.each(modes)("%s plays a fetched sound with its community, and a default sound by its ID", async (mode) => {
    const api = await open(mode)
    const played = api.rest.respond("POST /channels/300/send-soundboard-sound", { status: 204 })
    await settle(api.client.soundboard.play("300", decoded))
    await settle(api.client.soundboard.play("300", { id: "1" }))
    await settle(api.client.soundboard.play("300", { id: "1", guildId: null }))
    expect(played.requests().map((request) => request.body)).toEqual([
        { sound_id: "100", source_guild_id: "200" },
        { sound_id: "1" },
        { sound_id: "1" },
    ])
})

test.each(modes)("%s says that the soundboard is off when Fluxer answers with a bare NOT_FOUND", async (mode) => {
    const api = await open(mode)
    api.rest.respond("GET /soundboard-default-sounds", {
        status: 404,
        body: { code: "NOT_FOUND", message: "Not found." },
    })
    api.rest.respond("GET /guilds/200/soundboard-sounds/100", {
        status: 404,
        body: { code: "UNKNOWN_SOUNDBOARD_SOUND", message: "Unknown soundboard sound." },
    })
    api.rest.respond("GET /guilds/200/soundboard-sounds", {
        status: 404,
        body: { code: "NOT_FOUND", message: "Not found." },
    })
    const off = await expectErr(api.client.soundboard.fetchDefaults())
    expect(off.hint).toContain("soundboard is switched off for the whole Fluxer instance")
    const community = await expectErr(api.client.soundboard.fetchAll("200"))
    expect(community.hint).toContain("soundboard is switched off for this community")
    const missing = await expectErr(api.client.soundboard.fetch(target))
    expect(missing.hint).not.toContain("switched off")
})

test.each(modes)("%s names the permissions behind a refused sound", async (mode) => {
    const api = await open(mode)
    api.rest.respond("POST /channels/300/send-soundboard-sound", {
        status: 403,
        body: { code: "MISSING_PERMISSIONS", message: "Missing permissions." },
    })
    const refused = await expectErr(api.client.soundboard.play("300", { id: "1" }))
    expect(errors.requiredPermissions(refused)).toEqual(["Speak", "UseSoundboard"])
})

test.each(modes)("%s reads the community that owns a sound", async (mode) => {
    const api = await open(mode)
    api.rest.respond("GET /soundboard-sounds/100/guild/200", {
        body: { id: "200", name: "Community", icon: null, features: ["DISCOVERABLE"] },
    })
    expect(await settle(api.client.soundboard.fetchSource(target))).toEqual({
        id: "200",
        name: "Community",
        icon: null,
        features: ["DISCOVERABLE"],
    })
})

test.each(modes)("%s sends nothing for input Fluxer refuses", async (mode) => {
    const api = await open(mode)
    const requests = ["GET /guilds/:id/soundboard-sounds", "POST /guilds/:id/soundboard-sounds"].map((route) =>
        api.rest.respond(route, { body: {} }),
    )
    const create = (input: object) => api.client.soundboard.create("200", { name: "Air horn", sound, ...input })
    for (const [path, operation] of [
        ["guildId", api.client.soundboard.fetchAll("../200")],
        ["target.id", api.client.soundboard.fetch({ guildId: "200", id: 100 as never })],
        ["name", create({ name: "x" })],
        ["sound", create({ sound: "https://example.com/airhorn.mp3" })],
        ["sound", create({ sound: "A".repeat(699_056) })],
        ["volume", create({ volume: 1.01 })],
        ["volume", create({ volume: Number.NaN })],
        ["emojiId", create({ emojiId: "party" })],
        ["emojiName", create({ emojiName: "x".repeat(65) })],
        ["input", api.client.soundboard.edit(target, {})],
        ["channelId", api.client.soundboard.play("voice", { id: "1" })],
        ["sound.id", api.client.soundboard.play("300", {} as never)],
    ] as const) {
        const error = await expectErr<unknown, unknown>(operation)
        expect(error, path).toMatchObject({
            reason: "input",
            outcome: "notDispatched",
            inputValidation: expect.objectContaining({ path }),
        })
    }
    expect(requests.flatMap((route) => route.requests())).toEqual([])
})

test.each(modes)("%s accepts the largest sound Fluxer accepts", async (mode) => {
    const api = await open(mode)
    const created = api.rest.respond("POST /guilds/200/soundboard-sounds", { body: wire() })
    const largest = Buffer.alloc(512 * 1024).toString("base64")
    await settle(api.client.soundboard.create("200", { name: "Air horn", sound: `data:audio/mpeg;base64,${largest}` }))
    expect(created.requests()).toHaveLength(1)
})

test("the audio address follows the instance and refuses a malformed ID", () => {
    expect(assets.soundboardSound({ id: "100" })).toMatch(/\/soundboard-sounds\/100$/)
    const instance = createInstanceAssets("https://media.example.test", "https://static.example.test")
    expect(instance.soundboardSound({ id: "1" })).toBe("https://media.example.test/soundboard-sounds/1")
    expect(() => assets.soundboardSound({ id: "../1" })).toThrow(AssetUrlError)
})
