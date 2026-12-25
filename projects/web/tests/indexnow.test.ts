import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { pageDigest } from "../scripts/indexnow-state.mjs"
import { homeDescription } from "../src/lib/seo.ts"
import {
    buildIndexNowPayload,
    filterChangedSitemapUrls,
    indexNowEndpoint,
    indexNowKey,
    parseSitemapEntries,
    readIndexNowKey,
    submitIndexNow,
} from "../scripts/indexnow.mjs"

test("public IndexNow key file matches configured key and carries a noindex header", () => {
    const keyFile = readFileSync(new URL(`../public/${indexNowKey}.txt`, import.meta.url), "utf8")
    assert.equal(keyFile, indexNowKey)
    assert.match(keyFile, /^[a-f0-9]{32}$/)

    const headers = readFileSync(new URL("../public/_headers", import.meta.url), "utf8")
    assert.ok(headers.includes(`/${indexNowKey}.txt\n  X-Robots-Tag: noindex, nofollow`))
})

test("parseSitemapEntries keeps unique same-origin URLs and rejects empty sitemaps", () => {
    const xml = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
        "    <url><loc>https://fluxerly.neontechspace.com/</loc><lastmod>2026-11-27</lastmod></url>",
        "    <url><loc>https://fluxerly.neontechspace.com/docs/</loc><lastmod>2026-11-27</lastmod></url>",
        "    <url><loc>https://fluxerly.neontechspace.com/docs/</loc><lastmod>2026-11-27</lastmod></url>",
        "    <url><loc>https://example.com/foreign/</loc></url>",
        "</urlset>",
    ].join("\n")

    assert.deepEqual(
        parseSitemapEntries(xml, "https://fluxerly.neontechspace.com").map((entry) => entry.url),
        ["https://fluxerly.neontechspace.com/", "https://fluxerly.neontechspace.com/docs/"],
    )

    assert.throws(
        () => parseSitemapEntries("<urlset></urlset>", "https://fluxerly.neontechspace.com"),
        /No site URLs were found/,
    )
})

test("buildIndexNowPayload formats host, key, keyLocation and urlList", () => {
    const payload = buildIndexNowPayload("https://fluxerly.neontechspace.com", indexNowKey, [
        "https://fluxerly.neontechspace.com/",
        "https://fluxerly.neontechspace.com/docs/",
    ])
    assert.deepEqual(payload, {
        host: "fluxerly.neontechspace.com",
        key: indexNowKey,
        keyLocation: `https://fluxerly.neontechspace.com/${indexNowKey}.txt`,
        urlList: [
            "https://fluxerly.neontechspace.com/",
            "https://fluxerly.neontechspace.com/docs/",
        ],
    })
})

test("submitIndexNow posts sitemap URLs after verifying built key file and handles HTTP status codes", async () => {
    const distDir = mkdtempSync(join(tmpdir(), "fluxerly-indexnow-"))
    try {
        writeFileSync(join(distDir, `${indexNowKey}.txt`), indexNowKey)
        writeFileSync(
            join(distDir, "sitemap.xml"),
            '<urlset><url><loc>https://fluxerly.neontechspace.com/</loc></url><url><loc>https://fluxerly.neontechspace.com/docs/</loc></url></urlset>',
        )

        const requests: Array<{ url: string; init: { method?: string; body?: string } }> = []
        const mockFetch = async (url: string, init: { method?: string; body?: string }) => {
            requests.push({ url, init })
            return new Response("", { status: 202 })
        }

        const result = await submitIndexNow({ distDir }, { fetch: mockFetch })
        assert.deepEqual(result, {
            status: 202,
            urlCount: 2,
            host: "fluxerly.neontechspace.com",
            keyLocation: `https://fluxerly.neontechspace.com/${indexNowKey}.txt`,
        })
        assert.equal(requests.length, 1)
        assert.equal(requests[0]?.url, indexNowEndpoint)
        assert.equal(requests[0]?.init.method, "POST")
        assert.deepEqual(JSON.parse(requests[0]?.init.body ?? "{}"), {
            host: "fluxerly.neontechspace.com",
            key: indexNowKey,
            keyLocation: `https://fluxerly.neontechspace.com/${indexNowKey}.txt`,
            urlList: [
                "https://fluxerly.neontechspace.com/",
                "https://fluxerly.neontechspace.com/docs/",
            ],
        })

        await assert.rejects(
            () => submitIndexNow({ distDir }, { fetch: async () => new Response("Invalid key", { status: 422 }) }),
            /HTTP 422 \(Invalid key\)/,
        )

        writeFileSync(join(distDir, `${indexNowKey}.txt`), "wrong-key")
        await assert.rejects(
            () => readIndexNowKey(join(distDir, `${indexNowKey}.txt`), indexNowKey),
            /does not match/,
        )
    } finally {
        rmSync(distDir, { recursive: true, force: true })
    }
})

