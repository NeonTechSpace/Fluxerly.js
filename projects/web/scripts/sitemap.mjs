import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { starterExamples } from "../../sdk/src/internal/starter-data.ts"
import { isExcludedFromSearch } from "../src/lib/index-policy.mjs"
import { featureFile, metadataDates, seoFile } from "./sitemap-metadata.mjs"

export { isExcludedFromSearch }

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url))
const isoDate = /^\d{4}-\d{2}-\d{2}$/
const commitHash = /^[a-f0-9]{40}$/i
// The Playground loads working-tree examples. The examples guide below uses the release snapshot.
const playgroundExamples = starterExamples
    .filter((name) => name !== "starter")
    .map((name) => `projects/sdk/examples/${name}/`)
const sitePaths = ["projects/web/src", ...playgroundExamples]
const docsPaths = [
    "projects/web/content",
    "projects/sdk/src",
    "projects/sdk/examples",
    "projects/sdk/CHANGELOG.md",
    "projects/release/upstream/manifest.json",
]

// Per-module SDK file prefixes so a commit in one SDK area only updates lastmod for the matching API reference pages
const apiModulePrefixes = {
    "builders-and-formatting": [
        "projects/sdk/src/builders.ts",
        "projects/sdk/src/embeds.ts",
        "projects/sdk/src/colors.ts",
        "projects/sdk/src/text.ts",
        "projects/sdk/src/assets.ts",
        "projects/sdk/src/attachments.ts",
        "projects/sdk/src/api/default/attachments.ts",
        "projects/sdk/src/api/effect/attachments.ts",
    ],
    embedbuilder: ["projects/sdk/src/embeds.ts", "projects/sdk/src/builders.ts", "projects/sdk/src/colors.ts"],
    messagebuilder: ["projects/sdk/src/builders.ts", "projects/sdk/src/embeds.ts", "projects/sdk/src/attachments.ts"],
    caching: [
        "projects/sdk/src/cache.ts",
        "projects/sdk/src/cache-snapshot.ts",
        "projects/sdk/src/api/default/cache.ts",
        "projects/sdk/src/api/effect/cache.ts",
    ],
    channels: [
        "projects/sdk/src/channels.ts",
        "projects/sdk/src/threads.ts",
        "projects/sdk/src/stages.ts",
        "projects/sdk/src/voice.ts",
        "projects/sdk/src/api/default/channels.ts",
        "projects/sdk/src/api/default/threads.ts",
        "projects/sdk/src/api/default/stages.ts",
        "projects/sdk/src/api/default/voice.ts",
        "projects/sdk/src/api/effect/channels.ts",
        "projects/sdk/src/api/effect/threads.ts",
        "projects/sdk/src/api/effect/stages.ts",
        "projects/sdk/src/api/effect/voice.ts",
    ],
    "channels-and-threads": ["projects/sdk/src/channels.ts"],
    "client-and-lifecycle": [
        "projects/sdk/src/client.ts",
        "projects/sdk/src/bot-runner.ts",
        "projects/sdk/src/application.ts",
        "projects/sdk/src/instance.ts",
        "projects/sdk/src/gateway.ts",
        "projects/sdk/src/presence.ts",
        "projects/sdk/src/api/default/client.ts",
        "projects/sdk/src/api/default/bot.ts",
        "projects/sdk/src/api/default/application.ts",
        "projects/sdk/src/api/default/instance.ts",
        "projects/sdk/src/api/default/gateway.ts",
        "projects/sdk/src/api/default/presence.ts",
        "projects/sdk/src/api/effect/client.ts",
        "projects/sdk/src/api/effect/bot.ts",
        "projects/sdk/src/api/effect/application.ts",
        "projects/sdk/src/api/effect/instance.ts",
        "projects/sdk/src/api/effect/gateway.ts",
        "projects/sdk/src/api/effect/presence.ts",
    ],
    client: ["projects/sdk/src/client.ts", "projects/sdk/src/api/default/client.ts", "projects/sdk/src/api/effect/client.ts"],
    fluxerclient: ["projects/sdk/src/api/effect/client.ts", "projects/sdk/src/effect.ts"],
    commands: [
        "projects/sdk/src/commands.ts",
        "projects/sdk/src/command-arguments.ts",
        "projects/sdk/src/command-help.ts",
        "projects/sdk/src/default-commands.ts",
        "projects/sdk/src/native-commands.ts",
        "projects/sdk/src/api/default/commands.ts",
        "projects/sdk/src/api/default/guards.ts",
        "projects/sdk/src/api/effect/commands.ts",
        "projects/sdk/src/api/effect/guards.ts",
    ],
    "emoji-and-stickers": [
        "projects/sdk/src/expressions.ts",
        "projects/sdk/src/api/default/emojis.ts",
        "projects/sdk/src/api/default/stickers.ts",
        "projects/sdk/src/api/effect/emojis.ts",
        "projects/sdk/src/api/effect/stickers.ts",
    ],
    errors: [
        "projects/sdk/src/errors.ts",
        "projects/sdk/src/api-errors.ts",
        "projects/sdk/src/error-tools.ts",
        "projects/sdk/src/failures.ts",
        "projects/sdk/src/message-errors.ts",
        "projects/sdk/src/api/default/results.ts",
        "projects/sdk/src/api/effect/failures.ts",
    ],
    "events-and-collectors": [
        "projects/sdk/src/events.ts",
        "projects/sdk/src/collectors.ts",
        "projects/sdk/src/gateway-payloads.ts",
        "projects/sdk/src/reaction-confirm.ts",
        "projects/sdk/src/reaction-pages.ts",
        "projects/sdk/src/api/default/events.ts",
        "projects/sdk/src/api/default/collectors.ts",
        "projects/sdk/src/api/effect/events.ts",
        "projects/sdk/src/api/effect/collectors.ts",
    ],
    "guilds-and-members": [
        "projects/sdk/src/guilds.ts",
        "projects/sdk/src/audit-logs.ts",
        "projects/sdk/src/discovery.ts",
        "projects/sdk/src/member-chunks.ts",
        "projects/sdk/src/member-search.ts",
        "projects/sdk/src/counts.ts",
        "projects/sdk/src/api/default/guilds.ts",
        "projects/sdk/src/api/default/members.ts",
        "projects/sdk/src/api/default/audit-logs.ts",
        "projects/sdk/src/api/default/discovery.ts",
        "projects/sdk/src/api/effect/guilds.ts",
        "projects/sdk/src/api/effect/members.ts",
        "projects/sdk/src/api/effect/audit-logs.ts",
        "projects/sdk/src/api/effect/discovery.ts",
    ],
    "invites-and-webhooks": [
        "projects/sdk/src/invites.ts",
        "projects/sdk/src/webhooks.ts",
        "projects/sdk/src/api/default/invites.ts",
        "projects/sdk/src/api/default/webhooks.ts",
        "projects/sdk/src/api/default/webhook-client.ts",
        "projects/sdk/src/api/effect/invites.ts",
        "projects/sdk/src/api/effect/webhooks.ts",
    ],
    "logging-and-diagnostics": [
        "projects/sdk/src/logging.ts",
        "projects/sdk/src/observer.ts",
        "projects/sdk/src/api/default/logging.ts",
        "projects/sdk/src/api/effect/logging.ts",
    ],
    messages: [
        "projects/sdk/src/messages.ts",
        "projects/sdk/src/message-cleanup.ts",
        "projects/sdk/src/message-search.ts",
        "projects/sdk/src/pins.ts",
        "projects/sdk/src/reactions.ts",
        "projects/sdk/src/pagination.ts",
        "projects/sdk/src/voice-notes.ts",
        "projects/sdk/src/helpers.ts",
        "projects/sdk/src/api/default/messages.ts",
        "projects/sdk/src/api/default/helpers.ts",
        "projects/sdk/src/api/effect/messages.ts",
        "projects/sdk/src/api/effect/helpers.ts",
    ],
    oauth: ["projects/sdk/src/oauth.ts", "projects/sdk/src/api/default/oauth.ts", "projects/sdk/src/api/effect/oauth.ts"],
    options: ["projects/sdk/src/api/default/options.ts", "projects/sdk/src/input-validation.ts", "projects/sdk/src/client.ts"],
    "rest-routes": [
        "projects/sdk/src/rest.ts",
        "projects/sdk/src/rest-routes.ts",
        "projects/sdk/src/api/default/rest.ts",
        "projects/sdk/src/api/effect/rest.ts",
    ],
    "roles-and-permissions": [
        "projects/sdk/src/permissions.ts",
        "projects/sdk/src/role-hierarchy.ts",
        "projects/sdk/src/api/default/roles.ts",
        "projects/sdk/src/api/default/permissions.ts",
        "projects/sdk/src/api/effect/roles.ts",
        "projects/sdk/src/api/effect/permissions.ts",
        "projects/sdk/src/api/effect/hierarchy.ts",
    ],
    "sharding-and-supervision": [
        "projects/sdk/src/sharding.ts",
        "projects/sdk/src/supervisor.ts",
        "projects/sdk/src/default-supervisor.ts",
        "projects/sdk/src/native-supervisor.ts",
        "projects/sdk/src/rate-limit-coordinator.ts",
        "projects/sdk/src/api/default/supervisor.ts",
        "projects/sdk/src/api/effect/supervisor.ts",
    ],
    "users-and-dms": [
        "projects/sdk/src/users.ts",
        "projects/sdk/src/api/default/users.ts",
        "projects/sdk/src/api/default/direct-messages.ts",
        "projects/sdk/src/api/effect/users.ts",
        "projects/sdk/src/api/effect/direct-messages.ts",
    ],
    testing: ["projects/sdk/src/testing.ts", "projects/sdk/src/internal/testing/"],
    fluxertestclient: ["projects/sdk/src/effect-testing.ts", "projects/sdk/src/internal/testing/"],
}

