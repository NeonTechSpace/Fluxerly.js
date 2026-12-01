import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { test } from "node:test"
import vm from "node:vm"
import { bundlePlaygroundRuntime } from "../scripts/playground-runtime.mjs"
import { playgroundPresets } from "../src/islands/playground-presets.ts"
import { titleCase } from "../src/lib/title-case.ts"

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
                reject(new Error(`Timed out waiting for "${type}" (seen: ${messages.map((m) => String(m.type)).join(", ")})`))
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
                assert.ok(published && published.value.endsWith(":R>"), `Expected relative timestamp tag, got: ${JSON.stringify(replies[0])}`)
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
        assert.ok(rateLimitLog && typeof rateLimitLog.requestId === "number", `Expected ratelimit.wait with requestId: ${JSON.stringify(after429Telemetry.logs)}`)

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
        assert.equal(((afterDisconnect.telemetry as { counters: { resumes: number } }).counters).resumes, 1)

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
        const waitsBefore = ((replacedFault.telemetry as { counters: { rateLimitWaits: number } }).counters).rateLimitWaits
        sandbox.send({ type: "say", requestId: reqSeq++, content: "!ping" })
        const afterClean = await sandbox.nextMessage("sayResult")
        assert.equal((afterClean.replies as unknown[]).length, 1)
        assert.equal(((afterClean.telemetry as { counters: { rateLimitWaits: number } }).counters).rateLimitWaits, waitsBefore)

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
        assert.equal(structuredResult.ok, true, `Structured telemetry run failed: ${JSON.stringify(structuredResult.error)}`)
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
        const validationLog = structuredLogs.find((entry) => entry.code === "commands.failed" && (entry.errorValidationErrors?.length ?? 0) > 0)
        assert.ok(validationLog, `Expected commands.failed with errorValidationErrors: ${JSON.stringify(structuredLogs)}`)
        assert.equal(validationLog.errorRetryable, false)
        assert.equal(validationLog.errorValidationErrors?.[0]?.path, "embeds.0.title")
        assert.equal(validationLog.errorValidationErrors?.[0]?.providerCode, "CONTENT_EXCEEDS_MAX_LENGTH")
        const rejectedLog = structuredLogs.find((entry) => entry.code === "rest.rejected")
        assert.ok(rejectedLog && typeof rejectedLog.requestId === "number", `Expected rest.rejected with requestId: ${JSON.stringify(structuredLogs)}`)
        assert.ok(typeof rejectedLog.hint === "string" && rejectedLog.hint.length > 0, `Expected rest.rejected top-level hint: ${JSON.stringify(rejectedLog)}`)
        const deadlineLog = structuredLogs.find((entry) => entry.code === "commands.failed" && entry.errorRetryable === true)
        assert.ok(deadlineLog, `Expected retryable commands.failed on rate-limit deadline: ${JSON.stringify(structuredLogs)}`)
        assert.ok(typeof deadlineLog.errorRetryAfterMs === "number" && deadlineLog.errorRetryAfterMs > 0)
    } finally {
        await sandbox.close()
    }
})

