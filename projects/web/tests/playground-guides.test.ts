// Verifies every playground-tagged snippet across content/guides/*.md:
// 1. Encodes cleanly into valid Stable and Nightly share URLs under the 64 KiB cap
// 2. Strips fence metadata cleanly in authoredGuides() and guideAsMarkdown()
// 3. Compiles and runs inside the real browser playground-runtime VM with zero errors
// 4. Downloads as runnable Node tests against the local SDK
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "node:test"
import vm from "node:vm"
import { authoredGuides } from "../scripts/docs/guide-files.mjs"
import {
    encodePlaygroundShareSync,
    extractPlaygroundSnippets,
    guideAsMarkdown,
    javascriptTwin,
    playgroundDocsChannel,
} from "../scripts/docs/remark-guides.mjs"
import { bundlePlaygroundRuntime } from "../scripts/playground-runtime.mjs"
import { getPreset, playgroundPresets } from "../src/islands/playground-presets.ts"
import { playgroundPrompts } from "../src/lib/playground-commands.ts"
import { createStarterProjectFiles } from "../src/lib/playground-export.ts"
import { decodeShareState, encodeShareState } from "../src/lib/playground-share.ts"

const webRoot = resolve(import.meta.dirname, "..")
const guidesDir = join(webRoot, "content/guides")
const examplesDir = resolve(webRoot, "../sdk/examples")

interface ExtractedGuideSnippet {
    readonly guide: string
    readonly lang: string
    readonly mode: "default" | "effect"
    readonly code: string
    readonly line: number
    readonly file?: string
}

function collectAllTaggedGuideSnippets(): readonly ExtractedGuideSnippet[] {
    const files = readdirSync(guidesDir)
        .filter((name) => name.endsWith(".md"))
        .sort()
    const collected: ExtractedGuideSnippet[] = []
    for (const file of files) {
        const slug = file.slice(0, -3)
        const source = readFileSync(join(guidesDir, file), "utf8")
        for (const snippet of extractPlaygroundSnippets(source, { examplesDirectory: examplesDir })) {
            const mode: "default" | "effect" = snippet.mode === "effect" ? "effect" : "default"
            collected.push({
                guide: slug,
                lang: snippet.lang,
                mode,
                code: String(snippet.code),
                line: snippet.line,
                ...(snippet.file ? { file: snippet.file } : {}),
            })
        }
    }
    return collected
}