const subpathEntryPrefixes = {
    core: ["projects/sdk/src/core.ts"],
    edge: ["projects/sdk/src/edge.ts"],
    preflight: ["projects/sdk/src/preflight.ts"],
    panels: ["projects/sdk/src/panels.ts"],
    bulk: ["projects/sdk/src/bulk.ts"],
    health: ["projects/sdk/src/health.ts"],
    otel: ["projects/sdk/src/otel.ts"],
}

const featureSnippetsCache = new Map()

function featurePagePrefixes(slug) {
    const pagePath = `projects/web/src/pages/${slug}.astro`
    if (featureSnippetsCache.has(slug)) return featureSnippetsCache.get(slug)
    const prefixes = [
        pagePath,
        `${featureFile}#${slug}`,
        `projects/web/src/components/features/demos/${slug}.ts`,
    ]
    const diskPath = join(repoRoot, pagePath)
    if (existsSync(diskPath)) {
        try {
            const source = readFileSync(diskPath, "utf8")
            for (const match of source.matchAll(/components\/features\/snippets\/([A-Za-z0-9._-]+)/g)) {
                const snippet = `projects/web/src/components/features/snippets/${match[1]}`
                if (!prefixes.includes(snippet)) prefixes.push(snippet)
            }
        } catch {
            // Fall back to the feature page file itself
        }
    }
    featureSnippetsCache.set(slug, prefixes)
    return prefixes
}

