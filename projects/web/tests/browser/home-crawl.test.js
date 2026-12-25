import assert from "node:assert/strict"
import { test } from "node:test"
import { chromium } from "playwright"
import { serveSite } from "../../scripts/checks/lib.mjs"

test("the homepage styles visible sections before first paint and keeps normal hero loads deferred", async (t) => {
    const site = await serveSite()
    t.after(() => site.close())
    const browser = await chromium.launch({ args: ["--disable-webgl"] })
    t.after(() => browser.close())

    for (const [height, javaScriptEnabled] of [[915, true], [10000, true], [10000, false]]) {
        const page = await browser.newPage({ viewport: { width: 412, height }, javaScriptEnabled })
        try {
            await page.goto(site.url)
            // On a normal screen what lies below the hero joins once its stylesheet is here
            await page.waitForFunction(() => !document.documentElement.hasAttribute("data-landing"))
            const result = await page.evaluate(() => {
                const rest = [...document.styleSheets].find((sheet) => sheet.href?.includes("/home-rest."))
                const sections = [...document.querySelectorAll("main section, main section h2")]
                return {
                    loaded: Boolean(rest?.cssRules.length),
                    blocking: rest?.ownerNode.blocking.contains("render"),
                    priority: rest?.ownerNode.fetchPriority,
                    hold: document.documentElement.hasAttribute("data-hero-hold"),
                    visible: sections.length > 10 && [document.querySelector("h1"), ...sections].every((element) =>
                        element?.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && element.offsetHeight > 0,
                    ),
                    scroll: window.scrollY,
                }
            })
            assert.ok(result.loaded && result.visible && !result.hold, JSON.stringify(result))
            assert.equal(result.scroll, 0)
            if (javaScriptEnabled) {
                assert.equal(result.blocking, height === 10000)
                assert.equal(result.priority, height === 10000 ? "high" : "low")
            }
        } finally {
            await page.close()
        }
    }
})
