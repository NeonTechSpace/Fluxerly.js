import { chunkScreens, screenPixelArea } from "./runtime.mjs"

// The scenes: What data-act promises on every page that has one. A reader who scrolls through sees every title and link
// uncovered and inside the screen, nothing jumps while they read, each act runs exactly where its size allows it, and the
// Still mode gives the plain page back

// Runs in the page before its own code. Shifts caused by a press count for nobody
export function watchShifts() {
    window.shifts = []
    new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
            if (entry.hadRecentInput || entry.value < 0.001) continue
            const source = entry.sources?.[0]?.node
            const element = source?.nodeType === 1 ? source : source?.parentElement
            const box = entry.sources?.[0]?.previousRect
            // An element that is gone by now leaves only its place
            const place = box ? `something gone, ${Math.round(box.width)}x${Math.round(box.height)} at ${Math.round(box.left)},${Math.round(box.top + scrollY)}` : "unknown"
            window.shifts.push({ value: entry.value, by: element ? `${element.tagName.toLowerCase()}.${String(element.className?.baseVal ?? element.className).split(" ")[0]}` : place })
        }
    }).observe({ type: "layout-shift", buffered: true })
}

// Runs in the page: Titles and links of the main content that stand whole on the screen but that something else covers, and
// anything that makes the page scroll sideways
export function auditScene() {
    const problems = []
    const width = document.documentElement.clientWidth
    if (document.documentElement.scrollWidth > width + 1) problems.push("the page scrolls sideways")
    const seenAs = (element) => {
        let opacity = 1
        for (let node = element; node && node !== document.body; node = node.parentElement) {
            const style = getComputedStyle(node)
            if (style.visibility === "hidden") return 0
            opacity *= Number(style.opacity)
        }
        return opacity
    }
    // In a stack each card holds still while the next one slides over it, so a later card of the same stack may cover an earlier
    const cardsOf = (element) => {
        const cards = []
        for (let node = element; node && node !== document.body; node = node.parentElement) if (getComputedStyle(node).position === "sticky") cards.push(node)
        return cards
    }
    const nextCard = (element, hit) => {
        const over = cardsOf(hit)
        return cardsOf(element).some((under) =>
            over.some((card) => card.parentElement === under.parentElement && Boolean(under.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING)),
        )
    }
    for (const element of document.querySelectorAll("main :is(h1, h2, h3, a.way-on, a.go-link, .cmd-chip)")) {
        const box = element.getBoundingClientRect()
        if (box.width < 2 || box.top < 90 || box.bottom > innerHeight - 4 || box.left < 0 || box.right > width) continue
        // A closed answer keeps its links out of view, and a title that steps back for the next one may be covered
        if (!element.checkVisibility() || seenAs(element) < 0.6) continue
        const range = document.createRange()
        range.selectNodeContents(element)
        const line = [...range.getClientRects()].find((rect) => rect.width > 8)
        if (!line) continue
        const hit = document.elementFromPoint(line.left + Math.min(line.width / 2, 40), line.top + line.height / 2)
        if (hit && !element.contains(hit) && !hit.contains(element) && !nextCard(element, hit)) {
            const by = String(hit.className?.baseVal ?? hit.className).split(" ")[0] || hit.tagName.toLowerCase()
            problems.push(`"${element.textContent.trim().slice(0, 40)}" is covered by ${by}`)
        }
    }
    return problems
}

// Runs in the page: Each act that should or should not run at this size
export function auditActs(still) {
    return [...document.querySelectorAll("[data-act]")].flatMap((element) => {
        const allowed = !still && (!element.dataset.actMedia || matchMedia(element.dataset.actMedia).matches)
        const live = element.dataset.actLive !== undefined
        if (allowed === live) return []
        return [`the ${element.dataset.act} act ${live ? "runs where it shouldn't" : "didn't start"}`]
    })
}

