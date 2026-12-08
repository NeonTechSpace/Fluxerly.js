// @ts-check
// Runs the workspace checks side by side: node scripts/check.mjs [--changed | --all | --preset <name>] [--fail-fast] [sdk|web|release|contributions ...]
// Each step starts as soon as the steps it reads from have passed, so independent checks share the machine instead of
// waiting in line. Without a name it runs every group except public, which checks the deployed site instead of the local
// one. A named group skips steps of other groups, so the web and public groups expect a built SDK, as their package
// checks always have. With --changed, only the fast affected checks for uncommitted and branch changes run. With --all,
// the slower offline npm-consumer, browser-screen and published-versions checks join the same deduplicated graph. With
// --preset, a focused inner-loop graph (parity, sdk-fast, web-fast or docs-gate) runs. With --fail-fast, the first
// failed step cancels remaining queued and running siblings immediately. With CHECK_RESULTS_FILE set, the run also writes
// each check's result, time and first error line as JSON for the job summary action
import { execFileSync, spawn } from "node:child_process"
import { existsSync, globSync, statSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { cpuBudget } from "./concurrency.mjs"

const workspace = fileURLToPath(new URL("../", import.meta.url))
const repoRoot = fileURLToPath(new URL("../../", import.meta.url))

/**
 * @typedef {{
 *   name: string,
 *   group: string,
 *   folder: string,
 *   script?: string,
 *   pnpm?: string[],
 *   node?: string[],
 *   after?: string[],
 *   alone?: boolean,
 *   weight?: number,
 *   priority?: number,
 *   allOnly?: boolean,
 * }} Step
 */

/** @type {Step[]} */
const steps = [
    // Start sdk build first on the critical path so downstream SDK and website steps never stall behind long suites
    { name: "sdk build", group: "sdk", folder: "sdk", script: "build", weight: 3, priority: 100 },
    { name: "web build", group: "web", folder: "web", script: "build", after: ["sdk build"], weight: 3, priority: 95 },
    {
        name: "web types",
        group: "web",
        folder: "web",
        script: "check:types:nosync",
        after: ["web build"],
        weight: 2,
        priority: 85,
    },
    {
        name: "sdk package",
        group: "sdk",
        folder: "sdk",
        script: "test:package",
        after: ["sdk build"],
        weight: 3,
        priority: 90,
    },
    // Unit tests use fixtures, not the build. Process tests run the built SDK. On small and CI machines each runs alone
    // so timing-bounded tests never contend for CPU. On high-core local machines (CPU budget >= 10, capped at 65% of
    // physical cores) each takes a large weighted share so the two Vitest suites still never overlap each other while
    // critical-path build and package steps overlap within the machine's 65% CPU ceiling
    { name: "sdk unit tests", group: "sdk", folder: "sdk", script: "test:unit", alone: true, priority: 88 },
    {
        name: "sdk process tests",
        group: "sdk",
        folder: "sdk",
        script: "test:processes",
        after: ["sdk build"],
        alone: true,
        priority: 80,
    },

    {
        name: "contributions",
        group: "contributions",
        folder: ".",
        script: "check:contributions",
        weight: 1,
        priority: 30,
    },
    // The workspace scripts, this runner among them, which no other group lints or formats
    { name: "scripts lint", group: "contributions", folder: ".", script: "lint:scripts", weight: 1, priority: 30 },
    {
        name: "scripts format",
        group: "contributions",
        folder: ".",
        script: "format:check:scripts",
        weight: 1,
        priority: 30,
    },
    { name: "workspace unused", group: "contributions", folder: ".", script: "lint:unused", weight: 1, priority: 30 },
    { name: "repo dashes", group: "contributions", folder: ".", script: "lint:dashes", weight: 1, priority: 30 },
    { name: "docs links", group: "contributions", folder: ".", script: "lint:docs-links", weight: 1, priority: 30 },
    {
        name: "agent docs sync",
        group: "contributions",
        folder: ".",
        node: ["scripts/sync-agent-docs.mjs", "--check"],
        weight: 1,
        priority: 30,
    },
    { name: "release", group: "release", folder: "release", script: "test", weight: 2, priority: 40 },
    { name: "release format", group: "release", folder: "release", script: "format:check", weight: 1, priority: 35 },
    { name: "release unused", group: "release", folder: "release", script: "lint:unused", weight: 1, priority: 35 },

    { name: "sdk format", group: "sdk", folder: "sdk", script: "format:check", weight: 1, priority: 50 },
    ...["effect", "code", "spelling", "test-invariants", "unused", "mapping", "discards", "dashes"].map((lint) => ({
        name: `sdk lint ${lint}`,
        group: "sdk",
        folder: "sdk",
        script: `lint:${lint}`,
        weight: lint === "effect" || lint === "code" ? 3 : 1,
        priority: lint === "effect" || lint === "code" ? 60 : 35,
    })),
    { name: "sdk lint network", group: "sdk", folder: ".", script: "lint:network", weight: 1, priority: 35 },
    {
        name: "sdk examples",
        group: "sdk",
        folder: "sdk",
        script: "test:examples",
        after: ["sdk build"],
        weight: 1,
        priority: 45,
    },
    {
        name: "sdk public contract",
        group: "sdk",
        folder: "sdk",
        script: "test:public-contract",
        after: ["sdk build"],
        weight: 2,
        priority: 55,
    },
    { name: "sdk types", group: "sdk", folder: "sdk", script: "test:types", weight: 3, priority: 65 },
    {
        name: "sdk parity",
        group: "sdk",
        folder: ".",
        node: ["sdk/scripts/fluxer-parity.mjs", "--summary"],
        weight: 1,
        priority: 45,
    },
    {
        name: "sdk packaging",
        group: "sdk",
        folder: "sdk",
        script: "test:packaging",
        after: ["sdk build"],
        weight: 1,
        priority: 45,
    },

    // The site lint and build read the SDK's built declarations and examples, and its tests and search check read the built site
    { name: "web lint", group: "web", folder: "web", script: "lint", after: ["sdk build"], weight: 2, priority: 50 },
    {
        name: "web unused",
        group: "web",
        folder: "web",
        script: "lint:unused",
        after: ["web build"],
        weight: 1,
        priority: 50,
    },
    { name: "web tests", group: "web", folder: "web", script: "test", after: ["web build"], weight: 2, priority: 86 },
    {
        name: "web search",
        group: "web",
        folder: "web",
        script: "test:search",
        after: ["web build"],
        weight: 3,
        priority: 78,
    },

    // Additional offline gate checks joined into the same deduplicated DAG under --all
    {
        name: "sdk npm",
        group: "sdk",
        folder: "sdk",
        script: "test:npm",
        after: ["sdk build"],
        weight: 2,
        priority: 82,
        allOnly: true,
    },
    {
        name: "web screens",
        group: "web",
        folder: "web",
        script: "test:browser",
        after: ["web build", "sdk unit tests", "sdk process tests"],
        alone: true,
        priority: 72,
        allOnly: true,
    },
    {
        name: "web versions",
        group: "web",
        folder: "web",
        script: "test:versions",
        after: ["web build", "sdk unit tests", "sdk process tests"],
        weight: 3,
        priority: 76,
        allOnly: true,
    },

    // The deployed site, built from the published versions' snapshots. It also expects a built SDK
    { name: "public lint", group: "public", folder: "web", script: "lint", weight: 2, priority: 50 },
    { name: "public generate", group: "public", folder: "web", script: "generate", weight: 2, priority: 90 },
    {
        name: "public build",
        group: "public",
        folder: "web",
        script: "build:public",
        after: ["public generate"],
        weight: 3,
        priority: 95,
    },
    // Public builds run Astro inside isolated temporary roots, so public types syncs .astro/types.d.ts itself and overlaps public build
    {
        name: "public types",
        group: "public",
        folder: "web",
        script: "check:types",
        after: ["public generate"],
        weight: 2,
        priority: 85,
    },
    {
        name: "public tests",
        group: "public",
        folder: "web",
        script: "test",
        after: ["public build"],
        weight: 2,
        priority: 75,
    },
]

/**
 * @param {import("node:child_process").ChildProcess} child
 */
function terminateChild(child) {
    if (child.exitCode !== null || child.killed) return
    if (process.platform !== "win32" && typeof child.pid === "number") {
        try {
            process.kill(-child.pid, "SIGTERM")
            return
        } catch {
            // Fall through to direct child termination when the process group is already gone
        }
    }
    try {
        child.kill("SIGTERM")
    } catch {
        // Ignore already-exited children
    }
}

/**
 * Resolves the executable, arguments and shell setting for one step
 * @param {Step} step
 */
function resolveStepInvocation(step) {
    if (step.node) return { command: process.execPath, spawnArgs: step.node, shell: false }
    if (!step.script && !step.pnpm) throw new Error(`Check step ${step.name} must define script, pnpm or node`)
    // Inside pnpm, npm_execpath is pnpm's own entry, which starts without a shell on every platform
    const pnpm = process.env.npm_execpath
    const [runner, runnerArgs] =
        pnpm?.endsWith(".js") || pnpm?.endsWith(".cjs") ? [process.execPath, [pnpm]] : ["pnpm", []]
    const args = step.pnpm ?? ["run", /** @type {string} */ (step.script)]
    return {
        command: runner,
        spawnArgs: [...runnerArgs, ...args],
        shell: runner === "pnpm" && process.platform === "win32",
    }
}

/**
 * @param {Step} step
 * @param {string} cwd
 * @param {{ env?: NodeJS.ProcessEnv, detached?: boolean, onSpawn?: (child: import("node:child_process").ChildProcess) => void }} [options]
 */
function run(step, cwd, options = {}) {
    const { command, spawnArgs, shell } = resolveStepInvocation(step)
    return new Promise((done) => {
        const child = spawn(command, spawnArgs, {
            cwd,
            env: {
                ...process.env,
                ...options.env,
                FORCE_COLOR: process.env.FORCE_COLOR ?? (process.stdout.isTTY ? "1" : "0"),
            },
            detached: Boolean(options.detached) && process.platform !== "win32",
            shell,
            windowsHide: true,
        })
        options.onSpawn?.(child)
        /** @type {Buffer[]} */
        const output = []
        child.stdout.on("data", (chunk) => output.push(chunk))
        child.stderr.on("data", (chunk) => output.push(chunk))
        child.on("error", (error) => done({ code: 1, output: `${error.message}\n` }))
        child.on("close", (code) => done({ code: code ?? 1, output: Buffer.concat(output).toString() }))
    })
}

/** @param {number} ms */
const seconds = (ms) => `${Math.round(ms / 1000)}s`

/** @param {string} arg */
const formatArg = (arg) => (/[\s"'$`\\]/.test(arg) ? JSON.stringify(arg) : arg)

/** The command that runs one step again, from the workspace folder @param {Step} step */
export const commandOf = (step) => {
    const dir = step.folder === "." ? "" : `--dir ${step.folder} `
    if (step.node) {
        const prefix = step.folder === "." ? "" : `cd ${step.folder} && `
        return `${prefix}node ${step.node.map(formatArg).join(" ")}`
    }
    if (step.pnpm) return `pnpm ${dir}${step.pnpm.map(formatArg).join(" ")}`
    return `pnpm ${dir}run ${step.script}`
}

// oxlint-disable-next-line no-control-regex -- Colors from the tools are removed so failure excerpts read as plain text
const ansiPattern = /\u001b\[[0-9;]*m/g
// Lines that only report that a script exited or that something passed, so they never say what went wrong
const exitNoise = /^(?:>|ELIFECYCLE|WARN|Command failed|.*exit code \d+|[✓✔√])|^\s*$/
const strongFailureLine = /^(?:FAIL\s+\S|✖\s|not ok\s+\d+|AssertionError(?::|\s|$))|\bAssertionError(?::|\s|$)/
const typedFailureLine = /\berror TS\d+:|\bERR_[A-Z_]+\b|^[×✗x]\s+|^(?:Type|Reference|Syntax|Range)?Error:/
const errorLine = /\b(FAIL|not ok|error|Error|ERR_[A-Z_]+|failed)\b|^\s*[✖×✗x]\s/

/**
 * Strips ANSI escapes and filters exit noise from command output
 * @param {string} output
 */
function usefulLines(output) {
    const plain = output.replace(ansiPattern, "")
    const raw = plain.split(/\r?\n/).map((line) => line.trimEnd())
    return raw.filter((line) => {
        const trimmed = line.trim()
        return Boolean(trimmed) && !exitNoise.test(trimmed)
    })
}

/**
 * Finds the highest-signal failing line index, preferring Vitest FAIL, AssertionError and node --test failure markers
 * over generic banners
 * @param {string[]} lines
 */
function primaryFailureIndex(lines) {
    const trimmed = lines.map((line) => line.trim())
    for (const pattern of [strongFailureLine, typedFailureLine, errorLine]) {
        const index = trimmed.findIndex((line) => pattern.test(line))
        if (index >= 0) return index
    }
    return -1
}

/**
 * The first line of a failed step's output that says what went wrong, such as a failing test, a type error or a lint rule
 * @param {string} output
 */
export function failureLine(output) {
    const useful = usefulLines(output).map((line) => line.trim())
    const index = primaryFailureIndex(useful)
    return (index >= 0 ? useful[index] : (useful.at(-1) ?? "No output")).slice(0, 300)
}

/**
 * Extracts a concise failure excerpt centered around the primary error line for live terminal output
 * @param {string} output
 * @param {number} [maxLines]
 */
export function failureExcerpt(output, maxLines = 10) {
    const limit = Math.max(1, maxLines)
    const useful = usefulLines(output)
    if (useful.length === 0) return ["No output"]
    const index = primaryFailureIndex(useful)
    const start =
        index >= 0 ? Math.max(0, Math.min(index - 1, useful.length - limit)) : Math.max(0, useful.length - limit)
    return useful.slice(start, start + limit).map((line) => line.slice(0, 240))
}

/**
 * @typedef {{
 *   free?: number,
 *   siblingDemand?: number,
 *   hasHeavySibling?: boolean,
 * }} StepAllocation
 */

const goCompilerScripts = new Set(["lint:effect", "lint:code", "test:types"])
const scalableScripts = new Set(["lint:effect", "lint:code", "test:types", "test:package", "test:search"])

/**
 * Expands a step's slot share into unused slots when no sibling heavy steps remain
 * @param {number} baseNeed
 * @param {number} total
 * @param {StepAllocation | undefined} allocation
 * @param {number} [cap]
 */
function expandStepNeed(baseNeed, total, allocation, cap = total) {
    if (!allocation || allocation.hasHeavySibling) return baseNeed
    const free = Math.max(baseNeed, Math.min(total, allocation.free ?? total))
    const siblingDemand = Math.max(0, allocation.siblingDemand ?? 0)
    const spare = Math.max(0, free - siblingDemand)
    return Math.min(free, Math.max(baseNeed, Math.min(spare, cap)))
}

/**
 * Computes the slot demand and child concurrency limits for one check step
 * When dispatch-time allocation context is provided and no sibling heavy steps remain, scalable steps expand
 * within the host CPU budget while preserving Vitest mutual exclusion and exclusive browser sweeps
 * @param {Step} step
 * @param {number} total
 * @param {NodeJS.ProcessEnv} [processEnv]
 * @param {StepAllocation} [allocation]
 * @returns {{ need: number, exclusive: boolean, env: NodeJS.ProcessEnv }}
 */
export function stepResources(step, total, processEnv = process.env, allocation) {
    if (step.alone) {
        // Browser screen sweeps launch SwiftShader Chromium processes, so keep them strictly exclusive on every host
        if (step.script === "test:browser" || total < 10) return { need: total, exclusive: true, env: {} }
        // High-core local machine: Allocate strictly over half of the 65% CPU budget so unit and process suites never
        // overlap each other, while critical-path build and package work shares the remaining slots within the host ceiling
        const baseNeed = Math.floor(total / 2) + 1
        const workerCap = step.script === "test:processes" ? 10 : 16
        const need = expandStepNeed(baseNeed, total, allocation, workerCap)
        const env = processEnv.VITEST_MAX_WORKERS
            ? {}
            : { VITEST_MAX_WORKERS: String(need), FLUXERLY_VITEST_SCOPED: "1" }
        return { need, exclusive: false, env }
    }
    const baseNeed = Math.max(1, Math.min(total, step.weight ?? 1))
    const isScalable = step.name === "sdk build" || (step.script !== undefined && scalableScripts.has(step.script))
    const need = isScalable ? expandStepNeed(baseNeed, total, allocation) : baseNeed
    /** @type {NodeJS.ProcessEnv} */
    const env = {}
    if (total < 4) return { need, exclusive: false, env }
    if (step.script === "test:package" && !processEnv.FLUXERLY_PACKAGE_CONCURRENCY) {
        env.FLUXERLY_PACKAGE_CONCURRENCY = String(Math.min(4, Math.max(need, Math.floor(total / 2))))
    }
    if (step.script === "test:search" && !processEnv.FLUXERLY_SEARCH_WORKERS) {
        env.FLUXERLY_SEARCH_WORKERS = String(Math.max(1, Math.min(6, Math.max(baseNeed + 1, need))))
    }
    const isGoCompiler = step.name === "sdk build" || (step.script !== undefined && goCompilerScripts.has(step.script))
    if (isGoCompiler && !processEnv.GOMAXPROCS) {
        env.GOMAXPROCS = String(Math.max(2, Math.min(total, Math.max(baseNeed * 2, need))))
    }
    if (step.script === "lint:code" && !processEnv.RAYON_NUM_THREADS) {
        env.RAYON_NUM_THREADS = String(Math.max(2, Math.min(total, Math.max(baseNeed * 2, need))))
    }
    return { need, exclusive: false, env }
}

/**
 * Selects the check steps for the given groups, or every non-public step when none are requested
 * @param {string[]} groups
 * @param {{ all?: boolean }} [options]
 */
export function selectedSteps(groups, options = {}) {
    const all = Boolean(options.all)
    const unknown = groups.filter((group) => !steps.some((step) => step.group === group))
    if (unknown.length > 0)
        throw new Error(`Unknown check group ${unknown.join(", ")}. Groups: contributions, release, sdk, web, public`)
    return steps.filter(
        (step) =>
            (all || !step.allOnly) && (groups.length === 0 ? step.group !== "public" : groups.includes(step.group)),
    )
}

/**
 * Validates and builds the deduplicated dependency graph for a step list
 * @param {Step[]} selected
 */
function buildDag(selected) {
    /** @type {Set<string>} */
    const names = new Set()
    for (const step of selected) {
        if (names.has(step.name)) throw new Error(`Duplicate check step ${step.name}`)
        names.add(step.name)
    }
    const nodes = selected.map((step) => ({
        step,
        after: (step.after ?? []).filter((dependency) => names.has(dependency)),
    }))
    const dependenciesByName = new Map(nodes.map(({ step, after }) => [step.name, after]))
    /** @type {Map<string, 1 | 2>} */
    const state = new Map()
    /** @param {string} name */
    const visit = (name) => {
        const current = state.get(name)
        if (current === 1) throw new Error(`Circular check dependency involving ${name}`)
        if (current === 2) return
        state.set(name, 1)
        for (const dependency of dependenciesByName.get(name) ?? []) visit(dependency)
        state.set(name, 2)
    }
    for (const name of names) visit(name)
    return { steps: selected, names, nodes }
}

/**
 * Builds the deduplicated dependency graph for the selected check steps
 * @param {string[]} [groups]
 * @param {{ all?: boolean }} [options]
 */
export function planCheckDag(groups = [], options = {}) {
    return buildDag(selectedSteps(groups, options))
}

/**
 * Checks whether projects/sdk/dist is missing or older than any SDK TypeScript source or manifest file
 * @param {string} [root]
 */
export function sdkBuildNeeded(root = workspace) {
    const sdkDir = join(root, "sdk")
    const entryJs = join(sdkDir, "dist/index.js")
    const entryDts = join(sdkDir, "dist/index.d.ts")
    if (!existsSync(entryJs) || !existsSync(entryDts)) return true
    // Incremental sdk/scripts/build.js refreshes dist/index.js on every build, even when only internal files change
    const distMtime = statSync(entryJs).mtimeMs
    for (const configFile of ["package.json", "tsconfig.json"]) {
        const full = join(sdkDir, configFile)
        if (existsSync(full) && statSync(full).mtimeMs > distMtime) return true
    }
    for (const source of globSync("src/**/*.ts", { cwd: sdkDir })) {
        const normalized = source.replaceAll("\\", "/")
        const stem = normalized.replace(/^src\//, "dist/").replace(/\.ts$/, "")
        if (!existsSync(join(sdkDir, `${stem}.js`)) || !existsSync(join(sdkDir, `${stem}.d.ts`))) return true
        if (statSync(join(sdkDir, normalized)).mtimeMs > distMtime) return true
    }
    return false
}

const parityContractFiles = [
    "tests/contract/rest-routes.test.ts",
    "tests/contract/openapi-conformance.test.ts",
    "tests/contract/gateway-docs.test.ts",
    "tests/contract/gateway-types.test.ts",
    "tests/contract/conformance-fields-inventory.test.ts",
]

const fastContractFallbackFiles = [
    "tests/contract/rest-routes.test.ts",
    "tests/contract/openapi-conformance.test.ts",
    "tests/contract/gateway-types.test.ts",
    "tests/contract/conformance-fields-inventory.test.ts",
]

const sdkUnitProjects = ["--project", "sdk", "--project", "sdk-shared-reset", "--project", "sdk-isolated"]
const shapeSnapshotPath = "projects/sdk/tests/contract/conformance-fields-shapes.snapshot.txt"

/**
 * Returns a clear notice when the public shape snapshot changed without a matching changeset file
 * @param {string[]} [files]
 */
export function docsGateChangesetNotice(files = changedFiles()) {
    if (!files.includes(shapeSnapshotPath)) return null
    const hasChangeset = files.some((file) => /^projects\/\.changeset\/(?!README\.md$).+\.md$/.test(file))
    if (hasChangeset) return null
    return `Notice: Public shape snapshot ${shapeSnapshotPath} changed without a projects/.changeset/*.md file`
}

/**
 * @typedef {{
 *   files?: string[],
 *   workspaceRoot?: string,
 *   repoDir?: string,
 *   baseRef?: string,
 *   buildSdk?: boolean,
 *   hasFluxerParity?: boolean,
 *   webDistExists?: boolean,
 * }} PresetOptions
 */

/**
 * @param {PresetOptions} options
 */
function planParityPreset(options) {
    const workspaceRoot = options.workspaceRoot ?? workspace
    const needBuild = options.buildSdk ?? sdkBuildNeeded(workspaceRoot)
    const hasFluxerParity =
        options.hasFluxerParity ?? existsSync(join(workspaceRoot, "sdk/tests/contract/fluxer-parity.test.ts"))
    const parityTests = [...parityContractFiles, ...(hasFluxerParity ? ["tests/contract/fluxer-parity.test.ts"] : [])]
    /** @type {Step[]} */
    const selected = [
        ...(needBuild
            ? [{ name: "sdk build", group: "sdk", folder: "sdk", script: "build", weight: 3, priority: 100 }]
            : []),
        {
            name: "sdk parity tests",
            group: "sdk",
            folder: "sdk",
            pnpm: ["exec", "vitest", "run", ...parityTests],
            after: ["sdk build"],
            weight: 3,
            priority: 90,
        },
        {
            name: "sdk pin test",
            group: "sdk",
            folder: "sdk",
            pnpm: ["exec", "vitest", "run", "tests/unit/triage-command.test.ts", "-t", "fluxer-pin matches manifest"],
            after: ["sdk build"],
            weight: 1,
            priority: 85,
        },
        {
            name: "web parity tests",
            group: "web",
            folder: "web",
            node: [
                "--import",
                "../scripts/no-fluxer-network.mjs",
                "--test",
                "tests/fluxer-pin.test.ts",
                "tests/endpoints.test.ts",
            ],
            after: ["sdk build"],
            weight: 1,
            priority: 85,
        },
    ]
    return buildDag(selected)
}

/**
 * @param {PresetOptions} options
 */
function planSdkFastPreset(options) {
    const workspaceRoot = options.workspaceRoot ?? workspace
    const repoDir = options.repoDir ?? repoRoot
    const files = options.files ?? changedFiles(repoDir)
    const hasSdkChanges = files.some((file) => file.startsWith("projects/sdk/"))
    const hasFluxerParity =
        options.hasFluxerParity ?? existsSync(join(workspaceRoot, "sdk/tests/contract/fluxer-parity.test.ts"))
    const base = options.baseRef ?? (hasSdkChanges ? diffBase(repoDir) : "HEAD")
    const vitestArgs = hasSdkChanges
        ? ["exec", "vitest", "run", ...sdkUnitProjects, "--changed", base, "--passWithNoTests"]
        : [
              "exec",
              "vitest",
              "run",
              ...sdkUnitProjects,
              ...fastContractFallbackFiles,
              ...(hasFluxerParity ? ["tests/contract/fluxer-parity.test.ts"] : []),
          ]
    /** @type {Step[]} */
    const selected = [
        { name: "sdk build", group: "sdk", folder: "sdk", script: "build", weight: 3, priority: 100 },
        { name: "sdk types", group: "sdk", folder: "sdk", script: "test:types", weight: 3, priority: 90 },
        {
            name: "sdk public contract",
            group: "sdk",
            folder: "sdk",
            script: "test:public-contract",
            after: ["sdk build"],
            weight: 2,
            priority: 80,
        },
        { name: "sdk fast tests", group: "sdk", folder: "sdk", pnpm: vitestArgs, weight: 3, priority: 85 },
    ]
    return buildDag(selected)
}

/**
 * @param {PresetOptions} options
 */
function planWebFastPreset(options) {
    const workspaceRoot = options.workspaceRoot ?? workspace
    const repoDir = options.repoDir ?? repoRoot
    const files = options.files ?? changedFiles(repoDir)
    const needBuild = options.buildSdk ?? sdkBuildNeeded(workspaceRoot)
    const webDistExists = options.webDistExists ?? existsSync(join(workspaceRoot, "web/dist/index.html"))
    const includePlaygroundTs = files.some(
        (file) =>
            file.includes("playground-ts") ||
            file.includes("playground-presets") ||
            file.startsWith("projects/sdk/src/"),
    )
    const webTests = globSync("tests/*.test.{ts,js}", { cwd: join(workspaceRoot, "web") })
        .map((path) => path.replaceAll("\\", "/"))
        .filter((path) => includePlaygroundTs || !/^tests\/playground-ts.*\.test\.ts$/.test(path))
        .toSorted()
    const prepareStep = webDistExists
        ? {
              name: "web generate",
              group: "web",
              folder: "web",
              script: "generate",
              after: ["sdk build"],
              weight: 2,
              priority: 95,
          }
        : {
              name: "web build",
              group: "web",
              folder: "web",
              script: "build",
              after: ["sdk build"],
              weight: 3,
              priority: 95,
          }
    /** @type {Step[]} */
    const selected = [
        ...(needBuild
            ? [{ name: "sdk build", group: "sdk", folder: "sdk", script: "build", weight: 3, priority: 100 }]
            : []),
        prepareStep,
        {
            name: "web types",
            group: "web",
            folder: "web",
            script: webDistExists ? "check:types" : "check:types:nosync",
            after: [prepareStep.name],
            weight: 2,
            priority: 85,
        },
        {
            name: "web fast tests",
            group: "web",
            folder: "web",
            node: ["--import", "../scripts/no-fluxer-network.mjs", "--test", ...webTests],
            after: [prepareStep.name],
            weight: 2,
            priority: 80,
        },
    ]
    return buildDag(selected)
}

function planDocsGatePreset() {
    /** @type {Step[]} */
    const selected = [
        { name: "sdk build", group: "sdk", folder: "sdk", script: "build", weight: 3, priority: 100 },
        {
            name: "sdk public contract",
            group: "sdk",
            folder: "sdk",
            script: "test:public-contract",
            after: ["sdk build"],
            weight: 2,
            priority: 85,
        },
        {
            name: "web generate",
            group: "web",
            folder: "web",
            script: "generate",
            after: ["sdk build"],
            weight: 2,
            priority: 90,
        },
        { name: "docs links", group: "contributions", folder: ".", script: "lint:docs-links", weight: 1, priority: 50 },
        {
            name: "agent docs sync",
            group: "contributions",
            folder: ".",
            node: ["scripts/sync-agent-docs.mjs", "--check"],
            weight: 1,
            priority: 50,
        },
        { name: "repo dashes", group: "contributions", folder: ".", script: "lint:dashes", weight: 1, priority: 40 },
        { name: "sdk lint dashes", group: "sdk", folder: "sdk", script: "lint:dashes", weight: 1, priority: 40 },
        {
            name: "web dashes",
            group: "web",
            folder: "web",
            node: ["../scripts/em-dashes.mjs", "."],
            weight: 1,
            priority: 40,
        },
    ]
    return buildDag(selected)
}

/**
 * Builds the dependency graph for a fast inner-loop preset
 * @param {string} preset
 * @param {PresetOptions} [options]
 */
export function planPresetDag(preset, options = {}) {
    if (preset === "parity") return planParityPreset(options)
    if (preset === "sdk-fast") return planSdkFastPreset(options)
    if (preset === "web-fast") return planWebFastPreset(options)
    if (preset === "docs-gate") return planDocsGatePreset()
    throw new Error(`Unknown check preset ${preset}. Presets: parity, sdk-fast, web-fast, docs-gate`)
}

/**
 * Computes transitive dependents for every step in a planned DAG
 * @param {ReturnType<typeof buildDag>} dag
 */
function buildDescendantsMap(dag) {
    /** @type {Map<string, string[]>} */
    const directDependents = new Map(dag.steps.map((step) => [step.name, []]))
    for (const { step, after } of dag.nodes) {
        for (const dep of after) directDependents.get(dep)?.push(step.name)
    }
    /** @type {Map<string, Set<string>>} */
    const descendantsByName = new Map()
    /** @param {string} name @returns {Set<string>} */
    const descendantsOf = (name) => {
        const cached = descendantsByName.get(name)
        if (cached) return cached
        /** @type {Set<string>} */
        const found = new Set()
        for (const child of directDependents.get(name) ?? []) {
            found.add(child)
            for (const nested of descendantsOf(child)) found.add(nested)
        }
        descendantsByName.set(name, found)
        return found
    }
    for (const step of dag.steps) descendantsOf(step.name)
    return descendantsOf
}

/**
 * Executes a planned check DAG with live failure excerpts and optional fail-fast cancellation
 * @param {ReturnType<typeof buildDag>} dag
 * @param {{ failFast?: boolean, cwd?: string, log?: (line: string) => void, resultsFile?: string }} [options]
 */
export async function runDag(dag, options = {}) {
    const { steps: selected, names } = dag
    const failFast = Boolean(options.failFast)
    const cwdRoot = options.cwd ?? workspace
    const log = options.log ?? console.log
    const resultsFile = options.resultsFile ?? process.env.CHECK_RESULTS_FILE
    const started = Date.now()
    const descendantsOf = buildDescendantsMap(dag)
    // Every step's result exists before any step starts, so a step waits for the steps it needs wherever they are listed
    const results = new Map(selected.map((step) => [step.name, Promise.withResolvers()]))
    /** @type {{ name: string, output: string }[]} */
    const failed = []
    /** @type {string[]} */
    const skipped = []
    /** @type {Map<string, { name: string, result: string, ms: number, command: string, error?: string, blockedBy?: string }>} */
    const report = new Map()
    /** @type {Map<string, import("node:child_process").ChildProcess>} */
    const runningChildren = new Map()
    /** @type {Set<string>} */
    const cancelledByFailFast = new Set()
    /** @type {string | undefined} */
    let firstFailure

    // Slot budget scales from availableParallelism(): Gentle on 2 to 4 cores, capped near 65% on multi-core local hosts,
    // and full-runner on CI. Non-exclusive steps fill free slots ahead of waiting exclusive steps so builds and lints
    // never stall behind an exclusive test suite, while exclusive steps still run in FIFO order once all slots are free
    const total = cpuBudget({ envVar: "FLUXERLY_CHECK_SLOTS" })
    let free = total
    const unfinished = new Set(selected.map((step) => step.name))
    const active = new Set()

    /** @param {Step} step */
    const siblingAllocationFor = (step) => {
        const blockedOnSelf = descendantsOf(step.name)
        let siblingDemand = 0
        let hasHeavySibling = false
        for (const other of selected) {
            if (other.name === step.name || !unfinished.has(other.name) || active.has(other.name)) continue
            if (blockedOnSelf.has(other.name)) continue
            // Exclusive browser sweeps wait for full machine drain and never contend for sibling slots
            if (other.script === "test:browser") continue
            // Vitest alone steps never overlap each other, so exclude sibling alone steps when sizing a Vitest suite
            if (step.alone && other.alone) continue
            const otherNeed = stepResources(other, total).need
            siblingDemand += otherNeed
            if (other.alone || otherNeed >= 2) hasHeavySibling = true
        }
        return { free, siblingDemand, hasHeavySibling }
    }

    /** @type {{ step: Step, need: number, exclusive: boolean, priority: number, go: (allocated: { need: number, env: NodeJS.ProcessEnv } | null) => void }[]} */
    const queue = []
    const drainQueueOnFailFast = () => {
        while (queue.length > 0) {
            const item = queue.shift()
            item?.go(null)
        }
    }
    const pump = () => {
        if (failFast && firstFailure) {
            drainQueueOnFailFast()
            return
        }
        while (queue.length > 0) {
            let best = -1
            for (let index = 0; index < queue.length; index++) {
                const item = queue[index]
                if (item.need > free || (item.exclusive && free !== total)) continue
                if (best === -1 || item.priority > queue[best].priority) best = index
            }
            if (best === -1) break
            const [next] = queue.splice(best, 1)
            const allocated = stepResources(next.step, total, process.env, siblingAllocationFor(next.step))
            free -= allocated.need
            active.add(next.step.name)
            next.go({ need: allocated.need, env: allocated.env })
        }
    }
    /** @param {Step} step @param {number} need @param {boolean} exclusive @param {number} priority @returns {Promise<{ need: number, env: NodeJS.ProcessEnv } | null>} */
    const slot = (step, need, exclusive, priority) =>
        new Promise((go) => (queue.push({ step, need, exclusive, priority, go }), pump()))
    /** @param {string} name @param {number} need */
    const release = (name, need) => {
        active.delete(name)
        unfinished.delete(name)
        free += need
        pump()
    }
    /** @param {Step} step @param {string} blockedBy */
    const recordSkipped = (step, blockedBy) => {
        unfinished.delete(step.name)
        skipped.push(step.name)
        report.set(step.name, {
            name: step.name,
            result: "skipped",
            ms: 0,
            command: commandOf(step),
            blockedBy,
        })
        pump()
        return false
    }
    /** @param {string} failedName */
    const triggerFailFast = (failedName) => {
        if (!failFast || firstFailure) return
        firstFailure = failedName
        drainQueueOnFailFast()
        for (const [siblingName, child] of runningChildren) {
            if (siblingName === failedName) continue
            cancelledByFailFast.add(siblingName)
            terminateChild(child)
        }
    }

    const forwardSignal = () => {
        for (const child of runningChildren.values()) terminateChild(child)
    }
    if (failFast) {
        process.on("SIGINT", forwardSignal)
        process.on("SIGTERM", forwardSignal)
    }

    /** @param {Step} step @returns {Promise<boolean>} */
    const start = async (step) => {
        const before = (step.after ?? []).filter((name) => names.has(name))
        const passed = await Promise.all(before.map((name) => results.get(name)?.promise))
        if (passed.includes(false)) return recordSkipped(step, before[passed.indexOf(false)])
        if (failFast && firstFailure) return recordSkipped(step, firstFailure)
        const { need: baseNeed, exclusive } = stepResources(step, total)
        const allocated = await slot(step, baseNeed, exclusive, step.priority ?? 0)
        if (!allocated) return recordSkipped(step, firstFailure ?? "fail-fast")
        const from = Date.now()
        const { code, output } = await run(step, resolve(cwdRoot, step.folder), {
            env: allocated.env,
            detached: failFast,
            onSpawn: (child) => {
                runningChildren.set(step.name, child)
                if (failFast && firstFailure) {
                    cancelledByFailFast.add(step.name)
                    terminateChild(child)
                }
            },
        }).finally(() => {
            runningChildren.delete(step.name)
            release(step.name, allocated.need)
        })
        if (cancelledByFailFast.has(step.name)) return recordSkipped(step, firstFailure ?? "fail-fast")
        const ms = Date.now() - from
        log(`${code === 0 ? "passed" : "FAILED"}  ${step.name}  ${seconds(ms)}`)
        if (code !== 0) {
            for (const line of failureExcerpt(output)) log(`  | ${line}`)
            failed.push({ name: step.name, output })
            triggerFailFast(step.name)
        }
        report.set(step.name, {
            name: step.name,
            result: code === 0 ? "passed" : "failed",
            ms,
            command: commandOf(step),
            ...(code === 0 ? {} : { error: failureLine(output) }),
        })
        return code === 0
    }

    try {
        await Promise.all(selected.map((step) => start(step).then((passed) => results.get(step.name)?.resolve(passed))))
    } finally {
        if (failFast) {
            process.off("SIGINT", forwardSignal)
            process.off("SIGTERM", forwardSignal)
        }
    }

    for (const { name, output } of failed) log(`\n--- ${name} ---\n${output.trimEnd()}`)
    const summary = [
        `${selected.length - failed.length - skipped.length} of ${selected.length} checks passed in ${seconds(Date.now() - started)}`,
    ]
    if (failed.length > 0) summary.push(`Failed: ${failed.map(({ name }) => name).join(", ")}`)
    if (skipped.length > 0) {
        summary.push(
            failFast && firstFailure
                ? `Stopped early after ${firstFailure} failed. Not run: ${skipped.join(", ")}`
                : `Not run because a step they need failed: ${skipped.join(", ")}`,
        )
    }
    log(`\n${summary.join("\n")}`)
    if (resultsFile)
        writeFileSync(
            resultsFile,
            JSON.stringify({
                total: Date.now() - started,
                checks: selected.flatMap((step) => report.get(step.name) ?? []),
            }) + "\n",
        )
    return failed.length === 0 && skipped.length === 0
}

/**
 * @param {string[]} groups
 * @param {{ all?: boolean, failFast?: boolean }} [options]
 */
async function check(groups, options = {}) {
    return runDag(planCheckDag(groups, options), { failFast: options.failFast })
}

/**
 * Resolves the merge-base commit with main when available, falling back to HEAD
 * @param {string} [root]
 */
function diffBase(root = repoRoot) {
    for (const main of ["origin/main", "main"]) {
        try {
            const base = execFileSync("git", ["merge-base", "HEAD", main], {
                cwd: root,
                encoding: "utf8",
                stdio: ["ignore", "pipe", "pipe"],
            }).trim()
            if (base) return base
        } catch {
            // The next candidate, and finally HEAD, still covers uncommitted changes
        }
    }
    return "HEAD"
}

/**
 * Lists changed repository paths since the merge-base with main, uncommitted changes and untracked files
 * @param {string} [root]
 */
export function changedFiles(root = repoRoot) {
    const read = (/** @type {string[]} */ args) =>
        execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
            .split("\0")
            .filter(Boolean)
    const from = diffBase(root)
    const names = new Set([
        ...(from === "HEAD" ? [] : read(["diff", "--name-only", "-z", from])),
        ...read(["diff", "--name-only", "-z", "HEAD"]),
        ...read(["ls-files", "--others", "--exclude-standard", "-z"]),
    ])
    return [...names]
}

/**
 * Picks the check groups affected by changed files for fast local iteration
 * @param {string[]} [files]
 */
export function changedGroups(files = changedFiles()) {
    if (files.length === 0) return []
    const groups = new Set()
    for (const file of files) {
        if (
            /^projects\/(?:\.oxlintrc\.json|knip\.jsonc|package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml)$/.test(file)
        ) {
            for (const group of ["sdk", "web", "release", "contributions"]) groups.add(group)
            continue
        }
        if (
            file.startsWith(".github/") ||
            file.startsWith("docs/") ||
            file.startsWith("skills/") ||
            file.startsWith("projects/scripts/") ||
            file.startsWith("projects/.changeset/") ||
            file === "projects/sdk/agents/SKILL.md" ||
            /^(?:AGENTS|REVIEW)\.md$/.test(file)
        )
            groups.add("contributions")
        if (file.startsWith("projects/release/") || file.startsWith("projects/.changeset/")) groups.add("release")
        if (
            file.startsWith("projects/sdk/") ||
            file.startsWith("projects/release/upstream/") ||
            /^projects\/(?:cspell|pnpm-)/.test(file) ||
            /^projects\/scripts\/sync-agent-docs\.(?:mjs|d\.mts)$/.test(file)
        )
            groups.add("sdk")
        if (
            file.startsWith("projects/web/") ||
            file.startsWith("projects/sdk/src/") ||
            file.startsWith("projects/sdk/examples/") ||
            file === "projects/sdk/package.json" ||
            file === "projects/sdk/CHANGELOG.md" ||
            file.startsWith("projects/release/upstream/") ||
            file === "projects/sdk/agents/SKILL.md" ||
            /^projects\/scripts\/sync-agent-docs\.(?:mjs|d\.mts)$/.test(file)
        )
            groups.add("web")
    }
    if (groups.size === 0) groups.add("contributions")
    return [...groups]
}

/**
 * Parses CLI flags and positional check groups
 * @param {string[]} args
 */
export function parseCheckArgs(args) {
    let changed = false
    let all = false
    let failFast = false
    /** @type {string | undefined} */
    let preset
    /** @type {string[]} */
    const requested = []
    for (let index = 0; index < args.length; index++) {
        const arg = args[index]
        if (arg === "--changed") changed = true
        else if (arg === "--all") all = true
        else if (arg === "--fail-fast") failFast = true
        else if (arg === "--preset") {
            const value = args[++index]
            if (!value || value.startsWith("-")) throw new Error("Missing value after --preset")
            if (preset) throw new Error("Pass --preset at most once")
            preset = value
        } else if (arg.startsWith("--preset=")) {
            const value = arg.slice("--preset=".length)
            if (!value) throw new Error("Missing value after --preset=")
            if (preset) throw new Error("Pass --preset at most once")
            preset = value
        } else if (arg.startsWith("-")) {
            throw new Error(`Unknown check option ${arg}`)
        } else {
            requested.push(arg)
        }
    }
    if (changed && (requested.length > 0 || all || preset))
        throw new Error("Use --changed without --all, --preset or explicit group names")
    if (preset && (requested.length > 0 || all)) throw new Error("Use --preset without --all or explicit group names")
    return { changed, all, failFast, preset, requested }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const { changed, all, failFast, preset, requested } = parseCheckArgs(process.argv.slice(2))
    if (preset) {
        const files = changedFiles()
        const dag = planPresetDag(preset, { files })
        const ok = await runDag(dag, { failFast })
        if (preset === "docs-gate") {
            const notice = docsGateChangesetNotice(files)
            if (notice) console.log(`\n${notice}`)
        }
        process.exitCode = ok ? 0 : 1
    } else {
        const groups = changed ? changedGroups() : requested
        if (changed && groups.length === 0) {
            console.log("No changed files to check")
            process.exitCode = 0
        } else {
            if (changed) console.log(`Changed groups: ${groups.join(", ")}`)
            process.exitCode = (await check(groups, { all, failFast })) ? 0 : 1
        }
    }
}
