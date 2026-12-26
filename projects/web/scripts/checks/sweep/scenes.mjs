import { chunkScreens, paintCovers, paintedRows, screenPixelArea, wordLines } from "./runtime.mjs"

// The scenes: What data-act promises on every page that has one. A reader who scrolls through sees every title and link
// uncovered and inside the screen, nothing jumps while they read, each act runs exactly where its size allows it, and the
// Still mode gives the plain page back

// Runs in the page before its own code. Shifts caused by a press count for nobody
export function watchShifts() {
    window.shifts = []
    new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
            if (entry.hadRecentInput || entry.value < 0.001) continue
            const moved = (entry.sources ?? []).map(({ node }) => (node?.nodeType === 1 ? node : node?.parentElement))
            // The lines of NeonFlux's chat move up for each new one. Anything that moves outside of it still counts
            if (moved.length > 0 && moved.every((element) => element?.closest("#neonflux .log"))) continue
            const element = moved[0]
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

    // No painted picture lies over words, at any place the reader may stop. Every picture on the page counts, whatever draws or
    // moves it, since the one kind nobody thought to name here is the one that ends up on a title. What jumps from one place to
    // another says so while it is on its way
    const words = []
    const walker = document.createTreeWalker(document.querySelector("main"), NodeFilter.SHOW_ELEMENT, (node) => {
        // What a demo's picture says is hidden from screen readers, yet everyone else reads it
        if (node.matches(".sr-only, script, style, svg") || (node.matches("[aria-hidden=true]") && !node.closest(".stage"))) return NodeFilter.FILTER_REJECT
        return [...node.childNodes].some((child) => child.nodeType === 3 && child.data.trim()) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP
    })
    // Code that is scrolled away inside its own window is on the page but not to be seen
    const windows = new Map()
    const windowOf = (element) => {
        if (!element || element === document.body) return { left: 0, top: 0, right: width, bottom: innerHeight }
        if (windows.has(element)) return windows.get(element)
        let box = windowOf(element.parentElement)
        if (getComputedStyle(element).overflowY !== "visible") {
            const own = element.getBoundingClientRect()
            box = { left: Math.max(box.left, own.left), top: Math.max(box.top, own.top), right: Math.min(box.right, own.right), bottom: Math.min(box.bottom, own.bottom) }
        }
        windows.set(element, box)
        return box
    }
    while (walker.nextNode()) {
        const element = walker.currentNode
        const box = element.getBoundingClientRect()
        if (box.bottom < 0 || box.top > innerHeight || box.width === 0 || !element.checkVisibility() || seenAs(element) < 0.3) continue
        const pane = windowOf(element)
        for (const line of window.__wordLines(element)) {
            const [left, top] = [Math.max(line.left, pane.left), Math.max(line.top, pane.top)]
            const seen = new DOMRect(left, top, Math.min(line.right, pane.right) - left, Math.min(line.bottom, pane.bottom) - top)
            if (seen.width > 2 && seen.height > 2) words.push({ element, line: seen })
        }
    }
    const full = Array.from({ length: 8 }, () => [0, 1])
    // Only a word that is set onto its picture on purpose may lie there, such as the sign on the radio
    const setOnto = (element, holder) => {
        if (!holder.contains(element)) return false
        for (let node = element; node !== holder; node = node.parentElement) if (getComputedStyle(node).position === "absolute") return true
        return false
    }
    const painted = [...document.querySelectorAll('main img[src*="/art/icons/"]:not(.part, .part-shadow, .pg-object-parts *), main [data-engine] .loco')]
    for (const picture of painted) {
        let box = picture.getBoundingClientRect()
        // The engine turns with the line and has round corners, so the square around it says too much
        if (picture.matches(".loco")) {
            const half = Math.min(box.width, box.height) * 0.36
            box = new DOMRect(box.left + box.width / 2 - half, box.top + box.height / 2 - half, half * 2, half * 2)
        }
        if (box.width < 16 || box.bottom < 0 || box.top > innerHeight || picture.closest("[data-passing]")) continue
        // A picture whose parts have taken over is hidden itself, but still lies exactly where they are
        const figure = picture.closest("figure[data-live], .pg-object[data-live]")
        if (seenAs(figure ?? picture) < 0.3) continue
        const name = picture.getAttribute("src")?.split("/").at(-1).replace(/-\d+\.\w+$/, "")
        const rows = (name && window.__paintedRows[name]) ?? full
        const hit = words.find(({ element, line }) => !figure?.contains(element) && !setOnto(element, (picture.closest("picture") ?? picture).parentElement) && !nextCard(element, picture) && !nextCard(picture, element) && window.__paintCovers(rows, box, line, 5))
        if (hit) problems.push(`${name ?? "the train"} lies over "${hit.element.textContent.trim().slice(0, 40)}" at ${Math.round(scrollY)} px`)
    }
    return problems
}

