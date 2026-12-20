import { Clock, Effect } from "effect"
import { TestClock } from "effect/testing"
import { expect, test } from "vitest"
import { Permissions } from "../../src/index.js"
import { createTestClient, createTestWorld } from "../../src/testing.js"
import * as native from "../../src/effect-testing.js"
import { settle } from "../support/settle.js"

const poll = { question: "When?", answers: [{ text: "Friday" }, { text: "Saturday" }] }

test("voting honors the active client's timeout clock without sharing time across worlds", async () => {
    const world = createTestWorld({ botPermissions: Permissions.ModerateMembers | Permissions.SendPolls })
    await using api = createTestClient({ world, clock: "manual" })
    const { id } = await settle(api.client.messages.send(world.channel.id, { poll }))
    const actor = { persona: "member" }
    await settle(api.client.members.timeout({ guildId: world.guild.id, userId: world.personas.member.user.id }, 1_000))
    await using other = createTestClient({ world: true, clock: "manual" })
    await other.advance(1_000)
    expect(() => world.vote(id, [1], actor)).toThrow(TypeError)
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const clock = yield* TestClock.make({ warningDelay: "10 seconds" })
                yield* native.createTestClient({ world }).pipe(Effect.provideService(Clock.Clock, clock))
                yield* clock.setTime(1_000)
                expect(world.vote(id, [1], actor)).toHaveLength(1)
            }),
        ),
    )
    expect(() => world.vote(id, [], actor)).toThrow(TypeError)
    await api.advance(1_000)
    expect(world.vote(id, [], actor)).toHaveLength(1)
})

test("public votes replace choices, page by user ID and update the message before handlers run", async () => {
    const world = createTestWorld({ syncGateway: true })
    await using api = createTestClient({ world })
    const { messages } = api.client
    const changes: unknown[] = []
    api.client.on("messagePollVoteAdd", (event) => {
        changes.push(["add", event])
    })
    api.client.on("messagePollVoteRemove", (event) => {
        changes.push(["remove", event])
    })
    await api.ready()
    const message = await settle(messages.send(world.channel.id, { poll }))
    const { id, channelId } = message
    const userId = world.personas.member.user.id
    const actor = { persona: "member" }
    world.vote(id, [2], actor)
    expect(world.pollVotes(id, actor.persona)).toEqual([2])
    expect(world.vote(id, [2], actor)).toEqual([])
    world.vote(id, [1], actor)
    await api.idle()
    const target = { id, channelId, guildId: world.guild.id, userId }
    expect(changes).toEqual([
        ["add", { ...target, answerId: 2 }],
        ["remove", { ...target, answerId: 2 }],
        ["add", { ...target, answerId: 1 }],
    ])
    const prior = world.snapshot().messages[id]!
    world.vote(id, [1])
    const owner = world.personas.owner.user.id
    expect((await settle(messages.fetchPollVoters(message, 1, { limit: 1 }))).map((v) => v.id)).toEqual([owner])
    expect((await settle(messages.fetchPollVoters(message, 1, { after: owner }))).map((v) => v.id)).toEqual([userId])
    expect(await settle(messages.fetchPollVoters(message, 2))).toEqual([])
    expect((await settle(messages.fetch(message))).poll?.results).toEqual({
        totalVotes: 2,
        isFinalized: false,
        answerCounts: [{ id: 1, count: 2 }],
    })
    expect(prior.poll?.results?.total_votes).toBe(1)
    expect(message.poll?.results?.totalVotes).toBe(0)
    world.vote(id, [], actor)
    expect(world.pollVotes(id, actor.persona)).toEqual([])
    const ended = await settle(messages.endPoll(message))
    expect(ended.poll?.results).toEqual({ totalVotes: 1, isFinalized: true, answerCounts: [{ id: 1, count: 1 }] })
    expect(() => world.vote(id, [])).toThrow(TypeError)
    expect((await settle(messages.fetchPollVoters(message, 1))).map((v) => v.id)).toEqual([owner])
})

test("Effect receives replayable hidden vote changes and only sees the multiselect breakdown after close", () =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const world = native.createTestWorld()
                const api = yield* native.createTestClient({ world })
                const { messages } = api.client
                const seen: unknown[] = []
                yield* api.client.on("messagePollVoteAdd", (event) =>
                    Effect.sync(() => {
                        seen.push(event)
                    }),
                )
                yield* api.ready()
                const message = yield* messages.send(world.channel.id, {
                    poll: { ...poll, allowMultiselect: true, resultsVisibility: 1 },
                })
                const { id, channelId } = message
                const changes = world.vote(id, [2, 1])
                yield* api.replay(changes)
                const target = { id, channelId, guildId: world.guild.id }
                expect(seen).toEqual([target, target])
                expect(world.vote(id, [1, 2])).toEqual([])
                expect(world.pollVotes(id)).toBeUndefined()
                expect((yield* messages.fetch(message)).poll?.results).toEqual({ isFinalized: false, totalVotes: 2 })
                expect(yield* Effect.flip(messages.fetchPollVoters(message, 1))).toMatchObject({ status: 403 })
                world.vote(id, [1], { persona: "member" })
                expect((yield* messages.endPoll(message)).poll?.results).toEqual({
                    isFinalized: true,
                    totalVotes: 3,
                    answerCounts: [
                        { id: 1, count: 2 },
                        { id: 2, count: 1 },
                    ],
                })
                expect(yield* messages.fetchPollVoters(message, 1)).toHaveLength(2)
                expect(world.pollVotes(id)).toEqual([1, 2])
            }),
        ),
    ))

