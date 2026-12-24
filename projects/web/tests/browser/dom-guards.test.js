import assert from "node:assert/strict"
import { after, before, describe, test } from "node:test"
import { chromium } from "playwright"
import { extractTitlesFromHtml, findTitleCaseViolations } from "../../scripts/checks/sweep/chrome.mjs"
import { auditLayout } from "../../scripts/checks/sweep/layout.mjs"

describe("browser DOM guards for titles DOMParser and layout ToC fast-path", () => {
    let browser

    before(async () => {
        browser = await chromium.launch({ headless: true })
    })

    after(async () => {
        await browser?.close()
    })

    // Catches: An outline link to a heading with code reported for the code's lower case, or a plain outline link skipped
    test("titles skip an outline link only when its heading shows code", async () => {
        const page = await browser.newPage()
        try {
            const titles = await page.evaluate(
                extractTitlesFromHtml,
                `<h3 id="menus">Use Both <code>init</code> Menus</h3><h3 id="plain">Plain Heading</h3>
                <nav><a href="#menus">Use Both init Menus</a><a href="#plain">plain heading</a><a href="#gone">gone heading</a></nav>`,
            )
            assert.deepEqual(findTitleCaseViolations(titles), ["plain heading", "gone heading"])
        } finally {
            await page.close()
        }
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
