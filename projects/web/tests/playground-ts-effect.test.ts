import assert from "node:assert/strict"
import { test } from "node:test"
import { playgroundPresets } from "../src/islands/playground-presets.ts"
import type { TsDiagnostic } from "../src/playground-ts/protocol.ts"
import { startTsWorkerVm } from "./support/playground-ts-harness.ts"

test("static TypeScript 6.0 Web Worker lazily loads Effect 4 types, checks Effect presets and reloads across channel switches", async () => {
    const first = playgroundPresets[0]!
    const harness = await startTsWorkerVm(first.filename, first.code)

    let seq = 1
    let version = 2

    // 1. On-demand Tier 2 Effect loading: commented import triggers Tier 2 and Effect 4 preset typechecks cleanly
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

    // 2. Reusing the same TS 6.0 worker across a channel switch reloads core types cleanly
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
