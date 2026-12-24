import { describe, expect, test } from "vitest"
import * as Effect from "effect/Effect"
import {
    AuditLogActions,
    createWebhookClient,
    parseWebhookUrl,
    Permissions,
    type WebhookClient,
    type WebhookMessageInput,
} from "../../src/index.js"
import { createWebhookClient as createNativeWebhookClient } from "../../src/effect.js"
import { createEdgeWebhookClient } from "../../src/edge.js"
import {
    createFixtures,
    createTestBot,
    createTestClient,
    createTestWorld,
    type TestWorld,
    type TestWorldOptions,
    type WireMessage,
    type WireWebhook,
} from "../../src/testing.js"
import { createTestClient as createNativeTestClient } from "../../src/effect-testing.js"
import { expectErr, settle } from "../support/settle.js"

const basic = Permissions.ViewChannel | Permissions.SendMessages | Permissions.ReadMessageHistory
const manager = basic | Permissions.ManageWebhooks
const refusal = (status: number, providerCode: string) => ({ status, apiError: { providerCode } })
const hide = (bits: bigint) => ({ id: "@everyone", type: "role" as const, deny: bits })
const png = "data:image/png;base64,iVBORw0KGgo="
const forumId = "910"
const forumTag = { id: "77", name: "news", moderated: false, emoji_id: null, emoji_name: null }
const forum = {
    id: forumId,
    type: 15,
    name: "forum",
    available_tags: [forumTag, { ...forumTag, id: "78", moderated: true }],
}

/** A connected client over a world with one seeded webhook in the default channel */
async function openWorld(options: TestWorldOptions = {}) {
    const world = createTestWorld({ syncGateway: true, botPermissions: manager, webhooks: [{ id: "900" }], ...options })
    const api = createTestClient({ world })
    await api.ready()
    const clients: WebhookClient[] = []
    const seen: [string, Record<string, unknown>][] = []
    api.client.on("raw", ({ t, d }) => {
        seen.push([t, d as unknown as Record<string, unknown>])
    })
    const post = (fields: Parameters<typeof world.fixtures.message>[0] = {}) => {
        const message = world.fixtures.message({
            channel_id: world.channel.id,
            author: world.personas.member.user,
            ...fields,
        })
        world.messages.set(message.id, message)
        return { id: message.id, channelId: message.channel_id }
    }
    return {
        world,
        api,
        client: api.client,
        ch: world.channel.id,
        guildId: world.guild.id,
        post,
        /** The webhook client an application would build from a webhook's credentials */
        webhook(id = "900", token = world.webhooks.get(id)?.token ?? "missing") {
            const opened = createWebhookClient({ id, token, transport: api.transport, logging: { level: "silent" } })
            clients.push(opened)
            return opened
        },
        /** Gateway events since the last call, without the ones of startup */
        async events() {
            await api.idle()
            return seen.splice(0).filter(([type]) => type !== "GUILD_CREATE" && type !== "READY")
        },
        async [Symbol.asyncDispose]() {
            for (const opened of clients) await opened.shutdown()
            await api.shutdown()
        },
    }
}

async function errorOf(attempt: unknown): Promise<unknown> {
    const result = (await attempt) as { readonly error?: unknown }
    if (result.error === undefined) expect.fail("Expected an error result")
    return result.error
}

/** Send a request the typed clients would refuse to build, and return its status and body */
async function raw(
    test: { transport: { fetch(url: string, init: RequestInit): Promise<Response> } },
    line: string,
    body?: unknown,
) {
    const [method, path] = line.split(" ")
    const response = await test.transport.fetch(`https://fluxer.com/api/v1${path}`, {
        method: method!,
        ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
    })
    const text = await response.text()
    return { status: response.status, body: (text === "" ? undefined : JSON.parse(text)) as Record<string, unknown> }
}
const tokenPath = (world: TestWorld, id = "900") => `/webhooks/${id}/${world.webhooks.get(id)!.token}`