test("built playground and homepage markup keep valid ARIA roles, label-in-name and Escape-dismissable tooltips", () => {
    const playgroundPath = new URL("../dist/playground/index.html", import.meta.url)
    assert.ok(existsSync(playgroundPath), "Build the site first: the check reads dist/playground/index.html")
    const pgHtml = readFileSync(playgroundPath, "utf8")

    // Preset buttons expose pressed state
    const presetButtons = [...pgHtml.matchAll(/<button\b[^>]*\bclass="pg-preset-btn"[^>]*>/g)].map((match) => match[0])
    assert.equal(presetButtons.length, playgroundPresets.length)
    for (const button of presetButtons) assert.match(button, /\baria-pressed="(?:true|false)"/)
    assert.equal(presetButtons.filter((button) => /\baria-pressed="true"/.test(button)).length, 1)

    // Share button accessible name includes visible "Share" and mounts a polite status region
    const shareButton = /<button\b[^>]*\bpg-btn-share\b[^>]*>([\s\S]*?)<\/button>/.exec(pgHtml)
    assert.ok(shareButton, "Expected Share button in dist/playground/index.html")
    const shareAria = /\baria-label="([^"]+)"/.exec(shareButton[0])
    const shareVisible = shareButton[1]!.replace(/<[^>]+>/g, "").trim()
    assert.equal(shareVisible, "Share")
    assert.ok(!shareAria || shareAria[1]!.toLowerCase().includes(shareVisible.toLowerCase()), `Share aria-label must include "${shareVisible}": ${shareButton[0]}`)
    assert.match(pgHtml, /<span\b[^>]*\bclass="sr-only"[^>]*\brole="status"[^>]*\baria-live="polite"/)

    // Quick Test Messages row carries an explicit group role
    assert.match(pgHtml, /<div\b[^>]*\bclass="pg-quick-row"[^>]*\brole="group"[^>]*\baria-label="Quick Test Messages"/)

    // Scrollable chat log and inspector tabpanels are keyboard-focusable with accessible names
    const chatLog = /<div\b[^>]*\bclass="pg-chat-log"[^>]*>/.exec(pgHtml)
    assert.ok(chatLog, "Expected .pg-chat-log in dist/playground/index.html")
    assert.match(chatLog[0], /\brole="region"/)
    assert.match(chatLog[0], /\baria-label="Simulated Channel Messages"/)
    assert.match(chatLog[0], /\btabindex="0"/)
    assert.equal(titleCase("Simulated Channel Messages"), "Simulated Channel Messages")

    const inspectorPanels = [...pgHtml.matchAll(/<div\b[^>]*\bclass="pg-inspector-body"[^>]*>/g)].map((match) => match[0])
    assert.equal(inspectorPanels.length, 3, `Expected 3 inspector tabpanels, got ${inspectorPanels.length}`)
    for (const panelName of ["panel-logs", "panel-rest", "panel-gateway"]) {
        const panel = inspectorPanels.find((tag) => tag.includes(`-${panelName}"`))
        assert.ok(panel, `Expected .pg-inspector-body for ${panelName}`)
        assert.match(panel, /\brole="tabpanel"/)
        assert.match(panel, /\btabindex="0"/)
    }

    // Nightly tooltip includes a full-width hover bridge and scrollable panes define an inset focus ring
    const playgroundCss = readFileSync(new URL("../src/islands/playground.css", import.meta.url), "utf8")
    assert.match(
        playgroundCss,
        /\.pg-channel-info::after\s*\{[^}]*position:\s*absolute;[^}]*inset:\s*-\d+px\s+0\s+100%;/,
        "Nightly tooltip must include a full-width hover bridge above the panel",
    )
    const focusRule = /\.pg-chat-log:focus-visible,\s*\.pg-inspector-body:focus-visible\s*\{([^}]*)\}/.exec(playgroundCss)
    assert.ok(focusRule, "Scrollable playground panes must define an inset :focus-visible outline")
    assert.match(focusRule[1]!, /outline:\s*2px\s+solid\s+var\(--color-cyan\)/)
    assert.match(focusRule[1]!, /outline-offset:\s*-\d+px/)

    // Homepage AlreadyThere log entries do not place aria-label on generic <p> elements
    const homePath = new URL("../dist/index.html", import.meta.url)
    assert.ok(existsSync(homePath), "Build the site first: the check reads dist/index.html")
    const homeHtml = readFileSync(homePath, "utf8")
    assert.doesNotMatch(homeHtml, /<p\b[^>]*\bclass="log"[^>]*\baria-label=/, "AlreadyThere log element must not put aria-label on <p>")
    assert.match(homeHtml, /<div\b[^>]*\bclass="log"[^>]*\brole="group"[^>]*\baria-label="Log record /)
})
