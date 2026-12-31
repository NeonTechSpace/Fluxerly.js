import { describe, expect, test } from "vitest"
import * as Effect from "effect/Effect"
import {
    ChannelType,
    MessageFlags,
    MessageType,
    Permissions,
    type ForumPostMessage,
    type Message,
    format,
} from "../../src/index.js"
import { createTestBot, createTestClient, createTestWorld, type TestWorldOptions } from "../../src/testing.js"
import { createTestClient as createNativeTestClient } from "../../src/effect-testing.js"
import { expectErr, settle } from "../support/settle.js"

const basic = Permissions.ViewChannel | Permissions.SendMessages | Permissions.ReadMessageHistory
const hide = (bits: bigint) => ({ id: "@everyone", type: "role" as const, deny: bits })
const refusal = (status: number, providerCode: string) => ({ status, apiError: { providerCode } })

/** A world whose everyone role grants nothing extra, so the bot holds exactly the permissions a test names */
async function openWorld(options: TestWorldOptions = {}) {
    const world = createTestWorld({ syncGateway: true, ...options })
    const api = createTestClient({ world })
    await api.ready()
    const { client } = api
    const ch = world.channel.id
    const post = (fields: Parameters<typeof world.fixtures.message>[0] = {}) => {
        const message = world.fixtures.message({ channel_id: ch, author: world.personas.member.user, ...fields })
        world.messages.set(message.id, message)
        return { id: message.id, channelId: message.channel_id }
    }
    return { world, api, client, ch, guildId: world.guild.id, post, [Symbol.asyncDispose]: () => api.shutdown() }
}

/** The error of a failed operation, for loops over operations with different results */
async function errorOf(attempt: unknown): Promise<unknown> {
    const result = (await attempt) as { readonly error?: unknown }
    if (result.error === undefined) expect.fail("Expected an error result")
    return result.error
}

/** Events in arrival order, as [name, data] pairs */
function watch(api: ReturnType<typeof createTestClient>, ...names: readonly string[]) {
    const seen: [string, Record<string, unknown>][] = []
    for (const name of names)
        api.client.on(name as "messageCreate", (event) => {
            seen.push([name, event as unknown as Record<string, unknown>])
        })
    return {
        async take() {
            await api.idle()
            return seen.splice(0)
        },
    }
}

const createdFields = ["member", "nonce", "channelType", "guildId", "mentionedHere"]
const comparable = (message: object, ...extra: readonly string[]) =>
    Object.fromEntries(Object.entries(message).filter(([key]) => ![...createdFields, ...extra].includes(key)))

describe("overwrites cannot give away permissions the bot lacks", () => {
    test("creating, editing and setting an overwrite agree for every permission bit", async () => {
        const held = basic | Permissions.ManageChannels | Permissions.ManageRoles | Permissions.AttachFiles
        await using open = await openWorld({ botPermissions: held })
        const { client, guildId, world } = open
        const target = world.personas.member.user.id
        const effective = world.permissionsFor("member", open.ch) | held
        for (const [name, bit] of Object.entries(Permissions)) {
            const entry = { id: target, type: "member" as const, allow: bit, deny: 0n }
            const id = world.fixtures.nextId()
            world.channels.set(id, world.fixtures.channel({ id, guild_id: guildId }))
            const outcomes = await Promise.all([
                client.channels.create(guildId, { type: ChannelType.Voice, name, permissionOverwrites: [entry] }),
                client.channels.edit(id, { permissionOverwrites: [entry] }),
                client.channels.setPermissionOverwrite(world.channel.id, entry),
            ])
            await client.channels.removePermissionOverwrite(world.channel.id, target)
            const allowed = (effective & bit) === bit
            expect([name, ...outcomes.map((outcome) => outcome.isOk())]).toEqual([name, allowed, allowed, allowed])
        }
    })

    test("an edit cannot lift a denial of a permission the bot lacks", async () => {
        await using open = await openWorld({
            botPermissions: basic | Permissions.ManageChannels | Permissions.ManageRoles,
            overwrites: [hide(Permissions.ManageWebhooks)],
        })
        const denied = await expectErr(open.client.channels.edit(open.ch, { permissionOverwrites: [] }))
        expect(denied).toMatchObject(refusal(403, "MISSING_PERMISSIONS"))
        expect(open.world.channel.permission_overwrites).toHaveLength(1)
        const mislabeled = { id: open.world.personas.moderator.member!.roles[0]!, type: "member" as const, allow: 0n }
        expect(
            await expectErr(open.client.channels.setPermissionOverwrite(open.ch, { ...mislabeled, deny: 0n })),
        ).toMatchObject({ status: 400, apiError: { validationErrors: [{ providerCode: "INVALID_ROLE_ID" }] } })
    })
})

describe("messages that are gone", () => {
    test("replies, reactions, edits, pins and deletes report an unknown message and send no event", async () => {
        await using open = await openWorld({
            botPermissions: basic | Permissions.ManageMessages | Permissions.PinMessages,
        })
        const { client, ch } = open
        const events = watch(open.api, "messageCreate", "messageDelete", "messageDeleteBulk", "messageReactionAdd")
        const gone = { id: open.world.fixtures.nextId(), channelId: ch }
        for (const attempt of [
            client.messages.reply(gone, "late"),
            client.messages.addReaction(gone, "👍"),
            client.messages.edit(gone, "late"),
            client.messages.pin(gone),
            client.messages.delete(gone),
            client.messages.fetch(gone),
        ])
            expect(await errorOf(attempt)).toMatchObject(refusal(404, "UNKNOWN_MESSAGE"))
        // Removing a reaction and bulk deletion succeed, because nothing is left to change
        await settle(client.messages.removeReaction(gone, "👍"))
        await settle(client.messages.clearReactions(gone))
        await settle(client.messages.deleteMany(ch, [gone.id]))
        expect(await events.take()).toEqual([])
        expect(open.world.auditLogs).toEqual([])
    })

    test("a bulk delete repeats every requested ID but counts only messages it deleted", async () => {
        await using open = await openWorld({ botPermissions: basic | Permissions.ManageMessages })
        const events = watch(open.api, "messageDeleteBulk")
        const present = open.post()
        const missing = open.world.fixtures.nextId()
        await settle(open.client.messages.deleteMany(open.ch, [present.id, missing]))
        const [[, event] = []] = await events.take()
        expect(event).toMatchObject({ ids: [present.id, missing] })
        expect(open.world.auditLogs.at(-1)).toMatchObject({ target_id: null, options: { count: 1 } })
    })
})

