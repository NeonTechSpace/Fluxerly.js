import { readFileSync } from "node:fs"
import { Effect, Exit, Scope } from "effect"
import { expect, onTestFinished, test } from "vitest"
import {
    ChannelType,
    type ExpressionMetadata,
    type GuildEmoji,
    type GuildSticker,
    type Message,
    type SelfUser,
} from "../../src/index.js"
import { permissionRequirements } from "../../src/internal/permission-requirements.js"
import { hostedDiscoveryDocument, hostedDiscoveryUrl } from "../../src/internal/testing/discovery.js"
import {
    createDryRunTransport,
    createFixtures,
    createTestClient as createDefaultTestClient,
    type TestClientOptions,
} from "../../src/testing.js"
import { createTestClient as createNativeTestClient } from "../../src/effect-testing.js"
import { modes, setup, type Mode } from "../support/both-apis.js"
import { expectErr, settle } from "../support/settle.js"

async function open(mode: Mode, options: Pick<TestClientOptions, "cache"> = {}) {
    if (mode === "default") {
        const test = createDefaultTestClient(options)
        onTestFinished(() => test.shutdown())
        return test
    }
    const scope = Scope.makeUnsafe()
    onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)))
    return Effect.runPromise(createNativeTestClient(options).pipe(Scope.provide(scope)))
}

const userWire = (id = "30", extra: Record<string, unknown> = {}) => ({
    id,
    username: `user_${id}`,
    discriminator: "0001",
    global_name: `User ${id}`,
    avatar: null,
    avatar_color: null,
    flags: 0,
    bot: false,
    system: false,
    ...extra,
})

test.each(modes)("%s checks user tag availability and validates username and discriminator locally", async (mode) => {
    const api = await open(mode)
    let taken = true
    const route = api.rest.respond("GET /users/check-tag", () => ({ body: { taken } }))

    const first = await settle(api.client.users.checkTag({ username: "fluxer_bot", discriminator: "0042" }))
    taken = false
    const second = await settle(api.client.users.checkTag({ username: "fluxer_bot", discriminator: "0042" }))

    expect(first).toEqual({ taken: true })
    expect(second).toEqual({ taken: false })
    expect(Object.isFrozen(first)).toBe(true)
    expect(route.requests()).toHaveLength(2)
    const params = new URL(route.requests()[0]!.url).searchParams
    expect(params.get("username")).toBe("fluxer_bot")
    expect(params.get("discriminator")).toBe("0042")

    for (const invalid of [
        { username: "", discriminator: "0001" },
        { username: "has space", discriminator: "0001" },
        { username: "a".repeat(33), discriminator: "0001" },
        { username: "valid", discriminator: "" },
        { username: "valid", discriminator: "12345" },
        { username: "valid", discriminator: "abcd" },
        { username: "valid", discriminator: "0001", extra: true },
    ]) {
        const error = await expectErr(api.client.users.checkTag(invalid as never))
        expect(error).toMatchObject({
            _tag: "UserOperationError",
            operation: "users.checkTag",
            reason: "input",
            outcome: "notDispatched",
        })
    }
    expect(route.requests()).toHaveLength(2)
})