describe("managing webhooks as the bot", () => {
    test("create, read, move and delete change the world, its audit log and its events", async () => {
        await using open = await openWorld({
            channels: [{ id: "901" }],
            botPermissions: manager | Permissions.ViewAuditLog,
        })
        const { client, world, ch, guildId } = open
        const { webhook, credentials } = await settle(
            client.webhooks.create(ch, { name: " Alerts ", avatar: png }, { auditReason: "monitoring" }),
        )
        expect(webhook).toMatchObject({ name: "Alerts", channelId: ch, guildId, creator: { id: world.botUser.id } })
        expect(webhook.avatar).toMatch(/^[0-9a-f]{8}$/)
        expect(await open.events()).toEqual([["WEBHOOKS_UPDATE", { guild_id: guildId, channel_id: ch }]])

        expect(await settle(client.webhooks.fetch(webhook.id))).toEqual(webhook)
        const read = await settle(client.webhooks.fetchCredentials(webhook.id))
        expect(read.credentials.revealToken()).toBe(credentials.revealToken())
        const listed = [
            await settle(client.webhooks.fetchForChannel(ch)),
            await settle(client.webhooks.fetchForGuild(guildId)),
        ]
        for (const webhooks of listed) expect(webhooks.map(({ id }) => id)).toEqual(["900", webhook.id])

        const moved = await settle(client.webhooks.edit(webhook.id, { name: "Pages", avatar: null, channelId: "901" }))
        expect(moved).toMatchObject({ name: "Pages", avatar: null, channelId: "901" })
        await settle(client.webhooks.edit(webhook.id, { name: "Pages" }))
        await settle(client.webhooks.delete(webhook.id))
        expect((await open.events()).map(([, payload]) => payload.channel_id)).toEqual([ch, "901", "901", "901"])
        expect(await expectErr(client.webhooks.fetch(webhook.id))).toMatchObject(refusal(404, "UNKNOWN_WEBHOOK"))

        // The edit that changed nothing is left out
        const page = await settle(client.auditLogs.fetchPage(guildId))
        const { WebhookCreate, WebhookDelete, WebhookUpdate } = AuditLogActions
        expect(page.entries.map((entry) => entry.actionType)).toEqual([WebhookDelete, WebhookUpdate, WebhookCreate])
        expect(world.auditLogs[0]).toMatchObject({
            target_id: webhook.id,
            reason: "monitoring",
            options: { channel_id: ch, type: 1 },
        })
        expect(world.auditLogs[1]!.changes).toEqual([
            { key: "channel_id", old_value: ch, new_value: "901" },
            { key: "name", old_value: "Alerts", new_value: "Pages" },
            { key: "avatar_hash", old_value: webhook.avatar, new_value: null },
        ])
    })

    test("every operation follows the permissions of the webhook's channel", async () => {
        const { ViewChannel, ManageWebhooks, Administrator } = Permissions
        for (const held of [0n, ViewChannel, ManageWebhooks, ViewChannel | ManageWebhooks, Administrator])
            for (const denied of [0n, ViewChannel, ManageWebhooks]) {
                await using open = await openWorld({
                    botPermissions: held,
                    overwrites: [hide(denied)],
                    roles: [],
                    channels: [{ id: "901" }],
                })
                const { client, world, ch } = open
                world.roles.set(world.guild.id, { ...world.roles.get(world.guild.id)!, permissions: "0" })
                const everything = held === Administrator
                const [sees, manages] = [ViewChannel, ManageWebhooks].map(
                    (bit) => everything || ((held & bit) !== 0n && denied !== bit),
                ) as [boolean, boolean]
                const byChannel = !sees
                    ? refusal(404, "UNKNOWN_CHANNEL")
                    : manages
                      ? undefined
                      : refusal(403, "MISSING_PERMISSIONS")
                const byId = sees && manages ? undefined : refusal(403, "MISSING_PERMISSIONS")
                const attempts = [
                    [client.webhooks.fetchForChannel(ch), byChannel],
                    [client.webhooks.create(ch, { name: "New" }), byChannel],
                    [client.webhooks.fetch("900"), byId],
                    [client.webhooks.edit("900", { name: "Edited" }), byId],
                    [client.webhooks.delete("900"), byId],
                ] as const
                for (const [attempt, expected] of attempts) {
                    const result = await attempt
                    if (expected) expect(result.isErr() && result.error).toMatchObject(expected)
                    else expect(result.isOk()).toBe(true)
                }
                expect(world.webhooks.has("900")).toBe(byId !== undefined)

                // The community list needs the permission itself and leaves out channels where the bot lacks it
                const list = await client.webhooks.fetchForGuild(world.guild.id)
                if (everything || (held & ManageWebhooks) !== 0n)
                    expect(list._unsafeUnwrap()).toHaveLength(byChannel === undefined ? 1 : 0)
                else expect(list._unsafeUnwrapErr()).toMatchObject(refusal(403, "MISSING_PERMISSIONS"))
            }
    })

    test("only channels that hold messages or posts can have a webhook", async () => {
        const types = [0, 2, 4, 5, 13, 15, 16, 998]
        await using open = await openWorld({
            channels: types.map((type) => ({ id: `95${type}`, type })),
            threads: [{ id: "960" }],
        })
        const { client } = open
        for (const type of types) {
            const channelId = `95${type}`
            const allowed = type !== 4 && type !== 998
            const attempts = [
                client.webhooks.create(channelId, { name: "New" }),
                client.webhooks.fetchForChannel(channelId),
                client.webhooks.edit("900", { channelId }),
            ]
            for (const attempt of attempts)
                expect([type, (await attempt).map(() => "ok").unwrapOr("refused")]).toEqual([
                    type,
                    allowed ? "ok" : "refused",
                ])
        }
        for (const channelId of ["960", open.world.dmChannel.id, "1"])
            expect(await expectErr(client.webhooks.create(channelId, { name: "New" }))).toMatchObject(
                refusal(404, "UNKNOWN_CHANNEL"),
            )
    })

    test("a move needs a visible channel of the same community where the bot manages webhooks", async () => {
        await using open = await openWorld({
            channels: [
                { id: "901", permission_overwrites: [hide(Permissions.ViewChannel)] },
                { id: "902", permission_overwrites: [hide(Permissions.ManageWebhooks)] },
            ],
            guilds: [{ guild: { id: "990" }, channels: [{ id: "991" }], botPermissions: manager }],
        })
        for (const [channelId, expected] of [
            ["901", refusal(404, "UNKNOWN_CHANNEL")],
            ["902", refusal(403, "MISSING_PERMISSIONS")],
            ["991", refusal(404, "UNKNOWN_CHANNEL")],
        ] as const)
            expect(await expectErr(open.client.webhooks.edit("900", { channelId }))).toMatchObject(expected)
        expect(open.world.webhooks.get("900")!.channel_id).toBe(open.ch)
        expect(await open.events()).toEqual([])
    })

    test("the limits per channel and per community name the number Fluxer applies", async () => {
        const fill = (count: number, channel_id: string) =>
            Array.from({ length: count }, (_, index) => ({
                id: String(20_000 + Number(channel_id) * 100 + index),
                channel_id,
            }))
        const channels = Array.from({ length: 68 }, (_, index) => ({ id: String(100 + index) }))
        await using full = await openWorld({ channels, webhooks: [...fill(15, "100"), { id: "900" }] })
        const perChannel = { status: 400, apiError: { providerCode: "MAX_WEBHOOKS_PER_CHANNEL", limit: 15 } }
        expect(await expectErr(full.client.webhooks.create("100", { name: "New" }))).toMatchObject(perChannel)
        expect(await expectErr(full.client.webhooks.edit("900", { channelId: "100" }))).toMatchObject(perChannel)
        // Editing a webhook in a full channel moves nothing
        await settle(full.client.webhooks.edit(fill(1, "100")[0]!.id, { name: "Kept", channelId: "100" }))

        const webhooks = channels.flatMap(({ id }) => fill(15, id)).slice(0, 1000)
        await using crowded = await openWorld({ channels, webhooks })
        expect(await expectErr(crowded.client.webhooks.create(crowded.ch, { name: "New" }))).toMatchObject({
            apiError: { providerCode: "MAX_WEBHOOKS_PER_GUILD", limit: 1000 },
        })
    })

    test("a webhook that follows an announcement channel shows no token and moves only to text channels", async () => {
        await using open = await openWorld({
            channels: [{ id: "901" }, { id: "902", type: 5 }],
            webhooks: [{ id: "900", type: 2 }],
        })
        const { client } = open
        expect(await settle(client.webhooks.fetch("900"))).toMatchObject({ type: 2 })
        expect(await raw(open.api, "GET /webhooks/900/anything")).toMatchObject({ status: 404 })
        expect((await raw(open.api, "GET /webhooks/900")).body).not.toHaveProperty("token")
        expect(await expectErr(client.webhooks.edit("900", { avatar: png }))).toMatchObject({ status: 400 })
        expect(await expectErr(client.webhooks.edit("900", { channelId: "902" }))).toMatchObject(
            refusal(400, "INVALID_FOLLOW_TARGET_CHANNEL"),
        )
        await settle(client.webhooks.edit("900", { channelId: "901" }))
    })

    test("undeclared webhook writes are flagged, and deleting a channel deletes its webhooks", async () => {
        await using open = await openWorld({
            botPermissions: manager | Permissions.ManageChannels,
            enforceCapabilities: { permissions: basic, mode: "record" },
        })
        await settle(open.client.webhooks.fetch("900"))
        await settle(open.client.webhooks.edit("900", { name: "Edited" }))
        expect(open.world.capabilityViolations()).toMatchObject([
            { method: "PATCH", path: "/webhooks/900", missingPermissions: ["ManageWebhooks"] },
        ])
        await settle(open.client.channels.delete(open.ch))
        expect(open.world.webhooks.size).toBe(0)
    })
})