describe("message contents", () => {
    const agree = async (open: Awaited<ReturnType<typeof openWorld>>, id: string, event: object) => {
        const fetched = await settle(open.client.messages.fetch({ channelId: open.ch, id }))
        const history = await settle(open.client.messages.fetchHistory(open.ch))
        expect(history.find((message: Message) => message.id === id)).toEqual(fetched)
        expect(comparable(event)).toEqual(comparable(fetched, "reactions"))
        return fetched
    }

    test("a reply with files, embeds and mentions reads the same everywhere, before and after an edit", async () => {
        await using open = await openWorld({
            botPermissions: basic | Permissions.EmbedLinks | Permissions.AttachFiles | Permissions.AddReactions,
        })
        const { client, world, ch } = open
        const events = watch(open.api, "messageCreate", "messageUpdate")
        const member = world.personas.member.user
        const question = open.post({ content: "Question" })
        const sent = await settle(
            client.messages.reply(question, {
                content: `See <#${ch}>`,
                embeds: [{ title: "Chart", image: { url: "attachment://chart.png" } }],
                attachments: [
                    { filename: "chart.png", data: new Uint8Array([1, 2, 3]) },
                    {
                        filename: "notes.txt",
                        data: new Uint8Array([4]),
                        description: "Notes",
                        contentType: "text/plain",
                    },
                ],
                allowedMentions: { repliedUser: true },
            }),
        )
        expect(sent).toMatchObject({
            type: MessageType.Reply,
            messageReference: { id: question.id, channelId: ch, type: 0 },
            referencedMessage: { id: question.id, content: "Question" },
            mentions: [{ id: member.id }],
            mentionChannels: [{ id: ch }],
            // The chart moved into its embed
            attachments: [{ filename: "notes.txt", size: 1, contentType: "text/plain", description: "Notes" }],
        })
        expect(sent.embeds[0]?.image?.url).toMatch(/^https:\/\/.*chart\.png$/)
        const [[, created] = []] = await events.take()
        await agree(open, sent.id, created!)

        await settle(client.messages.addReaction(sent, "👍"))
        world.recordReaction(sent.id, "👍", member.id, "add")
        const seeded = world.messages.get(sent.id)!
        world.messages.set(sent.id, { ...seeded, timestamp: "2025-05-05T00:00:00.000Z" })
        const edited = await settle(
            client.messages.edit(sent, { content: "Corrected", allowedMentions: { repliedUser: true } }),
        )
        expect(edited).toMatchObject({
            content: "Corrected",
            type: MessageType.Reply,
            createdAt: "2025-05-05T00:00:00.000Z",
            messageReference: { id: question.id },
            mentions: [{ id: member.id }],
            attachments: [{ filename: "notes.txt" }],
            reactions: [{ emoji: { name: "👍" }, count: 2, me: true }],
        })
        expect(edited.editedAt).not.toBeNull()
        expect(edited.embeds).toHaveLength(1)
        expect(edited.mentionChannels ?? []).toEqual([])
        const [[, updated] = []] = await events.take()
        const fetched = await agree(open, sent.id, updated!)
        expect(fetched).toEqual(edited)
        expect(updated).not.toHaveProperty("reactions")

        world.messages.delete(question.id)
        expect((await settle(client.messages.fetch(sent))).referencedMessage).toBeNull()
    })

    test("an edit keeps chosen attachments, and changing only embeds does not mark the message as edited", async () => {
        await using open = await openWorld()
        const { client, ch } = open
        const files = ["a.txt", "b.txt"].map((filename) => ({ filename, data: new Uint8Array([1]) }))
        const sent = await settle(client.messages.send(ch, { content: "Files", attachments: files }))
        const [first] = sent.attachments
        const kept = await settle(client.messages.edit(sent, { attachments: [{ id: first!.id, title: "Kept" }] }))
        expect(kept.attachments).toEqual([{ ...first, title: "Kept" }])
        const embedded = await settle(client.messages.edit(sent, { embeds: [{ title: "New" }] }))
        expect(embedded).toMatchObject({ content: "Files", editedAt: null, attachments: [{ id: first!.id }] })
        const quiet = await settle(client.messages.edit(sent, { flags: MessageFlags.SuppressEmbeds }))
        expect(quiet.embeds).toEqual([])
        expect(await settle(client.messages.edit(sent, { flags: 0 }))).toMatchObject({ embeds: [{ title: "New" }] })
    })

    test("an edit without allowed mentions notifies everyone it names, except the target of a quiet reply", async () => {
        await using open = await openWorld({ botPermissions: basic | Permissions.MentionEveryone })
        const { client, world, ch } = open
        const { member, moderator } = world.personas
        const role = world.personas.moderator.member!.roles[0]!
        const edit = async (id: string, body: Record<string, unknown>) => {
            const path = { channel_id: ch, message_id: id }
            await settle(client.rest.call("PATCH /channels/{channel_id}/messages/{message_id}", { params: path, body }))
            return settle(client.messages.fetch({ channelId: ch, id }))
        }
        const text = `<@${moderator.user.id}> <@&${role}> @everyone`
        const quiet = await settle(
            client.messages.reply(open.post(), { content: text, allowedMentions: { repliedUser: false } }),
        )
        expect(quiet).toMatchObject({ mentions: [], mentionRoleIds: [], mentionedEveryone: false })
        const loud = await edit(quiet.id, { content: `${text}!` })
        expect(loud).toMatchObject({ mentionRoleIds: [role], mentionedEveryone: true })
        expect(loud.mentions?.map((user) => user.id)).toEqual([moderator.user.id])
        const none = await edit(quiet.id, { content: text, allowed_mentions: { parse: [], replied_user: false } })
        expect(none).toMatchObject({ mentions: [], mentionRoleIds: [], mentionedEveryone: false })

        const replied = await settle(
            client.messages.reply(open.post(), { content: "Hi", allowedMentions: { repliedUser: true } }),
        )
        const still = await edit(replied.id, { content: "Hello" })
        expect(still.mentions?.map((user) => user.id)).toEqual([member.user.id])
    })

    test("a forward copies the source and refuses polls and hidden channels", async () => {
        await using open = await openWorld({
            botPermissions: basic | Permissions.SendPolls | Permissions.AttachFiles,
            channels: [
                { id: "300", name: "target" },
                { id: "301", name: "staff", permission_overwrites: [{ ...hide(Permissions.ViewChannel), allow: 0n }] },
            ],
        })
        const { client } = open
        const forward = (source: { id: string; channelId: string }) => client.messages.forward("300", { source })
        const copied = await settle(forward(open.post({ content: "Original", edited_timestamp: null })))
        expect(copied).toMatchObject({
            type: MessageType.Default,
            content: "",
            messageReference: { channelId: open.ch, type: 1 },
            messageSnapshots: [{ content: "Original", type: 0 }],
        })
        expect(copied).not.toHaveProperty("referencedMessage")
        const poll = { question: "Now?", answers: [{ text: "Yes" }] }
        const asked = await settle(client.messages.send(open.ch, { poll }))
        expect(await expectErr(forward(asked))).toMatchObject(refusal(400, "CANNOT_FORWARD_POLL"))
        const hidden = open.post({ channel_id: "301" })
        expect(await expectErr(forward(hidden))).toMatchObject(refusal(404, "UNKNOWN_CHANNEL"))
        const picture = { filename: "a.png", id: "9", size: 1, flags: 0, url: "https://example.com/a.png" }
        const media = open.post({ attachments: [picture], embeds: [{ type: "rich", title: "Card" }] })
        // The copy needs the same permissions as sending its files and embeds
        expect(await expectErr(forward(media))).toMatchObject(refusal(403, "MISSING_PERMISSIONS"))
        const file = await settle(client.messages.forward("300", { source: media, attachmentIds: ["9"] }))
        expect(file.messageSnapshots).toMatchObject([{ content: null, attachments: [{ filename: "a.png" }] }])
    })

    test("emoji spellings stay separate reactions, while a custom emoji is its ID", async () => {
        await using open = await openWorld({ botPermissions: basic | Permissions.AddReactions })
        const { client, world, ch } = open
        const target = open.post()
        for (const emoji of ["❤", "❤️", "party:55"]) {
            const path = `/channels/${ch}/messages/${target.id}/reactions/${encodeURIComponent(emoji)}/@me` as const
            await settle(client.rest.request({ method: "PUT", path }))
        }
        world.recordReaction(target.id, "renamed:55", world.personas.member.user.id, "add")
        const { reactions } = await settle(client.messages.fetch(target))
        expect(reactions?.map(({ emoji, count }) => [emoji.name, emoji.id, count])).toEqual([
            ["❤", undefined, 1],
            ["❤️", undefined, 1],
            ["party", "55", 2],
        ])
        const word = client.rest.request({
            method: "PUT",
            path: `/channels/${ch}/messages/${target.id}/reactions/abc/@me`,
        })
        expect(await expectErr(word)).toMatchObject({ status: 400 })
    })
})

