// Generates what the docs read from the SDK into a content folder: the reference, the endpoint map, the example bots and the changelog.
// Build the SDK first. Usage: node scripts/docs/generate.mjs [--out FOLDER] [--with-pending]
// --with-pending adds the pending Changesets notes to the changelog, as a nightly's snapshot does
import { execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { unreleasedNotes } from "../../../release/source.js"
import { cpuBudget, parallelLanes, runBounded } from "../../../scripts/concurrency.mjs"

const site = fileURLToPath(new URL("../../", import.meta.url))
const sdk = resolve(site, "../sdk")
const ioConcurrency = Math.min(32, Math.max(8, cpuBudget() * 2))
const stampVersion = 2

export const defaultGenerateCacheFile = join(site, "node_modules/.cache/docs-generate/stamp.json")

const requiredOutputFiles = [
    "reference/model.json",
    "reference/codes.json",
    "reference/links.json",
    "reference/permissions.json",
    "reference/endpoints.json",
    "changelog.md",
]

const releaseInputFiles = [
    "release/upstream/manifest.json",
    "release/source.js",
    "release/content.js",
    "release/planning.js",
    "release/upstream.js",
    "release/upstream-cache.js",
    "scripts/concurrency.mjs",
]

export function isGenerateCacheEnabled(env = process.env) {
    return (
        !env.CI &&
        env.FLUXERLY_CLEAN_CACHE !== "1" &&
        env.FLUXERLY_CLEAN_BUILD !== "1" &&
        !env.DOCS_SDK_ROUTES &&
        !env.FLUXER_ENDPOINT_DOCS_DIR &&
        !env.FLUXER_OPENAPI_FILE &&
        !env.FLUXER_UPSTREAM_CACHE
    )
}

function readGitHead(directory) {
    try {
        return execFileSync("git", ["-C", directory, "rev-parse", "HEAD"], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
        }).trim()
    } catch {
        return null
    }
}

async function collectFiles(rootDir, { filterDir = () => true, filterFile = () => true } = {}) {
    const found = []
    const walk = async (directory) => {
        const entries = await readdir(directory, { withFileTypes: true }).catch(() => [])
        for (const entry of entries) {
            const fullPath = join(directory, entry.name)
            if (entry.isDirectory()) {
                if (filterDir(fullPath, entry.name)) await walk(fullPath)
            } else if (entry.isFile() && filterFile(fullPath, entry.name)) {
                found.push(fullPath)
            }
        }
    }
    await walk(rootDir)
    found.sort()
    return found
}

const normalizeRelative = (base, target) => relative(base, target).replaceAll("\\", "/")

// Compute a content-verified SHA-256 over every file, script and flag that affects generated docs content.
// Unrelated git HEAD moves are excluded because endpoints.json's source.sdk.commit is patched on cache hit
export async function computeGenerateInputHash({
    siteDir = site,
    sdkDir = sdk,
    workspaceDir = resolve(siteDir, ".."),
    withPending = false,
    env = process.env,
} = {}) {
    const examplesDir = join(sdkDir, "examples")
    const [distFiles, srcFiles, exampleFiles, docsScriptFiles, changesetFiles] = await Promise.all([
        collectFiles(join(sdkDir, "dist"), { filterFile: (file) => !file.endsWith(".map") }),
        collectFiles(join(sdkDir, "src")),
        collectFiles(examplesDir, { filterDir: (directory) => !/[\\/](node_modules|dist)$/.test(directory) }),
        collectFiles(join(siteDir, "scripts/docs"), {
            filterFile: (file) => file.endsWith(".mjs") || file.endsWith(".js"),
        }),
        withPending ? collectFiles(join(workspaceDir, ".changeset")) : Promise.resolve([]),
    ])

    const taggedInputs = [
        ...distFiles.map((file) => ({ key: `sdk/dist/${normalizeRelative(join(sdkDir, "dist"), file)}`, file })),
        ...srcFiles.map((file) => ({ key: `sdk/src/${normalizeRelative(join(sdkDir, "src"), file)}`, file })),
        ...exampleFiles.map((file) => ({
            key: `sdk/examples/${normalizeRelative(examplesDir, file)}`,
            file,
            examplePath: normalizeRelative(examplesDir, file),
        })),
        ...docsScriptFiles.map((file) => ({
            key: `web/scripts/docs/${normalizeRelative(join(siteDir, "scripts/docs"), file)}`,
            file,
        })),
        ...changesetFiles.map((file) => ({
            key: `workspace/.changeset/${normalizeRelative(join(workspaceDir, ".changeset"), file)}`,
            file,
        })),
        { key: "sdk/CHANGELOG.md", file: join(sdkDir, "CHANGELOG.md") },
        { key: "sdk/package.json", file: join(sdkDir, "package.json") },
        { key: "web/package.json", file: join(siteDir, "package.json") },
        ...releaseInputFiles.map((relPath) => ({ key: `workspace/${relPath}`, file: join(workspaceDir, relPath) })),
    ].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))

    const contents = await runBounded(taggedInputs, ioConcurrency, async (entry) => ({
        ...entry,
        bytes: await readFile(entry.file).catch(() => null),
    }))

    const hash = createHash("sha256")
    hash.update(
        JSON.stringify({
            version: stampVersion,
            withPending: Boolean(withPending),
            fluxerSourceCache: env.FLUXER_SOURCE_CACHE ?? "",
        }),
    )
    hash.update("\0")

    const expectedExampleFiles = []
    for (const entry of contents) {
        hash.update(entry.key)
        hash.update("\0")
        if (entry.bytes) {
            hash.update(entry.bytes)
            if (entry.examplePath)
                expectedExampleFiles.push({ path: entry.examplePath, nonEmpty: entry.bytes.length > 0 })
        } else {
            hash.update("<missing>")
        }
        hash.update("\0")
    }
    expectedExampleFiles.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))

    return { hash: hash.digest("hex"), expectedExampleFiles }
}

