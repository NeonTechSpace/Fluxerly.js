import assert from "node:assert/strict"
import { test } from "node:test"
import { parseInitArguments } from "../../sdk/dist/internal/init-command.js"
import { createTestBot } from "../../sdk/dist/testing.js"
import cli from "../src/components/features/demos/cli.ts"
import firstReply from "../src/components/features/demos/first-reply.ts"
import { initCommand } from "../src/lib/links.ts"

test("the CLI accepts every generated command and selects the requested template and example", () => {
    const templates = { JavaScript: "js", TypeScript: "ts", Effect: "effect" }
    const examples = { Ping: "starter", Tickets: "tickets", Welcome: "welcome" }
    for (const template of cli.first.options) {
        for (const example of cli.second.options) {
            const { output } = cli.resolve(template, example)
            assert.ok(output.startsWith(initCommand + " "))
            const parsed = parseInitArguments(output.slice(initCommand.length).trim().split(/\s+/))
            assert.ok(typeof parsed === "object")
            assert.equal(parsed.template, templates[template])
            assert.equal(parsed.example, examples[example])
            assert.equal(parsed.dir, "my-bot")
            assert.equal(parsed.install, true)
        }
    }
})

test("the first reply preview agrees with the bot's command router", async () => {
    for (const prefix of firstReply.first.options) {
        await using bot = createTestBot({
            commands: {
                prefix,
                commands: { ping: { execute: ({ reply }) => reply("Pong!") } },
            },
        })
        await bot.ready()
        for (const message of firstReply.second.options) {
            const replies = await bot.say(message)
            const { output, tone } = firstReply.resolve(prefix, message)
            assert.deepEqual(bot.failures(), [])
            assert.equal(replies.length, tone === "success" ? 1 : 0)
            if (replies[0]) assert.ok(output.includes(replies[0].content))
        }
    }
})
