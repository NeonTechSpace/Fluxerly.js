import { frames, paintCovers, paintedRows, settle, wordLines } from "./runtime.mjs"
import { watchShifts } from "./scenes.mjs"

// Returns parallel tasks for what a reader finds their way with in the docs: the dock on a phone, the outline's mark and filter, search
// that opens before its script has run, the consoles of the codes and the endpoint map, copied signatures, the start page's map, the
// openings with their painted objects, samples in both languages and the owners of members
export function docsRoomTasks(ctx, { openDocs, rest }, wide) {
    const { report } = ctx
    const phone = { width: 390, height: 844, touch: true, dpr: 2 }
    let painted
    const rows = () => (painted ??= paintedRows())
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
            const marked = await page.evaluate(() => {
                const links = [...document.querySelectorAll("[data-fold-link]")]
                const looks = (link) => [getComputedStyle(link).color, getComputedStyle(link).backgroundColor, getComputedStyle(link).backgroundImage].join()
                const current = links.filter((link) => link.hasAttribute("aria-current"))
                const rect = current[0]?.getBoundingClientRect()
                const list = current[0]?.closest(".toc-list").getBoundingClientRect()
                return { names: current.map((link) => link.textContent.trim()), inView: Boolean(rect) && rect.top >= list.top - 1 && rect.bottom <= list.bottom + 1, differs: Boolean(rect) && looks(current[0]) !== looks(links.find((link) => link !== current[0])) }
            })
            if (marked.names.join() !== second.text || !marked.inView || !marked.differs) report(`the dock's list doesn't mark ${JSON.stringify(second.text)} as the section on screen: ${JSON.stringify(marked)}`, route)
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

        // The header's menu reaches down to the dock on a phone. The dock makes room while the menu is open and is back after it
        task(phone, "still", async (page) => {
            const route = "/docs/commands/"
            await go(page, route)
            // The dark that the words sink into before the dock comes and goes with it
            const seen = () => page.evaluate(() => document.querySelector("[data-dock]").checkVisibility({ visibilityProperty: true, opacityProperty: true }) || getComputedStyle(document.querySelector(".docs-main"), "::after").visibility !== "hidden")
            if (!(await seen())) report("a phone shows no dock", route)
            await page.click("[data-discover-trigger]")
            await page.waitForSelector('[data-discover-trigger][aria-expanded="true"]')
            await frames(page)
            if (await seen()) report("the dock covers the open Discover menu", route)
            await page.keyboard.press("Escape")
            await page.waitForSelector('[data-discover-trigger][aria-expanded="false"]')
            await frames(page)
            if (!(await seen())) report("the dock doesn't come back after the Discover menu", route)
        }),

        // Where the dock floats, the page ends above it, so its last links are never under the bar
        ...[phone, { width: 820, height: 1180, touch: true }].map((size) =>
            task(size, "still", async (page) => {
                for (const route of ["/docs/", "/docs/commands/", "/docs/codes/"]) {
                    await go(page, route)
                    await scrollTo(page, 1e7)
                    const under = await page.evaluate(() => {
                        const dock = document.querySelector("[data-dock]").getBoundingClientRect()
                        const links = [...document.querySelectorAll(".docs a[href], footer a[href]")].filter((link) => link.checkVisibility() && !link.closest("[data-dock], [data-side]"))
                        return links.filter((link) => link.getBoundingClientRect().bottom > dock.top && link.getBoundingClientRect().top < innerHeight).map((link) => link.textContent.trim())
                    })
                    if (under.length) report(`the dock covers ${JSON.stringify(under[0])} at the end of the page at ${size.width}x${size.height}`, route)
                }
            }),
        ),

        // A sample's window is as tall as the version it shows, in both languages, and a saved choice is there before the first paint, so
        // nothing jumps while the page loads
        ...["js", "ts"].flatMap((lang) =>
            [{ width: 1440, height: 900 }, phone].map((size) =>
                task(size, "still", async (page) => {
                    await page.addInitScript((lang) => localStorage.setItem("fluxerly.lang.v1", lang), lang)
                    await page.addInitScript(watchShifts)
                    for (const route of ["/docs/messages/", "/docs/webhooks-and-oauth/"]) {
                        await go(page, route)
                        const found = await page.evaluate((lang) => {
                            const samples = [...document.querySelectorAll(".code-variants")].filter((sample) => sample.checkVisibility() && sample.querySelector("[data-lang-variant]"))
                            const problems = samples.flatMap((sample) => {
                                const shown = [...sample.querySelectorAll(":scope > [data-lang-variant]")].filter((variant) => variant.checkVisibility({ visibilityProperty: true }))
                                if (shown.length !== 1 || shown[0].dataset.langVariant !== lang) return [`a sample shows ${shown.map((variant) => variant.dataset.langVariant).join(" and ") || "no language"} for ${lang}`]
                                const last = [...shown[0].querySelectorAll(".line, .code-more")].filter((element) => element.checkVisibility()).at(-1)
                                const empty = Math.round(sample.getBoundingClientRect().bottom - last.getBoundingClientRect().bottom)
                                return empty > 40 ? [`${empty} px stay empty under a sample in ${lang}`] : []
                            })
                            return { samples: samples.length, problems, shifts: window.shifts.map(({ value, by }) => `${by} by ${value.toFixed(3)}`) }
                        }, lang)
                        const at = `${size.width}x${size.height} ${route}`
                        if (!found.samples) report("the check for samples finds none", at)
                        if (found.problems.length) report(found.problems[0], at)
                        if (found.shifts.length) report(`the page jumps while it loads with ${lang}: ${found.shifts.slice(0, 3).join(", ")}`, at)
                    }
                }),
            ),
        ),

        // A flag in a sentence, such as --template, stays on one line
        ...[{ width: 1440, height: 900 }, { width: 1024, height: 700 }, phone].map((size) =>
            task(size, "still", async (page) => {
                for (const route of ["/docs/quick-start/", "/docs/cli/"]) {
                    await go(page, route)
                    const flags = await page.evaluate(() => {
                        const range = document.createRange()
                        return [...document.querySelectorAll(".docs-prose code")]
                            .filter((code) => !code.closest("pre") && code.checkVisibility())
                            .flatMap((code) => {
                                const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT)
                                const found = []
                                while (walker.nextNode())
                                    for (const match of walker.currentNode.data.matchAll(/(?<![\w-])--[a-z][\w-]*/g)) {
                                        range.setStart(walker.currentNode, match.index)
                                        range.setEnd(walker.currentNode, match.index + match[0].length)
                                        found.push({ name: match[0], lines: new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size })
                                    }
                                return found
                            })
                    })
                    const broken = flags.find((flag) => flag.lines > 1)
                    if (!flags.length) report("the check for flags finds none", route)
                    if (broken) report(`${broken.name} breaks inside at ${size.width}x${size.height}`, route)
                }
            }),
        ),

        // A member's heading shows what it belongs to, and its text stays the member's name, which the outline and search read
        task({ width: 1440, height: 900 }, "still", async (page) => {
            const route = "/docs/api/js-ts/messages/"
            await go(page, route)
            const send = await page.evaluate(() => {
                const name = [...document.querySelectorAll(".ref-heading > code")].find((code) => code.textContent.trim() === "send")
                return name && { drawn: getComputedStyle(name, "::before").content, heading: name.closest(".ref-heading").id }
            })
            if (!send?.drawn.includes("messages.")) report(`the heading of messages.send doesn't show its owner: ${JSON.stringify(send ?? null)}`, route)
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

        // A pasted line brings its answer right under the console, and so does Enter. The field keeps the focus and what was put in it, ready
        // for the next one. In Motion the answer may be on screen already and glides to its new place while the page moves
        ...[
            { route: "/docs/codes/", field: "[data-codes-query]", text: "WARN [lifecycle.connectionLost] Shard 0 lost its connection", answer: '[data-code-template="lifecycle.connectionLost"]' },
            { route: "/docs/api/endpoints/", field: "[data-ep-query]", text: "https://fluxer.com/api/v1/channels/123/messages", answer: '[data-ep-path="/channels/{channel_id}/messages"]:not([hidden])' },
        ].flatMap(({ route, field, text, answer }) =>
            [{ width: 1440, height: 900 }, { width: 1024, height: 700 }, phone].flatMap((size) =>
                [
                    { way: "paste", mode: "still" },
                    { way: "Enter", mode: "still" },
                    { way: "paste", mode: "immersive", near: true },
                ].map(({ way, mode, near }) =>
                    task(size, mode, async (page) => {
                        await go(page, route)
                        if (near) await scrollTo(page, await page.evaluate((answer) => document.querySelector(answer).getBoundingClientRect().top + scrollY - innerHeight * 0.8, answer))
                        await page.locator(field).evaluate((input) => input.focus({ preventScroll: true }))
                        // The clipboard belongs to the whole browser, which other checks use at the same time, so the paste is told apart by its event
                        if (way === "paste") await page.evaluate((field) => document.querySelector(field).dispatchEvent(new ClipboardEvent("paste", { bubbles: true })), field)
                        await page.keyboard.insertText(text)
                        if (way === "Enter") await page.keyboard.press("Enter")
                        await rest(page)
                        await page.evaluate((answer) => Promise.allSettled(document.querySelector(answer).getAnimations().map((move) => move.finished)), answer)
                        await frames(page)
                        const at = await page.evaluate(
                            ([field, answer]) => {
                                const input = document.querySelector(field)
                                const tool = input.closest(".tool").getBoundingClientRect()
                                const row = document.querySelector(answer)
                                return { shown: Boolean(row?.checkVisibility()), under: Math.round((row?.getBoundingClientRect().top ?? 0) - tool.bottom), tool: Math.round(tool.top), focused: document.activeElement === input, value: input.value }
                            },
                            [field, answer],
                        )
                        if (!at.shown || at.under < 0 || at.under > 60 || at.tool < 0) report(`${way} doesn't bring the answer under the console in ${mode} at ${size.width}x${size.height}: ${JSON.stringify(at)}`, route)
                        if (!at.focused || at.value !== text) report(`${way} takes the field away from the reader in ${mode} at ${size.width}x${size.height}`, route)
                    }),
                ),
            ),
        ),

        // After an answer, a question nothing matches keeps the field and the words that say so on screen, a reset leads back to the first
        // entries instead of somewhere inside the long list, and what is typed shows its first entry once the reader rests
        ...[
            { route: "/docs/codes/", field: "[data-codes-query]", text: "WARN [lifecycle.connectionLost] Shard 0 lost its connection", empty: "[data-codes-empty]", reset: "[data-codes-reset]", entry: "[data-code-entry]", word: "timeout" },
            { route: "/docs/api/endpoints/", field: "[data-ep-query]", text: "https://fluxer.com/api/v1/channels/123/messages", empty: "[data-ep-empty]", reset: "[data-ep-clear]", entry: "[data-ep-row]", word: "ban" },
        ].flatMap(({ route, field, text, empty, reset, entry, word }) =>
            [{ width: 1440, height: 900 }, phone].flatMap((size) =>
                ["still", "immersive"].map((mode) =>
                    task(size, mode, async (page) => {
                        const place = `in ${mode} at ${size.width}x${size.height}`
                        const boxes = () =>
                            page.evaluate(
                                ([field, empty, entry]) => {
                                    const top = (element) => Math.round(element?.getBoundingClientRect().top ?? -1)
                                    const header = document.querySelector(".site-header:not([data-hidden])")?.getBoundingClientRect().bottom ?? 0
                                    return { field: top(document.querySelector(field)), header: Math.round(header), empty: top(document.querySelector(empty)), entry: top(document.querySelector(`${entry}:not([hidden])`)), height: innerHeight }
                                },
                                [field, empty, entry],
                            )
                        await go(page, route)
                        await page.locator(field).evaluate((input) => input.focus({ preventScroll: true }))
                        await page.evaluate((field) => document.querySelector(field).dispatchEvent(new ClipboardEvent("paste", { bubbles: true })), field)
                        await page.keyboard.insertText(text)
                        await rest(page)
                        await page.locator(field).evaluate((input) => input.select())
                        await page.keyboard.insertText("zzqq")
                        await rest(page)
                        const none = await boxes()
                        if (none.field < none.header || none.empty <= none.field || none.empty > none.height - 40) report(`a search without a match hides its field or its message ${place}: ${JSON.stringify(none)}`, route)
                        await page.evaluate((reset) => document.querySelector(reset).click(), reset)
                        await rest(page)
                        const back = await boxes()
                        if (back.field < back.header || back.entry < back.field || back.entry > back.height) report(`a reset leaves the first entries ${place}: ${JSON.stringify(back)}`, route)
                        await page.keyboard.insertText(word)
                        await page.waitForTimeout(700)
                        await rest(page)
                        const typed = await boxes()
                        if (typed.field < typed.header || typed.entry < typed.field || typed.entry > typed.height - 90) report(`typing leaves its first entry out of sight ${place}: ${JSON.stringify(typed)}`, route)
                    }),
                ),
            ),
        ),

        // The phone's outline of a long page opens at the section on screen, also while it rises
        ...["/docs/codes/", "/docs/api/js-ts/messages/"].map((route) =>
            task(phone, "immersive", async (page) => {
                await go(page, route)
                await scrollTo(page, await page.evaluate(() => document.documentElement.scrollHeight * 0.6))
                await page.locator(".toc-fold summary").click()
                await page.waitForTimeout(500)
                const at = await page.evaluate(() => {
                    const link = document.querySelector("[data-fold-link][aria-current]")?.getBoundingClientRect()
                    return { top: Math.round(link?.top ?? -1), dock: Math.round(document.querySelector("[data-dock]").getBoundingClientRect().top) }
                })
                if (at.top < 0 || at.top > at.dock) report(`the outline opens away from the section on screen: ${JSON.stringify(at)}`, route)
            }),
        ),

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

        // The start page is the map of the course: It leads to every page of the guides, one of its links turns the place's object into
        // its own, and its search field opens search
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
                    const turned = await page.waitForSelector('.place-object img[src*="messages-plane"]', { state: "attached", timeout: 10000 }).then(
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
                    // Only a link turns the object, never the room beside its words
                    const stop = row.locator("xpath=ancestor::li")
                    const room = await stop.boundingBox()
                    await page.mouse.move(room.x + room.width - 3, room.y + room.height - 3)
                    await page.waitForTimeout(600)
                    if (await page.evaluate(() => document.querySelector("[data-turned-to]"))) report("the room beside a link turns an object of the map", route)
                    // The plane and the key belong to the book, so they are away while the object of a page stands in its place
                    const away = () => [...document.querySelectorAll(".start-plane, .start-key")].every((object) => getComputedStyle(object).opacity === "0")
                    const link = page.locator('.directory a[data-shows="neonflux-bot"]').first()
                    await link.scrollIntoViewIfNeeded()
                    await link.hover()
                    const alone = await page.waitForFunction(away, null, { timeout: 10000 }).then(
                        () => true,
                        () => false,
                    )
                    if (!alone) report("the plane and the key stay over the object of another page", route)
                } finally {
                    await context.close()
                }
            },
        },

        // A reader who comes back reaches every page of the course from the first screen of the start page, without opening anything. No bar
        // floats over that page on a wide screen, and it stays short enough to read through
        ...[{ width: 1440, height: 900 }, { width: 1920, height: 1080 }].map((size) =>
            task(size, "still", async (page) => {
                const route = "/docs/"
                await go(page, route)
                const start = await page.evaluate(() => {
                    const seen = new Set(
                        [...document.querySelectorAll(".start a[href]")]
                            .filter((link) => {
                                const rect = link.getBoundingClientRect()
                                return link.checkVisibility({ visibilityProperty: true }) && rect.top >= 0 && rect.bottom <= innerHeight && document.elementFromPoint(rect.left + 6, (rect.top + rect.bottom) / 2)?.closest("a") === link
                            })
                            .map((link) => link.pathname),
                    )
                    return {
                        missing: [...document.querySelectorAll("#part-guides a[data-course-link]")].map((link) => link.pathname).filter((path) => path !== "/docs/" && !seen.has(path)),
                        bar: document.querySelector("[data-dock]").checkVisibility({ visibilityProperty: true }),
                        height: document.documentElement.scrollHeight,
                    }
                })
                const at = `${size.width}x${size.height} ${route}`
                if (start.missing.length) report(`the first screen leads to no ${start.missing.join(", ")}`, at)
                if (start.bar) report("a bar floats over the start page", at)
                if (start.height > 8000) report(`the start page is ${start.height} px long`, at)
            }),
        ),

        // The openings on every shape of screen: No paint of an object lies over a word, the way back stands clear of the title, the dock
        // leaves the field for codes free, and the guide itself starts on the first screen of a laptop
        ...[phone, { width: 320, height: 568, touch: true }, { width: 375, height: 667, touch: true }, { width: 844, height: 390, touch: true }, { width: 720, height: 450 }, { width: 820, height: 1180, touch: true }, { width: 1024, height: 700 }, { width: 1280, height: 720 }, { width: 1440, height: 900 }, { width: 1920, height: 1080 }].map((size) => ({
            priority: 120,
            run: async () => {
                const { context, page } = await openDocs(size)
                try {
                    await page.addInitScript({ content: `window.paintedRows = ${JSON.stringify(await rows())}; window.paintCovers = ${paintCovers.toString()}; window.wordLines = ${wordLines.toString()}` })
                    for (const route of ["/docs/", "/docs/commands/", "/docs/troubleshooting/", "/docs/logging/", "/docs/production-checklist/", "/docs/codes/", "/docs/api/endpoints/", "/docs/api/js-ts/"]) {
                        await go(page, route)
                        const found = await page.evaluate(() => {
                            const iconOf = (picture) => picture.getAttribute("src").split("/").at(-1).replace(/-\d+\.\w+$/, "")
                            const pictures = [...document.querySelectorAll(".docs-room img")].filter((picture) => picture.getAttribute("src") && picture.checkVisibility() && window.paintedRows[iconOf(picture)])
                            const words = [...document.querySelectorAll(".docs-room :is(h1, h2, h3, p, li, .crumbs, button)")].filter((element) => element.checkVisibility() && !element.closest("[data-dock], [data-side], [data-outline]"))
                            const covered = pictures.flatMap((picture) => {
                                const box = picture.getBoundingClientRect()
                                return words.filter((element) => window.wordLines(element).some((line) => line.width > 2 && window.paintCovers(window.paintedRows[iconOf(picture)], box, line, 3))).map((element) => `${iconOf(picture)} covers ${JSON.stringify(element.textContent.trim().slice(0, 40))}`)
                            })
                            // Code ends before its copy button or starts under it, wherever its window cuts it off
                            const undercut = [...document.querySelectorAll(".code-frame")].filter((frame) => {
                                const button = [...frame.querySelectorAll(".copy-button svg")].find((icon) => icon.checkVisibility())?.getBoundingClientRect()
                                const code = [...frame.querySelectorAll("pre")].find((block) => block.checkVisibility())
                                if (!button || !code) return false
                                const pane = code.getBoundingClientRect()
                                return window.wordLines(code).some((line) => Math.min(line.right, pane.right) > button.left && line.left < button.right && line.bottom > button.top && line.top < button.bottom)
                            })
                            const title = document.querySelector(".docs-title")
                            const way = [...document.querySelectorAll(".crumbs :is(a, span)")].filter((element) => element.checkVisibility()).flatMap(window.wordLines)
                            const guide = document.querySelector(".docs-prose")
                            const field = document.querySelector("[data-codes-query]")?.getBoundingClientRect()
                            const dock = document.querySelector("[data-dock]")
                            return {
                                hidden: Boolean(field) && dock.checkVisibility() && field.bottom > dock.getBoundingClientRect().top,
                                pictures: document.querySelectorAll(".docs-room img").length,
                                covered,
                                undercut: undercut[0]?.textContent.trim().slice(0, 40),
                                gap: title && way.length ? Math.round(Math.min(...window.wordLines(title).map((line) => line.top)) - Math.max(...way.map((line) => line.bottom))) : null,
                                starts: title ? Math.round((guide.getBoundingClientRect().top / innerHeight) * 100) : 0,
                            }
                        })
                        const at = `${size.width}x${size.height} ${route}`
                        if (!found.pictures) report("the check for painted objects finds none", at)
                        if (found.covered.length) report(`the painted object ${found.covered[0]}`, at)
                        if (found.undercut) report(`the copy button lies over the code ${JSON.stringify(found.undercut)}`, at)
                        if (found.gap !== null && found.gap < 10) report(`the way back stands ${found.gap} px over the title`, at)
                        if (found.hidden) report("the dock covers the field for codes before the reader has moved", at)
                        if (size.width === 1440 && found.starts > 45) report(`the opening takes ${found.starts} percent of the first screen`, at)
                    }
                } finally {
                    await context.close()
                }
            },
        })),
    ]
}
