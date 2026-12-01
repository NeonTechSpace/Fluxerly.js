import assert from "node:assert/strict"
import { get } from "node:http"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe, test } from "node:test"
import { chromium } from "playwright"
import { screens, serveSite } from "../scripts/checks/lib.mjs"
import { registerAlivePart } from "../scripts/checks/sweep/alive-motion.mjs"
import { extractTitlesFromHtml, findTitleCaseViolations, registerChromeParts } from "../scripts/checks/sweep/chrome.mjs"
import { registerDocsPart } from "../scripts/checks/sweep/docs.mjs"
import { registerHomeParts } from "../scripts/checks/sweep/home.mjs"
import { auditLayout, registerLayoutPart } from "../scripts/checks/sweep/layout.mjs"
import {
    chunkScreens,
    createLaneScheduler,
    groups,
    partPriority,
    registerPlaygroundPart,
    resolveBrowserCount,
    screenPixelArea,
} from "../scripts/checks/sweep/runtime.mjs"
import { buildUiPlan, resolveSweepWorkers } from "../scripts/checks/ui.mjs"

const fetchText = (url, path, headers = {}) =>
    new Promise((done, fail) => {
        const { hostname, port } = new URL(url)
        get({ hostname, port, path, headers }, (response) => {
            const chunks = []
            response.on("data", (chunk) => chunks.push(chunk))
            response.on("end", () =>
                done({
                    status: response.statusCode,
                    contentType: response.headers["content-type"],
                    body: Buffer.concat(chunks).toString(),
                }),
            )
        }).on("error", fail)
    })

// Catches: FIFO scheduling letting short pools starve heavy checks at the tail of a sweep
test("priority lane scheduler runs higher-priority tasks first and keeps equal priorities FIFO", async () => {
    const { lane } = createLaneScheduler(1)
    const started = []
    let releaseFirst = () => {}
    const holdFirst = new Promise((done) => (releaseFirst = done))

    const first = lane(async () => {
        started.push("first")
        await holdFirst
    }, 10)
    const lowA = lane(async () => started.push("lowA"), 40)
    const lowB = lane(async () => started.push("lowB"), 40)
    const high = lane(async () => started.push("high"), 160)
    const mid = lane(async () => started.push("mid"), 110)

    releaseFirst()
    await Promise.all([first, lowA, lowB, high, mid])
    assert.deepEqual(started, ["first", "high", "mid", "lowA", "lowB"])
    assert.ok(partPriority.alive > partPriority.tour)
    assert.ok(partPriority.questions > partPriority.titles)
    assert.ok(partPriority.scroll > partPriority.noscript)
})

// Catches: Concurrent WebGL tasks saturating every lane instead of capping to the browser pool while non-WebGL lanes stay busy
test("priority lane scheduler caps concurrent WebGL tasks without blocking non-WebGL lanes", async () => {
    const { lane } = createLaneScheduler(3, () => 0, { webglLimit: 1 })
    const started = []
    let releaseGl = () => {}
    const holdGl = new Promise((done) => (releaseGl = done))

    const gl1 = lane(
        async () => {
            started.push("gl1")
            await holdGl
        },
        { priority: 200, webgl: true },
    )
    const gl2 = lane(async () => started.push("gl2"), { priority: 190, webgl: true })
    const plain = lane(async () => started.push("plain"), { priority: 50, webgl: false })

    await plain
    assert.deepEqual(started, ["gl1", "plain"])
    releaseGl()
    await Promise.all([gl1, gl2])
    assert.deepEqual(started, ["gl1", "plain", "gl2"])
})

// Catches: Software SwiftShader runs collapsing back to 1 browser on multi-core hosts or scaling past 1 under GPU CHECK_BROWSER
test("browser count auto-scales above 1 for multi-core SwiftShader and stays 1 when CHECK_BROWSER is set", () => {
    assert.equal(resolveBrowserCount({ workers: 13, env: {} }), 4)
    assert.equal(resolveBrowserCount({ workers: 9, env: {} }), 3)
    assert.equal(resolveBrowserCount({ workers: 6, env: {} }), 2)
    assert.equal(resolveBrowserCount({ workers: 4, env: {} }), 1)
    assert.equal(resolveBrowserCount({ workers: 13, env: { CHECK_BROWSER: "/usr/bin/chromium" } }), 1)
    assert.equal(resolveBrowserCount({ workers: 13, env: { BROWSERS: "2" } }), 2)
})

