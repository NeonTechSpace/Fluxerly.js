import { validateMessageInput } from "../../../src/core.js"
import { Effect, Exit, Scope } from "effect"
import { expect, onTestFinished, test } from "vitest"
import { MessageBuilder, type PollInput } from "../../../src/index.js"
import { createTestClient as createDefaultTestClient } from "../../../src/testing.js"
import { createTestClient as createNativeTestClient } from "../../../src/effect-testing.js"
import { modes, type Mode } from "../../support/both-apis.js"
import { settle } from "../../support/settle.js"

const target = { channelId: "10", id: "20" }
async function setup(mode: Mode) {
    const options = { cache: { messages: true, guilds: true } } as const
    const scope = Scope.makeUnsafe()
    const defaultTest = mode === "default" ? createDefaultTestClient(options) : undefined
    const nativeTest =
        mode === "native"
            ? await Effect.runPromise(createNativeTestClient(options).pipe(Scope.provide(scope)))
            : undefined
    onTestFinished(async () => {
        if (defaultTest) await defaultTest.shutdown()
        await Effect.runPromise(Scope.close(scope, Exit.void))
    })
    return (defaultTest ?? nativeTest)!
}

const poll = {
    question: "Which day?",
    answers: [{ text: "Friday", emoji: { name: "🌊" } }, { text: "Saturday" }],
    durationHours: 2,
    anonymousVoting: true,
    resultsVisibility: 2,
} satisfies PollInput
const wire = {
    question: { text: poll.question },
    answers: [
        { answer_id: 1, poll_media: { text: "Friday", emoji: { id: null, name: "🌊" } } },
        { answer_id: 2, poll_media: { text: "Saturday" } },
    ],
    expiry: "2030-01-01T00:00:00Z",
    allow_multiselect: false,
    anonymous_voting: true,
    moderators_see_votes: false,
    results_visibility: 2,
    layout_type: 1,
    results: { is_finalized: false, total_votes: 2 },
}

test.each(modes)(
    "%s sends a poll alone, preserves hidden results and replaces cached counts on close",
    async (mode) => {
        const api = await setup(mode)
        const message = { ...api.fixtures.message({ id: target.id, channel_id: target.channelId }), poll: wire }
        const send = api.rest.respond("POST /channels/10/messages", { body: message })
        const input = structuredClone(poll)
        const builder = new MessageBuilder().poll(input)
        input.answers[0]!.text = "changed"
        expect(validateMessageInput(builder.build())).toEqual([])
        const sent = await settle(
            api.client.messages.send(target.channelId, MessageBuilder.from(builder.clone().build())),
        )
        expect(send.requests()[0]?.body).toMatchObject({
            poll: {
                question: wire.question,
                answers: [
                    { poll_media: { text: "Friday", emoji: { name: "🌊" } } },
                    { poll_media: { text: "Saturday" } },
                ],
                duration: 2,
                anonymous_voting: true,
                results_visibility: 2,
            },
        })
        expect(sent.poll?.results).toEqual({ isFinalized: false, totalVotes: 2 })
        expect(sent.poll?.answers[0]).toEqual({ id: 1, text: "Friday", emoji: { id: null, name: "🌊" } })
        expect(Object.isFrozen(sent.poll?.answers[0]?.emoji)).toBe(true)
        const close = api.rest.respond("POST /channels/10/polls/20/expire", {
            body: {
                ...message,
                poll: {
                    ...wire,
                    results: { is_finalized: true, total_votes: 2, answer_counts: [{ id: 2, count: 2 }] },
                },
            },
        })
        const ended = await settle(api.client.messages.endPoll(target))
        expect(ended.poll?.results).toEqual({ isFinalized: true, totalVotes: 2, answerCounts: [{ id: 2, count: 2 }] })
        expect(close.requests()[0]?.body).toBeUndefined()
        expect(await settle(api.client.messages.get(target))).toBe(ended)
        expect(sent.poll?.results?.answerCounts).toBeUndefined()
    },
)

