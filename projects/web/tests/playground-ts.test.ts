import assert from "node:assert/strict"
import { test } from "node:test"
import vm from "node:vm"
import { promisify } from "node:util"
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib"
import { buildPlaygroundTsAssets } from "../scripts/playground-ts-assets.mjs"
import { selectPlaygroundNightly } from "../scripts/playground-channels.mjs"
import { playgroundPresets } from "../src/islands/playground-presets.ts"
import type { MainToTsWorkerMessage, TsCompletionDetails, TsCompletionItem, TsDiagnostic, TsQuickInfo } from "../src/playground-ts/protocol.ts"

interface WorkerHarness {
    readonly assets: Awaited<ReturnType<typeof buildPlaygroundTsAssets>>
    readonly ready: {
        readonly bootMs: number
        readonly fileCount: number
        readonly hasEffect: boolean
        readonly fileName: string
        readonly version: number
        readonly diagnostics: readonly TsDiagnostic[]
    }
    send(message: MainToTsWorkerMessage): void
    next<T extends Record<string, unknown>>(predicate: (msg: Record<string, unknown>) => boolean, timeoutMs?: number): Promise<T>
    readonly fetchedUrls: string[]
    readonly allMessages: Record<string, unknown>[]
}

interface StartWorkerOptions {
    readonly effectTypesUrl?: string
    readonly fetch?: (url: string) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>
}

let cachedAssets: ReturnType<typeof buildPlaygroundTsAssets> | undefined
let cachedWorkerScript: vm.Script | undefined
let cachedCoreBytes: Uint8Array | undefined
function getPlaygroundTsAssets() {
    cachedAssets ??= buildPlaygroundTsAssets({ minify: true })
    return cachedAssets
}

async function getCompiledPlaygroundTsAssets() {
    const assets = await getPlaygroundTsAssets()
    cachedWorkerScript ??= new vm.Script(assets.workerCode, { filename: assets.workerFile })
    cachedCoreBytes ??= new TextEncoder().encode(assets.coreJson)
    return { assets, workerScript: cachedWorkerScript, coreBytes: cachedCoreBytes }
}

function sliceCoreBuffer(bytes: Uint8Array): ArrayBuffer {
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

async function startTsWorkerVm(
    initialFile: string,
    initialCode: string,
    options: StartWorkerOptions = {},
): Promise<WorkerHarness> {
    const { assets, workerScript, coreBytes } = await getCompiledPlaygroundTsAssets()
    const fetchedUrls: string[] = []
    const listeners: ((event: { data: unknown }) => void)[] = []
    const messages: Record<string, unknown>[] = []
    const allMessages: Record<string, unknown>[] = []
    let wake: (() => void) | undefined

    const next = <T extends Record<string, unknown>>(
        predicate: (msg: Record<string, unknown>) => boolean,
        timeoutMs = 15_000,
    ): Promise<T> =>
        new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                wake = undefined
                reject(
                    new Error(
                        `Timed out waiting for TS worker message (seen: ${messages.map((m) => String(m.type)).join(", ")})`,
                    ),
                )
            }, timeoutMs)
            const poll = () => {
                const index = messages.findIndex(predicate)
                if (index >= 0) {
                    clearTimeout(timer)
                    wake = undefined
                    resolve(messages.splice(index, 1)[0] as T)
                    return true
                }
                return false
            }
            if (!poll()) wake = () => void poll()
        })

    const mockFetch = async (url: string) => {
        fetchedUrls.push(url)
        if (options.fetch) return options.fetch(url)
        if (url === assets.manifest.coreTypesUrl) {
            return { ok: true, status: 200, json: async () => JSON.parse(assets.coreJson) }
        }
        if (url === assets.manifest.effectTypesUrl) {
            return { ok: true, status: 200, json: async () => JSON.parse(assets.effectJson) }
        }
        return { ok: false, status: 404, json: async () => ({}) }
    }

    const context = vm.createContext({
        console,
        performance,
        TextDecoder,
        TextEncoder,
        fetch: mockFetch,
        setTimeout,
        clearTimeout,
        queueMicrotask,
        addEventListener: (event: string, listener: (event: { data: unknown }) => void) => {
            if (event === "message") listeners.push(listener)
        },
        postMessage: (message: Record<string, unknown>) => {
            const cloned = structuredClone(message)
            messages.push(cloned)
            allMessages.push(cloned)
            wake?.()
        },
    })
    context.globalThis = context
    context.self = context

    workerScript.runInContext(context)

    const send = (message: MainToTsWorkerMessage) => {
        for (const listener of listeners) listener({ data: message })
    }

    send({
        type: "init",
        coreTypesUrl: assets.manifest.coreTypesUrl,
        effectTypesUrl: options.effectTypesUrl ?? assets.manifest.effectTypesUrl,
        coreBuffer: sliceCoreBuffer(coreBytes),
        fileName: initialFile,
        code: initialCode,
    })

    const ready = await next<{
        type: "ready"
        bootMs: number
        fileCount: number
        hasEffect: boolean
        fileName: string
        version: number
        diagnostics: TsDiagnostic[]
    }>((msg) => msg.type === "ready" || msg.type === "error")
    assert.equal(ready.type, "ready", `TS worker failed to boot: ${JSON.stringify(ready)}`)
    return { assets, ready, send, next, fetchedUrls, allMessages }
}