// Verify every expected generated reference file, changelog and copied example exists and is non-empty
export async function hasExpectedGenerateOutputs(out, expectedExampleFiles = []) {
    for (const relPath of requiredOutputFiles) {
        const info = await stat(join(out, relPath)).catch(() => null)
        if (!info?.isFile() || info.size <= 0) return false
    }

    const examplesOutDir = join(out, "examples")
    const actualFiles = await collectFiles(examplesOutDir)
    if (actualFiles.length !== expectedExampleFiles.length) return false

    const actualByPath = new Map(actualFiles.map((file) => [normalizeRelative(examplesOutDir, file), file]))
    for (const expected of expectedExampleFiles) {
        const actualPath = actualByPath.get(expected.path)
        if (!actualPath) return false
        const info = await stat(actualPath).catch(() => null)
        if (!info?.isFile()) return false
        if (expected.nonEmpty && info.size <= 0) return false
    }
    return true
}

async function readStamp(cacheFile) {
    try {
        const parsed = JSON.parse(await readFile(cacheFile, "utf8"))
        if (parsed && parsed.version === stampVersion && parsed.outputs && typeof parsed.outputs === "object")
            return parsed
    } catch {
        // Missing or unreadable cache file falls back to full generation
    }
    return { version: stampVersion, outputs: {} }
}

async function clearStamp(cacheFile, resolvedOut) {
    const current = await readStamp(cacheFile)
    if (!Object.hasOwn(current.outputs, resolvedOut)) return
    const nextOutputs = { ...current.outputs }
    delete nextOutputs[resolvedOut]
    const directory = dirname(cacheFile)
    await mkdir(directory, { recursive: true })
    const tempFile = join(directory, `.stamp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`)
    await writeFile(tempFile, JSON.stringify({ version: stampVersion, outputs: nextOutputs }, null, 2) + "\n")
    await rename(tempFile, cacheFile)
}

async function writeStamp(cacheFile, resolvedOut, hash) {
    const directory = dirname(cacheFile)
    await mkdir(directory, { recursive: true })
    const current = await readStamp(cacheFile)
    const next = { version: stampVersion, outputs: { ...current.outputs, [resolvedOut]: hash } }
    const tempFile = join(directory, `.stamp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`)
    await writeFile(tempFile, JSON.stringify(next, null, 2) + "\n")
    await rename(tempFile, cacheFile)
}

// The changelog page: the title, then what a nightly adds, then the published Stable releases
export function changelogPage(changelog, pending) {
    const title = /^# .*\n\n?/.exec(changelog)?.[0] ?? ""
    const unreleased = pending
        ? `## Unreleased\n\nThese changes are in this nightly and not yet in a Stable release\n\n${pending.trim()}\n\n`
        : ""
    return `${title}${unreleased}${changelog.slice(title.length) || (pending ? "" : "No package releases have been recorded yet\n")}`
}

function runNode(args, env, cwd = site) {
    return new Promise((done, fail) => {
        const child = spawn(process.execPath, args, { cwd, env, stdio: "inherit", windowsHide: true })
        child.on("error", fail)
        child.on("close", (code) => {
            if (code === 0) done()
            else fail(new Error(`Command failed (exit ${code}): ${args.join(" ")}`))
        })
    })
}