test.each(modes)("%s fetches experiments with typed camelCase keys, raw map and conditional 304 ETag", async (mode) => {
    const api = await open(mode)
    let respondNotModified = false
    const route = api.rest.respond("GET /experiments", () =>
        respondNotModified
            ? { status: 304, headers: { etag: '"exp-v2"' } }
            : {
                  status: 200,
                  headers: { etag: '"exp-v2"' },
                  body: {
                      poll_interval_seconds: 300,
                      poll_jitter_percent: 15,
                      assignments: {
                          domain_migration: { enabled: true },
                          channel_threads: { active: true, config_version: 4 },
                          plutonium_page: { enabled: false },
                          voice_p2p: { enabled: true, max_participants: 8 },
                          guild_visits: { enabled: true },
                          token_send_warning: { enabled: true },
                          polls: { enabled: true, experiment_enabled: false },
                          self_assignable_roles: { enabled: true, experiment_enabled: true },
                          favorites: { enabled: false, experiment_enabled: false },
                          future_flag: { enabled: true, weight: 2 },
                      },
                  },
              },
    )

    const full = await settle(api.client.instance.fetchExperiments())
    expect(full).toEqual({
        modified: true,
        etag: '"exp-v2"',
        pollIntervalSeconds: 300,
        pollJitterPercent: 15,
        assignments: {
            domainMigration: { enabled: true },
            channelThreads: { active: true, configVersion: 4 },
            plutoniumPage: { enabled: false },
            voiceP2p: { enabled: true, maxParticipants: 8 },
            guildVisits: { enabled: true },
            tokenSendWarning: { enabled: true },
            polls: { enabled: true, experimentEnabled: false },
            selfAssignableRoles: { enabled: true, experimentEnabled: true },
            favorites: { enabled: false, experimentEnabled: false },
            raw: {
                domain_migration: { enabled: true },
                channel_threads: { active: true, config_version: 4 },
                plutonium_page: { enabled: false },
                voice_p2p: { enabled: true, max_participants: 8 },
                guild_visits: { enabled: true },
                token_send_warning: { enabled: true },
                polls: { enabled: true, experiment_enabled: false },
                self_assignable_roles: { enabled: true, experiment_enabled: true },
                favorites: { enabled: false, experiment_enabled: false },
                future_flag: { enabled: true, weight: 2 },
            },
        },
    })
    if (full.modified) {
        expect(Object.isFrozen(full)).toBe(true)
        expect(Object.isFrozen(full.assignments)).toBe(true)
        expect(Object.isFrozen(full.assignments.tokenSendWarning)).toBe(true)
        expect(Object.isFrozen(full.assignments.raw)).toBe(true)
        expect(Object.isFrozen(full.assignments.raw.future_flag)).toBe(true)
    }

    respondNotModified = true
    const cached = await settle(api.client.instance.fetchExperiments({ etag: '"exp-v2"' }))
    expect(cached).toEqual({ modified: false, etag: '"exp-v2"' })
    expect(route.requests()[1]!.headers["if-none-match"]).toBe('"exp-v2"')

    for (const badEtag of ["", "bad\r\nheader", "x".repeat(513), 42]) {
        const error = await expectErr(api.client.instance.fetchExperiments({ etag: badEtag as never }))
        expect(error).toMatchObject({
            _tag: "GuildOperationError",
            operation: "instance.fetchExperiments",
            reason: "input",
            outcome: "notDispatched",
        })
    }
    expect(route.requests()).toHaveLength(2)
})

test.each(modes)("%s preserves older token warning assignments and rejects malformed values", async (mode) => {
    const api = await open(mode)
    let assignments: Record<string, unknown> = {}
    api.rest.respond("GET /experiments", () => ({
        body: { poll_interval_seconds: 300, poll_jitter_percent: 15, assignments },
    }))

    const absent = await settle(api.client.instance.fetchExperiments())
    expect(absent).toMatchObject({ modified: true, assignments: { raw: {} } })
    if (absent.modified) expect(absent.assignments).not.toHaveProperty("tokenSendWarning")

    assignments = { token_send_warning: { enabled: false } }
    const legacy = await settle(api.client.instance.fetchExperiments())
    expect(legacy).toMatchObject({
        modified: true,
        assignments: { tokenSendWarning: { enabled: false }, raw: assignments },
    })

    assignments = { token_send_warning: { enabled: "false" } }
    expect(await expectErr(api.client.instance.fetchExperiments())).toMatchObject({
        operation: "instance.fetchExperiments",
        reason: "response",
    })
})

