import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import vm from "node:vm"
import { bundlePlaygroundRuntime } from "../scripts/playground-runtime.mjs"
import { playgroundPresets } from "../src/islands/playground-presets.ts"
import { toRunnableBot } from "../src/lib/playground-export.ts"
import { attrValue, hasClass } from "./support/html-markup.ts"
import {
    bundleIslandCjs,
    createReactHooksHarness,
    findElement,
    findElements,
    loadIslandModule,
} from "./support/island-harness.ts"

const webRoot = dirname(dirname(fileURLToPath(import.meta.url)))

// Executes the real esbuild browser bundle inside a Node VM with browser-only globals (no Node process/Buffer/setImmediate)
async function startSandboxVm() {
    const bundle = await bundlePlaygroundRuntime({ minify: false })
    const listeners: ((event: { data: unknown }) => void)[] = []
    const messages: Record<string, unknown>[] = []
    let wake: (() => void) | undefined

    const nextMessage = (type: string, timeoutMs = 8000): Promise<Record<string, unknown>> =>
        new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                wake = undefined
                reject(
                    new Error(
                        `Timed out waiting for "${type}" (seen: ${messages.map((m) => String(m.type)).join(", ")})`,
                    ),
                )
            }, timeoutMs)
            const poll = () => {
                const index = messages.findIndex((item) => item.type === type)
                if (index >= 0) {
                    clearTimeout(timer)
                    wake = undefined
                    resolve(messages.splice(index, 1)[0]!)
                    return true
                }
                return false
            }
            if (!poll()) wake = () => void poll()
        })

    const channels: MessageChannel[] = []
    class TrackedMessageChannel extends MessageChannel {
        constructor() {
            super()
            channels.push(this)
        }
    }

    const context = vm.createContext({
        console,
        performance,
        crypto,
        TextEncoder,
        TextDecoder,
        URL,
        URLSearchParams,
        Response,
        Request,
        Headers,
        ReadableStream,
        FormData,
        Blob,
        File,
        AbortController,
        AbortSignal,
        MessageChannel: TrackedMessageChannel,
        queueMicrotask,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        btoa,
        atob,
        structuredClone,
        addEventListener: (event: string, listener: (event: { data: unknown }) => void) => {
            if (event === "message") listeners.push(listener)
        },
        parent: {
            postMessage: (message: Record<string, unknown>) => {
                messages.push(message)
                wake?.()
            },
        },
    })
    context.globalThis = context
    context.window = context
    context.self = context

    vm.runInContext(bundle, context)
    const booted = await nextMessage("booted")
    const send = (message: Record<string, unknown>) => {
        for (const listener of listeners) listener({ data: message })
    }
    const close = async () => {
        send({ type: "dispose" })
        await new Promise((resolve) => setTimeout(resolve, 40))
        for (const ch of channels) {
            ch.port1.close()
            ch.port2.close()
        }
    }
    return { booted, send, nextMessage, messages, close }
}