describe("sends that Fluxer blocks", () => {
    test("a timeout, a locked thread and channels without messages each give their own error", async () => {
        await using open = await openWorld({
            botPermissions: basic | Permissions.SendMessagesInThreads | Permissions.AddReactions,
            channels: [
                { id: "400", type: ChannelType.Forum, name: "forum" },
                { id: "401", type: ChannelType.Category, name: "category" },
            ],
        })
        const { client, world, ch } = open
        for (const id of ["400", "401"]) {
            const nonText = refusal(400, "CANNOT_SEND_MESSAGES_IN_NON_TEXT_CHANNEL")
            expect(await expectErr(client.messages.send(id, "hi"))).toMatchObject(nonText)
            expect(await expectErr(client.messages.typing(id))).toMatchObject(nonText)
        }
        const meta = world.fixtures.thread().thread_metadata
        const thread = (state: Partial<typeof meta>) => {
            const made = world.fixtures.thread({
                guild_id: world.guild.id,
                parent_id: ch,
                thread_metadata: { ...meta, ...state },
            })
            world.threads.set(made.id, made)
            return made.id
        }
        const locked = thread({ locked: true })
        expect(await expectErr(client.messages.send(locked, "hi"))).toMatchObject(refusal(400, "THREAD_LOCKED"))
        const updates = watch(open.api, "threadUpdate", "messageCreate")
        const archived = thread({ archived: true })
        const old = open.post({ channel_id: archived })
        expect(await expectErr(client.messages.addReaction(old, "👍"))).toMatchObject(refusal(400, "THREAD_ARCHIVED"))
        await settle(client.messages.send(archived, "hi"))
        expect(world.threads.get(archived)?.thread_metadata.archived).toBe(false)
        expect((await updates.take()).map(([name]) => name)).toEqual(["threadUpdate", "messageCreate"])

        const mine = await settle(client.messages.send(ch, "before"))
        const until = new Date(Date.now() + 3_600_000).toISOString()
        world.members.set(world.botUser.id, { ...world.botMember, communication_disabled_until: until })
        const silenced = refusal(403, "COMMUNICATION_DISABLED")
        expect(await expectErr(client.messages.send(ch, "hi"))).toMatchObject(silenced)
        expect(await expectErr(client.messages.edit(mine, "hi"))).toMatchObject(silenced)
        expect(await expectErr(client.messages.addReaction(mine, "👍"))).toMatchObject(silenced)
        await settle(client.messages.delete(mine))
    })

    test("switching permission checks off lifts timeouts and locks but not the channel type", async () => {
        await using open = await openWorld({
            enforcePermissions: false,
            channels: [{ id: "401", type: ChannelType.Category, name: "category" }],
        })
        const { client, world } = open
        const until = new Date(Date.now() + 3_600_000).toISOString()
        world.members.set(world.botUser.id, { ...world.botMember, roles: [], communication_disabled_until: until })
        await settle(client.messages.send(open.ch, "hi"))
        expect(await expectErr(client.messages.send("401", "hi"))).toMatchObject({ status: 400 })
    })
})