describe("webhook clients", () => {
    test("default, native and Edge clients reach the world without the bot's permissions", async () => {
        await using open = await openWorld({ botPermissions: 0n, overwrites: [hide(Permissions.SendMessages)] })
        const { world, api } = open
        const token = world.webhooks.get("900")!.token!
        const options = { id: "900", token }
        await settle(open.webhook().send("one"))
        await Effect.runPromise(
            Effect.scoped(
                createNativeWebhookClient({ ...options, transport: api.transport }).pipe(
                    Effect.flatMap((hook) => hook.send("two")),
                ),
            ),
        )
        const edge = createEdgeWebhookClient({ ...options, fetch: api.transport.fetch })
        expect(await edge.send("three")).toMatchObject({ ok: true, data: { webhookId: "900" } })
        const contents = [...world.messages.values()].map((message) => [message.content, message.webhook_id])
        expect(contents).toEqual([
            ["one", "900"],
            ["two", "900"],
            ["three", "900"],
        ])
        expect(await edge.editMessage([...world.messages.keys()][2]!, "changed")).toMatchObject({ ok: true })
        expect(world.auditLogs).toEqual([])
    })

    test("a native test client exposes the same transport", async () => {
        const world = createTestWorld({ webhooks: [{ id: "900" }] })
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const native = yield* createNativeTestClient({ world })
                    const { token } = world.webhooks.get("900")!
                    const hook = yield* createNativeWebhookClient({
                        id: "900",
                        token: token!,
                        transport: native.transport,
                    })
                    yield* hook.send("hello")
                }),
            ),
        )
        expect([...world.messages.values()]).toMatchObject([{ content: "hello", webhook_id: "900" }])
    })

    test("a webhook reads, renames and deletes itself, and no other token opens it", async () => {
        await using open = await openWorld({ webhooks: [{ id: "900" }, { id: "901" }] })
        const { world } = open
        const hook = open.webhook()
        expect(await settle(hook.fetch())).toEqual({
            id: "900",
            guildId: open.guildId,
            channelId: open.ch,
            type: 1,
            name: "fixture-webhook",
            avatar: null,
        })
        expect(await settle(hook.edit({ name: "Renamed", avatar: png }))).toMatchObject({ name: "Renamed" })
        for (const token of [world.webhooks.get("901")!.token!, "wrong", "redacted"]) {
            const stranger = open.webhook("900", token)
            for (const attempt of [
                stranger.fetch(),
                stranger.edit({ name: "Taken" }),
                stranger.send("hi"),
                stranger.fetchMessage("1"),
                stranger.editMessage("1", "hi"),
                stranger.deleteMessage("1"),
                stranger.delete(),
            ])
                expect(await errorOf(attempt)).toMatchObject(refusal(404, "UNKNOWN_WEBHOOK"))
        }
        await settle(hook.delete())
        expect([...world.webhooks.keys()]).toEqual(["901"])
        expect(await expectErr(hook.send("late"))).toMatchObject(refusal(404, "UNKNOWN_WEBHOOK"))
        expect(world.auditLogs).toEqual([])
        expect((await open.events()).map(([type]) => type)).toEqual(["WEBHOOKS_UPDATE", "WEBHOOKS_UPDATE"])
    })

    test("tokens look real, differ per webhook and never appear in requests or logs", async () => {
        const fixtures = createFixtures()
        const tokens = [fixtures.webhook(), fixtures.webhook()].map((webhook) => webhook.token!)
        expect(new Set(tokens).size).toBe(2)
        for (const token of tokens)
            expect(parseWebhookUrl(`https://fluxer.com/api/webhooks/1/${token}`)).toMatchObject({ id: "1", token })

        const lines: string[] = []
        const sink = (record: object) => void lines.push(JSON.stringify(record))
        const world = createTestWorld({ botPermissions: manager })
        const api = createTestClient({ world, logging: { level: "debug", sink } })
        await api.ready()
        const { credentials } = await settle(api.client.webhooks.create(world.channel.id, { name: "Quiet" }))
        const token = credentials.revealToken()
        const url = `https://fluxer.com/api/webhooks/${credentials.id}/${token}`
        const hook = createWebhookClient.fromUrl(url, {
            transport: api.transport,
            logging: { level: "debug", sink },
        })
        const sent = await settle(hook.send("hello"))
        await settle(hook.editMessage(sent.id, "edited"))
        await settle(hook.shutdown())
        await expectErr(api.client.rest.request({ method: "GET", path: "/webhooks/1" }))
        expect(lines.length).toBeGreaterThan(0)
        expect(lines.join("\n") + JSON.stringify(api.requests())).not.toContain(token)
        expect(api.requests().at(-3)).toMatchObject({ path: `/webhooks/${credentials.id}/[redacted]`, matched: true })
        await api.shutdown()
    })
})