export function apiRoutePrefixes(clean) {
    if (clean === "docs/api") {
        return [
            "projects/sdk/src/index.ts",
            "projects/sdk/src/effect.ts",
            "projects/sdk/src/testing.ts",
            "projects/sdk/src/effect-testing.ts",
            "projects/sdk/src/core.ts",
            "projects/sdk/src/edge.ts",
            "projects/sdk/src/preflight.ts",
            "projects/sdk/src/panels.ts",
            "projects/sdk/src/bulk.ts",
            "projects/sdk/src/health.ts",
            "projects/sdk/src/otel.ts",
        ]
    }
    if (clean === "docs/api/endpoints") {
        return [
            "projects/release/upstream/manifest.json",
            "projects/sdk/src/rest-routes.ts",
            "projects/sdk/src/api/default/rest.ts",
            "projects/sdk/src/internal/rest/",
        ]
    }
    if (clean === "docs/api/tasks") {
        return ["projects/sdk/src/api/default/", "projects/sdk/src/api/effect/"]
    }
    const parts = clean.split("/")
    const entry = parts[2]
    const page = parts[3]
    if (!page) {
        if (entry === "js-ts") return ["projects/sdk/src/index.ts", "projects/sdk/src/api/default/"]
        if (entry === "effect") return ["projects/sdk/src/effect.ts", "projects/sdk/src/api/effect/"]
        if (entry === "testing") return ["projects/sdk/src/testing.ts", "projects/sdk/src/internal/testing/"]
        if (entry === "effect-testing") return ["projects/sdk/src/effect-testing.ts", "projects/sdk/src/internal/testing/"]
        if (entry in subpathEntryPrefixes) return subpathEntryPrefixes[entry]
        return ["projects/sdk/src/"]
    }
    if (entry === "core" && page.toLowerCase() === "builders-and-formatting") {
        return [
            "projects/sdk/src/core.ts",
            "projects/sdk/src/assets.ts",
            "projects/sdk/src/builders.ts",
            "projects/sdk/src/embeds.ts",
            "projects/sdk/src/colors.ts",
            "projects/sdk/src/text.ts",
            "projects/sdk/src/internal/markdown.ts",
            "projects/sdk/src/internal/cards.ts",
            "projects/sdk/src/internal/timestamp-styles.ts",
        ]
    }
    if (entry in subpathEntryPrefixes && entry !== "core") {
        return subpathEntryPrefixes[entry]
    }
    const mapped = apiModulePrefixes[page.toLowerCase()]
    if (mapped) {
        if (entry === "effect") {
            const effectSpecific = mapped.filter((prefix) => !prefix.includes("/api/default/"))
            return effectSpecific.length ? effectSpecific : mapped
        }
        if (entry === "js-ts") {
            const defaultSpecific = mapped.filter((prefix) => !prefix.includes("/api/effect/"))
            return defaultSpecific.length ? defaultSpecific : mapped
        }
        return mapped
    }
    if (/error$/i.test(page) || page.toLowerCase() === "sdkdefect") {
        return entry === "testing" || entry === "effect-testing"
            ? ["projects/sdk/src/internal/testing/errors.ts", "projects/sdk/src/testing.ts"]
            : apiModulePrefixes.errors
    }
    if (entry === "testing" || entry === "effect-testing") return ["projects/sdk/src/internal/testing/"]
    if (entry === "effect") return ["projects/sdk/src/api/effect/"]
    return ["projects/sdk/src/"]
}

