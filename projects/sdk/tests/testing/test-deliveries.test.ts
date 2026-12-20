import { Effect, Exit, Scope } from "effect"
import { describe, expect, onTestFinished, test } from "vitest"
import { createTestBot as createDefaultTestBot } from "../../src/testing.js"
import { createTestBot as createNativeTestBot } from "../../src/effect-testing.js"
import { modes, type Mode } from "../support/both-apis.js"
import { sdkClock } from "../support/client-clock.js"
import { expectErr, settle } from "../support/settle.js"

const sendRoute = "POST /channels/:id/messages"

/** Drive the same world-backed conversation through either API */
async function open(mode: Mode) {
    if (mode === "default") {
        const bot = createDefaultTestBot({
            world: true,
            events: {
                messageReactionAdd: ({ client, event }) => client.messages.send(event.channelId, "Thanks"),
                messageCreate: async ({ message, reply, client }) => {
                    const sent = await reply("First")
                    if (message.content !== "history" || sent.isErr()) return sent
                    await client.messages.edit(sent.value, "Updated")
                    await client.messages.delete(sent.value)
                    return reply("Last")
                },
            },
        })
        onTestFinished(() => bot.shutdown())
        await bot.ready()
        return bot
    }
    const scope = Scope.makeUnsafe()
    onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)))
    const bot = await Effect.runPromise(
        createNativeTestBot({
            world: true,
            events: {
                messageReactionAdd: ({ client, event }) => client.messages.send(event.channelId, "Thanks"),
                messageCreate: ({ message, reply, client }) =>
                    Effect.gen(function* () {
                        const sent = yield* reply("First")
                        if (message.content !== "history") return
                        yield* client.messages.edit(sent, "Updated")
                        yield* client.messages.delete(sent)
                        yield* reply("Last")
                    }),
            },
        }).pipe(Scope.provide(scope)),
    )
    await Effect.runPromise(bot.ready())
    return bot
}

function run<A>(operation: Promise<A> | Effect.Effect<A, unknown>): Promise<A> {
    return Effect.isEffect(operation) ? Effect.runPromise(operation) : operation
}

describe.each(modes)("%s confirmed test deliveries", (mode) => {
    test("a malformed HTTP 200 is an uncertain attempt, never a reply", async () => {
        const bot = await open(mode)
        bot.rest.respond(sendRoute, { body: { id: "234", content: "Incomplete" } })
        expect(await run(bot.say("hello"))).toEqual([])
        expect((await run(bot.turn("hello"))).replies).toEqual([])
        expect(bot.requests()).toHaveLength(2)
        for (const request of bot.requests()) {
            expect(request).toMatchObject({ responseStatus: 200, outcome: "unknown", body: { content: "First" } })
            expect(request.sentMessage).toBeUndefined()
            expect(request.responseId).toBeUndefined()
        }
        expect(bot.failures()).toHaveLength(2)
    })

    test("a refused reaction reply remains inspectable without appearing in the conversation", async () => {
        const bot = await open(mode)
        const [target] = await run(bot.say("hello"))
        bot.rest.respondOnce(sendRoute, { status: 403, body: { code: "MISSING_PERMISSIONS", message: "Denied" } })
        expect(await run(bot.react(target!, "👍"))).toEqual([])
        expect(bot.requests().at(-1)).toMatchObject({
            responseStatus: 403,
            outcome: "rejected",
            body: { content: "Thanks" },
        })
        expect(bot.failures()).toHaveLength(1)
    })

    test("a retried send has two attempts and one server-confirmed reply", async () => {
        const clock = sdkClock()
        const bot = await open(mode)
        const channel_id = bot.world!.channel.id
        const returned = bot.fixtures.message({ id: "4242", channel_id, content: "Stored" })
        bot.rest.respond(sendRoute, Response.json({ ...returned, embeds: null, stickers: null, attachments: null }))
        bot.rest.respondOnce(sendRoute, {
            status: 429,
            body: { message: "Slow down", code: "RATE_LIMITED", retry_after: 0.02, global: false },
        })
        const pending = run(bot.say("hello"))
        await clock.waiting(20)
        await clock.advance(20)
        const replies = await pending
        expect(replies).toEqual([returned])
        expect(bot.requests().map((attempt) => [attempt.responseStatus, attempt.outcome])).toEqual([
            [429, "rejected"],
            [200, "success"],
        ])
        const [first, second] = bot.requests()
        expect(first?.sentMessage).toBeUndefined()
        expect(second?.sentMessage).toBe(replies[0])
        expect(second?.responseId).toBe("4242")
        expect(JSON.stringify(second)).not.toContain("Stored")
    })

    test("a later send can complete first without confirming the held request", async () => {
        const bot = await open(mode)
        const gate = bot.rest.hold(sendRoute)
        const first = expectErr(bot.client.messages.send(bot.world!.channel.id, "pending"))
        const held = await run(gate.request)
        const delivered = bot.fixtures.message({ channel_id: "552", content: "Confirmed" })
        bot.rest.respondOnce("POST /channels/552/messages", { body: delivered })
        await settle(bot.client.messages.send("552", "second"))
        expect(held.outcome).toBeUndefined()
        expect(bot.requests()[1]?.sentMessage).toEqual(delivered)
        gate.release({ status: 403, body: { code: "MISSING_PERMISSIONS", message: "Denied" } })
        await first
        expect(held.outcome).toBe("rejected")
        expect(held.sentMessage).toBeUndefined()
    })

    test("send history survives later edits and deletion, preserving original content and order", async () => {
        const bot = await open(mode)
        const { replies, edits, deletions } = await run(bot.turn("history"))
        expect(replies.map((reply) => reply.content)).toEqual(["First", "Last"])
        expect(edits).toMatchObject([{ id: replies[0]!.id, content: "Updated" }])
        expect(deletions).toEqual([{ channelId: replies[0]!.channel_id, messageId: replies[0]!.id }])
        expect(bot.world!.messages.has(replies[0]!.id)).toBe(false)
        expect(bot.requests()[1]?.editedMessage).toBe(edits[0])
        expect(bot.requests()[2]).toMatchObject({ outcome: "success", responseStatus: 204 })
    })

    test.each(["timeout", "cancelled"])("a held send reports %s and no message", async (outcome) => {
        const clock = sdkClock()
        const bot = await open(mode)
        const gate = bot.rest.hold(sendRoute)
        const controller = new AbortController()
        const { signal } = controller
        const operation = bot.client.messages.send(bot.world!.channel.id, "pending", {
            timeoutMs: 100,
            ...(mode === "default" ? { signal } : {}),
        })
        const sending = Effect.isEffect(operation) ? Effect.runPromiseExit(operation, { signal }) : operation
        const request = await run(gate.request)
        expect(request.outcome).toBeUndefined()
        if (outcome === "timeout") await clock.advance(100)
        else controller.abort()
        await sending
        expect(request.outcome).toBe(outcome)
        expect(request.responseStatus).toBeUndefined()
        expect(request.sentMessage).toBeUndefined()
    })
})
