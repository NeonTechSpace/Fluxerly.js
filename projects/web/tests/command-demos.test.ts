import assert from "node:assert/strict"
import { test } from "node:test"
import { runInNewContext } from "node:vm"
import { createTestBot, type TestBotOptions } from "../../sdk/dist/testing.js"
import commands from "../src/components/features/demos/commands.ts"
import testing from "../src/components/features/demos/testing.ts"
import { playgroundPresets } from "../src/islands/playground-presets.ts"

// Run the linked Playground examples against the workspace SDK, without a browser or a token
async function presetOptions(id: string): Promise<TestBotOptions> {
    const preset = playgroundPresets.find((entry) => entry.id === id)
    assert.ok(preset)
    const sdk = new URL("../../sdk/dist/index.js", import.meta.url)
    const source = preset.code.replace("@neontechspace/fluxerly", sdk.href)
    return (await import(`data:text/javascript,${encodeURIComponent(source)}`)).default
}

test("each command and sender shows the guard decision and an excerpt of the Playground reply", async () => {
    const options = await presetOptions("guards")
    await using bot = createTestBot({ ...options, world: true })
    await bot.ready()
    for (const command of commands.first.options) {
        for (const sender of commands.second.options) {
            const outcome = commands.resolve(command, sender)
            const before = bot.counters().commandRejections
            const [reply] = await bot.say(command, { persona: sender.toLowerCase(), timeoutMs: 5_000 })
            assert.deepEqual(bot.failures(), [])
            assert.ok(reply)
            const rejected = bot.counters().commandRejections > before
            assert.equal(outcome.tone, rejected ? "warning" : "success")
            const response = reply.content || (reply.embeds[0] as { title: string }).title
            const excerpt = outcome.output.split("\n").at(-1)!
            assert.ok(response.startsWith(excerpt), response)
        }
    }
})

test("the displayed assertions count rejected sends only when checking attempts", async () => {
    const options = await presetOptions("resilience")
    for (const response of testing.first.options) {
        for (const count of testing.second.options) {
            const outcome = testing.resolve(response, count)
            await using bot = createTestBot({ ...options, world: true })
            await bot.ready()
            const limited = response === "429 Rate Limit"
            const fault = bot.rest.respondOnce(
                "POST /channels/:id/messages",
                limited
                    ? { status: 429, headers: { "retry-after": "0.05" }, body: { code: "RATE_LIMITED", retry_after: 0.05 } }
                    : { status: 403, body: { code: "MISSING_PERMISSIONS", message: "Missing Permissions" } },
            )
            const method = count === "Send Attempts" ? "say" : "turn"
            const check = {
                [method]: (command: string) => bot[method](command, { timeoutMs: 5_000 }),
                failures: bot.failures,
                requests: bot.requests,
            }
            await runInNewContext(`(async () => { ${outcome.output} })()`, { bot: check, assert })
            assert.equal(fault.requests().length, 1)
            assert.equal(outcome.tone, limited ? "success" : "warning")
        }
    }
})