test("static TypeScript 6.0 Web Worker provides zero-error presets, member autocomplete, hover docs, squiggles and lazy Effect loading", async () => {
    const first = playgroundPresets[0]!
    const harness = await startTsWorkerVm(first.filename, first.code)

    // Verify wire budgets stay lean, boot returns initial diagnostics and Tier 1 loads zero Effect files on boot
    assert.equal(harness.ready.hasEffect, false, "Non-Effect preset must not eagerly load Effect types")
    assert.deepEqual(harness.ready.diagnostics, [], "Initial preset should return clean diagnostics in ready payload")
    assert.equal(harness.fetchedUrls.length, 0, "Transferred coreBuffer avoids an extra fetch round-trip")
    // Brotli quality 6 matches edge CDN compression and bounds max-quality size strictly without burning 15s on q11
    const brotliOptions = { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 6 } }
    const brotliAsync = promisify(brotliCompress)
    const gzipAsync = promisify(gzip)
    const [workerBr, coreBr, effectBr, coreGz] = await Promise.all([
        brotliAsync(Buffer.from(harness.assets.workerCode), brotliOptions),
        brotliAsync(Buffer.from(harness.assets.coreJson), brotliOptions),
        brotliAsync(Buffer.from(harness.assets.effectJson), brotliOptions),
        gzipAsync(Buffer.from(harness.assets.coreJson)),
    ])
    const workerBrKb = Math.round(workerBr.length / 1024)
    const coreBrKb = Math.round(coreBr.length / 1024)
    const effectBrKb = Math.round(effectBr.length / 1024)
    const coreGzKb = Math.round(coreGz.length / 1024)
    assert.ok(workerBrKb < 950, `Expected TS worker brotli < 950 KB, got ${workerBrKb} KB`)
    assert.ok(coreBrKb < 400, `Expected core types brotli < 400 KB, got ${coreBrKb} KB (gzip ${coreGzKb} KB)`)
    assert.ok(effectBrKb < 650, `Expected compacted Effect types brotli < 650 KB, got ${effectBrKb} KB`)

    let seq = 1
    let version = 2

    // 1. Every non-Effect preset (including Guards & Roles and Confirm & Pages) typechecks cleanly with 0 diagnostics without loading Effect
    const defaultPresets = playgroundPresets.filter((p) => p.mode !== "effect")
    assert.ok(defaultPresets.some((p) => p.id === "guards"), "Expected guards preset")
    assert.ok(defaultPresets.some((p) => p.id === "collectors"), "Expected collectors preset")
    for (const preset of defaultPresets) {
        harness.send({ type: "update", fileName: preset.filename, code: preset.code, version: version++ })
        const diagId = seq++
        harness.send({ type: "diagnostics", id: diagId, fileName: preset.filename, version: version - 1 })
        const res = await harness.next<{ type: "diagnosticsResult"; id: number; diagnostics: TsDiagnostic[] }>(
            (msg) => msg.type === "diagnosticsResult" && msg.id === diagId,
        )
        assert.deepEqual(
            res.diagnostics,
            [],
            `Preset "${preset.id}" had TypeScript diagnostics: ${JSON.stringify(res.diagnostics)}`,
        )
    }
    assert.equal(harness.fetchedUrls.length, 0, "Effect types should still not be fetched for default presets")

    // 2. Real type-aware member completions: builders.embed(). -> title, description, color, field, build
    const embedCode = `import { builders, defineBot } from "@neontechspace/fluxerly"
export default defineBot({
    commands: {
        prefix: "!",
        commands: {
            ping: {
                execute: ({ client, reply }) => {
                    builders.embed().
                    return reply("ok")
                }
            }
        }
    }
})`
    harness.send({ type: "update", fileName: "bot.ts", code: embedCode, version: version++ })
    const embedDotOffset = embedCode.indexOf("builders.embed().") + "builders.embed().".length
    const embedCompleteId = seq++
    const tCompleteStart = performance.now()
    harness.send({
        type: "complete",
        id: embedCompleteId,
        fileName: "bot.ts",
        offset: embedDotOffset,
        triggerCharacter: ".",
        explicit: false,
    })
    const embedRes = await harness.next<{ type: "completeResult"; id: number; items: TsCompletionItem[] }>(
        (msg) => msg.type === "completeResult" && msg.id === embedCompleteId,
    )
    const hotCompleteMs = Math.round(performance.now() - tCompleteStart)
    const embedLabels = new Set(embedRes.items.map((item) => item.label))
    for (const expected of ["title", "description", "color", "field", "footer", "build"]) {
        assert.ok(embedLabels.has(expected), `Expected builders.embed(). to suggest "${expected}"`)
    }
    assert.ok(hotCompleteMs < 500, `Expected hot member completion < 500ms, got ${hotCompleteMs}ms`)

    // 3. Real type-aware client.* member completions and lazy JSDoc completion details
    const clientCode = embedCode.replace("builders.embed().", "client.")
    harness.send({ type: "update", fileName: "bot.ts", code: clientCode, version: version++ })
    const clientDotOffset = clientCode.indexOf("client.") + "client.".length
    const clientCompleteId = seq++
    harness.send({
        type: "complete",
        id: clientCompleteId,
        fileName: "bot.ts",
        offset: clientDotOffset,
        triggerCharacter: ".",
        explicit: false,
    })
    const clientRes = await harness.next<{ type: "completeResult"; id: number; items: TsCompletionItem[] }>(
        (msg) => msg.type === "completeResult" && msg.id === clientCompleteId,
    )
    const clientLabels = new Set(clientRes.items.map((item) => item.label))
    for (const expected of ["messages", "channels", "guilds", "diagnostics", "rest"]) {
        assert.ok(clientLabels.has(expected), `Expected client. to suggest "${expected}"`)
    }

    const detailsId = seq++
    harness.send({
        type: "completionDetails",
        id: detailsId,
        fileName: "bot.ts",
        offset: clientDotOffset,
        name: "diagnostics",
    })
    const detailsRes = await harness.next<{ type: "completionDetailsResult"; id: number; details: TsCompletionDetails | null }>(
        (msg) => msg.type === "completionDetailsResult" && msg.id === detailsId,
    )
    assert.ok(detailsRes.details && detailsRes.details.display.includes("diagnostics"), "Expected completionDetails signature")

    // 4. Real hover quickInfo returns Fluxerly signature and JSDoc
    const hoverOffset = first.code.indexOf("defineBot(") + 2
    harness.send({ type: "update", fileName: first.filename, code: first.code, version: version++ })
    const hoverId = seq++
    harness.send({ type: "hover", id: hoverId, fileName: first.filename, offset: hoverOffset })
    const hoverRes = await harness.next<{ type: "hoverResult"; id: number; info: TsQuickInfo | null }>(
        (msg) => msg.type === "hoverResult" && msg.id === hoverId,
    )
    assert.ok(hoverRes.info && hoverRes.info.display.includes("defineBot"), "Expected hover quickInfo for defineBot")

    // 5. Real import specifier completions list only sandbox-supported modules
    const importCode = `import { } from "@neontechspace/fluxerly"`
    harness.send({ type: "update", fileName: "bot.ts", code: importCode, version: version++ })
    const importId = seq++
    harness.send({
        type: "complete",
        id: importId,
        fileName: "bot.ts",
        offset: importCode.indexOf('"') + 1,
        triggerCharacter: '"',
        explicit: false,
    })
    const importRes = await harness.next<{ type: "completeResult"; id: number; items: TsCompletionItem[] }>(
        (msg) => msg.type === "completeResult" && msg.id === importId,
    )
    assert.ok(importRes.items.some((item) => item.label === "@neontechspace/fluxerly"))
    assert.ok(importRes.items.some((item) => item.label === "@neontechspace/fluxerly/effect"))
    assert.ok(importRes.items.some((item) => item.label === "effect"))
    for (const mod of ["Console", "Data", "DateTime", "Fiber", "Match", "Option", "Queue", "Ref", "Stream"]) {
        assert.ok(
            importRes.items.some((item) => item.label === `effect/${mod}`),
            `Expected import completion for effect/${mod}`,
        )
    }

    // 6. Real red squiggles catch type errors on invalid SDK calls and EOF syntax errors, and non-Effect strings like "effective" stay Tier 1
    const badCode = `import { builders, colors, defineBot } from "@neontechspace/fluxerly"
const note = 'from "effective"'
const badColor = colors.parse({ invalid: true })
const badCard = builders.embed().notARealMethod()
export default defineBot({ commands: { prefix: "!", commands: {} } })
export { note, badColor, badCard }
`
    harness.send({ type: "update", fileName: "bot.ts", code: badCode, version: version++ })
    const badDiagId = seq++
    harness.send({ type: "diagnostics", id: badDiagId, fileName: "bot.ts", version: version - 1 })
    const badRes = await harness.next<{ type: "diagnosticsResult"; id: number; diagnostics: TsDiagnostic[] }>(
        (msg) => msg.type === "diagnosticsResult" && msg.id === badDiagId,
    )
    assert.ok(badRes.diagnostics.length >= 2, `Expected >=2 type errors, got: ${JSON.stringify(badRes.diagnostics)}`)
    assert.ok(badRes.diagnostics.some((d) => d.message.includes("notARealMethod")))
    assert.equal(harness.fetchedUrls.length, 0, 'String containing "effective" must not fetch Effect types')

    // Optional-chain completions preserve TypeScript's replacementSpan so accepting ?.hello replaces the preceding dot
    const optCode = `declare const maybe: { hello(): string } | undefined\nmaybe.`
    harness.send({ type: "update", fileName: "bot.ts", code: optCode, version: version++ })
    const optCompleteId = seq++
    harness.send({
        type: "complete",
        id: optCompleteId,
        fileName: "bot.ts",
        offset: optCode.length,
        triggerCharacter: ".",
        explicit: false,
    })
    const optRes = await harness.next<{ type: "completeResult"; id: number; items: TsCompletionItem[] }>(
        (msg) => msg.type === "completeResult" && msg.id === optCompleteId,
    )
    const helloOpt = optRes.items.find((item) => item.label === "hello")
    assert.ok(helloOpt, "Expected optional-chain completion for hello")
    assert.equal(helloOpt.insertText, "?.hello")
    assert.equal(helloOpt.replaceFrom, optCode.length - 1)
    assert.equal(helloOpt.replaceTo, optCode.length)

    // EOF syntax error produces a valid clamped diagnostic without throwing
    const eofCode = `const x =`
    harness.send({ type: "update", fileName: "bot.ts", code: eofCode, version: version++ })
    const eofDiagId = seq++
    harness.send({ type: "diagnostics", id: eofDiagId, fileName: "bot.ts", version: version - 1 })
    const eofRes = await harness.next<{ type: "diagnosticsResult"; id: number; diagnostics: TsDiagnostic[] }>(
        (msg) => msg.type === "diagnosticsResult" && msg.id === eofDiagId,
    )
    assert.ok(eofRes.diagnostics.length >= 1, "Expected EOF syntax diagnostic for `const x =`")

    // 7. On-demand Tier 2 Effect loading: commented import triggers Tier 2 and Effect 4 preset typechecks cleanly
    const commentedEffect = `import { Effect } from /* comment */ "effect"\nexport const prog = Effect.succeed(1)`
    harness.send({ type: "update", fileName: "bot-effect.ts", code: commentedEffect, version: version++ })
    const effectLoaded = await harness.next<{ type: "effectLoaded"; loadMs: number; fileCount: number }>(
        (msg) => msg.type === "effectLoaded",
    )
    assert.ok(effectLoaded.fileCount > 0)
    assert.deepEqual(harness.fetchedUrls, [harness.assets.manifest.effectTypesUrl])
    const commentedDiagId = seq++
    harness.send({ type: "diagnostics", id: commentedDiagId, fileName: "bot-effect.ts", version: version - 1 })
    const commentedDiagRes = await harness.next<{ type: "diagnosticsResult"; id: number; diagnostics: TsDiagnostic[] }>(
        (msg) => msg.type === "diagnosticsResult" && msg.id === commentedDiagId,
    )
    assert.deepEqual(commentedDiagRes.diagnostics, [])

    const effectPreset = playgroundPresets.find((p) => p.mode === "effect")!
    harness.send({ type: "update", fileName: effectPreset.filename, code: effectPreset.code, version: version++ })

    const effectDiagId = seq++
    harness.send({ type: "diagnostics", id: effectDiagId, fileName: effectPreset.filename, version: version - 1 })
    const effectDiagRes = await harness.next<{ type: "diagnosticsResult"; id: number; diagnostics: TsDiagnostic[] }>(
        (msg) => msg.type === "diagnosticsResult" && msg.id === effectDiagId,
    )
    assert.deepEqual(
        effectDiagRes.diagnostics,
        [],
        `Effect preset had TypeScript diagnostics: ${JSON.stringify(effectDiagRes.diagnostics)}`,
    )

    // Every newly exposed Effect 4 module resolves from both the barrel and subpath imports with zero errors
    const expandedEffect = `import { Console, Data, DateTime, Effect, Fiber, Match, Option, Queue, Ref, Stream } from "effect"
import * as ConsoleSub from "effect/Console"
import * as DataSub from "effect/Data"
import * as DateTimeSub from "effect/DateTime"
import * as FiberSub from "effect/Fiber"
import * as MatchSub from "effect/Match"
import * as OptionSub from "effect/Option"
import * as QueueSub from "effect/Queue"
import * as RefSub from "effect/Ref"
import * as StreamSub from "effect/Stream"

class DemoError extends Data.TaggedError("DemoError")<{ readonly note: string }> {}
const matched = Match.value(Option.some(42)).pipe(
    Match.when({ _tag: "Some" }, ({ value }) => value + 1),
    Match.orElse(() => 0),
)
export const program = Effect.gen(function* () {
    const ref = yield* Ref.make(matched)
    const queue = yield* Queue.bounded<number>(4)
    const now = yield* DateTime.now
    const fiber = yield* Effect.forkChild(Console.log(DateTime.formatIso(now)))
    yield* Fiber.join(fiber)
    const items = yield* Stream.runCollect(Stream.fromIterable([1, 2, 3]))
    return { count: yield* Ref.get(ref), queue, items }
})
export { ConsoleSub, DataSub, DateTimeSub, DemoError, FiberSub, MatchSub, OptionSub, QueueSub, RefSub, StreamSub }
`
    harness.send({ type: "update", fileName: "bot-effect.ts", code: expandedEffect, version: version++ })
    const expandedDiagId = seq++
    harness.send({ type: "diagnostics", id: expandedDiagId, fileName: "bot-effect.ts", version: version - 1 })
    const expandedDiagRes = await harness.next<{ type: "diagnosticsResult"; id: number; diagnostics: TsDiagnostic[] }>(
        (msg) => msg.type === "diagnosticsResult" && msg.id === expandedDiagId,
    )
    assert.deepEqual(
        expandedDiagRes.diagnostics,
        [],
        `Expanded Effect modules had TypeScript diagnostics: ${JSON.stringify(expandedDiagRes.diagnostics)}`,
    )

    // Unsupported Effect module (Schema) produces a clear TS error because sandbox only exposes 17 Effect modules
    const unsupportedEffect = `import { Schema } from "effect"\nexport { Schema }`
    harness.send({ type: "update", fileName: "bot-effect.ts", code: unsupportedEffect, version: version++ })
    const unsupportedId = seq++
    harness.send({ type: "diagnostics", id: unsupportedId, fileName: "bot-effect.ts", version: version - 1 })
    const unsupportedRes = await harness.next<{ type: "diagnosticsResult"; id: number; diagnostics: TsDiagnostic[] }>(
        (msg) => msg.type === "diagnosticsResult" && msg.id === unsupportedId,
    )
    assert.ok(unsupportedRes.diagnostics.some((d) => d.message.includes("Schema")))

    // 8. Reusing the same TS 6.0 worker across a channel switch reloads core types cleanly
    const swappedCore = JSON.parse(harness.assets.coreJson) as { files: Record<string, string> }
    swappedCore.files["/node_modules/@neontechspace/fluxerly/dist/index.d.ts"] += "\nexport declare const nightlyChannelMarker: 1\n"
    const swappedBytes = new TextEncoder().encode(JSON.stringify(swappedCore))
    harness.send({
        type: "switchChannel",
        coreTypesUrl: harness.assets.manifest.coreTypesUrl,
        effectTypesUrl: harness.assets.manifest.effectTypesUrl,
        coreBuffer: swappedBytes.buffer.slice(swappedBytes.byteOffset, swappedBytes.byteOffset + swappedBytes.byteLength),
        fileName: "bot.ts",
        code: `import { nightlyChannelMarker } from "@neontechspace/fluxerly"\nexport const n: 1 = nightlyChannelMarker`,
        version: version++,
    })
    const switchedReady = await harness.next<{ type: "ready"; diagnostics: TsDiagnostic[] }>((msg) => msg.type === "ready")
    assert.deepEqual(switchedReady.diagnostics, [], "Switched channel types should resolve nightly-only exports cleanly")
})