test.each(modes)("%s validates group DM recipients and dry-runs creation with the requested users", async (mode) => {
    const contract = JSON.parse(
        readFileSync(new URL("../contract/fixtures/fluxer-contract-sources.json", import.meta.url), "utf8"),
    ) as { extracted: { openapi: { groupDmRecipients: { minItems: number; maxItems: number } } } }
    const { minItems, maxItems } = contract.extracted.openapi.groupDmRecipients
    const fixtures = createFixtures()
    const author = fixtures.botUser({ id: "700" })
    const transport = createDryRunTransport(
        {
            fetch: async (url) => {
                if (url === hostedDiscoveryUrl) return Response.json(hostedDiscoveryDocument)
                throw new Error(`Unexpected request to ${url}`)
            },
        },
        { fixtures, author },
    )
    const { directMessages } = await setup(mode, { transport })
    const ids = Array.from({ length: maxItems + 1 }, (_, index) => String(index + 1))
    for (const count of [minItems, 49, 50, maxItems]) {
        const recipients = ids.slice(0, count)
        const group = await settle(directMessages.openGroup(recipients))
        expect(group).toMatchObject({ type: "group", ownerId: author.id })
        expect(group.recipients.map((user) => user.id)).toEqual(recipients)
        expect(transport.writes().at(-1)?.body).toEqual({ recipients })
    }

    transport.clearWrites()
    for (const [invalid, constraint] of [
        [ids, "length"],
        [["30", "30"], "unique"],
        [["30", " 30 "], "unique"],
        [["bad"], "format"],
    ] as const) {
        expect(await expectErr(directMessages.openGroup(invalid))).toMatchObject({
            _tag: "UserOperationError",
            operation: "directMessages.openGroup",
            reason: "input",
            outcome: "notDispatched",
            inputValidation: { constraint },
        })
    }
    expect(transport.writes()).toEqual([])
})

test.each(modes)(
    "%s keeps cached conversations after a group size rejection but clears them on an unknown outcome",
    async (mode) => {
        const api = await open(mode, { cache: { directMessages: true } })
        const { directMessages } = api.client
        const dm = api.fixtures.dmChannel()
        api.rest.respond(`GET /channels/${dm.id}`, { body: dm })
        const existing = await settle(directMessages.fetch(dm.id))
        const route = api.rest.respond("POST /users/@me/channels", {
            status: 400,
            body: { code: "MAX_GROUP_DM_RECIPIENTS" },
        })
        expect(await expectErr(directMessages.openGroup(["30", "31"]))).toMatchObject({
            status: 400,
            outcome: "rejected",
            apiError: { code: "resourceLimit", providerCode: "MAX_GROUP_DM_RECIPIENTS" },
        })
        expect(route.requests()).toHaveLength(1)
        expect(await settle(directMessages.get(dm.id))).toEqual(existing)

        route.remove()
        api.rest.respond("POST /users/@me/channels", { body: dm })
        expect(await expectErr(directMessages.openGroup([]))).toMatchObject({ reason: "response", outcome: "unknown" })
        expect(await settle(directMessages.get(dm.id))).toBeUndefined()
    },
)

