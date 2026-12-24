import { globSync, statSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { docsRoomTasks } from "./docs-room.mjs"
import { createDocsHelpers, docsPinAndEndpointTasks, docsSearchTasks } from "./docs-search.mjs"
import { frames, settle } from "./runtime.mjs"

// Returns parallel tasks for peek cards, changelog touch targets, anchor/outline scroll restoration, phone docs drawer and reference links
function docsNavigationAndReferenceTasks(ctx, { openPage, openDocs, rest }, wide, getSharp) {
    const { report } = ctx
    const reference = globSync("dist/docs/api/*/*/index.html")
        .map((file) => ({ file, size: statSync(file).size }))
        .sort((a, b) => b.size - a.size)[0]
    const heavyRoutes = [
        "/docs/changelog/",
        ...(reference
            ? [
                  `/${reference.file
                      .replaceAll("\\", "/")
                      .replace(/^dist\//, "")
                      .replace(/index\.html$/, "")}`,
              ]
            : []),
    ]
    const offset = (page, id) =>
        page.evaluate((id) => {
            const heading = document.getElementById(id)
            return heading.getBoundingClientRect().top - Number.parseFloat(getComputedStyle(heading).scrollMarginTop)
        }, id)
    const wait = async (page) => {
        await settle(page)
        await frames(page)
    }

    return [
        // Moving from a log record's level badge to the record beside it changes the card to the record's at once, without closing in
        // between, and a record that wraps keeps its card at the line the card sits under, not under the badge
        {
            priority: 120,
            run: async () => {
                const route = "/docs/api/js-ts/sharding-and-supervision/"
                const { context, page } = await openPage({ width: 1133, height: 900 })
                try {
                    await page.goto(ctx.site.url + route, { waitUntil: "load" })
                    const record = page.locator('a.peek-code[href*="sessionsnapshotignored"]').first()
                    const level = record.locator("xpath=following-sibling::a[contains(@class, 'peek-level')][1]")
                    if (!(await record.count()) || !(await level.count()))
                        report("no log record beside its level to hover", route)
                    else {
                        await record.evaluate((element) =>
                            window.scrollBy(0, element.getBoundingClientRect().top - 300),
                        )
                        // Hovered once it stays put after the jump
                        await record.evaluate(async (element) => {
                            let last = NaN
                            for (let frame = 0; frame < 60; frame++) {
                                await new Promise((done) => requestAnimationFrame(() => done()))
                                const top = element.getBoundingClientRect().top
                                if (top === last) return
                                last = top
                            }
                        })
                        const rects = (locator) =>
                            locator.evaluate((element) =>
                                [...element.getClientRects()].map((rect) => ({
                                    left: rect.left,
                                    top: rect.top,
                                    right: rect.right,
                                    bottom: rect.bottom,
                                })),
                            )
                        const card = () =>
                            page.evaluate(() => {
                                const peek = document.querySelector(".peek-card")
                                return peek && !peek.hidden
                                    ? {
                                          title: peek.querySelector(".peek-title")?.textContent ?? "",
                                          left: peek.getBoundingClientRect().left,
                                          width: peek.getBoundingClientRect().width,
                                      }
                                    : null
                            })
                        const [badge] = await rects(level)
                        await page.mouse.move((badge.left + badge.right) / 2, (badge.top + badge.bottom) / 2, {
                            steps: 3,
                        })
                        await page.waitForSelector(".peek-card:not([hidden])", { timeout: 5000 }).catch(() => {})
                        if (!(await card())?.title.includes("Warn"))
                            report("hovering a level badge opens no card", route)
                        const lines = await rects(record)
                        const last = lines.at(-1)
                        // One move straight onto the record, so the check never depends on how long the pointer spends between the two
                        await page.mouse.move((last.left + last.right) / 2, (last.top + last.bottom) / 2)
                        const closed = !(await card())
                        await page
                            .waitForFunction(
                                () =>
                                    document
                                        .querySelector(".peek-card .peek-title")
                                        ?.textContent?.includes("sessionSnapshotIgnored"),
                                null,
                                { timeout: 1000 },
                            )
                            .catch(() => {})
                        const shown = await card()
                        if (!shown?.title.includes("sessionSnapshotIgnored"))
                            report("moving from a level badge to its record doesn't open the record's card", route)
                        else {
                            if (closed)
                                report("moving from a level badge to its record closes the card in between", route)
                            const viewWidth = await page.evaluate(() => document.documentElement.clientWidth)
                            const expected = Math.max(12, Math.min(last.left, viewWidth - 12 - shown.width))
                            if (Math.abs(shown.left - expected) > 2)
                                report(
                                    `a wrapped record's card starts at ${Math.round(shown.left)} px, not at its last line, ${Math.round(expected)} px`,
                                    route,
                                )
                        }
                    }
                } finally {
                    await context.close()
                }
            },
        },

        // Each change's commit tag takes a 44 px touch, on a phone and beside a wide column, and its touch area covers no other link
        ...[
            { width: 390, height: 844, touch: true },
            { width: 1440, height: 900 },
        ].map((screen) => ({
            priority: 120,
            run: async () => {
                const route = "/docs/changelog/"
                const { context, page } = await openPage(screen)
                try {
                    await page.goto(ctx.site.url + route, { waitUntil: "load" })
                    const problems = await page.evaluate(() => {
                        const found = []
                        const tags = [...document.querySelectorAll("a.change-commit")]
                        if (!tags.length) return ["no commit tags"]
                        const others = [...document.querySelectorAll("a[href], button, summary, input")].filter(
                            (element) =>
                                !element.matches(".change-commit") &&
                                element.checkVisibility({ visibilityProperty: true }),
                        )
                        const boxes = others.flatMap((element) =>
                            [...element.getClientRects()]
                                .filter((rect) => rect.width && rect.height)
                                .map((rect) => ({ element, rect })),
                        )
                        for (const tag of tags) {
                            const own = tag.getBoundingClientRect()
                            const layer = getComputedStyle(tag, "::after")
                            const reach = (value) => Math.max(0, -(Number.parseFloat(value) || 0))
                            const hit =
                                layer.content !== "none" && layer.position === "absolute"
                                    ? {
                                          left: own.left - reach(layer.left),
                                          right: own.right + reach(layer.right),
                                          top: own.top - reach(layer.top),
                                          bottom: own.bottom + reach(layer.bottom),
                                      }
                                    : { left: own.left, right: own.right, top: own.top, bottom: own.bottom }
                            if (hit.bottom - hit.top < 43.5 || hit.right - hit.left < 43.5)
                                found.push(
                                    `a commit tag takes a touch of ${Math.round(hit.right - hit.left)}x${Math.round(hit.bottom - hit.top)} px: ${tag.textContent.trim()}`,
                                )
                            const covered = boxes.find(
                                ({ rect }) =>
                                    Math.min(hit.right, rect.right) - Math.max(hit.left, rect.left) > 0.5 &&
                                    Math.min(hit.bottom, rect.bottom) - Math.max(hit.top, rect.top) > 0.5,
                            )
                            if (covered)
                                found.push(
                                    `a commit tag's touch area covers ${covered.element.textContent.trim().slice(0, 30)}: ${tag.textContent.trim()}`,
                                )
                        }
                        return found
                    })
                    for (const problem of problems.slice(0, 5))
                        report(`${problem} at ${screen.width}x${screen.height}`, route)
                } finally {
                    await context.close()
                }
            },
        })),

        // A link to a heading deep in a long page lands with the heading under the header, from another page and inside the page
        ...heavyRoutes.map((route) => ({
            priority: 125,
            run: async () => {
                const { context, page } = await openDocs({ width: 390, height: 844, touch: true, dpr: 3 })
                try {
                    await page.goto(ctx.site.url + route, { waitUntil: "load" })
                    await wait(page)
                    const ids = await page.evaluate(() =>
                        [...document.querySelectorAll(".docs-prose :is(h2, h3, h4)[id], .ref-row[id]")].map(
                            (heading) => heading.id,
                        ),
                    )
                    const id = ids[Math.floor(ids.length * 0.8)]
                    await page.evaluate((id) => (location.hash = id), id)
                    await wait(page)
                    const inside = await offset(page, id)
                    if (Math.abs(inside) > 2)
                        report(
                            `a link inside the page leaves its heading ${Math.round(inside)} px from where it lands on a phone: #${id}`,
                            route,
                        )
                    await page.goto(`${ctx.site.url}/docs/`, { waitUntil: "load" })
                    await page.goto(`${ctx.site.url}${route}#${id}`, { waitUntil: "load" })
                    await wait(page)
                    const arriving = await offset(page, id)
                    if (Math.abs(arriving) > 2)
                        report(
                            `a link from another page leaves its heading ${Math.round(arriving)} px from where it lands on a phone: #${id}`,
                            route,
                        )
                } finally {
                    await context.close()
                }
            },
        })),

        // The outline's smooth move in Motion, on a screen that shows the outline
        {
            priority: 125,
            run: async () => {
                const route = "/docs/changelog/"
                const { context, page } = await openDocs({ width: 1440, height: 900 }, "immersive")
                try {
                    await page.goto(ctx.site.url + route, { waitUntil: "load" })
                    await wait(page)
                    const ids = await page.evaluate(() =>
                        [...document.querySelectorAll("[data-outline-link]")].map((link) =>
                            decodeURIComponent(link.hash.slice(1)),
                        ),
                    )
                    const id = ids[Math.floor(ids.length * 0.8)]
                    const link = page.locator(`[data-outline-link][href="#${id}"]`)
                    if (!id || !(await link.isVisible()))
                        report("the changelog's outline shows no entry deep in the page to follow", route)
                    else {
                        await link.click()
                        await page.waitForFunction((id) => location.hash === `#${id}`, id, { timeout: 60000 })
                        await page.waitForFunction(() => !document.documentElement.style.scrollBehavior, null, {
                            timeout: 60000,
                        })
                        await rest(page)
                        const outlined = await offset(page, id)
                        if (Math.abs(outlined) > 2)
                            report(
                                `the outline's smooth move leaves its heading ${Math.round(outlined)} px from where it lands: #${id}`,
                                route,
                            )
                    }
                } finally {
                    await context.close()
                }
            },
        },

        // Back returns to the part of a long page the reader left, from another page, by the browser's own scroll restoration
        {
            priority: 125,
            run: async () => {
                const route = "/docs/changelog/"
                const { context, page } = await openDocs({ width: 390, height: 844, touch: true, dpr: 3 })
                try {
                    await page.goto(ctx.site.url + route, { waitUntil: "load" })
                    await settle(page)
                    await page.evaluate(() =>
                        scrollTo({ top: document.documentElement.scrollHeight * 0.6, behavior: "instant" }),
                    )
                    await frames(page)
                    const parts = ".docs-article :is(h2, h3, p, li)"
                    const left = await page.evaluate((parts) => {
                        const x = document.querySelector(".docs-prose").getBoundingClientRect().left + 40
                        for (let y = innerHeight / 2; y < innerHeight; y += 10) {
                            const part = document.elementFromPoint(x, y)?.closest(parts)
                            if (part)
                                return {
                                    index: [...document.querySelectorAll(parts)].indexOf(part),
                                    top: part.getBoundingClientRect().top,
                                }
                        }
                        return null
                    }, parts)
                    await page.goto(`${ctx.site.url}/docs/`, { waitUntil: "load" })
                    await page.goBack({ waitUntil: "load" })
                    await settle(page)
                    await frames(page)
                    const back =
                        left &&
                        (await page.evaluate(
                            ([parts, index]) => document.querySelectorAll(parts)[index]?.getBoundingClientRect().top,
                            [parts, left.index],
                        ))
                    if (!left) report("the Back check finds no paragraph in the middle of a phone's screen", route)
                    else if (!(Math.abs(back - left.top) <= 2))
                        report(
                            `Back returns a phone to the changelog with the part the reader left ${Math.round(back - left.top)} px from where it was`,
                            route,
                        )
                } finally {
                    await context.close()
                }
            },
        },

        // After an outline entry moved the page to a heading, Back returns to the exact place the reader was reading, and Forward to the
        // heading again, in Still and Motion, on a page opened at no heading. A script that took over the browser's scroll restoration
        // left Back at the heading, tens of thousands of pixels from the reader's place
        ...["still", "immersive"].map((mode) => ({
            priority: 125,
            run: async () => {
                const route = "/docs/changelog/"
                const where = mode === "still" ? "in Still" : "in Motion"
                const { context, page } = await openDocs({ width: 1440, height: 900 }, mode)
                try {
                    await page.goto(ctx.site.url + route, { waitUntil: "load" })
                    await settle(page)
                    const ids = await page.evaluate(() =>
                        [...document.querySelectorAll("[data-outline-link]")].map((link) =>
                            decodeURIComponent(link.hash.slice(1)),
                        ),
                    )
                    const id = ids[Math.floor(ids.length * 0.8)]
                    const link = page.locator(`[data-outline-link][href="#${id}"]`)
                    if (!id || !(await link.isVisible())) {
                        report(
                            `the same-page Back check finds no outline entry deep in the page to follow ${where}`,
                            route,
                        )
                        return
                    }
                    await page.evaluate(() =>
                        scrollTo({ top: Math.round(document.documentElement.scrollHeight * 0.3), behavior: "instant" }),
                    )
                    await rest(page)
                    // The reader's place is where the page stands as the entry is pressed. Reaching for an entry deep in the outline can
                    // move the page on its own in this tool
                    await page.evaluate(() =>
                        addEventListener("click", () => (window.pressedAt = scrollY), { capture: true, once: true }),
                    )
                    await link.click()
                    const reading = await page.evaluate(() => window.pressedAt)
                    await page.waitForFunction((id) => decodeURIComponent(location.hash.slice(1)) === id, id, {
                        timeout: 60000,
                    })
                    await page.waitForFunction(() => !document.documentElement.style.scrollBehavior, null, {
                        timeout: 60000,
                    })
                    const heading = await rest(page)
                    if (Math.abs(heading - reading) < 1000)
                        report(`the outline entry didn't move the page away from the reader's place ${where}`, route)
                    await page.goBack()
                    await page.waitForFunction(() => !location.hash, null, { timeout: 60000 })
                    const back = await rest(page)
                    if (Math.abs(back - reading) > 1)
                        report(
                            `Back after an outline entry leaves the page ${Math.round(back - reading)} px from the reader's place ${where}`,
                            route,
                        )
                    await page.goForward()
                    await page.waitForFunction((id) => decodeURIComponent(location.hash.slice(1)) === id, id, {
                        timeout: 60000,
                    })
                    const forward = await rest(page)
                    if (Math.abs(forward - heading) > 1)
                        report(
                            `Forward to an outline entry's heading leaves the page ${Math.round(forward - heading)} px from it ${where}`,
                            route,
                        )
                } finally {
                    await context.close()
                }
            },
        })),

        // On a phone the changelog and the largest reference page: the Docs menu answers before the page has arrived, and every heading
        // keeps its name for screen readers
        ...heavyRoutes.flatMap((route) => [
            // The menu's handler ran in a module, which waits for the whole page, so the drawn button ignored taps for most of a
            // second on a phone. A script placed right after the button presses it while the page is still being read
            {
                priority: 120,
                run: async () => {
                    const { context, page } = await openDocs({ width: 390, height: 844, touch: true, dpr: 3 })
                    try {
                        let placed = false
                        await page.route(`**${route}`, async (request) => {
                            const response = await request.fetch()
                            const html = await response.text()
                            const body = html.replace(
                                /(<button class="side-open"[^>]*>[\s\S]*?<\/button>)/,
                                (button) => {
                                    placed = true
                                    return `${button}<script>document.querySelector("button[data-side-open]").click(); window.pressedEarly = { open: document.querySelector("[data-side]").hasAttribute("data-open"), article: Boolean(document.querySelector(".docs-prose")) }</script>`
                                },
                            )
                            await request.fulfill({ response, body })
                        })
                        await page.goto(ctx.site.url + route, { waitUntil: "load" })
                        const early = await page.evaluate(() => ({
                            ...window.pressedEarly,
                            held: document.querySelector("main")?.inert,
                        }))
                        if (!placed || early.article)
                            report("the early press check can't press the Docs menu before the article arrives", route)
                        else if (!early.open)
                            report("the Docs menu doesn't open when pressed before the page has arrived", route)
                        else if (!early.held)
                            report(
                                "the Docs menu opened before the page arrived leaves the page behind it in reach",
                                route,
                            )
                    } finally {
                        await context.close()
                    }
                },
            },
            {
                priority: 125,
                run: async () => {
                    const { context, page } = await openDocs({ width: 390, height: 844, touch: true, dpr: 3 })
                    try {
                        await page.goto(ctx.site.url + route, { waitUntil: "load" })
                        await settle(page)
                        // Screen readers move through a page by its headings, and Chromium gives no name to a heading whose layout it skipped
                        const cdp = await context.newCDPSession(page)
                        const { nodes } = await cdp.send("Accessibility.getFullAXTree")
                        const named = nodes.filter(
                            (node) => node.role?.value === "heading" && !node.ignored && node.name?.value?.trim(),
                        ).length
                        const headings = await page.evaluate(
                            () =>
                                [...document.querySelectorAll("h1, h2, h3, h4, h5, h6")].filter((heading) =>
                                    heading.checkVisibility(),
                                ).length,
                        )
                        if (named < headings)
                            report(
                                `${headings - named} of ${headings} headings have no name for screen readers on a phone`,
                                route,
                            )
                    } finally {
                        await context.close()
                    }
                },
            },
        ]),

        // A pointer that only passes over a mark opens no card, also just after another card closed. Time is the page's fake clock, so
        // the sweep moves at one pixel a millisecond however busy the machine is
        {
            priority: 120,
            run: async () => {
                const route = "/docs/commands/"
                const loadLimit = 60_000
                const start = Date.UTC(2026, 0, 1)
                const { context, page } = await openPage({ width: 1440, height: 900 })
                try {
                    await page.clock.install({ time: start })
                    await page.goto(ctx.site.url + route, { waitUntil: "load", timeout: loadLimit })
                    await page.clock.pauseAt(start + 2 * loadLimit)
                    const marks = await page.evaluate(() => {
                        const visible = [...document.querySelectorAll(".docs-prose a.peek")].filter((mark) => {
                            const rect = mark.getClientRects()[0]
                            return (
                                rect &&
                                mark.getClientRects().length === 1 &&
                                rect.top > 120 &&
                                rect.bottom < innerHeight - 40 &&
                                rect.width > 30
                            )
                        })
                        const first = visible[0]
                        const second = visible.find(
                            (mark) => mark.getBoundingClientRect().top > first.getBoundingClientRect().bottom + 40,
                        )
                        const rect = (mark) => {
                            const { left, top, right, bottom } = mark.getBoundingClientRect()
                            return { left, top, right, bottom }
                        }
                        return first && second ? { first: rect(first), second: rect(second) } : null
                    })
                    if (!marks) report("no two marks on one screen to sweep across", route)
                    else {
                        await page.evaluate(() => {
                            window.peeksShown = 0
                            const watch = new MutationObserver(() => {
                                const peek = document.querySelector(".peek-card")
                                if (peek && !peek.hidden) window.peeksShown++
                            })
                            watch.observe(document.body, {
                                subtree: true,
                                childList: true,
                                attributes: true,
                                attributeFilter: ["hidden"],
                            })
                        })
                        const { first, second } = marks
                        await page.mouse.move((first.left + first.right) / 2, (first.top + first.bottom) / 2)
                        await page.clock.runFor(400)
                        // The index arrives over the network, which the fake clock doesn't hold, so this waits on the real clock for it
                        let opened = false
                        for (let tries = 0; tries < 100 && !opened; tries++) {
                            opened = await page.evaluate(() => window.peeksShown > 0)
                            if (!opened) await new Promise((done) => setTimeout(done, 50))
                        }
                        if (!opened) report("resting on a mark opens no card", route)
                        await page.mouse.move(first.left - 60, first.bottom + 30)
                        await page.clock.runFor(200)
                        const closed = await page.evaluate(() => document.querySelector(".peek-card")?.hidden !== false)
                        if (!closed) report("a card stays open after the pointer left its mark", route)
                        const before = await page.evaluate(() => window.peeksShown)
                        const y = (second.top + second.bottom) / 2
                        for (let x = second.left - 40; x <= second.right + 40; x += 8) {
                            await page.mouse.move(x, y)
                            await page.clock.runFor(8)
                        }
                        await page.mouse.move(second.right + 40, second.bottom + 60)
                        await page.clock.runFor(600)
                        if ((await page.evaluate(() => window.peeksShown)) > before)
                            report("passing over a mark soon after a card closed opens its card", route)
                    }
                } finally {
                    await context.close()
                }
            },
        },

        // Reading the Effect API, a name leads to the Effect API
        {
            priority: 120,
            run: async () => {
                const { context, page } = await openPage(wide)
                try {
                    for (const route of ["/docs/effect-first-bot/", "/docs/api/effect/client-and-lifecycle/"]) {
                        await page.goto(ctx.site.url + route, { waitUntil: "load" })
                        const links = await page.evaluate(() =>
                            [...document.querySelectorAll("a.peek-api")]
                                .filter((link) => link.textContent.trim() === "runBot")
                                .map((link) => link.getAttribute("href")),
                        )
                        if (!links.length) report("no link to runBot to check", route)
                        for (const link of links)
                            if (!link.startsWith("/docs/api/effect/")) report(`runBot links to ${link}`, route)
                    }

                    // The Effect methods on Find a Method by Task name the Effect API too, wherever the Effect pages have the name
                    await page.goto(`${ctx.site.url}/docs/api/tasks/`, { waitUntil: "load" })
                    const crossing = await page.evaluate(() => {
                        const effect = [...document.querySelectorAll(".ref-group")].find(
                            (group) => group.querySelector("h2")?.id === "effect",
                        )
                        return (
                            effect &&
                            [...effect.querySelectorAll("dd a[href^='/docs/api/js-ts/']")].map((link) =>
                                link.getAttribute("href"),
                            )
                        )
                    })
                    if (!crossing) report("Find a Method by Task has no Effect section to check", "/docs/api/tasks/")
                    const effectPages = new Map()
                    for (const link of new Set(crossing ?? [])) {
                        const [path, anchor] = link.replace("/docs/api/js-ts/", "/docs/api/effect/").split("#")
                        if (!effectPages.has(path))
                            effectPages.set(
                                path,
                                await page.request
                                    .get(ctx.site.url + path)
                                    .then((response) => (response.ok() ? response.text() : "")),
                            )
                        // A name the Effect page only lists, as declared in the JavaScript API and documented there, rightly leads there
                        const target =
                            anchor && new RegExp(`<[^>]*\\sid="${anchor}"[^>]*>`).exec(effectPages.get(path))?.[0]
                        if (target && !target.includes("ref-row"))
                            report(`an Effect method's summary links to ${link}`, "/docs/api/tasks/")
                    }

                    // A default value reads as a sentence, and a nested option shows its own
                    await page.goto(`${ctx.site.url}/docs/api/js-ts/options/`, { waitUntil: "load" })
                    const defaults = await page.evaluate(() => {
                        const notes = [...document.querySelectorAll(".ref-note")].filter((note) =>
                            note.textContent.trim().startsWith("Default"),
                        )
                        return {
                            nested: notes
                                .filter((note) => note.closest(".ref-nested"))
                                .map((note) => note.textContent.replace(/\s+/g, " ").trim()),
                            empty: notes.filter((note) => note.textContent.trim() === "Default").length,
                            framed: notes.filter(
                                (note) =>
                                    note.nextElementSibling?.matches("figure, .code-frame") ||
                                    note.querySelector("figure"),
                            ).length,
                        }
                    })
                    // The startup deadline's default as the SDK documents it, read from the reference model, since it follows Fluxer's own timing
                    const findStartup = (node) => {
                        if (!node || typeof node !== "object") return undefined
                        if (node.name === "startupTimeoutMs" && typeof node.doc?.defaultValue === "string")
                            return node.doc.defaultValue
                        for (const value of Object.values(node)) {
                            const found = findStartup(value)
                            if (found) return found
                        }
                        return undefined
                    }
                    const startupDefault = findStartup(
                        JSON.parse(await readFile("content/reference/model.json", "utf8")),
                    )
                        ?.replace(/```\w*/g, "")
                        .trim()
                    if (!startupDefault)
                        report(
                            "the reference model gives the startup deadline no default to check",
                            "/docs/api/js-ts/options/",
                        )
                    else if (!defaults.nested.includes(`Default ${startupDefault}`))
                        report(
                            `the nested startup option shows no default of ${startupDefault}`,
                            "/docs/api/js-ts/options/",
                        )
                    if (defaults.empty)
                        report(`${defaults.empty} defaults show the word with no value`, "/docs/api/js-ts/options/")
                    if (defaults.framed)
                        report(`${defaults.framed} defaults sit in a code frame`, "/docs/api/js-ts/options/")

                    // The page tells a reader to search for a code's first part, so every family's first part has to be there
                    await page.goto(`${ctx.site.url}/docs/codes/`, { waitUntil: "load" })
                    const shown = await page.evaluate(() => document.querySelector(".ref").textContent)
                    const codes = JSON.parse(await readFile("content/reference/codes.json", "utf8"))
                    for (const { code } of [...codes.errors, ...codes.logs])
                        if (!shown.includes(code.split(".")[0]))
                            report(`the first part of ${code} isn't on the page`, "/docs/codes/")

                    // A guide read on its own says which version it describes
                    const guide = await page.request
                        .get(`${ctx.site.url}/docs/quick-start.md`)
                        .then((response) => response.text())
                    if (!/^.*version \d+\.\d+\.\d+.*$/m.test(guide.split("\n").slice(0, 6).join("\n")))
                        report("a copied guide doesn't name its SDK version", "/docs/quick-start.md")
                } finally {
                    await context.close()
                }
            },
        },

        // The open phone menu keeps keyboard focus inside it, keeps search working, and gives the page back when it ends
        {
            priority: 125,
            run: async () => {
                const { context, page } = await openPage({ width: 390, height: 844 })
                try {
                    await page.goto(`${ctx.site.url}/docs/quick-start/`, { waitUntil: "load" })
                    const held = () =>
                        page.evaluate(
                            () =>
                                [...document.querySelectorAll("body > *, body > * > *")].filter(
                                    (element) =>
                                        element.hasAttribute("inert") && !element.closest("[aria-hidden=true]"),
                                ).length,
                        )
                    const before = await held()
                    await page.click("[data-side-open]")
                    await page.waitForSelector("[data-side][data-open]")
                    // Record the first focused element inside [data-side] and stop once Tab completes one full cycle back to it
                    await page.evaluate(() => {
                        const active = document.activeElement
                        const first =
                            active && active !== document.body && active.closest("[data-side]") ? active : null
                        window.__sideTrapFirst = first
                        window.__sideTrapVisited = new Set(first ? [first] : [])
                    })
                    for (let press = 0; press < 80; press += 1) {
                        await page.keyboard.press("Tab")
                        const step = await page.evaluate(() => {
                            const active = document.activeElement
                            if (active && active !== document.body && !active.closest("[data-side]")) {
                                return { escaped: active.className?.toString() || active.tagName, cycled: false }
                            }
                            if (active && active !== document.body && active.closest("[data-side]")) {
                                if (!window.__sideTrapFirst) {
                                    window.__sideTrapFirst = active
                                    window.__sideTrapVisited.add(active)
                                } else if (active === window.__sideTrapFirst && window.__sideTrapVisited.size > 1) {
                                    return { escaped: "", cycled: true }
                                } else {
                                    window.__sideTrapVisited.add(active)
                                }
                            }
                            return { escaped: "", cycled: false }
                        })
                        if (step.escaped) {
                            report(
                                `keyboard focus leaves the open phone menu for ${step.escaped}`,
                                "/docs/quick-start/",
                            )
                            break
                        }
                        if (step.cycled) break
                    }
                    await page.evaluate(() => {
                        delete window.__sideTrapFirst
                        delete window.__sideTrapVisited
                    })
                    await page.click(".docs-side .search-open")
                    await page.fill(".search-dialog input", "Snowflake")
                    if (
                        !(await page.waitForSelector(".search-results a", { timeout: 30000 }).then(
                            () => true,
                            () => false,
                        ))
                    )
                        report("search doesn't work from the open phone menu", "/docs/quick-start/")
                    // Escape in the search box leaves search only, and the menu stays open behind it
                    await page.press(".search-dialog input", "Escape")
                    await page.waitForFunction(() => !document.querySelector("dialog[open]"))
                    if (
                        !(await page.evaluate(
                            () =>
                                Boolean(document.querySelector("[data-side][data-open]")) &&
                                document.activeElement?.matches(".docs-side .search-open"),
                        ))
                    ) {
                        report("Escape in search also closes the phone menu", "/docs/quick-start/")
                        if (!(await page.$("[data-side][data-open]"))) await page.click("[data-side-open]")
                    }
                    await page.click(".docs-side .search-open")
                    await page.click(".search-close")
                    await page.waitForFunction(() => !document.querySelector("dialog[open]"))
                    await page.keyboard.press("Escape")
                    await page.waitForFunction(() => !document.querySelector("[data-side][data-open]"))
                    if (!(await page.evaluate(() => document.activeElement?.matches("[data-side-open]"))))
                        report("closing the phone menu doesn't return focus to its button", "/docs/quick-start/")
                    if ((await held()) !== before)
                        report("closing the phone menu leaves the page out of reach", "/docs/quick-start/")

                    // Above the open sheet the page recedes: Its header controls and text barely differ from a page with nothing on it. The
                    // strip is pictured once with the page and once with the page hidden, after the sheet has come to rest
                    await page.click("[data-side-open]")
                    await page.waitForSelector("[data-side][data-open]")
                    await page.waitForFunction(() =>
                        [".docs-side", ".side-scrim"].every(
                            (selector) => document.querySelector(selector).getAnimations().length === 0,
                        ),
                    )
                    {
                        const sharp = await getSharp()
                        const top = await page.evaluate(() =>
                            Math.floor(document.querySelector(".docs-side").getBoundingClientRect().top),
                        )
                        // The sheet rises from the dock, so what it holds is within a thumb's reach, and leaves a strip to tap it away
                        if (top < 44 || top > 844 / 2)
                            report(`the phone menu's sheet starts ${top} px down the screen`, "/docs/quick-start/")
                        const strip = () =>
                            page
                                .screenshot({ clip: { x: 0, y: 0, width: 390, height: Math.max(1, top - 1) } })
                                .then((png) => sharp(png).removeAlpha().raw().toBuffer())
                        const withPage = await strip()
                        const hide = await page.addStyleTag({
                            content: ".site-header, .docs-main, .docs-object, .docs-night { visibility: hidden !important }",
                        })
                        await frames(page)
                        const without = await strip()
                        await hide.evaluate((style) => style.remove())
                        let clear = 0
                        for (let at = 0; at < withPage.length; at += 3)
                            if (
                                Math.max(
                                    ...[0, 1, 2].map((channel) =>
                                        Math.abs(withPage[at + channel] - without[at + channel]),
                                    ),
                                ) > 24
                            )
                                clear++
                        if (clear > 0)
                            report(
                                `the page above the open phone menu shows clearly (${clear} pixels)`,
                                "/docs/quick-start/",
                            )
                    }

                    // A tap above the sheet closes it
                    await page.mouse.click(195, 20)
                    if (
                        !(await page
                            .waitForFunction(() => !document.querySelector("[data-side][data-open]"), null, {
                                timeout: 5000,
                            })
                            .then(
                                () => true,
                                () => false,
                            ))
                    )
                        report("a tap above the phone menu doesn't close it", "/docs/quick-start/")
                    if ((await held()) !== before)
                        report("a tap above the phone menu leaves the page out of reach", "/docs/quick-start/")

                    // A window that grows past the sheet's width ends it
                    await page.click("[data-side-open]")
                    await page.waitForSelector("[data-side][data-open]")
                    await page.setViewportSize({ width: 1366, height: 768 })
                    if (
                        !(await page
                            .waitForFunction(() => !document.querySelector("[data-side][data-open]"), null, {
                                timeout: 5000,
                            })
                            .then(
                                () => true,
                                () => false,
                            ))
                    )
                        report("a window that grows keeps the phone menu open", "/docs/quick-start/")
                    if ((await held()) !== before)
                        report("a window that grows leaves the page out of reach", "/docs/quick-start/")
                } finally {
                    await context.close()
                }
            },
        },
    ]
}

export function registerDocsPart(ctx) {
    const { inParallel, part } = ctx

    part("docs", ["/docs/"], async () => {
        const wide = { width: 1366, height: 768 }
        const helpers = createDocsHelpers(ctx)
        let sharpPromise
        const getSharp = () => (sharpPromise ??= import("sharp").then((module) => module.default))
        const tasks = [
            ...docsPinAndEndpointTasks(ctx, helpers.openPage, wide),
            ...docsSearchTasks(ctx, helpers.openPage, helpers.openSearch, wide),
            ...docsNavigationAndReferenceTasks(ctx, helpers, wide, getSharp),
            ...docsRoomTasks(ctx, helpers, wide),
        ].sort((a, b) => b.priority - a.priority)
        await inParallel(
            tasks,
            (task) => task.run(),
            (task) => task.priority,
        )
    })
}