test("switching channel invalidates cached .d.ts files in DocumentRegistry for diagnostics and completions", async () => {
    const probeCode = `import { defineBot, nightlyApi } from "@neontechspace/fluxerly"
export const bot = defineBot({ commands: { prefix: "!", commands: {} } })
export const probe = nightlyApi.nightlyMethod()`
    const dotOffset = probeCode.indexOf("nightlyApi.") + "nightlyApi.".length

    // Boot on Stable while bot.ts actively imports @neontechspace/fluxerly so index.d.ts stays pinned in DocumentRegistry
    const harness = await startTsWorkerVm("bot.ts", probeCode)
    assert.ok(
        harness.ready.diagnostics.some((diag) => diag.message.includes("nightlyApi")),
        `Expected Stable diagnostics to reject nightlyApi: ${JSON.stringify(harness.ready.diagnostics)}`,
    )

    // Switch to Nightly with the same bot.ts code and an updated index.d.ts snapshot
    const nightlyCore = JSON.parse(harness.assets.coreJson) as { files: Record<string, string> }
    nightlyCore.files["/node_modules/@neontechspace/fluxerly/dist/index.d.ts"] +=
        "\nexport declare const nightlyApi: { readonly nightlyMethod: () => number }\n"
    const nightlyBytes = new TextEncoder().encode(JSON.stringify(nightlyCore))
    harness.send({
        type: "switchChannel",
        coreTypesUrl: harness.assets.manifest.coreTypesUrl,
        effectTypesUrl: harness.assets.manifest.effectTypesUrl,
        coreBuffer: nightlyBytes.buffer.slice(nightlyBytes.byteOffset, nightlyBytes.byteOffset + nightlyBytes.byteLength),
        fileName: "bot.ts",
        code: probeCode,
        version: 1,
    })
    const nightlyReady = await harness.next<{ type: "ready"; diagnostics: TsDiagnostic[] }>((msg) => msg.type === "ready")
    assert.deepEqual(
        nightlyReady.diagnostics,
        [],
        `Expected Nightly .d.ts snapshot to clear diagnostics without stale DocumentRegistry cache: ${JSON.stringify(nightlyReady.diagnostics)}`,
    )

    harness.send({
        type: "complete",
        id: 1,
        fileName: "bot.ts",
        offset: dotOffset,
        triggerCharacter: ".",
        explicit: false,
    })
    const nightlyComp = await harness.next<{ type: "completeResult"; id: number; items: TsCompletionItem[] }>(
        (msg) => msg.type === "completeResult" && msg.id === 1,
    )
    assert.ok(
        nightlyComp.items.some((item) => item.label === "nightlyMethod"),
        `Expected Nightly completions to include nightlyMethod: ${JSON.stringify(nightlyComp.items.map((i) => i.label))}`,
    )

    // Switch back to Stable and verify cached Nightly types do not linger
    const { coreBytes: stableCoreBytes } = await getCompiledPlaygroundTsAssets()
    harness.send({
        type: "switchChannel",
        coreTypesUrl: harness.assets.manifest.coreTypesUrl,
        effectTypesUrl: harness.assets.manifest.effectTypesUrl,
        coreBuffer: sliceCoreBuffer(stableCoreBytes),
        fileName: "bot.ts",
        code: probeCode,
        version: 1,
    })
    const stableAgainReady = await harness.next<{ type: "ready"; diagnostics: TsDiagnostic[] }>((msg) => msg.type === "ready")
    assert.ok(
        stableAgainReady.diagnostics.some((diag) => diag.message.includes("nightlyApi")),
        `Expected switching back to Stable to drop Nightly exports: ${JSON.stringify(stableAgainReady.diagnostics)}`,
    )

    harness.send({
        type: "complete",
        id: 2,
        fileName: "bot.ts",
        offset: dotOffset,
        triggerCharacter: ".",
        explicit: false,
    })
    const stableComp = await harness.next<{ type: "completeResult"; id: number; items: TsCompletionItem[] }>(
        (msg) => msg.type === "completeResult" && msg.id === 2,
    )
    assert.equal(
        stableComp.items.some((item) => item.label === "nightlyMethod"),
        false,
        "Stable completions must not retain Nightly-only members",
    )
})