test.each(modes)(
    "%s opens, edits and closes group direct messages with nsfw, silent and deleteMessages",
    async (mode) => {
        const api = await open(mode, { cache: { directMessages: true, messages: true } })
        const groupWire = (nsfw = false) => ({
            id: "700",
            type: 3,
            name: "Team chat",
            icon: null,
            owner_id: "30",
            last_message_id: null,
            nsfw,
            recipients: [userWire("30"), userWire("31")],
        })
        api.rest.respond("GET /channels/700", { body: groupWire(false) })
        const openRoute = api.rest.respond("POST /users/@me/channels", { body: groupWire(false) })
        const editRoute = api.rest.respond("PATCH /channels/700", { body: groupWire(true) })
        const msgRoute = api.rest.respond("GET /channels/700/messages/900", {
            body: api.fixtures.message({ id: "900", channel_id: "700" }),
        })
        const removeRoute = api.rest.respond("DELETE /channels/700/recipients/31", { status: 204 })
        const closeRoute = api.rest.respond("DELETE /channels/700", { status: 204 })

        const opened = await settle(api.client.directMessages.openGroup(["30", "31"]))
        expect(opened).toMatchObject({ id: "700", type: "group", nsfw: false })
        expect(openRoute.requests()[0]!.body).toEqual({ recipients: ["30", "31"] })
        expect(await settle(api.client.directMessages.get("700"))).toMatchObject({ id: "700" })

        const edited = await settle(api.client.directMessages.editGroup("700", { nsfw: true }))
        expect(edited.nsfw).toBe(true)
        expect(editRoute.requests()[0]!.body).toEqual({ nsfw: true })

        await settle(api.client.messages.fetch({ channelId: "700", id: "900" }))
        expect(await settle(api.client.messages.get({ channelId: "700", id: "900" }))).toBeDefined()

        await settle(api.client.directMessages.removeRecipient("700", "31", { silent: true }))
        const removeParams = new URL(removeRoute.requests()[0]!.url).searchParams
        expect(removeParams.get("silent")).toBe("true")
        expect(removeParams.get("delete_messages")).toBeNull()

        await settle(api.client.messages.fetch({ channelId: "700", id: "900" }))
        expect(await settle(api.client.messages.get({ channelId: "700", id: "900" }))).toBeDefined()

        await settle(api.client.directMessages.close("700", { silent: true, deleteMessages: true }))
        const closeParams = new URL(closeRoute.requests()[0]!.url).searchParams
        expect(closeParams.get("silent")).toBe("true")
        expect(closeParams.get("delete_messages")).toBe("true")
        expect(await settle(api.client.messages.get({ channelId: "700", id: "900" }))).toBeUndefined()
        expect(msgRoute.requests()).toHaveLength(2)

        expect(await expectErr(api.client.directMessages.editGroup("700", { nsfw: "yes" as never }))).toMatchObject({
            reason: "input",
            outcome: "notDispatched",
        })
    },
)

test.each(modes)(
    "%s edits channel parentId, deletes channels with deleteMessages and leaves guilds with deleteMessages",
    async (mode) => {
        const api = await open(mode, { cache: { channels: true, messages: true } })
        const guildId = api.fixtures.ids.guild
        const channelId = api.fixtures.ids.channel
        const editRoute = api.rest.respond(`PATCH /channels/${channelId}`, ({ body }) => ({
            body: api.fixtures.channel({
                id: channelId,
                guild_id: guildId,
                parent_id: (body as { parent_id?: string | null }).parent_id ?? null,
            }),
        }))
        api.rest.respond(`GET /channels/${channelId}/messages/901`, {
            body: api.fixtures.message({ id: "901", channel_id: channelId }),
        })
        const deleteRoute = api.rest.respond(`DELETE /channels/${channelId}`, { status: 204 })
        const leaveRoute = api.rest.respond(`DELETE /users/@me/guilds/${guildId}`, { status: 204 })

        const moved = await settle(api.client.channels.edit(channelId, { parentId: "555" }))
        expect(moved.parentId).toBe("555")
        expect(editRoute.requests()[0]!.body).toEqual({ parent_id: "555" })

        const cleared = await settle(api.client.channels.edit(channelId, { parentId: null }))
        expect(cleared.parentId).toBeNull()
        expect(editRoute.requests()[1]!.body).toEqual({ parent_id: null })

        await settle(api.client.messages.fetch({ channelId, id: "901" }))
        expect(await settle(api.client.messages.get({ channelId, id: "901" }))).toBeDefined()

        await settle(api.client.channels.delete(channelId, { deleteMessages: true }))
        expect(new URL(deleteRoute.requests()[0]!.url).searchParams.get("delete_messages")).toBe("true")
        expect(await settle(api.client.messages.get({ channelId, id: "901" }))).toBeUndefined()

        await settle(api.client.guilds.leave(guildId))
        expect(new URL(leaveRoute.requests()[0]!.url).searchParams.get("delete_messages")).toBe("false")
        await settle(api.client.guilds.leave(guildId, { deleteMessages: true }))
        expect(new URL(leaveRoute.requests()[1]!.url).searchParams.get("delete_messages")).toBe("true")
        expect(await expectErr(api.client.guilds.leave(guildId, { deleteMessages: "yes" as never }))).toMatchObject({
            reason: "input",
            outcome: "notDispatched",
        })
    },
)

