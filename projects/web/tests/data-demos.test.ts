import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect, Exit, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { orThrow, type RestRoute } from "../../sdk/dist/index.js"
import { createTestClient } from "../../sdk/dist/testing.js"
import data from "../src/components/features/demos/data.ts"
import effect from "../src/components/features/demos/effect.ts"
import raw from "../src/components/features/demos/raw.ts"

test("the message demo shows the actual copy and request count before and after cache expiry", async () => {
    for (const method of data.first.options) {
        for (const age of data.second.options) {
            await using bot = createTestClient({ clock: "manual", cache: { messages: { maxAgeMs: 60_000 } } })
            const original = bot.fixtures.message({ content: "Doors at 6" })
            const edited = { ...original, content: "Doors at 7" }
            const ref = { id: original.id, channelId: original.channel_id }
            const path = "GET /channels/:id/messages/:id"
            const { messages } = bot.client
            bot.rest.respondOnce(path, { body: original })
            orThrow(await messages.fetch(ref))
            const remote = bot.rest.respond(path, { body: edited })
            await bot.advance(age === "30 Seconds" ? 30_000 : 120_000)

            const operation = { "Cache First": "getOrFetch", "Cache Only": "get", "Always Fetch": "fetch" } as const
            const key = operation[method]
            const message = key === "get" ? messages.get(ref) : orThrow(await messages[key](ref))
            const { output, tone } = data.resolve(method, age)
            assert.ok(output.includes(`messages.${key}(`))
            assert.ok(output.includes(message?.content ?? "undefined"))
            assert.ok(output.includes(`${remote.requests().length} request`))
            assert.equal(tone, !message ? "info" : message.content === edited.content ? "success" : "warning")
        }
    }
})

test("the route demo agrees with the SDK’s typed paths and the requests its transport receives", async () => {
    await using bot = createTestClient()
    const messages = "/channels/42/messages"
    const report = "/reports/flows/message"
    bot.rest.respond(`GET ${messages}`, { body: [bot.fixtures.message()] })
    bot.rest.respond(`GET ${report}`, { body: {} })
    const rest = bot.client.rest
    const response = orThrow(await rest.call("GET /channels/{channel_id}/messages", { params: { channel_id: "42" } }))
    const typed = raw.resolve("Messages", "Typed Call")
    assert.ok(typed.output.includes(`GET ${bot.requests().at(-1)?.path}`))
    assert.ok(typed.output.includes(`message.content: ${typeof response.body[0]?.content}`))

    // The type check flags this example when a future SDK release adds the report route
    const reportTone: `GET ${typeof report}` extends RestRoute ? "success" : "warning" = "warning"
    assert.equal(raw.resolve("Report Flow", "Typed Call").tone, reportTone)

    for (const route of raw.first.options) {
        orThrow(await rest.request({ method: "GET", path: route === "Messages" ? messages : report }))
        const outcome = raw.resolve(route, "Raw Request")
        assert.ok(outcome.output.includes(`GET ${bot.requests().at(-1)?.path}`))
        assert.match(outcome.output, /\bunknown\b/)
    }
})

test("the Effect demo distinguishes interruption from collecting a second result after failure", async () => {
    for (const failed of effect.first.options) {
        for (const mode of effect.second.options) {
            const statuses = new Map<string, string>()
            const read = (key: string, fails: boolean) => {
                const work: Effect.Effect<void, string> = fails ? Effect.delay(Effect.fail("rejected"), "1 second") : Effect.sleep("2 seconds")
                return work.pipe(Effect.onExit((exit) => Effect.sync(() => {
                    statuses.set(key, Exit.hasInterrupts(exit) ? "Interrupted" : exit._tag)
                })))
            }
            const run = Effect.gen(function* () {
                const reads = { guild: read("guild", failed === "Community"), channels: read("channels", failed === "Channels") }
                const program = Effect.all(reads, { concurrency: 2, mode: mode === "Collect Both" ? "result" : "default" })
                const fiber = yield* Effect.forkChild(program)
                yield* TestClock.adjust("3 seconds")
                return yield* Fiber.await(fiber)
            })
            const exit = await Effect.runPromise(Effect.provide(run, TestClock.layer()))
            const outcome = effect.resolve(failed, mode)
            assert.equal(outcome.tone, Exit.isFailure(exit) ? "warning" : "info")
            assert.equal(statuses.size, 2)
            for (const [key, status] of statuses) assert.ok(outcome.output.includes(`${key}: ${status}`))
        }
    }
})
