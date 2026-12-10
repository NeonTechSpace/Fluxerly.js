import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import {
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs"
import { readFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { stripVTControlCharacters } from "node:util"
import { format } from "prettier"
import { goMaxProcsFor, parallelLanes, parsePositiveInt, runBounded } from "../../../scripts/concurrency.mjs"
import { stageReleaseAsync } from "../../scripts/packages.js"
import { authoredGuides } from "../../../web/scripts/docs/guide-files.mjs"
import { javascriptTwin } from "../../../web/scripts/docs/remark-guides.mjs"
import { guideImportSpecifiers } from "./guide-imports.js"
import { assertSubpathImportIsolation } from "./subpath-isolation.js"

const sdk = fileURLToPath(new URL("../../", import.meta.url))
const fixtureDirectory = fileURLToPath(new URL("./consumers/", import.meta.url))
const fluxerNetworkGuard = `--import=${new URL("../../../scripts/no-fluxer-network.mjs", import.meta.url).href}`
const manifest = JSON.parse(readFileSync(join(sdk, "package.json"), "utf8"))

// Secondary example-only tsconfigs skip re-checking library declarations because each consumer's primary tsconfig.json
// and starter-settings-tsconfig.json already verify every shipped .d.ts file with skipLibCheck false
const exampleCompilerOptions = {
    target: "ES2024",
    module: "NodeNext",
    types: ["node"],
    strict: true,
    exactOptionalPropertyTypes: true,
    noUncheckedIndexedAccess: true,
    noEmit: true,
    allowJs: true,
    checkJs: true,
    allowImportingTsExtensions: true,
    erasableSyntaxOnly: true,
    lib: ["ES2024"],
    skipLibCheck: true,
}

/** Compute the compiler environment so parallel TypeScript 7 lanes stay within the GOMAXPROCS budget */
export function packageTscEnv({ baseEnv = process.env, cpus, heavyLimit } = {}) {
    const cpuOptions = cpus === undefined ? {} : { cores: cpus }
    const lanes =
        heavyLimit ??
        parallelLanes({
            envVar: "FLUXERLY_PACKAGE_CONCURRENCY",
            perLaneCores: 3,
            max: 4,
            env: baseEnv,
            ...cpuOptions,
        })
    const incomingGoMaxProcs = parsePositiveInt(baseEnv.GOMAXPROCS)
    const goMaxProcs =
        lanes > 1
            ? incomingGoMaxProcs !== undefined
                ? Math.max(1, Math.floor(incomingGoMaxProcs / lanes))
                : goMaxProcsFor(lanes, { env: baseEnv, ...cpuOptions })
            : undefined
    return goMaxProcs !== undefined ? { ...baseEnv, GOMAXPROCS: String(goMaxProcs) } : baseEnv
}

/** Plan separated compiler, install and lightweight concurrency budgets plus the TypeScript 7 compiler environment */
export function planPackageConcurrency({ baseEnv = process.env, cpus } = {}) {
    const cpuOptions = cpus === undefined ? {} : { cores: cpus }
    // Dynamic lane budgets: 1 lane on 2 to 4 core local hosts, bounded parallel lanes on multi-core and CI.
    // Keep tsc capped at 4 (unless explicitly forced) so TS7 keeps GOMAXPROCS >= 3 on high-core hosts, and cap
    // installs at 3 so concurrent pnpm processes never contend on the store lock
    const tscLimit = parallelLanes({
        envVar: "FLUXERLY_PACKAGE_CONCURRENCY",
        perLaneCores: 3,
        max: 4,
        env: baseEnv,
        ...cpuOptions,
    })
    const lightLimit = parallelLanes({
        envVar: "FLUXERLY_PACKAGE_CONCURRENCY",
        perLaneCores: 2,
        max: 6,
        env: baseEnv,
        ...cpuOptions,
    })
    const installLimit = lightLimit <= 1 ? 1 : Math.min(3, Math.max(2, lightLimit))
    const tscEnv = packageTscEnv({ baseEnv, cpus, heavyLimit: tscLimit })
    return { tscLimit, installLimit, lightLimit, tscEnv }
}

const offlineCacheMissPattern =
    /\b(?:ERR_PNPM_NO_OFFLINE_META|ERR_PNPM_NO_OFFLINE_TARBALL|ERR_PNPM_FETCH_404)\b|\bERR_PNPM_TARBALL_SIBLING_FETCH_FAILED\b[\s\S]*\boffline mode\b|\b(?:not found in(?: the)? offline store|snapshot not present in local store)\b/i
const nonOfflineInstallFailurePattern =
    /\b(?:ERR_PNPM_PEER_DEP_ISSUES|ERR_PNPM_TARBALL_INTEGRITY|ERR_PNPM_NO_MATCHING_VERSION|ERESOLVE)\b/

/** Return whether a failed --offline pnpm install failed only due to a local offline cache or metadata miss */
export function shouldRetryPreferOffline(errorOutput) {
    if (typeof errorOutput !== "string" || errorOutput.length === 0) return false
    const text = stripVTControlCharacters(errorOutput)
    if (nonOfflineInstallFailurePattern.test(text)) return false
    return offlineCacheMissPattern.test(text)
}

/** Verify a TypeScript 7 installation resolved its optional host platform binary, which --offline can silently skip */
export function hasInstalledTypescriptPlatformBinary(directory, platform = process.platform, arch = process.arch) {
    const manifestPath = join(directory, "node_modules/typescript/package.json")
    if (!existsSync(manifestPath)) return false
    try {
        createRequire(realpathSync(manifestPath)).resolve(`@typescript/typescript-${platform}-${arch}/package.json`)
        return true
    } catch {
        return false
    }
}

/** Plan deduplicated example tsconfig definitions for one packed consumer */
export function planExampleTsconfigs({
    consumer,
    guideTypescriptFiles = [],
    guideJavascriptFiles = [],
    repositoryExamples = {},
    runBotFiles = [],
    additionalExamples = [],
    strictTypescriptFiles = [...guideTypescriptFiles, ...(repositoryExamples.typescript ?? [])],
    hasJavascriptTooling = false,
    starterOptions,
} = {}) {
    // Authored documentation snippets, runnable bot examples and the default checked-JS tooling fixture share identical
    // strict Node-only options including erasableSyntaxOnly
    const strictExampleFiles = [
        ...strictTypescriptFiles,
        ...runBotFiles,
        ...additionalExamples,
        ...(hasJavascriptTooling ? ["javascript-tooling.js"] : []),
    ]
    const uncheckedJavascriptFiles = [...guideJavascriptFiles, ...(repositoryExamples.javascriptTests ?? [])]
    const candidates = [
        {
            config: "guide-and-example-typescript-tsconfig.json",
            files: strictExampleFiles,
            compilerOptions: exampleCompilerOptions,
        },
        // Parameter annotations exist only in the TypeScript source, whose strict check covers them
        {
            config: "repository-example-javascript-tsconfig.json",
            files: repositoryExamples.javascript ?? [],
            compilerOptions: { ...exampleCompilerOptions, noImplicitAny: false },
        },
        // Authored guide JavaScript and JavaScript test variants are checked for syntax and imports while their
        // TypeScript counterparts are strict
        {
            config: "guide-and-example-javascript-unchecked-tsconfig.json",
            files: uncheckedJavascriptFiles,
            compilerOptions: { ...exampleCompilerOptions, checkJs: false },
        },
    ]
    if (starterOptions !== undefined) {
        candidates.push({
            config: "starter-settings-tsconfig.json",
            files: strictTypescriptFiles,
            compilerOptions: starterOptions,
        })
    }
    return candidates
        .filter(({ files }) => files.length > 0)
        .map(({ config, files, compilerOptions }) => ({
            config,
            path: consumer === undefined ? config : join(consumer, config),
            tsconfig: { compilerOptions, files },
        }))
}

/** Plan the single combined pnpm add argument list for one fluxerly init starter template */
export function planInitInstallArgs(template, tarball, packageManifest = manifest) {
    const effectVersion = packageManifest.peerDependencies.effect.replace(/^\^/, "")
    const dependencies = [`file:${tarball.replaceAll("\\", "/")}`]
    if (template === "effect") dependencies.push(`effect@${effectVersion}`)
    if (template !== "js") {
        // The pinned SDK types and compiler keep this check reproducible where the printed step takes
        // the latest
        dependencies.push(
            `@types/node@${packageManifest.devDependencies["@types/node"]}`,
            `typescript@${packageManifest.devDependencies.typescript}`,
        )
    }
    return ["add", ...dependencies, "--prefer-offline", "--ignore-scripts"]
}

function withFluxerNetworkGuard(env = process.env) {
    const existing = env.NODE_OPTIONS?.trim()
    if (existing?.includes(fluxerNetworkGuard)) return env
    return { ...env, NODE_OPTIONS: existing ? `${existing} ${fluxerNetworkGuard}` : fluxerNetworkGuard }
}

function createSemaphore(limit) {
    let free = Math.max(1, limit)
    const queue = []
    return async (work, priority = 0) => {
        if (free > 0) {
            free -= 1
        } else {
            await new Promise((done) => {
                const index = queue.findIndex((entry) => entry.priority < priority)
                if (index === -1) queue.push({ priority, done })
                else queue.splice(index, 0, { priority, done })
            })
        }
        try {
            return await work()
        } finally {
            const next = queue.shift()
            if (next) next.done()
            else free += 1
        }
    }
}

// SDK log records and supervised child lines from passing consumers stay out of the report
const sdkOutputLine =
    /^(?:\[(?:shard \d+|child [^\]\n]+)\] |\{"time":"[^"]+","level":"[a-z]+","category":"[a-z]+","code":"|Fluxerly [^\n]* failed: )/
// Effect's logger prints a native client's record as a header followed by indented stack and field lines
const effectRecordHeader = /^\[\d{2}:\d{2}:\d{2}\.\d{3}\] [A-Z]+ \(#\d+\):/

function withoutSdkOutput(text) {
    let insideRecord = false
    return text
        .split(/(?<=\n)/)
        .filter((line) => {
            if (effectRecordHeader.test(line)) insideRecord = true
            else if (insideRecord && !/^(?:\s|\}\r?\n?$)/.test(line)) insideRecord = false
            return !insideRecord && !sdkOutputLine.test(line)
        })
        .join("")
}

/** Run a command and return its standard output. A failure carries everything the command printed, SDK records included */
function runRaw(command, args, cwd, timeout = 120_000, env = process.env) {
    return new Promise((done, fail) => {
        const child = spawn(command, args, {
            cwd,
            env: withFluxerNetworkGuard(env),
            windowsHide: true,
        })
        const stdoutChunks = []
        const stderrChunks = []
        let timedOut = false
        let settled = false
        const timer = setTimeout(() => {
            timedOut = true
            child.kill()
        }, timeout)
        child.stdout.on("data", (chunk) => stdoutChunks.push(chunk))
        child.stderr.on("data", (chunk) => stderrChunks.push(chunk))
        const finish = (error, status, signal) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            const stdout = Buffer.concat(stdoutChunks).toString("utf8")
            const stderr = Buffer.concat(stderrChunks).toString("utf8")
            const failure =
                error ?? (timedOut ? Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" }) : undefined)
            if (failure || status !== 0) {
                const outcome = failure ? String(failure) : `exit ${status ?? signal}`
                fail(
                    Object.assign(
                        new Error(
                            `Command failed (${outcome}): ${[command, ...args].join(" ")}\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`,
                            { cause: failure },
                        ),
                        { status, signal, stdout, stderr },
                    ),
                )
                return
            }
            process.stderr.write(withoutSdkOutput(stderr))
            done(stdout)
        }
        child.on("error", (error) => finish(error, null, null))
        child.on("close", (code, signal) => finish(undefined, code, signal))
    })
}

function examples(source) {
    return [...source.matchAll(/\* ```ts\r?\n([\s\S]*?)\* ```/g)].map((match) =>
        match[1]
            .split(/\r?\n/)
            .map((line) => line.replace(/^\s*\* ?/, ""))
            .join("\n"),
    )
}

function normalizeJavaScriptExample(source) {
    return format(source, { parser: "babel", semi: false, printWidth: 100 })
}

const guideLanguages = new Map([
    ["js", "js"],
    ["javascript", "js"],
    ["ts", "ts"],
    ["typescript", "ts"],
])

function guideCodeBlocks(guides) {
    const blocks = []
    for (const guide of guides) {
        const lines = guide.content.split(/\r?\n/)
        for (let line = 0; line < lines.length; line++) {
            const opening = lines[line].match(/^ {0,3}(`{3,}|~{3,})[ \t]*(js|javascript|ts|typescript)[ \t]*$/i)
            if (!opening) continue
            const language = guideLanguages.get(opening[2].toLowerCase())
            const fence = new RegExp(`^ {0,3}${opening[1][0]}{${opening[1].length},}[ \\t]*$`)
            const end = lines.findIndex((candidate, index) => index > line && fence.test(candidate))
            if (end < 0) throw new Error(`Unclosed ${language} guide example in ${guide.slug}`)
            // A first line such as // bot.ts names the file a reader saves, so a later example can import it
            const name = lines[line + 1]?.match(/^\/\/ ([\w-]+\.(?:js|ts))$/)?.[1]
            blocks.push({
                guide: guide.slug,
                language,
                source: lines.slice(line + 1, end).join("\n"),
                line: line + 1,
                ...(name === undefined ? {} : { name }),
            })
            line = end
        }
    }
    return blocks
}

// A program may import an entry point together with its testing entry point, but not both API styles
const entryPointKinds = new Map([
    [manifest.name, "default"],
    [`${manifest.name}/testing`, "default"],
    [`${manifest.name}/effect`, "effect"],
    [`${manifest.name}/effect/testing`, "effect"],
])
const sharedSubpathNames = ["core", "edge", "preflight", "panels", "bulk", "health", "otel"]
const sharedSubpathSpecifiers = new Set(sharedSubpathNames.map((name) => `${manifest.name}/${name}`))
const publicExportSpecifiers = [
    manifest.name,
    `${manifest.name}/effect`,
    `${manifest.name}/testing`,
    `${manifest.name}/effect/testing`,
    ...sharedSubpathSpecifiers,
]

function entryPointKind(imports, location) {
    const entries = new Set([...imports].flatMap((specifier) => entryPointKinds.get(specifier) ?? []))
    if (entries.size === 0 && [...imports].some((specifier) => sharedSubpathSpecifiers.has(specifier))) return "default"
    if (entries.size !== 1) throw new Error(`Example must import public SDK entry points of one kind: ${location}`)
    return entries.values().next().value
}

function guideImportKind(example) {
    return entryPointKind(example.imports, `${example.guide}:${example.line}`)
}

function exportedBotDefinitions(source) {
    return [...source.matchAll(/^export\s+const\s+bot\s*=\s*defineBot\(/gm)]
}

/** Declaration files reachable from one packed entry point, and the external modules each one imports */
function declarationImports(installed, entry) {
    const reached = new Map()
    const visit = (file) => {
        if (reached.has(file)) return
        const external = []
        reached.set(file, external)
        const text = readFileSync(file, "utf8")
        for (const [, specifier] of text.matchAll(/(?:\bfrom\s+|\bimport\(\s*|^import\s+)["']([^"']+)["']/gm)) {
            const local = specifier.startsWith("#sdk/")
                ? join(installed, "dist", `${specifier.slice("#sdk/".length)}.d.ts`)
                : specifier.startsWith(".")
                  ? resolve(dirname(file), specifier.replace(/\.js$/, ".d.ts"))
                  : undefined
            if (local === undefined) external.push(specifier)
            else {
                assert.ok(existsSync(local), `${relative(installed, file)} imports missing ${specifier}`)
                visit(local)
            }
        }
    }
    visit(join(installed, "dist", `${entry}.d.ts`))
    return reached
}

// Default consumers compile without Effect's declarations, so no default declaration may reach the effect package
function assertDefaultDeclarationsAvoidEffect(installed) {
    const reached = new Map([
        ...declarationImports(installed, "index"),
        ...declarationImports(installed, "testing"),
        ...declarationImports(installed, "core"),
        ...declarationImports(installed, "edge"),
        ...declarationImports(installed, "health"),
        ...declarationImports(installed, "otel"),
    ])
    const offenders = [...reached].flatMap(([file, external]) =>
        external
            .filter((specifier) => specifier === "effect" || specifier.startsWith("effect/"))
            .map((specifier) => `${relative(installed, file)} -> ${specifier}`),
    )
    assert.deepEqual(offenders, [], "Default declarations must not import effect")
    // Guard the walk itself: The native entry point must reach effect through the same traversal
    assert.ok(
        [...declarationImports(installed, "effect").values()].some((external) => external.includes("effect")),
        "Declaration import walk did not find the native entry point's effect import",
    )
}

async function main() {
    const require = createRequire(import.meta.url)
    const compiler = join(dirname(require.resolve("typescript/package.json")), "bin/tsc")
    const pnpm = process.env.npm_execpath
    assert.ok(pnpm, "Run the package check through pnpm run test:package")
    console.log(`Packed consumer check runtime: Node ${process.version}`)

    const { tscLimit, installLimit, lightLimit, tscEnv } = planPackageConcurrency({ baseEnv: process.env })

    const tscSlot = createSemaphore(tscLimit)
    const installSlot = createSemaphore(installLimit)
    const lightSlot = createSemaphore(lightLimit)

    // Scale per-process GOMAXPROCS based on remaining tsc jobs so tail compilations are not capped at a 4-way split
    let remainingTscJobs = 0
    const currentTscEnv = () => {
        const activeLanes = Math.max(1, Math.min(tscLimit, remainingTscJobs || tscLimit))
        return activeLanes === tscLimit ? tscEnv : packageTscEnv({ baseEnv: process.env, heavyLimit: activeLanes })
    }

    const runLight = (command, args, cwd, timeout = 120_000, env = process.env) =>
        lightSlot(() => runRaw(command, args, cwd, timeout, env))
    const runTsc = (command, args, cwd, timeout = 120_000, env, priority = 0) =>
        tscSlot(async () => {
            try {
                return await runRaw(command, args, cwd, timeout, env ?? currentTscEnv())
            } finally {
                if (remainingTscJobs > 0) remainingTscJobs -= 1
            }
        }, priority)
    const runInstall = (command, args, cwd, timeout = 120_000, env = process.env, priority = 0) =>
        installSlot(() => runRaw(command, args, cwd, timeout, env), priority)
    const runCompiler = (args, cwd, timeout = 120_000, priority = 0) =>
        runTsc(process.execPath, [compiler, ...args], cwd, timeout, undefined, priority)

    function packageManager(args, cwd, timeout = 120_000, { lane = "tsc", env, priority = 0 } = {}) {
        const runner =
            lane === "install"
                ? (command, commandArgs) => runInstall(command, commandArgs, cwd, timeout, env ?? process.env, priority)
                : lane === "light"
                  ? (command, commandArgs) => runLight(command, commandArgs, cwd, timeout, env ?? process.env)
                  : (command, commandArgs) => runTsc(command, commandArgs, cwd, timeout, env, priority)
        return /\.[cm]?js$/.test(pnpm) ? runner(process.execPath, [pnpm, ...args]) : runner(pnpm, args)
    }

    const disableVersionManagement = "--config.manage-package-manager-versions=false"
    async function installPackageManager(baseArgs, cwd, { priority = 0, verify } = {}) {
        const withFlag = (args) =>
            args.includes(disableVersionManagement) ? args : [...args, disableVersionManagement]
        const preferOfflineArgs = withFlag(baseArgs)
        if (process.env.FLUXERLY_PACKAGE_OFFLINE === "0") {
            return packageManager(preferOfflineArgs, cwd, 120_000, { lane: "install", priority })
        }
        const offlineArgs = withFlag(baseArgs.map((arg) => (arg === "--prefer-offline" ? "--offline" : arg)))
        try {
            const output = await packageManager(offlineArgs, cwd, 120_000, { lane: "install", priority })
            if (verify !== undefined && !verify()) {
                // pnpm --offline exits 0 even when an optional platform binary (such as TypeScript 7's native
                // compiler) lacks offline metadata. Clear the incomplete install and retry with --prefer-offline
                rmSync(join(cwd, "pnpm-lock.yaml"), { force: true })
                rmSync(join(cwd, "node_modules"), { recursive: true, force: true })
                return await packageManager(preferOfflineArgs, cwd, 120_000, { lane: "install", priority })
            }
            return output
        } catch (error) {
            const output = `${error?.stdout ?? ""}\n${error?.stderr ?? ""}\n${error?.message ?? ""}`
            if (!shouldRetryPreferOffline(output)) throw error
            return packageManager(preferOfflineArgs, cwd, 120_000, { lane: "install", priority })
        }
    }

    const checkedExampleSources = new Map()

    function rememberExample(consumer, example) {
        const checked = checkedExampleSources.get(consumer) ?? new Set()
        checked.add(example.replaceAll("\r\n", "\n").trim())
        checkedExampleSources.set(consumer, checked)
    }

    /** Write the authored examples a consumer runs, or rewrites for the other entry point, under stable file names */
    function writeNamedExampleFixtures(consumer, source, fixtures) {
        const authoredExamples = examples(source)
        for (const {
            name,
            matches,
            file = (index) => `${name}-${index}.ts`,
            rewrite = (example) => example,
        } of fixtures) {
            const selected = authoredExamples.filter(matches)
            assert.ok(selected.length > 0, `Missing the ${name} documentation example`)
            for (const [index, example] of selected.entries()) {
                const rewritten = rewrite(example)
                writeFileSync(join(consumer, file(index)), rewritten)
                rememberExample(consumer, rewritten)
            }
        }
    }

    const sourceFileExamples = readdirSync(join(sdk, "src"), { recursive: true })
        .map((file) => file.replaceAll("\\", "/"))
        .filter((file) => file.endsWith(".ts"))
        .toSorted()
        .map((owner) => ({ owner, examples: examples(readFileSync(join(sdk, "src", owner), "utf8")) }))

    function writeAdditionalDocumentationExamples(consumer, kind) {
        const files = []
        for (const { owner, examples: ownerExamples } of sourceFileExamples) {
            for (const [index, example] of ownerExamples.entries()) {
                // Compile each example as authored, against its actual public entry point, without rewriting its API usage
                const native = /from\s+["'](?:effect|@neontechspace\/fluxerly\/effect)["']/.test(example)
                if (native !== (kind === "effect")) continue
                if (checkedExampleSources.get(consumer)?.has(example.replaceAll("\r\n", "\n").trim())) continue
                const file = `additional-documentation-${owner.slice(0, -3).replaceAll("/", "-")}-${index}.ts`
                writeFileSync(join(consumer, file), `${example}\nexport {}\n`)
                rememberExample(consumer, example)
                files.push(file)
            }
        }
        return files
    }

    let websiteGuides = []
    let authoredGuideExamples = []
    let repositoryExamples = []

    async function prepareDocumentation() {
        const loadGuides = async () => {
            const guides = await authoredGuides()
            const parsed = await Promise.all(
                guideCodeBlocks(guides).map(async (example) => {
                    const imports = await guideImportSpecifiers(example.source)
                    return { ...example, imports, kind: guideImportKind({ ...example, imports }) }
                }),
            )
            // A relative import names a file that an example of the same guide declares with its first line, such as // bot.ts
            for (const example of parsed) {
                assert.ok(
                    example.name === undefined ||
                        parsed.filter((other) => other.guide === example.guide && other.name === example.name)
                            .length === 1,
                    `${example.guide} names more than one example ${example.name}`,
                )
                for (const specifier of example.imports) {
                    if (!specifier.startsWith(".")) continue
                    const named = parsed.find(
                        (candidate) => candidate.guide === example.guide && `./${candidate.name}` === specifier,
                    )
                    assert.ok(
                        named,
                        `${example.guide}:${example.line} imports ${specifier}, which no example of that guide names`,
                    )
                    assert.equal(
                        named.kind,
                        example.kind,
                        `${example.guide}:${example.line} imports an example of the other API`,
                    )
                }
            }
            return { guides, parsed }
        }

        const loadRepositoryExamples = async () => {
            // Standalone example programs stay in the repository. The shipped starters are checked separately below
            const exampleRoot = join(sdk, "examples")
            const loaded = await Promise.all(
                readdirSync(exampleRoot, { withFileTypes: true })
                    .filter((entry) => entry.isDirectory() && entry.name !== "starter")
                    .flatMap((entry) =>
                        readdirSync(join(exampleRoot, entry.name))
                            .filter((file) => /\.(?:js|ts)$/.test(file))
                            .map((file) => ({ folder: entry.name, file })),
                    )
                    .toSorted((left, right) =>
                        `${left.folder}/${left.file}`.localeCompare(`${right.folder}/${right.file}`),
                    )
                    .map(async ({ folder, file }) => {
                        const source = readFileSync(join(exampleRoot, folder, file), "utf8")
                        const imports = await guideImportSpecifiers(source)
                        const location = `examples/${folder}/${file}`
                        return {
                            folder,
                            file,
                            source,
                            language: file.slice(-2),
                            kind: entryPointKind(imports, location),
                            // A test such as bot.test.ts imports its bot by a relative path, and the bot's own test runs it
                            test: /\.test\.(?:js|ts)$/.test(file),
                        }
                    }),
            )
            assert.ok(
                loaded.some((example) => !example.test),
                "Expected repository example programs outside examples/starter",
            )

            // Blank lines are layout only. The TypeScript to JavaScript conversion drops them, and bot.js may keep them for reading
            const javascriptProgram = async (source) =>
                (await normalizeJavaScriptExample(source)).replaceAll(/\n(?:[ \t]*\n)+/g, "\n")
            // A relative import of a .ts file, such as a test's ./bot.ts, names the matching .js file in the JavaScript variant
            const javascriptVariant = (source) =>
                javascriptTwin(source).replace(/(["']\.\.?\/[^"']+)\.ts(["'])/g, "$1.js$2")
            const pairedExamples = loaded.filter(
                (example) =>
                    example.language === "ts" &&
                    loaded.some(
                        (other) => other.folder === example.folder && other.file === `${example.file.slice(0, -3)}.js`,
                    ),
            )
            await Promise.all(
                pairedExamples.map(async ({ folder, file, source }) => {
                    const javascriptFile = `${file.slice(0, -3)}.js`
                    const javascript = loaded.find(
                        (example) => example.folder === folder && example.file === javascriptFile,
                    )
                    assert.equal(
                        await javascriptProgram(javascript.source),
                        await javascriptProgram(javascriptVariant(source)),
                        `examples/${folder}/${javascriptFile} must be the JavaScript variant of ${file}`,
                    )
                }),
            )
            return { loaded, pairedExamples }
        }

        const [{ guides, parsed }, { loaded, pairedExamples }] = await Promise.all([
            loadGuides(),
            loadRepositoryExamples(),
        ])
        const guideExampleCounts = Object.fromEntries(
            ["default", "effect"].map((kind) => [kind, parsed.filter((example) => example.kind === kind).length]),
        )
        console.log(
            `Authored website guide coverage: ${parsed.length} fenced JavaScript or TypeScript examples across ${guides.length} inventoried guides (${guideExampleCounts.default} default, ${guideExampleCounts.effect} Effect). JavaScript uses checkJs false and TypeScript is strict`,
        )
        const repositoryExampleCounts = Object.fromEntries(
            ["default", "effect"].map((kind) => [kind, loaded.filter((example) => example.kind === kind).length]),
        )
        console.log(
            `Repository example coverage: ${loaded.length} files in ${new Set(loaded.map((example) => example.folder)).size} folders (${repositoryExampleCounts.default} default, ${repositoryExampleCounts.effect} Effect, ${loaded.filter((example) => example.test).length} tests), ${pairedExamples.length} JavaScript files matching their TypeScript. TypeScript is strict, program JavaScript uses checkJs with strict settings except noImplicitAny and test JavaScript uses checkJs false`,
        )
        websiteGuides = guides
        authoredGuideExamples = parsed
        repositoryExamples = loaded
    }

    /** Write each guide's examples into a folder of their own, so named examples can be imported by their file names */
    function writeAuthoredGuideExamples(consumer, kind) {
        const javascript = []
        const typescript = []
        for (const [index, example] of authoredGuideExamples.entries()) {
            if (example.kind !== kind) continue
            const folder = `authored-guide-${example.guide}`
            mkdirSync(join(consumer, folder), { recursive: true })
            const file = `${folder}/${example.name ?? `example-${index + 1}.${example.language}`}`
            writeFileSync(join(consumer, file), example.source)
            const files = example.language === "js" ? javascript : typescript
            files.push(file)
        }
        return { javascript, typescript }
    }

    /** Write each example folder into a folder of its own, so a test imports its bot by the same relative path */
    function writeRepositoryExamples(consumer, kind) {
        const fixtures = { javascript: [], typescript: [], javascriptTests: [], programs: [] }
        for (const example of repositoryExamples) {
            if (example.kind !== kind) continue
            const folder = `repository-example-${example.folder}`
            mkdirSync(join(consumer, folder), { recursive: true })
            const file = `${folder}/${example.file}`
            writeFileSync(join(consumer, file), example.source)
            if (example.language === "ts") fixtures.typescript.push(file)
            else if (example.test) fixtures.javascriptTests.push(file)
            else fixtures.javascript.push(file)
            if (!example.test) fixtures.programs.push({ file, language: example.language })
        }
        return fixtures
    }

    function completeEffectStarter() {
        const starters = authoredGuideExamples.filter((example) => {
            if (example.guide !== "effect-first-bot" || example.language !== "ts" || example.kind !== "effect")
                return false
            const definitions = exportedBotDefinitions(example.source)
            return (
                example.imports.has(`${manifest.name}/effect`) &&
                definitions.length === 1 &&
                (example.source.match(/process\.env\.FLUXER_BOT_TOKEN/g) ?? []).length === 1
            )
        })
        assert.equal(starters.length, 1, "Expected one complete authored Effect starter")
        return starters[0]
    }

    // Public documentation reaches packed declarations only while the build keeps comments and internal declarations
    const buildOptions = JSON.parse(readFileSync(join(sdk, "tsconfig.json"), "utf8")).compilerOptions
    assert.equal(buildOptions.removeComments, undefined, "The build must keep public comments in declarations")
    assert.equal(buildOptions.stripInternal, undefined, "The build must keep every public declaration")

    // The compiler options of the generated TypeScript starter, read once init writes tsconfig.json
    const starterOptionsDeferred = Promise.withResolvers()
    // Suppress unhandled rejection if init-ts fails while another parallel branch rejects first
    starterOptionsDeferred.promise.catch(() => undefined)

    const temporaryRoot = realpathSync(tmpdir())
    const temporary = mkdtempSync(join(temporaryRoot, "fluxerly-package-check-"))

    async function checkInitSuite(packageDirectory, tarball) {
        const cli = join(packageDirectory, "dist/cli.js")
        const effectVersion = manifest.peerDependencies.effect.replace(/^\^/, "")
        // Each starter runs under another package manager, whose commands its next steps name
        const initManagers = {
            js: {
                userAgent: "npm/11.0.0 node/v24.0.0",
                add: "npm install",
                exact: "--save-exact",
                dev: "--save-dev",
            },
            ts: {
                userAgent: "pnpm/10.0.0 npm/? node/v24.0.0",
                add: "pnpm add",
                exact: "--save-exact",
                dev: "--save-dev",
            },
            effect: { userAgent: "bun/1.3.0 npm/? node/v24.0.0", add: "bun add", exact: "--exact", dev: "--dev" },
        }

        const checkInvalidTemplate = async () => {
            const invalid = join(temporary, "init-invalid")
            mkdirSync(invalid)
            await assert.rejects(
                () => runLight(process.execPath, [cli, "init", "--template", "rust"], invalid),
                (error) => error.status === 1 && error.stderr.includes("--template js|ts|effect"),
                "An unknown template prints the usage and fails",
            )
            assert.deepEqual(readdirSync(invalid), [], "An unknown template writes nothing")
        }

        const checkNoManager = async () => {
            // An install whose package manager cannot start keeps the starter and prints the install commands. An
            // empty PATH removes every manager without needing the network
            const noManager = join(temporary, "init-no-manager")
            const emptyPath = join(temporary, "empty-path")
            mkdirSync(noManager)
            mkdirSync(emptyPath)
            const withoutManagers = Object.fromEntries(
                Object.entries(process.env).filter(([name]) => !/^path$/i.test(name)),
            )
            await assert.rejects(
                () =>
                    runLight(process.execPath, [cli, "init"], noManager, 120_000, {
                        ...withoutManagers,
                        PATH: emptyPath,
                        npm_config_user_agent: "pnpm/10.0.0 npm/? node/v24.0.0",
                    }),
                (error) =>
                    error.status === 1 &&
                    /Installing with pnpm failed/.test(error.stderr) &&
                    error.stdout.includes("pnpm add") &&
                    error.stdout.includes(`${manifest.name}@${manifest.version}`),
                "fluxerly init reports an install whose package manager cannot start",
            )
            assert.ok(
                ["package.json", "bot.js", ".env"].every((name) => readdirSync(noManager).includes(name)),
                "A failed install keeps the written starter",
            )
        }

        const checkTemplate = async (template) => {
            const starter = join(temporary, `init-${template}`)
            mkdirSync(starter)
            const initManager = initManagers[template]
            const initEnvironment = { ...process.env, npm_config_user_agent: initManager.userAgent }
            const exactFlag = manifest.version.includes("-") ? ` ${initManager.exact}` : ""
            // Without a terminal, init writes the JavaScript starter unless --template names another one. The
            // check installs the packed tarball itself, so init installs nothing
            const initArguments = ["init", "--no-install", ...(template === "js" ? [] : ["--template", template])]
            const initOutput = await runLight(
                process.execPath,
                [cli, ...initArguments],
                starter,
                120_000,
                initEnvironment,
            )
            if (template === "ts") {
                starterOptionsDeferred.resolve(
                    JSON.parse(readFileSync(join(starter, "tsconfig.json"), "utf8")).compilerOptions,
                )
            }
            assert.ok(
                readdirSync(starter).includes(template === "js" ? "bot.js" : "bot.ts"),
                `fluxerly ${initArguments.join(" ")} writes the ${template} starter`,
            )
            assert.equal(
                readFileSync(join(starter, ".env"), "utf8"),
                readFileSync(join(starter, ".env.example"), "utf8"),
                "fluxerly init copies .env.example to .env",
            )
            assert.ok(
                initOutput.includes(`${initManager.add}${exactFlag} ${manifest.name}@${manifest.version}`),
                "fluxerly init prints the install of the installed version with the detected package manager",
            )
            assert.equal(
                initOutput.includes(`${initManager.add} effect@${effectVersion}`),
                template === "effect",
                "Only the Effect starter's next steps install Effect",
            )
            assert.equal(
                initOutput.includes(`${initManager.add} ${initManager.dev} @types/node`),
                template !== "js",
                "Only the TypeScript starters' next steps install the Node.js types",
            )
            assert.equal(
                initOutput.includes("typescript@7"),
                template !== "js",
                "Only the TypeScript starters' next steps install TypeScript",
            )
            await assert.rejects(
                () => runLight(process.execPath, [cli, ...initArguments], starter, 120_000, initEnvironment),
                (error) => error.status === 1 && /already exist.*wrote nothing/.test(error.stderr),
                "A second fluxerly init refuses the existing files",
            )
            writeFileSync(join(starter, "pnpm-workspace.yaml"), "allowBuilds:\n  msgpackr-extract: false\n")
            await installPackageManager(planInitInstallArgs(template, tarball), starter, {
                priority: template === "js" ? 1 : 2,
                verify: template === "js" ? undefined : () => hasInstalledTypescriptPlatformBinary(starter),
            })
            if (template !== "js") {
                // The generated check script runs the compiler on the generated tsconfig.json and passes without
                // changes. Prioritize it ahead of leaf consumer compiles because starter tests follow it
                await packageManager(["run", "check"], starter, 120_000, { lane: "tsc", priority: 2 })
            }
            // node --test passes when it finds no test file, so the report must show the generated test passing
            assert.match(
                stripVTControlCharacters(await packageManager(["test"], starter, 120_000, { lane: "light" })),
                /^(?:#|ℹ) pass 1$/m,
            )

            // A first test must explain a broken command and must end on a stuck one. Run both negative checks in
            // parallel in isolated sibling directories sharing the installed node_modules via symlink
            const generatedManifest = JSON.parse(readFileSync(join(starter, "package.json"), "utf8"))
            assert.equal(
                generatedManifest.scripts.test,
                "node --test --test-timeout=30000 --test-force-exit",
                "The generated test script must run node --test with a 30s timeout and forced exit",
            )
            const generatedTestArgs = generatedManifest.scripts.test.split(/\s+/).slice(1)
            const shortenedTestArgs = generatedTestArgs.map((arg) =>
                arg === "--test-timeout=30000" ? "--test-timeout=250" : arg,
            )
            assert.ok(shortenedTestArgs.includes("--test-timeout=250"), "The generated test script sets a timeout")

            const botName = template === "js" ? "bot.js" : "bot.ts"
            const testName = template === "js" ? "bot.test.js" : "bot.test.ts"
            const healthyBot = readFileSync(join(starter, botName), "utf8")
            const createMutatedStarter = (suffix, body) => {
                const changed = healthyBot.replace('({ reply }) => reply("Pong!")', body)
                assert.notEqual(changed, healthyBot, `The ${template} starter's command body moved`)
                const variant = join(temporary, `init-${template}-${suffix}`)
                mkdirSync(variant)
                copyFileSync(join(starter, "package.json"), join(variant, "package.json"))
                copyFileSync(join(starter, testName), join(variant, testName))
                symlinkSync(
                    join(starter, "node_modules"),
                    join(variant, "node_modules"),
                    process.platform === "win32" ? "junction" : "dir",
                )
                writeFileSync(join(variant, botName), changed)
                return variant
            }
            const thrownText = "starter-check-thrown-text"
            const thrownDir = createMutatedStarter(
                "thrown",
                template === "effect"
                    ? `() => Effect.die(new Error("${thrownText}"))`
                    : `() => { throw new Error("${thrownText}") }`,
            )
            const hangDir = createMutatedStarter(
                "hang",
                template === "effect" ? "() => Effect.never" : "() => new Promise(() => {})",
            )
            // The hang guard is well past the shortened timeout, and a hang ends with no exit status
            await Promise.all([
                assert.rejects(
                    () => runLight(process.execPath, generatedTestArgs, thrownDir, 120_000),
                    (error) => error.status === 1 && `${error.stdout}${error.stderr}`.includes(thrownText),
                    `The ${template} starter's test must fail with the text its command threw`,
                ),
                assert.rejects(
                    () => runLight(process.execPath, shortenedTestArgs, hangDir, 60_000),
                    (error) => error.status === 1,
                    `The ${template} starter's test script must end a test whose command never settles`,
                ),
            ])
            console.log(`fluxerly init ${template} starter project passed its generated test`)
        }

        await Promise.all([
            checkInvalidTemplate(),
            checkNoManager(),
            checkTemplate("js"),
            checkTemplate("ts").catch((error) => {
                starterOptionsDeferred.reject(error)
                throw error
            }),
            checkTemplate("effect"),
        ])
    }

    async function checkConsumer(kind, stagedBuffers, files, tarball, onInstalledVerified) {
        const consumer = join(temporary, kind)
        mkdirSync(consumer)
        const dependencies = { [manifest.name]: `file:${tarball.replaceAll("\\", "/")}` }
        // Exercise the supported peer floor rather than silently selecting a newer compatible release
        if (kind === "effect") dependencies.effect = manifest.peerDependencies.effect.replace(/^\^/, "")
        writeFileSync(
            join(consumer, "package.json"),
            JSON.stringify({
                private: true,
                type: "module",
                dependencies,
                devDependencies: { "@types/node": manifest.devDependencies["@types/node"] },
            }),
        )
        writeFileSync(join(consumer, "pnpm-workspace.yaml"), "allowBuilds:\n  msgpackr-extract: false\n")
        await installPackageManager(
            ["install", "--prefer-offline", "--ignore-scripts", "--strict-peer-dependencies"],
            consumer,
            { priority: 3 },
        )

        const installed = join(consumer, "node_modules", manifest.name)
        await runBounded(files, 64, async (path) => {
            const expected = stagedBuffers.get(path)
            assert.ok(expected !== undefined, `Missing cached staged bytes for ${path}`)
            const actual = await readFile(join(installed, path))
            if (!actual.equals(expected)) assert.deepEqual(actual, expected, `Packed bytes differ from staged ${path}`)
        })
        onInstalledVerified()
        for (const path of ["README.md", "agents/AGENTS.md", "agents/SKILL.md", "agents/TRIAGE.md"]) {
            assert.equal(readFileSync(join(installed, path), "utf8"), readFileSync(join(sdk, path), "utf8"))
        }
        assert.deepEqual(readFileSync(join(installed, "LICENSE")), readFileSync(join(sdk, "../../LICENSE")))
        // The SDK is ESM-only, so require() must reach the explanatory module rather than fail to resolve
        for (const specifier of publicExportSpecifiers)
            assert.throws(
                () => createRequire(join(consumer, "package.json"))(specifier),
                (error) => error.constructor === Error && error.code === undefined && /ESM-only/.test(error.message),
            )

        const tasks = []
        if (kind === "default") {
            // The installed command writes the rules into the application's AGENTS.md, as the guides instruct
            tasks.push(
                packageManager(["exec", "fluxerly", "agents"], consumer, 120_000, { lane: "light" }).then(() => {
                    const agents = readFileSync(join(consumer, "AGENTS.md"), "utf8")
                    assert.ok(
                        agents.includes(`@neontechspace/fluxerly ${manifest.version}`),
                        "AGENTS.md names the installed version",
                    )
                    assert.ok(
                        agents.includes("run `pnpm exec fluxerly agents` to refresh"),
                        "AGENTS.md names the project's command",
                    )
                    assert.ok(agents.includes("1. Import only from"), "AGENTS.md contains the rules")
                }),
                packageManager(["exec", "fluxerly", "agents", "--target", "skill"], consumer, 120_000, {
                    lane: "light",
                }).then(() => {
                    const written = readFileSync(join(consumer, ".agents/skills/fluxerly/SKILL.md"), "utf8")
                    const canonical = readFileSync(join(installed, "agents/SKILL.md"), "utf8").replaceAll("\r\n", "\n")
                    assert.equal(
                        written,
                        canonical.endsWith("\n") ? canonical : `${canonical}\n`,
                        "fluxerly agents --target skill must copy the packaged agents/SKILL.md",
                    )
                }),
            )
        }

        const installedManifest = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"))
        assert.ok(!installedManifest.private && !installedManifest.scripts && !installedManifest.devDependencies)
        for (const field of ["sideEffects", "peerDependencies", "peerDependenciesMeta", "imports", "engines"])
            assert.deepEqual(
                installedManifest[field],
                manifest[field],
                `Packed ${field} differs from the source manifest`,
            )
        if (kind === "effect") {
            const appRequire = createRequire(join(consumer, "package.json"))
            const sdkRequire = createRequire(join(installed, "package.json"))
            assert.equal(
                appRequire.resolve("effect"),
                sdkRequire.resolve("effect"),
                "Native consumer must share Effect",
            )
        }
        const guideExample = [
            ...readFileSync(join(installed, "agents/AGENTS.md"), "utf8").matchAll(/```ts\r?\n([\s\S]*?)```/g),
        ]
            .map((match) => match[1])
            .filter((example) => example.includes('from "effect"') === (kind === "effect"))
        assert.equal(guideExample.length, 1, `Expected one ${kind} example in the shipped agent guide`)
        // Every declaration file the guide's task map names exists in the installed package
        const guidePaths = [
            ...readFileSync(join(installed, "agents/AGENTS.md"), "utf8").matchAll(/`(dist\/[\w/.-]+\.d\.ts)`/g),
        ].map((match) => match[1])
        assert.ok(guidePaths.length > 10, "Expected the shipped agent guide to map tasks to declaration files")
        for (const path of guidePaths)
            assert.ok(existsSync(join(installed, path)), `The agent guide names missing ${path}`)
        writeFileSync(join(consumer, "agent-guide.ts"), guideExample[0])
        tasks.push(
            runLight(
                process.execPath,
                [
                    "--input-type=module",
                    "--eval",
                    "import assert from 'node:assert/strict'; import { pathToFileURL } from 'node:url'; import { realpathSync } from 'node:fs'; assert.equal(import.meta.resolve('#sdk/internal/client'), pathToFileURL(realpathSync('dist/internal/client.js')).href)",
                ],
                installed,
                10_000,
            ),
        )
        // Each packed entry point starts with its source overview comment
        const normalizeComment = (text) => text.replace(/\s+/g, " ").trim()
        for (const entry of ["index", "effect"]) {
            const overview = readFileSync(join(sdk, "src", `${entry}.ts`), "utf8").match(/^\/\*\*[\s\S]*?\*\//)?.[0]
            assert.ok(overview?.includes("@packageDocumentation"), `Missing ${entry} entry-point overview`)
            assert.ok(
                normalizeComment(readFileSync(join(installed, `dist/${entry}.d.ts`), "utf8")).startsWith(
                    normalizeComment(overview),
                ),
                `Entry-point overview missing from packed dist/${entry}.d.ts`,
            )
        }

        for (const file of ["loopback.js", "starter.js"])
            copyFileSync(join(fixtureDirectory, file), join(consumer, file))
        const readmeExampleFiles = []
        if (kind === "default") {
            assert.equal(existsSync(join(consumer, "node_modules/effect")), false)
            const websiteGuide = websiteGuides.find((guide) => guide.slug === "quick-start").content
            const websiteExamples = [...websiteGuide.matchAll(/```js\r?\n([\s\S]*?)```/g)]
            assert.equal(
                websiteExamples.length,
                1,
                "Expected one website bot block shared by JavaScript and TypeScript",
            )
            for (const file of ["bot.js", "bot.ts"]) {
                assert.equal(
                    await normalizeJavaScriptExample(readFileSync(join(installed, "examples/starter", file), "utf8")),
                    await normalizeJavaScriptExample(websiteExamples[0][1]),
                    `The installed ${file} must match the rendered runnable starter`,
                )
            }
            // The README bot is compiled with the starters rather than compared as text
            const readmeExamples = [
                ...readFileSync(join(installed, "README.md"), "utf8").matchAll(/```js\r?\n([\s\S]*?)```/g),
            ]
            assert.ok(readmeExamples.length > 0, "Expected a bot example in the packed README")
            for (const [index, [, source]] of readmeExamples.entries()) {
                const filename = `readme-example-${index}.ts`
                writeFileSync(join(consumer, filename), `${source}\nexport {}\n`)
                readmeExampleFiles.push(filename)
            }
            for (const filename of ["bot.js", "bot.ts"]) {
                writeFileSync(join(consumer, filename), websiteExamples[0][1])
                tasks.push(
                    runLight(process.execPath, ["starter.js", kind, filename], consumer, 15_000).then((out) =>
                        process.stdout.write(withoutSdkOutput(out)),
                    ),
                )
            }
        }
        if (kind === "effect") {
            const starter = completeEffectStarter()
            assert.equal(
                starter.source.trim(),
                readFileSync(join(installed, "examples/starter/bot-effect.ts"), "utf8").trim(),
                "The rendered native starter must use the installed application source",
            )
            writeFileSync(join(consumer, "bot-effect.ts"), starter.source)
            tasks.push(
                runLight(process.execPath, ["starter.js", kind, "bot-effect.ts"], consumer, 15_000).then((out) =>
                    process.stdout.write(withoutSdkOutput(out)),
                ),
            )
        }

        copyFileSync(join(fixtureDirectory, `${kind}.js`), join(consumer, "consumer.js"))
        copyFileSync(join(fixtureDirectory, "sharding-workflow.js"), join(consumer, "sharding-workflow.js"))
        copyFileSync(join(fixtureDirectory, "testing.js"), join(consumer, "testing.js"))
        copyFileSync(join(fixtureDirectory, "module-conformance.js"), join(consumer, "module-conformance.js"))
        copyFileSync(
            join(sdk, "tests/contract/module-conformance-registry.js"),
            join(consumer, "module-conformance-registry.js"),
        )
        tasks.push(
            runLight(process.execPath, ["--enable-source-maps", "consumer.js"], consumer, 10_000).then((out) =>
                process.stdout.write(withoutSdkOutput(out)),
            ),
            runLight(process.execPath, ["--enable-source-maps", "sharding-workflow.js", kind], consumer, 15_000).then(
                (out) => process.stdout.write(withoutSdkOutput(out)),
            ),
            runLight(process.execPath, ["testing.js", kind], consumer, 15_000).then((out) =>
                process.stdout.write(withoutSdkOutput(out)),
            ),
            runLight(process.execPath, ["module-conformance.js", kind], consumer, 10_000).then((out) =>
                process.stdout.write(withoutSdkOutput(out)),
            ),
        )

        copyFileSync(join(fixtureDirectory, `${kind}.ts`), join(consumer, "consumer.ts"))
        copyFileSync(join(fixtureDirectory, `testing-${kind}.ts`), join(consumer, "testing-consumer.ts"))
        copyFileSync(join(fixtureDirectory, "subpaths.ts"), join(consumer, "subpaths.ts"))
        // Type-only consumers of exports that the entry point consumers above do not name
        if (kind === "default") copyFileSync(join(fixtureDirectory, "logging.ts"), join(consumer, "logging.ts"))
        if (kind === "effect") {
            copyFileSync(join(fixtureDirectory, "message-fields.ts"), join(consumer, "message-fields.ts"))
            copyFileSync(join(fixtureDirectory, "event-accounting.ts"), join(consumer, "event-accounting.ts"))
        }
        for (const file of ["builders-state.ts", "guild-feature-types.ts"])
            writeFileSync(
                join(consumer, file),
                readFileSync(join(fixtureDirectory, file), "utf8").replaceAll(
                    '"@neontechspace/fluxerly"',
                    JSON.stringify(kind === "default" ? manifest.name : `${manifest.name}/effect`),
                ),
            )
        // Each entry point re-exports its hand-written API modules, which hold the authored examples
        const apiDirectory = join(sdk, "src/api", kind === "default" ? "default" : "effect")
        const publicSource = [
            join(sdk, "src", kind === "default" ? "index.ts" : "effect.ts"),
            ...readdirSync(apiDirectory)
                .filter((file) => file.endsWith(".ts"))
                .sort()
                .map((file) => join(apiDirectory, file)),
        ]
            .map((file) => readFileSync(file, "utf8"))
            .join("\n")
        // Examples that workflow.js imports from out/, and runnable programs checked with the starters
        writeNamedExampleFixtures(consumer, publicSource, [
            {
                name: "optional-tools",
                matches: (example) => /(?:function|const) installPing/.test(example),
                file: () => "optional-tools-example.ts",
            },
            {
                name: "commandGroupExample",
                matches: (example) => example.includes("function commandGroupExample("),
                file: () => "commandGroupExample.ts",
            },
            {
                name: "runBot",
                matches: (example) => /function pingBot\(/.test(example),
                file: () => "run-bot-example.ts",
            },
        ])
        writeNamedExampleFixtures(
            consumer,
            kind === "default" ? readFileSync(join(sdk, "src/client.ts"), "utf8") : publicSource,
            [
                {
                    name: "logging",
                    matches: (example) => /function loggingExample/.test(example),
                    file: () => "logging-example.ts",
                },
            ],
        )
        // Shared module examples import the default entry point and must also compile against the native one
        const rewriteSharedExample = (example) =>
            kind === "default"
                ? example
                : example.replaceAll('"@neontechspace/fluxerly"', '"@neontechspace/fluxerly/effect"')
        for (const [file, pattern] of [
            ["api-errors", /function formatApiErrorDetail/],
            ["input-validation", /function readInputValidation/],
            ["client", /function selectedMessagesExample/],
            ["expressions", /function expressionExample/],
            ["invites", /function inviteExample/],
            ["audit-logs", /function auditExample/],
            ["guilds", /function guildSettingsExample/],
            ["events", /function (?:administrativeEvents|expressionEvents|guildEvents|presenceEvents)Example/],
            ["discovery", /function discoveryExample/],
            ["permissions", /function permissionsExample/],
            ["member-search", /function memberSearchExample/],
            ["helpers", /function helpersExample/],
            ["assets", /function assetsExample/],
            ["attachments", /./],
            ["messages", /function (?:messageMetadata|sticker)Example/],
        ])
            writeNamedExampleFixtures(consumer, readFileSync(join(sdk, "src", `${file}.ts`), "utf8"), [
                {
                    name: `shared-${file}`,
                    matches: (example) => pattern.test(example),
                    rewrite: rewriteSharedExample,
                },
            ])
        const additionalExamples = writeAdditionalDocumentationExamples(consumer, kind)
        const authoredGuideFixtures = writeAuthoredGuideExamples(consumer, kind)
        const repositoryExampleFixtures = writeRepositoryExamples(consumer, kind)

        writeFileSync(
            join(consumer, "tsconfig.json"),
            JSON.stringify({
                compilerOptions: {
                    target: "ES2024",
                    module: "NodeNext",
                    // Handler signals are AbortSignal and handles are AsyncDisposable, which Node.js types declare for the default API
                    types: kind === "default" ? ["node"] : [],
                    strict: true,
                    exactOptionalPropertyTypes: true,
                    noUncheckedIndexedAccess: true,
                    noEmitOnError: true,
                    outDir: "out",
                    lib: kind === "default" ? ["ES2024"] : ["ES2024", "ESNext.Disposable", "DOM"],
                },
                include: ["*.ts"],
                exclude: [
                    "bot.ts",
                    "logging-example.ts",
                    "run-bot-example.ts",
                    "bot-effect.ts",
                    "readme-example-*.ts",
                    ...additionalExamples,
                ],
            }),
        )
        copyFileSync(join(fixtureDirectory, "agent-guide.js"), join(consumer, "agent-guide.js"))
        copyFileSync(join(fixtureDirectory, "workflow.js"), join(consumer, "workflow.js"))
        const invocation =
            kind === "default"
                ? "import { createAndReadState } from './out/consumer.js'; if (createAndReadState('fixture-only-not-a-credential') !== 'Disconnected') throw Error('Unexpected state')"
                : "import { Effect } from 'effect'; import { createWithinCallerScope } from './out/consumer.js'; const client = await Effect.runPromise(Effect.scoped(createWithinCallerScope('fixture-only-not-a-credential'))); if (client.state !== 'Closed') throw Error('Scope did not close client')"
        const testingInvocation =
            kind === "default"
                ? "import { pingTest } from './out/testing-consumer.js'; const requests = await pingTest(); if (requests.length !== 1) throw Error('The respond handler did not run once')"
                : "import { Effect } from 'effect'; import { pingTest } from './out/testing-consumer.js'; const requests = await Effect.runPromise(pingTest); if (requests.length !== 1) throw Error('The respond handler did not run once')"
        const subpathsInvocation =
            "import { subpathNamespaces } from './out/subpaths.js'; for (const [name, mod] of Object.entries(subpathNamespaces)) { if (!Object.values(mod).some((value) => typeof value === 'function')) throw Error(`Subpath ./${name} exports no functions`) }"
        tasks.push(
            runCompiler(["-p", "tsconfig.json"], consumer, 120_000, 2).then(() =>
                Promise.all([
                    runLight(process.execPath, ["agent-guide.js"], consumer, 15_000).then((out) =>
                        process.stdout.write(withoutSdkOutput(out)),
                    ),
                    runLight(process.execPath, ["--enable-source-maps", "workflow.js", kind], consumer, 15_000).then(
                        (out) => process.stdout.write(withoutSdkOutput(out)),
                    ),
                    runLight(process.execPath, ["--input-type=module", "--eval", invocation], consumer, 10_000),
                    runLight(process.execPath, ["--input-type=module", "--eval", testingInvocation], consumer, 15_000),
                    runLight(process.execPath, ["--input-type=module", "--eval", subpathsInvocation], consumer, 10_000),
                ]),
            ),
        )

        // The other consumer programs have the Node.js types, erasableSyntaxOnly and no DOM library, as a Node.js-only
        // project does. Effect 4.1.0 failed that check, which is why the peer range starts at 4.1.2
        const runBotFiles =
            kind === "default"
                ? ["run-bot-example.ts", "logging-example.ts", "bot.ts", ...readmeExampleFiles]
                : ["run-bot-example.ts", "logging-example.ts", "bot-effect.ts"]

        if (kind === "default") {
            copyFileSync(join(fixtureDirectory, "javascript-tooling.js"), join(consumer, "javascript-tooling.js"))
        }

        const strictTypescriptFiles = [...authoredGuideFixtures.typescript, ...repositoryExampleFixtures.typescript]
        const exampleCompileTasks = planExampleTsconfigs({
            consumer,
            guideTypescriptFiles: authoredGuideFixtures.typescript,
            guideJavascriptFiles: authoredGuideFixtures.javascript,
            repositoryExamples: repositoryExampleFixtures,
            runBotFiles,
            additionalExamples,
            strictTypescriptFiles,
            hasJavascriptTooling: kind === "default",
        }).map(({ config, path, tsconfig }) => {
            writeFileSync(path, JSON.stringify(tsconfig))
            const priority = config === "guide-and-example-typescript-tsconfig.json" ? 1 : 0
            return runCompiler(["-p", config], consumer, 120_000, priority)
        })
        tasks.push(
            Promise.all(exampleCompileTasks).then(() => {
                console.log(`${kind} additional authored documentation examples passed: ${additionalExamples.length}`)
                console.log(
                    `${kind} authored website guide examples passed: ${authoredGuideFixtures.javascript.length} JavaScript and ${authoredGuideFixtures.typescript.length} TypeScript`,
                )
                console.log(
                    `${kind} repository examples compiled: ${repositoryExampleFixtures.javascript.length + repositoryExampleFixtures.javascriptTests.length} JavaScript and ${repositoryExampleFixtures.typescript.length} TypeScript`,
                )
                if (kind === "default") {
                    console.log(
                        "Packed checked-JavaScript inference, Result narrowing and invalid-input diagnostics passed",
                    )
                }
            }),
        )

        // A project from fluxerly init compiles with its own settings, without exactOptionalPropertyTypes and
        // noUncheckedIndexedAccess. Some types infer differently without them, so guide and example TypeScript is
        // compiled a second time with exactly those settings, as a reader's project compiles it
        tasks.push(
            starterOptionsDeferred.promise.then(async (starterCompilerOptions) => {
                assert.ok(
                    starterCompilerOptions,
                    "The starter project must write compilerOptions before the starter settings pass",
                )
                const starterConfig = planExampleTsconfigs({
                    consumer,
                    strictTypescriptFiles,
                    starterOptions: starterCompilerOptions,
                }).find(({ config }) => config === "starter-settings-tsconfig.json")
                assert.ok(starterConfig, "Expected starter-settings-tsconfig.json plan for strict example TypeScript")
                writeFileSync(starterConfig.path, JSON.stringify(starterConfig.tsconfig))
                await runCompiler(["-p", starterConfig.config], consumer, 120_000, 1)
                console.log(
                    `${kind} guide and example TypeScript passed with the starter project's settings: ${strictTypescriptFiles.length} files`,
                )
            }),
        )

        // The default API's JavaScript and TypeScript files are the same program, so its JavaScript files run here.
        // The examples' own tests run in the SDK's test:examples script
        copyFileSync(join(fixtureDirectory, "repository-examples.js"), join(consumer, "repository-examples.js"))
        const runnableExamples = repositoryExampleFixtures.programs
            .filter(({ language }) => language === (kind === "default" ? "js" : "ts"))
            .map(({ file }) => file)
        tasks.push(
            runLight(process.execPath, ["repository-examples.js", kind, ...runnableExamples], consumer, 15_000).then(
                (out) => process.stdout.write(withoutSdkOutput(out)),
            ),
        )

        await Promise.all(tasks)
        console.log(`${kind} TypeScript 7 packed consumer passed`)
    }

    async function checkIncompatibleEffect(tarball) {
        const incompatibleEffect = join(temporary, "incompatible-effect")
        mkdirSync(incompatibleEffect)
        writeFileSync(
            join(incompatibleEffect, "package.json"),
            JSON.stringify({ name: "effect", version: "4.0.0-rc.116" }),
        )
        const incompatibleConsumer = join(temporary, "incompatible-consumer")
        mkdirSync(incompatibleConsumer)
        writeFileSync(
            join(incompatibleConsumer, "package.json"),
            JSON.stringify({
                private: true,
                type: "module",
                dependencies: {
                    [manifest.name]: `file:${tarball.replaceAll("\\", "/")}`,
                    effect: `file:${incompatibleEffect.replaceAll("\\", "/")}`,
                },
            }),
        )
        writeFileSync(join(incompatibleConsumer, "pnpm-workspace.yaml"), "allowBuilds:\n  msgpackr-extract: false\n")
        await assert.rejects(
            () =>
                installPackageManager(
                    ["install", "--prefer-offline", "--ignore-scripts", "--strict-peer-dependencies"],
                    incompatibleConsumer,
                    { priority: 0 },
                ),
            (error) => /peer/i.test(String(error.stdout) + String(error.stderr)),
            "An Effect version outside the peer range must fail strict peer installation rather than silently use separate runtimes",
        )
        console.log("Native Effect outside the peer range rejected by strict peer installation")
    }

    let stagePromise
    try {
        stagePromise = stageReleaseAsync({ version: manifest.version, output: join(temporary, "artifacts") })
        stagePromise.catch(() => undefined)
        const [staged] = await Promise.all([stagePromise, prepareDocumentation()])
        const tarball = staged.npm.tarball
        const stagedFiles = staged.npm.files ?? JSON.parse(readFileSync(staged.manifestPath, "utf8")).npm
        const files = stagedFiles.map((file) => file.path)
        const stagedBuffers = staged.npm.buffers
        assert.ok(stagedBuffers instanceof Map, "Expected in-memory staged file buffers from stageReleaseAsync")
        // A ceiling tightly above the current size (~10% headroom) catches accidental duplication, such as embedded map
        // sources. Raise it deliberately when the SDK itself grows. In 1008.0.0 it grew to ~21.5 MB with the seven
        // subpath entry points (core, edge, preflight, panels, bulk, health and otel), agents/SKILL.md and CLI tools
        const unpackedBytes = stagedFiles.reduce((total, file) => total + file.size, 0)
        assert.ok(
            unpackedBytes <= 23_600_000,
            `The npm package unpacks to ${unpackedBytes} bytes, above the 23.6 MB ceiling`,
        )
        for (const entry of [
            "index",
            "effect",
            "testing",
            "effect-testing",
            ...sharedSubpathNames,
            "cache",
            "application",
            "sharding",
        ]) {
            for (const extension of ["js", "js.map", "d.ts", "d.ts.map"]) {
                assert.ok(files.includes(`dist/${entry}.${extension}`), `Missing packed dist/${entry}.${extension}`)
            }
        }
        assert.ok(
            files.every(
                (file) =>
                    [
                        "package.json",
                        "README.md",
                        "agents/AGENTS.md",
                        "agents/SKILL.md",
                        "agents/TRIAGE.md",
                        "esm-only.cjs",
                        "LICENSE",
                        "CHANGELOG.md",
                    ].includes(file) ||
                    file.startsWith("dist/") ||
                    file.startsWith("examples/") ||
                    file.startsWith("src/"),
            ),
        )
        assert.ok(files.includes("agents/AGENTS.md"))
        assert.ok(files.includes("agents/SKILL.md"))
        assert.ok(files.includes("agents/TRIAGE.md"))
        assert.ok(files.includes("README.md"))
        assert.ok(files.includes("LICENSE"))
        assert.ok(files.includes("esm-only.cjs"))
        assert.ok(!files.includes("AGENTS.md"), "Contributor instructions must not ship as consumer guidance")
        const expectedExampleFiles = [
            ...["bot-effect.ts", "bot.js", "bot.ts"].map((file) => `examples/starter/${file}`),
            ...["moderation", "reaction-roles", "small-bot", "tickets", "welcome"].flatMap((folder) =>
                ["bot-effect.test.ts", "bot-effect.ts", "bot.js", "bot.test.js", "bot.test.ts", "bot.ts"].map(
                    (file) => `examples/${folder}/${file}`,
                ),
            ),
        ].toSorted()
        assert.deepEqual(
            files.filter((file) => file.startsWith("examples/")).toSorted(),
            expectedExampleFiles,
            "The package must ship only the documented bot examples",
        )

        // Consumer fixtures import ../hosted-discovery.mjs, which resolves only in this packed layout
        copyFileSync(join(sdk, "tests/support/hosted-discovery.mjs"), join(temporary, "hosted-discovery.mjs"))

        const plannedConsumerTscJobs = (kind) => {
            const hasRepoJs = repositoryExamples.some((e) => e.kind === kind && e.language === "js" && !e.test)
            const hasUncheckedJs =
                authoredGuideExamples.some((e) => e.kind === kind && e.language === "js") ||
                repositoryExamples.some((e) => e.kind === kind && e.language === "js" && e.test)
            // Primary tsconfig.json + starter-settings-tsconfig.json + strict examples + optional JS example tsconfigs
            return 3 + (hasRepoJs ? 1 : 0) + (hasUncheckedJs ? 1 : 0)
        }
        // 2 starter checks (ts, effect) plus both consumers' tsconfig compilations
        remainingTscJobs = 2 + plannedConsumerTscJobs("default") + plannedConsumerTscJobs("effect")

        const defaultVerified = Promise.withResolvers()
        const effectVerified = Promise.withResolvers()
        defaultVerified.promise.catch(() => undefined)
        effectVerified.promise.catch(() => undefined)

        // Audit default declaration isolation and all source maps once on staged.npm.directory after both installed
        // consumer trees have been verified byte-for-byte identical to staged.npm.directory
        const auditStagedPackage = async () => {
            await Promise.all([defaultVerified.promise, effectVerified.promise])
            assertDefaultDeclarationsAvoidEffect(staged.npm.directory)
            assertSubpathImportIsolation(staged.npm.directory)
            const fileSet = new Set(files)
            const checkedSources = new Set()
            for (const file of files) {
                if (!file.endsWith(".map")) continue
                const buffer = stagedBuffers.get(file)
                assert.ok(buffer !== undefined, `Missing cached staged bytes for ${file}`)
                const sourceMap = JSON.parse(buffer.toString("utf8"))
                assert.ok(sourceMap.sources.length > 0)
                // Maps point at the shipped src/ files instead of embedding a second copy of every source
                assert.equal(sourceMap.sourcesContent, undefined, `${file} embeds sources that src/ already ships`)
                for (const source of sourceMap.sources) {
                    const resolved = resolve(staged.npm.directory, dirname(file), sourceMap.sourceRoot ?? "", source)
                    const packedPath = relative(staged.npm.directory, resolved)
                    assert.ok(!isAbsolute(packedPath) && packedPath !== ".." && !packedPath.startsWith(`..${sep}`))
                    assert.ok(fileSet.has(packedPath.replaceAll("\\", "/")))
                    if (!checkedSources.has(resolved)) {
                        assert.ok(existsSync(resolved))
                        checkedSources.add(resolved)
                    }
                }
            }
        }

        // Start checkInitSuite alongside both consumer installs using staged.npm.directory, whose files checkConsumer
        // verifies byte for byte against the installed package, so starterOptionsDeferred resolves before installs end
        const tasks = [
            auditStagedPackage(),
            checkConsumer("default", stagedBuffers, files, tarball, () => defaultVerified.resolve()).catch((error) => {
                defaultVerified.reject(error)
                throw error
            }),
            checkConsumer("effect", stagedBuffers, files, tarball, () => effectVerified.resolve()).catch((error) => {
                effectVerified.reject(error)
                throw error
            }),
            checkInitSuite(staged.npm.directory, tarball),
            checkIncompatibleEffect(tarball),
        ]
        const outcomes = await Promise.allSettled(tasks)
        const failure = outcomes.find((outcome) => outcome.status === "rejected")
        if (failure) throw failure.reason
    } finally {
        await stagePromise?.catch(() => undefined)
        const target = realpathSync(temporary)
        assert.equal(dirname(target), temporaryRoot)
        assert.ok(target.startsWith(`${temporaryRoot}${sep}`) && resolve(target) === resolve(temporary))
        rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
    await main()
}
