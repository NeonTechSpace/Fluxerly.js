import assert from "node:assert/strict"
import { existsSync, globSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { apiRoutePrefixes, buildSitemap, isExcludedFromSearch, routeLastmodResolver, sitemapPaths } from "../scripts/sitemap.mjs"
import { featureFile, metadataDates, seoFile } from "../scripts/sitemap-metadata.mjs"
import { featurePages } from "../src/lib/links.ts"
import { isCompleteBotPreset, playgroundPresets } from "../src/islands/playground-presets.ts"
import {
    completeGraph,
    docsIndexGraph,
    faqFromMarkdown,
    faqGraph,
    featurePageGraph,
    homeGraph,
    playgroundGraph,
    techArticleGraph,
} from "../src/lib/seo.ts"

function findDanglingIds(graph: Record<string, unknown>[]): string[] {
    const defined = new Set(graph.map((node) => node["@id"]).filter((id): id is string => typeof id === "string"))
    const dangling: string[] = []
    const walk = (value: unknown, isRoot: boolean) => {
        if (Array.isArray(value)) {
            for (const item of value) walk(item, false)
            return
        }
        if (!value || typeof value !== "object") return
        const record = value as Record<string, unknown>
        if (!isRoot && typeof record["@id"] === "string" && Object.keys(record).length === 1) {
            if (!defined.has(record["@id"])) dangling.push(record["@id"])
            return
        }
        for (const [key, nested] of Object.entries(record)) {
            if (key === "@id") continue
            walk(nested, false)
        }
    }
    for (const node of graph) walk(node, true)
    return dangling
}

test("sitemap focuses on rich unique pages and uses accurate per-route lastmod without cross-coupling", () => {
    const sample = [
        "",
        "404/",
        "commands/",
        "docs/",
        "docs/changelog/",
        "docs/quick-start/",
        "docs/api/",
        "docs/api/tasks/",
        "docs/api/endpoints/",
        "docs/api/js-ts/",
        "docs/api/js-ts/client/",
        "docs/api/js-ts/errors/",
        "docs/api/js-ts/ratelimiterror/",
        "docs/api/js-ts/sdkdefect/",
        "docs/api/testing/",
        "docs/api/testing/testing/",
        "docs/api/testing/unhandledtestfailureserror/",
        "docs/api/effect/",
        "docs/api/effect/client/",
        "docs/api/effect/fluxerclient/",
        "docs/api/effect-testing/",
        "docs/api/effect-testing/fluxertestclient/",
        "docs/api/effect-testing/testing/",
        "llms.txt",
        "SKILL.md",
    ]
    const kept = sitemapPaths(sample)
    assert.deepEqual(kept, [
        "",
        "commands/",
        "docs/",
        "docs/api/",
        "docs/api/effect-testing/",
        "docs/api/effect-testing/fluxertestclient/",
        "docs/api/effect/",
        "docs/api/effect/fluxerclient/",
        "docs/api/endpoints/",
        "docs/api/js-ts/",
        "docs/api/js-ts/client/",
        "docs/api/js-ts/errors/",
        "docs/api/tasks/",
        "docs/api/testing/",
        "docs/api/testing/testing/",
        "docs/quick-start/",
    ])
    const xml = buildSitemap("https://fluxerly.neontechspace.com", sample, "2026-11-24")
    assert.match(xml, /<loc>https:\/\/fluxerly\.neontechspace\.com\/docs\/quick-start\/<\/loc><lastmod>2026-11-24<\/lastmod>/)
    assert.doesNotMatch(xml, /<changefreq>/)

    const siteDates = new Map([
        ["projects/web/src/pages/index.astro", "2026-11-20"],
        ["projects/web/src/data/npm-downloads.json", "2026-11-26"],
        ["projects/web/src/pages/commands.astro", "2026-11-24"],
        ["projects/web/src/pages/testing.astro", "2026-11-10"],
        ["projects/web/src/lib/links.ts", "2026-12-06"],
    ])
    const snapshotDates = new Map([
        ["projects/web/content/guides/quick-start.md", "2026-11-01"],
        ["projects/web/content/guides/examples.md", "2026-11-02"],
        ["projects/sdk/examples/ping-bot/index.js", "2026-11-28"],
        ["projects/release/upstream/manifest.json", "2026-11-18"],
        ["projects/sdk/src/messages.ts", "2026-12-03"],
        ["projects/sdk/src/commands.ts", "2026-11-12"],
    ])
    const resolveDate = routeLastmodResolver(siteDates, "2026-11-27", snapshotDates)
    const perRouteXml = buildSitemap(
        "https://fluxerly.neontechspace.com",
        [
            "",
            "commands/",
            "testing/",
            "docs/quick-start/",
            "docs/examples/",
            "docs/api/endpoints/",
            "docs/api/js-ts/messages/",
            "docs/api/js-ts/commands/",
        ],
        resolveDate,
    )
    // The rolling download counter doesn't change the homepage's editorial content
    assert.match(perRouteXml, /<loc>https:\/\/fluxerly\.neontechspace\.com\/<\/loc><lastmod>2026-11-20<\/lastmod>/)
    // Editing links.ts must not bump untouched feature pages
    assert.match(perRouteXml, /<loc>https:\/\/fluxerly\.neontechspace\.com\/commands\/<\/loc><lastmod>2026-11-24<\/lastmod>/)
    assert.match(perRouteXml, /<loc>https:\/\/fluxerly\.neontechspace\.com\/testing\/<\/loc><lastmod>2026-11-10<\/lastmod>/)
    assert.match(perRouteXml, /<loc>https:\/\/fluxerly\.neontechspace\.com\/docs\/quick-start\/<\/loc><lastmod>2026-11-01<\/lastmod>/)
    assert.match(perRouteXml, /<loc>https:\/\/fluxerly\.neontechspace\.com\/docs\/examples\/<\/loc><lastmod>2026-11-28<\/lastmod>/)
    assert.match(perRouteXml, /<loc>https:\/\/fluxerly\.neontechspace\.com\/docs\/api\/endpoints\/<\/loc><lastmod>2026-11-18<\/lastmod>/)
    // Editing messages.ts must not bump commands API reference page
    assert.match(perRouteXml, /<loc>https:\/\/fluxerly\.neontechspace\.com\/docs\/api\/js-ts\/messages\/<\/loc><lastmod>2026-12-03<\/lastmod>/)
    assert.match(perRouteXml, /<loc>https:\/\/fluxerly\.neontechspace\.com\/docs\/api\/js-ts\/commands\/<\/loc><lastmod>2026-11-12<\/lastmod>/)

    // Missing source history must not borrow a date from another SDK module or a newer website template.
    siteDates.set("projects/web/src/pages/docs/codes.astro", "2026-12-10")
    const missing = buildSitemap(
        "https://fluxerly.neontechspace.com",
        ["docs/codes/", "docs/api/js-ts/client/", "docs/faq/"],
        routeLastmodResolver(siteDates, undefined, snapshotDates),
    )
    assert.doesNotMatch(missing, /<lastmod>/)
})

test("sitemap dates follow each feature's title, search text and demo independently", () => {
    const revision = (date: string, commands: string, testing: string, description: string, accent = "cyan") => ({
        file: featureFile,
        date,
        source: `export const featurePages = [
            { slug: "commands", title: "${commands}", accent: "${accent}" },
            {
                slug: "testing",
                title: "${testing}",
            },
            { slug: "effect", title: "Effect", seoDescription: "${description}" },
            { slug: "logs", title: "Logs" },
        ] as const`,
    })
    const site = metadataDates([
        revision("2026-11-01", "Bots", "Test", "Try it"),
        revision("2026-11-02", "Commands", "Test", "Try it"),
        revision("2026-11-03", "Commands", "Testing", "Try it"),
        revision("2026-11-04", "Commands", "Testing", "Try Effect"),
        revision("2026-11-05", "Commands", "Testing", "Try Effect", "violet"),
    ])
    site.set("projects/web/src/components/features/demos/logs.ts", "2026-11-06")
    site.set("projects/web/src/components/features/demos/types.ts", "2026-11-07")
    const date = routeLastmodResolver(site)
    assert.equal(date("/commands/"), "2026-11-02")
    assert.equal(date("/testing/"), "2026-11-03")
    assert.equal(date("/effect/"), "2026-11-04")
    assert.equal(date("/logs/"), "2026-11-06")
})

test("publisher and graph changes update only affected site pages and never redate a released article", () => {
    const revision = (date: string, publisher: string, home: string, version: string) => ({
        file: seoFile,
        date,
        source: `export const org = { name: "${publisher}" }
            export const homeTitle = "${home}"
            const sdkVersion = "${version}"`,
    })
    const site = metadataDates([
        revision("2026-11-01", "Original", "Home", "1.0"),
        revision("2026-11-02", "New", "Home", "1.0"),
        revision("2026-11-03", "New", "Overview", "1.0"),
        revision("2026-11-04", "New", "Overview", "1.1"),
    ])
    const snapshot = new Map([
        ["projects/web/content/guides/index.md", "2026-11-01"],
        ["projects/web/content/guides/testing.md", "2026-11-01"],
    ])
    const date = routeLastmodResolver(site, undefined, snapshot)
    assert.equal(date("/"), "2026-11-03")
    assert.equal(date("/playground/"), "2026-11-02")
    assert.equal(date("/testing/"), "2026-11-02")
    assert.equal(date("/docs/"), "2026-11-02")
    assert.equal(date("/docs/testing/"), "2026-11-01")
    assert.equal(date("/docs/faq/"), undefined)
})

// A mistyped bot link would still return HTTP 200 and quietly load the default editor
function checkPlaygroundTarget(target: URL, source: string) {
    if (target.pathname !== "/playground/" || !target.hash || target.hash.startsWith("#s=")) return
    const id = target.hash.slice(1)
    assert.ok(
        isCompleteBotPreset(id) || playgroundPresets.some((preset) => preset.id === id),
        `${source} links unknown Playground bot ${target.href}`,
    )
}

test("GitHub and npm Playground links resolve to real bots", () => {
    for (const path of ["../../../docs/README.md", "../../sdk/README.md"]) {
        const markdown = readFileSync(new URL(path, import.meta.url), "utf8")
        for (const [url] of markdown.matchAll(/https:\/\/fluxerly\.neontechspace\.com\/playground\/#[^\s"')<>]+/g)) {
            checkPlaygroundTarget(new URL(url), path)
        }
    }
})

test("the Playground tracks the examples it runs while the examples guide keeps its release date", () => {
    const snapshot = new Map([["projects/sdk/examples/tickets/bot.ts", "2026-11-01"]])
    const site = new Map([
        ["projects/web/src/pages/playground.astro", "2026-11-02"],
        ["projects/sdk/examples/tickets/bot.ts", "2026-11-03"],
        ["projects/sdk/examples/starter/bot.ts", "2026-11-05"],
        ["projects/sdk/src/internal/invite-command.ts", "2026-11-06"],
    ])
    const date = routeLastmodResolver(site, undefined, snapshot)
    assert.equal(date("/playground/"), "2026-11-03")
    site.set("projects/web/src/islands/PlaygroundWorld.tsx", "2026-11-04")
    assert.equal(date("/playground/"), "2026-11-04")
    assert.equal(date("/docs/examples/"), "2026-11-01")
    assert.equal(date("/"), undefined)
})

test("authored API pages use their own website edits only with known snapshot history", () => {
    const site = new Map([
        ["projects/web/src/pages/docs/api/index.astro", "2026-11-02"],
        ["projects/web/src/pages/docs/api/tasks.astro", "2026-11-03"],
        ["projects/web/src/pages/docs/api/endpoints.astro", "2026-11-04"],
        ["projects/web/src/pages/docs/api/[entry]/[page].astro", "2026-11-05"],
        ["projects/web/src/components/docs/reference/TestingOverview.astro", "2026-11-06"],
    ])
    const snapshot = new Map([
        ["projects/sdk/src/index.ts", "2026-11-01"],
        ["projects/sdk/src/testing.ts", "2026-11-01"],
        ["projects/sdk/src/api/default/messages.ts", "2026-11-01"],
        ["projects/sdk/src/rest-routes.ts", "2026-11-01"],
    ])
    const date = routeLastmodResolver(site, undefined, snapshot)
    assert.equal(date("/docs/api/"), "2026-11-02")
    assert.equal(date("/docs/api/tasks/"), "2026-11-03")
    assert.equal(date("/docs/api/endpoints/"), "2026-11-04")
    assert.equal(date("/docs/api/testing/"), "2026-11-06")
    assert.equal(date("/docs/api/testing/testing/"), "2026-11-01")
    assert.equal(date("/docs/api/js-ts/messages/"), "2026-11-01")
    assert.equal(routeLastmodResolver(site, undefined, null)("/docs/api/endpoints/"), undefined)
})

test("search exclusion policy is fail-closed for API subpaths and keeps vetted unique pages indexable", () => {
    assert.equal(isExcludedFromSearch("/docs/api/js-ts/ratelimiterror/"), true)
    assert.equal(isExcludedFromSearch("/docs/api/js-ts/ratelimiterror"), true)
    assert.equal(isExcludedFromSearch("/docs/api/js-ts/sdkdefect/"), true)
    assert.equal(isExcludedFromSearch("/docs/api/js-ts/sdkdefect"), true)
    assert.equal(isExcludedFromSearch("/docs/changelog/"), true)
    assert.equal(isExcludedFromSearch("/docs/changelog"), true)
    assert.equal(isExcludedFromSearch("/docs/api/testing/unhandledtestfailureserror/"), true)
    assert.equal(isExcludedFromSearch("/docs/api/effect/client/"), true)
    assert.equal(isExcludedFromSearch("/docs/api/effect/client/#runbot"), true)
    assert.equal(isExcludedFromSearch("/docs/api/effect-testing/testing/"), true)
    // Pure re-export stubs, duplicate core/edge mirrors, thin subpath hubs and unknown future subpaths fail closed
    assert.equal(isExcludedFromSearch("/docs/api/core/"), true)
    assert.equal(isExcludedFromSearch("/docs/api/core/events-and-collectors/"), true)
    assert.equal(isExcludedFromSearch("/docs/api/core/messages/"), true)
    assert.equal(isExcludedFromSearch("/docs/api/edge/"), true)
    assert.equal(isExcludedFromSearch("/docs/api/edge/messages/"), true)
    assert.equal(isExcludedFromSearch("/docs/api/edge/guilds-and-members/"), true)
    assert.equal(isExcludedFromSearch("/docs/api/preflight/"), true)
    assert.equal(isExcludedFromSearch("/docs/api/preflight/options/"), true)
    assert.equal(isExcludedFromSearch("/docs/api/panels/"), true)
    assert.equal(isExcludedFromSearch("/docs/api/panels/options/"), true)
    assert.equal(isExcludedFromSearch("/docs/api/bulk/"), true)
    assert.equal(isExcludedFromSearch("/docs/api/bulk/options/"), true)
    assert.equal(isExcludedFromSearch("/docs/api/health/"), true)
    assert.equal(isExcludedFromSearch("/docs/api/health/options/"), true)
    assert.equal(isExcludedFromSearch("/docs/api/otel/"), true)
    assert.equal(isExcludedFromSearch("/docs/api/otel/options/"), true)
    assert.equal(isExcludedFromSearch("/docs/api/future-subpath/"), true)
    assert.equal(isExcludedFromSearch("/docs/api/future-subpath/helpers/"), true)
    // Edge cases: normalization, extensions, stray js-ts categories/classes, versioned paths, AI text files, full URLs
    assert.equal(isExcludedFromSearch("/404.html"), true)
    assert.equal(isExcludedFromSearch("/404.HTML"), true)
    assert.equal(isExcludedFromSearch("/docs/changelog/index.html"), true)
    assert.equal(isExcludedFromSearch("/docs/api/js-ts/channels-and-threads/"), true)
    assert.equal(isExcludedFromSearch("/docs/api/js-ts/PermissionDefect/"), true)
    assert.equal(isExcludedFromSearch("/docs/api/js-ts/foo.md"), true)
    assert.equal(isExcludedFromSearch("/docs/api/js-ts/foo.txt"), true)
    assert.equal(isExcludedFromSearch("/docs/api/js-ts/index.html"), false)
    assert.equal(isExcludedFromSearch("//docs/api/core/"), true)
    assert.equal(isExcludedFromSearch("/docs//api/core/"), true)
    assert.equal(isExcludedFromSearch("/docs/./changelog/"), true)
    assert.equal(isExcludedFromSearch(" /docs/api/core/ "), true)
    assert.equal(isExcludedFromSearch("https://fluxerly.neontechspace.com/docs/api/core/"), true)
    assert.equal(isExcludedFromSearch("https://fluxerly.neontechspace.com/docs/changelog/?ref=1#top"), true)
    assert.equal(isExcludedFromSearch("/llms.txt"), true)
    assert.equal(isExcludedFromSearch("/SKILL.md"), true)
    assert.equal(isExcludedFromSearch("/docs/llms.txt#guides"), true)
    assert.equal(isExcludedFromSearch("/docs/commands.md?raw=1"), true)
    assert.equal(isExcludedFromSearch("/docs/1000.0.0/"), true)
    assert.equal(isExcludedFromSearch("/docs/1008.1.0/quick-start/"), true)
    assert.equal(isExcludedFromSearch("/docs/nightly/"), true)
    assert.equal(isExcludedFromSearch("/docs/latest/"), true)
    // Core canonical API routes and vetted rich subpath reference pages stay indexable
    assert.equal(isExcludedFromSearch("/docs/api/"), false)
    assert.equal(isExcludedFromSearch("/docs/api/tasks/"), false)
    assert.equal(isExcludedFromSearch("/docs/api/endpoints/"), false)
    assert.equal(isExcludedFromSearch("/docs/api/js-ts/"), false)
    assert.equal(isExcludedFromSearch("/docs/api/js-ts/errors/"), false)
    assert.equal(isExcludedFromSearch("/docs/api/effect/"), false)
    assert.equal(isExcludedFromSearch("/docs/api/effect/fluxerclient/"), false)
    assert.equal(isExcludedFromSearch("/docs/api/testing/"), false)
    assert.equal(isExcludedFromSearch("/docs/api/testing/testing/"), false)
    assert.equal(isExcludedFromSearch("/docs/api/effect-testing/"), false)
    assert.equal(isExcludedFromSearch("/docs/api/effect-testing/fluxertestclient/"), false)
    assert.equal(isExcludedFromSearch("/docs/api/core/builders-and-formatting/"), false)
    assert.equal(isExcludedFromSearch("/docs/api/edge/edge/"), false)
    assert.equal(isExcludedFromSearch("/docs/api/preflight/roles-and-permissions/"), false)
    assert.equal(isExcludedFromSearch("/docs/api/panels/messages/"), false)
    assert.equal(isExcludedFromSearch("/docs/api/bulk/roles-and-permissions/"), false)
    assert.equal(isExcludedFromSearch("/docs/api/health/logging-and-diagnostics/"), false)
    assert.equal(isExcludedFromSearch("/docs/api/otel/logging-and-diagnostics/"), false)
    assert.equal(isExcludedFromSearch("/docs/quick-start/"), false)
})

test("generated reference model excludes all pure re-export categories and maps every indexable API route narrowly", () => {
    const repoRoot = fileURLToPath(new URL("../../..", import.meta.url))
    const model = JSON.parse(readFileSync(new URL("../content/reference/model.json", import.meta.url), "utf8")) as {
        entries: Array<{
            key: string
            url: string
            categories: Array<{ slug: string; url: string; items: Array<{ kind: string; url: string; page?: boolean }> }>
        }>
    }

    const indexableApiRoutes: string[] = ["/docs/api/", "/docs/api/tasks/", "/docs/api/endpoints/"]
    for (const entry of model.entries) {
        if (!isExcludedFromSearch(entry.url)) indexableApiRoutes.push(entry.url)
        for (const category of entry.categories) {
            const originalCount = category.items.filter((item) => item.kind !== "reexport").length
            if (originalCount === 0) {
                assert.equal(
                    isExcludedFromSearch(category.url),
                    true,
                    `pure re-export category ${category.url} must be excluded from search`,
                )
            }
            if (!isExcludedFromSearch(category.url)) indexableApiRoutes.push(category.url)
            for (const item of category.items) {
                if (item.kind !== "reexport" && item.page && !isExcludedFromSearch(item.url)) {
                    indexableApiRoutes.push(item.url)
                }
            }
        }
    }

    for (const route of indexableApiRoutes) {
        const clean = route.replace(/^\/|\/$/g, "")
        const prefixes = apiRoutePrefixes(clean)
        assert.ok(prefixes.length > 0, `${route} must resolve to at least one lastmod prefix`)
        assert.equal(
            prefixes.includes("projects/sdk/src/"),
            false,
            `${route} fell back to the catch-all projects/sdk/src/ lastmod prefix`,
        )
        for (const prefix of prefixes) {
            assert.ok(existsSync(join(repoRoot, prefix)), `${route} lastmod prefix does not exist: ${prefix}`)
        }
    }
})

test("structured data includes alternate brand names, version, dates and zero dangling @id references", () => {
    const website = homeGraph.find((node) => node["@type"] === "WebSite")
    const sdk = homeGraph.find((node) => node["@type"] === "SoftwareSourceCode")
    const org = homeGraph.find((node) => node["@type"] === "Organization")
    assert.deepEqual(website?.alternateName, ["Fluxerly", "FluxerlyJS", "@neontechspace/fluxerly"])
    assert.deepEqual(sdk?.alternateName, ["Fluxerly", "FluxerlyJS", "@neontechspace/fluxerly"])
    assert.ok(typeof sdk?.version === "string" && sdk.version.length > 0)
    assert.equal(sdk.softwareVersion, undefined)
    assert.equal(org?.["@id"], "https://github.com/NeonTechSpace#organization")
    assert.equal(org?.url, "https://github.com/NeonTechSpace")
    assert.deepEqual(org?.sameAs, ["https://www.npmjs.com/org/neontechspace"])
    assert.deepEqual(org?.logo, {
        "@type": "ImageObject",
        url: "https://avatars.githubusercontent.com/u/270910665?v=4",
        width: 460,
        height: 460,
    })
    assert.deepEqual(findDanglingIds(homeGraph), [])

    const article = techArticleGraph({
        title: "Start a Bot",
        description: "Send !ping",
        path: "/docs/quick-start/",
        datePublished: "2026-10-01",
        dateModified: "2026-12-01",
    })
    assert.equal(article["@type"], "TechArticle")
    assert.equal(article.url, "https://fluxerly.neontechspace.com/docs/quick-start/")
    assert.equal(article.mainEntityOfPage, "https://fluxerly.neontechspace.com/docs/quick-start/")
    assert.equal(article.image, "https://fluxerly.neontechspace.com/og-image.jpg")
    assert.equal(article.datePublished, "2026-10-01")
    assert.equal(article.dateModified, "2026-12-01")
    const articleGraph = completeGraph([article])
    const articleSdk = articleGraph.find((node) => node["@type"] === "SoftwareSourceCode")
    assert.equal(articleSdk?.version, sdk.version)
    assert.equal(articleSdk?.softwareVersion, undefined)
    assert.deepEqual(findDanglingIds(articleGraph), [])

    const featureNodes = featurePageGraph({ title: "Commands with the Plumbing Done", description: "Prefix commands", path: "/commands/" })
    assert.equal(featureNodes[0]?.["@type"], "WebPage")
    assert.equal(featureNodes[1]?.["@type"], "BreadcrumbList")
    assert.deepEqual(findDanglingIds(featureNodes), [])

    const docsNodes = docsIndexGraph({ title: "Fluxerly.js Documentation", description: "Guides and API reference" })
    assert.equal(docsNodes[0]?.["@type"], "CollectionPage")
    assert.deepEqual(findDanglingIds(docsNodes), [])

    const sandboxNodes = playgroundGraph({ title: "Fluxerly SDK Sandbox", description: "Run bots in the browser" })
    assert.equal(sandboxNodes[0]?.["@type"], "WebApplication")
    assert.equal(sandboxNodes[1]?.["@type"], "BreadcrumbList")
    assert.deepEqual(findDanglingIds(sandboxNodes), [])
})

test("FAQ structured data strips Markdown while preserving identifiers and literal code", () => {
    const items = faqFromMarkdown(
        "## Where does `FLUXER_BOT_TOKEN` go?\n\nSee [**setup**](/docs/setup/) for _local_ tests with FLUXER_BOT_TOKEN and `__example__ * 2`",
    )
    assert.deepEqual(items, [
        { question: "Where does FLUXER_BOT_TOKEN go?", answer: "See setup for local tests with FLUXER_BOT_TOKEN and __example__ * 2" },
    ])
})

test("FAQ guide parses into a valid FAQPage structured data graph", () => {
    const source = readFileSync(new URL("../content/guides/faq.md", import.meta.url), "utf8")
    const items = faqFromMarkdown(source)
    assert.ok(items.length >= 10)
    for (const item of items) {
        assert.ok(item.question.endsWith("?"), item.question)
        assert.ok(item.answer.length > 20, item.question)
        assert.doesNotMatch(item.answer, /\[[^\]]+\]\([^)]+\)/)
    }
    const node = faqGraph(items)
    assert.equal(node?.["@type"], "FAQPage")
    assert.equal((node?.mainEntity as unknown[])?.length, items.length)
})

