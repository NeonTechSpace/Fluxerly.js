import { execSync, spawn } from "node:child_process"
import { existsSync, rmSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { cpuBudget, parsePositiveInt } from "../../../scripts/concurrency.mjs"
import { areasForChanges, changedPaths, repositoryRoot } from "./changed.mjs"
import { groups } from "./sweep/runtime.mjs"

// Everything a UI change must pass, in one command: pnpm check:ui. Astro keeps rendered Markdown in a cache that a change
// to a Markdown plugin doesn't clear, so the check always starts from a clean one unless --skip-build reuses dist. Both full
// runs and --changed build first, then run the type check, the tests and the screen check side by side. They only read the
// build, and the type check and the build both write Astro's .astro folders, so the type check waits for the build. --quick
// is a shorter run, --skip-tests omits pnpm test, --only=<parts> forwards sweep parts, and --changed stops at once when the
// changed files reach nothing on the website

/** Validates comma-separated --only parts against sweep.mjs groups before launching a build or browser */
function normalizeOnlyParts(only) {
    if (only === undefined || only === null) return undefined
    const parts = Array.isArray(only) ? only : String(only).split(",")
    const cleaned = parts.map((part) => part.trim())
    if (cleaned.length === 0 || cleaned.some((part) => part === "")) {
        throw new Error(`--only requires one or more comma-separated check names. Known checks: ${groups.join(", ")}`)
    }
    const unknown = cleaned.find((name) => !groups.includes(name))
    if (unknown !== undefined) {
        throw new Error(`Unknown screen check ${JSON.stringify(unknown)}. Known checks: ${groups.join(", ")}`)
    }
    return cleaned
}

/** Parses CLI flags for scripts/checks/ui.mjs */
export function parseUiFlags(argv) {
    const quick = argv.includes("--quick")
    const changed = argv.includes("--changed")
    const skipBuild = argv.includes("--skip-build")
    const skipTests = argv.includes("--skip-tests")
    const onlyFlag = argv.find((arg) => arg.startsWith("--only="))
    const only = onlyFlag !== undefined ? normalizeOnlyParts(onlyFlag.slice("--only=".length)) : undefined
    return { quick, changed, skipBuild, skipTests, only }
}

// Computes a polite WORKERS cap for sweep.mjs when running concurrently alongside astro check and node --test
export function resolveSweepWorkers({ env = process.env, cores, ci } = {}) {
    const explicit = parsePositiveInt(env.WORKERS)
    if (explicit !== undefined) return explicit
    const budget = cpuBudget({ env, ...(cores === undefined ? {} : { cores }), ...(ci === undefined ? {} : { ci }) })
    return Math.max(1, budget - 1)
}

// Builds the execution plan for check:ui: build first (unless skipBuild), then run astro check, optional pnpm test and sweep.mjs concurrently
export function buildUiPlan({
    quick = false,
    changed = false,
    skipBuild = false,
    skipTests = false,
    only,
    env = process.env,
    cores,
    ci,
} = {}) {
    const validatedOnly = normalizeOnlyParts(only)
    const sweepFlags = `${changed ? " --changed" : ""}${quick ? " --quick" : ""}${validatedOnly ? ` --only=${validatedOnly.join(",")}` : ""}`
    const sweepWorkers = resolveSweepWorkers({ env, cores, ci })
    return {
        build: skipBuild ? null : "pnpm build",
        concurrent: [
            { command: "pnpm run check:types:nosync" },
            ...(skipTests ? [] : [{ command: "pnpm test" }]),
            { command: `node scripts/checks/sweep.mjs${sweepFlags}`, env: { WORKERS: String(sweepWorkers) } },
        ],
    }
}

const run = (command) => {
    const started = Date.now()
    execSync(command, { stdio: "inherit" })
    console.log(`${command}: ${Math.round((Date.now() - started) / 1000)} s`)
}

// Each command's output is held back and shown whole when it ends, so side by side runs don't mix their lines
const runAlongside = (command, extraEnv) =>
    new Promise((done) => {
        const started = Date.now()
        const child = spawn(command, {
            shell: true,
            env: { ...process.env, ...extraEnv, FORCE_COLOR: process.env.FORCE_COLOR ?? "0" },
        })
        const output = []
        child.stdout.on("data", (chunk) => output.push(chunk))
        child.stderr.on("data", (chunk) => output.push(chunk))
        child.on("close", (code) => {
            console.log(`\n--- ${command} ---\n${Buffer.concat(output).toString().trimEnd()}`)
            console.log(`${command}: ${code === 0 ? "passed" : "FAILED"} in ${Math.round((Date.now() - started) / 1000)} s`)
            done(code === 0)
        })
    })

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const flags = parseUiFlags(process.argv.slice(2))

    if (flags.changed) {
        const paths = changedPaths(repositoryRoot)
        const { areas, reasons } = areasForChanges(paths, repositoryRoot)
        const website = paths.some((path) => path.startsWith("projects/web/"))
        if (!website && areas !== "all" && areas.size === 0) {
            console.log("Nothing on the website changed, so there is nothing to check")
            process.exit(0)
        }
        for (const reason of reasons) console.log(reason)
    }

    const plan = buildUiPlan(flags)
    if (plan.build) {
        rmSync(".astro/data-store.json", { force: true })
        rmSync("node_modules/.astro/data-store.json", { force: true })
        run(plan.build)
    } else if (!existsSync("dist")) {
        console.error("Built site missing in dist. Run without --skip-build first")
        process.exit(1)
    }
    // The package test script, so the UI check runs every test file under the offline network guard
    const results = await Promise.all(plan.concurrent.map((step) => runAlongside(step.command, step.env)))
    if (results.includes(false)) {
        console.log("UI checks failed")
        process.exit(1)
    }
    console.log("UI checks passed")
}