export function sitemapPaths(pathnames) {
    return pathnames
        .filter((path) => (path === "" || path.endsWith("/")) && !isExcludedFromSearch(path))
        .sort()
}

export function buildSitemap(site, pathnames, lastmod) {
    const resolveDate = typeof lastmod === "function" ? lastmod : () => lastmod
    const entries = sitemapPaths(pathnames).map((path) => {
        const date = resolveDate(path)
        const stamp = date && isoDate.test(date) ? `<lastmod>${date}</lastmod>` : ""
        return `    <url><loc>${new URL(path, site).href}</loc>${stamp}</url>`
    })
    return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries.join("\n")}\n</urlset>\n`
}

// Read the revisions of both shared sources in one Git call. Git reports bytes, not JS string lengths.
function sharedMetadataDates(revisions, checkout) {
    const sources = execFileSync("git", ["cat-file", "--batch"], {
        cwd: checkout,
        input: revisions.map(({ commit, file }) => `${commit}:${file}\n`).join(""),
        maxBuffer: 16 * 1024 * 1024,
        stdio: ["pipe", "pipe", "pipe"],
    })
    let start = 0
    for (const revision of revisions) {
        const end = sources.indexOf(10, start)
        const header = sources.toString("utf8", start, end)
        const size = / blob (\d+)$/.exec(header)?.[1]
        if (!size) throw new Error(`Missing metadata source for ${revision.file} at ${revision.commit}`)
        start = end + 1
        revision.source = sources.toString("utf8", start, start + Number(size))
        start += Number(size) + 1
    }
    return metadataDates(revisions.reverse())
}

// A source commit can establish a modification date. Even the earliest commit of a guide
// or one of an API page's dependencies cannot establish when that page went public.
export function readGitDateRanges(ref, paths, warn = console.warn) {
    try {
        // Astro prerenders from a generated chunk, so import.meta.url no longer points at this script.
        // Git paths below are relative to the checkout, even for an isolated version build.
        const [isShallow, checkout] = execFileSync("git", ["rev-parse", "--is-shallow-repository", "--show-toplevel"], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
        }).trimEnd().split(/\r?\n/)
        if (isShallow === "true") {
            warn(`Page dates omitted for ${ref} because the Git checkout is shallow`)
            return null
        }
        const log = execFileSync("git", ["log", ref, "--format=DATE:%cs:%H", "--name-only", "--", ...paths], {
            cwd: checkout,
            encoding: "utf8",
            maxBuffer: 16 * 1024 * 1024,
            stdio: ["ignore", "pipe", "pipe"],
        })
        const dates = new Map()
        const revisions = []
        let current = ""
        let commit
        for (const raw of log.split("\n")) {
            const line = raw.trim()
            if (!line) continue
            if (line.startsWith("DATE:")) {
                const [, date, hash] = line.split(":")
                current = date
                commit = hash
            } else if (current) {
                if (!dates.has(line)) dates.set(line, { modified: current })
                if (line === featureFile || line === seoFile) revisions.push({ file: line, date: current, commit })
            }
        }
        if (!dates.size) {
            warn(`Page dates omitted because Git found no matching files at ${ref}`)
            return null
        }
        if (revisions.length) {
            for (const [key, modified] of sharedMetadataDates(revisions, checkout)) dates.set(key, { modified })
        }
        return dates
    } catch (error) {
        const reason = (error && typeof error === "object" && "stderr" in error && String(error.stderr).trim()) || (error instanceof Error ? error.message : String(error))
        warn(`Page dates omitted because Git history for ${ref} could not be read (${reason})`)
        return null
    }
}

function dateRangeFor(dates, prefixes, baseline) {
    if (!dates) return baseline
    let modified = baseline?.modified
    for (const [file, entry] of dates) {
        if (!prefixes.some((prefix) => file === prefix || ((prefix.endsWith("/") || prefix.endsWith("-")) && file.startsWith(prefix)))) continue
        const entryModified = typeof entry === "string" ? entry : entry.modified
        if (entryModified && (!modified || entryModified > modified)) modified = entryModified
    }
    return modified ? { modified } : undefined
}

// Only the graphs actually used by each page matter. A new release's version number,
// download chart, navigation or an edit to another feature is not a content update.
const schema = (...keys) => ["org", "siteName", "shareImage", ...keys].map((key) => `${seoFile}#${key}`)
const summary = ["websiteSummary", "sdkSummary"]