test("real browser Fluxerly SDK runtime boots and executes every playground preset", async () => {
    const sandbox = await startSandboxVm()
    try {
        assert.equal(sandbox.booted.type, "booted")
        assert.equal(typeof sandbox.booted.sdkVersion, "string")

        let runSeq = 1
        let reqSeq = 1
        for (const preset of playgroundPresets) {
            sandbox.send({ type: "run", runId: runSeq++, mode: preset.mode, code: preset.code })
            const runResult = await sandbox.nextMessage("runResult")
            assert.equal(runResult.ok, true, `Preset "${preset.id}" failed to run: ${JSON.stringify(runResult.error)}`)
            assert.equal(runResult.interactive, true, `Preset "${preset.id}" must connect an interactive createTestBot`)

            const firstMessage = preset.quickMessages[0]!
            sandbox.send({ type: "say", requestId: reqSeq++, content: firstMessage })
            const sayResult = await sandbox.nextMessage("sayResult")
            assert.equal(sayResult.ok, true, `Preset "${preset.id}" say("${firstMessage}") failed`)
            const replies = sayResult.replies as { content: string; embeds: { fields?: { value: string }[] }[] }[]
            assert.ok(replies.length >= 1, `Preset "${preset.id}" should reply to "${firstMessage}"`)
            if (preset.id === "embeds") {
                const published = replies[0]?.embeds?.[0]?.fields?.find((field) => field.value.includes("<t:"))
                assert.ok(
                    published && published.value.endsWith(":R>"),
                    `Expected relative timestamp tag, got: ${JSON.stringify(replies[0])}`,
                )
            }
            if (preset.id === "results") {
                sandbox.send({ type: "say", requestId: reqSeq++, content: "!check" })
                const checkResult = await sandbox.nextMessage("sayResult")
                assert.equal(checkResult.ok, true, "Results preset !check command failed")
                const checkReplies = checkResult.replies as { content: string }[]
                assert.match(checkReplies[0]?.content ?? "", /Not found: true/i)
            }
        }

        // Verify real fault injection (429 automatic retry, 403 Result error and gateway disconnect resume)
        const resilience = playgroundPresets.find((preset) => preset.id === "resilience")!
        sandbox.send({ type: "run", runId: runSeq++, mode: resilience.mode, code: resilience.code })
        assert.equal((await sandbox.nextMessage("runResult")).ok, true)

        sandbox.send({ type: "fault", requestId: reqSeq++, fault: "429" })
        assert.equal((await sandbox.nextMessage("faultResult")).ok, true)
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!ping" })
        const after429 = await sandbox.nextMessage("sayResult")
        assert.equal(after429.ok, true)
        assert.equal((after429.replies as unknown[]).length, 1)
        const after429Telemetry = after429.telemetry as {
            counters: { rateLimitWaits: number }
            logs: { code: string; requestId?: number; hint?: string }[]
        }
        assert.equal(after429Telemetry.counters.rateLimitWaits, 1)
        const rateLimitLog = after429Telemetry.logs.find((entry) => entry.code === "ratelimit.wait")
        assert.ok(
            rateLimitLog && typeof rateLimitLog.requestId === "number",
            `Expected ratelimit.wait with requestId: ${JSON.stringify(after429Telemetry.logs)}`,
        )

        sandbox.send({ type: "fault", requestId: reqSeq++, fault: "403" })
        assert.equal((await sandbox.nextMessage("faultResult")).ok, true)
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!ping" })
        const after403 = await sandbox.nextMessage("sayResult")
        assert.equal(after403.ok, true)
        assert.equal((after403.replies as unknown[]).length, 0)
        const after403Logs = (
            after403.telemetry as {
                logs: { code: string; errorCode?: string; errorHint?: string; errorRetryable?: boolean }[]
            }
        ).logs
        const failed403Log = after403Logs.find((entry) => entry.code === "commands.failed")
        assert.ok(failed403Log, `Expected commands.failed after 403 fault: ${JSON.stringify(after403Logs)}`)
        assert.equal(failed403Log.errorCode, "message.send.rejected")
        assert.equal(failed403Log.errorRetryable, false)
        assert.ok(typeof failed403Log.errorHint === "string" && failed403Log.errorHint.length > 0)

        sandbox.send({ type: "fault", requestId: reqSeq++, fault: "disconnect" })
        const afterDisconnect = await sandbox.nextMessage("faultResult")
        assert.equal(afterDisconnect.ok, true)
        assert.equal((afterDisconnect.telemetry as { counters: { resumes: number } }).counters.resumes, 1)

        // Fault arming replaces any earlier armed fault instead of stacking
        sandbox.send({ type: "fault", requestId: reqSeq++, fault: "429" })
        assert.equal((await sandbox.nextMessage("faultResult")).ok, true)
        sandbox.send({ type: "fault", requestId: reqSeq++, fault: "403" })
        assert.equal((await sandbox.nextMessage("faultResult")).ok, true)
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!ping" })
        const replacedFault = await sandbox.nextMessage("sayResult")
        assert.equal(replacedFault.ok, true)
        assert.equal((replacedFault.replies as unknown[]).length, 0)
        // Next message succeeds cleanly without hitting the earlier 429 responder
        const waitsBefore = (replacedFault.telemetry as { counters: { rateLimitWaits: number } }).counters
            .rateLimitWaits
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!ping" })
        const afterClean = await sandbox.nextMessage("sayResult")
        assert.equal((afterClean.replies as unknown[]).length, 1)
        assert.equal(
            (afterClean.telemetry as { counters: { rateLimitWaits: number } }).counters.rateLimitWaits,
            waitsBefore,
        )

        // Clearing an armed fault removes the responder so the next message succeeds normally
        sandbox.send({ type: "fault", requestId: reqSeq++, fault: "403" })
        assert.equal((await sandbox.nextMessage("faultResult")).ok, true)
        sandbox.send({ type: "clearFault", requestId: reqSeq++ })
        const cleared = await sandbox.nextMessage("faultCleared")
        assert.equal(cleared.type, "faultCleared")
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!ping" })
        const afterDisarm = await sandbox.nextMessage("sayResult")
        assert.equal(afterDisarm.ok, true)
        assert.equal((afterDisarm.replies as unknown[]).length, 1)

        // Overlapping runs: slower Run 1 cannot overwrite faster Run 2 after Run 2 succeeds
        const slowRunId = runSeq++
        const fastRunId = runSeq++
        sandbox.send({
            type: "run",
            runId: slowRunId,
            mode: "default",
            code: `import { defineBot } from "@neontechspace/fluxerly"
await new Promise((resolve) => setTimeout(resolve, 90))
export default defineBot({ commands: { prefix: "!", commands: { ping: { execute: ({ reply }) => reply("Older reply") } } } })`,
        })
        sandbox.send({
            type: "run",
            runId: fastRunId,
            mode: "default",
            code: `import { defineBot } from "@neontechspace/fluxerly"
export default defineBot({ commands: { prefix: "!", commands: { ping: { execute: ({ reply }) => reply("Newer reply") } } } })`,
        })
        const fastResult = await sandbox.nextMessage("runResult")
        assert.equal(fastResult.runId, fastRunId)
        assert.equal(fastResult.ok, true)
        await new Promise((resolve) => setTimeout(resolve, 160))
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!ping" })
        const raceReply = await sandbox.nextMessage("sayResult")
        assert.equal(raceReply.ok, true)
        assert.equal((raceReply.replies as { content: string }[])[0]?.content, "Newer reply")

        // SDK masking and error inspection work with node:util types/inspect.custom shims and console output stays bounded
        sandbox.messages.length = 0
        sandbox.send({
            type: "run",
            runId: runSeq++,
            mode: "default",
            code: `import { defineBot, describeError } from "@neontechspace/fluxerly"
const err = new Error("failed", { cause: { token: "secret-123", boxed: new String("boxed"), wm: new WeakMap() } })
const summary = describeError(err)
for (let index = 0; index < 140; index++) console.log("line", index)
export default defineBot({ commands: { prefix: "!", commands: { ping: { execute: ({ reply }) => reply(summary) } } } })`,
        })
        const maskRun = await sandbox.nextMessage("runResult")
        assert.equal(maskRun.ok, true, `Masking/console test failed: ${JSON.stringify(maskRun.error)}`)
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!ping" })
        const maskReply = await sandbox.nextMessage("sayResult")
        assert.equal(maskReply.ok, true)
        const summaryText = (maskReply.replies as { content: string }[])[0]?.content ?? ""
        assert.ok(summaryText.includes("failed"), `Expected error summary, got: ${summaryText}`)
        assert.ok(!summaryText.includes("secret-123"), `Expected secret masked, got: ${summaryText}`)
        assert.ok(!summaryText.includes("isStringObject"), `Unexpected node:util shim error: ${summaryText}`)
        const consoleMessages = sandbox.messages.filter((item) => item.type === "console")
        assert.equal(consoleMessages.length, 101)
        assert.equal(consoleMessages[0]!.runId, maskRun.runId)
        assert.match(String((consoleMessages[100]!.entry as { text: string }).text), /truncated after 100 lines/i)

        // Interrupting an in-flight say (during 429 retry wait) with a new run completes cleanly without throwing
        sandbox.send({ type: "fault", requestId: reqSeq++, fault: "429" })
        assert.equal((await sandbox.nextMessage("faultResult")).ok, true)
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!ping" })
        const interruptRunId = runSeq++
        sandbox.send({
            type: "run",
            runId: interruptRunId,
            mode: "default",
            code: `import { defineBot } from "@neontechspace/fluxerly"
export default defineBot({ commands: { prefix: "!", commands: { ping: { execute: ({ reply }) => reply("Fresh bot") } } } })`,
        })
        const interruptResult = await sandbox.nextMessage("runResult")
        assert.equal(interruptResult.runId, interruptRunId)
        assert.equal(interruptResult.ok, true)
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!ping" })
        const freshReply = await sandbox.nextMessage("sayResult")
        assert.equal(freshReply.ok, true)
        assert.equal((freshReply.replies as { content: string }[])[0]?.content, "Fresh bot")

        // Editing an Effect preset's imports back to @neontechspace/fluxerly runs as a default bot instead of locking into Effect
        const switchedToDefaultRunId = runSeq++
        sandbox.send({
            type: "run",
            runId: switchedToDefaultRunId,
            mode: "effect",
            code: `import { defineBot } from "@neontechspace/fluxerly"
export default defineBot({ commands: { prefix: "!", commands: { ping: { execute: ({ reply }) => reply("Back to default") } } } })`,
        })
        const switchedDefault = await sandbox.nextMessage("runResult")
        assert.equal(switchedDefault.runId, switchedToDefaultRunId)
        assert.equal(switchedDefault.ok, true, `Switched default run failed: ${JSON.stringify(switchedDefault.error)}`)
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!ping" })
        const switchedDefaultReply = await sandbox.nextMessage("sayResult")
        assert.equal(switchedDefaultReply.ok, true)
        assert.equal((switchedDefaultReply.replies as { content: string }[])[0]?.content, "Back to default")

        // Importing @neontechspace/fluxerly/effect from a default preset boots as an Effect bot
        const switchedToEffectRunId = runSeq++
        sandbox.send({
            type: "run",
            runId: switchedToEffectRunId,
            mode: "default",
            code: `import { Effect } from "effect"
import { defineBot } from "@neontechspace/fluxerly/effect"
export default defineBot({ commands: { prefix: "!", commands: { ping: { execute: ({ reply }) => Effect.asVoid(reply("Switched to Effect")) } } } })`,
        })
        const switchedEffect = await sandbox.nextMessage("runResult")
        assert.equal(switchedEffect.runId, switchedToEffectRunId)
        assert.equal(switchedEffect.ok, true, `Switched Effect run failed: ${JSON.stringify(switchedEffect.error)}`)
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!ping" })
        const switchedEffectReply = await sandbox.nextMessage("sayResult")
        assert.equal(switchedEffectReply.ok, true)
        assert.equal((switchedEffectReply.replies as { content: string }[])[0]?.content, "Switched to Effect")
        // Telemetry forwards upgraded LogRecord.hint, requestId, ErrorInfo.retryable, retryAfterMs and validationErrors
        const structuredLogRunId = runSeq++
        sandbox.send({
            type: "run",
            runId: structuredLogRunId,
            mode: "default",
            code: `import { createTestBot } from "@neontechspace/fluxerly/testing"
const bot = createTestBot({
    commands: {
        prefix: "!",
        commands: {
            validate: { execute: ({ reply }) => reply("Bad embed") },
            handled: {
                execute: async ({ reply }) => {
                    const res = await reply("No access")
                    if (res.isErr()) return
                },
            },
            deadline: { execute: ({ client }) => client.messages.send(bot.fixtures.ids.channel, "Slow", { timeoutMs: 25 }) },
        },
    },
})
bot.rest.respond("POST /channels/:id/messages", {
    status: 400,
    body: {
        code: "INVALID_FORM_BODY",
        message: "Invalid Form Body",
        errors: [{ path: "embeds.0.title", code: "CONTENT_EXCEEDS_MAX_LENGTH", message: "Too long" }],
    },
})
await bot.ready()
await bot.say("!validate")
bot.rest.respond("POST /channels/:id/messages", {
    status: 403,
    body: { code: "MISSING_PERMISSIONS", message: "Missing Permissions" },
})
await bot.say("!handled")
bot.rest.respond("POST /channels/:id/messages", {
    status: 429,
    headers: { "retry-after": "5" },
    body: { code: "RATE_LIMITED", message: "Slow down", retry_after: 5, global: false },
})
await bot.say("!deadline")
export default bot`,
        })
        const structuredResult = await sandbox.nextMessage("runResult")
        assert.equal(structuredResult.runId, structuredLogRunId)
        assert.equal(
            structuredResult.ok,
            true,
            `Structured telemetry run failed: ${JSON.stringify(structuredResult.error)}`,
        )
        const structuredLogs = (
            structuredResult.telemetry as {
                logs: {
                    code: string
                    hint?: string
                    requestId?: number
                    errorCode?: string
                    errorRetryable?: boolean
                    errorRetryAfterMs?: number
                    errorValidationErrors?: { path?: string; providerCode?: string; explanation: string }[]
                }[]
            }
        ).logs
        const validationLog = structuredLogs.find(
            (entry) => entry.code === "commands.failed" && (entry.errorValidationErrors?.length ?? 0) > 0,
        )
        assert.ok(
            validationLog,
            `Expected commands.failed with errorValidationErrors: ${JSON.stringify(structuredLogs)}`,
        )
        assert.equal(validationLog.errorRetryable, false)
        assert.equal(validationLog.errorValidationErrors?.[0]?.path, "embeds.0.title")
        assert.equal(validationLog.errorValidationErrors?.[0]?.providerCode, "CONTENT_EXCEEDS_MAX_LENGTH")
        const rejectedLog = structuredLogs.find((entry) => entry.code === "rest.rejected")
        assert.ok(
            rejectedLog && typeof rejectedLog.requestId === "number",
            `Expected rest.rejected with requestId: ${JSON.stringify(structuredLogs)}`,
        )
        assert.ok(
            typeof rejectedLog.hint === "string" && rejectedLog.hint.length > 0,
            `Expected rest.rejected top-level hint: ${JSON.stringify(rejectedLog)}`,
        )
        const deadlineLog = structuredLogs.find(
            (entry) => entry.code === "commands.failed" && entry.errorRetryable === true,
        )
        assert.ok(
            deadlineLog,
            `Expected retryable commands.failed on rate-limit deadline: ${JSON.stringify(structuredLogs)}`,
        )
        assert.ok(typeof deadlineLog.errorRetryAfterMs === "number" && deadlineLog.errorRetryAfterMs > 0)

        // Verify REST telemetry accuracy: faultInjected is strictly true for armed faults, false for fixture GETs,
        // HTTP status and requestId are populated, and full pretty JSON is preserved beyond 260 chars
        const longText = "Fluxerly telemetry payload verification ".repeat(12).trim()
        sandbox.send({
            type: "run",
            runId: runSeq++,
            mode: "default",
            code: `import { builders, defineBot, guards } from "@neontechspace/fluxerly"
export default defineBot({
    commands: {
        prefix: "!",
        commands: {
            big: {
                guard: [guards.requirePermissions(["ManageMessages"])],
                execute: ({ reply }) =>
                    reply({
                        content: "Long payload",
                        embeds: [builders.embed().title("Details").description(${JSON.stringify(longText)}).build()],
                    }),
            },
        },
    },
})`,
        })
        assert.equal((await sandbox.nextMessage("runResult")).ok, true)
        sandbox.send({ type: "fault", requestId: reqSeq++, fault: "429" })
        assert.equal((await sandbox.nextMessage("faultResult")).ok, true)
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!big" })
        const bigSay = await sandbox.nextMessage("sayResult")
        assert.equal(bigSay.ok, true)
        const bigReqs = (
            bigSay.telemetry as {
                requests: {
                    method: string
                    path: string
                    matched: boolean
                    faultInjected: boolean
                    status?: number
                    requestId?: number
                    body?: string
                    responseBody?: string
                }[]
            }
        ).requests
        const guildGet = bigReqs.find((req) => req.method === "GET" && req.path.startsWith("/guilds/"))
        assert.ok(guildGet, `Expected fixture GET /guilds/... request: ${JSON.stringify(bigReqs)}`)
        assert.equal(guildGet.matched, true)
        assert.equal(guildGet.faultInjected, false, "Normal fixture GET route must never report faultInjected=true")
        assert.equal(guildGet.status, 200)
        assert.equal(typeof guildGet.requestId, "number")
        assert.ok(guildGet.responseBody && guildGet.responseBody.includes("Fixture Guild"))

        const faultedPost = bigReqs.find((req) => req.method === "POST" && req.status === 429)
        assert.ok(faultedPost, `Expected 429 POST request: ${JSON.stringify(bigReqs)}`)
        assert.equal(faultedPost.faultInjected, true)
        assert.equal(typeof faultedPost.requestId, "number")
        assert.ok(faultedPost.responseBody && faultedPost.responseBody.includes("RATE_LIMITED"))

        const succeededPost = bigReqs.find((req) => req.method === "POST" && req.status === 200)
        assert.ok(succeededPost, `Expected retried 200 POST request: ${JSON.stringify(bigReqs)}`)
        assert.equal(succeededPost.faultInjected, false)
        assert.ok(
            succeededPost.body && succeededPost.body.length > 300 && succeededPost.body.includes(longText),
            `Expected untruncated pretty JSON body >300 chars, got length=${succeededPost.body?.length}`,
        )

        // Verify sender personas (owner, moderator, member, dm) with real SDK guards
        sandbox.send({
            type: "run",
            runId: runSeq++,
            mode: "default",
            code: `import { defineBot, guards } from "@neontechspace/fluxerly"
export default defineBot({
    commands: {
        prefix: "!",
        onReject: ({ name, reply }, rejection) =>
            reply(
                \`rejected:\${name}:\${rejection._tag}:\${rejection._tag === "CommandGuardRejected" && typeof rejection.reason === "string" && rejection.reason.length > 0}\`,
            ),
        commands: {
            owner: { guard: guards.guildOwnerOnly(), execute: ({ reply }) => reply("Owner allowed") },
            mod: { guard: guards.requirePermissions(["ManageMessages"]), execute: ({ reply }) => reply("Mod allowed") },
            dm: { guard: guards.dmOnly(), execute: ({ reply }) => reply("DM allowed") },
            guild: { guard: guards.guildOnly(), execute: ({ reply }) => reply("Guild allowed") },
        },
    },
})`,
        })
        assert.equal((await sandbox.nextMessage("runResult")).ok, true)

        const sayAs = async (content: string, persona: "owner" | "moderator" | "member" | "dm") => {
            sandbox.send({ type: "say", requestId: reqSeq++, content, persona })
            const res = await sandbox.nextMessage("sayResult")
            assert.equal(res.ok, true, `say(${content}, ${persona}) failed: ${JSON.stringify(res.error)}`)
            return (res.replies as { content: string }[])[0]?.content ?? ""
        }

        assert.equal(await sayAs("!owner", "owner"), "Owner allowed")
        assert.equal(await sayAs("!owner", "moderator"), "rejected:owner:CommandGuardRejected:true")
        assert.equal(await sayAs("!mod", "moderator"), "Mod allowed")
        assert.equal(await sayAs("!mod", "member"), "rejected:mod:CommandGuardRejected:true")
        assert.equal(await sayAs("!dm", "owner"), "rejected:dm:CommandGuardRejected:true")
        assert.equal(await sayAs("!dm", "dm"), "DM allowed")
        assert.equal(await sayAs("!guild", "dm"), "rejected:guild:CommandGuardRejected:true")
        assert.equal(await sayAs("!guild", "member"), "Guild allowed")

        // Verify interactive reactions (confirm and paginate) plus in-place message edits and deletes
        sandbox.send({
            type: "run",
            runId: runSeq++,
            mode: "default",
            code: `import { defineBot } from "@neontechspace/fluxerly"
export default defineBot({
    commands: {
        prefix: "!",
        commands: {
            deploy: {
                execute: async ({ client, confirm }) => {
                    const outcome = await confirm("Deploy build?")
                    if (outcome.isOk() && outcome.value.confirmed) {
                        await client.messages.edit(outcome.value.message, { content: "Deployed cleanly" })
                    }
                },
            },
            pages: {
                execute: ({ paginate }) => paginate(["Page 1", "Page 2"]),
            },
            remove: {
                execute: async ({ client, reply }) => {
                    const sent = await reply("Temporary notice")
                    if (sent.isOk()) await client.messages.delete(sent.value)
                },
            },
            double: {
                execute: async ({ reply }) => {
                    await reply("First reply")
                    await reply("Second reply")
                },
            },
        },
    },
})`,
        })
        assert.equal((await sandbox.nextMessage("runResult")).ok, true)

        // Multi-reply command tags each reply with its own originating REST requestId
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!double" })
        const doubleSay = await sandbox.nextMessage("sayResult")
        assert.equal(doubleSay.ok, true, `double say failed: ${JSON.stringify(doubleSay.error)}`)
        const doubleReplies = doubleSay.replies as { content: string; requestId?: number }[]
        assert.equal(doubleReplies.length, 2)
        assert.equal(doubleReplies[0]?.content, "First reply")
        assert.equal(doubleReplies[1]?.content, "Second reply")
        assert.equal(typeof doubleReplies[0]?.requestId, "number")
        assert.equal(typeof doubleReplies[1]?.requestId, "number")
        assert.notEqual(
            doubleReplies[0]?.requestId,
            doubleReplies[1]?.requestId,
            "Each reply must link to its own REST send request",
        )

        // Parallel out-of-order async responders must keep each request paired with its own status and #requestId
        sandbox.send({
            type: "run",
            runId: runSeq++,
            mode: "default",
            code: `import { setTimeout as delay } from "node:timers/promises"
import { createTestBot } from "@neontechspace/fluxerly/testing"

const bot = createTestBot({
    commands: {
        prefix: "!",
        commands: {
            race: {
                execute: async ({ reply }) => {
                    await Promise.all([reply("Slow"), reply("Fast")])
                },
            },
        },
    },
})

bot.rest.respond("POST /channels/:id/messages", async (request) => {
    const body = request.body as { content?: string } | undefined
    const text = body?.content ?? ""
    if (text === "Slow") {
        await delay(40)
        return { status: 201, body: bot.fixtures.message({ content: "Slow" }) }
    }
    return { status: 200, body: bot.fixtures.message({ content: "Fast" }) }
})

export default bot`,
        })
        assert.equal((await sandbox.nextMessage("runResult")).ok, true)

        sandbox.send({ type: "say", requestId: reqSeq++, content: "!race" })
        const raceSay = await sandbox.nextMessage("sayResult")
        assert.equal(raceSay.ok, true, `race say failed: ${JSON.stringify(raceSay.error)}`)
        const raceTelemetry = raceSay.telemetry as {
            requests: { method: string; path: string; status?: number; requestId?: number; body?: string }[]
            logs: { code: string; status?: number; requestId?: number }[]
        }
        const sendReqs = raceTelemetry.requests.filter(
            (req) => req.method === "POST" && /^\/channels\/[^/]+\/messages$/.test(req.path),
        )
        assert.equal(sendReqs.length, 2, `Expected 2 send requests: ${JSON.stringify(sendReqs)}`)
        const slowReq = sendReqs.find((req) => req.body?.includes('"Slow"'))
        const fastReq = sendReqs.find((req) => req.body?.includes('"Fast"'))
        assert.equal(slowReq?.status, 201, `Slow request status swapped: ${JSON.stringify(sendReqs)}`)
        assert.equal(fastReq?.status, 200, `Fast request status swapped: ${JSON.stringify(sendReqs)}`)
        const restLogs = raceTelemetry.logs.filter((entry) => entry.code === "rest.request")
        const slowLog = restLogs.find((entry) => entry.status === 201)
        const fastLog = restLogs.find((entry) => entry.status === 200)
        assert.ok(
            slowLog?.requestId && fastLog?.requestId,
            `Expected rest.request logs for 201 and 200: ${JSON.stringify(restLogs)}`,
        )
        assert.equal(
            slowReq?.requestId,
            slowLog.requestId,
            `Slow request linked to wrong #requestId: ${JSON.stringify({ sendReqs, restLogs })}`,
        )
        assert.equal(
            fastReq?.requestId,
            fastLog.requestId,
            `Fast request linked to wrong #requestId: ${JSON.stringify({ sendReqs, restLogs })}`,
        )

        // Streaming HTTP 200 responses whose bodies finish out of order must still keep exact #requestId pairing
        sandbox.send({
            type: "run",
            runId: runSeq++,
            mode: "default",
            code: `import { setTimeout as delay } from "node:timers/promises"
import { createTestBot } from "@neontechspace/fluxerly/testing"

const bot = createTestBot({
    commands: {
        prefix: "!",
        commands: {
            streamRace: {
                execute: async ({ reply }) => {
                    await Promise.all([reply("StreamSlow"), reply("StreamFast")])
                },
            },
        },
    },
})

bot.rest.respond("POST /channels/:id/messages", (request) => {
    const body = request.body as { content?: string } | undefined
    const text = body?.content ?? ""
    const payload = JSON.stringify(bot.fixtures.message({ content: text }))
    const bytes = new TextEncoder().encode(payload)
    if (text === "StreamSlow") {
        const stream = new ReadableStream({
            async start(controller) {
                await delay(45)
                controller.enqueue(bytes)
                controller.close()
            },
        })
        return new Response(stream, { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response(payload, { status: 200, headers: { "content-type": "application/json" } })
})

export default bot`,
        })
        assert.equal((await sandbox.nextMessage("runResult")).ok, true)

        sandbox.send({ type: "say", requestId: reqSeq++, content: "!streamRace" })
        const streamSay = await sandbox.nextMessage("sayResult")
        assert.equal(streamSay.ok, true, `streamRace say failed: ${JSON.stringify(streamSay.error)}`)
        const streamTelemetry = streamSay.telemetry as {
            requests: { method: string; path: string; status?: number; requestId?: number; body?: string }[]
            logs: { code: string; status?: number; requestId?: number }[]
        }
        const streamSendReqs = streamTelemetry.requests.filter(
            (req) => req.method === "POST" && /^\/channels\/[^/]+\/messages$/.test(req.path),
        )
        assert.equal(streamSendReqs.length, 2)
        const streamSlowReq = streamSendReqs.find((req) => req.body?.includes('"StreamSlow"'))
        const streamFastReq = streamSendReqs.find((req) => req.body?.includes('"StreamFast"'))
        const streamRestLogs = streamTelemetry.logs.filter((entry) => entry.code === "rest.request")
        assert.equal(streamRestLogs.length, 2, `Expected 2 rest.request logs: ${JSON.stringify(streamRestLogs)}`)
        // Fast body finished first -> first log belongs to StreamFast; Slow body finished second -> second log belongs to StreamSlow
        assert.equal(
            streamFastReq?.requestId,
            streamRestLogs[0]?.requestId,
            `StreamFast swapped #requestId: ${JSON.stringify({ streamSendReqs, streamRestLogs })}`,
        )
        assert.equal(
            streamSlowReq?.requestId,
            streamRestLogs[1]?.requestId,
            `StreamSlow swapped #requestId: ${JSON.stringify({ streamSendReqs, streamRestLogs })}`,
        )

        // Registered static Response objects and delayed cancellation of oversized responses must not swap #requestId
        sandbox.send({
            type: "run",
            runId: runSeq++,
            mode: "default",
            code: `import { setTimeout as delay } from "node:timers/promises"
import { createTestBot } from "@neontechspace/fluxerly/testing"

const bot = createTestBot({
    commands: {
        prefix: "!",
        commands: {
            staticRace: {
                execute: async ({ client, reply }) => {
                    await Promise.all([reply("SlowFirst"), client.messages.send(bot.fixtures.ids.channel, { content: "StaticSecond" })])
                },
            },
            cancelRace: {
                execute: async ({ client, reply }) => {
                    await Promise.all([
                        reply("OversizedSlowCancel"),
                        client.messages.send(bot.fixtures.ids.channel, { content: "QuickOk" }),
                    ])
                },
            },
            unreadBodies: {
                execute: async ({ client, reply }) => {
                    await client.messages.delete({
                        channelId: bot.fixtures.ids.channel,
                        id: bot.fixtures.nextId(),
                    })
                    await reply("BadGatewayFirst")
                    await reply("BrokenStreamSecond")
                    await reply("HealthyThird")
                },
            },
        },
    },
})

bot.rest.respond(
    (req) => req.method === "POST" && (req.body as { content?: string } | undefined)?.content === "SlowFirst",
    async () => {
        await delay(40)
        return new Response(JSON.stringify(bot.fixtures.message({ content: "SlowFirst" })), {
            status: 200,
            headers: { "content-type": "application/json" },
        })
    },
)
bot.rest.respond(
    (req) => req.method === "POST" && (req.body as { content?: string } | undefined)?.content === "StaticSecond",
    new Response(JSON.stringify(bot.fixtures.message({ content: "StaticSecond" })), {
        status: 200,
        headers: { "content-type": "application/json" },
    }),
)
bot.rest.respond(
    (req) => req.method === "POST" && (req.body as { content?: string } | undefined)?.content === "OversizedSlowCancel",
    () => {
        const oversizeChunk = new TextEncoder().encode("x".repeat(16 * 1024 * 1024 + 1))
        let sent = false
        const stream = new ReadableStream({
            pull(controller) {
                if (!sent) {
                    sent = true
                    controller.enqueue(oversizeChunk)
                    return
                }
                return new Promise(() => {})
            },
            async cancel() {
                await delay(50)
            },
        })
        return new Response(stream, { status: 200, headers: { "content-type": "application/json" } })
    },
)
bot.rest.respond(
    (req) => req.method === "POST" && (req.body as { content?: string } | undefined)?.content === "QuickOk",
    async () => {
        await delay(15)
        return new Response(JSON.stringify(bot.fixtures.message({ content: "QuickOk" })), {
            status: 200,
            headers: { "content-type": "application/json" },
        })
    },
)
bot.rest.respond("DELETE /channels/:channel/messages/:message", {
    status: 200,
    body: { deleted: true },
})
bot.rest.respond(
    (req) => req.method === "POST" && (req.body as { content?: string } | undefined)?.content === "BadGatewayFirst",
    new Response("Bad Gateway", { status: 502, headers: { "content-type": "text/plain" } }),
)
bot.rest.respond(
    (req) => req.method === "POST" && (req.body as { content?: string } | undefined)?.content === "BrokenStreamSecond",
    new Response(
        new ReadableStream({
            pull() {
                throw new Error("stream pull failed")
            },
        }),
        { status: 502, headers: { "content-type": "application/json" } },
    ),
)
bot.rest.respond(
    (req) => req.method === "POST" && (req.body as { content?: string } | undefined)?.content === "HealthyThird",
    new Response(JSON.stringify(bot.fixtures.message({ content: "HealthyThird" })), {
        status: 200,
        headers: { "content-type": "application/json" },
    }),
)

export default bot`,
        })
        assert.equal((await sandbox.nextMessage("runResult")).ok, true)

        sandbox.send({ type: "say", requestId: reqSeq++, content: "!staticRace" })
        const staticSay = await sandbox.nextMessage("sayResult")
        assert.equal(staticSay.ok, true, `staticRace say failed: ${JSON.stringify(staticSay.error)}`)
        const staticTel = staticSay.telemetry as {
            requests: { method: string; path: string; status?: number; requestId?: number; body?: string }[]
            logs: { code: string; status?: number; requestId?: number }[]
        }
        const staticReqs = staticTel.requests.filter(
            (req) => req.method === "POST" && /^\/channels\/[^/]+\/messages$/.test(req.path),
        )
        const slowFirstReq = staticReqs.find((req) => req.body?.includes('"SlowFirst"'))
        const staticSecondReq = staticReqs.find((req) => req.body?.includes('"StaticSecond"'))
        const staticRestLogs = staticTel.logs.filter((entry) => entry.code === "rest.request")
        assert.equal(staticRestLogs.length, 2)
        // StaticSecond finished immediately -> first log belongs to StaticSecond; SlowFirst finished second -> second log
        assert.equal(staticSecondReq?.requestId, staticRestLogs[0]?.requestId)
        assert.equal(slowFirstReq?.requestId, staticRestLogs[1]?.requestId)

        sandbox.send({ type: "say", requestId: reqSeq++, content: "!cancelRace" })
        const cancelSay = await sandbox.nextMessage("sayResult")
        assert.equal(cancelSay.ok, true, `cancelRace say failed: ${JSON.stringify(cancelSay.error)}`)
        const cancelTel = cancelSay.telemetry as {
            requests: { method: string; path: string; status?: number; requestId?: number; body?: string }[]
            logs: { code: string; status?: number; requestId?: number }[]
        }
        const cancelReqs = cancelTel.requests.filter(
            (req) => req.method === "POST" && /^\/channels\/[^/]+\/messages$/.test(req.path),
        )
        const oversizedReq = cancelReqs.find((req) => req.body?.includes('"OversizedSlowCancel"'))
        const quickOkReq = cancelReqs.find((req) => req.body?.includes('"QuickOk"'))
        const cancelRestLogs = cancelTel.logs.filter((entry) => entry.code === "rest.request").slice(-2)
        assert.equal(cancelRestLogs.length, 2)
        // QuickOk finishes at ~15 ms while OversizedSlowCancel waits ~50 ms in reader.cancel() before logging
        assert.equal(
            quickOkReq?.status,
            200,
            `cancelRace mismatch: ${JSON.stringify({ cancelReqs, cancelRestLogs, allLogs: cancelTel.logs })}`,
        )
        assert.equal(
            oversizedReq?.status,
            200,
            `cancelRace mismatch: ${JSON.stringify({ cancelReqs, cancelRestLogs, allLogs: cancelTel.logs })}`,
        )
        assert.equal(
            quickOkReq?.requestId,
            cancelRestLogs[0]?.requestId,
            `cancelRace id mismatch: ${JSON.stringify({ cancelReqs, cancelRestLogs })}`,
        )
        assert.equal(
            oversizedReq?.requestId,
            cancelRestLogs[1]?.requestId,
            `cancelRace id mismatch: ${JSON.stringify({ cancelReqs, cancelRestLogs })}`,
        )

        // Unread response bodies (static 200 JSON on DELETE, non-JSON 502 followed by 200) must keep exact #requestId
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!unreadBodies" })
        const unreadSay = await sandbox.nextMessage("sayResult")
        assert.equal(unreadSay.ok, true, `unreadBodies say failed: ${JSON.stringify(unreadSay.error)}`)
        const unreadTel = unreadSay.telemetry as {
            requests: { method: string; path: string; status?: number; requestId?: number; body?: string }[]
            logs: { code: string; status?: number; requestId?: number }[]
        }
        const deleteReq = unreadTel.requests.find((req) => req.method === "DELETE")
        const badGatewayReq = unreadTel.requests.find((req) => req.body?.includes('"BadGatewayFirst"'))
        const brokenStreamReq = unreadTel.requests.find((req) => req.body?.includes('"BrokenStreamSecond"'))
        const healthyReq = unreadTel.requests.find((req) => req.body?.includes('"HealthyThird"'))
        const unreadLogs = unreadTel.logs.filter((entry) => entry.code === "rest.request").slice(-4)
        assert.equal(unreadLogs.length, 4)
        assert.equal(deleteReq?.status, 200, `deleteReq status mismatch: ${JSON.stringify({ deleteReq, unreadLogs })}`)
        assert.equal(
            deleteReq?.requestId,
            unreadLogs[0]?.requestId,
            `deleteReq lost #requestId: ${JSON.stringify({ deleteReq, unreadLogs })}`,
        )
        assert.equal(
            badGatewayReq?.status,
            502,
            `badGatewayReq status mismatch: ${JSON.stringify({ badGatewayReq, unreadLogs })}`,
        )
        assert.equal(
            badGatewayReq?.requestId,
            unreadLogs[1]?.requestId,
            `badGatewayReq swapped #requestId: ${JSON.stringify({ badGatewayReq, brokenStreamReq, healthyReq, unreadLogs })}`,
        )
        assert.equal(
            brokenStreamReq?.status,
            502,
            `brokenStreamReq lost HTTP 502: ${JSON.stringify({ brokenStreamReq, unreadLogs })}`,
        )
        assert.equal(
            brokenStreamReq?.requestId,
            unreadLogs[2]?.requestId,
            `brokenStreamReq lost #requestId: ${JSON.stringify({ brokenStreamReq, unreadLogs })}`,
        )
        assert.equal(
            healthyReq?.status,
            200,
            `healthyReq status mismatch: ${JSON.stringify({ healthyReq, unreadLogs })}`,
        )
        assert.equal(
            healthyReq?.requestId,
            unreadLogs[3]?.requestId,
            `healthyReq lost #requestId: ${JSON.stringify({ badGatewayReq, brokenStreamReq, healthyReq, unreadLogs })}`,
        )

        // Re-load the interactive reaction/edit/delete bot for confirm/paginate tests
        sandbox.send({
            type: "run",
            runId: runSeq++,
            mode: "default",
            code: `import { defineBot } from "@neontechspace/fluxerly"
export default defineBot({
    commands: {
        prefix: "!",
        commands: {
            deploy: {
                execute: async ({ client, confirm }) => {
                    const outcome = await confirm("Deploy build?")
                    if (outcome.isOk() && outcome.value.confirmed) {
                        await client.messages.edit(outcome.value.message, { content: "Deployed cleanly" })
                    }
                },
            },
            pages: {
                execute: ({ paginate }) => paginate(["Page 1", "Page 2"]),
            },
            remove: {
                execute: async ({ client, reply }) => {
                    const sent = await reply("Temporary notice")
                    if (sent.isOk()) await client.messages.delete(sent.value)
                },
            },
        },
    },
})`,
        })
        assert.equal((await sandbox.nextMessage("runResult")).ok, true)

        // confirm(): say settles promptly with prompt message and ✅/❌ bot reactions
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!deploy" })
        const deploySay = await sandbox.nextMessage("sayResult")
        assert.equal(deploySay.ok, true, `confirm say failed: ${JSON.stringify(deploySay.error)}`)
        const deployPrompt = (
            deploySay.replies as {
                id: string
                channelId?: string
                content: string
                reactions?: { emoji: string; byBot: boolean }[]
            }[]
        )[0]
        assert.ok(deployPrompt && deployPrompt.content === "Deploy build?")
        const promptReactions = deployPrompt.reactions ?? []
        assert.ok(
            promptReactions.some((item) => item.emoji === "✅" && item.byBot),
            `Expected ✅ bot reaction: ${JSON.stringify(promptReactions)}`,
        )
        assert.ok(
            promptReactions.some((item) => item.emoji === "❌" && item.byBot),
            `Expected ❌ bot reaction: ${JSON.stringify(promptReactions)}`,
        )

        // Reacting with ✅ completes confirm(), cleans up bot reactions and returns the in-place edit
        sandbox.send({
            type: "react",
            requestId: reqSeq++,
            messageId: deployPrompt.id,
            channelId: deployPrompt.channelId,
            emoji: "✅",
            action: "add",
            persona: "owner",
        })
        const deployReact = await sandbox.nextMessage("reactResult")
        assert.equal(deployReact.ok, true, `confirm react failed: ${JSON.stringify(deployReact.error)}`)
        const deployEdits = deployReact.edits as { id: string; content?: string }[]
        assert.ok(
            deployEdits.some((edit) => edit.id === deployPrompt.id && edit.content === "Deployed cleanly"),
            `Expected in-place edit: ${JSON.stringify(deployEdits)}`,
        )

        // paginate(): say settles with Page 1 and ◀️/▶️ reactions, clicking ▶️ edits message to Page 2
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!pages" })
        const pageSay = await sandbox.nextMessage("sayResult")
        assert.equal(pageSay.ok, true)
        const pageMsg = (
            pageSay.replies as { id: string; channelId?: string; content: string; reactions?: { emoji: string }[] }[]
        )[0]
        assert.ok(pageMsg && pageMsg.content === "Page 1")
        assert.ok((pageMsg.reactions ?? []).some((item) => item.emoji === "▶️"))

        sandbox.send({
            type: "react",
            requestId: reqSeq++,
            messageId: pageMsg.id,
            channelId: pageMsg.channelId,
            emoji: "▶️",
            action: "add",
            persona: "owner",
        })
        const pageReact = await sandbox.nextMessage("reactResult")
        assert.equal(pageReact.ok, true)
        const pageEdits = pageReact.edits as { id: string; content?: string }[]
        assert.ok(
            pageEdits.some((edit) => edit.id === pageMsg.id && edit.content === "Page 2"),
            `Expected Page 2 edit: ${JSON.stringify(pageEdits)}`,
        )

        // Message delete populates deletedIds and clears tracked reactions, clearReactions emits an empty list,
        // multi-persona reactions track actors per persona, armed faults survive non-command turns, and #requestId works past 80 requests
        sandbox.messages.length = 0
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!remove" })
        const removeSay = await sandbox.nextMessage("sayResult")
        assert.equal(removeSay.ok, true)
        const removedMsg = (removeSay.replies as { id: string }[])[0]
        assert.ok(removedMsg)
        assert.ok((removeSay.deletedIds as string[]).includes(removedMsg.id))

        sandbox.send({
            type: "run",
            runId: runSeq++,
            mode: "default",
            code: `import { defineBot } from "@neontechspace/fluxerly"
let tracked: { id: string; channelId: string } | undefined
export default defineBot({
    commands: {
        prefix: "!",
        commands: {
            ping: { execute: ({ reply }) => reply("Pong!") },
            seed: {
                execute: async ({ client, reply }) => {
                    const sent = await reply("React here")
                    if (sent.isOk()) {
                        tracked = sent.value
                        await client.messages.addReaction(sent.value, "👍")
                    }
                },
            },
            wipe: {
                execute: async ({ client }) => {
                    if (tracked) await client.messages.clearReactions(tracked)
                },
            },
            deleteReacted: {
                execute: async ({ client, reply }) => {
                    const sent = await reply("Delete me")
                    if (sent.isOk()) {
                        await client.messages.addReaction(sent.value, "✅")
                        await client.messages.delete(sent.value)
                    }
                },
            },
            burst: {
                execute: async ({ client, reply }) => {
                    for (let index = 0; index < 82; index++) {
                        await client.users.fetchSelf()
                    }
                    return reply("Burst complete")
                },
            },
        },
    },
})`,
        })
        assert.equal((await sandbox.nextMessage("runResult")).ok, true)

        // Multi-persona reactions: switching from Owner to Moderator lets Moderator add a separate reaction
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!seed" })
        const seedSay = await sandbox.nextMessage("sayResult")
        assert.equal(seedSay.ok, true)
        const seedMsg = (seedSay.replies as { id: string; channelId?: string }[])[0]!
        assert.ok(seedMsg)
        const seedReactions =
            (
                seedSay.reactions as Record<
                    string,
                    { emoji: string; count: number; byBot: boolean; actors?: string[] }[]
                >
            )[seedMsg.id] ?? []
        assert.equal(seedReactions[0]?.actors?.length, 0)
        assert.equal(seedReactions[0]?.count, 1)

        sandbox.send({
            type: "react",
            requestId: reqSeq++,
            messageId: seedMsg.id,
            channelId: seedMsg.channelId,
            emoji: "👍",
            action: "add",
            persona: "owner",
        })
        const ownerReact = await sandbox.nextMessage("reactResult")
        assert.equal(ownerReact.ok, true)
        const afterOwner = (
            ownerReact.reactions as Record<string, { emoji: string; count: number; actors?: string[] }[]>
        )[seedMsg.id]![0]!
        assert.equal(afterOwner.count, 2)
        assert.ok(afterOwner.actors?.includes("owner"))
        assert.ok(!afterOwner.actors?.includes("moderator"))

        sandbox.send({
            type: "react",
            requestId: reqSeq++,
            messageId: seedMsg.id,
            channelId: seedMsg.channelId,
            emoji: "👍",
            action: "add",
            persona: "moderator",
        })
        const modReact = await sandbox.nextMessage("reactResult")
        assert.equal(modReact.ok, true)
        const afterMod = (modReact.reactions as Record<string, { emoji: string; count: number; actors?: string[] }[]>)[
            seedMsg.id
        ]![0]!
        assert.equal(afterMod.count, 3)
        assert.ok(afterMod.actors?.includes("owner"))
        assert.ok(afterMod.actors?.includes("moderator"))

        sandbox.send({
            type: "react",
            requestId: reqSeq++,
            messageId: seedMsg.id,
            channelId: seedMsg.channelId,
            emoji: "👍",
            action: "remove",
            persona: "moderator",
        })
        const modUnreact = await sandbox.nextMessage("reactResult")
        assert.equal(modUnreact.ok, true)
        const afterModRemove = (
            modUnreact.reactions as Record<string, { emoji: string; count: number; actors?: string[] }[]>
        )[seedMsg.id]![0]!
        assert.equal(afterModRemove.count, 2)
        assert.ok(afterModRemove.actors?.includes("owner"))
        assert.ok(!afterModRemove.actors?.includes("moderator"))

        // clearReactions() preserves an empty array entry so the UI clears reactions
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!wipe" })
        const wipeSay = await sandbox.nextMessage("sayResult")
        assert.equal(wipeSay.ok, true)
        const wipeReactions = wipeSay.reactions as Record<string, unknown[]>
        assert.equal(Object.hasOwn(wipeReactions, seedMsg.id), true)
        assert.equal(wipeReactions[seedMsg.id]?.length, 0)

        // Deleting a message removes its reactions map entry so later turns never resurrect reactions
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!deleteReacted" })
        const deleteReactedSay = await sandbox.nextMessage("sayResult")
        assert.equal(deleteReactedSay.ok, true)
        const deletedReactedMsg = (deleteReactedSay.replies as { id: string }[])[0]!
        assert.ok((deleteReactedSay.deletedIds as string[]).includes(deletedReactedMsg.id))
        assert.equal(Object.hasOwn(deleteReactedSay.reactions as Record<string, unknown>, deletedReactedMsg.id), false)

        // Armed fault stays armed after a non-command message and reaction, and clears once consumed
        sandbox.send({ type: "fault", requestId: reqSeq++, fault: "403" })
        assert.equal((await sandbox.nextMessage("faultResult")).ok, true)
        sandbox.send({ type: "say", requestId: reqSeq++, content: "plain chat without prefix" })
        const nonCommandSay = await sandbox.nextMessage("sayResult")
        assert.equal(nonCommandSay.ok, true)
        assert.equal(nonCommandSay.armedFault, "403")
        sandbox.send({
            type: "react",
            requestId: reqSeq++,
            messageId: seedMsg.id,
            channelId: seedMsg.channelId,
            emoji: "✨",
            action: "add",
            persona: "member",
        })
        const nonTriggerReact = await sandbox.nextMessage("reactResult")
        assert.equal(nonTriggerReact.ok, true)
        assert.equal(nonTriggerReact.armedFault, "403")
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!ping" })
        const consumedFaultSay = await sandbox.nextMessage("sayResult")
        assert.equal(consumedFaultSay.ok, true)
        assert.equal(consumedFaultSay.armedFault, null)
        assert.equal((consumedFaultSay.replies as unknown[]).length, 0)

        // Request index tracking keeps finding new #requestId entries past the 80-request telemetry window
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!burst" })
        const burstSay = await sandbox.nextMessage("sayResult")
        assert.equal(burstSay.ok, true)
        const burstReqs = (burstSay.telemetry as { requests: { index: number; requestId?: number; method: string }[] })
            .requests
        assert.equal(burstReqs.length, 80)
        const beforeLastReqIndex = burstReqs.at(-1)!.index
        assert.ok(beforeLastReqIndex >= 82, `Expected monotonic request index >= 82, got ${beforeLastReqIndex}`)

        sandbox.send({ type: "say", requestId: reqSeq++, content: "!ping" })
        const postBurstSay = await sandbox.nextMessage("sayResult")
        assert.equal(postBurstSay.ok, true)
        const postBurstReqs = (
            postBurstSay.telemetry as { requests: { index: number; requestId?: number; method: string }[] }
        ).requests
        assert.equal(postBurstReqs.length, 80)
        const newAfterBurst = postBurstReqs.filter((req) => req.index > beforeLastReqIndex)
        assert.ok(newAfterBurst.length >= 1, "Expected new requests after 80-request cap using req.index")
        assert.equal(typeof newAfterBurst.at(-1)?.requestId, "number")

        sandbox.send({
            type: "run",
            runId: runSeq++,
            mode: "default",
            code: `console.log("timestamp check")`,
        })
        assert.equal((await sandbox.nextMessage("runResult")).ok, true)
        const stampedConsole = sandbox.messages.find((item) => item.type === "console")
        assert.ok(stampedConsole)
        assert.equal(typeof (stampedConsole.entry as { at?: unknown }).at, "number")
        assert.ok(Number.isFinite((stampedConsole.entry as { at: number }).at))
    } finally {
        await sandbox.close()
    }
})