test("feature page SEO metadata stays Fluxer-native and follows prose rules", () => {
    for (const page of featurePages) {
        assert.ok(page.seoTitle.includes("Fluxerly.js"), page.slug)
        assert.ok(page.seoDescription.length >= 100 && page.seoDescription.length <= 160, `${page.slug}: ${page.seoDescription.length}`)
        assert.doesNotMatch(page.seoDescription, /[\u2014;]|\.$/)
    }
})

test("public _headers and robots.txt protect non-indexed routes with noindex, nofollow without blocking crawlability", () => {
    const headers = readFileSync(new URL("../public/_headers", import.meta.url), "utf8")
    assert.doesNotMatch(headers, /^\/\*\s*\r?\n(?:[ \t]+[^\r\n]*\r?\n?)*?[ \t]+x-robots-tag\s*:[^\r\n]*noindex/im)
    assert.doesNotMatch(headers, /^\/sitemap\.xml\b/m, "sitemap.xml must not carry X-Robots-Tag: noindex")
    for (const route of [
        "/404",
        "/404.html",
        "/deployment.json",
        "/api/*",
        "/llms.txt",
        "/llms-full.txt",
        "/SKILL.md",
        "/docs/*.md",
        "/docs/*.txt",
    ]) {
        assert.ok(
            headers.includes(`${route}\n  X-Robots-Tag: noindex, nofollow`),
            `missing noindex, nofollow rule for ${route}`,
        )
    }
    assert.match(headers, /\/pagefind\/\*\r?\n(?:[ \t]+[^\r\n]*\r?\n)*?[ \t]+X-Robots-Tag: noindex, nofollow/)
    assert.match(headers, /\/docs\/peek\.json\r?\n(?:[ \t]+[^\r\n]*\r?\n)*?[ \t]+X-Robots-Tag: noindex, nofollow/)
    assert.match(headers, /\/playground\/ts-manifest\.json\r?\n(?:[ \t]+[^\r\n]*\r?\n)*?[ \t]+X-Robots-Tag: noindex, nofollow/)
    assert.ok(headers.includes("/playground/runtime-*.js\n  Cache-Control: public, max-age=31536000, immutable"))
    assert.equal(headers.includes("/docs/api/*.md"), false, "/docs/*.md already matches nested API Markdown on Cloudflare")
    assert.equal(headers.includes("/docs/*/*.md"), false, "Cloudflare _headers forbids multiple wildcards and /docs/*.md already matches all depths")
    assert.equal(headers.includes("/docs/*/*.txt"), false, "Cloudflare _headers forbids multiple wildcards and /docs/*.txt already matches all depths")
    assert.doesNotMatch(headers, /^\s+X-Robots-Tag:\s*noindex\s*$/im, "every noindex header must also include nofollow")
    const headerRules = headers.split(/\r?\n/).filter((line) => line.startsWith("/"))
    assert.ok(headerRules.length <= 40, `base _headers has ${headerRules.length} rules, leaving too little room under Cloudflare's 100-rule cap`)

    const robots = readFileSync(new URL("../public/robots.txt", import.meta.url), "utf8")
    const robotDisallows = robots
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => /^disallow:/i.test(line))
        .map((line) => line.replace(/^disallow:\s*/i, ""))
        .sort()
    assert.deepEqual(
        robotDisallows,
        [
            "/api/",
            "/cdn-cgi/",
            "/deployment.json",
            "/docs/*/pagefind/",
            "/docs/*/peek.json",
            "/docs/peek.json",
            "/pagefind/",
            "/playground/ts-manifest.json",
        ],
        "robots.txt must disallow only non-page machine endpoints so 404, AI text files and versioned docs stay crawlable to observe noindex",
    )
})

