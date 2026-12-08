// Builds the public site from the published versions' snapshots in released/, which scripts/fetch-releases.js imports. The newest version
// (Stable, otherwise Nightly) is the site: its docs live at /docs/ and only they are indexed. Every other served version gets its own
// docs, reference and search under its own address: /docs/nightly/ (only when Nightly is strictly newer than Stable) and
// /docs/<exact Stable version>/. They are told to stay out of search results, so one page never competes with itself. /docs/latest/,
// the newest version's own address, and /docs/nightly/ when Stable is newer than or equal to Nightly redirect to /docs/.
// The version menu marks the versions npm marks as deprecated, read fresh from npm's registry on every build, so a later deprecation
// shows with the next build. A build that can't read it stops, rather than leave a deprecation out. --registry FILE reads that
// document from a file instead, which the version check uses for its made-up versions
// Usage: node scripts/docs/build-public.mjs [--released FOLDER] [--out FOLDER] [--registry FILE] [--skip-search]
import { spawn } from "node:child_process"
import { appendFile, cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { cpuBudget, parallelLanes, runBounded } from "../../../scripts/concurrency.mjs"
import {
    compareVersions,
    npmVersionStatus,
    parseVersion,
    planDocsChannels,
    validateSnapshot,
} from "../versions.js"
import { prepareNightlySdkDir, selectPlaygroundNightly } from "../playground-channels.mjs"
import { snapshotContent } from "./snapshot-content.mjs"
import { writeSearchWords } from "./search-words.mjs"

const site = fileURLToPath(new URL("../../", import.meta.url))
const packageName = "@neontechspace/fluxerly"
const bin = (name) => join(site, "node_modules/.bin", name)
const ioConcurrency = Math.min(32, Math.max(8, cpuBudget() * 2))
const isolatedRootEntries = [
    { name: "scripts", isDirectory: true },
    { name: "public", isDirectory: true },
    { name: "content", isDirectory: true },
    { name: "package.json", isDirectory: false },
    { name: "tsconfig.json", isDirectory: false },
]

export function publicBuildConcurrency(options = {}) {
    return parallelLanes({ envVar: "FLUXERLY_PUBLIC_BUILD_CONCURRENCY", perLaneCores: 4, max: 3, ...options })
}

const buildSlug = (target, isNewest) => (isNewest ? "newest" : target.path).replace(/[^a-zA-Z0-9._-]+/g, "_")

function isInside(parent, child) {
    const rel = relative(resolve(parent), resolve(child))
    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)
}

async function linkEntry(target, linkPath, isDirectory) {
    await symlink(resolve(target), linkPath, isDirectory ? (process.platform === "win32" ? "junction" : "dir") : "file")
}

// Create a docs-only srcDir so non-newest versions skip compiling homepage, playground and feature pages that are discarded.
// Copy the small pages/docs route tree as real files instead of symlinking it so Astro's page-to-CSS matcher sees the same path Vite resolves
export async function prepareDocsSrcDir({ siteDir = site, targetDir }) {
    const srcDir = join(siteDir, "src")
    const pagesDir = join(targetDir, "pages")
    await mkdir(pagesDir, { recursive: true })
    const entries = await readdir(srcDir, { withFileTypes: true })
    await Promise.all(
        entries
            .filter((entry) => entry.name !== "pages")
            .map((entry) => linkEntry(join(srcDir, entry.name), join(targetDir, entry.name), entry.isDirectory())),
    )
    await cp(join(srcDir, "pages", "docs"), join(pagesDir, "docs"), { recursive: true })
    return targetDir
}