describe("webhook messages", () => {
    test("a send stores the shown author, embeds and files, and the bot sees an ordinary message", async () => {
        const all = manager | Permissions.ManageMessages | Permissions.PinMessages | Permissions.CreatePublicThreads
        await using open = await openWorld({ botPermissions: all | Permissions.AddReactions })
        const { client, world, ch } = open
        const received: { webhookId?: string; author: string; content: string }[] = []
        client.on("messageCreate", (message) => {
            const { webhookId, author, content } = message
            received.push({ ...(webhookId ? { webhookId } : {}), author: author.username, content })
        })
        const hook = open.webhook()
        const image = { data: new Uint8Array([1, 2, 3]), filename: "chart.png" }
        const sent = await settle(
            hook.send({
                content: "Disk full",
                username: "Monitor",
                avatarUrl: "https://example.com/monitor.png",
                embeds: [{ title: "Usage", image: { url: "attachment://chart.png" } }],
                attachments: [image, { ...image, filename: "log.txt" }],
            }),
        )
        expect(sent).toMatchObject({
            webhookId: "900",
            author: { id: "900", username: "Monitor", isBot: true },
            content: "Disk full",
            attachments: [{ filename: "log.txt", size: 3 }],
        })
        expect(sent.author.avatar).toMatch(/^[0-9a-f]{8}$/)
        expect(await settle(hook.send("plain"))).toMatchObject({
            author: { username: "fixture-webhook", avatar: null },
        })
        await open.api.idle()
        expect(received).toEqual([
            { webhookId: "900", author: "Monitor", content: "Disk full" },
            { webhookId: "900", author: "fixture-webhook", content: "plain" },
        ])

        expect(await settle(client.messages.fetch(sent))).toMatchObject({ webhookId: "900", content: "Disk full" })
        expect((await settle(client.messages.fetchHistory(ch))).map(({ content }) => content)).toEqual([
            "plain",
            "Disk full",
        ])
        await settle(client.messages.addReaction(sent, "👍"))
        const reply = await settle(client.messages.reply(sent, { content: "Seen", allowedMentions: { users: "all" } }))
        expect(reply).toMatchObject({ referencedMessage: { webhookId: "900" }, mentions: [] })
        await settle(client.messages.pin(sent))
        expect(await settle(hook.fetchMessage(sent.id))).toMatchObject({
            pinned: true,
            reactions: [{ count: 1, me: false }],
        })
        expect(await expectErr(client.messages.edit(sent, "mine"))).toMatchObject(
            refusal(403, "CANNOT_EDIT_OTHER_USER_MESSAGE"),
        )
        await settle(client.threads.createFromMessage(sent, { name: "Incident" }))
        // The webhook is no account, so nothing about it can be fetched as one
        expect(await expectErr(client.users.fetch("900"))).toMatchObject(refusal(404, "UNKNOWN_USER"))
        await settle(client.messages.deleteMany(ch, [sent.id]))
        expect(world.messages.has(sent.id)).toBe(false)
    })

    test("deleting a webhook message as the bot needs Manage Messages", async () => {
        await using open = await openWorld()
        const { client, world } = open
        const sent = await settle(open.webhook().send("spam"))
        expect(await expectErr(client.messages.delete(sent))).toMatchObject(refusal(403, "MISSING_PERMISSIONS"))
        const role = [...world.roles.values()].find(({ name }) => name === "Bot")!
        world.roles.set(role.id, { ...role, permissions: String(manager | Permissions.ManageMessages) })
        await open.events()
        await settle(client.messages.delete(sent))
        // Fluxer names no author, because the webhook is no account
        expect(await open.events()).toEqual([
            ["MESSAGE_DELETE", { id: sent.id, channel_id: open.ch, guild_id: open.guildId, content: "spam" }],
        ])
    })

    test("wait false answers without a body, and hidden channels keep their events from the bot", async () => {
        await using open = await openWorld({
            channels: [
                { id: "901", permission_overwrites: [hide(Permissions.ViewChannel)] },
                { ...forum, permission_overwrites: [hide(Permissions.ViewChannel)] },
            ],
            webhooks: [{ id: "900" }, { id: "902", channel_id: "901" }, { id: "903", channel_id: forumId }],
        })
        expect(await settle(open.webhook().send("quick", { wait: false }))).toBeUndefined()
        expect((await open.events()).map(([type, payload]) => [type, payload.content])).toEqual([
            ["MESSAGE_CREATE", "quick"],
        ])
        const hidden = open.webhook("902")
        const secret = await settle(hidden.send("secret"))
        await settle(hidden.editMessage(secret.id, "changed"))
        await settle(hidden.edit({ name: "Hidden" }))
        await settle(open.webhook("903").send({ content: "secret", threadName: "Hidden" }))
        await settle(hidden.deleteMessage(secret.id))
        expect(await open.events()).toEqual([])
    })

    test("mentions follow the webhook defaults on every shape of allowed_mentions", async () => {
        await using open = await openWorld({ roles: [{ id: "55", mentionable: false }] })
        const { world } = open
        const user = world.personas.member.user.id
        const content = `<@${user}> <@&55> @everyone <@900>`
        // Each expectation reads: Users, roles, everyone. A missing or null setting notifies only accounts
        for (const [allowed_mentions, users, roles, everyone] of [
            [undefined, true, false, false],
            [null, true, false, false],
            [{}, false, false, false],
            [{ parse: [] }, false, false, false],
            [{ parse: ["users"] }, true, false, false],
            [{ parse: ["roles", "everyone"] }, false, true, true],
            [{ replied_user: false }, true, true, true],
            [{ users: [user] }, true, false, false],
            [{ roles: ["55"] }, false, true, false],
        ] as const) {
            const expected = {
                mentions: users ? [expect.objectContaining({ id: user })] : [],
                mention_roles: roles ? ["55"] : [],
                mention_everyone: everyone,
            }
            const body = { content, ...(allowed_mentions === undefined ? {} : { allowed_mentions }) }
            const sent = await raw(open.api, `POST ${tokenPath(world)}?wait=true`, body)
            expect(sent.body, JSON.stringify(allowed_mentions)).toMatchObject(expected)
            const blank = await raw(open.api, `POST ${tokenPath(world)}?wait=true`, { content: "blank" })
            const edited = await raw(open.api, `PATCH ${tokenPath(world)}/messages/${String(blank.body.id)}`, body)
            expect(edited.body, JSON.stringify(allowed_mentions)).toMatchObject(expected)
        }
        const both = { content, allowed_mentions: { parse: ["users"], users: [user] } }
        expect(await raw(open.api, `POST ${tokenPath(world)}?wait=true`, both)).toMatchObject({ status: 400 })
    })

    test("a reply may answer anyone in the channel, while a forward copies only the webhook's own message", async () => {
        await using open = await openWorld({ channels: [{ id: "901" }], webhooks: [{ id: "900" }, { id: "902" }] })
        const { world, ch } = open
        const hook = open.webhook()
        const person = open.post({ content: "help" })
        const own = await settle(hook.send("source"))
        const foreign = await settle(open.webhook("902").send("other"))
        const answerTo = (target: { id: string; channelId: string }) => ({ type: "reply", target }) as const
        const forwardOf = (source: { id: string; channelId: string }): WebhookMessageInput => ({
            messageReference: { type: "forward", source: { source: { id: source.id, channelId: source.channelId } } },
        })

        // Fluxer notifies the person, although the answer to the webhook leaves the message and that mention out
        const notify = { allowedMentions: { users: "all", repliedUser: true } } as const
        const answered = await settle(hook.send({ content: "hi", messageReference: answerTo(person), ...notify }))
        expect(answered.referencedMessage).toBeUndefined()
        expect(answered.mentions).toEqual([])
        expect(world.messages.get(answered.id)!.mentions).toMatchObject([{ id: world.personas.member.user.id }])
        expect((await open.events()).at(-1)![1]).toMatchObject({ referenced_message: { content: "help" } })
        const followUp = await settle(hook.send({ content: "more", messageReference: answerTo(own) }))
        expect(followUp.referencedMessage).toMatchObject({ content: "source" })
        // Editing keeps the notified person, and a reply that notified nobody stays quiet
        const quiet = await settle(hook.send({ content: "hi", messageReference: answerTo(person) }))
        for (const [{ id }, notified] of [
            [answered, 1],
            [quiet, 0],
        ] as const) {
            await settle(hook.editMessage(id, "hello"))
            expect(world.messages.get(id)!.mentions).toHaveLength(notified)
        }

        expect(await settle(hook.send(forwardOf(own)))).toMatchObject({ messageSnapshots: [{ content: "source" }] })
        const elsewhere = open.post({ channel_id: "901" })
        for (const input of [
            forwardOf(person),
            forwardOf(foreign),
            forwardOf(elsewhere),
            { content: "late", messageReference: answerTo({ id: "1", channelId: ch }) },
            { content: "late", messageReference: answerTo(elsewhere) },
        ])
            expect(await errorOf(hook.send(input))).toMatchObject(refusal(404, "UNKNOWN_MESSAGE"))
    })

    test("a webhook edits, fetches and deletes only its own messages", async () => {
        await using open = await openWorld({ webhooks: [{ id: "900" }, { id: "902" }] })
        const hook = open.webhook()
        const foreign = await settle(open.webhook("902").send("other"))
        const bots = await settle(open.client.messages.send(open.ch, "bot"))
        for (const { id } of [foreign, bots, open.post(), { id: "1" }])
            for (const attempt of [hook.fetchMessage(id), hook.editMessage(id, "x"), hook.deleteMessage(id)])
                expect(await errorOf(attempt)).toMatchObject(refusal(404, "UNKNOWN_MESSAGE"))
        const asked = await settle(hook.send({ poll: { question: "?", answers: [{ text: "a" }, { text: "b" }] } }))
        expect(await expectErr(hook.editMessage(asked.id, "x"))).toMatchObject(refusal(400, "CANNOT_EDIT_POLL_MESSAGE"))
        const own = await settle(hook.send("first"))
        await open.events()
        const edited = await settle(hook.editMessage(own.id, { content: "second", embeds: [{ title: "e" }] }))
        expect(edited).toMatchObject({ content: "second", embeds: [{ title: "e" }], webhookId: "900" })
        await settle(hook.deleteMessage(own.id))
        expect((await open.events()).map(([type]) => type)).toEqual(["MESSAGE_UPDATE", "MESSAGE_DELETE"])
        expect(open.world.auditLogs).toEqual([])
    })

    test("a nonce belongs to its webhook and to the channel or forum it was used in", async () => {
        await using open = await openWorld({
            channels: [forum],
            threads: [{ id: "950" }],
            webhooks: [{ id: "900" }, { id: "902" }, { id: "903", channel_id: forumId }],
        })
        const { world, client, ch } = open
        const hook = open.webhook()
        const first = await settle(hook.send({ content: "once", nonce: "n" }))
        expect((await settle(hook.send({ content: "again", nonce: "n" }))).id).toBe(first.id)
        expect(await expectErr(hook.send({ content: "x", nonce: "n", threadId: "950" }))).toMatchObject(
            refusal(404, "UNKNOWN_MESSAGE"),
        )
        const others = [
            await settle(open.webhook("902").send({ content: "other", nonce: "n" })),
            await settle(client.messages.send(ch, { content: "bot", nonce: "n" })),
        ]
        expect(others.map(({ content }) => content)).toEqual(["other", "bot"])
        const posts = open.webhook("903")
        const post = await settle(posts.send({ content: "a", threadName: "A", nonce: "p" }))
        expect(await settle(posts.send({ content: "b", threadName: "B", nonce: "p" }))).toMatchObject({ id: post.id })
        expect(world.threads.size).toBe(2)
    })
})