describe("what the bot can see", () => {
    test("without Read Message History, old messages are unknown and lists are empty", async () => {
        await using open = await openWorld({
            overwrites: [hide(Permissions.ReadMessageHistory)],
            botPermissions: Permissions.ViewChannel | Permissions.SendMessages | Permissions.PinMessages,
        })
        const { client, world, ch } = open
        const old = open.post({ pinned: true })
        const unknown = refusal(404, "UNKNOWN_MESSAGE")
        expect(await settle(client.messages.fetchHistory(ch))).toEqual([])
        expect((await settle(client.messages.fetchPins(ch))).items).toEqual([])
        for (const attempt of [
            client.messages.fetch(old),
            client.messages.addReaction(old, "👍"),
            client.messages.removeReaction(old, "👍"),
            client.messages.fetchReactionUsers(old, "👍"),
            client.messages.reply(old, "hi"),
        ])
            expect(await errorOf(attempt)).toMatchObject(unknown)
        // Fluxer saves the edit first and then cannot read it back for the answer
        const mine = await settle(client.messages.send(ch, "before"))
        expect(await expectErr(client.messages.edit(mine, "after"))).toMatchObject(unknown)
        expect(world.messages.get(mine.id)?.content).toBe("after")

        const guild = { ...world.guild, message_history_cutoff: "2020-01-01T00:00:00.000Z" }
        Object.assign(world.guild, guild)
        expect((await settle(client.messages.fetchHistory(ch))).map(({ id }) => id)).toContain(old.id)
    })

    test("a hidden channel is unknown, missing from lists and events, and can be opened again", async () => {
        await using open = await openWorld({
            botPermissions: basic | Permissions.ManageChannels | Permissions.ManageRoles,
            channels: [{ id: "500", name: "staff", permission_overwrites: [{ ...hide(Permissions.ViewChannel) }] }],
        })
        const { client, world, guildId } = open
        const unknown = refusal(404, "UNKNOWN_CHANNEL")
        const events = watch(open.api, "guildChannelCreate", "guildChannelUpdate", "guildChannelDelete")
        for (const attempt of [
            client.channels.fetch("500"),
            client.channels.edit("500", { topic: "x" }),
            client.channels.delete("500"),
            client.messages.typing("500"),
            client.messages.send("500", "hi"),
        ])
            expect(await errorOf(attempt)).toMatchObject(unknown)
        expect((await settle(client.channels.fetchAll(guildId))).map(({ id }) => id)).toEqual([open.ch])
        expect(world.guildCreate().channels.map(({ id }) => id)).toEqual([open.ch])
        // Setting an overwrite needs Manage Roles alone, but never lets the bot hand out sight it does not have
        const { ViewChannel, SendMessages } = Permissions
        const other = { id: world.personas.member.user.id, type: "member" as const, allow: SendMessages, deny: 0n }
        await settle(client.channels.setPermissionOverwrite("500", other))
        const self = { id: world.botUser.id, type: "member" as const, allow: 0n, deny: 0n }
        expect(
            await expectErr(client.channels.setPermissionOverwrite("500", { ...self, allow: ViewChannel })),
        ).toMatchObject(refusal(403, "MISSING_PERMISSIONS"))
        await settle(client.channels.setPermissionOverwrite(open.ch, { ...self, deny: ViewChannel }))
        // Losing sight of a channel looks like its deletion
        expect((await events.take()).map(([name, { id }]) => [name, id])).toEqual([["guildChannelDelete", open.ch]])
    })
})