test("stale in-flight Effect type fetches from a prior channel are ignored after switchChannel", async () => {
    const { assets, coreBytes } = await getCompiledPlaygroundTsAssets()
    const stableEffectUrl = "/playground/types-effect-stable.json"
    const nightlyEffectUrl = "/playground/types-effect-nightly.json"
    const stableRejectEffectUrl = "/playground/types-effect-stable-reject.json"

    let resolveStableEffect: ((value: { ok: boolean; status: number; json: () => Promise<unknown> }) => void) | undefined
    let stableFetchStarted: (() => void) | undefined
    const stableFetchPromise = new Promise<void>((resolve) => {
        stableFetchStarted = resolve
    })

    let rejectNightlyEffect: ((reason: Error) => void) | undefined
    let rejectFetchStarted: (() => void) | undefined
    const rejectFetchPromise = new Promise<void>((resolve) => {
        rejectFetchStarted = resolve
    })

    const nonEffectCode = `import { defineBot } from "@neontechspace/fluxerly"\nexport default defineBot({ commands: { prefix: "!", commands: {} } })`
    const effectCode = `import { Effect } from "effect"\nexport const prog = Effect.succeed(1)`

    const harness = await startTsWorkerVm("bot.ts", nonEffectCode, {
        effectTypesUrl: stableEffectUrl,
        fetch: (url) => {
            if (url === stableEffectUrl) {
                stableFetchStarted?.()
                return new Promise((resolve) => {
                    resolveStableEffect = resolve
                })
            }
            if (url === nightlyEffectUrl) {
                return Promise.resolve({ ok: true, status: 200, json: async () => JSON.parse(assets.effectJson) })
            }
            if (url === stableRejectEffectUrl) {
                rejectFetchStarted?.()
                return new Promise((_resolve, reject) => {
                    rejectNightlyEffect = reject
                })
            }
            return Promise.resolve({ ok: false, status: 404, json: async () => ({}) })
        },
    })

    // Trigger an Effect fetch on Stable, then switch to Nightly before Stable's Effect fetch resolves
    harness.send({ type: "update", fileName: "bot-effect.ts", code: effectCode, version: 2 })
    await stableFetchPromise
    assert.ok(resolveStableEffect, "Expected Stable Effect fetch to start")

    harness.send({
        type: "switchChannel",
        coreTypesUrl: assets.manifest.coreTypesUrl,
        effectTypesUrl: nightlyEffectUrl,
        coreBuffer: sliceCoreBuffer(coreBytes),
        fileName: "bot.ts",
        code: nonEffectCode,
        version: 3,
    })

    // Resolve the superseded Stable Effect fetch now so we verify it is ignored and does not emit effectLoaded
    resolveStableEffect({ ok: true, status: 200, json: async () => JSON.parse(assets.effectJson) })

    const nightlyReady = await harness.next<{ type: "ready"; hasEffect: boolean; diagnostics: TsDiagnostic[] }>(
        (msg) => msg.type === "ready",
    )
    assert.equal(nightlyReady.hasEffect, false, "Stale Stable Effect fetch must not mark Nightly as effectLoaded")
    assert.deepEqual(nightlyReady.diagnostics, [])
    assert.equal(
        harness.allMessages.filter((msg) => msg.type === "effectLoaded").length,
        0,
        "Stale Stable Effect fetch must not post effectLoaded",
    )

    // Importing Effect on Nightly now fetches Nightly's own Effect bundle cleanly
    harness.send({ type: "update", fileName: "bot-effect.ts", code: effectCode, version: 4 })
    const nightlyEffectLoaded = await harness.next<{ type: "effectLoaded"; fileCount: number }>(
        (msg) => msg.type === "effectLoaded",
    )
    assert.ok(nightlyEffectLoaded.fileCount > 0)
    assert.deepEqual(harness.fetchedUrls, [stableEffectUrl, nightlyEffectUrl])

    // A superseded Effect fetch that rejects after switchChannel must not emit a worker error
    harness.send({
        type: "switchChannel",
        coreTypesUrl: assets.manifest.coreTypesUrl,
        effectTypesUrl: stableRejectEffectUrl,
        coreBuffer: sliceCoreBuffer(coreBytes),
        fileName: "bot.ts",
        code: nonEffectCode,
        version: 5,
    })
    await harness.next((msg) => msg.type === "ready")

    harness.send({ type: "update", fileName: "bot-effect.ts", code: effectCode, version: 6 })
    await rejectFetchPromise
    assert.ok(rejectNightlyEffect)

    harness.send({
        type: "switchChannel",
        coreTypesUrl: assets.manifest.coreTypesUrl,
        effectTypesUrl: nightlyEffectUrl,
        coreBuffer: sliceCoreBuffer(coreBytes),
        fileName: "bot.ts",
        code: nonEffectCode,
        version: 7,
    })
    rejectNightlyEffect(new Error("abandoned channel fetch failed"))

    const recoveredReady = await harness.next<{ type: "ready"; hasEffect: boolean }>((msg) => msg.type === "ready")
    assert.equal(recoveredReady.hasEffect, false)
    assert.equal(
        harness.allMessages.filter((msg) => msg.type === "error").length,
        0,
        "Abandoned Effect fetch failure must not post a worker error after switchChannel",
    )
})