describe("threads and forum posts", () => {
    const lockable = (id: string, state: object = {}) => {
        const { thread_metadata } = createFixtures().thread()
        return { id, thread_metadata: { ...thread_metadata, ...state } }
    }

    test("a webhook writes in threads of its channel, reopens them and stops at a lock", async () => {
        await using open = await openWorld({
            channels: [{ id: "901" }],
            threads: [
                lockable("950"),
                lockable("951", { archived: true }),
                lockable("952", { locked: true }),
                { id: "953", parent_id: "901" },
            ],
        })
        const { world, ch } = open
        const hook = open.webhook()
        const sent = await settle(hook.send({ content: "in thread", threadId: "950" }))
        expect(sent.channelId).toBe("950")
        expect(await settle(hook.fetchMessage(sent.id, { threadId: "950" }))).toMatchObject({ content: "in thread" })
        expect(await expectErr(hook.fetchMessage(sent.id))).toMatchObject(refusal(404, "UNKNOWN_MESSAGE"))
        for (const threadId of ["953", ch, "1"])
            expect(await expectErr(hook.send({ content: "x", threadId }))).toMatchObject(
                refusal(404, "UNKNOWN_CHANNEL"),
            )
        expect(await expectErr(hook.send({ content: "x", threadId: "952" }))).toMatchObject(
            refusal(400, "THREAD_LOCKED"),
        )

        await open.events()
        const revived = await settle(hook.send({ content: "wake", threadId: "951" }))
        expect((await open.events()).map(([type]) => type)).toEqual(["THREAD_UPDATE", "MESSAGE_CREATE"])
        const thread = world.threads.get("951")!
        expect(thread.thread_metadata.archived).toBe(false)
        world.threads.set("951", { ...thread, thread_metadata: { ...thread.thread_metadata, archived: true } })
        expect(await expectErr(hook.editMessage(revived.id, "x", { threadId: "951" }))).toMatchObject(
            refusal(400, "THREAD_ARCHIVED"),
        )
        // Deleting checks neither the archive state nor the lock
        await settle(hook.deleteMessage(revived.id, { threadId: "951" }))
    })

    test("a forum needs a post name or a post, and a new post belongs to the webhook", async () => {
        await using open = await openWorld({
            channels: [forum],
            webhooks: [{ id: "900" }, { id: "903", channel_id: forumId }],
        })
        const { world, client } = open
        const hook = open.webhook("903")
        const sent = await settle(hook.send({ content: "Story", threadName: " News ", appliedTagIds: ["77"] }))
        expect(sent.id).toBe(sent.channelId)
        expect(world.threads.get(sent.channelId)).toMatchObject({
            name: "News",
            owner_id: "903",
            parent_id: forumId,
            applied_tags: ["77"],
        })
        expect(world.threads.get(sent.channelId)).not.toHaveProperty("member")
        expect((await open.events()).map(([type]) => type)).toEqual(["THREAD_CREATE", "MESSAGE_CREATE"])
        await settle(hook.send({ content: "Update", threadId: sent.channelId }))
        expect((await settle(client.messages.fetchHistory(sent.channelId))).map(({ content }) => content)).toEqual([
            "Update",
            "Story",
        ])

        const before = world.snapshot()
        const forumPath = `POST ${tokenPath(world, "903")}`
        for (const [line, body, code] of [
            [forumPath, { content: "x" }, "WEBHOOK_FORUM_TARGET_REQUIRED"],
            [forumPath, { content: "x", applied_tags: ["77"] }, "WEBHOOK_FORUM_TARGET_REQUIRED"],
            [
                `${forumPath}?thread_id=${sent.channelId}`,
                { content: "x", thread_name: "N" },
                "WEBHOOK_FORUM_TARGET_CONFLICT",
            ],
            [`POST ${tokenPath(world)}`, { content: "x", thread_name: "N" }, "WEBHOOK_THREAD_NAME_REQUIRES_FORUM"],
            [forumPath, { content: "x", thread_name: " " }, "INVALID_FORM_BODY"],
            [forumPath, { thread_name: "N" }, "CANNOT_SEND_EMPTY_MESSAGE"],
            [forumPath, { content: "x", thread_name: "N", applied_tags: ["79"] }, "UNKNOWN_FORUM_TAG"],
            [forumPath, { content: "x", thread_name: "N", applied_tags: ["78"] }, "MISSING_PERMISSIONS"],
            [forumPath, { content: "x", thread_name: "N", message_reference: { message_id: "1" } }, "UNKNOWN_MESSAGE"],
        ] as const)
            expect([code, (await raw(open.api, line, body)).body.code]).toEqual([code, code])
        // A refused message leaves no empty post behind
        expect(world.snapshot().threads).toEqual(before.threads)
        expect(world.snapshot().messages).toEqual(before.messages)
    })
})