// Catches: Screen chunking dropping a screen, mixing touch/dpr device kinds or regressing back to 35-screen serial chunks
test("chunkScreens preserves all 64 screens in balanced device-kind chunks", () => {
    assert.equal(screens.length, 64)
    const chunks = chunkScreens(screens, 9)
    const flattened = chunks.flat()
    assert.equal(flattened.length, 64)
    assert.deepEqual(flattened.map((screen) => screen.name).sort(), screens.map((screen) => screen.name).sort())
    for (const chunk of chunks) {
        assert.ok(chunk.length >= 1 && chunk.length <= 9, `unexpected chunk size ${chunk.length}`)
        const expected = `${Boolean(chunk[0].touch)}|${chunk[0].dpr ?? 1}`
        for (const screen of chunk) assert.equal(`${Boolean(screen.touch)}|${screen.dpr ?? 1}`, expected)
    }
})

// Catches: Dropping any of the 16 sweep groups, regressing groups back to serial() or enabling WebGL on non-WebGL groups
test("all 16 sweep groups stay registered in parallel with WebGL disabled on non-WebGL checks and enabled on 3D checks", async () => {
    class StopAfterOpen extends Error {}

    const registered = new Map()
    const serialCalls = []
    const opened = new Map()
    let activePart = ""

    const record = (name, webgl) => {
        if (!opened.has(name)) opened.set(name, [])
        opened.get(name).push(webgl)
    }

    const runCatching = async (work) => {
        try {
            await work()
        } catch (error) {
            if (!(error instanceof StopAfterOpen)) throw error
        }
    }

    const stubCtx = {
        quick: false,
        sizes: screens,
        builtPages: ["/", "/docs/", "/commands/", "/404.html"],
        covers: () => true,
        report: () => {},
        lane: (work) => runCatching(work),
        inParallel: (jobs, work) => Promise.all(jobs.map((job) => runCatching(() => work(job)))),
        part: (name, pages, work) => registered.set(name, { name, pages, work }),
        serial: (name, pages, work) => {
            serialCalls.push(name)
            registered.set(name, { name, pages, work })
        },
        newContext: async (_options, { webgl = true } = {}) => {
            record(activePart, webgl)
            throw new StopAfterOpen()
        },
        openPage: async (_size, _mode = "still", options = {}) => {
            const { webgl = true } = typeof options === "boolean" ? { tour: options } : options
            record(activePart, webgl)
            throw new StopAfterOpen()
        },
        site: { url: "http://127.0.0.1:0" },
    }

    registerLayoutPart(stubCtx)
    registerHomeParts(stubCtx)
    registerAlivePart(stubCtx)
    registerDocsPart(stubCtx)
    registerChromeParts(stubCtx)
    registerPlaygroundPart(stubCtx)

    assert.equal(groups.length, 16)
    assert.deepEqual([...registered.keys()].sort(), [...groups].sort())
    assert.deepEqual(serialCalls, [])

    for (const [name, entry] of registered) {
        activePart = name
        await runCatching(() => entry.work(entry.pages))
    }

    const nonWebglGroups = [
        "install",
        "layout",
        "scroll",
        "questions",
        "parts",
        "pages",
        "tour",
        "menus",
        "water",
        "titles",
        "playground",
        "docs",
        "noscript",
    ]
    for (const name of nonWebglGroups) {
        const calls = opened.get(name) ?? []
        assert.ok(calls.length > 0, `${name} should open at least one page`)
        assert.ok(
            calls.every((webgl) => webgl === false),
            `${name} should disable WebGL on every page it opens`,
        )
    }

    for (const name of ["alive", "choice", "sky"]) {
        const calls = opened.get(name) ?? []
        assert.ok(calls.length > 0, `${name} should open at least one page`)
        assert.ok(
            calls.some((webgl) => webgl === true),
            `${name} should keep WebGL enabled on its 3D tasks`,
        )
        if (name === "sky") {
            assert.ok(
                calls.every((webgl) => webgl === true),
                `${name} should keep WebGL enabled on every page it opens`,
            )
        } else {
            assert.ok(
                calls.some((webgl) => webgl === false),
                `${name} should disable WebGL on its non-3D tasks`,
            )
        }
    }
})

