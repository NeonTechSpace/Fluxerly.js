import { frames, settle } from "./runtime.mjs"

// Returns parallel tasks for what a reader finds their way with in the docs: the dock on a phone, the outline's mark and filter, search
// that opens before its script has run, the consoles of the codes and the endpoint map, copied signatures and the start page's map
export function docsRoomTasks(ctx, { openDocs, openPage, rest }, wide) {
    const { report } = ctx
    const phone = { width: 390, height: 844, touch: true, dpr: 2 }
    const task = (size, mode, run) => ({
        priority: 120,
        run: async () => {
            const { context, page } = await openDocs(size, mode)
            try {
                await run(page, context)
            } finally {
                await context.close()
            }
        },
    })
    const go = async (page, route) => {
        await page.goto(ctx.site.url + route, { waitUntil: "load" })
        await settle(page)
        await frames(page)
    }
    const scrollTo = async (page, top) => {
        await page.evaluate((top) => scrollTo({ top, behavior: "instant" }), top)
        await rest(page)
        await frames(page)
    }

    return [
        // On a phone the menu, the outline and search stay at the lower edge, where a thumb is. The bar names the section on screen, its
        // list rises above it and closes with Escape or a tap beside it, and search opens from it
        task(phone, "still", async (page) => {
            const route = "/docs/commands/"
            await go(page, route)
            const box = await page.evaluate(() => {
                const rect = document.querySelector("[data-dock]").getBoundingClientRect()
                return { bottom: innerHeight - rect.bottom, height: rect.height, left: rect.left, right: innerWidth - rect.right }
            })
            if (box.bottom < 0 || box.bottom > 40 || box.left < 0 || box.right < 0) report(`the dock doesn't stand at the lower edge of a phone: ${JSON.stringify(box)}`, route)
            const second = await page.evaluate(() => {
                const heading = document.querySelectorAll(".docs-prose > h2")[2]
                return { top: heading.getBoundingClientRect().top + scrollY - 100, text: heading.firstChild.textContent.trim() }
            })
            await scrollTo(page, second.top)
            const named = await page.locator("[data-toc-now]").textContent()
            if (named.trim() !== second.text) report(`the dock names ${JSON.stringify(named)} while the reader is in ${JSON.stringify(second.text)}`, route)
            const summary = page.locator(".toc-fold summary")
            await summary.click()
            const list = await page.evaluate(() => {
                const links = [...document.querySelectorAll("[data-fold-link]")]
                const rect = links[0].getBoundingClientRect()
                const dock = document.querySelector("[data-dock]").getBoundingClientRect()
                return { shown: links[0].checkVisibility(), above: rect.bottom <= dock.top + 1, onScreen: rect.top >= 0 }
            })
            if (!list.shown || !list.above || !list.onScreen) report(`the dock's list doesn't rise above it: ${JSON.stringify(list)}`, route)
            await page.keyboard.press("Escape")
            if (await page.evaluate(() => document.querySelector(".toc-fold").open)) report("Escape doesn't close the dock's list", route)
            if (!(await summary.evaluate((element) => element === document.activeElement))) report("closing the dock's list with Escape loses the keyboard's place", route)
            await summary.click()
            await page.touchscreen.tap(195, 40)
            if (await page.evaluate(() => document.querySelector(".toc-fold").open)) report("a tap beside the dock's list doesn't close it", route)
            await page.click("[data-dock] [data-search-open]")
            if (!(await page.locator(".search-dialog[open]").count())) report("the dock's search button opens no search", route)
        }),

        // The menu's sheet follows a finger that pulls it down by its hold, and leaves once it is let go far enough
        task(phone, "still", async (page) => {
            const route = "/docs/commands/"
            await go(page, route)
            const pull = async (far) => {
                const hold = await page.locator("[data-side-grip]").boundingBox()
                await page.mouse.move(195, hold.y + 12)
                await page.mouse.down()
                await page.mouse.move(195, hold.y + 12 + far, { steps: 4 })
                await page.mouse.up()
                return page.evaluate(() => Boolean(document.querySelector("[data-side][data-open]")))
            }
            await page.click("[data-side-open]")
            await page.waitForSelector("[data-side][data-open]")
            if (!(await pull(30))) report("a short pull on the menu's hold already closes it", route)
            else if (await pull(200)) report("pulling the menu's sheet down doesn't close it", route)
        }),

        // The outline's mark stands on the entry of the section on screen, in Still at once and in Motion once its glide has ended
        ...["still", "immersive"].map((mode) =>
            task({ width: 1440, height: 900 }, mode, async (page) => {
                const route = "/docs/commands/"
                await go(page, route)
                for (const share of [0.3, 0.7]) {
                    const far = await page.evaluate((share) => document.documentElement.scrollHeight * share, share)
                    await scrollTo(page, far)
                    await page.evaluate(async () => {
                        const marks = document.querySelector("[data-outline]").getAnimations({ subtree: true })
                        await Promise.allSettled(marks.filter((mark) => mark.timeline instanceof DocumentTimeline).map((mark) => mark.finished))
                    })
                    const at = await page.evaluate(() => {
                        const mark = document.querySelector(".toc-mark").getBoundingClientRect()
                        const link = document.querySelector("[data-outline-link][aria-current]").getBoundingClientRect()
                        const headings = [...document.querySelectorAll(".docs-prose > :is(h2, h3)[id]")].filter((heading) => heading.getBoundingClientRect().top < 140)
                        return { off: Math.round((mark.top + mark.bottom) / 2 - (link.top + link.bottom) / 2), here: headings.at(-1)?.id, marked: document.querySelector("[data-outline-link][aria-current]").hash.slice(1) }
                    })
                    if (Math.abs(at.off) > 3) report(`the outline's mark stands ${at.off} px from the current entry in ${mode}`, route)
                    if (at.here !== at.marked) report(`the outline marks ${at.marked} while the reader is in ${at.here} in ${mode}`, route)
                }
            }),
        ),

        // A long outline narrows to what is typed, Enter goes to the first entry left, and Escape brings all back
        task({ width: 1440, height: 900 }, "still", async (page) => {
            const route = "/docs/api/js-ts/client/"
            await go(page, route)
            const filter = page.locator("[data-toc-filter]")
            const shown = () => page.evaluate(() => [...document.querySelectorAll("[data-outline-link]")].filter((link) => link.checkVisibility()).map((link) => link.textContent.trim()))
            const all = await shown()
            await filter.fill("waitFor")
            const some = await shown()
            if (!some.length || some.length >= all.length || some.some((name) => !name.toLowerCase().includes("waitfor"))) report(`filtering the outline for waitFor shows ${some.slice(0, 4).join(", ") || "nothing"}`, route)
            await filter.press("Enter")
            await page.waitForFunction(() => location.hash.length > 1, null, { timeout: 5000 }).catch(() => {})
            if (!/waitfor/i.test(new URL(page.url()).hash)) report("Enter in the outline's filter doesn't go to the first entry", route)
            await filter.press("Escape")
            if ((await shown()).length !== all.length) report("Escape in the outline's filter doesn't bring every entry back", route)
        }),

        // Search opens in the frame it is asked for, also before its script has arrived, and what was typed until then is searched. The
        // islands' scripts are held back until the query is typed
        task(wide, "still", async (page, context) => {
            const route = "/docs/commands/"
            let release = () => {}
            const held = new Promise((done) => (release = done))
            await context.route(/\/_astro\/DocsSearch\./, async (request) => {
                await held
                await request.continue()
            })
            await page.goto(ctx.site.url + route, { waitUntil: "domcontentloaded" })
            await page.keyboard.press("/")
            const early = await page.evaluate(() => {
                const dialog = document.querySelector(".search-dialog")
                return { open: dialog.open, ready: dialog.hasAttribute("data-ready"), focused: document.activeElement === dialog.querySelector("input") }
            })
            if (early.ready) report("the check for an early search can't hold the search script back", route)
            if (!early.open || !early.focused) report(`search asked for before its script doesn't open at once: ${JSON.stringify(early)}`, route)
            await page.keyboard.type("runBot")
            release()
            const found = await page.waitForSelector(".search-results a[href*='/docs/api/']", { timeout: 30000 }).then(
                () => true,
                () => false,
            )
            if (!found) report("what was typed before the search script arrived isn't searched", route)
        }),

        // Before the first letter, search offers the pages read last, and the arrow keys and Enter reach them
        task(wide, "still", async (page) => {
            const route = "/docs/commands/"
            await page.addInitScript(() => localStorage.setItem("fluxerly.visited.v1", JSON.stringify(["/docs/quick-start/", "/docs/gone-page/", "/docs/messages/"])))
            await go(page, route)
            await page.waitForSelector(".search-dialog[data-ready]", { state: "attached", timeout: 30000 })
            await page.keyboard.press("Control+k")
            const offered = await page.locator(".search-recent a").evaluateAll((links) => links.map((link) => link.getAttribute("href")))
            if (offered.join() !== "/docs/messages/,/docs/quick-start/") report(`search offers ${offered.join(", ") || "nothing"} as the pages read last`, route)
            await page.keyboard.press("ArrowDown")
            await page.keyboard.press("ArrowDown")
            await page.keyboard.press("Enter")
            await page.waitForURL("**/docs/quick-start/", { timeout: 15000 }).catch(() => report("Enter on a page read last doesn't open it", route))
        }),

        // The consoles of the two lookup pages: each filter's count is what it then shows, results have moved into place once they rest,
        // and a linked entry lands below the console instead of under it
        ...[
            { route: "/docs/api/endpoints/", field: "[data-ep-query]", query: "message", pill: "[data-ep-kind-pick]", count: "[data-ep-count]", entry: "[data-ep-row]" },
            { route: "/docs/codes/", field: "[data-codes-query]", query: "timeout", pill: "[data-codes-kind-pick]", count: "[data-codes-count]", entry: "[data-code-entry]" },
        ].flatMap(({ route, field, query, pill, count, entry }) => [
            task({ width: 1440, height: 900 }, "immersive", async (page) => {
                await go(page, route)
                await page.fill(field, query)
                const pills = await page.locator(pill).count()
                for (let index = 0; index < pills; index++) {
                    const button = page.locator(pill).nth(index)
                    await button.click()
                    const state = await page.evaluate(
                        async ([entry, count, index, pill]) => {
                            const rows = [...document.querySelectorAll(entry)]
                            await Promise.allSettled(rows.flatMap((row) => row.getAnimations().map((move) => move.finished)))
                            const button = document.querySelectorAll(pill)[index]
                            return { said: Number(button.querySelector(count).textContent), shown: rows.filter((row) => row.checkVisibility()).length, moved: rows.filter((row) => getComputedStyle(row).transform !== "none").length, name: button.textContent.replace(/\s+/g, " ").trim() }
                        },
                        [entry, count, index, pill],
                    )
                    if (state.said !== state.shown) report(`the filter ${state.name} shows ${state.shown} entries`, route)
                    if (state.moved) report(`${state.moved} entries stay out of place after the filter ${state.name}`, route)
                }
            }),
            ...[{ width: 1440, height: 900 }, phone].map((size) =>
                task(size, "still", async (page) => {
                    await go(page, route)
                    const id = await page.evaluate((entry) => {
                        const entries = [...document.querySelectorAll(entry)]
                        return entries[Math.floor(entries.length / 2)].id
                    }, entry)
                    await page.goto(`${ctx.site.url}${route}#${id}`)
                    await rest(page)
                    await frames(page)
                    const under = await page.evaluate((id) => {
                        const console = document.querySelector(".tool").getBoundingClientRect()
                        return Math.round(console.bottom - document.getElementById(id).getBoundingClientRect().top)
                    }, id)
                    if (under > 0) report(`a linked entry lands ${under} px under the console at ${size.width}x${size.height}`, route)
                    const unlinked = await page.evaluate((entry) => [...document.querySelectorAll(entry)].filter((element) => !element.querySelector(`a[href="#${CSS.escape(element.id)}"]`)).length, entry)
                    if (unlinked) report(`${unlinked} entries have no link to themselves`, route)
                }),
            ),
        ]),

        // A signature is on the page at two widths. Its button copies the one that is drawn, once
        ...[{ width: 1440, height: 900 }, phone].map((size) =>
            task(size, "still", async (page, context) => {
                const route = "/docs/api/js-ts/client/"
                await context.grantPermissions(["clipboard-read", "clipboard-write"])
                await go(page, route)
                await page.locator(".ref-sig [data-copy-signature]").first().click()
                const copied = await page.waitForFunction(() => document.querySelector(".ref-sig [data-copied]") && navigator.clipboard.readText(), null, { timeout: 5000 }).then(
                    (handle) => handle.jsonValue(),
                    () => "",
                )
                if (!/^interface Client</.test(copied) || copied.split("interface Client").length !== 2) report(`copying a signature gives ${JSON.stringify(copied.slice(0, 80))}`, route)
            }),
        ),

        // The start page is the map of the course: It leads to every page of the guides, one of its rows turns the place's object into its
        // own, and its search field opens search
        {
            priority: 120,
            run: async () => {
                const route = "/docs/"
                const { context, page } = await openDocs({ width: 1440, height: 900 }, "immersive")
                try {
                    await go(page, route)
                    const missing = await page.evaluate(() => {
                        const map = new Set([...document.querySelectorAll(".start a[href]")].map((link) => link.pathname))
                        return [...document.querySelectorAll("#part-guides a[data-course-link]")].map((link) => link.pathname).filter((path) => path !== "/docs/" && !map.has(path))
                    })
                    if (missing.length) report(`the map leads to no ${missing.join(", ")}`, route)
                    const row = page.locator('.place [data-shows="messages-plane"]').first()
                    await row.scrollIntoViewIfNeeded()
                    await page.waitForSelector("[data-act='map'][data-act-live]", { timeout: 30000 })
                    await row.hover()
                    const turned = await page.waitForSelector('.place-object img[src*="messages-plane"]', { timeout: 10000 }).then(
                        () => true,
                        () => false,
                    )
                    if (!turned) report("pointing at a page on the map doesn't show its object", route)
                    await page.mouse.move(4, 4)
                    const back = await page.waitForFunction(() => document.querySelectorAll(".place-object picture").length === document.querySelectorAll(".place-object").length, null, { timeout: 10000 }).then(
                        () => true,
                        () => false,
                    )
                    if (!back) report("a place on the map doesn't take its own object back", route)
                } finally {
                    await context.close()
                }
            },
        },

        // The painted objects stand clear of the words: Whatever part of an object lies behind the title or the lead, the letters over it
        // keep their contrast because it is no more than the object's edge
        ...[phone, { width: 320, height: 568, touch: true }, { width: 820, height: 1180, touch: true }, { width: 1024, height: 700 }, { width: 1280, height: 720 }, { width: 1440, height: 900 }, { width: 1920, height: 1080 }].map((size) => ({
            priority: 120,
            run: async () => {
                const { context, page } = await openPage(size)
                try {
                    for (const route of ["/docs/commands/", "/docs/troubleshooting/", "/docs/codes/", "/docs/api/js-ts/"]) {
                        await go(page, route)
                        const covered = await page.evaluate(() => {
                            const object = document.querySelector(".docs-object").getBoundingClientRect()
                            const range = document.createRange()
                            return [".docs-title", ".docs-lead"].flatMap((selector) => {
                                const words = document.querySelector(selector)
                                if (!words) return []
                                range.selectNodeContents(words)
                                return [...range.getClientRects()]
                                    .map((line) => {
                                        const wide = Math.min(object.right, line.right) - Math.max(object.left, line.left)
                                        const tall = Math.min(object.bottom, line.bottom) - Math.max(object.top, line.top)
                                        return wide > 0 && tall > 0 ? Math.min(wide / object.width, tall / object.height) : 0
                                    })
                                    .filter((share) => share > 0.16)
                                    .map((share) => `${selector} by ${Math.round(share * 100)} percent of it`)
                            })
                        })
                        if (covered.length) report(`the painted object lies behind ${covered[0]}`, `${size.width}x${size.height} ${route}`)
                    }
                } finally {
                    await context.close()
                }
            },
        })),
    ]
}