test.each(modes)("%s performs atomic moderator member edits and updates member cache", async (mode) => {
    const api = await open(mode, { cache: { members: true } })
    const guildId = api.fixtures.ids.guild
    const userId = "30"
    const route = api.rest.respond(`PATCH /guilds/${guildId}/members/${userId}`, {
        body: {
            guild_id: guildId,
            user: userWire(userId),
            nick: "Updated",
            avatar: null,
            roles: ["41", "42"],
            joined_at: "2026-01-01T00:00:00.000Z",
            mute: true,
            deaf: false,
            communication_disabled_until: "2026-12-31T00:00:00.000Z",
        },
    })

    const member = await settle(
        api.client.members.edit(
            { guildId, userId },
            {
                nickname: "Updated",
                roleIds: ["41", "42"],
                muted: true,
                deafened: false,
                channelId: "88",
                connectionId: "conn-1",
                communicationDisabledUntil: "2026-12-31T00:00:00.000Z",
                timeoutReason: "Spam",
            },
            { auditReason: "Moderation action" },
        ),
    )

    expect(member).toMatchObject({
        guildId,
        userId,
        nickname: "Updated",
        roleIds: ["41", "42"],
        isMuted: true,
        isDeafened: false,
        communicationDisabledUntil: "2026-12-31T00:00:00.000Z",
    })
    expect(route.requests()[0]!.body).toEqual({
        nick: "Updated",
        roles: ["41", "42"],
        mute: true,
        deaf: false,
        channel_id: "88",
        connection_id: "conn-1",
        communication_disabled_until: "2026-12-31T00:00:00.000Z",
        timeout_reason: "Spam",
    })
    expect(route.requests()[0]!.headers["x-audit-log-reason"]).toBe("Moderation%20action")
    expect(await settle(api.client.members.get({ guildId, userId }))).toEqual(member)
    expect(Object.hasOwn(permissionRequirements, "members.edit")).toBe(false)

    for (const invalid of [{}, { unknown: true }, { muted: "yes" }]) {
        const error = await expectErr(api.client.members.edit({ guildId, userId }, invalid as never))
        expect(error).toMatchObject({
            _tag: "GuildOperationError",
            operation: "members.edit",
            reason: "input",
            outcome: "notDispatched",
        })
    }
})

test.each(modes)(
    "%s decodes expression nsfw, spreads sticker edits and accepts expression reaction inputs",
    async (mode) => {
        const api = await open(mode)
        const guildId = api.fixtures.ids.guild
        api.rest.respond(`GET /guilds/${guildId}/emojis`, {
            body: [{ id: "100", name: "spicy", animated: false, nsfw: true }],
        })
        api.rest.respond(`GET /guilds/${guildId}/stickers`, {
            body: [{ id: "101", name: "wave", animated: false, nsfw: true, description: "Hi", tags: ["hi"] }],
        })
        const stickerEdit = api.rest.respond(`PATCH /guilds/${guildId}/stickers/101`, {
            body: { id: "101", name: "wave2", animated: false, nsfw: true, description: "Hi", tags: ["hi"] },
        })
        const reactionAdd = api.rest.respond("PUT /channels/20/messages/10/reactions/:emoji/@me", { status: 204 })

        const emojis: readonly GuildEmoji[] = await settle(api.client.emojis.fetchAll(guildId))
        const stickers: readonly GuildSticker[] = await settle(api.client.stickers.fetchAll(guildId))
        expect(emojis[0]!.nsfw).toBe(true)
        expect(stickers[0]!.nsfw).toBe(true)

        const updated = await settle(api.client.stickers.edit(stickers[0]!, { ...stickers[0]!, name: "wave2" }))
        expect(updated.name).toBe("wave2")
        expect(stickerEdit.requests()[0]!.body).toEqual({ name: "wave2", description: "Hi", tags: ["hi"] })

        const metadata: ExpressionMetadata = {
            id: "100",
            guildId,
            name: "spicy",
            animated: false,
            allowCloning: true,
        }
        await settle(
            api.client.messages.addReaction({ channelId: "20", id: "10" }, emojis[0]!, { sessionId: "sess-1" }),
        )
        await settle(api.client.messages.addReaction({ channelId: "20", id: "10" }, metadata, { sessionId: "sess-2" }))
        expect(new URL(reactionAdd.requests()[0]!.url).searchParams.get("session_id")).toBe("sess-1")
        expect(new URL(reactionAdd.requests()[1]!.url).searchParams.get("session_id")).toBe("sess-2")

        expect(
            await expectErr(api.client.messages.addReaction({ channelId: "20", id: "10" }, "👍", { sessionId: "" })),
        ).toMatchObject({ reason: "input", outcome: "notDispatched" })
    },
)