function extractMainHtml(html: string): string {
    const match = /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(html)
    return match?.[1] ?? ""
}

function stripMainNav(mainHtml: string): string {
    return mainHtml.replace(/<nav\b[^>]*class="[^"]*\b(?:crumbs|pager)\b[^"]*"[^>]*>[\s\S]*?<\/nav>/gi, " ")
}

function readTagAttr(attrs: string, name: string): string | undefined {
    const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(attrs)
    return match?.[1] ?? match?.[2] ?? match?.[3]
}

function hasAlternateTextLink(html: string): boolean {
    for (const match of html.matchAll(/<link\b([^>]*)>/gi)) {
        const attrs = match[1] ?? ""
        const relTokens = (readTagAttr(attrs, "rel") ?? "").toLowerCase().split(/\s+/)
        const href = (readTagAttr(attrs, "href") ?? "").split(/[?#]/, 1)[0] ?? ""
        if (relTokens.includes("alternate") && /(?:llms|\.(?:md|txt))$/i.test(href)) return true
    }
    return false
}

function visibleWords(html: string): string[] {
    const cleaned = html
        .replace(/<(script|style|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/&[a-z0-9#]+;/gi, " ")
        .toLowerCase()
    return cleaned.match(/[a-z0-9][a-z0-9_-]*/g) ?? []
}

function wordShingles(words: string[], size = 5): Set<string> {
    const shingles = new Set<string>()
    for (let i = 0; i <= words.length - size; i++) {
        shingles.add(words.slice(i, i + size).join(" "))
    }
    return shingles
}

test("built site sitemap has zero thin pages, zero near-duplicates, zero crawl/JSON-LD leaks and zero prose orphans", () => {
    const distDir = fileURLToPath(new URL("../dist/", import.meta.url))
    const sitemapPath = join(distDir, "sitemap.xml")
    if (!existsSync(sitemapPath)) {
        assert.equal(Boolean(process.env.CI), false, "CI must run web build before web tests so dist/sitemap.xml is verified")
        return
    }

    const sitemap = readFileSync(sitemapPath, "utf8")
    const sitemapEntries = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>(?:\s*<lastmod>([^<]+)<\/lastmod>)?/g)]
    const urls = sitemapEntries.map((match) => match[1]!)
    assert.ok(urls.length >= 60, `unexpectedly small sitemap (${urls.length} URLs)`)

    const listedSet = new Set(urls.map((address) => new URL(address).pathname))
    const docsIds = new Map<string, Set<string>>()
    const docsLinks = new Map<string, string>()
    const headingOwners = new Map<string, string>()
    const shinglesByPath = new Map<string, Set<string>>()
    const mainInLinks = new Map<string, Set<string>>()
    for (const pathname of listedSet) mainInLinks.set(pathname, new Set())

    for (const entry of sitemapEntries) {
        const address = entry[1]!
        const lastmod = entry[2]
        const { origin, pathname } = new URL(address)
        const htmlPath = pathname === "/" ? join(distDir, "index.html") : join(distDir, pathname.slice(1), "index.html")
        assert.ok(existsSync(htmlPath), `sitemap page missing on disk: ${pathname}`)
        const html = readFileSync(htmlPath, "utf8")
        if (pathname.startsWith("/docs/")) {
            docsIds.set(pathname, new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]!)))
        }

        assert.ok(Buffer.byteLength(html) < 2_000_000, `Split the oversized page at ${pathname} before publishing`)
        assert.equal(hasAlternateTextLink(html), false, `${pathname} must not emit rel="alternate" links to llms.txt or .md/.txt files`)
        assert.doesNotMatch(html, /<meta\b[^>]*\bname="robots"[^>]*\bnoindex/i, `${pathname} is in sitemap.xml and must not be noindex`)
        assert.ok(html.includes(`<link rel="canonical" href="${address}"`), `${pathname} canonical does not match sitemap URL`)

        let article: Record<string, unknown> | undefined
        for (const ldMatch of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/gi)) {
            const parsed = JSON.parse(ldMatch[1]!) as { "@graph"?: Array<Record<string, unknown>> } & Record<string, unknown>
            const nodes = parsed["@graph"] ?? [parsed]
            for (const node of nodes) {
                if (node["@type"] === "TechArticle") article = node
                // JSON-LD BreadcrumbList must never advertise excluded noindex URLs
                if (node["@type"] !== "BreadcrumbList" || !Array.isArray(node.itemListElement)) continue
                for (const step of node.itemListElement as Array<{ item?: string }>) {
                    if (typeof step.item === "string") {
                        assert.equal(
                            isExcludedFromSearch(step.item),
                            false,
                            `${pathname} JSON-LD BreadcrumbList leaks excluded URL ${step.item}`,
                        )
                    }
                }
            }
        }
        // Astro prerenders the article in a different module from the sitemap integration.
        if (pathname.startsWith("/docs/") && pathname !== "/docs/") {
            assert.ok(article, `${pathname} is missing TechArticle data`)
            assert.equal(article.dateModified, lastmod, `${pathname} dateModified disagrees with sitemap.xml`)
            assert.equal(article.datePublished, undefined, `${pathname} has no verified publication date`)
        }

        const mainHtml = extractMainHtml(html)
        const headings = [...mainHtml.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)]
        assert.equal(headings.length, 1, `${pathname} needs one main heading`)
        const heading = headings[0]![1]!.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim().toLowerCase()
        assert.ok(heading, `${pathname} has an empty main heading`)
        const owner = headingOwners.get(heading)
        assert.equal(owner, undefined, `${pathname} shares its main heading "${heading}" with ${owner}`)
        headingOwners.set(heading, pathname)

        const proseMainHtml = stripMainNav(mainHtml)
        const words = visibleWords(proseMainHtml)
        assert.ok(words.length >= 250, `${pathname} is too thin for sitemap.xml (${words.length} main words)`)
        shinglesByPath.set(pathname, wordShingles(words))

        for (const match of html.matchAll(/<a\b([^>]*)>/gi)) {
            const attrs = match[1] ?? ""
            const rawHref = readTagAttr(attrs, "href")
            if (!rawHref || /^(?:#|mailto:|tel:|javascript:)/i.test(rawHref)) continue
            const target = new URL(rawHref, address)
            if (target.origin !== origin) continue
            if (isExcludedFromSearch(target.pathname)) {
                const relTokens = (readTagAttr(attrs, "rel") ?? "").toLowerCase().split(/\s+/)
                assert.ok(relTokens.includes("nofollow"), `${pathname} links excluded target ${rawHref} without rel="nofollow"`)
            } else {
                assert.ok(listedSet.has(target.pathname), `${pathname} links missing or noncanonical page ${rawHref}`)
                checkPlaygroundTarget(target, pathname)
                if (target.pathname.startsWith("/docs/") && target.hash) docsLinks.set(target.href, pathname)
            }
        }

        for (const match of proseMainHtml.matchAll(/<a\b([^>]*)>/gi)) {
            const attrs = match[1] ?? ""
            const relTokens = (readTagAttr(attrs, "rel") ?? "").toLowerCase().split(/\s+/)
            if (relTokens.includes("nofollow")) continue
            const rawHref = readTagAttr(attrs, "href")
            if (!rawHref || /^(?:#|mailto:|tel:|javascript:)/i.test(rawHref)) continue
            if (/^https?:\/\//i.test(rawHref) && !/^https?:\/\/fluxerly\.neontechspace\.com(?:\/|$)/i.test(rawHref)) continue
            let target: string
            try {
                target = new URL(rawHref, address).pathname
            } catch {
                continue
            }
            if (!target.endsWith("/")) target = `${target}/`
            if (target !== pathname && mainInLinks.has(target)) {
                mainInLinks.get(target)!.add(pathname)
            }
        }
    }

    // Feature pages ship with the current site, but published guides come from the release snapshot.
    for (const [href, source] of docsLinks) {
        const { pathname, hash } = new URL(href)
        assert.ok(docsIds.get(pathname)?.has(decodeURIComponent(hash.slice(1))), `${source} links missing section ${href}`)
    }

    // No pair of indexable pages may be near-duplicates or subset copies
    const entries = [...shinglesByPath.entries()]
    for (let i = 0; i < entries.length; i++) {
        const [pathA, setA] = entries[i]!
        for (let j = i + 1; j < entries.length; j++) {
            const [pathB, setB] = entries[j]!
            let intersection = 0
            const [small, large] = setA.size <= setB.size ? [setA, setB] : [setB, setA]
            for (const shingle of small) {
                if (large.has(shingle)) intersection++
            }
            const union = setA.size + setB.size - intersection
            const jaccard = union > 0 ? intersection / union : 0
            const overlap = small.size > 0 ? intersection / small.size : 0
            assert.ok(jaccard < 0.35, `near-duplicate sitemap pair (${jaccard.toFixed(3)} Jaccard): ${pathA} <-> ${pathB}`)
            assert.ok(overlap < 0.7, `subset-duplicate sitemap pair (${overlap.toFixed(3)} overlap): ${pathA} <-> ${pathB}`)
        }
    }

    // Every indexable page except "/" must have at least one contextual prose <main> in-link (excluding crumbs/pagers)
    const orphans = [...mainInLinks.entries()]
        .filter(([pathname, sources]) => pathname !== "/" && sources.size === 0)
        .map(([pathname]) => pathname)
    assert.deepEqual(orphans, [], `indexable sitemap pages have zero prose <main> in-links: ${orphans.join(", ")}`)

    // Dynamically verify EVERY non-sitemap HTML file in dist/ carries noindex, nofollow, zero canonical and zero alternate leaks
    let nonSitemapCount = 0
    for (const file of globSync(`${distDir}/**/*.html`)) {
        const rel = relative(distDir, file).replaceAll("\\", "/")
        const pathname =
            rel === "index.html"
                ? "/"
                : rel.endsWith("/index.html")
                  ? `/${rel.slice(0, -"index.html".length)}`
                  : `/${rel}`
        const html = readFileSync(file, "utf8")
        assert.equal(hasAlternateTextLink(html), false, `${pathname} must not emit rel="alternate" links to llms.txt or .md/.txt`)
        if (listedSet.has(pathname)) continue
        nonSitemapCount++
        assert.match(
            html,
            /<meta\b[^>]*\bname="robots"[^>]*\bcontent="noindex,\s*nofollow"/i,
            `non-sitemap page ${pathname} must carry meta robots noindex, nofollow`,
        )
        assert.doesNotMatch(html, /<link\b[^>]*\brel="canonical"/i, `non-sitemap page ${pathname} must not emit rel="canonical"`)
    }
    assert.ok(nonSitemapCount > 0, "expected non-sitemap HTML files in dist/ to verify noindex, nofollow coverage")
})
