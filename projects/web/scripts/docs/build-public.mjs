// Builds the public site from the published versions' snapshots in released/, which scripts/fetch-releases.js imports. The newest version
// (Stable, otherwise Nightly) is the site: its docs live at /docs/ and only they are indexed. Every other version gets its own
// docs, reference and search under its own address: /docs/nightly/ and /docs/<exact Stable version>/. They are told to stay out of
// search results, so one page never competes with itself. /docs/latest/ and the newest version's own address redirect to /docs/.
// The version menu marks the versions npm marks as deprecated, read fresh from npm's registry on every build, so a later deprecation
// shows with the next build. A build that can't read it stops, rather than leave a deprecation out. --registry FILE reads that
// document from a file instead, which the version check uses for its made-up versions
// Usage: node scripts/docs/build-public.mjs [--released FOLDER] [--out FOLDER] [--registry FILE] [--skip-search]
import { spawn } from "node:child_process"
import { appendFile, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { cpuBudget, runBounded } from "../../../scripts/concurrency.mjs"
import { channelTargets, compareVersions, npmDeprecations, parseVersion, validateSnapshot } from "../versions.js"
import { prepareNightlySdkDir, selectPlaygroundNightly } from "../playground-channels.mjs"
import { snapshotContent } from "./snapshot-content.mjs"
import { writeSearchWords } from "./search-words.mjs"

const site = fileURLToPath(new URL("../../", import.meta.url))
const packageName = "@neontechspace/fluxerly"
const bin = (name) => join(site, "node_modules/.bin", name)
const ioConcurrency = Math.min(32, Math.max(8, cpuBudget() * 2))

function runBin(command, args, options = {}) {
    return new Promise((done, fail) => {
        const child = spawn(command, args, { cwd: site, stdio: "inherit", ...options })
        child.once("error", fail)
        child.once("close", (code, signal) => {
            if (code === 0) done()
            else fail(new Error(`Command ${command} ${args.join(" ")} failed with ${signal ? `signal ${signal}` : `exit code ${code}`}`))
        })
    })
}

async function filesUnder(directory) {
    const entries = await readdir(directory, { recursive: true, withFileTypes: true })
    return entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name))
}