// Runs in the page at its end: Every place the coins of the sea floor rise through, set one after another instead of waited for.
// None of them may cross words
export function auditCoins() {
    const lines = []
    for (const element of document.querySelectorAll("main *, .site-footer *")) {
        if (element.closest(".abyss, .sr-only, svg, script, style") || ![...element.childNodes].some((child) => child.nodeType === 3 && child.data.trim()) || !element.checkVisibility({ opacityProperty: true })) continue
        for (const line of window.__wordLines(element)) if (line.width > 2 && line.bottom > 0) lines.push({ element, line })
    }
    const problems = []
    const top = document.querySelector(".abyss")?.getBoundingClientRect().top
    for (const coin of document.querySelectorAll(".abyss .bubble")) {
        const rise = coin.checkVisibility() ? coin.getAnimations()[0] : undefined
        if (!rise) continue
        const { delay, duration } = rise.effect.getTiming()
        rise.pause()
        for (let share = 0; share < 1; share += 0.04) {
            rise.currentTime = delay + (Math.ceil(-delay / duration) + 1 + share) * duration
            if (Number(getComputedStyle(coin).opacity) < 0.06) continue
            const box = coin.getBoundingClientRect()
            // The square around a turning coin says too much
            const reach = coin.offsetWidth / 2 - 3
            const [x, y] = [box.left + box.width / 2, box.top + box.height / 2]
            const hit = lines.find(({ line }) => x + reach > line.left && x - reach < line.right && y + reach > line.top && Math.max(y - reach, top) < line.bottom)
            if (!hit) continue
            problems.push(`a rising coin crosses "${hit.element.textContent.trim().slice(0, 40)}"`)
            break
        }
        rise.play()
    }
    return [...new Set(problems)]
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
    const pages = ["/", "/commands/", "/results/", "/effect/", "/logs/", "/testing/", "/production/", "/data/", "/raw/", "/cli/", "/first-reply/", "/playground/"]

    const settle = (page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))

    async function walkPage(page, name) {
        const { end, step } = await page.evaluate(() => ({ end: document.documentElement.scrollHeight - innerHeight, step: Math.max(180, innerHeight * 0.46) }))
        for (let y = 0; y <= end + step; y += step) {
            await page.evaluate((top) => window.scrollTo({ top, behavior: "instant" }), Math.min(y, end))
            await settle(page)
            // The scenes follow the scroll with a short delay, so the picture is judged once it has caught up
            await page.waitForTimeout(quick ? 260 : 110)
            for (const problem of await page.evaluate(auditScene)) report(problem, name)
        }
    }

    part("scenes", pages, async (list) => {
        const rows = await paintedRows()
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
                    await page.addInitScript({ content: `window.__paintedRows = ${JSON.stringify(rows)}; window.__paintCovers = ${paintCovers.toString()}; window.__wordLines = ${wordLines.toString()}` })
                    await page.addInitScript(watchShifts)
                    await page.goto(ctx.site.url + route, { waitUntil: "load" })
                    await page.evaluate(() => document.fonts.ready.then(() => {}))
                    await page.waitForTimeout(400)
                    // The page starts looking for acts in its first quiet moment, see whenSettled in src/lib/motion/acts.ts. On a busy
                    // machine the walk would be past some of them by then. Quiet moments are given out in order, so this one comes after
                    await page.evaluate(() => new Promise((done) => requestIdleCallback(() => done(), { timeout: 5000 })))
                    await walkPage(page, name)
                    for (const problem of await page.evaluate(() => {
                        const total = window.shifts.reduce((sum, shift) => sum + shift.value, 0)
                        return total > 0.02 ? [`the page shifts by ${total.toFixed(3)}, most at ${window.shifts.sort((a, b) => b.value - a.value)[0].by}`] : []
                    }))
                        report(problem, name)
                    // The walk ends at the footer, where the conductor sees every reader off
                    const seenOff = await page.evaluate(() => document.querySelector(".sea-floor .ending")?.getBoundingClientRect().height ?? 0)
                    if (seenOff < 100) report("the footer ends without its conductor", name)
                    await page.evaluate(() => document.querySelector(".abyss").scrollIntoView({ block: "end", behavior: "instant" }))
                    await page.waitForFunction(() => document.querySelector(".abyss")?.dataset.on !== undefined, undefined, { timeout: 5000 }).catch(() => report("the coins of the sea floor never rise", name))
                    for (const problem of await page.evaluate(auditCoins)) report(problem, name)
                    for (const problem of await page.evaluate(auditActs, false)) report(problem, name)

                    await page.evaluate(() => document.querySelector(".motion").click())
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