// Create an isolated Astro project root so concurrent version builds never share .astro/data-store.json or caches
export async function prepareIsolatedAstroRoot({ siteDir = site, rootDir, srcDir }) {
    await mkdir(rootDir, { recursive: true })
    const entries = [
        // When rootDir is inside siteDir (such as under .astro/), Node and Vite resolve siteDir/node_modules via ancestor
        // lookup. Omitting a node_modules symlink under a gitignored .astro/ root prevents Tailwind Oxide from scanning it
        ...(isInside(siteDir, rootDir) ? [] : [{ name: "node_modules", isDirectory: true }]),
        ...isolatedRootEntries,
    ]
    await Promise.all(
        entries.map((entry) => linkEntry(join(siteDir, entry.name), join(rootDir, entry.name), entry.isDirectory)),
    )
    await linkEntry(srcDir, join(rootDir, "src"), true)
    const configUrl = pathToFileURL(join(siteDir, "astro.config.mjs")).href
    await writeFile(join(rootDir, "astro.config.mjs"), `export { default } from ${JSON.stringify(configUrl)}\n`)
    return rootDir
}

function runBin(command, args, options = {}) {
    return new Promise((done, fail) => {
        const child = spawn(command, args, { cwd: site, stdio: "inherit", ...options })
        child.once("error", fail)
        child.once("close", (code, signal) => {
            if (code === 0) done()
            else
                fail(
                    new Error(
                        `Command ${command} ${args.join(" ")} failed with ${signal ? `signal ${signal}` : `exit code ${code}`}`,
                    ),
                )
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
    return (
        html
            .replace(anchor, (tag) =>
                tag.includes("data-docs-version") ? tag : tag.replace(/href="\/docs\//, `href="${base}`),
            )
            .replace(/<link rel="canonical"[^>]*>/, '<meta name="robots" content="noindex, nofollow" />')
            .replace(/<meta name="robots" content="noindex"\s*\/?>/, '<meta name="robots" content="noindex, nofollow" />')
            // The share address and the structured data name this version too
            .replaceAll(`"https://fluxerly.neontechspace.com/docs/`, `"https://fluxerly.neontechspace.com${base}`)
    )
}

// Extracts hashed homepage font and stylesheet URLs from dist/index.html into a Cloudflare Early Hints block
// so dist/_headers stays synced with every build without hardcoding hashed /_astro/ filenames in public/_headers
export function buildHomeEarlyHints(indexHtml) {
    const hints = []
    const seen = new Set()
    const headEnd = indexHtml.indexOf("</head>")
    const head = headEnd >= 0 ? indexHtml.slice(0, headEnd) : indexHtml
    const linkTags = head.matchAll(/<link\b[^>]*>/gi)
    for (const [tag] of linkTags) {
        const href = /\bhref="(\/_astro\/[^"]+)"/i.exec(tag)?.[1]
        if (!href || seen.has(href)) continue
        const isFontPreload = /\brel="preload"/i.test(tag) && /\bas="font"/i.test(tag) && href.endsWith(".woff2")
        const isStylesheet = /\brel="stylesheet"/i.test(tag) && href.endsWith(".css")
        if (isFontPreload) {
            seen.add(href)
            hints.push(`  Link: <${href}>; rel=preload; as=font; type=font/woff2; crossorigin`)
        } else if (isStylesheet) {
            seen.add(href)
            hints.push(`  Link: <${href}>; rel=preload; as=style`)
        }
    }
    return hints.length > 0 ? `/\n${hints.join("\n")}\n` : ""
}

// Appends Disallow rules for every non-newest version emitted into the public build inside the User-agent: * block,
// preserving valid RFC 9309 group structure and deduplicating against static entries in public/robots.txt
export function updatePublicRobots(robotsText, builds) {
    const normalized = robotsText.replaceAll("\r\n", "\n")
    const lines = normalized.split("\n")
    const existing = new Set(lines.map((line) => line.trim()))
    const missing = []
    for (const target of builds) {
        const rule = `Disallow: /docs/${target.path}/`
        if (!existing.has(rule)) {
            existing.add(rule)
            missing.push(rule)
        }
    }
    if (!missing.length) return normalized
    const sitemapIndex = lines.findIndex((line) => line.trim().startsWith("Sitemap:"))
    if (sitemapIndex > 0) {
        let insertAt = sitemapIndex
        while (insertAt > 0 && lines[insertAt - 1].trim() === "") insertAt -= 1
        lines.splice(insertAt, 0, ...missing)
        return lines.join("\n")
    }
    const trimmed = normalized.trimEnd()
    return `${trimmed}\n${missing.join("\n")}\n`
}

export async function rewriteVersionDocs(docs, base, concurrency = ioConcurrency) {
    const files = (await filesUnder(docs)).filter((path) => path.endsWith(".html") || path.endsWith("peek.json"))
    await runBounded(files, concurrency, async (path) => {
        const text = await readFile(path, "utf8")
        const updated = path.endsWith(".html") ? moveLinks(text, base) : text.replaceAll('"/docs/', `"${base}`)
        if (updated !== text) await writeFile(path, updated)
    })
}

// Runs isolated Astro version builds up to buildConcurrency in parallel while overlapping link rewrites and search indexing
export async function runPublicPipeline({
    newest,
    builds,
    out,
    temporary,
    skipSearch = false,
    buildConcurrency = 1,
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

    const concurrency = Math.max(1, Math.floor(buildConcurrency))
    const buildTasks = []
    const postTasks = []
    let buildFailed = false
    let postFailure = null
    const trackBuildTask = (task) => {
        task.catch(() => {
            buildFailed = true
        })
        buildTasks.push(task)
        return task
    }
    const trackPostTask = (task) => {
        task.catch((error) => {
            postFailure ??= error
        })
        postTasks.push(task)
        return task
    }

    const emptyPublicDir = join(temporary, "empty-public")
    const docsSrcDir = join(temporary, "src-docs")
    const buildOptionsFor = (target, isNewest) => {
        const slug = buildSlug(target, isNewest)
        return {
            isNewest,
            rootDir: join(temporary, "astro-root", slug),
            env: {
                ...(isNewest ? {} : { DOCS_PUBLIC_DIR: emptyPublicDir, DOCS_SRC_DIR: docsSrcDir }),
                ASTRO_CACHE_DIR: join(temporary, "astro-cache", slug),
                VITE_CACHE_DIR: join(temporary, "vite-cache", slug),
            },
        }
    }

    const built = Array.from({ length: builds.length })

    try {
        if (concurrency === 1) {
            await buildVersion(newest, out, buildOptionsFor(newest, true))
            if (!skipSearch) {
                trackPostTask(
                    (async () => {
                        await runPagefind(out)
                        await runSearchWords(out)
                    })(),
                )
            }

            for (let index = 0; index < builds.length; index++) {
                if (postFailure) throw postFailure
                const target = builds[index]
                const base = `/docs/${target.path}/`
                const outDir = join(temporary, "built", target.path)
                await buildVersion(target, outDir, buildOptionsFor(target, false))
                const docs = join(outDir, "docs")
                built[index] = { target, outDir, docs }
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
        } else {
            const items = [
                { target: newest, isNewest: true, buildIndex: -1 },
                ...builds.map((target, buildIndex) => ({ target, isNewest: false, buildIndex })),
            ]
            await runBounded(items, concurrency, (item) =>
                trackBuildTask(
                    (async () => {
                        if (postFailure) throw postFailure
                        if (item.isNewest) {
                            await buildVersion(item.target, out, buildOptionsFor(item.target, true))
                            if (!skipSearch && !buildFailed && !postFailure) {
                                trackPostTask(
                                    (async () => {
                                        await runPagefind(out)
                                        await runSearchWords(out)
                                    })(),
                                )
                            }
                            return
                        }
                        const base = `/docs/${item.target.path}/`
                        const outDir = join(temporary, "built", item.target.path)
                        await buildVersion(item.target, outDir, buildOptionsFor(item.target, false))
                        const docs = join(outDir, "docs")
                        built[item.buildIndex] = { target: item.target, outDir, docs }
                        if (!buildFailed && !postFailure) {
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
                    })(),
                ),
            )
        }

        await Promise.all(postTasks)

        for (const item of built) await copyVersion(item)
        await writeMetadata()
    } finally {
        await Promise.allSettled(buildTasks)
        await Promise.allSettled(postTasks)
        await cleanup(temporary)
    }
}

// Computes served version entries, secondary build targets and static redirects from published snapshots and npm status
export function planPublicBuild({ versions, deprecated = {}, removed = {} }) {
    const { servedChannels, newest, nightly, nightlyAhead, nightlyMatchesStable } = planDocsChannels(versions)
    if (!newest)
        throw new Error(
            "A public build needs at least one published version with a current docs snapshot in released/",
        )
    // Older Stable versions keep their own addresses, listed after the channels
    const others = versions
        .filter(
            (version) =>
                parseVersion(version).channel === "stable" &&
                !servedChannels.some((target) => target.version === version),
        )
        .sort(compareVersions)
        .reverse()
        .map((version) => ({ version, label: version, path: version }))
    const baseOf = (target) => (target.version === newest.version ? "/docs/" : `/docs/${target.path}/`)
    const hasLiveNewerNightly = Boolean(
        nightlyAhead && nightly && !deprecated[nightly.version] && !removed[nightly.version],
    )
    const versionEntry = (target) => ({
        label: target.label,
        version: target.version,
        base: baseOf(target),
        ...(deprecated[target.version] ? { deprecated: deprecated[target.version] } : {}),
        ...(removed[target.version] ? { removed: removed[target.version] } : {}),
        ...(target.label === "Nightly" && hasLiveNewerNightly ? { aheadOfStable: true } : {}),
        ...(target.label === "Stable" && nightlyMatchesStable ? { nightlyMatchesStable: true } : {}),
    })
    const shown = servedChannels.map(versionEntry)
    const olderEntries = others.map(versionEntry)
    const builds = [...servedChannels.slice(1), ...others]
    const redirects = [
        "/docs/latest /docs/ 302",
        "/docs/latest/* /docs/:splat 302",
        `/docs/${newest.path} /docs/ 302`,
        `/docs/${newest.path}/* /docs/:splat 302`,
        ...(newest.label === "Stable" && !nightlyAhead
            ? ["/docs/nightly /docs/ 302", "/docs/nightly/* /docs/:splat 302"]
            : []),
    ]
    return { newest, servedChannels, others, shown, olderEntries, builds, redirects, nightlyAhead, nightlyMatchesStable }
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
    if (snapshots.size === 0)
        throw new Error("A public build needs at least one published version with a current docs snapshot in released/")

    const snapshotVersions = [...snapshots.keys()]
    const initialPlan = planPublicBuild({ versions: snapshotVersions })
    const servedVersions = [...initialPlan.servedChannels, ...initialPlan.others].map((target) => target.version)

    /** The package's registry document, which says which versions are deprecated. Read on every build, since a deprecation can come at any time.
     * npm's short form for installs carries each version's deprecation too, and stays small while the full document grows with every nightly */
    async function readRegistry() {
        if (registryAt >= 0) return JSON.parse(await readFile(resolve(process.argv[registryAt + 1]), "utf8"))
        const url = `https://registry.npmjs.org/${packageName.replace("/", "%2F")}`
        const response = await fetch(url, {
            headers: { accept: "application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8" },
            signal: AbortSignal.timeout(30_000),
        })
        if (!response.ok) throw new Error(`${url} answered ${response.status}`)
        return response.json()
    }
    let registry
    let deprecated
    let removed
    try {
        registry = await readRegistry()
        ;({ deprecated, removed } = npmVersionStatus(registry, servedVersions, {
            required: initialPlan.servedChannels.map((target) => target.version),
        }))
    } catch (error) {
        throw new Error(
            `The public build reads npm's registry to check release status in the version menu, and couldn't: ${error.message}. It stops rather than leave a status out`,
            { cause: error },
        )
    }
    const { newest, shown, olderEntries, builds, redirects } = planPublicBuild({
        versions: snapshotVersions,
        deprecated,
        removed,
    })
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

    let docsSrcPromise
    const ensureDocsSrc = (targetDir) => (docsSrcPromise ??= prepareDocsSrcDir({ siteDir: site, targetDir }))
    let emptyPublicPromise
    const ensureEmptyPublic = (targetDir) => (emptyPublicPromise ??= mkdir(targetDir, { recursive: true }))

    async function buildVersion(
        target,
        outDir,
        { env: extraEnv = {}, isNewest = target.version === newest.version, rootDir } = {},
    ) {
        const content = await materialize(snapshots.get(target.version))
        const srcDir = isNewest
            ? join(site, "src")
            : await ensureDocsSrc(extraEnv.DOCS_SRC_DIR ?? join(temporary, "src-docs"))
        if (extraEnv.DOCS_PUBLIC_DIR) await ensureEmptyPublic(extraEnv.DOCS_PUBLIC_DIR)
        const isolatedRoot = await prepareIsolatedAstroRoot({
            siteDir: site,
            rootDir: rootDir ?? join(temporary, "astro-root", buildSlug(target, isNewest)),
            srcDir,
        })
        const env = {
            ...process.env,
            ...extraEnv,
            DOCS_CONTENT: content,
            // Point Astro directly at the real non-symlinked srcDir so Vite module IDs match Astro's CSS-to-page map
            DOCS_SRC_DIR: srcDir,
            DOCS_VERSION: target.version,
            DOCS_SNAPSHOT_COMMIT: snapshots.get(target.version).sourceCommit,
            DOCS_VERSIONS: JSON.stringify(shown),
            DOCS_OLDER_VERSIONS: JSON.stringify(olderEntries),
            ...(isNewest ? {} : { PUBLIC_DOCS_BASE: `/docs/${target.path}/` }),
            // npm's plain install follows `latest`, so only the newest Stable's pages can rely on it. Every other page names its exact version
            ...(isNewest && target.label === "Stable" ? {} : { DOCS_PACKAGE_SPEC: `${packageName}@${target.version}` }),
            // The homepage's short command, for a site with no Stable yet
            ...(isNewest && target.label !== "Stable" ? { PUBLIC_PACKAGE_SPEC: `${packageName}@nightly` } : {}),
            ...(isNewest && playgroundNightlyDir
                ? {
                      PLAYGROUND_NIGHTLY_SDK_DIR: playgroundNightlyDir,
                      PLAYGROUND_NIGHTLY_VERSION: playgroundNightlyVersion,
                  }
                : {}),
        }
        if (isNewest) delete env.DOCS_PUBLIC_DIR
        await runBin(bin("astro"), ["build", "--root", isolatedRoot, "--outDir", outDir], { env })
    }

    await runPublicPipeline({
        newest,
        builds,
        out,
        temporary,
        skipSearch,
        buildConcurrency: publicBuildConcurrency(),
        buildVersion,
        runPagefind: (directory) => runBin(bin("pagefind"), ["--site", directory]),
        copyVersion: async ({ target, outDir, docs }) => {
            await cp(docs, join(out, "docs", target.path), { recursive: true })
            await cp(join(outDir, "_astro"), join(out, "_astro"), { recursive: true })
        },
        writeMetadata: async () => {
            // Addresses that lead to the newest version, and those that must stay out of search results
            await writeFile(join(out, "_redirects"), `${redirects.join("\n")}\n`)
            const hidden = builds
                .map((target) => `/docs/${target.path}/*\n  ! X-Robots-Tag\n  X-Robots-Tag: noindex, nofollow\n`)
                .join("\n")
            const homeIndex = await readFile(join(out, "index.html"), "utf8").catch(() => null)
            const homeHints = homeIndex ? buildHomeEarlyHints(homeIndex) : ""
            const extraHeaders = [homeHints, hidden].filter(Boolean).join("\n")
            if (extraHeaders) await appendFile(join(out, "_headers"), `\n${extraHeaders}`)
            const robotsPath = join(out, "robots.txt")
            const robotsText = await readFile(robotsPath, "utf8").catch(() => null)
            if (robotsText !== null) {
                const updatedRobots = updatePublicRobots(robotsText, builds)
                if (updatedRobots !== robotsText) await writeFile(robotsPath, updatedRobots)
            }
        },
    })

    console.log(
        JSON.stringify({
            newest: newest.version,
            others: builds.map((target) => target.version),
            deprecated: Object.keys(deprecated),
            removed: Object.keys(removed),
        }),
    )
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    await main()
}