test.each(modes)("%s pages voters without caching identities and reports permission loss", async (mode) => {
    const api = await setup(mode)
    const route = "GET /channels/10/polls/20/answers/1"
    const page = api.rest.respond(route, {
        body: { users: [{ id: "44", username: "member", mention_flags: 1, mention_reply_flags: 5 }] },
    })
    const users = await settle(api.client.messages.fetchPollVoters(target, 1, { after: "40", limit: 1 }))
    expect(users).toMatchObject([{ id: "44", mentionFlags: 5 }])
    expect(page.requests()[0]?.query).toEqual({ after: "40", limit: "1" })
    expect(Object.isFrozen(users)).toBe(true)
    api.rest.respond(route, { status: 403, body: { code: "MISSING_PERMISSIONS", message: "Denied" } })
    await expect(settle(api.client.messages.fetchPollVoters(target, 1))).rejects.toMatchObject({
        operation: "fetchPollVoters",
        status: 403,
    })
})

test("poll previews respect configurable limits, including normalized text and implicit durations", () => {
    const exact = {
        question: " " + "x".repeat(300),
        answers: Array.from({ length: 10 }, () => ({ text: "x".repeat(55) })),
        durationHours: 768,
    }
    expect(validateMessageInput({ poll: exact })).toEqual([])
    const longer = {
        question: "x".repeat(301),
        answers: [...exact.answers, { text: "x".repeat(56) }],
        durationHours: 769,
    }
    expect(validateMessageInput({ poll: longer }).map((i) => i.path)).toEqual([
        "poll.question",
        "poll.answers",
        "poll.answers[10].text",
        "poll.durationHours",
    ])
    expect(
        validateMessageInput(
            { poll: longer },
            { maxPollQuestionLength: 301, maxPollAnswers: 11, maxPollAnswerLength: 56, maxPollDurationHours: 769 },
        ),
    ).toEqual([])
    expect(
        validateMessageInput({ poll: { question: "Time?", answers: [{ text: "Now" }] } }, { maxPollDurationHours: 12 }),
    ).toMatchObject([{ path: "poll.durationHours" }])
    expect(validateMessageInput({ poll }, { directMessage: true })).toMatchObject([{ path: "poll.anonymousVoting" }])
})

test.each(modes)("%s refuses an anonymous poll before creating a private conversation", async (mode) => {
    const api = await setup(mode)
    await expect(settle(api.client.directMessages.send("55", { poll }))).rejects.toMatchObject({
        reason: "input",
        outcome: "notDispatched",
        inputValidation: { path: "poll.anonymousVoting" },
    })
    expect(api.requests()).toEqual([])
})

test.each(modes)("%s rejects malformed polls and cursors before sending", async (mode) => {
    const api = await setup(mode)
    for (const invalid of [
        { ...poll, answers: [] },
        { ...poll, question: " " },
        { ...poll, durationHours: 0 },
        { ...poll, answers: [{ text: "Yes", emoji: { id: "bad" } }] },
    ]) {
        expect(validateMessageInput({ poll: invalid })).not.toHaveLength(0)
        await expect(settle(api.client.messages.send("10", { poll: invalid }))).rejects.toMatchObject({
            reason: "input",
        })
    }
    await expect(settle(api.client.messages.fetchPollVoters(target, 0))).rejects.toMatchObject({ reason: "input" })
    await expect(settle(api.client.messages.fetchPollVoters(target, 1, { limit: 101 }))).rejects.toMatchObject({
        reason: "input",
    })
    expect(api.requests()).toHaveLength(0)
})

test.each(modes)("%s replaces self-assignable sections, then adds and removes a bot role", async (mode) => {
    const api = await setup(mode)
    const roles = [{ id: "77", description: "Blue" }]
    const section = { id: "55", content: "Choose", roles, max_roles: 1, required_role_ids: ["33"] }
    const saved = api.rest.respond("PUT /guilds/10/self-assignable-roles", { body: [section] })
    const sections = await settle(
        api.client.guilds.setSelfAssignableRoles(
            "10",
            [{ content: "Choose", roles, maxRoles: 1, requiredRoleIds: ["33"] }],
            { auditReason: "Demo" },
        ),
    )
    expect(saved.requests()[0]).toMatchObject({
        body: { sections: [{ content: "Choose", roles, max_roles: 1, required_role_ids: ["33"] }] },
        headers: { "x-audit-log-reason": "Demo" },
    })
    expect(sections[0]).toEqual({ id: "55", content: "Choose", roles, maxRoles: 1, requiredRoleIds: ["33"] })
    expect(Object.isFrozen(sections[0]?.roles[0])).toBe(true)
    expect(await settle(api.client.guilds.get("55"))).toBeUndefined()
    const route = "/guilds/10/members/@me/roles/77"
    api.rest.respond("PUT " + route, { status: 204 })
    api.rest.respond("DELETE " + route, { status: 204 })
    await settle(api.client.members.addSelfRole("10", "77"))
    await settle(api.client.members.removeSelfRole("10", "77"))
    await expect(settle(api.client.guilds.setSelfAssignableRoles("10", [{ roles: [] }]))).rejects.toMatchObject({
        reason: "input",
    })
    expect(api.requests()).toHaveLength(3)
})