describe("threads", () => {
    test("an owner renames, archives and locks its own thread, while others need Manage Threads", async () => {
        await using open = await openWorld({ botPermissions: basic | Permissions.CreatePublicThreads })
        const { client, world, ch } = open
        const own = await settle(client.threads.create(ch, { name: "Mine" }))
        expect(await settle(client.threads.edit(own.id, { name: "Renamed" }))).toMatchObject({ name: "Renamed" })
        const missing = refusal(403, "MISSING_PERMISSIONS")
        expect(await expectErr(client.threads.edit(own.id, { rateLimitPerUser: 5 }))).toMatchObject(missing)
        expect(await expectErr(client.channels.delete(own.id))).toMatchObject(missing)
        await settle(client.threads.edit(own.id, { archived: true }))
        expect(await expectErr(client.threads.edit(own.id, { name: "Late" }))).toMatchObject(
            refusal(400, "THREAD_ARCHIVED"),
        )
        await settle(client.threads.edit(own.id, { archived: false }))
        await settle(client.threads.edit(own.id, { locked: true }))
        expect(await expectErr(client.threads.edit(own.id, { locked: false }))).toMatchObject(missing)
        const foreign = world.fixtures.thread({ parent_id: ch, guild_id: world.guild.id })
        world.threads.set(foreign.id, foreign)
        expect(await expectErr(client.threads.edit(foreign.id, { name: "Taken" }))).toMatchObject(missing)
        const secret = world.fixtures.thread({ parent_id: ch, guild_id: world.guild.id, type: 12 })
        world.threads.set(secret.id, secret)
        expect(await expectErr(client.channels.fetch(secret.id))).toMatchObject(refusal(404, "UNKNOWN_CHANNEL"))
        expect((await settle(client.threads.fetchActive(world.guild.id))).map(({ id }) => id)).not.toContain(secret.id)
    })

    test("a message starts one thread, which shows it as a starter until the thread is deleted", async () => {
        await using open = await openWorld({
            botPermissions: basic | Permissions.CreatePublicThreads | Permissions.ManageThreads,
        })
        const { client, world } = open
        const source = open.post({ content: "Topic" })
        const thread = await settle(client.threads.createFromMessage(source, { name: "One" }))
        expect(thread.id).toBe(source.id)
        expect(await expectErr(client.threads.createFromMessage(source, { name: "Two" }))).toMatchObject(
            refusal(400, "THREAD_ALREADY_CREATED_FOR_MESSAGE"),
        )
        expect(world.threads.get(source.id)?.name).toBe("One")
        const marked = await settle(client.messages.fetch(source))
        expect(marked.flags! & MessageFlags.HasThread).toBe(MessageFlags.HasThread)
        expect(marked.thread?.id).toBe(thread.id)
        const [starter] = await settle(client.messages.fetchHistory(thread.id))
        expect(starter).toMatchObject({
            id: thread.id,
            type: MessageType.ThreadStarterMessage,
            referencedMessage: { content: "Topic" },
        })
        await settle(client.channels.delete(thread.id))
        const freed = await settle(client.messages.fetch(source))
        expect(freed.flags! & MessageFlags.HasThread).toBe(0)
        await settle(client.threads.createFromMessage(source, { name: "Again" }))
    })

    test("posts belong in forums, follow the tag rules and check their first message", async () => {
        const tag = { emoji_id: null, emoji_name: null }
        await using open = await openWorld({
            botPermissions: basic | Permissions.CreatePublicThreads,
            channels: [
                {
                    id: "600",
                    type: ChannelType.Forum,
                    name: "help",
                    flags: 16,
                    available_tags: [
                        { ...tag, id: "1", name: "Open", moderated: false },
                        { ...tag, id: "2", name: "Solved", moderated: true },
                    ],
                },
            ],
        })
        const { client, world, ch } = open
        const post = (channel: string, tags: readonly string[], message: ForumPostMessage = { content: "Help" }) =>
            client.threads.createPost(channel, { name: "Question", appliedTagIds: tags, message })
        expect(await expectErr(post(ch, []))).toMatchObject({ status: 400 })
        expect(await expectErr(client.threads.create("600", { name: "No message" }))).toMatchObject({ status: 400 })
        expect(await expectErr(post("600", []))).toMatchObject(refusal(400, "FORUM_TAG_REQUIRED"))
        expect(await expectErr(post("600", ["9"]))).toMatchObject(refusal(404, "UNKNOWN_FORUM_TAG"))
        expect(await expectErr(post("600", ["2"]))).toMatchObject(refusal(403, "MISSING_PERMISSIONS"))
        world.roles.set(world.guild.id, { ...world.roles.get(world.guild.id)!, permissions: String(basic) })
        expect(await expectErr(post("600", ["1"], { embeds: [{ title: "Card" }] }))).toMatchObject(
            refusal(403, "MISSING_PERMISSIONS"),
        )
        expect(world.threads.size).toBe(0)
        const made = await settle(post("600", ["1"]))
        expect(world.threads.get(made.thread.id)?.applied_tags).toEqual(["1"])
        expect(world.messages.get(made.thread.id)?.content).toBe("Help")
    })
})

describe("mentions a person types", () => {
    test("say fills them in from the text, with the persona's own permission for everyone", async () => {
        const world = createTestWorld()
        const seen: Record<"text" | "mentions" | "everyone" | "roles", unknown>[] = []
        await using bot = createTestBot({
            world,
            events: {
                messageCreate: ({ message }) => {
                    const { content: text, mentionedEveryone: everyone, mentionRoleIds: roles } = message
                    seen.push({ text, everyone, roles, mentions: message.mentions?.map(({ id }) => id) })
                },
            },
        })
        await bot.ready()
        const botId = world.botUser.id
        const role = world.fixtures.role({ mentionable: true })
        world.roles.set(role.id, role)
        const cases = [
            { text: `<@${botId}> help`, mentions: [botId] },
            { text: `<@!${botId}> **<@&${role.id}>**`, mentions: [botId], roles: [role.id] },
            { text: "@everyone hi", persona: "owner", everyone: true },
            { text: "@everyone hi", persona: "member" },
            { text: `\`<@${botId}>\` \\<@${botId}> \`\`\`\n@everyone <@${botId}>\n\`\`\``, persona: "owner" },
            { text: "https://example.com/@everyone", persona: "owner" },
            // The quote ends before the closing fence, so Fluxer reads no code block here
            { text: `> \`\`\`\n<@${botId}>\n> \`\`\``, persona: "owner", mentions: [botId] },
            { text: format.inlineCode(`\`\`\`<@${botId}>`), persona: "owner" },
            { text: "<@123456>" },
        ]
        for (const { text, persona = "member" } of cases) await bot.say(text, { persona })
        expect(seen).toEqual(
            cases.map(({ text, mentions = [], roles = [], everyone = false }) => ({ text, mentions, roles, everyone })),
        )
        const [sent] = await bot.say("ignored", { persona: "member", message: { mentions: [world.botUser] } })
        expect(sent).toBeUndefined()
        expect(seen.at(-1)?.mentions).toEqual([botId])
    })

    test("a typed reply names its target and notifies its author", async () => {
        await using open = await openWorld()
        const { client, world, ch } = open
        const mine = await settle(client.messages.send(ch, "Question"))
        await using bot = createTestBot({ world })
        await bot.ready()
        const reply = { channel_id: ch, message_id: mine.id, type: 0 }
        const turn = await bot.turn("Answer", { persona: "member", message: { message_reference: reply } })
        expect(turn.message).toMatchObject({
            type: MessageType.Reply,
            referenced_message: { id: mine.id, content: "Question" },
            mentions: [{ id: world.botUser.id }],
        })
    })
})

