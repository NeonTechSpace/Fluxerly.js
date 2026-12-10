import assert from "node:assert/strict"
import { test } from "node:test"
import { promisify } from "node:util"
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib"
import { selectPlaygroundNightly } from "../scripts/playground-channels.mjs"
import { playgroundPresets } from "../src/islands/playground-presets.ts"
import type { TsDiagnostic } from "../src/playground-ts/protocol.ts"
import { startTsWorkerVm } from "./support/playground-ts-harness.ts"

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
    assert.ok(coreBrKb < 450, `Expected core types brotli < 450 KB, got ${coreBrKb} KB (gzip ${coreGzKb} KB)`)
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