// Catches: Full check:ui regressing back to serial execution or launching sweep.mjs without a polite WORKERS cap
test("ui.mjs runs astro check, pnpm test and sweep.mjs concurrently after pnpm build with a polite WORKERS cap", () => {
    const fullLocal = buildUiPlan({ quick: false, changed: false, env: {}, cores: 20, ci: false })
    assert.equal(fullLocal.build, "pnpm build")
    assert.deepEqual(
        fullLocal.concurrent.map((step) => step.command),
        ["pnpm run check:types:nosync", "pnpm test", "node scripts/checks/sweep.mjs"],
    )
    assert.equal(fullLocal.concurrent[2].env.WORKERS, "12")

    const fullCi = buildUiPlan({ quick: false, changed: false, env: {}, cores: 4, ci: true })
    assert.equal(fullCi.concurrent[2].env.WORKERS, "3")

    const quickChanged = buildUiPlan({ quick: true, changed: true, env: { WORKERS: "5" }, cores: 20, ci: false })
    assert.equal(quickChanged.concurrent[2].command, "node scripts/checks/sweep.mjs --changed --quick")
    assert.equal(quickChanged.concurrent[2].env.WORKERS, "5")

    assert.equal(resolveSweepWorkers({ env: {}, cores: 2, ci: false }), 1)
    assert.equal(resolveSweepWorkers({ env: {}, cores: 4, ci: false }), 1)
})

// Catches: serveSite re-reading unchanged static files from disk on every request or failing blank-image substitution
test("serveSite serves repeated static reads from its in-memory buffer cache and supports blank-image headers", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "fluxerly-site-cache-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    await mkdir(root, { recursive: true })
    await writeFile(join(root, "index.html"), "cached-v1")
    await writeFile(join(root, "404.html"), "missing-v1")
    await writeFile(join(root, "pic.webp"), "real-webp-bytes")
    const site = await serveSite(root)
    t.after(() => site.close())

    const first = await fetchText(site.url, "/")
    assert.deepEqual({ status: first.status, body: first.body }, { status: 200, body: "cached-v1" })
    await writeFile(join(root, "index.html"), "disk-v2")
    const second = await fetchText(site.url, "/")
    assert.deepEqual({ status: second.status, body: second.body }, { status: 200, body: "cached-v1" })
    const missing = await fetchText(site.url, "/nope")
    assert.deepEqual({ status: missing.status, body: missing.body }, { status: 404, body: "missing-v1" })
    const blank = await fetchText(site.url, "/pic.webp", { "x-check-blank-images": "1" })
    assert.equal(blank.status, 200)
    assert.equal(blank.contentType, "image/png")
    assert.notEqual(blank.body, "real-webp-bytes")
})

// Catches: Naive sequential slicing packing all 4K/ultrawide screens into one trailing bucket instead of LPT pixel-area balancing
test("chunkScreens LPT bin-packing keeps per-group pixel-area skew under 1.8 across all 64 screens", () => {
    const chunks = chunkScreens(screens, 9)
    const areasByKind = new Map()
    for (const chunk of chunks) {
        const key = `${Boolean(chunk[0].touch)}|${chunk[0].dpr ?? 1}`
        const area = chunk.reduce((sum, screen) => sum + screenPixelArea(screen), 0)
        if (!areasByKind.has(key)) areasByKind.set(key, [])
        areasByKind.get(key).push(area)
    }
    let checkedGroups = 0
    for (const [key, areas] of areasByKind) {
        if (areas.length < 2) continue
        checkedGroups++
        const skew = Math.max(...areas) / Math.min(...areas)
        assert.ok(skew < 1.8, `pixel-area skew for ${key} was ${skew.toFixed(2)}, expected < 1.8`)
    }
    assert.ok(checkedGroups >= 2, "expected at least two multi-chunk device-kind groups across 64 screens")

    // Synthetic monotonically growing viewports where sequential slicing produces >5x skew
    const synthetic = Array.from({ length: 18 }, (_, index) => ({
        name: `screen-${index}`,
        width: 400 + index * 240,
        height: 400 + index * 140,
    }))
    const packed = chunkScreens(synthetic, 9)
    assert.equal(packed.length, 2)
    const [firstArea, secondArea] = packed.map((chunk) =>
        chunk.reduce((sum, screen) => sum + screenPixelArea(screen), 0),
    )
    const syntheticSkew = Math.max(firstArea, secondArea) / Math.min(firstArea, secondArea)
    assert.ok(syntheticSkew < 1.8, `synthetic LPT pixel-area skew was ${syntheticSkew.toFixed(2)}, expected < 1.8`)
})