// These routes add their own copy to the snapshot. Other guides and generated pages
// keep the dates of the released content even when the shared layout changes.
const authoredDocs = new Map([
    ["docs", ["projects/web/src/pages/docs/index.astro", ...schema(...summary, "docsIndexGraph")]],
    ["docs/api", ["projects/web/src/pages/docs/api/index.astro"]],
    ["docs/api/endpoints", ["projects/web/src/pages/docs/api/endpoints.astro"]],
    ["docs/api/tasks", ["projects/web/src/pages/docs/api/tasks.astro"]],
    ["docs/api/testing", ["projects/web/src/components/docs/reference/TestingOverview.astro"]],
])

export function routeDateRangeResolver(siteDates, fallback, docsDates = siteDates) {
    const fallbackRange = fallback ? { modified: fallback } : undefined
    if (!siteDates && !docsDates) return () => fallbackRange
    return (pathname) => {
        const clean = pathname.replace(/^\/|\/$/g, "")
        if (!clean) {
            return (
                dateRangeFor(siteDates, [
                    "projects/web/src/pages/index.astro",
                    "projects/web/src/components/Hero.astro",
                    "projects/web/src/components/sections/",
                    ...schema("homeTitle", "homeDescription", "website", "sdk", "homeGraph"),
                ]) ?? fallbackRange
            )
        }
        if (clean === "playground") {
            return (
                dateRangeFor(siteDates, [
                    "projects/web/src/pages/playground.astro",
                    "projects/web/src/islands/Playground.tsx",
                    "projects/web/src/islands/PlaygroundWorld.tsx",
                    "projects/web/src/islands/playground-presets.ts",
                    "projects/web/src/components/playground/",
                    "projects/web/src/lib/playground-",
                    ...playgroundExamples,
                    ...schema("breadcrumbs"),
                ]) ?? fallbackRange
            )
        }
        const page = authoredDocs.get(clean)
        if (page) {
            const sources = clean === "docs" ? ["projects/web/content/guides/index.md"] : apiRoutePrefixes(clean)
            const snapshot = dateRangeFor(docsDates, sources)
            return snapshot ? dateRangeFor(siteDates, page, snapshot) : fallbackRange
        }
        if (clean === "docs/examples") {
            return dateRangeFor(docsDates, ["projects/web/content/guides/examples.md", "projects/sdk/examples/"]) ?? fallbackRange
        }
        if (clean === "docs/changelog") return dateRangeFor(docsDates, ["projects/sdk/CHANGELOG.md"]) ?? fallbackRange
        if (clean === "docs/codes") {
            return dateRangeFor(docsDates, ["projects/sdk/src/internal/code-catalogue.ts"]) ?? fallbackRange
        }
        if (clean === "docs/api" || clean.startsWith("docs/api/")) {
            return dateRangeFor(docsDates, apiRoutePrefixes(clean)) ?? fallbackRange
        }
        if (clean.startsWith("docs/")) {
            const slug = clean.slice("docs/".length)
            return dateRangeFor(docsDates, [`projects/web/content/guides/${slug}.md`]) ?? fallbackRange
        }
        return dateRangeFor(siteDates, [
            ...featurePagePrefixes(clean),
            ...schema(...summary, "breadcrumbs", "featurePageGraph"),
        ]) ?? fallbackRange
    }
}

