import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { runInNewContext } from "node:vm"
import { errors, MessageError } from "../../sdk/dist/index.js"
import { checkSnapshot } from "../../sdk/dist/internal/sharding.js"
import { createTestBot, createTestClient } from "../../sdk/dist/testing.js"
import logs from "../src/components/features/demos/logs.ts"
import production from "../src/components/features/demos/production.ts"
import results from "../src/components/features/demos/results.ts"

test("the log demo distinguishes a handler exception from a rejected reply using the recorded error", async () => {
    await using bot = createTestBot({
        events: {
            messageCreate: ({ message, reply }) => {
                if (message.content === "!throw") throw new TypeError("Missing value")
                return reply("Pong!")
            },
        },
    })
    await bot.ready()
    bot.rest.respondOnce("POST /channels/:id/messages", { status: 403, body: { code: "MISSING_PERMISSIONS", message: "Missing Permissions" } })
    await bot.say("!throw", { timeoutMs: 5_000 })
    await bot.say("!ping", { timeoutMs: 5_000 })
    const [thrown, refused] = bot.failures()
    assert.ok(thrown?.error && refused?.error?.code && refused.error.details)
    const handler = logs.resolve("Handler Error", "Log Entry")
    assert.ok(handler.output.includes(thrown.code))
    assert.ok(handler.output.includes(`event=${thrown.event}`))
    assert.ok(logs.resolve("Handler Error", "Next Step").output.includes(thrown.error.name))

    const blocked = logs.resolve("Blocked Reply", "Log Entry")
    assert.ok(blocked.output.includes(refused.error.code))
    assert.ok(blocked.output.includes(String(refused.error.details.apiError)))
    assert.ok(logs.resolve("Blocked Reply", "Next Step").output.includes(JSON.stringify(refused.error.details.requiredPermissions)))

    const excerpt = readFileSync(new URL("../src/components/features/snippets/failed-reply.log.txt", import.meta.url), "utf8")
    const fields = Object.fromEntries([...excerpt.matchAll(/(\w+)=(\S+)/g)].map(([, key, value]) => [key, value]))
    for (const [key, value] of Object.entries(refused.error.details)) {
        assert.equal(fields[key], typeof value === "string" ? value : JSON.stringify(value), key)
    }
})

test("the disconnect demo follows one shard from warning to a successful resume", async () => {
    await using client = createTestClient({ clock: "manual", sharding: { totalShards: 2, shardIds: [1] } })
    await client.ready()
    client.disconnect({ shardId: 1, code: 4000 })
    await client.advance(10_000)
    const lost = client.logs().find((record) => record.code === "lifecycle.connectionLost")
    const ready = client.logs().find((record) => record.code === "lifecycle.ready" && record.fields?.mode === "resume")
    assert.ok(lost && ready)
    const warning = logs.resolve("Disconnect", "Log Entry")
    const recovery = logs.resolve("Disconnect", "Next Step")
    assert.equal(warning.tone, "warning")
    assert.ok(warning.output.includes(lost.code) && warning.output.includes(`closeCode=${lost.closeCode}`))
    assert.equal(recovery.tone, "success")
    assert.ok(recovery.output.includes(ready.code) && recovery.output.includes(`mode=${ready.fields?.mode}`))
    for (const entry of [warning, recovery]) assert.ok(entry.output.includes(`shardId=${lost.shardId}`))
})

test("the selected reply action runs and only a safe retry gets a success signal", () => {
    const failures = {
        "Lost Response": new MessageError({ reason: "network", outcome: "unknown" }),
        "Queue Full": new MessageError({ reason: "busy", outcome: "notDispatched" }),
        "No Permission": new MessageError({ reason: "rejected", status: 403, outcome: "rejected" }),
    }
    for (const failure of results.first.options) {
        const error = failures[failure]
        for (const action of results.second.options) {
            const outcome = results.resolve(failure, action)
            const first = { error }
            const second = {}
            const reply = () => second
            const returned = runInNewContext(`(() => { ${outcome.output} })()`, { first, error, errors, reply })
            assert.equal(returned, action === "Stop" ? first : second)
            assert.ok(outcome.output.includes(errors.classifyWrite(error)))
            assert.equal(outcome.tone, action === "Stop" ? "info" : errors.isRetryable(error) ? "success" : "warning")
        }
    }
})

test("the SDK snapshot window controls session resume, while a stopped worker always blocks readiness", () => {
    const snapshot = { sessionId: "demo", sequence: 12, savedAt: 0, resumeUrl: "wss://gateway.example", totalShards: 1 }
    for (const age of production.first.options) {
        const checked = checkSnapshot(snapshot, snapshot.resumeUrl, 1, Number.parseInt(age, 10) * 1_000)
        const mode = "snapshot" in checked ? "resume" : "identify"
        for (const worker of production.second.options) {
            const outcome = production.resolve(age, worker)
            assert.ok(outcome.output.includes(`mode=${mode}`))
            assert.ok(outcome.output.includes(`criticalWorker=${worker.toLowerCase()}`))
            assert.equal(outcome.tone, worker === "Running" ? "success" : "warning")
        }
    }
})
