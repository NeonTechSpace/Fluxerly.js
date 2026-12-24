// The feature pages' models show what the SDK does, so each rule they draw is asked of the SDK here
import { withoutTranslationRequest } from "../scripts/quiet-p5.mjs"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { globSync, readFileSync } from "node:fs"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { Effect, Exit, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { commands, orThrow } from "../../sdk/dist/index.js"
import { automaticShardPlan, checkSnapshot, guildShardId } from "../../sdk/dist/internal/sharding.js"
import { createTestBot, createTestClient } from "../../sdk/dist/testing.js"
import { offered, quotedWords, readLine } from "../src/components/features/models/command-line.ts"
import { requestsFor, type Method } from "../src/components/features/models/fetches.ts"
import { createGate, pass, press, retryAfterSeconds, waitRecord } from "../src/components/features/models/gate.ts"
import { createdLine, filesOf } from "../src/components/features/models/init-output.ts"
import { communityIds, resumes, shardCount, shardOf } from "../src/components/features/models/shards.ts"

test("the command line shows the parts and the reply the router gives for the same message", async () => {
    await using bot = createTestBot({
        commands: {
            prefix: "!",
            parse: commands.parseQuoted,
            commands: {
                greet: { arguments: { name: { type: "text" } }, execute: ({ values, reply }) => reply(`Hello, ${values.name}!`) },
                remind: {
                    arguments: { delay: { type: "duration", min: 1_000, max: 3_600_000 }, note: { type: "text", rest: true } },
                    execute: ({ reply }) => reply("Reminder set"),
                },
            },
        },
    })
    await bot.ready()
    const more = ["!greet", "!Greet Ada", "! greet Ada", "!greet 'Ada Lovelace'", "!greet Ada's", '!greet "Ada', '!greet ""', "!remind", "!remind 10m", "!remind 2h Tea", "!remind 90s  two   words", "!remind 1h Tea", "!remind 1h1ms Tea", "!remind 10 Tea", "!nope", "!", "hello", '!greet a"b c"', "!remind 5m 'It is' ready"]
    for (const message of [...offered, ...more]) {
        const line = readLine(message)
        const [reply] = await bot.say(message)
        assert.equal(line.reply, reply?.content, message)
        assert.equal(line.outcome === "silent", reply === undefined, message)
        // What is shown is what was typed, in its order
        let at = 0
        for (const part of line.parts) {
            const found = message.indexOf(part.text, at)
            assert.ok(found >= at, `${message}: ${part.text}`)
            at = found + part.text.length
        }
    }
    assert.deepEqual(bot.failures(), [])
})

test("words split like commands.parseQuoted for any mix of quotes, escapes and spaces", () => {
    const letters = ["a", "1", "é", " ", '"', "'", "\\", ","]
    let seed = 7
    const next = (limit: number) => (seed = (Math.imul(seed, 48271) >>> 0) % 2147483647) % limit
    for (let round = 0; round < 6_000; round++) {
        const text = Array.from({ length: next(10) }, () => letters[next(letters.length)]).join("").trimStart()
        const parsed = commands.parseQuoted({ source: `x ${text}` } as Parameters<typeof commands.parseQuoted>[0])
        assert.ok(parsed)
        assert.deepEqual(quotedWords(text)?.map((word) => word.value), "args" in parsed ? parsed.args : undefined, JSON.stringify(text))
    }
})

test("the gate lets through what the SDK sends in the same second, and a 429 sends the same message once more", async () => {
    await using client = createTestClient({ clock: "manual" })
    const settled = () => new Promise((done) => setTimeout(done, 20))
    let free = 5
    client.rest.respond("POST /channels/:id/messages", () => {
        free = Math.max(0, free - 1)
        return {
            headers: { "x-ratelimit-bucket": "sends", "x-ratelimit-limit": "5", "x-ratelimit-remaining": String(free), "x-ratelimit-reset-after": "5" },
            body: client.fixtures.message(),
        }
    })
    const gate = createGate()
    const sends = Array.from({ length: 12 }, () => client.client.messages.send(client.fixtures.ids.channel, "Pong!"))
    for (let count = 0; count < 12; count++) press(gate)
    pass(gate, 0)
    for (let second = 0; second < 8; second++) {
        await settled()
        assert.equal(gate.attempts, client.requests().length, `after ${second} s`)
        assert.equal(gate.queue.length, client.client.diagnostics().rest.queuedRequests, `waiting after ${second} s`)
        await client.advance(1_000)
        free = Math.min(5, free + 1)
        pass(gate, 1)
    }
    for (const sent of await Promise.all(sends)) orThrow(sent)
    assert.equal(gate.delivered, 12)

    await using limited = createTestClient({ clock: "manual" })
    limited.rest.respond("POST /channels/:id/messages", { body: limited.fixtures.message() })
    limited.rest.respondOnce("POST /channels/:id/messages", {
        status: 429,
        headers: { "retry-after": String(retryAfterSeconds) },
        body: { code: "RATE_LIMITED", message: "Slow down", retry_after: retryAfterSeconds, global: false },
    })
    const refused = createGate()
    refused.armed = true
    press(refused)
    pass(refused, 0)
    const reply = limited.client.messages.send(limited.fixtures.ids.channel, "Pong!")
    await settled()
    assert.deepEqual([refused.attempts, refused.delivered], [limited.requests().length, 0])
    const record = limited.logs().find((entry) => entry.code === waitRecord.code)
    assert.equal(record?.message, waitRecord.message)
    assert.equal(record.level.toUpperCase(), waitRecord.level)
    assert.equal(record.category, waitRecord.category)
    await limited.advance(retryAfterSeconds * 1_000 + 500)
    pass(refused, 1), pass(refused, 1), pass(refused, 1.5)
    orThrow(await reply)
    assert.deepEqual([refused.attempts, refused.delivered], [limited.requests().length, 1])
    assert.equal(refused.attempts, 2)
})

test("the sky opens as many shards as automatic sharding and puts every community on the shard its ID picks", () => {
    for (let communities = 500; communities <= 24_000; communities += 500) assert.equal(shardCount(communities), automaticShardPlan(communities).totalShards)
    for (const id of communityIds(200)) for (const shards of [1, 3, 7, 12]) assert.equal(shardOf(id, shards), guildShardId(String(id), shards))
    // Close to even, as real IDs are, so no shard of the sky stands empty
    const counts = Array.from({ length: 12 }, () => 0)
    for (const id of communityIds(480)) counts[shardOf(id, 12)]!++
    assert.ok(Math.min(...counts) > 20 && Math.max(...counts) < 65, counts.join())
    for (const seconds of [1, 15, 59, 60, 90]) {
        const saved = { sessionId: "demo", sequence: 1, savedAt: 0, resumeUrl: "wss://gateway.example", totalShards: 1 }
        assert.equal(resumes(seconds), "snapshot" in checkSnapshot(saved, saved.resumeUrl, 1, seconds * 1_000))
    }
})

test("callers who read one message at the same moment cost as many requests as the model draws", async () => {
    const methods = { "Cache First": "getOrFetch", "Cache Only": "get", "Always Fetch": "fetch" } as const
    for (const method of Object.keys(methods) as Method[]) {
        for (const fresh of [true, false]) {
            for (const callers of [1, 5, 20]) {
                await using bot = createTestClient({ clock: "manual", cache: { messages: { maxAgeMs: 60_000 } } })
                const message = bot.fixtures.message()
                const reference = { id: message.id, channelId: message.channel_id }
                const remote = bot.rest.respond("GET /channels/:id/messages/:id", { body: message })
                orThrow(await bot.client.messages.fetch(reference))
                await bot.advance(fresh ? 30_000 : 120_000)
                const before = remote.requests().length
                await Promise.all(Array.from({ length: callers }, async () => bot.client.messages[methods[method]](reference)))
                assert.equal(remote.requests().length - before, requestsFor(method, fresh, callers), `${method}, ${fresh ? "fresh" : "expired"}, ${callers}`)
            }
        }
    }
})

test("the terminal shows the files fluxerly init writes and the line it prints", async (t) => {
    const folder = await mkdtemp(join(tmpdir(), "fluxerly-init-"))
    t.after(() => rm(folder, { recursive: true, force: true }))
    const cli = fileURLToPath(new URL("../../sdk/dist/cli.js", import.meta.url))
    await Promise.all(
        (["ts", "js", "effect"] as const).map(async (template) => {
            const { stdout } = await promisify(execFile)(process.execPath, [cli, "init", template, "--template", template, "--example", "tickets", "--no-install"], {
                cwd: folder,
                env: { ...process.env, NO_COLOR: "1" },
            })
            assert.equal(stdout.split("\n").find((line) => line.startsWith("Created ")), createdLine(template))
            assert.deepEqual((await readdir(join(folder, template))).sort(), [...filesOf(template)].sort())
        }),
    )
})

test("interrupting the reads reaches each one that still runs and ends after their cleanup", async () => {
    const ended: string[] = []
    const read = (key: string, length: string) =>
        Effect.sleep(length as "1 second").pipe(
            Effect.onExit((exit) => Effect.sync(() => ended.push(`${key} ${Exit.hasInterrupts(exit) ? "interrupted" : exit._tag}`))),
        )
    const run = Effect.gen(function* () {
        const reads = yield* Effect.forkChild(Effect.all({ guild: read("guild", "1 second"), channels: read("channels", "4 seconds") }, { concurrency: 2, mode: "result" }))
        yield* TestClock.adjust("2 seconds")
        assert.deepEqual(ended, ["guild Success"])
        yield* Fiber.interrupt(reads)
        // The interruption has waited for the read's own end
        assert.deepEqual(ended, ["guild Success", "channels interrupted"])
        return yield* Fiber.await(reads)
    })
    assert.ok(Exit.hasInterrupts(await Effect.runPromise(Effect.provide(run, TestClock.layer()))))
})

// Catches: A p5 update or a changed import that brings back its request to another site from every visitor's browser
test("the p5 that ships asks no other site for anything", () => {
    const asking = globSync("node_modules/p5/dist/**/*.js").filter((file) => readFileSync(file, "utf8").includes("cdn.jsdelivr.net"))
    assert.equal(asking.length, 1)
    assert.doesNotMatch(withoutTranslationRequest(readFileSync(asking[0]!, "utf8")), /fetch\(|jsdelivr/)
    const built = globSync("dist/_astro/*.js")
    assert.ok(built.length > 0, "Build the site first")
    assert.deepEqual(built.filter((file) => readFileSync(file, "utf8").includes("cdn.jsdelivr.net")), [])
})