test("toRunnableBot converts Default and Effect defineBot configs and leaves standalone scripts intact", () => {
    const defaultPreset = playgroundPresets.find((preset) => preset.id === "commands")!
    const runnableDefault = toRunnableBot(defaultPreset.code, "default")
    assert.match(runnableDefault, /import \{[^}]*\brunBot\b[^}]*\} from "@neontechspace\/fluxerly"/)
    assert.match(runnableDefault, /const bot = defineBot\(/)
    assert.match(runnableDefault, /await runBot\(\{\s*\.\.\.bot,\s*token: process\.env\.FLUXER_BOT_TOKEN,\s*\}\)/)
    assert.doesNotMatch(runnableDefault, /export default defineBot/)

    const effectPreset = playgroundPresets.find((preset) => preset.id === "effect")!
    const runnableEffect = toRunnableBot(effectPreset.code, "effect")
    assert.match(runnableEffect, /import \{[^}]*\brunBot\b[^}]*\} from "@neontechspace\/fluxerly\/effect"/)
    assert.match(runnableEffect, /const bot = defineBot\(/)
    assert.match(
        runnableEffect,
        /await Effect\.runPromiseExit\(\s*runBot\(\{\s*\.\.\.bot,\s*token: process\.env\.FLUXER_BOT_TOKEN,\s*processSignals: true,\s*\}\),\s*\)/,
    )

    // Aliased Effect import does not bind local `Effect`, so export adds `Effect` alongside the alias
    const aliasedEffect = `import { Effect as E } from "effect"\nimport { defineBot } from "@neontechspace/fluxerly/effect"\nexport default defineBot({ commands: { prefix: "!", commands: { ping: { execute: ({ reply }) => E.asVoid(reply("Pong!")) } } } })\n`
    const runnableAliased = toRunnableBot(aliasedEffect, "effect")
    assert.match(runnableAliased, /import \{ Effect, Effect as E \} from "effect"/)
    assert.match(runnableAliased, /await Effect\.runPromiseExit\(/)

    // Namespace import from effect/Effect already binds local `Effect`
    const nsEffect = `import * as Effect from "effect/Effect"\nimport { defineBot } from "@neontechspace/fluxerly/effect"\nexport default defineBot({ commands: { prefix: "!", commands: { ping: { execute: ({ reply }) => Effect.asVoid(reply("Pong!")) } } } })\n`
    const runnableNs = toRunnableBot(nsEffect, "effect")
    assert.doesNotMatch(runnableNs, /import \{ Effect \} from "effect"/)
    assert.match(runnableNs, /await Effect\.runPromiseExit\(/)

    const plainObject = `export default {\n    commands: { prefix: "!", commands: {} },\n}\n`
    const runnablePlain = toRunnableBot(plainObject, "default")
    assert.match(runnablePlain, /import \{ runBot \} from "@neontechspace\/fluxerly"/)
    assert.match(runnablePlain, /const bot = \{/)
    assert.match(runnablePlain, /await runBot\(/)

    const alreadyRunnable = `import { runBot } from "@neontechspace/fluxerly"\nawait runBot({ token: process.env.FLUXER_BOT_TOKEN })\n`
    assert.equal(toRunnableBot(alreadyRunnable, "default"), alreadyRunnable)

    const testScript = `import { createTestBot } from "@neontechspace/fluxerly/testing"\nconst bot = createTestBot({})\n`
    assert.equal(toRunnableBot(testScript, "default"), testScript)

    // User code that already declares `bot` (or `fluxerlyBot`) receives a fresh unused binding instead of duplicate const
    const existingBot = `import { defineBot } from "@neontechspace/fluxerly"\nconst bot = { name: "helper" }\nexport default defineBot({ commands: { prefix: "!", commands: { ping: { execute: ({ reply }) => reply(bot.name) } } } })\n`
    const runnableExistingBot = toRunnableBot(existingBot, "default")
    assert.match(runnableExistingBot, /const bot = \{ name: "helper" \}/)
    assert.match(runnableExistingBot, /const fluxerlyBot = defineBot\(/)
    assert.match(
        runnableExistingBot,
        /await runBot\(\{\s*\.\.\.fluxerlyBot,\s*token: process\.env\.FLUXER_BOT_TOKEN,\s*\}\)/,
    )

    const existingBoth = `import { defineBot } from "@neontechspace/fluxerly"\nconst bot = 1\nconst fluxerlyBot = 2\nexport default defineBot({ commands: { prefix: "!", commands: {} } })\n`
    const runnableExistingBoth = toRunnableBot(existingBoth, "default")
    assert.match(runnableExistingBoth, /const fluxerlyBot2 = defineBot\(/)
    assert.match(runnableExistingBoth, /\.\.\.fluxerlyBot2,/)
})

test("built playground and homepage markup keep valid ARIA roles, labels and focusable regions", () => {
    const playgroundPath = new URL("../dist/playground/index.html", import.meta.url)
    assert.ok(existsSync(playgroundPath), "Build the site first: the check reads dist/playground/index.html")
    const pgHtml = readFileSync(playgroundPath, "utf8")

    const pgButtons = [...pgHtml.matchAll(/<button\b[^>]*>/g)].map((match) => match[0])
    const pgDivs = [...pgHtml.matchAll(/<div\b[^>]*>/g)].map((match) => match[0])
    const pgSpans = [...pgHtml.matchAll(/<span\b[^>]*>/g)].map((match) => match[0])

    // Preset buttons expose pressed state
    const presetButtons = pgButtons.filter((tag) => hasClass(tag, "pg-preset-btn"))
    assert.equal(presetButtons.length, playgroundPresets.length)
    for (const button of presetButtons) assert.match(attrValue(button, "aria-pressed") ?? "", /^(?:true|false)$/)
    assert.equal(presetButtons.filter((button) => attrValue(button, "aria-pressed") === "true").length, 1)

    // Share button accessible name includes its visible text and a polite status region is mounted
    const shareMatch = /<button\b[^>]*\bclass="[^"]*\bpg-btn-share\b[^"]*"[^>]*>([\s\S]*?)<\/button>/.exec(pgHtml)
    assert.ok(shareMatch, "Expected Share button in dist/playground/index.html")
    const shareAria = attrValue(shareMatch[0], "aria-label")
    const shareVisible = shareMatch[1]!.replace(/<[^>]+>/g, "").trim()
    assert.ok(shareVisible.length > 0, "Expected non-empty visible label on Share button")
    assert.ok(
        !shareAria || shareAria.toLowerCase().includes(shareVisible.toLowerCase()),
        `Share aria-label must include "${shareVisible}": ${shareMatch[0]}`,
    )
    const statusRegion = pgSpans.find(
        (tag) =>
            hasClass(tag, "sr-only") && attrValue(tag, "role") === "status" && attrValue(tag, "aria-live") === "polite",
    )
    assert.ok(statusRegion, "Expected polite sr-only status region in dist/playground/index.html")

    // Quick messages row carries a named group role
    const quickRow = pgDivs.find((tag) => hasClass(tag, "pg-quick-row"))
    assert.ok(quickRow, "Expected .pg-quick-row in dist/playground/index.html")
    assert.equal(attrValue(quickRow, "role"), "group")
    assert.ok(
        (attrValue(quickRow, "aria-label") ?? "").trim().length > 0,
        "Expected non-empty aria-label on .pg-quick-row",
    )

    // Scrollable chat log and inspector tabpanels are keyboard-focusable with accessible names
    const chatLog = pgDivs.find((tag) => hasClass(tag, "pg-chat-log"))
    assert.ok(chatLog, "Expected .pg-chat-log in dist/playground/index.html")
    assert.equal(attrValue(chatLog, "role"), "region")
    assert.ok(
        (attrValue(chatLog, "aria-label") ?? "").trim().length > 0,
        "Expected non-empty aria-label on .pg-chat-log",
    )
    assert.equal(attrValue(chatLog, "tabindex"), "0")

    const inspectorPanels = pgDivs.filter((tag) => hasClass(tag, "pg-inspector-body"))
    assert.equal(inspectorPanels.length, 3, `Expected 3 inspector tabpanels, got ${inspectorPanels.length}`)
    for (const panelName of ["panel-logs", "panel-rest", "panel-gateway"]) {
        const panel = inspectorPanels.find((tag) => (attrValue(tag, "id") ?? "").endsWith(`-${panelName}`))
        assert.ok(panel, `Expected .pg-inspector-body for ${panelName}`)
        assert.equal(attrValue(panel, "role"), "tabpanel")
        assert.equal(attrValue(panel, "tabindex"), "0")
    }

    // Homepage AlreadyThere log entries use a named group container instead of aria-label on generic <p> elements
    const homePath = new URL("../dist/index.html", import.meta.url)
    assert.ok(existsSync(homePath), "Build the site first: the check reads dist/index.html")
    const homeHtml = readFileSync(homePath, "utf8")
    const homeLogParagraphs = [...homeHtml.matchAll(/<p\b[^>]*>/g)]
        .map((match) => match[0])
        .filter((tag) => hasClass(tag, "log"))
    for (const paragraph of homeLogParagraphs) {
        assert.equal(
            attrValue(paragraph, "aria-label"),
            undefined,
            "AlreadyThere log element must not put aria-label on <p>",
        )
    }
    const homeLogDivs = [...homeHtml.matchAll(/<div\b[^>]*>/g)]
        .map((match) => match[0])
        .filter((tag) => hasClass(tag, "log"))
    assert.ok(homeLogDivs.length > 0, "Expected .log container elements in dist/index.html")
    for (const logDiv of homeLogDivs) {
        assert.equal(attrValue(logDiv, "role"), "group")
        assert.ok(
            (attrValue(logDiv, "aria-label") ?? "").trim().length > 0,
            "Expected non-empty aria-label on .log group",
        )
    }
})

function bundlePlaygroundCjs(): Promise<string> {
    return bundleIslandCjs(join(webRoot, "src/islands/Playground.tsx"), {
        external: ["./CodeEditor", "./ts-client"],
    })
}

interface PlaygroundHarnessOptions {
    readonly fetch?: (
        url: string,
        init?: unknown,
    ) => Promise<{ ok: boolean; status?: number; text: () => Promise<string> }>
}

function mountPlaygroundHarness(
    cjsSource: string,
    props: { stableVersion?: string; nightlyVersion?: string } = {},
    options: PlaygroundHarnessOptions = {},
) {
    const hooks = createReactHooksHarness({ id: "pg-test" })
    const narrowListeners = new Set<() => void>()
    const narrowMedia = {
        matches: true,
        addEventListener: (event: string, listener: () => void) => {
            if (event === "change") narrowListeners.add(listener)
        },
        removeEventListener: (event: string, listener: () => void) => {
            if (event === "change") narrowListeners.delete(listener)
        },
    }
    const windowListeners = new Map<string, Set<(event: unknown) => void>>()
    const postedToSandbox: Record<string, unknown>[] = []
    const fetchedUrls: string[] = []
    const sandboxWindow = {
        postMessage(message: Record<string, unknown>) {
            postedToSandbox.push(message)
        },
    }
    const timers = new Map<number, { readonly callback: () => void; readonly delay: number }>()
    let timerId = 1
    const mockWindow = {
        location: { hash: "", origin: "https://fluxerly.dev", pathname: "/playground" },
        history: { replaceState() {} },
        localStorage: { getItem: () => null, setItem() {} },
        matchMedia: (query: string) =>
            query === "(max-width: 1080px)"
                ? narrowMedia
                : { matches: false, addEventListener() {}, removeEventListener() {} },
        addEventListener: (event: string, listener: (event: unknown) => void) => {
            let set = windowListeners.get(event)
            if (!set) {
                set = new Set()
                windowListeners.set(event, set)
            }
            set.add(listener)
        },
        removeEventListener: (event: string, listener: (event: unknown) => void) => {
            windowListeners.get(event)?.delete(listener)
        },
        dispatchEvent() {
            return true
        },
        setTimeout: (callback: () => void, delay = 0) => {
            const id = timerId++
            timers.set(id, { callback, delay })
            return id
        },
        clearTimeout: (id: number) => {
            timers.delete(id)
        },
    }
    const mockDocument = {
        documentElement: {
            dataset: {} as Record<string, string | undefined>,
            hasAttribute: () => false,
            toggleAttribute: () => false,
        },
        activeElement: null,
        addEventListener() {},
        removeEventListener() {},
    }

    const mockFetch = (url: string, init?: unknown) => {
        fetchedUrls.push(url)
        if (options.fetch) return options.fetch(url, init)
        return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(`// mock runtime ${url}`) })
    }

    const mod = loadIslandModule<{ default: (p: { stableVersion?: string; nightlyVersion?: string }) => unknown }>(
        cjsSource,
        {
            resolveFrom: import.meta.url,
            mocks: {
                react: hooks.react,
                "./CodeEditor": { default: () => null },
                "./ts-client": {
                    playgroundTsClient: {
                        subscribeStatus: () => () => {},
                        setChannel: () => Promise.resolve(),
                    },
                },
            },
            globals: {
                window: mockWindow,
                document: mockDocument,
                navigator: { platform: "Linux", userAgent: "Node" },
                CustomEvent,
                fetch: mockFetch,
            },
        },
    )

    const Playground = mod.default
    let tree: unknown

    const attachIframeRef = (rendered: unknown) => {
        const iframe = findElement(rendered, (el) => el.type === "iframe" && el.props?.className === "pg-sandbox-frame")
        const iframeRef = (iframe?.props?.ref ?? iframe?.ref) as { current: unknown } | undefined
        if (iframeRef && typeof iframeRef === "object" && !iframeRef.current) {
            iframeRef.current = { contentWindow: sandboxWindow }
        }
    }

    const settle = async () => {
        tree = await hooks.settle(() => Playground(props), attachIframeRef)
        return tree
    }

    const emitSandboxMessage = async (data: Record<string, unknown>) => {
        for (const listener of Array.from(windowListeners.get("message") ?? [])) {
            listener({ source: sandboxWindow, data })
        }
        return settle()
    }

    const setNarrow = async (matches: boolean) => {
        narrowMedia.matches = matches
        for (const listener of Array.from(narrowListeners)) listener()
        return settle()
    }

    const fireTimers = async (delay?: number) => {
        for (const [id, entry] of Array.from(timers)) {
            if (delay !== undefined && entry.delay !== delay) continue
            timers.delete(id)
            entry.callback()
        }
        return settle()
    }

    return {
        settle,
        emitSandboxMessage,
        setNarrow,
        fireTimers,
        postedToSandbox,
        fetchedUrls,
        getTree: () => tree,
        unmount: hooks.unmount,
    }
}

test("Playground updates reactions on reaction-only, error and 403 turns, reconciles narrow tabs on resize, and clears armed fault on channel switch", async () => {
    const harness = mountPlaygroundHarness(await bundlePlaygroundCjs(), {
        stableVersion: "0.1.0",
        nightlyVersion: "0.1.0-nightly.1",
    })
    try {
        await harness.settle()

        // Boot sandbox and complete initial run
        await harness.emitSandboxMessage({ type: "booted", bootMs: 12, sdkVersion: "0.1.0" })
        const initialRun = harness.postedToSandbox.find((msg) => msg.type === "run")
        assert.ok(initialRun && typeof initialRun.runId === "number")
        const emptyTel = { logs: [], requests: [], gateway: [], counters: { rateLimitWaits: 0, resumes: 0 } }
        await harness.emitSandboxMessage({
            type: "runResult",
            runId: initialRun.runId,
            ok: true,
            compileMs: 1,
            runMs: 2,
            interactive: true,
            botName: "fluxerly-bot",
            telemetry: emptyTel,
        })

        const getChat = () => {
            const chatList = findElement(
                harness.getTree(),
                (el) => typeof el.type === "function" && Array.isArray(el.props?.chat),
            )
            assert.ok(chatList, "Expected PlaygroundChatList element with chat prop")
            return {
                chat: chatList.props!.chat as {
                    kind: string
                    messageId?: string
                    text: string
                    reactions?: { emoji: string; count: number; byBot: boolean; byUser: boolean; actors?: string[] }[]
                }[],
                onToggleReaction: chatList.props!.onToggleReaction as (item: unknown, reaction: unknown) => void,
            }
        }

        const sendMessage = async (text: string) => {
            const input = findElement(
                harness.getTree(),
                (el) => el.type === "input" && el.props?.className === "pg-input",
            )
            assert.ok(input, "Expected .pg-input")
            ;(input.props!.onChange as (event: { target: { value: string } }) => void)({ target: { value: text } })
            await harness.settle()
            const form = findElement(
                harness.getTree(),
                (el) => el.type === "form" && el.props?.className === "pg-composer",
            )
            assert.ok(form, "Expected .pg-composer form")
            ;(form.props!.onSubmit as (event: { preventDefault(): void }) => void)({ preventDefault() {} })
            await harness.settle()
            const say = [...harness.postedToSandbox].reverse().find((msg) => msg.type === "say")
            assert.ok(say && typeof say.requestId === "number")
            return say.requestId
        }

        // 1. Seed a bot message with a reaction, then clear it via a reaction-only say turn
        const seedReqId = await sendMessage("!seed")
        const seedRequests = [
            {
                index: 1,
                method: "POST",
                path: "/channels/c1/messages",
                matched: true,
                faultInjected: false,
                status: 200,
                requestId: 10,
            },
            {
                index: 2,
                method: "PUT",
                path: "/channels/c1/messages/m1/reactions/%F0%9F%91%8D/@me",
                matched: true,
                faultInjected: false,
                status: 204,
                requestId: 11,
            },
        ]
        await harness.emitSandboxMessage({
            type: "sayResult",
            requestId: seedReqId,
            ok: true,
            durationMs: 4,
            replies: [
                {
                    id: "m1",
                    channelId: "c1",
                    author: "fluxerly-bot",
                    content: "React here",
                    embeds: [],
                    reactions: [{ emoji: "👍", count: 1, byBot: true, byUser: false, actors: [] }],
                },
            ],
            edits: [],
            deletedIds: [],
            reactions: { m1: [{ emoji: "👍", count: 1, byBot: true, byUser: false, actors: [] }] },
            armedFault: null,
            telemetry: { ...emptyTel, requests: seedRequests },
        })
        assert.equal(getChat().chat.find((item) => item.messageId === "m1")?.reactions?.length, 1)
        const systemCountBeforeReactionOnly = getChat().chat.filter((item) => item.kind === "system").length

        const wipeReqId = await sendMessage("!wipe")
        const wipeRequests = [
            ...seedRequests,
            {
                index: 3,
                method: "DELETE",
                path: "/channels/c1/messages/m1/reactions",
                matched: true,
                faultInjected: false,
                status: 204,
                requestId: 12,
            },
        ]
        await harness.emitSandboxMessage({
            type: "sayResult",
            requestId: wipeReqId,
            ok: true,
            durationMs: 3,
            replies: [],
            edits: [],
            deletedIds: [],
            reactions: { m1: [] },
            armedFault: null,
            telemetry: { ...emptyTel, requests: wipeRequests },
        })
        assert.deepEqual(getChat().chat.find((item) => item.messageId === "m1")?.reactions, [])
        assert.equal(
            getChat().chat.filter((item) => item.kind === "system").length,
            systemCountBeforeReactionOnly,
            "Reaction-only say turn must not append a system message",
        )

        // Reaction-only addReaction turn updates existing message reactions without appending a system message
        const starReqId = await sendMessage("!star")
        const starRequests = [
            ...wipeRequests,
            {
                index: 4,
                method: "PUT",
                path: "/channels/c1/messages/m1/reactions/%E2%AD%90/@me",
                matched: true,
                faultInjected: false,
                status: 204,
                requestId: 13,
            },
        ]
        await harness.emitSandboxMessage({
            type: "sayResult",
            requestId: starReqId,
            ok: true,
            durationMs: 3,
            replies: [],
            edits: [],
            deletedIds: [],
            reactions: { m1: [{ emoji: "⭐", count: 1, byBot: true, byUser: false, actors: [] }] },
            armedFault: null,
            telemetry: { ...emptyTel, requests: starRequests },
        })
        assert.equal(getChat().chat.find((item) => item.messageId === "m1")?.reactions?.[0]?.emoji, "⭐")
        assert.equal(
            getChat().chat.filter((item) => item.kind === "system").length,
            systemCountBeforeReactionOnly,
            "Reaction-only addReaction turn must not append a system message",
        )

        // Armed 403 sayResult still applies reaction updates alongside the 403 error message
        const fault403Btn = findElements(
            harness.getTree(),
            (el) => el.type === "button" && el.props?.className === "pg-fault-btn",
        ).find((btn) => btn.props?.children === "403")
        assert.ok(fault403Btn, "Expected 403 fault button")
        ;(fault403Btn.props!.onClick as () => void)()
        await harness.settle()
        const fault403Msg = [...harness.postedToSandbox].reverse().find((msg) => msg.type === "fault")
        assert.ok(fault403Msg && typeof fault403Msg.requestId === "number")
        await harness.emitSandboxMessage({
            type: "faultResult",
            requestId: fault403Msg.requestId,
            ok: true,
            fault: "403",
            note: "Armed HTTP 403",
            telemetry: { ...emptyTel, requests: starRequests },
        })
        assert.ok(findElement(harness.getTree(), (el) => el.props?.className === "pg-armed-banner"))

        const faultedSayId = await sendMessage("!reactAndFail")
        const faultedRequests = [
            ...starRequests,
            {
                index: 5,
                method: "PUT",
                path: "/channels/c1/messages/m1/reactions/%F0%9F%94%A5/@me",
                matched: true,
                faultInjected: false,
                status: 204,
                requestId: 14,
            },
            {
                index: 6,
                method: "POST",
                path: "/channels/c1/messages",
                matched: true,
                faultInjected: true,
                status: 403,
                requestId: 15,
            },
        ]
        await harness.emitSandboxMessage({
            type: "sayResult",
            requestId: faultedSayId,
            ok: true,
            durationMs: 5,
            replies: [],
            edits: [],
            deletedIds: [],
            reactions: { m1: [{ emoji: "🔥", count: 1, byBot: true, byUser: false, actors: [] }] },
            armedFault: null,
            telemetry: { ...emptyTel, requests: faultedRequests },
        })
        assert.equal(getChat().chat.find((item) => item.messageId === "m1")?.reactions?.[0]?.emoji, "🔥")
        assert.ok(getChat().chat.some((item) => item.kind === "error" && item.text.includes("HTTP 403")))

        // Failed sayResult (!data.ok) and failed reactResult (!data.ok) both apply data.reactions
        const errSayId = await sendMessage("!boom")
        await harness.emitSandboxMessage({
            type: "sayResult",
            requestId: errSayId,
            ok: false,
            durationMs: 2,
            replies: [],
            reactions: { m1: [] },
            armedFault: null,
            telemetry: { ...emptyTel, requests: faultedRequests },
            error: { name: "Error", message: "Handler crashed" },
        })
        assert.deepEqual(getChat().chat.find((item) => item.messageId === "m1")?.reactions, [])
        assert.ok(getChat().chat.some((item) => item.kind === "error" && item.text === "Handler crashed"))

        const currentM1 = getChat().chat.find((item) => item.messageId === "m1")!
        getChat().onToggleReaction(currentM1, { emoji: "🎉", count: 1, byBot: false, byUser: false, actors: [] })
        await harness.settle()
        const reactMsg = [...harness.postedToSandbox].reverse().find((msg) => msg.type === "react")
        assert.ok(reactMsg && typeof reactMsg.requestId === "number")
        await harness.emitSandboxMessage({
            type: "reactResult",
            requestId: reactMsg.requestId,
            ok: false,
            durationMs: 2,
            replies: [],
            edits: [],
            deletedIds: [],
            reactions: { m1: [{ emoji: "🎉", count: 1, byBot: false, byUser: true, actors: ["owner"] }] },
            armedFault: null,
            telemetry: { ...emptyTel, requests: faultedRequests },
            error: { name: "Error", message: "Reaction handler failed" },
        })
        assert.equal(getChat().chat.find((item) => item.messageId === "m1")?.reactions?.[0]?.emoji, "🎉")
        assert.ok(getChat().chat.some((item) => item.kind === "error" && item.text === "Reaction handler failed"))

        // 2. Resizing across 1080px reconciles mobilePane and rightTab so active tab stays visible and focusable
        const getMobileButtons = () =>
            findElements(harness.getTree(), (el) => el.type === "button" && el.props?.className === "pg-mobile-seg")
        const getTab = (suffix: string) =>
            findElement(
                harness.getTree(),
                (el) => el.type === "button" && el.props?.role === "tab" && el.props?.id === `pg-test-tab-${suffix}`,
            )!
        const getMobilePane = () =>
            findElement(harness.getTree(), (el) => el.props?.className === "pg-split")?.props?.["data-mobile-pane"]

        // Narrow -> select Channel -> resize wide -> select Logs -> resize narrow: must reconcile to inspector
        ;(getMobileButtons()[1]!.props!.onClick as () => void)()
        await harness.settle()
        assert.equal(getMobilePane(), "channel")
        await harness.setNarrow(false)
        ;(getTab("logs").props!.onClick as () => void)()
        await harness.settle()
        await harness.setNarrow(true)
        assert.equal(getMobilePane(), "inspector")
        assert.equal(getTab("logs").props?.["aria-selected"], true)
        assert.equal(getTab("logs").props?.tabIndex, 0)

        // Reverse: narrow Inspector -> resize wide -> select Channel -> resize narrow: must reconcile to channel
        await harness.setNarrow(false)
        ;(getTab("channel").props!.onClick as () => void)()
        await harness.settle()
        await harness.setNarrow(true)
        assert.equal(getMobilePane(), "channel")
        assert.equal(getTab("channel").props?.["aria-selected"], true)
        assert.equal(getTab("channel").props?.tabIndex, 0)

        // Code pane remains selected across resize even if desktop tab changes
        ;(getMobileButtons()[0]!.props!.onClick as () => void)()
        await harness.settle()
        assert.equal(getMobilePane(), "code")
        await harness.setNarrow(false)
        ;(getTab("rest").props!.onClick as () => void)()
        await harness.settle()
        await harness.setNarrow(true)
        assert.equal(getMobilePane(), "code")

        // 3. Switching SDK release channel clears any stale armedFault banner immediately
        ;(getTab("channel").props!.onClick as () => void)()
        await harness.settle()
        const fault429Btn = findElements(
            harness.getTree(),
            (el) => el.type === "button" && el.props?.className === "pg-fault-btn",
        ).find((btn) => Array.isArray(btn.props?.children) && (btn.props!.children as unknown[]).includes("429"))
        assert.ok(fault429Btn, "Expected 429 fault button")
        ;(fault429Btn.props!.onClick as () => void)()
        await harness.settle()
        const fault429Msg = [...harness.postedToSandbox].reverse().find((msg) => msg.type === "fault")
        assert.ok(fault429Msg && typeof fault429Msg.requestId === "number")
        await harness.emitSandboxMessage({
            type: "faultResult",
            requestId: fault429Msg.requestId,
            ok: true,
            fault: "429",
            note: "Armed HTTP 429",
            telemetry: { ...emptyTel, requests: faultedRequests },
        })
        assert.ok(findElement(harness.getTree(), (el) => el.props?.className === "pg-armed-banner"))

        const nightlyBtn = findElements(
            harness.getTree(),
            (el) => el.type === "button" && el.props?.className === "pg-channel-btn",
        )[1]
        assert.ok(nightlyBtn, "Expected Nightly channel button")
        ;(nightlyBtn.props!.onClick as () => void)()
        await harness.settle()
        assert.equal(
            findElement(harness.getTree(), (el) => el.props?.className === "pg-armed-banner"),
            undefined,
            "Switching SDK release channel must clear the armedFault banner",
        )
    } finally {
        harness.unmount()
    }
})

test("Playground Reset after a failed Nightly runtime load retries Nightly instead of remounting Stable", async () => {
    let nightlyAttempts = 0
    const harness = mountPlaygroundHarness(
        await bundlePlaygroundCjs(),
        { stableVersion: "0.1.0", nightlyVersion: "0.1.0-nightly.1" },
        {
            fetch: (url) => {
                if (url === "/playground/runtime.js") {
                    return Promise.resolve({
                        ok: true,
                        status: 200,
                        text: () => Promise.resolve("// stable-runtime-marker"),
                    })
                }
                if (url === "/playground/runtime-nightly.js") {
                    nightlyAttempts += 1
                    if (nightlyAttempts === 1) {
                        return Promise.resolve({ ok: false, status: 503, text: () => Promise.resolve("") })
                    }
                    return Promise.resolve({
                        ok: true,
                        status: 200,
                        text: () => Promise.resolve("// nightly-runtime-marker"),
                    })
                }
                return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve("") })
            },
        },
    )
    try {
        await harness.settle()
        const stableFrame = findElement(
            harness.getTree(),
            (el) => el.type === "iframe" && el.props?.className === "pg-sandbox-frame",
        )
        assert.ok(stableFrame, "Expected initial Stable sandbox iframe")
        assert.ok(String(stableFrame.props?.srcDoc).includes("// stable-runtime-marker"))
        assert.deepEqual(harness.fetchedUrls, ["/playground/runtime.js"])

        // Switch to Nightly while its first runtime fetch fails: previous Stable iframe must unmount
        const nightlyBtn = findElements(
            harness.getTree(),
            (el) => el.type === "button" && el.props?.className === "pg-channel-btn",
        )[1]
        assert.ok(nightlyBtn, "Expected Nightly channel button")
        ;(nightlyBtn.props!.onClick as () => void)()
        await harness.settle()

        assert.deepEqual(harness.fetchedUrls, ["/playground/runtime.js", "/playground/runtime-nightly.js"])
        const statusPill = findElement(harness.getTree(), (el) => el.props?.className === "pg-status-pill")
        assert.equal(statusPill?.props?.["data-tone"], "error")
        assert.equal(
            findElement(harness.getTree(), (el) => el.type === "iframe" && el.props?.className === "pg-sandbox-frame"),
            undefined,
            "Failed Nightly load must clear the prior Stable iframeSrcDoc",
        )

        // Clicking Reset must retry fetching Nightly rather than remounting Stable
        const resetBtn = findElement(
            harness.getTree(),
            (el) =>
                el.type === "button" &&
                typeof el.props?.className === "string" &&
                el.props.className.includes("pg-btn-reset"),
        )
        assert.ok(resetBtn, "Expected Reset button")
        ;(resetBtn.props!.onClick as () => void)()
        await harness.settle()

        assert.deepEqual(harness.fetchedUrls, [
            "/playground/runtime.js",
            "/playground/runtime-nightly.js",
            "/playground/runtime-nightly.js",
        ])
        const nightlyFrame = findElement(
            harness.getTree(),
            (el) => el.type === "iframe" && el.props?.className === "pg-sandbox-frame",
        )
        assert.ok(nightlyFrame, "Expected Nightly sandbox iframe after Reset retry succeeds")
        assert.ok(
            String(nightlyFrame.props?.srcDoc).includes("// nightly-runtime-marker"),
            "Reset after failed Nightly load must mount the retried Nightly runtime",
        )
        assert.equal(
            String(nightlyFrame.props?.srcDoc).includes("// stable-runtime-marker"),
            false,
            "Reset after failed Nightly load must not remount the prior Stable runtime",
        )
    } finally {
        harness.unmount()
    }
})

test("Playground ignores stale sayResult and reactResult from a previous channel without mutating chat or re-arming faults", async () => {
    const harness = mountPlaygroundHarness(await bundlePlaygroundCjs(), {
        stableVersion: "0.1.0",
        nightlyVersion: "0.1.0-nightly.1",
    })
    const emptyTel = { logs: [], requests: [], gateway: [], counters: { rateLimitWaits: 0, resumes: 0 } }
    try {
        await harness.settle()

        const bootAndConnect = async (sdkVersion: string) => {
            await harness.emitSandboxMessage({ type: "booted", bootMs: 10, sdkVersion })
            const latestRun = [...harness.postedToSandbox].reverse().find((msg) => msg.type === "run")
            assert.ok(latestRun && typeof latestRun.runId === "number")
            await harness.emitSandboxMessage({
                type: "runResult",
                runId: latestRun.runId,
                ok: true,
                compileMs: 1,
                runMs: 2,
                interactive: true,
                botName: "fluxerly-bot",
                telemetry: emptyTel,
            })
        }

        const getChatState = () => {
            const chatList = findElement(
                harness.getTree(),
                (el) => typeof el.type === "function" && Array.isArray(el.props?.chat),
            )
            assert.ok(chatList, "Expected PlaygroundChatList element")
            return {
                chat: chatList.props!.chat as {
                    kind: string
                    messageId?: string
                    text: string
                    reactions?: { emoji: string; count: number; byBot: boolean; byUser: boolean; actors?: string[] }[]
                }[],
                sending: chatList.props!.sending as boolean,
                onToggleReaction: chatList.props!.onToggleReaction as (item: unknown, reaction: unknown) => void,
            }
        }

        const sendMessage = async (text: string) => {
            const input = findElement(
                harness.getTree(),
                (el) => el.type === "input" && el.props?.className === "pg-input",
            )
            assert.ok(input, "Expected .pg-input")
            ;(input.props!.onChange as (event: { target: { value: string } }) => void)({ target: { value: text } })
            await harness.settle()
            const form = findElement(
                harness.getTree(),
                (el) => el.type === "form" && el.props?.className === "pg-composer",
            )
            assert.ok(form, "Expected .pg-composer form")
            ;(form.props!.onSubmit as (event: { preventDefault(): void }) => void)({ preventDefault() {} })
            await harness.settle()
            const say = [...harness.postedToSandbox].reverse().find((msg) => msg.type === "say")
            assert.ok(say && typeof say.requestId === "number")
            return say.requestId
        }

        const clickChannel = async (index: 0 | 1) => {
            const button = findElements(
                harness.getTree(),
                (el) => el.type === "button" && el.props?.className === "pg-channel-btn",
            )[index]
            assert.ok(button, `Expected channel button ${index}`)
            ;(button.props!.onClick as () => void)()
            await harness.settle()
        }

        // 1. Start an in-flight say on Stable, switch to Nightly before sayResult arrives, then emit the stale sayResult
        await bootAndConnect("0.1.0")
        const staleSayId = await sendMessage("!slow")
        assert.equal(getChatState().sending, true)

        await clickChannel(1)
        assert.equal(getChatState().sending, false, "Channel switch must reset sending state immediately")
        const chatAfterSaySwitch = structuredClone(getChatState().chat)

        await harness.emitSandboxMessage({
            type: "sayResult",
            requestId: staleSayId,
            ok: true,
            durationMs: 15,
            replies: [
                {
                    id: "stale-say-msg",
                    channelId: "c1",
                    author: "fluxerly-bot",
                    content: "Stale Stable reply",
                    embeds: [],
                },
            ],
            edits: [],
            deletedIds: [],
            reactions: {},
            armedFault: "403",
            telemetry: emptyTel,
        })
        assert.deepEqual(
            structuredClone(getChatState().chat),
            chatAfterSaySwitch,
            "Stale sayResult from prior channel must not mutate chat",
        )
        assert.equal(
            findElement(harness.getTree(), (el) => el.props?.className === "pg-armed-banner"),
            undefined,
            "Stale sayResult from prior channel must not re-arm armedFault",
        )

        // 2. Boot Nightly, verify multi-reply turns keep each reply's own REST requestId, then test stale reactResult
        await bootAndConnect("0.1.0-nightly.1")
        const seedId = await sendMessage("!seed")
        await harness.emitSandboxMessage({
            type: "sayResult",
            requestId: seedId,
            ok: true,
            durationMs: 4,
            replies: [
                {
                    id: "m-nightly",
                    channelId: "c1",
                    requestId: 11,
                    author: "fluxerly-bot",
                    content: "Nightly message",
                    embeds: [],
                    reactions: [{ emoji: "👍", count: 1, byBot: true, byUser: false, actors: [] }],
                },
                {
                    id: "m-nightly-2",
                    channelId: "c1",
                    requestId: 12,
                    author: "fluxerly-bot",
                    content: "Second Nightly message",
                    embeds: [],
                },
            ],
            edits: [],
            deletedIds: [],
            reactions: { "m-nightly": [{ emoji: "👍", count: 1, byBot: true, byUser: false, actors: [] }] },
            armedFault: null,
            telemetry: {
                ...emptyTel,
                requests: [
                    {
                        index: 1,
                        method: "POST",
                        path: "/channels/c1/messages",
                        matched: true,
                        faultInjected: false,
                        status: 200,
                        requestId: 11,
                    },
                    {
                        index: 2,
                        method: "POST",
                        path: "/channels/c1/messages",
                        matched: true,
                        faultInjected: false,
                        status: 200,
                        requestId: 12,
                    },
                ],
            },
        })
        const seededMsg = getChatState().chat.find((item) => item.messageId === "m-nightly")
        const secondSeededMsg = getChatState().chat.find((item) => item.messageId === "m-nightly-2")
        assert.ok(seededMsg, "Expected seeded Nightly bot message")
        assert.equal((seededMsg as { requestId?: number }).requestId, 11, "First reply must link to REST request #11")
        assert.equal(
            (secondSeededMsg as { requestId?: number } | undefined)?.requestId,
            12,
            "Second reply must link to REST request #12",
        )

        getChatState().onToggleReaction(seededMsg, { emoji: "👍", count: 1, byBot: true, byUser: false, actors: [] })
        await harness.settle()
        const staleReact = [...harness.postedToSandbox].reverse().find((msg) => msg.type === "react")
        assert.ok(staleReact && typeof staleReact.requestId === "number")
        assert.equal(getChatState().sending, true)

        await clickChannel(0)
        assert.equal(
            getChatState().sending,
            false,
            "Channel switch must reset sending state after an in-flight reaction",
        )
        const chatAfterReactSwitch = structuredClone(getChatState().chat)

        await harness.emitSandboxMessage({
            type: "reactResult",
            requestId: staleReact.requestId,
            ok: true,
            durationMs: 9,
            replies: [
                {
                    id: "stale-react-msg",
                    channelId: "c1",
                    author: "fluxerly-bot",
                    content: "Stale Nightly react reply",
                    embeds: [],
                },
            ],
            edits: [{ id: "m-nightly", content: "Mutated by stale react" }],
            deletedIds: [],
            reactions: { "m-nightly": [{ emoji: "🔥", count: 2, byBot: true, byUser: true, actors: ["owner"] }] },
            armedFault: "429",
            telemetry: emptyTel,
        })
        assert.deepEqual(
            structuredClone(getChatState().chat),
            chatAfterReactSwitch,
            "Stale reactResult from prior channel must not mutate chat",
        )
        assert.equal(
            findElement(harness.getTree(), (el) => el.props?.className === "pg-armed-banner"),
            undefined,
            "Stale reactResult from prior channel must not re-arm armedFault",
        )
    } finally {
        harness.unmount()
    }
})

test("Playground clears sandboxTimedOut and runError on channel switch so Run stays disabled while iframeSrcDoc is null", async () => {
    let resolveNightly: ((value: { ok: boolean; status?: number; text: () => Promise<string> }) => void) | undefined
    const harness = mountPlaygroundHarness(
        await bundlePlaygroundCjs(),
        { stableVersion: "0.1.0", nightlyVersion: "0.1.0-nightly.1" },
        {
            fetch: (url) => {
                if (url === "/playground/runtime.js") {
                    return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve("// stable-runtime") })
                }
                if (url === "/playground/runtime-nightly.js") {
                    return new Promise((resolve) => {
                        resolveNightly = resolve
                    })
                }
                return Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve("") })
            },
        },
    )
    try {
        await harness.settle()
        await harness.emitSandboxMessage({ type: "booted", bootMs: 10, sdkVersion: "0.1.0" })

        // Trigger the 8 s run watchdog timeout on Stable
        await harness.fireTimers(8_000)

        const runBtnAfterTimeout = findElement(
            harness.getTree(),
            (el) =>
                el.type === "button" &&
                typeof el.props?.className === "string" &&
                el.props.className.includes("pg-btn-primary"),
        )
        assert.ok(runBtnAfterTimeout, "Expected Run button")
        assert.equal(
            runBtnAfterTimeout.props?.disabled,
            false,
            "Run button should allow restarting a timed-out sandbox",
        )
        assert.ok(
            findElement(harness.getTree(), (el) => el.props?.className === "pg-error-drawer"),
            "Expected TimeoutError drawer after run timeout",
        )

        // Switch to Nightly while its runtime fetch is still pending (iframeSrcDoc === null)
        const nightlyBtn = findElements(
            harness.getTree(),
            (el) => el.type === "button" && el.props?.className === "pg-channel-btn",
        )[1]
        assert.ok(nightlyBtn, "Expected Nightly channel button")
        ;(nightlyBtn.props!.onClick as () => void)()
        await harness.settle()

        assert.equal(
            findElement(harness.getTree(), (el) => el.type === "iframe" && el.props?.className === "pg-sandbox-frame"),
            undefined,
            "Iframe must unmount while loading Nightly runtime",
        )
        const runBtnWhileLoading = findElement(
            harness.getTree(),
            (el) =>
                el.type === "button" &&
                typeof el.props?.className === "string" &&
                el.props.className.includes("pg-btn-primary"),
        )
        assert.equal(
            runBtnWhileLoading?.props?.disabled,
            true,
            "Run button must be disabled while Nightly runtime is loading and iframeSrcDoc is null",
        )
        assert.equal(
            findElement(harness.getTree(), (el) => el.props?.className === "pg-error-drawer"),
            undefined,
            "Stale TimeoutError drawer must clear when switching channels",
        )
        const loadingPill = findElement(harness.getTree(), (el) => el.props?.className === "pg-status-pill")
        assert.equal(loadingPill?.props?.["data-tone"], "busy")
        const versionBadgeWhileLoading = findElement(harness.getTree(), (el) => el.props?.className === "pg-sdk-tag")
        assert.equal(
            [versionBadgeWhileLoading?.props?.children].flat().join(""),
            "v0.1.0-nightly.1",
            "Version badge must reflect the target Nightly channel immediately while loading",
        )

        // Even if Nightly runtime load fails, Run must remain disabled while iframeSrcDoc is null
        assert.ok(resolveNightly, "Expected pending Nightly runtime fetch")
        resolveNightly({ ok: false, status: 503, text: () => Promise.resolve("") })
        await harness.settle()

        const runBtnOnBootError = findElement(
            harness.getTree(),
            (el) =>
                el.type === "button" &&
                typeof el.props?.className === "string" &&
                el.props.className.includes("pg-btn-primary"),
        )
        assert.equal(
            runBtnOnBootError?.props?.disabled,
            true,
            "Run button must stay disabled when channel runtime load fails and iframeSrcDoc is null",
        )
    } finally {
        harness.unmount()
    }
})
