import assert from "node:assert/strict"
import { test } from "node:test"
import type { TsCompletionDetails, TsCompletionItem, TsDiagnostic, TsQuickInfo } from "../src/playground-ts/protocol.ts"
import { getCompiledPlaygroundTsAssets, sliceCoreBuffer, startTsWorkerVm } from "./support/playground-ts-harness.ts"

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