test("superseded channel requests return empty replies, drop stale diagnostics and ignore abandoned switchChannel errors", async () => {
    const { assets, coreBytes } = await getCompiledPlaygroundTsAssets()
    const stableEffectUrl = "/playground/types-effect-queued-stable.json"
    const retryEffectUrl = "/playground/types-effect-retry-after-fail.json"
    const nightlyEffectUrl = "/playground/types-effect-queued-nightly.json"
    const failingCoreUrl = "/playground/types-core-abandoned-fail.json"

    let resolveStableEffect: ((value: { ok: boolean; status: number; json: () => Promise<unknown> }) => void) | undefined
    let stableFetchStarted: (() => void) | undefined
    const stableFetchPromise = new Promise<void>((resolve) => {
        stableFetchStarted = resolve
    })

    let retryAttempt = 0
    let resolveRetryEffect: ((value: { ok: boolean; status: number; json: () => Promise<unknown> }) => void) | undefined
    let retryHoldStarted: (() => void) | undefined
    let retryHoldPromise = new Promise<void>((resolve) => {
        retryHoldStarted = resolve
    })

    let rejectAbandonedCore: ((reason: Error) => void) | undefined
    let abandonedCoreStarted: (() => void) | undefined
    const abandonedCorePromise = new Promise<void>((resolve) => {
        abandonedCoreStarted = resolve
    })

    const nonEffectCode = `import { defineBot } from "@neontechspace/fluxerly"\nexport default defineBot({ commands: { prefix: "!", commands: {} } })`
    const effectCode = `import { Effect } from "effect"\nexport const prog = Effect.succeed(1)`
    const effectDotOffset = effectCode.indexOf("Effect.") + "Effect.".length
    const effectHoverOffset = effectCode.indexOf("Effect.succeed") + 2

    const harness = await startTsWorkerVm("bot.ts", nonEffectCode, {
        effectTypesUrl: stableEffectUrl,
        fetch: (url) => {
            if (url === stableEffectUrl) {
                stableFetchStarted?.()
                return new Promise((resolve) => {
                    resolveStableEffect = resolve
                })
            }
            if (url === retryEffectUrl) {
                retryAttempt += 1
                if (retryAttempt === 1) {
                    return Promise.resolve({ ok: false, status: 503, json: async () => ({}) })
                }
                retryHoldStarted?.()
                return new Promise((resolve) => {
                    resolveRetryEffect = resolve
                })
            }
            if (url === nightlyEffectUrl) {
                return Promise.resolve({ ok: true, status: 200, json: async () => JSON.parse(assets.effectJson) })
            }
            if (url === failingCoreUrl) {
                abandonedCoreStarted?.()
                return new Promise((_resolve, reject) => {
                    rejectAbandonedCore = reject
                })
            }
            return Promise.resolve({ ok: false, status: 404, json: async () => ({}) })
        },
    })

    const copyCoreBuffer = () => sliceCoreBuffer(coreBytes)

    // 1. Queue complete, completionDetails, hover and diagnostics behind an in-flight Stable Effect fetch,
    //    then supersede the channel before they start executing
    harness.send({ type: "update", fileName: "bot-effect.ts", code: effectCode, version: 2 })
    await stableFetchPromise
    assert.ok(resolveStableEffect)

    harness.send({
        type: "complete",
        id: 101,
        fileName: "bot-effect.ts",
        offset: effectDotOffset,
        triggerCharacter: ".",
        explicit: false,
    })
    harness.send({
        type: "completionDetails",
        id: 102,
        fileName: "bot-effect.ts",
        offset: effectDotOffset,
        name: "succeed",
    })
    harness.send({
        type: "hover",
        id: 103,
        fileName: "bot-effect.ts",
        offset: effectHoverOffset,
    })
    harness.send({
        type: "diagnostics",
        id: 104,
        fileName: "bot-effect.ts",
        version: 2,
    })

    harness.send({
        type: "switchChannel",
        coreTypesUrl: assets.manifest.coreTypesUrl,
        effectTypesUrl: retryEffectUrl,
        coreBuffer: copyCoreBuffer(),
        fileName: "bot.ts",
        code: nonEffectCode,
        version: 3,
    })
    resolveStableEffect({ ok: true, status: 200, json: async () => JSON.parse(assets.effectJson) })

    const comp101 = await harness.next<{ type: "completeResult"; id: number; items: TsCompletionItem[] }>(
        (msg) => msg.type === "completeResult" && msg.id === 101,
    )
    assert.deepEqual(comp101.items, [], "Superseded complete must resolve with empty items")

    const details102 = await harness.next<{ type: "completionDetailsResult"; id: number; details: TsCompletionDetails | null }>(
        (msg) => msg.type === "completionDetailsResult" && msg.id === 102,
    )
    assert.equal(details102.details, null, "Superseded completionDetails must resolve with null")

    const hover103 = await harness.next<{ type: "hoverResult"; id: number; info: TsQuickInfo | null }>(
        (msg) => msg.type === "hoverResult" && msg.id === 103,
    )
    assert.equal(hover103.info, null, "Superseded hover must resolve with null")

    const readyAfterQueued = await harness.next<{ type: "ready"; version: number }>(
        (msg) => msg.type === "ready" && msg.version === 3,
    )
    assert.equal(readyAfterQueued.version, 3)
    assert.equal(
        harness.allMessages.some((msg) => msg.type === "diagnosticsResult" && msg.id === 104),
        false,
        "Superseded diagnostics request must be dropped",
    )

    // 2. Post-ensureEffectTypesLoaded guard: complete, hover and diagnostics that enter while active
    //    and get superseded while awaiting ensureEffectTypesLoaded
    const seedUnloadedEffectFile = async (version: number) => {
        retryAttempt = 0
        harness.send({
            type: "switchChannel",
            coreTypesUrl: assets.manifest.coreTypesUrl,
            effectTypesUrl: retryEffectUrl,
            coreBuffer: copyCoreBuffer(),
            fileName: "bot.ts",
            code: nonEffectCode,
            version,
        })
        await harness.next((msg) => msg.type === "ready" && msg.version === version)
        harness.send({ type: "update", fileName: "bot-effect.ts", code: effectCode, version: version + 1 })
        await harness.next((msg) => msg.type === "error")
        retryHoldPromise = new Promise<void>((resolve) => {
            retryHoldStarted = resolve
        })
        resolveRetryEffect = undefined
    }

    await seedUnloadedEffectFile(10)
    harness.send({
        type: "complete",
        id: 201,
        fileName: "bot-effect.ts",
        offset: effectDotOffset,
        triggerCharacter: ".",
        explicit: false,
    })
    await retryHoldPromise
    assert.ok(resolveRetryEffect)
    harness.send({
        type: "switchChannel",
        coreTypesUrl: assets.manifest.coreTypesUrl,
        effectTypesUrl: nightlyEffectUrl,
        coreBuffer: copyCoreBuffer(),
        fileName: "bot.ts",
        code: nonEffectCode,
        version: 12,
    })
    resolveRetryEffect({ ok: true, status: 200, json: async () => JSON.parse(assets.effectJson) })
    const comp201 = await harness.next<{ type: "completeResult"; id: number; items: TsCompletionItem[] }>(
        (msg) => msg.type === "completeResult" && msg.id === 201,
    )
    assert.deepEqual(comp201.items, [], "Complete superseded during ensureEffectTypesLoaded must resolve with empty items")
    await harness.next((msg) => msg.type === "ready" && msg.version === 12)

    await seedUnloadedEffectFile(20)
    harness.send({
        type: "hover",
        id: 202,
        fileName: "bot-effect.ts",
        offset: effectHoverOffset,
    })
    await retryHoldPromise
    assert.ok(resolveRetryEffect)
    harness.send({
        type: "switchChannel",
        coreTypesUrl: assets.manifest.coreTypesUrl,
        effectTypesUrl: nightlyEffectUrl,
        coreBuffer: copyCoreBuffer(),
        fileName: "bot.ts",
        code: nonEffectCode,
        version: 22,
    })
    resolveRetryEffect({ ok: true, status: 200, json: async () => JSON.parse(assets.effectJson) })
    const hover202 = await harness.next<{ type: "hoverResult"; id: number; info: TsQuickInfo | null }>(
        (msg) => msg.type === "hoverResult" && msg.id === 202,
    )
    assert.equal(hover202.info, null, "Hover superseded during ensureEffectTypesLoaded must resolve with null")
    await harness.next((msg) => msg.type === "ready" && msg.version === 22)

    await seedUnloadedEffectFile(30)
    harness.send({
        type: "diagnostics",
        id: 203,
        fileName: "bot-effect.ts",
        version: 31,
    })
    await retryHoldPromise
    assert.ok(resolveRetryEffect)
    harness.send({
        type: "switchChannel",
        coreTypesUrl: assets.manifest.coreTypesUrl,
        effectTypesUrl: nightlyEffectUrl,
        coreBuffer: copyCoreBuffer(),
        fileName: "bot.ts",
        code: nonEffectCode,
        version: 32,
    })
    resolveRetryEffect({ ok: true, status: 200, json: async () => JSON.parse(assets.effectJson) })
    await harness.next((msg) => msg.type === "ready" && msg.version === 32)
    assert.equal(
        harness.allMessages.some((msg) => msg.type === "diagnosticsResult" && msg.id === 203),
        false,
        "Diagnostics superseded during ensureEffectTypesLoaded must be dropped",
    )

    // 3. A superseded switchChannel rejection must not post { type: "error" }
    const errorsBeforeAbandonedSwitch = harness.allMessages.filter((msg) => msg.type === "error").length
    harness.send({
        type: "switchChannel",
        coreTypesUrl: failingCoreUrl,
        effectTypesUrl: nightlyEffectUrl,
        fileName: "bot.ts",
        code: nonEffectCode,
        version: 40,
    })
    await abandonedCorePromise
    assert.ok(rejectAbandonedCore)

    harness.send({
        type: "switchChannel",
        coreTypesUrl: assets.manifest.coreTypesUrl,
        effectTypesUrl: nightlyEffectUrl,
        coreBuffer: copyCoreBuffer(),
        fileName: "bot.ts",
        code: nonEffectCode,
        version: 41,
    })
    rejectAbandonedCore(new Error("abandoned channel core types fetch failed"))

    const finalReady = await harness.next<{ type: "ready"; version: number; diagnostics: TsDiagnostic[] }>(
        (msg) => msg.type === "ready" && msg.version === 41,
    )
    assert.deepEqual(finalReady.diagnostics, [])
    assert.equal(
        harness.allMessages.filter((msg) => msg.type === "error").length,
        errorsBeforeAbandonedSwitch,
        "Superseded switchChannel rejection must not post a worker error",
    )
})