test.each(modes)("%s decodes thread slop, documentsIndexed, memberIdsPreview and message call", async (mode) => {
    const api = await open(mode)
    const forum = api.fixtures.forumChannel()
    const threadWire = {
        ...api.fixtures.thread({ parent_id: forum.id, type: ChannelType.PublicThread }),
        member_ids_preview: ["30", "31"],
    }
    const search = api.rest.respond(`GET /channels/${forum.id}/threads/search`, {
        body: { threads: [threadWire], members: [], has_more: false, total_results: 1 },
    })

    const page = await settle(api.client.threads.search(forum.id, { name: "hello world", slop: 3 }))
    expect(page.indexing).toBe(false)
    if (!page.indexing) expect(page.threads[0]!.memberIdsPreview).toEqual(["30", "31"])
    expect(new URL(search.requests()[0]!.url).searchParams.get("slop")).toBe("3")

    for (const badSlop of [-1, 101, 1.5, "2"]) {
        expect(await expectErr(api.client.threads.search(forum.id, { slop: badSlop as never }))).toMatchObject({
            reason: "input",
            outcome: "notDispatched",
        })
    }

    api.rest.respond("GET /channels/20/messages/500", {
        body: api.fixtures.message({
            id: "500",
            channel_id: "20",
            call: { participants: ["30", "31"], ended_timestamp: "2026-01-01T00:05:00.000Z" },
        }),
    })
    const message: Message = await settle(api.client.messages.fetch({ channelId: "20", id: "500" }))
    expect(message.call).toEqual({ participants: ["30", "31"], endedAt: "2026-01-01T00:05:00.000Z" })
    expect(Object.isFrozen(message.call)).toBe(true)

    const slimScope = Scope.makeUnsafe()
    const slimApi =
        mode === "default"
            ? (() => {
                  const client = createDefaultTestClient({ messageFields: ["pinned"] })
                  onTestFinished(() => client.shutdown())
                  return client
              })()
            : await (() => {
                  onTestFinished(() => Effect.runPromise(Scope.close(slimScope, Exit.void)))
                  return Effect.runPromise(
                      createNativeTestClient({ messageFields: ["pinned"] }).pipe(Scope.provide(slimScope)),
                  )
              })()
    slimApi.rest.respond("GET /channels/20/messages/500", {
        body: api.fixtures.message({
            id: "500",
            channel_id: "20",
            call: { participants: ["30"], ended_timestamp: null },
        }),
    })
    const slim = await settle(slimApi.client.messages.fetch({ channelId: "20", id: "500" }))
    expect(Object.hasOwn(slim, "call")).toBe(false)
})