const anchor = /<a\b[^>]*>/g
// A version's pages keep the reader in that version. The links in the version switch name their own version and stay as they are
export function moveLinks(html, base) {
    return html
        .replace(anchor, (tag) => (tag.includes("data-docs-version") ? tag : tag.replace(/href="\/docs\//, `href="${base}`)))
        .replace(/<link rel="canonical"[^>]*>/, '<meta name="robots" content="noindex" />')
        // The share address and the structured data name this version too
        .replaceAll(`"https://fluxerly.neontechspace.com/docs/`, `"https://fluxerly.neontechspace.com${base}`)
}

export async function rewriteVersionDocs(docs, base, concurrency = ioConcurrency) {
    const files = (await filesUnder(docs)).filter((path) => path.endsWith(".html") || path.endsWith("peek.json"))
    await runBounded(files, concurrency, async (path) => {
        const text = await readFile(path, "utf8")
        const updated = path.endsWith(".html") ? moveLinks(text, base) : text.replaceAll('"/docs/', `"${base}`)
        if (updated !== text) await writeFile(path, updated)
    })
}

// Astro builds run one at a time because they share .astro/data-store.json, while each completed build's link rewrites and search indexing overlap with the next build
export async function runPublicPipeline({
    newest,
    builds,
    out,
    temporary,
    skipSearch = false,
    buildVersion,
    rewriteDocs = rewriteVersionDocs,
    runPagefind,
    writeWords = writeSearchWords,
    copyVersion,
    writeMetadata,
    cleanup = (directory) => rm(directory, { recursive: true, force: true }),
}) {
    // Search-word indexing patches globalThis.fetch and shares its spelling cache, so keep its runs serialized
    let searchWordsTail = Promise.resolve()
    const runSearchWords = (directory) => {
        const run = searchWordsTail.catch(() => {}).then(() => writeWords(directory))
        searchWordsTail = run
        return run
    }

    const postTasks = []
    let postFailure = null
    const trackPostTask = (task) => {
        task.catch((error) => {
            postFailure ??= error
        })
        postTasks.push(task)
        return task
    }

    const emptyPublicDir = join(temporary, "empty-public")

    try {
        await buildVersion(newest, out, { env: {} })
        if (!skipSearch) {
            trackPostTask(
                (async () => {
                    await runPagefind(out)
                    await runSearchWords(out)
                })(),
            )
        }

        const built = []
        for (const target of builds) {
            if (postFailure) throw postFailure
            const base = `/docs/${target.path}/`
            const outDir = join(temporary, "built", target.path)
            await buildVersion(target, outDir, { env: { DOCS_PUBLIC_DIR: emptyPublicDir } })
            const docs = join(outDir, "docs")
            built.push({ target, outDir, docs })
            trackPostTask(
                (async () => {
                    await rewriteDocs(docs, base)
                    if (!skipSearch) {
                        await runPagefind(docs)
                        await runSearchWords(docs)
                    }
                })(),
            )
        }

        await Promise.all(postTasks)

        for (const item of built) await copyVersion(item)
        await writeMetadata()
    } finally {
        await Promise.allSettled(postTasks)
        await cleanup(temporary)
    }
}

async function main() {
    const option = (name, fallback) => {
        const at = process.argv.indexOf(name)
        return resolve(at < 0 ? fallback : process.argv[at + 1])
    }
    const released = option("--released", join(site, "released"))
    const out = option("--out", join(site, "dist"))
    const registryAt = process.argv.indexOf("--registry")
    const skipSearch = process.argv.includes("--skip-search")

    const snapshots = new Map()
    for (const name of (await readdir(released).catch(() => [])).filter((file) => file.endsWith(".json"))) {
        const snapshot = validateSnapshot(JSON.parse(await readFile(join(released, name), "utf8")))
        snapshots.set(snapshot.version, snapshot)
    }
    if (snapshots.size === 0) throw new Error("A public build needs at least one published version with a current docs snapshot in released/")

    const channels = channelTargets([...snapshots.keys()])
    const newest = channels[0]
    // Older Stable versions keep their own addresses, listed after the channels
    const others = [...snapshots.keys()]
        .filter((version) => parseVersion(version).channel === "stable" && !channels.some((target) => target.version === version))
        .sort(compareVersions)
        .reverse()
        .map((version) => ({ version, label: version, path: version }))
    const baseOf = (target) => (target.version === newest.version ? "/docs/" : `/docs/${target.path}/`)

    /** The package's registry document, which says which versions are deprecated. Read on every build, since a deprecation can come at any time.
     * npm's short form for installs carries each version's deprecation too, and stays small while the full document grows with every nightly */
    async function readRegistry() {
        if (registryAt >= 0) return JSON.parse(await readFile(resolve(process.argv[registryAt + 1]), "utf8"))
        const url = `https://registry.npmjs.org/${packageName.replace("/", "%2F")}`
        const response = await fetch(url, { headers: { accept: "application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8" }, signal: AbortSignal.timeout(30_000) })
        if (!response.ok) throw new Error(`${url} answered ${response.status}`)
        return response.json()
    }
    let registry
    let deprecated
    try {
        registry = await readRegistry()
        deprecated = npmDeprecations(registry, [...snapshots.keys()])
    } catch (error) {
        throw new Error(`The public build reads npm's registry to mark deprecated versions in the version menu, and couldn't: ${error.message}. It stops rather than leave a deprecation out`, { cause: error })
    }
    // Optional Nightly SDK channel for the Playground: built only when npm @nightly is strictly newer than Stable
    let playgroundNightlyDir = ""
    let playgroundNightlyVersion = ""
    if (registryAt < 0 && newest.label === "Stable") {
        const nightlyTarget = selectPlaygroundNightly(registry, newest.version)
        if (nightlyTarget) {
            playgroundNightlyDir = await prepareNightlySdkDir(nightlyTarget)
            playgroundNightlyVersion = nightlyTarget.version
        }
    }
    const versionEntry = (target) => ({ label: target.label, version: target.version, base: baseOf(target), ...(deprecated[target.version] ? { deprecated: deprecated[target.version] } : {}) })
    const shown = channels.map(versionEntry)
    const builds = [...channels.slice(1), ...others]

    await rm(out, { recursive: true, force: true })
    // Astro moves files into its output, so the builds stay on the project's own disk
    await mkdir(join(site, ".astro"), { recursive: true })
    const temporary = await mkdtemp(join(site, ".astro/public-"))

    async function materialize(snapshot) {
        const root = join(temporary, "content", snapshot.version)
        const folders = [...new Set(snapshot.files.map((file) => dirname(join(root, file.path))))]
        await Promise.all(folders.map((folder) => mkdir(folder, { recursive: true })))
        await runBounded(snapshot.files, ioConcurrency, async (file) => {
            await writeFile(join(root, file.path), snapshotContent(snapshot, file))
        })
        return root
    }

    async function buildVersion(target, outDir, { env: extraEnv = {} } = {}) {
        const isNewest = target.version === newest.version
        const content = await materialize(snapshots.get(target.version))
        if (extraEnv.DOCS_PUBLIC_DIR) await mkdir(extraEnv.DOCS_PUBLIC_DIR, { recursive: true })
        await rm(join(site, ".astro/data-store.json"), { force: true })
        await rm(join(site, "node_modules/.astro/data-store.json"), { force: true })
        const env = {
            ...process.env,
            ...extraEnv,
            DOCS_CONTENT: content,
            DOCS_VERSION: target.version,
            DOCS_SNAPSHOT_COMMIT: snapshots.get(target.version).sourceCommit,
            DOCS_VERSIONS: JSON.stringify(shown),
            DOCS_OLDER_VERSIONS: JSON.stringify(others.map(versionEntry)),
            ...(isNewest ? {} : { PUBLIC_DOCS_BASE: `/docs/${target.path}/` }),
            // npm's plain install follows `latest`, so only the newest Stable's pages can rely on it. Every other page names its exact version
            ...(isNewest && target.label === "Stable" ? {} : { DOCS_PACKAGE_SPEC: `${packageName}@${target.version}` }),
            // The homepage's short command, for a site with no Stable yet
            ...(isNewest && target.label !== "Stable" ? { PUBLIC_PACKAGE_SPEC: `${packageName}@nightly` } : {}),
            ...(isNewest && playgroundNightlyDir
                ? { PLAYGROUND_NIGHTLY_SDK_DIR: playgroundNightlyDir, PLAYGROUND_NIGHTLY_VERSION: playgroundNightlyVersion }
                : {}),
        }
        if (isNewest) delete env.DOCS_PUBLIC_DIR
        await runBin(bin("astro"), ["build", "--outDir", outDir], { env })
    }

    await runPublicPipeline({
        newest,
        builds,
        out,
        temporary,
        skipSearch,
        buildVersion,
        runPagefind: (directory) => runBin(bin("pagefind"), ["--site", directory]),
        copyVersion: async ({ target, outDir, docs }) => {
            await cp(docs, join(out, "docs", target.path), { recursive: true })
            await cp(join(outDir, "_astro"), join(out, "_astro"), { recursive: true })
        },
        writeMetadata: async () => {
            // Addresses that lead to the newest version, and those that must stay out of search results
            const redirects = ["/docs/latest /docs/ 302", "/docs/latest/* /docs/:splat 302"]
            const newestAddress = `/docs/${newest.path}`
            redirects.push(`${newestAddress} /docs/ 302`, `${newestAddress}/* /docs/:splat 302`)
            await writeFile(join(out, "_redirects"), `${redirects.join("\n")}\n`)
            const hidden = builds.map((target) => `/docs/${target.path}/*\n  X-Robots-Tag: noindex\n`).join("\n")
            if (hidden) await appendFile(join(out, "_headers"), `\n${hidden}`)
        },
    })

    console.log(JSON.stringify({ newest: newest.version, others: builds.map((target) => target.version), deprecated: Object.keys(deprecated) }))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    await main()
}