test("anonymous votes never reveal the voter in events, even when privileged lookup is enabled", async () => {
    const world = createTestWorld({
        botPermissions: Permissions.ManageChannels | Permissions.SendPolls | Permissions.SeeVotesOnAnonymousPolls,
    })
    await using api = createTestClient({ world })
    const { messages, channels } = api.client
    const hidden = await settle(messages.send(world.channel.id, { poll: { ...poll, anonymousVoting: true } }))
    await settle(channels.edit(world.channel.id, { moderatorsSeeAnonymousVotes: true }))
    const visible = await settle(
        messages.send(world.channel.id, { poll: { ...poll, anonymousVoting: true, resultsVisibility: 0 } }),
    )
    for (const message of [hidden, visible]) {
        const payload = {
            channel_id: world.channel.id,
            guild_id: world.guild.id,
            message_id: message.id,
            ...(message === visible ? { answer_id: 1 } : {}),
        }
        expect(world.vote(message.id, [1])).toEqual([{ type: "MESSAGE_POLL_VOTE_ADD", payload }])
        expect(world.vote(message.id, [])).toEqual([{ type: "MESSAGE_POLL_VOTE_REMOVE", payload }])
        world.vote(message.id, [1])
        expect(world.pollVotes(message.id)).toBeUndefined()
    }
    expect((await settle(messages.fetch(hidden))).poll?.results).toEqual({ isFinalized: false, totalVotes: 1 })
    expect((await settle(messages.endPoll(hidden))).poll?.results?.answerCounts).toEqual([{ id: 1, count: 1 }])
    await expect(settle(messages.fetchPollVoters(hidden, 1))).rejects.toMatchObject({ status: 403 })
    expect((await settle(messages.fetchPollVoters(visible, 1)))[0]?.id).toBe(world.personas.owner.user.id)
    await settle(messages.endPoll(visible))
    expect(world.pollVotes(visible.id)).toBeUndefined()
    expect(await settle(messages.fetchPollVoters(visible, 1))).toHaveLength(1)
    world.members.set(world.botUser.id, { ...world.botMember, roles: [] })
    await expect(settle(messages.fetchPollVoters(visible, 1))).rejects.toMatchObject({ status: 403 })
})

test("invalid ballots and inaccessible personas leave the original vote intact", async () => {
    const world = createTestWorld({
        personas: { robot: { user: { bot: true } }, guest: { user: { id: "987" } } },
        overwrites: [{ id: "987", type: "member", deny: Permissions.ReadMessageHistory }],
    })
    await using api = createTestClient({ world })
    const { messages } = api.client
    const message = await settle(messages.send(world.channel.id, { poll }))
    const { id } = message
    world.vote(id, [1])
    const before = world.messages.get(id)
    await expect(
        settle(
            api.client.rest.request({
                method: "PUT",
                path: `/channels/${message.channelId}/polls/${id}/answers/@me`,
                body: { answer_ids: [2] },
            }),
        ),
    ).rejects.toMatchObject({ status: 403 })
    for (const choices of [[1, 1], [1, 2], [3], [0], [1.1]]) expect(() => world.vote(id, choices)).toThrow(TypeError)
    for (const persona of ["unknown", "dm", "robot", "guest"])
        expect(() => world.vote(id, [2], { persona })).toThrow(TypeError)
    expect(world.messages.get(id)).toBe(before)
    const dm = await settle(messages.send(world.dmChannel.id, { poll }))
    expect(() => world.vote(dm.id, [1], { persona: "member" })).toThrow(TypeError)
    expect(world.vote(dm.id, [2], { persona: "dm" })[0]?.payload).toEqual({
        channel_id: dm.channelId,
        message_id: dm.id,
        answer_id: 2,
        user_id: world.personas.dm.user.id,
    })
    await settle(messages.delete(message))
    expect(() => world.vote(id, [])).toThrow(TypeError)
})

test("a kick keeps votes, a ban removes only open votes in the affected community", async () => {
    const world = createTestWorld({
        botPermissions: Permissions.SendPolls | Permissions.KickMembers | Permissions.BanMembers,
    })
    await using api = createTestClient({ world })
    const { messages, members } = api.client
    const open = await settle(messages.send(world.channel.id, { poll }))
    const closed = await settle(messages.send(world.channel.id, { poll }))
    const elsewhere = await settle(messages.send(world.addGuild().channel.id, { poll }))
    const voter = { persona: "member" }
    for (const message of [open, closed, elsewhere]) world.vote(message.id, [2], voter)
    await settle(messages.endPoll(closed))
    const target = { guildId: world.guild.id, userId: world.personas.member.user.id }
    await settle(members.kick(target))
    expect(() => world.vote(open.id, [], voter)).toThrow(TypeError)
    expect(await settle(messages.fetchPollVoters(open, 2))).toHaveLength(1)
    await settle(members.ban(target))
    expect(await settle(messages.fetchPollVoters(open, 2))).toHaveLength(0)
    expect(await settle(messages.fetchPollVoters(closed, 2))).toHaveLength(1)
    expect(await settle(messages.fetchPollVoters(elsewhere, 2))).toHaveLength(1)
})
