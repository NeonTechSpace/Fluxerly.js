import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { test } from "node:test"
import { promisify } from "node:util"
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib"
import { selectPlaygroundNightly } from "../scripts/playground-channels.mjs"
import { starterTemplates } from "../../sdk/src/internal/starter-data.ts"
import {
    completeBotId,
    completeBotPresets,
    getPreset,
    isCompleteBotPreset,
    loadCompleteBotPreset,
    loadCompleteBotTest,
    playgroundPresets,
} from "../src/islands/playground-presets.ts"
import { playgroundPrompts } from "../src/lib/playground-commands.ts"
import { decodeShareState, encodeShareState } from "../src/lib/playground-share.ts"
import type { TsDiagnostic } from "../src/playground-ts/protocol.ts"
import { startTsWorkerVm } from "./support/playground-ts-harness.ts"

const exampleSource = (file: string) => readFile(new URL(`../../sdk/examples/${file}`, import.meta.url), "utf8")

test("the complete bot links load each SDK variant, restore its shared code and pass the editor checks", async () => {
    const guide = await readFile(new URL("../content/guides/examples.md", import.meta.url), "utf8")
    const links = new Set([...guide.matchAll(/\(\/playground\/#([\w-]+)\)/g)].map((match) => match[1]!))
    const expected = completeBotPresets.flatMap(({ id }) => starterTemplates.map((template) => completeBotId(id, template)))
    assert.deepEqual(links, new Set(expected))
    const harness = await startTsWorkerVm("bot.ts", "export {}")
    let version = 1
    for (const id of links) {
        assert.ok(isCompleteBotPreset(id))
        const preset = await loadCompleteBotPreset(id, exampleSource)
        const { code, mode, filename } = preset
        assert.equal(getPreset(id), preset)
        assert.equal(mode, id.endsWith("-effect") ? "effect" : "default")
        assert.equal(filename, id.endsWith("-js") ? "bot.js" : "bot.ts")
        const file = mode === "effect" ? "bot-effect.ts" : filename
        assert.equal(code, await exampleSource(`${preset.example}/${file}`))
        const testFile = file.replace(/\.(ts|js)$/, ".test.$1")
        assert.equal(await loadCompleteBotTest(id, exampleSource), await exampleSource(`${preset.example}/${testFile}`))
        const share = { preset: id, code, mode, sdkChannel: "stable" } as const
        const token = await encodeShareState(share)
        assert.ok(token, id)
        assert.deepEqual(await decodeShareState(token), share)

        version++
        harness.send({ type: "update", fileName: filename, code, version })
        harness.send({ type: "diagnostics", id: version, fileName: filename, version })
        const result = await harness.next<{ type: "diagnosticsResult"; id: number; diagnostics: TsDiagnostic[] }>(
            (msg) => msg.type === "diagnosticsResult" && msg.id === version,
        )
        assert.deepEqual(result.diagnostics, [], id)
    }
})

test("unknown shared preset paths never reach the SDK source loader", async () => {
    let reads = 0
    const read = async () => {
        reads++
        return ""
    }
    for (const id of ["../tickets", "tickets/test", "tickets-effect-js", "constructor"]) {
        assert.equal(isCompleteBotPreset(id), false)
        await assert.rejects(loadCompleteBotPreset(id, read))
        await assert.rejects(loadCompleteBotTest(id, read))
    }
    assert.equal(reads, 0)
})

test("moderation prompts target the current simulated member and disappear on unrelated edits", async () => {
    const preset = await loadCompleteBotPreset("moderation", exampleSource)
    const mentions = (code: string, id?: string) =>
        playgroundPrompts(code, preset, id).quickMessages.filter((message) => message.includes("<@"))
    assert.deepEqual(mentions(preset.code), [])
    for (const id of ["42", "84"]) {
        const commands = mentions(preset.code, id)
        assert.ok(commands.length > 0)
        assert.ok(commands.every((message) => message.includes(`<@${id}>`)))
    }
    assert.deepEqual(mentions("export const bot = {}", "84"), [])
})

test("static TypeScript 6.0 Web Worker meets wire budgets and checks every non-Effect preset without loading Effect", async () => {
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
    // Grows with the public API. At 450 KB, its largest parts were the REST routes, gateway payloads and events
    assert.ok(coreBrKb < 470, `Expected core types brotli < 470 KB, got ${coreBrKb} KB (gzip ${coreGzKb} KB)`)
    assert.ok(effectBrKb < 650, `Expected compacted Effect types brotli < 650 KB, got ${effectBrKb} KB`)

    let seq = 1
    let version = 2

    // Every non-Effect preset (including Guards & Roles and Confirm & Pages) typechecks cleanly with 0 diagnostics without loading Effect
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