describe("channels and roles", () => {
    test("a channel in a category copies its permissions and follows later changes until it differs", async () => {
        await using open = await openWorld({
            botPermissions: basic | Permissions.ManageChannels | Permissions.ManageRoles,
            botUser: { id: "42" },
            channels: [
                {
                    id: "700",
                    type: ChannelType.Category,
                    name: "Tickets",
                    permission_overwrites: [hide(basic), { id: "42", type: "member", allow: basic }],
                },
            ],
        })
        const { client, world, guildId } = open
        const make = (name: string) =>
            settle(client.channels.create(guildId, { type: ChannelType.Text, name, parentId: "700" }))
        const ticket = await make("Ticket #5 Ada")
        expect(ticket.name).toBe("ticket-5-ada")
        expect(world.permissionsFor("member", ticket.id) & Permissions.ViewChannel).toBe(0n)
        const changed = await make("changed")
        const member = { id: world.personas.member.user.id, type: "member" as const, allow: basic, deny: 0n }
        await settle(client.channels.setPermissionOverwrite(changed.id, { ...member, allow: 0n }))
        await settle(client.channels.setPermissionOverwrite("700", member))
        const sees = (id: string) => (world.permissionsFor("member", id) & Permissions.ViewChannel) !== 0n
        expect([ticket.id, changed.id].map(sees)).toEqual([true, false])

        await open.api.idle()
        const updates = watch(open.api, "guildChannelUpdate", "guildChannelDelete")
        await settle(client.channels.delete("700"))
        expect(world.channels.get(ticket.id)?.parent_id).toBeNull()
        expect((await updates.take()).map(([name, { id }]) => [name, id])).toEqual([
            ["guildChannelUpdate", ticket.id],
            ["guildChannelUpdate", changed.id],
            ["guildChannelDelete", "700"],
        ])
    })

    test("only text names are rewritten, unless the community allows flexible names", async () => {
        const botPermissions = Permissions.ManageChannels
        await using strict = await openWorld({ botPermissions })
        await using flexible = await openWorld({
            botPermissions,
            guild: { features: ["TEXT_CHANNEL_FLEXIBLE_NAMES"] },
        })
        const named = async ({ client, guildId }: typeof strict, type: 0 | 2) =>
            (await settle(client.channels.create(guildId, { type, name: "Big  Room!" }))).name
        expect(await Promise.all([named(strict, 0), named(strict, 2), named(flexible, 0)])).toEqual([
            "big-room",
            "Big Room!",
            "Big Room!",
        ])
        const { client, ch } = strict
        expect((await settle(client.channels.edit(ch, { name: "New Name" }))).name).toBe("new-name")
    })

    test("a category holds at most 50 channels", async () => {
        await using open = await openWorld({
            botPermissions: Permissions.ManageChannels,
            channels: [
                { id: "700", type: ChannelType.Category, name: "Full" },
                ...Array.from({ length: 50 }, (_, index) => ({ id: String(800 + index), parent_id: "700" })),
            ],
        })
        const attempt = open.client.channels.create(open.guildId, { type: 0, name: "one-more", parentId: "700" })
        expect(await errorOf(attempt)).toMatchObject(refusal(400, "MAX_CATEGORY_CHANNELS"))
    })

    test("roles copy the everyone role, keep only permissions the bot holds and list highest first", async () => {
        await using open = await openWorld({
            botPermissions: basic | Permissions.ManageRoles,
            roles: [{ id: "900", name: "Helper", position: 1, permissions: String(Permissions.BanMembers) }],
        })
        const { client, world, guildId } = open
        const raw = await settle(
            client.rest.request({
                method: "POST",
                path: `/guilds/${guildId}/roles`,
                body: { name: "Raw", hoist: true },
            }),
        )
        expect(raw.body).toMatchObject({ permissions: world.roles.get(guildId)!.permissions, hoist: false })
        const helper = { guildId, id: "900" }
        const kept = client.roles.edit(helper, { permissions: Permissions.BanMembers | Permissions.ViewChannel })
        expect(await expectErr(kept)).toMatchObject(refusal(403, "MISSING_PERMISSIONS"))
        await settle(client.roles.edit(helper, { permissions: Permissions.ViewChannel }))
        const positions = (await settle(client.roles.fetchAll(guildId))).map(({ position }) => position)
        expect(positions).toEqual([...positions].sort((left, right) => right - left))
        expect(positions.at(-1)).toBe(0)
    })
})