test.each(modes)("%s reads saved sections on guild fetch and clears the whole list explicitly", async (mode) => {
    const api = await setup(mode)
    const guild = {
        ...api.fixtures.guild({ id: "10" }),
        self_assignable_role_sections: [
            {
                id: "50",
                content: "",
                roles: [{ id: "66", description: "Blue" }],
                max_roles: null,
                required_role_ids: [],
            },
        ],
    }
    api.rest.respond("GET /guilds/10", { body: guild })
    const received = await settle(api.client.guilds.fetch("10"))
    expect(received.selfAssignableRoleSections).toEqual([
        { id: "50", content: "", roles: [{ id: "66", description: "Blue" }], maxRoles: null, requiredRoleIds: [] },
    ])
    const clear = api.rest.respond("PUT /guilds/10/self-assignable-roles", { body: [] })
    expect(await settle(api.client.guilds.setSelfAssignableRoles("10", []))).toEqual([])
    expect(clear.requests()[0]?.body).toEqual({ sections: [] })
    expect(await settle(api.client.guilds.get("10"))).toBeUndefined()
})

test.each(modes)("%s refreshes guild role choices after a deletion, even with only guild caching", async (mode) => {
    const api = await setup(mode)
    await settle(api.ready())
    const guild = {
        ...api.fixtures.guild({ id: "10" }),
        self_assignable_role_sections: [
            {
                id: "50",
                content: "",
                roles: [{ id: "66", description: "Blue" }],
                max_roles: null,
                required_role_ids: [],
            },
        ],
    }
    api.rest.respond("GET /guilds/10", { body: guild })
    await settle(api.client.guilds.fetch("10"))
    expect(await settle(api.client.guilds.get("10"))).toBeDefined()
    api.rest.respond("DELETE /guilds/10/roles/66", { status: 204 })
    await settle(api.client.roles.delete({ guildId: "10", id: "66" }))
    expect(await settle(api.client.guilds.get("10"))).toBeUndefined()
    await settle(api.client.guilds.fetch("10"))
    expect(await settle(api.client.guilds.get("10"))).toBeDefined()
    await settle(api.emit("GUILD_ROLE_DELETE", { guild_id: "10", role_id: "66" }))
    expect(await settle(api.client.guilds.get("10"))).toBeUndefined()
})

test.each(modes)("%s configures future anonymous polls without changing an existing snapshot", async (mode) => {
    const api = await setup(mode)
    const channel = api.fixtures.channel({ id: "10" })
    const request = api.rest.respond("PATCH /channels/10", {
        body: { ...channel, moderators_see_anonymous_votes: true },
    })
    const saved = await settle(api.client.channels.edit("10", { moderatorsSeeAnonymousVotes: true }))
    expect(request.requests()[0]?.body).toEqual({ moderators_see_anonymous_votes: true })
    expect(saved).toMatchObject({ moderatorsSeeAnonymousVotes: true })
    api.rest.respond("GET /channels/10/messages/20", {
        body: { ...api.fixtures.message({ id: "20", channel_id: "10" }), poll: wire },
    })
    expect((await settle(api.client.messages.fetch(target))).poll?.moderatorsSeeVotes).toBe(false)
})

test.each(modes)("%s never retries an uncertain poll close and invalidates the stale message", async (mode) => {
    const api = await setup(mode)
    api.rest.respond("GET /channels/10/messages/20", {
        body: { ...api.fixtures.message({ id: "20", channel_id: "10" }), poll: wire },
    })
    await settle(api.client.messages.fetch(target))
    const result = api.rest.respond("POST /channels/10/polls/20/expire", {
        body: { ...api.fixtures.message({ id: "20", channel_id: "10" }), poll: { ...wire, answers: [{}] } },
    })
    await expect(settle(api.client.messages.endPoll(target))).rejects.toMatchObject({ operation: "endPoll" })
    expect(result.requests()).toHaveLength(1)
    expect(await settle(api.client.messages.get(target))).toBeUndefined()
})