export function registerScenesPart(ctx) {
    const { sizes, covers, report, inParallel, part, openPage, quick } = ctx
    const pages = ["/", "/commands/", "/results/", "/effect/", "/logs/", "/testing/", "/production/", "/data/", "/raw/", "/cli/", "/first-reply/"]

    const settle = (page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))

    async function walkPage(page, name) {
        const { end, step } = await page.evaluate(() => ({ end: document.documentElement.scrollHeight - innerHeight, step: Math.max(180, innerHeight * 0.6) }))
        for (let y = 0; y <= end + step; y += step) {
            await page.evaluate((top) => window.scrollTo({ top, behavior: "instant" }), Math.min(y, end))
            await settle(page)
            // The scenes follow the scroll with a short delay, so the picture is judged once it has caught up
            await page.waitForTimeout(quick ? 260 : 110)
            for (const problem of await page.evaluate(auditScene)) report(problem, name)
        }
    }

    // The room of six parts on the homepage: Every name brings its whole part into view, by pointer and by keyboard
    async function walkRoom(page, name) {
        const held = await page.evaluate(() => document.querySelector('[data-act="gallery"]')?.dataset.actLive !== undefined)
        if (!held) return
        const whole = (index) =>
            page.waitForFunction(
                (at) => {
                    const words = document.querySelectorAll("[data-part]")[at].querySelector(".words").getBoundingClientRect()
                    return words.left >= 0 && words.right <= innerWidth + 1 && words.top >= 60 && words.bottom <= innerHeight - 60
                },
                index,
                { timeout: 4000 },
            )
        for (const index of [0, 3, 5]) {
            await page.evaluate((at) => document.querySelectorAll("[data-place]")[at].click(), index)
            await whole(index).catch(() => report(`part ${index + 1} of the room doesn't fit the screen`, name))
        }
        await page.evaluate(() => document.querySelectorAll("[data-part]")[1].querySelector("a.way-on").focus())
        await whole(1).catch(() => report("a link reached by keyboard stays outside the room", name))
    }

    part("scenes", pages, async (list) => {
        const jobs = list.filter(covers).flatMap((route, routeIndex) => {
            // The homepage on every screen. The feature pages share their code, so each takes every fourth screen, another set each
            const screens = route === "/" || quick ? sizes : sizes.filter((_, index) => index % 4 === routeIndex % 4)
            return chunkScreens(screens, 3).map((chunk) => ({ route, chunk, area: chunk.reduce((sum, screen) => sum + screenPixelArea(screen), 0) }))
        })
        jobs.sort((a, b) => b.area - a.area)
        await inParallel(jobs, async ({ route, chunk }) => {
            for (const screen of chunk) {
                const name = `${route} ${screen.name}`
                const { context, page } = await openPage(screen, "immersive", { webgl: false })
                try {
                    await page.addInitScript(watchShifts)
                    await page.goto(ctx.site.url + route, { waitUntil: "load" })
                    await page.evaluate(() => document.fonts.ready.then(() => {}))
                    await page.waitForTimeout(400)
                    await walkPage(page, name)
                    for (const problem of await page.evaluate(() => {
                        const total = window.shifts.reduce((sum, shift) => sum + shift.value, 0)
                        return total > 0.02 ? [`the page shifts by ${total.toFixed(3)}, most at ${window.shifts.sort((a, b) => b.value - a.value)[0].by}`] : []
                    }))
                        report(problem, name)
                    // The walk ends at the footer, where the conductor sees every reader off
                    const seenOff = await page.evaluate(() => document.querySelector(".sea-floor .ending")?.getBoundingClientRect().height ?? 0)
                    if (seenOff < 100) report("the footer ends without its conductor", name)
                    for (const problem of await page.evaluate(auditActs, false)) report(problem, name)
                    if (route === "/") await walkRoom(page, name)

                    await page.evaluate(() => document.querySelector("[data-motion-control]").click())
                    await settle(page)
                    for (const problem of await page.evaluate(auditActs, true)) report(`${problem} in Still`, name)
                    const left = await page.evaluate(() =>
                        [...document.querySelectorAll("[data-act], [data-act] *")]
                            .filter((element) => element instanceof HTMLElement && (element.style.transform || element.style.opacity || element.style.visibility))
                            .map((element) => String(element.className).split(" ")[0] || element.tagName.toLowerCase())
                            .slice(0, 3),
                    )
                    if (left.length > 0) report(`Still leaves ${left.join(", ")} where an act moved it`, name)
                } finally {
                    await context.close()
                }
            }
        })
    })
}