describe("moderation and repeats", () => {
    test("Manage Messages lets the bot hide embeds and remove files of others, but not rewrite them", async () => {
        const file = { id: "77", filename: "a.png", size: 1, flags: 0, url: "https://example.com/a.png" }
        const theirs = { embeds: [{ type: "rich", title: "Ad" }], attachments: [file], content: "Buy" }
        await using open = await openWorld({ botPermissions: basic | Permissions.ManageMessages })
        await using plain = await openWorld({ botPermissions: basic })
        const target = open.post(theirs)
        const hidden = await settle(open.client.messages.edit(target, { flags: MessageFlags.SuppressEmbeds }))
        expect(hidden).toMatchObject({ content: "Buy", embeds: [], editedAt: null, attachments: [{ id: "77" }] })
        const stripped = await settle(open.client.messages.edit(target, { attachments: [], flags: 0 }))
        expect(stripped).toMatchObject({ content: "Buy", embeds: [{ title: "Ad" }], attachments: [] })
        const foreign = refusal(403, "CANNOT_EDIT_OTHER_USER_MESSAGE")
        expect(await expectErr(open.client.messages.edit(target, "Rewritten"))).toMatchObject(foreign)
        expect(await expectErr(plain.client.messages.edit(plain.post(theirs), { flags: 4 }))).toMatchObject(foreign)
    })

    test("an edit has to leave text, an embed or a file", async () => {
        const file = { id: "77", filename: "a.png", size: 1, flags: 0, url: "https://example.com/a.png" }
        await using open = await openWorld({
            botPermissions: basic | Permissions.ManageMessages | Permissions.EmbedLinks,
        })
        const empty = refusal(400, "CANNOT_SEND_EMPTY_MESSAGE")
        const own = await settle(open.client.messages.send(open.ch, { content: "Buy", embeds: [{ title: "Ad" }] }))
        expect(await settle(open.client.messages.edit(own, { content: "", flags: 0 }))).toMatchObject({ content: "" })
        expect(await expectErr(open.client.messages.edit(own, { embeds: [], flags: 0 }))).toMatchObject(empty)
        // A message that is already without text can still be changed in other ways
        const bare = open.post({ content: "", attachments: [file] })
        expect(await expectErr(open.client.messages.edit(bare, { attachments: [], flags: 0 }))).toMatchObject(empty)
        await settle(open.client.messages.edit(bare, { flags: MessageFlags.SuppressEmbeds }))
        expect(open.world.messages.get(own.id)).toMatchObject({ embeds: [{ title: "Ad" }] })
    })

    test("a repeated nonce returns the first message for five minutes", async () => {
        const world = createTestWorld({ syncGateway: true, channels: [{ id: "201", name: "other" }] })
        await using api = createTestClient({ world, clock: "manual" })
        await api.ready()
        const created = watch(api, "messageCreate")
        const send = (channel = world.channel.id) => api.client.messages.send(channel, { content: "Once", nonce: "n1" })
        const first = await settle(send())
        expect(await settle(send())).toEqual(first)
        expect(await expectErr(send("201"))).toMatchObject(refusal(404, "UNKNOWN_MESSAGE"))
        expect(await created.take()).toHaveLength(1)
        await api.advance(300_000)
        expect((await settle(send())).id).not.toBe(first.id)
    })

    test("a repeated pin changes nothing, and audit entries name the message", async () => {
        await using open = await openWorld({
            botPermissions: basic | Permissions.ManageMessages | Permissions.PinMessages,
        })
        const { client, world } = open
        const target = open.post()
        const events = watch(open.api, "channelPinsUpdate", "messageCreate", "messageUpdate", "messageDelete")
        await settle(client.messages.pin(target))
        const [, [, notice] = [], [, updated] = []] = await events.take()
        expect(notice).toMatchObject({ type: MessageType.ChannelPinnedMessage, messageReference: { id: target.id } })
        expect(updated).toMatchObject({ id: target.id, pinned: true })
        await settle(client.messages.pin(target))
        expect(await events.take()).toEqual([])
        expect(await expectErr(client.messages.pin({ id: notice!.id as string, channelId: open.ch }))).toMatchObject({
            status: 400,
        })
        await settle(client.messages.delete(target))
        expect((await events.take()).map(([name]) => name)).toEqual(["messageDelete", "channelPinsUpdate"])
        expect(world.auditLogs.map(({ target_id }) => target_id)).toEqual([target.id, target.id])
        expect(world.auditLogs.at(-1)?.options).toEqual({ channel_id: open.ch })
    })

    test("bans, kicks and the bot's own nickname follow Fluxer's errors", async () => {
        const moderation = Permissions.BanMembers | Permissions.KickMembers
        await using open = await openWorld({ botPermissions: basic | moderation })
        const { client, world, guildId } = open
        const target = (userId: string) => ({ guildId, userId })
        expect(await expectErr(client.members.unban(target(world.personas.member.user.id)))).toMatchObject({
            status: 400,
            apiError: { validationErrors: [{ providerCode: "USER_IS_NOT_BANNED" }] },
        })
        expect(await expectErr(client.members.ban(target("123456")))).toMatchObject(refusal(404, "UNKNOWN_USER"))
        expect(await expectErr(client.members.kick(target(world.guild.owner_id)))).toMatchObject(
            refusal(404, "UNKNOWN_MEMBER"),
        )
        expect(world.bans.size).toBe(0)
        const rename = () => settle(client.members.editSelf(guildId, { nickname: "Zed" }))
        await rename()
        expect(world.botMember.nick).toBeNull()
        const role = world.roles.get(world.botMember.roles[0]!)!
        const permissions = String(BigInt(role.permissions) | Permissions.ChangeNickname)
        world.roles.set(role.id, { ...role, permissions })
        await rename()
        expect(world.botMember.nick).toBe("Zed")
    })
})

test("the native test client reads the same world rules", async () => {
    const world = createTestWorld({ overwrites: [hide(Permissions.ReadMessageHistory)], botPermissions: 0n })
    const outcome = await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const { client, ready } = yield* createNativeTestClient({ world })
                yield* ready()
                const channelId = world.channel.id
                const sent = yield* client.messages.send(channelId, "Hi")
                const reply = yield* Effect.flip(client.messages.reply(sent, "Again"))
                return {
                    history: yield* client.messages.fetchHistory(channelId),
                    status: "status" in reply && reply.status,
                }
            }),
        ),
    )
    expect(outcome).toEqual({ history: [], status: 404 })
})

