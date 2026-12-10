import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { buildSitemap, isExcludedFromSearch, routeLastmodResolver, sitemapPaths } from "../scripts/sitemap.mjs"
import { featurePages } from "../src/lib/links.ts"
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
    assert.match(perRouteXml, /<loc>https:\/\/fluxerly\.neontechspace\.com\/<\/loc><lastmod>2026-11-26<\/lastmod>/)
    // Editing links.ts must not bump untouched feature pages
    assert.match(perRouteXml, /<loc>https:\/\/fluxerly\.neontechspace\.com\/commands\/<\/loc><lastmod>2026-11-24<\/lastmod>/)
    assert.match(perRouteXml, /<loc>https:\/\/fluxerly\.neontechspace\.com\/testing\/<\/loc><lastmod>2026-11-10<\/lastmod>/)
    assert.match(perRouteXml, /<loc>https:\/\/fluxerly\.neontechspace\.com\/docs\/quick-start\/<\/loc><lastmod>2026-11-01<\/lastmod>/)
    assert.match(perRouteXml, /<loc>https:\/\/fluxerly\.neontechspace\.com\/docs\/examples\/<\/loc><lastmod>2026-11-28<\/lastmod>/)
    assert.match(perRouteXml, /<loc>https:\/\/fluxerly\.neontechspace\.com\/docs\/api\/endpoints\/<\/loc><lastmod>2026-11-18<\/lastmod>/)
    // Editing messages.ts must not bump commands API reference page
    assert.match(perRouteXml, /<loc>https:\/\/fluxerly\.neontechspace\.com\/docs\/api\/js-ts\/messages\/<\/loc><lastmod>2026-12-03<\/lastmod>/)
    assert.match(perRouteXml, /<loc>https:\/\/fluxerly\.neontechspace\.com\/docs\/api\/js-ts\/commands\/<\/loc><lastmod>2026-11-12<\/lastmod>/)
})

test("search exclusion policy matches sitemap exclusions and keeps Effect-only services indexable", () => {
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
    assert.equal(isExcludedFromSearch("/docs/api/effect/"), false)
    assert.equal(isExcludedFromSearch("/docs/api/effect/fluxerclient/"), false)
    assert.equal(isExcludedFromSearch("/docs/api/effect-testing/"), false)
    assert.equal(isExcludedFromSearch("/docs/api/effect-testing/fluxertestclient/"), false)
    assert.equal(isExcludedFromSearch("/docs/api/js-ts/errors/"), false)
    assert.equal(isExcludedFromSearch("/docs/quick-start/"), false)
})

test("structured data includes alternate brand names, version, dates and zero dangling @id references", () => {
    const website = homeGraph.find((node) => node["@type"] === "WebSite")
    const sdk = homeGraph.find((node) => node["@type"] === "SoftwareSourceCode")
    const org = homeGraph.find((node) => node["@type"] === "Organization")
    assert.deepEqual(website?.alternateName, ["Fluxerly", "FluxerlyJS", "@neontechspace/fluxerly"])
    assert.deepEqual(sdk?.alternateName, ["Fluxerly", "FluxerlyJS", "@neontechspace/fluxerly"])
    assert.ok(typeof sdk?.softwareVersion === "string" && sdk.softwareVersion.length > 0)
    assert.ok(Array.isArray(org?.sameAs) && org.sameAs.length >= 2)
    assert.equal(
        Array.isArray(org?.sameAs) && org.sameAs.includes(String(org?.url)),
        false,
        "Organization.sameAs must not duplicate Organization.url",
    )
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
    assert.deepEqual(findDanglingIds(completeGraph([article])), [])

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

test("public _headers and robots.txt protect non-indexed routes without blocking noindex crawlability", () => {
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
        assert.ok(headers.includes(`${route}\n  X-Robots-Tag: noindex`), `missing noindex rule for ${route}`)
    }
    assert.match(headers, /\/docs\/peek\.json\r?\n(?:[ \t]+[^\r\n]*\r?\n)*?[ \t]+X-Robots-Tag: noindex/)
    assert.match(headers, /\/playground\/ts-manifest\.json\r?\n(?:[ \t]+[^\r\n]*\r?\n)*?[ \t]+X-Robots-Tag: noindex/)
    assert.ok(headers.includes("/playground/runtime-*.js\n  Cache-Control: public, max-age=31536000, immutable"))
    assert.equal(headers.includes("/docs/api/*.md"), false, "/docs/*.md already matches nested API Markdown on Cloudflare")
    assert.equal(headers.includes("/docs/*/*.md"), false, "Cloudflare _headers forbids multiple wildcards and /docs/*.md already matches all depths")
    assert.equal(headers.includes("/docs/*/*.txt"), false, "Cloudflare _headers forbids multiple wildcards and /docs/*.txt already matches all depths")

    const robots = readFileSync(new URL("../public/robots.txt", import.meta.url), "utf8")
    for (const rule of [
        "Disallow: /cdn-cgi/",
        "Disallow: /api/",
        "Disallow: /deployment.json",
        "Disallow: /pagefind/",
        "Disallow: /docs/*/pagefind/",
        "Disallow: /docs/peek.json",
        "Disallow: /docs/*/peek.json",
        "Disallow: /playground/ts-manifest.json",
    ]) {
        assert.ok(robots.includes(rule), `missing robots.txt rule: ${rule}`)
    }
    for (const crawlable of [
        "Disallow: /404",
        "Disallow: /404.html",
        "Disallow: /llms.txt",
        "Disallow: /llms-full.txt",
        "Disallow: /SKILL.md",
        "Disallow: /docs/*.md",
        "Disallow: /docs/*.txt",
        "Disallow: /docs/nightly/",
        "Disallow: /docs/latest/",
        "Disallow: /docs/api/",
    ]) {
        assert.equal(
            robots.includes(crawlable),
            false,
            `${crawlable} must stay crawlable so search engines can observe noindex headers or redirects`,
        )
    }
    assert.doesNotMatch(
        robots,
        /^Disallow:\s*\/docs\/\d+\./m,
        "versioned docs trees must stay crawlable so search engines can observe noindex, nofollow",
    )
})