async function startSandboxVm() {
    const bundle = await bundlePlaygroundRuntime({ minify: false })
    const listeners: ((event: { data: unknown }) => void)[] = []
    const messages: Record<string, unknown>[] = []
    let wake: (() => void) | undefined

    const nextMessage = (type: string, timeoutMs = 10_000): Promise<Record<string, unknown>> =>
        new Promise((resolvePromise, reject) => {
            const timer = setTimeout(() => {
                wake = undefined
                reject(new Error(`Timed out waiting for "${type}" (seen: ${messages.map((m) => String(m.type)).join(", ")})`))
            }, timeoutMs)
            const poll = () => {
                const index = messages.findIndex((item) => item.type === type)
                if (index >= 0) {
                    clearTimeout(timer)
                    wake = undefined
                    resolvePromise(messages.splice(index, 1)[0]!)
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
    await nextMessage("booted")
    const send = (message: Record<string, unknown>) => {
        for (const listener of listeners) listener({ data: message })
    }
    const close = async () => {
        send({ type: "dispose" })
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 40))
        for (const ch of channels) {
            ch.port1.close()
            ch.port2.close()
        }
    }
    return { send, nextMessage, messages, close }
}

test("playground guide snippets encode cleanly for Stable and Nightly and strip meta in Markdown exports", async () => {
    const snippets = collectAllTaggedGuideSnippets()
    assert.ok(snippets.length >= 15, `Expected tagged runnable guide snippets, found ${snippets.length}`)

    const coveredGuides = new Set(snippets.map((item) => item.guide))
    for (const required of ["quick-start", "commands", "reliability", "testing", "effect-first-bot", "small-bot", "messages"]) {
        assert.ok(coveredGuides.has(required), `Expected at least one playground-tagged snippet in ${required}.md`)
    }

    assert.equal(playgroundDocsChannel({ PUBLIC_DOCS_BASE: "/docs/" }), "stable")
    assert.equal(playgroundDocsChannel({ PUBLIC_DOCS_BASE: "/docs/nightly/" }), "nightly")
    assert.equal(playgroundDocsChannel({ PUBLIC_DOCS_BASE: "/docs/", DOCS_VERSION: "1003.1.1-nightly.20261125.111" }), "nightly")
    assert.equal(playgroundDocsChannel({ PUBLIC_DOCS_BASE: "/docs/1003.1.0/", DOCS_VERSION: "1003.1.0" }), "stable")

    for (const snippet of snippets) {
        const preset = snippet.mode === "effect" ? "effect" : "commands"
        for (const sdkChannel of ["stable", "nightly"] as const) {
            const asyncToken = await encodeShareState({ preset, mode: snippet.mode, sdkChannel, code: snippet.code })
            const syncToken = encodePlaygroundShareSync({ preset, mode: snippet.mode, sdkChannel, code: snippet.code })
            assert.ok(asyncToken, `${snippet.guide}:${snippet.line} exceeded async share limit`)
            assert.ok(syncToken, `${snippet.guide}:${snippet.line} exceeded sync share limit`)

            const decodedAsync = await decodeShareState(asyncToken)
            const decodedSync = await decodeShareState(syncToken)
            assert.deepEqual(decodedAsync, { preset, mode: snippet.mode, sdkChannel, code: snippet.code })
            assert.deepEqual(decodedSync, { preset, mode: snippet.mode, sdkChannel, code: snippet.code })
        }
    }

    // authoredGuides() (consumed by SDK package-check.js) and guideAsMarkdown() (consumed by AI docs) must strip playground tags
    const authored = await authoredGuides()
    for (const guide of authored) {
        assert.doesNotMatch(guide.content, /^```(?:js|ts|javascript|typescript)[ \t]+playground/im, `authoredGuides() leaked playground meta in ${guide.slug}`)
    }
    for (const guide of coveredGuides) {
        const raw = readFileSync(join(guidesDir, `${guide}.md`), "utf8")
        const markdown = guideAsMarkdown(raw)
        assert.doesNotMatch(markdown, /^```(?:js|ts|javascript|typescript)[ \t]+playground/im, `guideAsMarkdown() leaked playground meta in ${guide}`)
    }
})

test("every playground-tagged guide snippet compiles and runs cleanly inside the real browser sandbox VM", async () => {
    const snippets = collectAllTaggedGuideSnippets()
    const sandbox = await startSandboxVm()
    try {
        let runSeq = 1
        let reqSeq = 1
        for (const snippet of snippets) {
            sandbox.messages.length = 0
            const runId = runSeq++
            sandbox.send({ type: "run", runId, mode: snippet.mode, code: snippet.code })
            const runResult = await sandbox.nextMessage("runResult")
            assert.equal(
                runResult.ok,
                true,
                `Guide snippet ${snippet.guide}:${snippet.line} (${snippet.mode}) failed in Playground runtime: ${JSON.stringify(runResult.error)}`,
            )

            const isNodeTest = /from\s+["']node:test["']/.test(snippet.code)
            const preset = getPreset(snippet.mode === "effect" ? "effect" : "commands")
            const { quickMessages, quickPrompts } = playgroundPrompts(snippet.code, preset)
            if (isNodeTest) {
                assert.deepEqual(quickMessages, [])
                const passLogs = sandbox.messages
                    .filter((item) => item.type === "console" && item.runId === runId)
                    .map((item) => String((item.entry as { text?: string })?.text ?? ""))
                    .filter((text) => text.startsWith("PASS "))
                assert.ok(passLogs.length >= 1, `Testing snippet ${snippet.guide}:${snippet.line} ran zero node:test cases`)
                continue
            }

            assert.equal(
                runResult.interactive,
                true,
                `Bot snippet ${snippet.guide}:${snippet.line} did not connect an interactive test bot`,
            )
            assert.ok(quickMessages.length > 0, `Missing quick messages for ${snippet.guide}:${snippet.line}`)
            assert.deepEqual(quickPrompts.map(({ message }) => message), quickMessages)
            for (const probe of quickMessages) {
                sandbox.send({ type: "say", requestId: reqSeq++, content: probe })
                const sayResult = await sandbox.nextMessage("sayResult")
                assert.equal(
                    sayResult.ok,
                    true,
                    `Guide snippet ${snippet.guide}:${snippet.line} failed on say("${probe}"): ${JSON.stringify(sayResult.error)}`,
                )
                const replies = sayResult.replies as readonly { content: string; embeds: readonly unknown[] }[]
                assert.ok(
                    replies.length >= 1,
                    `Guide snippet ${snippet.guide}:${snippet.line} sent no reply to "${probe}"`,
                )
            }
        }
    } finally {
        await sandbox.close()
    }
})

// Share the installed SDK across isolated project folders. One Node process keeps imports cheap across both languages
function runDownloads(projects: Map<string, Record<string, string>>, expectedFailures = 0) {
    const root = mkdtempSync(join(tmpdir(), "fluxerly-guide-downloads-"))
    try {
        mkdirSync(join(root, "node_modules/@neontechspace"), { recursive: true })
        symlinkSync(resolve(webRoot, "../sdk"), join(root, "node_modules/@neontechspace/fluxerly"), "junction")
        symlinkSync(resolve(webRoot, "../sdk/node_modules/effect"), join(root, "node_modules/effect"), "junction")
        for (const [name, files] of projects) {
            const folder = join(root, name)
            mkdirSync(folder)
            for (const [file, contents] of Object.entries(files)) writeFileSync(join(folder, file), contents)
        }
        const { NODE_TEST_CONTEXT: _context, FLUXER_BOT_TOKEN: _token, ...env } = process.env
        const result = spawnSync(process.execPath, [
            "--import", new URL("../../scripts/no-fluxer-network.mjs", import.meta.url).href,
            "--test", "--test-isolation=none", "--test-timeout=30000", "--test-force-exit", "--test-reporter=tap",
        ], { cwd: root, env, encoding: "utf8", timeout: 60_000 })
        if (result.error) throw result.error
        const output = result.stdout + result.stderr
        assert.equal(result.status, expectedFailures ? 1 : 0, output)
        assert.ok(Number(/^# tests (\d+)/m.exec(output)?.[1]) >= projects.size, output)
        assert.equal(Number(/^# fail (\d+)/m.exec(output)?.[1]), expectedFailures, output)
    } finally {
        rmSync(root, { force: true, recursive: true })
    }
}

test("guide ZIPs run the authored tests or exercise the exported bot in JavaScript and TypeScript", () => {
    const downloads = new Map<string, Record<string, string>>()
    const changed = new Map<string, Record<string, string>>()
    for (const snippet of collectAllTaggedGuideSnippets()) {
        for (const ext of ["js", "ts"]) {
            const code = ext === "js" ? javascriptTwin(snippet.code) : snippet.code
            assert.ok(code)
            const filename = `bot.${ext}`
            const name = `${snippet.guide}-${snippet.line}-${ext}`
            const files = createStarterProjectFiles({ code, mode: snippet.mode, filename })
            downloads.set(name, files)
            const testFile = files[`bot.test.${ext}`]
            assert.ok(testFile, name)
            const scripts = JSON.parse(files["package.json"]!).scripts
            assert.ok(scripts.test, name)
            if (/from\s+["']node:test["']/.test(code)) {
                assert.equal(files[filename], undefined, name)
                assert.equal(testFile.trim(), code.trim(), name)
                assert.equal(scripts.start, undefined)
                continue
            }
            const bot = files[filename]
            assert.ok(bot, name)
            // Change the bot after export, keeping its tests untouched. A reply with the wrong data must fail
            const changeBot = (field: string, broken: string) => {
                assert.notEqual(broken, bot, name)
                changed.set(`${name}-${field}`, { ...files, [filename]: broken })
            }
            if (/\bschedule\s*:/.test(code)) {
                changeBot("title", bot.replace(".title(", '.title("Changed " + '))
                changeBot("description", bot.replace(".description(", '.description("Changed " + '))
            } else if (/\bpoll\s*:/.test(code)) {
                changeBot("question", bot.replace(/question:\s*/, 'question: "Changed " + '))
                changeBot("answer", bot.replace(/text:\s*/, 'text: "Changed " + '))
            } else if (/\bgreet\s*:/.test(code)) {
                changeBot("greeting", bot.replace("${values.name}", "${values.name} changed"))
            } else {
                changeBot("handlers", "export const bot = {}")
            }
        }
    }
    for (const preset of playgroundPresets) downloads.set(preset.id, createStarterProjectFiles(preset))
    runDownloads(downloads)
    runDownloads(changed, changed.size)
})

test("the slowmode example checks both accounts and reads back an uncertain edit without repeating it", () => {
    const snippet = collectAllTaggedGuideSnippets().find(
        ({ guide, code }) =>
            guide === "guilds-and-permissions" &&
            playgroundPrompts(code, getPreset("commands")).quickMessages.includes("!slowmode 10"),
    )
    assert.ok(snippet)
    const files = createStarterProjectFiles({ ...snippet, filename: "bot.ts" })
    files["slowmode.test.ts"] = `import assert from "node:assert/strict"
import { test } from "node:test"
import { createTestBot, createTestWorld } from "@neontechspace/fluxerly/testing"
import { bot } from "./bot.ts"

test("the sender and the bot both need ManageChannels", async () => {
    for (const [persona, world] of [["member", true], ["owner", createTestWorld({ botPermissions: 0n })]] as const) {
        await using client = createTestBot({ ...bot, world })
        await client.ready()
        const denied = await client.say("!slowmode 10", { persona })
        assert.deepEqual(client.failures(), [])
        assert.equal(denied.length, 1)
        assert.ok(!client.requests().some((request) => request.method === "PATCH"))
    }
})

test("the owner sets and clears slowmode on the current channel", async () => {
    await using client = createTestBot({ ...bot, world: true })
    await client.ready()
    for (const seconds of [10, 0]) {
        const turn = await client.turn("!slowmode " + seconds, { persona: "owner" })
        assert.deepEqual(client.failures(), [])
        assert.deepEqual(turn.channelEdits, [
            { action: "edit", channelId: turn.message.channel_id, body: { rate_limit_per_user: seconds } },
        ])
    }
})

test("a lost response confirms the change only when the channel matches", async () => {
    for (const seconds of [10, 0]) {
        await using client = createTestBot({ ...bot, world: true })
        await client.ready()
        const edits = client.rest.respond("PATCH /channels/:id", () => {
            client.rest.respond("GET /channels/:id", { body: client.fixtures.channel({ rate_limit_per_user: seconds }) })
            throw new Error("Lost response")
        })
        const replies = await client.say("!slowmode 10", { persona: "owner" })
        assert.equal(client.failures().length, seconds === 10 ? 0 : 1)
        assert.equal(edits.requests().length, 1)
        assert.equal(replies.length, seconds === 10 ? 1 : 0)
    }
})
`
    runDownloads(new Map([["slowmode", files]]))
})

test("downloaded conversations use each persona and check every reply in order on one bot", () => {
    const downloads = new Map<string, Record<string, string>>()
    const changed = new Map<string, Record<string, string>>()
    for (const mode of ["default", "effect"] as const) {
        const code = `import { defineBot } from "@neontechspace/fluxerly${mode === "effect" ? "/effect" : ""}"

let turns = 0
export default defineBot({
    commands: {
        prefix: "!",
        commands: {
            who: {
                execute: ({ message, reply }) => reply({
                    content: message.author.username,
                    embeds: [{ title: "Turn " + ++turns, description: "Recorded" }],
                }),
            },
        },
    },
})`
        const scenario = [
            { persona: "member", content: "!who", replies: [{ content: "member", embeds: [{ title: "Turn 1", description: "Recorded" }] }] },
            { persona: "owner", content: 'ignored " ` ${expression}', replies: [] },
            { persona: "moderator", content: "!who", replies: [{ content: "moderator", embeds: [{ title: "Turn 2", description: "Recorded" }] }] },
        ]
        for (const filename of ["bot.js", "bot.ts"]) {
            const name = `${mode}-${filename}`
            const files = createStarterProjectFiles({ code, mode, scenario, filename })
            downloads.set(name, files)
            changed.set(`${name}-embed`, { ...files, [filename]: files[filename]!.replace('"Recorded"', '"Changed"') })
            changed.set(`${name}-author`, { ...files, [filename]: files[filename]!.replace("message.author.username", '"owner"') })
            const otherChannel = files[filename]!.replace("({ message, reply }) => reply({", '({ message, client }) => client.messages.send("20", {')
            assert.notEqual(otherChannel, files[filename])
            changed.set(name + "-channel", { ...files, [filename]: otherChannel })
        }
    }
    runDownloads(downloads)
    runDownloads(changed, changed.size)
})