describe("events that a test delivers itself", () => {
    test("teach the world about their messages and accounts, so the bot can act on them", async () => {
        const stranger = { id: "4242", username: "raider", discriminator: "0001" }
        for (const deliver of ["emit", "replay"] as const) {
            await using open = await openWorld({
                botPermissions: basic | Permissions.AddReactions | Permissions.BanMembers,
            })
            const { api, client, ch, guildId, world } = open
            const send = async (type: string, payload: object) => {
                if (deliver === "emit") api.emit(type, payload)
                else await api.replay([{ type, payload }])
                await api.idle()
            }
            const message = world.fixtures.message({
                id: "9001",
                channel_id: ch,
                guild_id: guildId,
                content: "!ping",
                author: world.fixtures.user({ ...stranger, id: "4343" }),
            })
            await send("MESSAGE_CREATE", message)
            const target = { id: message.id, channelId: ch }
            expect((await client.messages.reply(target, "pong")).isOk(), deliver).toBe(true)
            expect((await client.messages.addReaction(target, "ℹ️")).isOk(), deliver).toBe(true)
            expect((await client.members.ban({ guildId, userId: "4343" })).isOk(), deliver).toBe(true)

            await send(
                "GUILD_MEMBER_ADD",
                world.fixtures.member({ guild_id: guildId, user: world.fixtures.user(stranger) }),
            )
            expect((await client.members.fetch({ guildId, userId: stranger.id })).isOk(), deliver).toBe(true)
            expect((await client.members.ban({ guildId, userId: stranger.id })).isOk(), deliver).toBe(true)
            // Fluxer still refuses what no event ever mentioned
            expect(await errorOf(client.messages.reply({ id: "9002", channelId: ch }, "pong"))).toMatchObject(
                refusal(404, "UNKNOWN_MESSAGE"),
            )
        }
    })

    test("teach a world that its test wraps", async () => {
        const world = createTestWorld({ syncGateway: true, botPermissions: basic })
        const wrapped = Object.create(
            Object.getPrototypeOf(world),
            Object.getOwnPropertyDescriptors(world),
        ) as typeof world
        const api = createTestBot({
            world: wrapped,
            commands: { prefix: "!", commands: { ping: { execute: ({ reply }) => reply("pong") } } },
        })
        await api.ready()
        expect((await api.say("!ping")).map((reply) => reply.content)).toEqual(["pong"])
        const stranger = world.fixtures.user({ id: "4343" })
        api.emit(
            "MESSAGE_CREATE",
            world.fixtures.message({ content: "hi", author: stranger, channel_id: world.channel.id }),
        )
        await api.idle()
        expect(world.users.has("4343")).toBe(true)
        await api.shutdown()
    })

    test("a reaction proves that its message exists, and incomplete payloads teach nothing", async () => {
        const world = createTestWorld({ syncGateway: true, botPermissions: basic | Permissions.AddReactions })
        const seen: string[] = []
        const api = createTestBot({
            world,
            events: { messageReactionAdd: ({ event }) => void seen.push(event.id) },
        })
        await api.ready()
        const target = { id: "9100", channelId: world.channel.id }
        await api.react(target, "🎫")
        expect(seen).toEqual([target.id])
        expect((await api.client.messages.addReaction(target, "✅")).isOk()).toBe(true)

        const before = world.messages.size
        api.emit("MESSAGE_CREATE", { id: "9101", channel_id: world.channel.id })
        await api.idle()
        expect(world.messages.size).toBe(before)
        await api.shutdown().catch(() => undefined)
    })
})

test("every accepted embed time reads back as one instant from sends, fetches and history", async () => {
    await using open = await openWorld()
    const { client, ch } = open
    const instant = "2026-12-24T09:30:00.000Z"
    for (const timestamp of [
        Date.parse(instant),
        instant,
        "2026-12-24T10:30:00+01:00",
        "2026-12-24T10:30:00+0100",
        "2026-12-24T09:30:00Z",
    ]) {
        const sent = (await client.messages.send(ch, { embeds: [{ title: "Raid", timestamp }] }))._unsafeUnwrap()
        const fetched = (await client.messages.fetch(sent))._unsafeUnwrap()
        const [latest] = (await client.messages.fetchHistory(ch, { limit: 1 }))._unsafeUnwrap()
        for (const message of [sent, fetched, latest!])
            expect(message.embeds[0]?.timestamp, String(timestamp)).toBe(instant)
    }
})

test("the bot's own share of seeded reaction totals follows its later reactions", async () => {
    await using open = await openWorld({ botPermissions: basic | Permissions.AddReactions })
    const { client, post } = open
    const target = post({ reactions: [{ emoji: { name: "👍" }, count: 3, me: true }] })
    const totals = async () =>
        (await client.messages.fetch(target))._unsafeUnwrap().reactions?.map(({ count, me }) => ({ count, me })) ?? []
    await client.messages.addReaction(target, "👍")
    expect(await totals()).toEqual([{ count: 3, me: true }])
    await client.messages.removeReaction(target, "👍")
    expect(await totals()).toEqual([{ count: 2, me: false }])
    await client.messages.addReaction(target, "👍")
    expect(await totals()).toEqual([{ count: 3, me: true }])
})

describe("reactions delivered as events", () => {
    test("the world keeps what the events say, so requests read the same reactions", async () => {
        const world = createTestWorld()
        await using bot = createTestBot({ world })
        await bot.ready()
        const target = { message_id: "900", channel_id: world.channel.id, guild_id: world.guild.id }
        const custom = { id: "77", name: "party" }
        const stored = () => world.reactions("900").map(({ emoji, userIds }) => [emoji, userIds])
        bot.emit("MESSAGE_REACTION_ADD", { ...target, user_id: "41", emoji: { name: "👍" } })
        bot.emit("MESSAGE_REACTION_ADD_MANY", {
            ...target,
            reactions: [
                { user_id: "42", emoji: { name: "👍" } },
                { user_id: "42", emoji: custom },
            ],
        })
        const message = { id: "900", channelId: world.channel.id }
        expect((await bot.client.messages.fetchHasReaction(message, "👍", "42"))._unsafeUnwrap()).toBe(true)
        bot.emit("MESSAGE_REACTION_REMOVE", { ...target, user_id: "42", emoji: { name: "👍" } })
        expect((await bot.client.messages.fetchHasReaction(message, "👍", "42"))._unsafeUnwrap()).toBe(false)
        expect(stored()).toEqual([
            ["👍", ["41"]],
            ["party:77", ["42"]],
        ])
        bot.emit("MESSAGE_REACTION_REMOVE_EMOJI", { ...target, emoji: custom })
        expect(stored()).toEqual([["👍", ["41"]]])
        bot.emit("MESSAGE_REACTION_REMOVE_ALL", target)
        expect(stored()).toEqual([])
    })
    test("an event adds nothing to a total that the test seeded, while react does", async () => {
        const world = createTestWorld()
        await using bot = createTestBot({ world })
        await bot.ready()
        const total = async (id: string) =>
            (await bot.client.messages.fetch({ id, channelId: world.channel.id }))._unsafeUnwrap().reactions?.[0]?.count
        const seed = (id: string) =>
            world.messages.set(
                id,
                world.fixtures.message({ id, reactions: [{ emoji: { name: "⭐" }, count: 3, me: false }] }),
            )
        const star = { channel_id: world.channel.id, guild_id: world.guild.id, user_id: "41", emoji: { name: "⭐" } }
        seed("901")
        bot.emit("MESSAGE_REACTION_ADD", { ...star, message_id: "901" })
        expect(await total("901")).toBe(3)
        seed("902")
        await bot.react({ id: "902", channelId: world.channel.id }, "⭐")
        expect(await total("902")).toBe(4)
    })
})
