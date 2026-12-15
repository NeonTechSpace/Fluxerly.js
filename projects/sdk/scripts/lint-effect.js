import { spawn } from "node:child_process"
import { existsSync, mkdirSync, rmSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { goMaxProcsFor, parallelLanes, parsePositiveInt, runBounded } from "../../scripts/concurrency.mjs"

const sdk = fileURLToPath(new URL("../", import.meta.url))
const require = createRequire(import.meta.url)
const effectPackage = require("@effect/tsgo/package.json")
const binEntry = typeof effectPackage.bin === "string" ? effectPackage.bin : effectPackage.bin["effect-tsgo"]
const effectTsgo = join(dirname(require.resolve("@effect/tsgo/package.json")), binEntry)
const cacheDir = join(sdk, "node_modules/.cache/effect-tsgo")
const clean = process.env.FLUXERLY_CLEAN_BUILD === "1" || process.argv.includes("--clean")

const projects = [
    { name: "tsconfig.test.json", buildInfo: join(cacheDir, "test.tsbuildinfo") },
    { name: "tsconfig.examples.json", buildInfo: join(cacheDir, "examples.tsbuildinfo") },
]

if (clean) for (const { buildInfo } of projects) rmSync(buildInfo, { force: true })
mkdirSync(cacheDir, { recursive: true })

const lanes = parallelLanes({ envVar: "FLUXERLY_EFFECT_LINT_CONCURRENCY", perLaneCores: 4, max: projects.length })
const incomingGoMaxProcs = parsePositiveInt(process.env.GOMAXPROCS)
const goMaxProcs =
    lanes > 1
        ? incomingGoMaxProcs !== undefined
            ? Math.max(1, Math.floor(incomingGoMaxProcs / lanes))
            : goMaxProcsFor(lanes)
        : undefined
const env = goMaxProcs !== undefined ? { ...process.env, GOMAXPROCS: String(goMaxProcs) } : process.env

function runProject({ name, buildInfo }) {
    return new Promise((resolve, reject) => {
        const child = spawn(
            process.execPath,
            [effectTsgo, "tsc", "--project", name, "--noEmit", "--incremental", "--tsBuildInfoFile", buildInfo],
            { cwd: sdk, env, windowsHide: true },
        )
        const output = []
        child.stdout.on("data", (chunk) => output.push(chunk))
        child.stderr.on("data", (chunk) => output.push(chunk))
        child.on("error", reject)
        child.on("close", (code) =>
            resolve({ project: name, code: code ?? 1, output: Buffer.concat(output).toString() }),
        )
    })
}

const diagnosticCode = /(?:\): | - |^)(?:error|warning) TS(\d+):/gm

// After a partial rebuild effect-tsgo can replay TS377000 for directives whose diagnostics it
// skipped. Confirm that specific failure once without cached state. A real unused directive
// still fails the clean run, and all other failures are reported without a retry
async function lintProject(project) {
    const cached = existsSync(project.buildInfo)
    const result = await runProject(project)
    const codes = [...result.output.matchAll(diagnosticCode)].map((match) => match[1])
    if (!cached || result.code !== 1 || codes.length === 0 || !codes.every((code) => code === "377000")) return result
    rmSync(project.buildInfo, { force: true })
    return runProject(project)
}

const results = await runBounded(projects, lanes, lintProject)
let failed = false
for (const result of results) {
    if (result.output.trim()) process.stdout.write(result.output)
    if (result.code !== 0) failed = true
}
if (failed) process.exitCode = 1