test("changed-only mode submits only recently modified URLs and skips when nothing changed", async () => {
    const distDir = mkdtempSync(join(tmpdir(), "fluxerly-indexnow-changed-"))
    try {
        writeFileSync(join(distDir, `${indexNowKey}.txt`), indexNowKey)
        const xml = [
            '<?xml version="1.0" encoding="UTF-8"?>',
            '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
            "    <url><loc>https://fluxerly.neontechspace.com/</loc><lastmod>2026-12-06</lastmod></url>",
            "    <url><loc>https://fluxerly.neontechspace.com/docs/quick-start/</loc><lastmod>2026-11-10</lastmod></url>",
            "    <url><loc>https://fluxerly.neontechspace.com/commands/</loc><lastmod>2026-12-05</lastmod></url>",
            "</urlset>",
        ].join("\n")
        writeFileSync(join(distDir, "sitemap.xml"), xml)

        const entries = parseSitemapEntries(xml, "https://fluxerly.neontechspace.com")
        assert.deepEqual(filterChangedSitemapUrls(entries, { since: "2026-12-05" }), [
            "https://fluxerly.neontechspace.com/",
            "https://fluxerly.neontechspace.com/commands/",
        ])

        const posted: string[][] = []
        const mockFetch = async (_url: string, init: { body?: string }) => {
            posted.push(JSON.parse(init.body ?? "{}").urlList)
            return new Response("", { status: 202 })
        }

        const partial = await submitIndexNow({ distDir, changed: true, since: "2026-12-06" }, { fetch: mockFetch })
        assert.equal(partial.urlCount, 1)
        assert.deepEqual(posted, [["https://fluxerly.neontechspace.com/"]])

        const skipped = await submitIndexNow({ distDir, changed: true, since: "2026-12-07" }, { fetch: mockFetch })
        assert.equal(skipped.skipped, true)
        assert.equal(skipped.urlCount, 0)
        assert.equal(posted.length, 1)
    } finally {
        rmSync(distDir, { recursive: true, force: true })
    }
})

test("A code-copy attribute cannot leak styles into the content digest or hide a real link", () => {
    const page = (copy: string, scope: string) =>
        `<main><button data-copy="${copy}" data-astro-cid-${scope}>Copy</button><a title="x > y" href="/docs/">Help</a><img alt="Bot"><pre>ping</pre></main>`
    const html = page("() => reply()", "old")
    assert.equal(pageDigest(html), pageDigest(page("() => send()", "new")))
    for (const [before, after] of [["/docs/", "/testing/"], ["Bot", "SDK"], ["ping", "pong"]] as const)
        assert.notEqual(pageDigest(html), pageDigest(html.replace(before, after)))
})

test("A homepage description edit and new bundles only notify the homepage in the built site", () => {
    const sitemap = new URL("../dist/sitemap.xml", import.meta.url)
    if (!existsSync(sitemap)) {
        assert.equal(Boolean(process.env.CI), false, "CI must build the website before checking IndexNow")
        return
    }

    const changed: string[] = []
    for (const { url } of parseSitemapEntries(readFileSync(sitemap, "utf8"))) {
        const { pathname } = new URL(url)
        const html = readFileSync(new URL(`../dist${pathname}index.html`, import.meta.url), "utf8")
        // The description also appears in the homepage's JSON-LD. It must not leak into other pages' graphs.
        const rebuilt = html
            .replaceAll("/_astro/", "/_astro/rebuilt-")
            .replaceAll(/data-astro-cid-[a-z0-9]+/g, "data-astro-cid-rebuilt")
            .replace("</main>", "<!-- deployed --></main>")
        const before = pageDigest(html)
        assert.equal(pageDigest(rebuilt), before, `${pathname} changed because of its assets or build comments`)
        if (pageDigest(rebuilt.replaceAll(homeDescription, "Updated homepage description")) !== before) changed.push(pathname)
    }
    assert.deepEqual(changed, ["/"])
})

test("Deployment notifications compare actual content, skip unchanged builds and retry unacknowledged changes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "indexnow-state-"))
    const origin = "https://example.test"
    const opts = { origin, distDir: dir, stateDir: dir }
    const root = origin + "/"
    const docs = origin + "/docs/"
    const page = (text: string, asset: string) =>
        '<html><head><title>Guide</title><script src="' + asset + '"></script></head><body><main>' + text + "</main></body></html>"
    const initial = join(dir, "previous.json")
    const accept = () => writeFileSync(initial, readFileSync(join(dir, "indexnow.json")))
    const posted: string[][] = []
    const send = async () => submitIndexNow(opts, {
        fetch: async (_url: string, init: { body: string }) => {
            posted.push(JSON.parse(init.body).urlList)
            return new Response("", { status: 200 })
        },
    })
    try {
        mkdirSync(join(dir, "docs"))
        writeFileSync(join(dir, indexNowKey + ".txt"), indexNowKey)
        writeFileSync(initial, "{}")
        const sitemap = join(dir, "sitemap.xml")
        const entry = (url: string) => "<url><loc>" + url + "</loc><lastmod>2020-01-01</lastmod></url>"
        writeFileSync(sitemap, "<urlset>" + entry(root) + entry(docs) + "</urlset>")
        writeFileSync(join(dir, "index.html"), page("Home", "old.js"))
        writeFileSync(join(dir, "docs/index.html"), page("Guide", "old.js"))
        await send()
        assert.deepEqual(posted.shift(), [root, docs])
        accept()
        writeFileSync(join(dir, "index.html"), page("Home", "new.js"))
        assert.equal((await send()).skipped, true)
        assert.equal(posted.length, 0)
        writeFileSync(join(dir, "docs/index.html"), page("New content", "new.js"))
        await assert.rejects(submitIndexNow(opts, { fetch: async () => new Response("", { status: 503 }) }), /503/)
        await send()
        assert.deepEqual(posted.shift(), [docs])
        accept()
        writeFileSync(sitemap, "<urlset>" + entry(root) + "</urlset>")
        await send()
        assert.deepEqual(posted.shift(), [docs])
        accept()
        assert.equal((await send()).skipped, true)
        writeFileSync(initial, JSON.stringify({ "https://other.example/": "unknown" }))
        await assert.rejects(send(), /Unexpected URL/)
        assert.equal(posted.length, 0)
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
})