test.each(modes)(
    "%s returns SelfUser from users.fetchSelf while keeping private fields out of cache and snapshots",
    async (mode) => {
        const api = await open(mode, { cache: { users: true } })
        api.rest.respond("GET /users/@me", {
            body: userWire("99", {
                bot: true,
                email: "self-private@example.test",
                verified: true,
                mfa_enabled: true,
                phone: null,
                locale: "en-US",
                nsfw_allowed: true,
                premium_type: 1,
                authenticator_types: [0],
                has_dismissed_premium_onboarding: false,
                acls: ["read"],
                traits: ["beta"],
            }),
        })

        const self: SelfUser = await settle(api.client.users.fetchSelf())
        expect(self).toMatchObject({
            id: "99",
            email: "self-private@example.test",
            verified: true,
            mfaEnabled: true,
            nsfwAllowed: true,
            premiumType: 1,
            authenticatorTypes: [0],
            hasDismissedPremiumOnboarding: false,
            acls: ["read"],
            traits: ["beta"],
        })
        const cached = await settle(api.client.users.get("99"))
        expect(cached).toMatchObject({ id: "99", username: "user_99", isBot: true })
        expect(JSON.stringify(cached)).not.toContain("self-private@example.test")
        expect(Object.hasOwn(cached!, "email")).toBe(false)
        expect(Object.hasOwn(cached!, "mfaEnabled")).toBe(false)

        const snapshot = await settle(api.client.cache.exportSnapshot())
        expect(JSON.stringify(snapshot)).not.toContain("self-private@example.test")

        // Cache snapshot import rejects ChannelType.DM and ChannelType.GroupDM entries inside guild channels
        const channelApi = await open(mode, { cache: { channels: true } })
        const baseSnapshot = await settle(channelApi.client.cache.exportSnapshot())
        const imported = await settle(
            channelApi.client.cache.importSnapshot({
                ...baseSnapshot,
                entries: {
                    ...baseSnapshot.entries,
                    channels: [
                        {
                            key: "10",
                            value: { id: "10", guildId: "20", type: ChannelType.DM, name: "dm", position: 0 },
                            expiresAt: null,
                        },
                        {
                            key: "11",
                            value: { id: "11", guildId: "20", type: ChannelType.GroupDM, name: "group", position: 0 },
                            expiresAt: null,
                        },
                    ],
                },
            } as never),
        )
        expect(imported.imported).toBe(0)
        expect(imported.skipped).toBe(2)
    },
)

test.each(modes)(
    "%s forwards user profile mutual queries, badge catalog version and decodes guild image dimensions",
    async (mode) => {
        const api = await open(mode)
        const profileRoute = api.rest.respond("GET /users/30/profile", {
            body: {
                user: userWire("30"),
                user_profile: { bio: null, pronouns: null, banner: null, accent_color: null },
            },
        })
        await settle(api.client.users.fetchProfile("30", { withMutualFriends: true, withMutualGuilds: true }))
        const profileParams = new URL(profileRoute.requests()[0]!.url).searchParams
        expect(profileParams.get("with_mutual_friends")).toBe("true")
        expect(profileParams.get("with_mutual_guilds")).toBe("true")

        const badgeRoute = api.rest.respond("GET /instance/badges", {
            body: { version: "v7", badges: [], next: null },
        })
        await settle(api.client.instance.fetchBadges({ ids: ["10"], version: "v7" }))
        await settle(api.client.instance.fetchBadges({ limit: 5, version: "v7" }))
        expect(new URL(badgeRoute.requests()[0]!.url).searchParams.get("version")).toBe("v7")
        expect(new URL(badgeRoute.requests()[1]!.url).searchParams.get("version")).toBe("v7")

        const guildId = api.fixtures.ids.guild
        api.rest.respond(`GET /guilds/${guildId}`, {
            body: {
                ...api.fixtures.guild({ id: guildId }),
                banner_width: 960,
                banner_height: 540,
                splash_width: 1920,
                splash_height: 1080,
                embed_splash_width: 1200,
                embed_splash_height: 630,
            },
        })
        const guild = await settle(api.client.guilds.fetch(guildId))
        expect(guild).toMatchObject({
            bannerWidth: 960,
            bannerHeight: 540,
            splashWidth: 1920,
            splashHeight: 1080,
            embedSplashWidth: 1200,
            embedSplashHeight: 630,
        })
    },
)
