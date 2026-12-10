import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { isExcludedFromSearch } from "../src/lib/index-policy.mjs"

export { isExcludedFromSearch }

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url))
const isoDate = /^\d{4}-\d{2}-\d{2}$/
const commitHash = /^[a-f0-9]{40}$/i
const sitePaths = ["projects/web/src"]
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
    const prefixes = [pagePath]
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

// Collect the earliest (published) and latest (modified) commit dates (YYYY-MM-DD) for tracked files under
// the given paths at `ref` in one fast git pass. Returns null on shallow checkouts or missing commits
export function readGitDateRanges(ref, paths, warn = console.warn) {
    try {
        const isShallow = execFileSync("git", ["rev-parse", "--is-shallow-repository"], {
            cwd: repoRoot,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
        }).trim()
        if (isShallow === "true") {
            warn(`Sitemap lastmod: shallow git checkout at ${ref}, falling back to build date`)
            return null
        }
        const log = execFileSync("git", ["log", ref, "--format=DATE:%cs", "--name-only", "--", ...paths], {
            cwd: repoRoot,
            encoding: "utf8",
            maxBuffer: 16 * 1024 * 1024,
            stdio: ["ignore", "pipe", "pipe"],
        })
        const dates = new Map()
        let current = ""
        for (const raw of log.split("\n")) {
            const line = raw.trim()
            if (!line) continue
            if (line.startsWith("DATE:")) {
                current = line.slice(5)
            } else if (current) {
                const existing = dates.get(line)
                if (!existing) {
                    dates.set(line, { published: current, modified: current })
                } else if (current < existing.published) {
                    existing.published = current
                }
            }
        }
        if (!dates.size) {
            warn(`Sitemap lastmod: git log at ${ref} returned no matching file dates, falling back to build date`)
            return null
        }
        return dates
    } catch (error) {
        const reason = (error && typeof error === "object" && "stderr" in error && String(error.stderr).trim()) || (error instanceof Error ? error.message : String(error))
        warn(`Sitemap lastmod: unable to read git dates for ${ref} (${reason}), falling back to build date`)
        return null
    }
}

function dateRangeFor(dates, prefixes) {
    if (!dates) return undefined
    let published = ""
    let modified = ""
    for (const [file, entry] of dates) {
        if (!prefixes.some((prefix) => file === prefix || file.startsWith(prefix))) continue
        const entryModified = typeof entry === "string" ? entry : entry.modified
        const entryPublished = typeof entry === "string" ? entry : entry.published
        if (entryModified && (!modified || entryModified > modified)) modified = entryModified
        if (entryPublished && (!published || entryPublished < published)) published = entryPublished
    }
    return modified ? { published: published || modified, modified } : undefined
}

export function routeDateRangeResolver(siteDates, fallback, docsDates = siteDates) {
    const fallbackRange = { published: fallback, modified: fallback }
    if (!siteDates && !docsDates) return () => fallbackRange
    const apiFallback = dateRangeFor(docsDates, ["projects/sdk/src/"]) ?? fallbackRange
    return (pathname) => {
        const clean = pathname.replace(/^\/|\/$/g, "")
        if (!clean) {
            return (
                dateRangeFor(siteDates, [
                    "projects/web/src/pages/index.astro",
                    "projects/web/src/components/Hero.astro",
                    "projects/web/src/components/sections/",
                    "projects/web/src/data/",
                ]) ?? fallbackRange
            )
        }
        if (clean === "playground") {
            return (
                dateRangeFor(siteDates, [
                    "projects/web/src/pages/playground.astro",
                    "projects/web/src/islands/Playground.tsx",
                    "projects/web/src/components/playground/",
                    "projects/web/src/lib/playground",
                ]) ?? fallbackRange
            )
        }
        if (clean === "docs") return dateRangeFor(docsDates, ["projects/web/content/guides/index.md"]) ?? fallbackRange
        if (clean === "docs/examples") {
            return dateRangeFor(docsDates, ["projects/web/content/guides/examples.md", "projects/sdk/examples/"]) ?? fallbackRange
        }
        if (clean === "docs/changelog") return dateRangeFor(docsDates, ["projects/sdk/CHANGELOG.md"]) ?? fallbackRange
        if (clean === "docs/codes") {
            return (
                dateRangeFor(docsDates, ["projects/sdk/src/internal/code-catalogue.ts"]) ??
                dateRangeFor(siteDates, ["projects/web/src/pages/docs/codes.astro"]) ??
                apiFallback
            )
        }
        if (clean === "docs/api" || clean.startsWith("docs/api/")) {
            return dateRangeFor(docsDates, apiRoutePrefixes(clean)) ?? apiFallback
        }
        if (clean.startsWith("docs/")) {
            const slug = clean.slice("docs/".length)
            return dateRangeFor(docsDates, [`projects/web/content/guides/${slug}.md`]) ?? fallbackRange
        }
        return dateRangeFor(siteDates, featurePagePrefixes(clean)) ?? fallbackRange
    }
}

export function routeLastmodResolver(siteDates, fallback, docsDates = siteDates) {
    const resolveRange = routeDateRangeResolver(siteDates, fallback, docsDates)
    return (pathname) => resolveRange(pathname).modified
}

let cachedDocsResolverKey
let cachedDocsResolver

// Cached per-build datePublished/dateModified lookup for Docs.astro structured data, anchored to the same
// snapshot commit and route-to-source mapping that sitemap.xml uses
export function resolveDocsPageDates(pathname) {
    const forcedDate = isoDate.test(process.env.DOCS_BUILD_DATE ?? "") ? process.env.DOCS_BUILD_DATE : undefined
    const fallback = forcedDate ?? new Date().toISOString().slice(0, 10)
    const snapshotRef = commitHash.test(process.env.DOCS_SNAPSHOT_COMMIT ?? "") ? process.env.DOCS_SNAPSHOT_COMMIT : undefined
    const key = `${forcedDate ?? ""}|${snapshotRef ?? "HEAD"}`
    if (cachedDocsResolverKey !== key || !cachedDocsResolver) {
        const docsDates = forcedDate ? null : readGitDateRanges(snapshotRef ?? "HEAD", docsPaths, () => {})
        cachedDocsResolver = routeDateRangeResolver(null, fallback, docsDates)
        cachedDocsResolverKey = key
    }
    const range = cachedDocsResolver(pathname)
    return { datePublished: range.published, dateModified: range.modified }
}

// Writes sitemap.xml after every build from the pages that were actually built, so no page is ever listed by hand
// Public snapshot builds anchor /docs/* dates to DOCS_SNAPSHOT_COMMIT so website-only deploys never bump published docs dates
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
                const forcedDate = isoDate.test(process.env.DOCS_BUILD_DATE ?? "") ? process.env.DOCS_BUILD_DATE : undefined
                const fallback = forcedDate ?? new Date().toISOString().slice(0, 10)
                const snapshotRef = commitHash.test(process.env.DOCS_SNAPSHOT_COMMIT ?? "") ? process.env.DOCS_SNAPSHOT_COMMIT : undefined
                const siteDates = forcedDate ? null : readGitDateRanges("HEAD", sitePaths)
                const docsDates = forcedDate ? null : readGitDateRanges(snapshotRef ?? "HEAD", docsPaths)
                const resolveLastmod = routeLastmodResolver(siteDates, fallback, docsDates)
                const xml = buildSitemap(
                    site,
                    pages.map((page) => page.pathname),
                    resolveLastmod,
                )
                await writeFile(new URL("sitemap.xml", dir), xml)
            },
        },
    }
}