describe("webhooks in a test", () => {
    test("a bot that logs webhook messages and ignores bots by default can be tested", async () => {
        const world = createTestWorld({ syncGateway: true, webhooks: [{ id: "900", name: "Deploys" }] })
        const lines: string[] = []
        const bot = createTestBot({
            world,
            ignoreBots: false,
            events: {
                messageCreate: ({ message }) => {
                    if (message.webhookId !== undefined) lines.push(`${message.author.username}: ${message.content}`)
                },
            },
        })
        await bot.ready()
        const { token } = world.webhooks.get("900")!
        const hook = createWebhookClient({ id: "900", token: token!, transport: bot.transport })
        await settle(hook.send("shipped"))
        await bot.idle()
        bot.emit(
            "MESSAGE_CREATE",
            world.fixtures.message({ content: "by hand", webhook_id: "7", author: world.fixtures.user({ id: "7" }) }),
        )
        await bot.idle()
        const role = world.fixtures.role({ mentionable: true })
        world.roles.set(role.id, role)
        const author = world.fixtures.user({ id: "900", username: "Deploys" })
        await bot.say(`<@${world.botUser.id}> <@&${role.id}>`, { message: { webhook_id: "900", author } })
        const said = [...world.messages.values()].at(-1)!
        expect([said.mentions, said.mention_roles]).toMatchObject([[{ id: world.botUser.id }], []])
        expect(lines.slice(0, 2)).toEqual(["Deploys: shipped", "fixture-user: by hand"])
        expect(world.users.has("7")).toBe(false)
        await settle(hook.shutdown())
        await bot.shutdown()
    })

    test("a test's own response wins over the world until it is removed", async () => {
        await using open = await openWorld()
        const hook = open.webhook()
        const stub = open.api.rest.respond("POST /webhooks/:id/:token", { status: 500 })
        await expectErr(hook.send("stubbed"))
        expect(stub.requests()).toHaveLength(1)
        expect(open.world.messages.size).toBe(0)
        stub.remove()
        await settle(hook.send("stored"))
        expect(open.world.messages.size).toBe(1)
    })

    test("a world and a rest target wrapped by the caller still check permissions and serve webhooks", async () => {
        const world = createTestWorld({ botPermissions: basic, webhooks: [{ id: "900" }] })
        const handled: string[] = []
        const wrapped = Object.create(world, {
            install: {
                value: (rest: Parameters<TestWorld["install"]>[0], options: Parameters<TestWorld["install"]>[1]) =>
                    world.install(
                        {
                            // Handing the world a copy of each request loses everything that is not an own field
                            respond: (matcher, response) =>
                                rest.respond(matcher, (request) =>
                                    typeof response === "function" ? response({ ...request }) : response,
                                ),
                        },
                        {
                            ...options,
                            onHandled: ({ request }) => void handled.push(`${request.method} ${request.path}`),
                        },
                    ),
            },
        }) as TestWorld
        const api = createTestClient({ world: wrapped })
        const { token } = world.webhooks.get("900")!
        const hook = createWebhookClient({ id: "900", token: token!, transport: api.transport })
        await settle(hook.send("hello"))
        expect(await expectErr(api.client.webhooks.fetch("900"))).toMatchObject(refusal(403, "MISSING_PERMISSIONS"))
        expect(handled).toEqual(["POST /webhooks/900/[redacted]", "GET /webhooks/900"])
        await settle(hook.shutdown())
        await api.shutdown()
    })

    test("seeded webhooks take the community's defaults and appear in snapshots", () => {
        const seeded: Partial<WireWebhook> = { id: "900", name: "Alerts", token: "chosen" }
        const world = createTestWorld({
            webhooks: [seeded, {}],
            guilds: [{ guild: { id: "990" }, webhooks: [{ id: "991" }] }],
        })
        const { webhooks } = world.snapshot()
        expect(Object.keys(webhooks)).toHaveLength(3)
        expect(webhooks["900"]).toMatchObject({
            ...seeded,
            channel_id: world.channel.id,
            user: { id: world.guild.owner_id },
        })
        expect(world.getGuild("990")!.webhooks.get("991")).toMatchObject({ guild_id: "990" })
        expect(() => createTestWorld({ webhooks: {} as never })).toThrow(TypeError)
        const message: Partial<WireMessage> = { webhook_id: "900", author: world.fixtures.user({ id: "900" }) }
        expect(createTestWorld({ messages: [message] }).users.has("900")).toBe(false)
    })

    test("raw requests with invalid fields are refused before anything changes", async () => {
        await using open = await openWorld()
        const { world, ch } = open
        const before = world.snapshot()
        for (const [line, body] of [
            [`POST /channels/${ch}/webhooks`, {}],
            [`POST /channels/${ch}/webhooks`, { name: "x".repeat(81) }],
            [`POST /channels/${ch}/webhooks`, { name: "x", avatar: "no image" }],
            ["PATCH /webhooks/900", { name: " " }],
            ["PATCH /webhooks/900", { channel_id: null }],
            [`PATCH ${tokenPath(world)}`, { channel_id: ch }],
            [`POST ${tokenPath(world)}`, { content: "x", username: "x".repeat(81) }],
        ] as const)
            expect([line, await raw(open.api, line, body)]).toMatchObject([
                line,
                { status: 400, body: { code: "INVALID_FORM_BODY" } },
            ])
        expect(world.snapshot()).toEqual(before)
    })
})