export function routeLastmodResolver(siteDates, fallback, docsDates = siteDates) {
    const resolveRange = routeDateRangeResolver(siteDates, fallback, docsDates)
    return (pathname) => resolveRange(pathname)?.modified
}

// Both the prerendered articles and the sitemap use the same pair of source histories.
let cachedSite
let cachedSnapshot
function pageDates() {
    const { DOCS_BUILD_DATE: override, DOCS_SNAPSHOT_COMMIT: snapshot } = process.env
    if (override && isoDate.test(override)) return { site: null, dates: null, override }
    if (cachedSite === undefined) cachedSite = readGitDateRanges("HEAD", sitePaths)
    if (!cachedSnapshot || cachedSnapshot.ref !== snapshot) {
        const valid = snapshot === undefined || commitHash.test(snapshot)
        if (!valid) console.warn("Documentation dates omitted because the snapshot commit is invalid")
        cachedSnapshot = { ref: snapshot, dates: valid ? readGitDateRanges(snapshot ?? "HEAD", docsPaths) : null }
    }
    return { site: cachedSite, dates: cachedSnapshot.dates }
}

export function resolveDocsPageDates(pathname) {
    const { site, dates, override } = pageDates()
    // The version check supplies both dates explicitly for its fixture
    if (override) return { datePublished: override, dateModified: override }
    const dateModified = routeLastmodResolver(site, undefined, dates)(pathname)
    return dateModified && { dateModified }
}

// Writes sitemap.xml after every build from the pages that were actually built, so no page is ever listed by hand
export default function sitemap() {
    let site = ""
    return {
        name: "fluxerly-sitemap",
        hooks: {
            "astro:config:done": ({ config }) => {
                site = config.site ?? ""
            },
            "astro:build:done": async ({ dir, pages }) => {
                if (!site) throw new Error("The sitemap needs `site` in astro.config.mjs")
                const { site: siteDates, dates, override } = pageDates()
                const xml = buildSitemap(
                    site,
                    pages.map((page) => page.pathname),
                    routeLastmodResolver(siteDates, override, dates),
                )
                await writeFile(new URL("sitemap.xml", dir), xml)
            },
        },
    }
}