test("selectPlaygroundNightly enables Nightly only when strictly newer than Stable with valid npm integrity", () => {
    const tarball = "https://registry.npmjs.org/@neontechspace/fluxerly/-/fluxerly-1003.1.2-nightly.20261126.1.tgz"
    const integrity = "sha512-abcdef123456=="

    // Nightly older than Stable (current state after 1003.1.1 release) -> disabled (null)
    assert.equal(
        selectPlaygroundNightly(
            {
                "dist-tags": { latest: "1003.1.1", nightly: "1003.1.1-nightly.20261125.111" },
                versions: { "1003.1.1-nightly.20261125.111": { dist: { tarball, integrity } } },
            },
            "1003.1.1",
        ),
        null,
    )

    // Nightly strictly newer than Stable -> enabled with verified metadata
    assert.deepEqual(
        selectPlaygroundNightly(
            {
                "dist-tags": { latest: "1003.1.1", nightly: "1003.1.2-nightly.20261126.1" },
                versions: { "1003.1.2-nightly.20261126.1": { dist: { tarball, integrity } } },
            },
            "1003.1.1",
        ),
        { version: "1003.1.2-nightly.20261126.1", tarball, integrity },
    )

    // Untrusted tarball host or missing sha512 integrity -> rejected (null)
    assert.equal(
        selectPlaygroundNightly(
            {
                "dist-tags": { latest: "1003.1.1", nightly: "1003.1.2-nightly.20261126.1" },
                versions: { "1003.1.2-nightly.20261126.1": { dist: { tarball: "https://evil.example/pkg.tgz", integrity } } },
            },
            "1003.1.1",
        ),
        null,
    )
})