describe("browser DOM guards for titles DOMParser and layout ToC fast-path", () => {
    let browser

    before(async () => {
        browser = await chromium.launch({ headless: true })
    })

    after(async () => {
        await browser?.close()
    })

    // Catches: DOMParser title extraction diverging from live DOM rules or failing to exclude code, svg, sr-only, anchor, aria-hidden and pre
    test("titles DOMParser extraction matches live DOM and honors all child-node and ancestor exclusions", async () => {
        const html = `<!doctype html>
<html>
<body>
    <header>
        <div class="panel"><a class="nav-item" href="/ignored">ignored panel link</a></div>
        <div class="mode-tip"><span class="control">ignored mode tip</span></div>
    </header>
    <main>
        <h1>Using <code>client.messages</code> Safely<svg viewBox="0 0 10 10"><title>Ignored Svg</title></svg><span class="sr-only">Hidden Label</span><a class="anchor" href="#top">#</a><span aria-hidden="true">Ignored Icon</span></h1>
        <h2>Wrong case heading</h2>
        <h3><code>sendMessage</code> and <code>reply</code></h3>
        <h4>startupTimeoutMs</h4>
        <pre><h2>ignored inside pre</h2></pre>
        <a class="next-link go-link" href="/next">ignored next link</a>
    </main>
</body>
</html>`

        const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
        try {
            const blankPage = await context.newPage()
            const parsed = await blankPage.evaluate(extractTitlesFromHtml, html)

            const renderedPage = await context.newPage()
            await renderedPage.setContent(html)
            const fromLiveDom = await renderedPage.evaluate(() => {
                const seen = new Set()
                for (const element of document.querySelectorAll(
                    "h1,h2,h3,h4,nav a,.control,.go-link,.nav-item,.trigger,.next-title,.pager-title,.part-tab,.station-head,.course-list a,.toc-list a,.outline-title,summary,.side-open,.search-open,.way,.fr-tab",
                )) {
                    if (element.closest("pre,.mode-tip,header .panel a") || element.matches(".next-link")) continue
                    let text = ""
                    for (const node of element.childNodes) {
                        if (node.nodeType === 3) text += node.textContent
                        else if (node.tagName === "CODE") text += " \u0000 "
                        else if (node.tagName !== "svg" && !node.matches?.(".sr-only,.anchor,[aria-hidden=true]"))
                            text += node.textContent
                    }
                    text = text.trim().replace(/\s+/g, " ").replace(/#$/, "").trim()
                    if (text.length > 2) seen.add(text)
                }
                return [...seen]
            })

            assert.deepEqual(parsed, fromLiveDom)
            assert.ok(parsed.includes("Using \u0000 Safely"))
            assert.ok(parsed.includes("Wrong case heading"))
            assert.ok(parsed.includes("\u0000 and \u0000"))
            assert.ok(parsed.includes("startupTimeoutMs"))
            assert.ok(!parsed.some((title) => /ignored|Hidden Label|Ignored Svg|Ignored Icon/i.test(title)))

            const violations = findTitleCaseViolations(parsed)
            assert.deepEqual(violations, ["Wrong case heading"])
        } finally {
            await context.close()
        }
    })

    // Catches: The single-line ToC fast-path in auditLayout skipping a wrapped identifier or WeakMap caching breaking downstream checks
    test("layout single-line ToC fast-path skips single-line links and still catches a real mid-word wrap", async () => {
        const html = `<!doctype html>
<html>
<head>
<style>
    body { margin: 0; font: 16px/1.4 sans-serif; }
    .docs-outline { width: 130px; }
    .toc-list { list-style: none; margin: 0; padding: 0; }
    .toc-list a { display: block; width: 130px; font-size: 15px; line-height: 1.4; }
    main p.tiny { font-size: 12px; }
</style>
</head>
<body>
    <aside class="docs-outline">
        <ul class="toc-list">
            <li><a href="#single">Messages</a></li>
            <li><a href="#dotted">client.messages.<wbr>send</a></li>
            <li><a href="#broken">Attachment<wbr>DownloadOptions</a></li>
        </ul>
    </aside>
    <main>
        <p class="tiny">Small body line</p>
    </main>
</body>
</html>`

        const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
        try {
            const page = await context.newPage()
            await page.setContent(html)
            const problems = await page.evaluate(auditLayout, false)
            assert.ok(
                problems.includes("docs: AttachmentDownloadOptions breaks inside in On This Page"),
                `expected mid-word wrap problem, got: ${JSON.stringify(problems)}`,
            )
            assert.ok(!problems.some((problem) => problem.includes("Messages breaks inside")))
            assert.ok(!problems.some((problem) => problem.includes("messages breaks inside")))
            assert.ok(
                problems.includes("text under 15 px: tiny"),
                `expected downstream style check after measure span invalidation, got: ${JSON.stringify(problems)}`,
            )
        } finally {
            await context.close()
        }
    })
})
