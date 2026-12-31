import { spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, test } from "vitest"

const sdkRoot = fileURLToPath(new URL("../../", import.meta.url))
const require = createRequire(import.meta.url)
const tscPath = join(dirname(require.resolve("typescript/package.json")), "bin/tsc")

interface ExtendedDiagnostics {
    readonly files: number
    readonly symbols: number
    readonly types: number
    readonly instantiations: number
}

// Deterministic TS7 complexity ceilings for single-threaded checking of tsconfig.json.
// Single-threaded mode uses one checker worker so counts stay bit-for-bit identical across core counts and CI runners.
// Baseline on 2026-12-31: 740,517 symbols, 337,690 types, 600,238 instantiations, grown evenly over a month of features.
// An EventMap that loses its shared shape was 2,849,561 symbols
// Roughly 30% headroom leaves room for normal SDK growth while catching any EventMap or structural variance explosion
const MAX_SYMBOLS = 960_000
const MAX_TYPES = 440_000
const MAX_INSTANTIATIONS = 780_000

function parseDiagnosticCount(output: string, label: string): number {
    const match = new RegExp(`^${label}:\\s+(\\d+)\\s*$`, "m").exec(output)
    if (!match?.[1]) throw new Error(`Missing "${label}" metric in tsc --extendedDiagnostics output:\n${output}`)
    return Number.parseInt(match[1], 10)
}

function parseExtendedDiagnostics(output: string): ExtendedDiagnostics {
    return {
        files: parseDiagnosticCount(output, "Files"),
        symbols: parseDiagnosticCount(output, "Symbols"),
        types: parseDiagnosticCount(output, "Types"),
        instantiations: parseDiagnosticCount(output, "Instantiations"),
    }
}

test("parseExtendedDiagnostics reads TS7 metrics and fails closed on missing counters", () => {
    const sample = [
        "Files:               639",
        "Lines:            423749",
        "Identifiers:      382453",
        "Symbols:          864660",
        "Types:            281193",
        "Instantiations:   456112",
    ].join("\n")
    expect(parseExtendedDiagnostics(sample)).toEqual({
        files: 639,
        symbols: 864_660,
        types: 281_193,
        instantiations: 456_112,
    })
    expect(() => parseExtendedDiagnostics("Files: 10\n")).toThrow(/Missing "Symbols" metric/)
})

test("SDK typecheck stays within deterministic TS7 symbol, type and instantiation ceilings", () => {
    const result = spawnSync(
        process.execPath,
        [
            tscPath,
            "-p",
            "tsconfig.json",
            "--noEmit",
            "--incremental",
            "false",
            "--extendedDiagnostics",
            "--singleThreaded",
        ],
        {
            cwd: sdkRoot,
            encoding: "utf8",
            timeout: 55_000,
            windowsHide: true,
        },
    )
    expect(result.error).toBeUndefined()
    const combined = `${result.stdout ?? ""}${result.stderr ?? ""}`
    expect(result.status, `tsc failed with status ${String(result.status)}:\n${combined}`).toBe(0)

    const metrics = parseExtendedDiagnostics(combined)
    expect(metrics.files).toBeGreaterThan(0)
    expect(
        metrics.symbols,
        `TS7 symbol count ${metrics.symbols} exceeded ceiling ${MAX_SYMBOLS} (check --generateTrace for EventMap or structural variance regressions)`,
    ).toBeLessThanOrEqual(MAX_SYMBOLS)
    expect(
        metrics.types,
        `TS7 type count ${metrics.types} exceeded ceiling ${MAX_TYPES} (check --generateTrace for structural type regressions)`,
    ).toBeLessThanOrEqual(MAX_TYPES)
    expect(
        metrics.instantiations,
        `TS7 instantiation count ${metrics.instantiations} exceeded ceiling ${MAX_INSTANTIATIONS} (check --generateTrace for generic instantiation regressions)`,
    ).toBeLessThanOrEqual(MAX_INSTANTIATIONS)
})
