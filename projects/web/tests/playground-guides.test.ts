// Verifies every playground-tagged snippet across content/guides/*.md:
// 1. Encodes cleanly into valid Stable and Nightly share URLs under the 64 KiB cap
// 2. Strips fence metadata cleanly in authoredGuides() and guideAsMarkdown()
// 3. Compiles and runs inside the real browser playground-runtime VM with zero errors
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { test } from "node:test"
import vm from "node:vm"
import { authoredGuides } from "../scripts/docs/guide-files.mjs"
import {
    encodePlaygroundShareSync,
    extractPlaygroundSnippets,
    guideAsMarkdown,
    playgroundDocsChannel,
} from "../scripts/docs/remark-guides.mjs"
import { bundlePlaygroundRuntime } from "../scripts/playground-runtime.mjs"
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

function probeCommandFor(code: string): string | null {
    if (/\bping\s*:/.test(code) || /content\s*!==\s*["']!ping["']/.test(code)) return "!ping"
    if (/\bgreet\s*:/.test(code)) return '!greet "Ada Lovelace"'
    if (/\bschedule\s*:/.test(code)) return "!schedule"
    if (/\bhelp\s*:/.test(code)) return "!help"
    if (/\bpurge\s*:/.test(code)) return "!purge 5"
    return null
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
            if (isNodeTest) {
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
            const probe = probeCommandFor(snippet.code)
            if (probe) {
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