async function runDefaultGeneration(out, { withPending, env, siteDir, sdkDir, workspaceDir }) {
    const childEnv = { ...env, DOCS_CONTENT: out }
    await mkdir(out, { recursive: true })
    // Overlap TypeDoc extraction and SDK static route analysis on multi-core hosts, keeping 2 to 4 core local runs
    // serial and preserving any caller-provided DOCS_SDK_ROUTES override
    const lanes = parallelLanes({ envVar: "FLUXERLY_GENERATE_CONCURRENCY", perLaneCores: 2, max: 2, env })
    if (lanes >= 2 && !env.DOCS_SDK_ROUTES) {
        const tempDir = await mkdtemp(join(tmpdir(), "fluxerly-sdk-routes-"))
        const routesFile = join(tempDir, "routes.json")
        try {
            await Promise.all([
                runNode([join(siteDir, "scripts/docs/extract.mjs")], childEnv, siteDir),
                runNode(
                    [join(siteDir, "scripts/docs/sdk-routes.mjs"), "--sdk", sdkDir, "--write", routesFile],
                    childEnv,
                    siteDir,
                ),
            ])
            await runNode(
                [join(siteDir, "scripts/docs/endpoints.mjs")],
                { ...childEnv, DOCS_SDK_ROUTES: routesFile },
                siteDir,
            )
        } finally {
            await rm(tempDir, { recursive: true, force: true })
        }
    } else {
        // endpoints.mjs reads model.json produced by extract.mjs, so extract must finish first
        for (const script of ["extract.mjs", "endpoints.mjs"])
            await runNode([join(siteDir, "scripts/docs", script)], childEnv, siteDir)
    }
    await rm(join(out, "examples"), { recursive: true, force: true })
    await cp(join(sdkDir, "examples"), join(out, "examples"), {
        recursive: true,
        filter: (path) => !/[\\/](node_modules|dist)$/.test(path),
    })
    const changelog = await readFile(join(sdkDir, "CHANGELOG.md"), "utf8").catch(() => "")
    const pending = withPending ? await unreleasedNotes(workspaceDir) : ""
    await writeFile(join(out, "changelog.md"), changelogPage(changelog, pending))
}

// Patches source.sdk.commit inside reference/endpoints.json on cache hit so unrelated commits keep the cache warm
async function patchEndpointsCommit(out, resolvedGitHead) {
    const endpointsFile = join(out, "reference/endpoints.json")
    let parsed
    try {
        parsed = JSON.parse(await readFile(endpointsFile, "utf8"))
    } catch {
        return false
    }
    if (!parsed || typeof parsed !== "object") return false
    if (parsed.source?.sdk && typeof parsed.source.sdk === "object") {
        const desired = resolvedGitHead ?? null
        if (parsed.source.sdk.commit !== desired) {
            parsed.source.sdk.commit = desired
            const tempFile = join(
                dirname(endpointsFile),
                `.endpoints.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
            )
            await writeFile(tempFile, JSON.stringify(parsed, null, 1) + "\n")
            await rename(tempFile, endpointsFile)
        }
    }
    return true
}

export async function generate(
    out,
    {
        withPending = false,
        env = process.env,
        cacheFile = defaultGenerateCacheFile,
        siteDir = site,
        sdkDir = sdk,
        workspaceDir = resolve(siteDir, ".."),
        gitHead,
        runGeneration,
    } = {},
) {
    const resolvedOut = resolve(out)
    const cacheEnabled = isGenerateCacheEnabled(env)
    let inputHash = null

    if (cacheEnabled) {
        const computed = await computeGenerateInputHash({ siteDir, sdkDir, workspaceDir, withPending, env })
        inputHash = computed.hash
        const stamp = await readStamp(cacheFile)
        if (
            stamp.outputs[resolvedOut] === inputHash &&
            (await hasExpectedGenerateOutputs(resolvedOut, computed.expectedExampleFiles))
        ) {
            const resolvedGitHead = gitHead !== undefined ? gitHead : readGitHead(resolve(workspaceDir, ".."))
            if (await patchEndpointsCommit(resolvedOut, resolvedGitHead)) {
                console.log("Docs content is up to date, skipping generation")
                return { skipped: true, hash: inputHash }
            }
        }
    }

    // Drop any previous stamp for this output before overwriting so a clean or --with-pending run can never leave an older
    // matching stamp behind for a later cached run
    await clearStamp(cacheFile, resolvedOut)

    if (runGeneration) {
        await runGeneration({ out: resolvedOut, withPending, env })
    } else {
        await runDefaultGeneration(resolvedOut, { withPending, env, siteDir, sdkDir, workspaceDir })
    }

    if (cacheEnabled && inputHash) {
        await writeStamp(cacheFile, resolvedOut, inputHash)
    }

    return { skipped: false, hash: inputHash }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const args = process.argv.slice(2)
    const out = args.includes("--out") ? resolve(args[args.indexOf("--out") + 1]) : join(site, "content")
    await generate(out, { withPending: args.includes("--with-pending") })
}
