import { skyIconsKey } from "../lib.mjs"
import { chunkScreens, frames, paintCovers, paintedRows, screenPixelArea, watchLine, wordLines } from "./runtime.mjs"

// Hides decorative backdrop layers and removes software blur passes so SwiftShader compositing never drags frame rate down.
// Keeps layout, scroll-following, signal line, stations, beads and figure.companion animations completely intact
const scrollBackdropCss =
    ".ocean-water,.field,.near,.far,.panel-light{display:none!important}.thread-glow{filter:none!important}.bead{box-shadow:none!important}*{backdrop-filter:none!important}.home-waves,.motion-strip{animation-play-state:paused!important}"
// In questions, also pauses companion sway/float animations and decorative ripple (without changing layout boxes or height glides)
const questionsBackdropCss = `${scrollBackdropCss}.companion,.companion *{animation-play-state:paused!important}.companion img{filter:none!important}.item[open] summary::after{animation:none!important}`

export function registerHomeParts(ctx) {
    const { quick, sizes, covers, report, lane, inParallel, part, newContext, openPage } = ctx

    part("water", ["/docs/commands/"], async () => {
        // Hold bubbles at the most overlap with the article or navigation and compare pixels with them hidden.
        // A mask may keep a bubble invisible even when its box crosses the header
        let sharpPromise
        const getSharp = () => (sharpPromise ??= import("sharp").then((module) => module.default))
        // Smaller chunks spread the widest screens across more lanes
        const chunks = chunkScreens(sizes, 5)
        await Promise.all([
            inParallel(chunks, async (chunk) => {
                const sharp = await getSharp()
                const { context, page } = await openPage(chunk[0], "immersive", { webgl: false })
                try {
                    await page.goto(`${ctx.site.url}/docs/commands/`, { waitUntil: "load" })
                    await page.evaluate(() => document.fonts.ready.then(() => {}))
                    let bubblesHidden = false
                    for (const screen of chunk) {
                        await page.setViewportSize({ width: screen.width, height: screen.height })
                        const hasBubbles = await page.evaluate((restore) => {
                            const holder = document.querySelector(".docs-bubbles")
                            if (!holder || getComputedStyle(holder).display === "none") return false
                            if (restore) {
                                for (const bubble of holder.querySelectorAll(".docs-bubble")) {
                                    if (bubble instanceof HTMLElement) bubble.style.visibility = ""
                                }
                            }
                            return true
                        }, bubblesHidden)
                        if (!hasBubbles) continue
                        bubblesHidden = false
                        await frames(page)
                        const columns = await page.evaluate(() => {
                            const holder = document.querySelector(".docs-bubbles")
                            if (!holder || getComputedStyle(holder).display === "none") return []
                            const columns = [
                                ".site-header",
                                ".docs-side",
                                ".docs-article",
                                ".docs-outline",
                                ".side-open",
                                ".toc-fold",
                            ]
                                .map((selector) => document.querySelector(selector))
                                .filter(
                                    (element) =>
                                        element &&
                                        getComputedStyle(element).visibility !== "hidden" &&
                                        getComputedStyle(element).display !== "none",
                                )
                                .map((element) => element.getBoundingClientRect())
                                .map((box) => ({
                                    x: Math.max(0, box.left),
                                    y: Math.max(0, box.top),
                                    right: Math.min(innerWidth, box.right),
                                    bottom: Math.min(innerHeight, box.bottom),
                                }))
                                .filter((box) => box.right - box.x > 1 && box.bottom - box.y > 1)
                            if (!columns.length) return []
                            for (const bubble of holder.querySelectorAll(".docs-bubble")) {
                                // Pin each bubble's own animation-delay so a late pagereveal updating --water-t on .docs-night cannot shift it
                                if (bubble instanceof HTMLElement) bubble.style.animationDelay = "0ms"
                            }
                            for (const animation of document.getAnimations()) animation.pause()
                            let crossing = 0
                            // Track every protected column that any bubble (plus 24 px halo for drop-shadow glow) reaches across its rise
                            const halo = 24
                            const touched = new Set()
                            for (const bubble of holder.querySelectorAll(".docs-bubble")) {
                                const animation = bubble.getAnimations()[0]
                                if (!animation || getComputedStyle(bubble).display === "none") continue
                                const length = animation.effect.getComputedTiming().duration
                                let most = 0
                                let when
                                for (let step = 0; step < 80; step++) {
                                    animation.currentTime = (length * step) / 80
                                    if (Number(getComputedStyle(bubble).opacity) < 0.1) continue
                                    const box = bubble.getBoundingClientRect()
                                    for (let colIndex = 0; colIndex < columns.length; colIndex++) {
                                        const column = columns[colIndex]
                                        const near =
                                            Math.max(
                                                0,
                                                Math.min(box.right + halo, column.right) -
                                                    Math.max(box.left - halo, column.x),
                                            ) *
                                            Math.max(
                                                0,
                                                Math.min(box.bottom + halo, column.bottom) -
                                                    Math.max(box.top - halo, column.y),
                                            )
                                        if (near > 0) touched.add(colIndex)
                                        const area =
                                            Math.max(
                                                0,
                                                Math.min(box.right, column.right) - Math.max(box.left, column.x),
                                            ) *
                                            Math.max(
                                                0,
                                                Math.min(box.bottom, column.bottom) - Math.max(box.top, column.y),
                                            )
                                        if (area > most) [most, when] = [area, animation.currentTime]
                                    }
                                }
                                if (when !== undefined) [animation.currentTime, crossing] = [when, crossing + 1]
                            }
                            return crossing ? columns.filter((_, colIndex) => touched.has(colIndex)) : []
                        })
                        if (columns.length) {
                            // Capture the union bounding box of touched columns once shown and once hidden, then diff each column in memory
                            const unionLeft = Math.min(...columns.map((column) => column.x))
                            const unionTop = Math.min(...columns.map((column) => column.y))
                            const unionRight = Math.max(...columns.map((column) => column.right))
                            const unionBottom = Math.max(...columns.map((column) => column.bottom))
                            const clip = {
                                x: unionLeft,
                                y: unionTop,
                                width: unionRight - unionLeft,
                                height: unionBottom - unionTop,
                            }
                            await frames(page)
                            const shownPng = await page.screenshot({ clip })
                            await page.evaluate(() =>
                                document
                                    .querySelectorAll(".docs-bubble")
                                    .forEach((bubble) => (bubble.style.visibility = "hidden")),
                            )
                            bubblesHidden = true
                            await frames(page)
                            const hiddenPng = await page.screenshot({ clip })
                            const [{ data: shown, info }, { data: hidden }] = await Promise.all([
                                sharp(shownPng).removeAlpha().raw().toBuffer({ resolveWithObject: true }),
                                sharp(hiddenPng).removeAlpha().raw().toBuffer({ resolveWithObject: true }),
                            ])
                            const scaleX = info.width / clip.width
                            const scaleY = info.height / clip.height
                            const stride = info.width * info.channels
                            let changed = 0
                            for (const column of columns) {
                                const left = Math.max(0, Math.min(info.width, Math.floor((column.x - clip.x) * scaleX)))
                                const top = Math.max(0, Math.min(info.height, Math.floor((column.y - clip.y) * scaleY)))
                                const right = Math.max(
                                    left,
                                    Math.min(info.width, Math.ceil((column.right - clip.x) * scaleX)),
                                )
                                const bottom = Math.max(
                                    top,
                                    Math.min(info.height, Math.ceil((column.bottom - clip.y) * scaleY)),
                                )
                                for (let y = top; y < bottom; y++) {
                                    let at = y * stride + left * info.channels
                                    const end = y * stride + right * info.channels
                                    for (; at < end; at += info.channels) {
                                        const diff = Math.max(
                                            Math.abs(shown[at] - hidden[at]),
                                            Math.abs(shown[at + 1] - hidden[at + 1]),
                                            Math.abs(shown[at + 2] - hidden[at + 2]),
                                        )
                                        if (diff > 16) changed++
                                    }
                                }
                            }
                            if (changed > 12)
                                report(`bubbles show through docs text or navigation (${changed} pixels)`, screen.name)
                        }
                    }
                } finally {
                    await context.close()
                }
            }),

            // A gold bubble reads as the palette's gold, not as a grey brown disc. It is held at its brightest over open water, with the
            // article and the moving light rays hidden so the water behind it is the same on every run, and its brightest tenth of pixels
            // must keep gold's hue, some color and some light. Faint gold over the blue night measured a saturation of 0.1 and a lightness
            // of 0.28
            lane(async () => {
                const sharp = await getSharp()
                const { context, page } = await openPage({ width: 1920, height: 1080 }, "immersive", { webgl: false })
                try {
                    await page.goto(`${ctx.site.url}/docs/commands/`, { waitUntil: "load" })
                    const clip = await page.evaluate(async () => {
                        const bubble = document.querySelector('.docs-bubble:has(use[href="#crystal-gold"])')
                        // Override animation-delay directly on the bubble so a late pagereveal writing --water-t on .docs-night cannot teleport it mid-check
                        if (bubble instanceof HTMLElement) bubble.style.animationDelay = "0ms"
                        for (const animation of document.getAnimations()) animation.pause()
                        for (const element of document.querySelectorAll(".docs-main, .ray, .docs-bubble")) {
                            if (element !== bubble) element.style.visibility = "hidden"
                        }
                        const animation = bubble?.getAnimations()[0]
                        if (!animation) return null
                        const length = animation.effect.getComputedTiming().duration
                        const midY = innerHeight / 2
                        let [most, bestDistance, when] = [0, Number.POSITIVE_INFINITY, 0]
                        for (let step = 0; step < 40; step++) {
                            animation.currentTime = (length * step) / 40
                            const box = bubble.getBoundingClientRect()
                            const light = Number(getComputedStyle(bubble).opacity)
                            const distance = Math.abs((box.top + box.bottom) / 2 - midY)
                            if (
                                box.top > 200 &&
                                box.bottom < innerHeight - 20 &&
                                (light > most || (light === most && distance < bestDistance))
                            ) {
                                ;[most, bestDistance, when] = [light, distance, animation.currentTime]
                            }
                        }
                        animation.currentTime = when
                        await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
                        const box = bubble.getBoundingClientRect()
                        return {
                            x: Math.round(box.left),
                            y: Math.round(box.top),
                            width: Math.round(box.width),
                            height: Math.round(box.height),
                        }
                    })
                    if (!clip) report("the docs' water has no gold bubble to check", "desktop-1920-full")
                    else {
                        const pixels = await page
                            .screenshot({ clip })
                            .then((png) => sharp(png).removeAlpha().raw().toBuffer())
                        const all = []
                        for (let at = 0; at < pixels.length; at += 3)
                            all.push([pixels[at], pixels[at + 1], pixels[at + 2]])
                        all.sort((a, b) => b[0] + b[1] + b[2] - (a[0] + a[1] + a[2]))
                        const brightest = all.slice(0, Math.max(1, Math.round(all.length / 10)))
                        const [red, green, blue] = [0, 1, 2].map(
                            (channel) =>
                                brightest.reduce((sum, pixel) => sum + pixel[channel], 0) / brightest.length / 255,
                        )
                        const high = Math.max(red, green, blue)
                        const low = Math.min(red, green, blue)
                        const lightness = (high + low) / 2
                        const saturation = high === low ? 0 : (high - low) / (1 - Math.abs(2 * lightness - 1))
                        const hue =
                            high === low
                                ? 0
                                : high === red
                                  ? (60 * ((green - blue) / (high - low)) + 360) % 360
                                  : high === green
                                    ? 60 * ((blue - red) / (high - low) + 2)
                                    : 60 * ((red - green) / (high - low) + 4)
                        if (hue < 30 || hue > 55 || saturation < 0.18 || lightness < 0.35)
                            report(
                                `a gold bubble reads as brown (hue ${Math.round(hue)}, saturation ${saturation.toFixed(2)}, lightness ${lightness.toFixed(2)})`,
                                "desktop-1920-full",
                            )
                    }
                } finally {
                    await context.close()
                }
            }),
        ])
    })

    part("install", ["/"], async () => {
        // Where the menu comes to rest. A menu lifted out of the hero scrolls the page and is placed again on the scroll event,
        // which fires with the next frame, and a busy machine can hold that frame back for seconds. So this waits for a frame
        // and then for the menu's transitions to end, instead of for a set time
        const settled = (page) =>
            page.evaluate(async () => {
                await new Promise((done) => requestAnimationFrame(() => done()))
                await Promise.allSettled(
                    document
                        .querySelector("[data-menu]")
                        .getAnimations({ subtree: true })
                        .map((animation) => animation.finished),
                )
            })
        // A press sent in the page. A tap waits for frames, which a busy machine can hold back for longer than any set limit.
        // Whether a finger can reach each option is part of the audit below
        const press = (page, selector) => page.$eval(selector, (element) => element.click())

        const audit = (touch) => {
            const list = []
            const hero = document.querySelector("[data-hero]").getBoundingClientRect()
            const menu = document.querySelector("[data-menu]").getBoundingClientRect()
            const chip = document.querySelector("[data-waterline] .chip").getBoundingClientRect()
            const groups = [...document.querySelectorAll("[data-menu] .menu-row")].map((group) =>
                group.getBoundingClientRect(),
            )
            const divider = document.querySelector("[data-menu] .menu-divider")
            if (groups[0].top !== groups[1].top && getComputedStyle(divider).display !== "none")
                list.push("install menu: a divider with nothing to divide")
            // Beside the box and level with it where there's room, otherwise right under or over it
            // The page's zoom on wide screens scales the gap too
            const reach =
                12 * (parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--page-zoom")) || 1)
            const beside =
                Math.abs(menu.bottom - chip.bottom) < 2 && menu.left >= chip.right && menu.left - chip.right < reach
            const above = menu.right > chip.left && menu.left < chip.right
            const touching =
                above && (Math.abs(menu.top - chip.bottom) < reach || Math.abs(chip.top - menu.bottom) < reach)
            if (!beside && !touching) list.push("install menu: detached from the install box")
            // Nor does it cover the hero's other controls, such as Get Started, Explore and GitHub
            for (const control of document.querySelectorAll("[data-hero] :is(a, button)")) {
                const box = control.getBoundingClientRect()
                if (control.closest("[data-waterline]") || !box.width) continue
                if (box.bottom > menu.top && box.top < menu.bottom && box.right > menu.left && box.left < menu.right)
                    list.push(
                        `install menu: covers ${control.textContent.trim() || control.getAttribute("aria-label")}`,
                    )
            }
            for (const button of document.querySelectorAll("[data-waterline] .chip-wrap .tool-button")) {
                const box = button.getBoundingClientRect()
                if (
                    document
                        .elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
                        ?.closest(".tool-button") !== button
                )
                    list.push("install menu: covers the install box's buttons")
            }
            // Wrapped rows keep their reach for a finger apart, so a tap can't land on the wrong row
            const [upper, lower] = [...document.querySelectorAll("[data-menu] .menu-row")].map((group) =>
                group.querySelector(".option").getBoundingClientRect(),
            )
            if (touch && lower.top > upper.top && lower.top - upper.bottom < 16)
                list.push("install menu: the wrapped rows' reach overlaps")
            for (const option of document.querySelectorAll("[data-menu] .option")) {
                const box = option.getBoundingClientRect()
                const name = option.textContent.trim()
                // A menu lifted onto the top layer is clipped only by the window
                const lifted = document.querySelector("[data-menu]").matches(":popover-open")
                const [top, bottom] = lifted
                    ? [0, innerHeight]
                    : [Math.max(0, hero.top), Math.min(innerHeight, hero.bottom)]
                if (box.left < 0 || box.right > innerWidth || box.top < top || box.bottom > bottom)
                    list.push(`install menu: ${name} is cut off`)
                else if (
                    document
                        .elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
                        ?.closest(".option") !== option
                )
                    list.push(`install menu: ${name} can't be pressed`)
                if (touch) {
                    const before = getComputedStyle(option, "::before")
                    const reach =
                        before.content === "none"
                            ? box.height
                            : box.height - parseFloat(before.top) - parseFloat(before.bottom)
                    if (reach < 43.5) list.push("install menu: an option under 44 px")
                }
            }
            return list
        }

        const chunks = chunkScreens(sizes, 9)
        const noPopoverScreens = sizes.filter((candidate) =>
            ["phone-320", "phone-390", "desktop-1920"].includes(candidate.name),
        )

        await Promise.all([
            // The hero's install menu, open: every option on the screen, inside the hero, under the finger and big enough for it
            inParallel(chunks, async (chunk) => {
                const { context, page } = await openPage(chunk[0], "still", { webgl: false, blankImages: true })
                try {
                    await page.goto(`${ctx.site.url}/`, { waitUntil: "load" })
                    await page.evaluate(() => document.fonts.ready.then(() => {}))
                    for (const screen of chunk) {
                        await page.evaluate(() => {
                            const menu = document.querySelector("[data-menu]")
                            if (menu && !menu.hidden) document.querySelector("[data-waterline] .pick")?.click()
                            window.scrollTo({ top: 0, behavior: "instant" })
                        })
                        await page.setViewportSize({ width: screen.width, height: screen.height })
                        await frames(page)
                        const top = await page.evaluate(() => scrollY)
                        await press(page, "[data-waterline] .pick")
                        // Still, which this check runs in, opens the menu at once
                        if (await page.evaluate(() => document.querySelector("[data-menu]").getAnimations().length))
                            report("the install menu moves as it opens in Still", screen.name)
                        await settled(page)
                        // The first screen keeps room for the menu under, over or beside the box, so opening it leaves the page and its
                        // header where they are
                        const moved = (await page.evaluate(() => scrollY)) - top
                        if (moved)
                            report(`opening the install menu scrolls the page ${Math.round(moved)} px`, screen.name)
                        for (const problem of await page.evaluate(audit, Boolean(screen.touch)))
                            report(problem, screen.name)
                        // A command of another length moves the box, and the menu has to stay whole
                        for (const command of ["init", "install"]) {
                            await press(page, `[data-menu] [data-group="mode"] [data-value="${command}"]`)
                            await settled(page)
                            for (const problem of await page.evaluate(audit, Boolean(screen.touch)))
                                report(problem, `${screen.name} ${command}`)
                            // Closed and opened again with that command, and the next one picked from there
                            await press(page, "[data-waterline] .pick")
                            await press(page, "[data-waterline] .pick")
                            await settled(page)
                            for (const problem of await page.evaluate(audit, Boolean(screen.touch)))
                                report(problem, `${screen.name} ${command}, reopened`)
                        }
                    }
                } finally {
                    await context.close()
                }
            }),

            // A browser without popovers, such as Safari before 17, still opens and closes the install menu, even on a phone where
            // a newer browser lifts it out of the hero
            inParallel(noPopoverScreens, async (screen) => {
                const { context, page } = await openPage(screen, "still", { webgl: false })
                try {
                    await page.addInitScript(() => {
                        for (const name of ["showPopover", "hidePopover", "togglePopover", "popover"])
                            delete HTMLElement.prototype[name]
                        const matches = Element.prototype.matches
                        Element.prototype.matches = function (selector) {
                            if (selector.includes(":popover-open"))
                                throw new DOMException(`'${selector}' is not a valid selector`, "SyntaxError")
                            return matches.call(this, selector)
                        }
                    })
                    await page.goto(`${ctx.site.url}/`, { waitUntil: "load" })
                    const state = () =>
                        page.evaluate(() => ({
                            hidden: document.querySelector("[data-menu]").hidden,
                            expanded: document.querySelector("[data-waterline] .pick").getAttribute("aria-expanded"),
                        }))
                    await press(page, "[data-waterline] .pick")
                    const opened = await state()
                    if (opened.hidden || opened.expanded !== "true")
                        report("without popovers the install menu doesn't open", screen.name)
                    await press(page, "[data-waterline] .pick")
                    const closed = await state()
                    if (!closed.hidden || closed.expanded !== "false")
                        report("without popovers the install menu doesn't close", screen.name)
                } finally {
                    await context.close()
                }
            }),
        ])
    })

    part("scroll", ["/", "/commands/"], async (pages) => {
        // Scrolling a whole page in motion is slow, and icons pass the words the same way on neighboring sizes, so a spread will do.
        // Group wide screens by (touch, dpr) into balanced chunks so one context serves each chunk per route instead of reopening 24+ contexts
        // A foldable's inner screen has the wide hero and two columns as well
        const wide = [
            ...sizes.filter((screen) => screen.width >= 900).filter((screen, index) => quick || index % 3 === 0),
            ...sizes.filter((screen) => screen.name === "fold-inner-690"),
        ]
        const chunks = chunkScreens(wide, 5)
        const jobs = chunks
            .flatMap((chunk) =>
                pages.filter(covers).map((route) => ({
                    chunk,
                    route,
                    area: chunk.reduce((sum, screen) => sum + screenPixelArea(screen), 0),
                })),
            )
            .sort((a, b) => b.area - a.area)
        const rows = await paintedRows()
        await inParallel(jobs, async ({ chunk, route }) => {
            const { context, page } = await openPage(chunk[0], "immersive", { webgl: false, blankImages: true })
            try {
                await page.addInitScript({ content: `window.__paintedRows = ${JSON.stringify(rows)}; window.__paintCovers = ${paintCovers.toString()}; window.__wordLines = ${wordLines.toString()}` })
                await page.addInitScript(watchLine)
                await page.goto(ctx.site.url + route, { waitUntil: "load" })
                // Wake Night.astro's deferred build immediately instead of idling for its fallback timer
                await page.evaluate(() => window.dispatchEvent(new Event("scroll")))
                await page.addStyleTag({ content: scrollBackdropCss })
                await page.evaluate(() => document.fonts.ready.then(() => {}))
                await page.waitForFunction(
                    () => !document.querySelector("astro-island[ssr]:not([client=visible])"),
                    null,
                    { timeout: 30000 },
                )
                for (let screenIndex = 0; screenIndex < chunk.length; screenIndex++) {
                    const screen = chunk[screenIndex]
                    if (screenIndex > 0) {
                        await page.evaluate(() => window.scrollTo({ top: 0, left: 0, behavior: "instant" }))
                        await page.setViewportSize({ width: screen.width, height: screen.height })
                    }
                    await page.waitForFunction(() => !window.lineDue, null, { timeout: 30000 })
                    await frames(page)
                    const problems = await page.evaluate(async () => {
                        const list = new Set()
                        document.documentElement.style.scrollBehavior = "auto"
                        const figures = [...document.querySelectorAll("section figure.companion")]
                        for (let y = 0; y < document.documentElement.scrollHeight; y += Math.round(innerHeight / 2)) {
                            window.scrollTo(0, y)
                            await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
                            for (const figure of figures) {
                                const image = figure.querySelector("img").getBoundingClientRect()
                                // One that plays its trick or is on its way to its place leaves it for a moment
                                if (image.bottom < 0 || image.top > innerHeight || image.width === 0 || figure.closest("[data-passing]")) continue
                                const painted = figure.closest(".opening") && window.__paintedRows?.[figure.querySelector("img").getAttribute("src").split("/").at(-1).replace("-640.webp", "")]
                                for (const text of figure.closest("section").querySelectorAll("h1,h2,h3,p,li")) {
                                    if (figure.contains(text) || text.contains(figure)) continue
                                    const range = document.createRange()
                                    range.selectNodeContents(text)
                                    const hit = [...(painted ? window.__wordLines(text) : range.getClientRects())].some(
                                        (line) =>
                                            line.width > 2 &&
                                            Math.min(image.right, line.right) - Math.max(image.left, line.left) > 6 &&
                                            Math.min(image.bottom, line.bottom) - Math.max(image.top, line.top) > 6 &&
                                            (!painted || window.__paintCovers(painted, image, line, 6)),
                                    )
                                    if (hit) list.add(`icon over text while scrolling: ${figure.closest("section").id}`)
                                }
                            }
                        }
                        // On wide Home screens, verify faded Hero controls drop out of hit-testing and focus while keeping h1 accessible
                        if (
                            document.querySelector("[data-hero]") &&
                            window.matchMedia("(min-width: 900px) and (min-height: 481px) and (min-aspect-ratio: 4/5), (min-width: 620px) and (max-width: 899px) and (min-height: 600px) and (min-aspect-ratio: 7/10)")
                                .matches &&
                            CSS.supports("animation-timeline", "scroll()")
                        ) {
                            if (innerHeight >= 1300) {
                                window.scrollTo(0, Math.round(innerHeight * 0.25))
                                await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
                                const copyEarly = document.querySelector("[data-hero] .stage > .copy")
                                if (copyEarly && Number(getComputedStyle(copyEarly).opacity) < 0.95) {
                                    list.add(
                                        `hero .copy faded too early on tall screen at 25% scroll (opacity=${getComputedStyle(copyEarly).opacity})`,
                                    )
                                }
                            }
                            window.scrollTo(0, Math.round(innerHeight * 0.52))
                            await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
                            const h1 = document.querySelector("#hero-title")
                            if (h1 && getComputedStyle(h1).visibility !== "visible") {
                                list.add(`hero h1 hidden from accessibility tree after scroll (visibility=${getComputedStyle(h1).visibility})`)
                            }
                            const copyEl = document.querySelector("[data-hero] .stage > .copy")
                            if (copyEl && getComputedStyle(copyEl).pointerEvents !== "none") {
                                list.add(`faded hero .copy still accepts pointer events after scroll`)
                            }
                            for (const el of [
                                ...document.querySelectorAll("[data-hero] .stage > .copy :is(a, button)"),
                                document.querySelector("[data-hero] [data-waterline]"),
                            ]) {
                                if (!el) continue
                                const cs = getComputedStyle(el)
                                if (cs.visibility !== "hidden" || cs.pointerEvents !== "none") {
                                    list.add(
                                        `faded hero control still interactive after scroll (${el.tagName} visibility=${cs.visibility}, pointer-events=${cs.pointerEvents})`,
                                    )
                                }
                            }
                            window.scrollTo(0, 0)
                            await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
                            for (const el of [
                                ...document.querySelectorAll("[data-hero] .stage > .copy :is(a, button)"),
                                document.querySelector("[data-hero] [data-waterline]"),
                            ]) {
                                if (!el) continue
                                const cs = getComputedStyle(el)
                                if (cs.visibility !== "visible" || cs.pointerEvents === "none") {
                                    list.add(
                                        `hero control failed to restore visibility at top (${el.tagName} visibility=${cs.visibility}, pointer-events=${cs.pointerEvents})`,
                                    )
                                }
                            }
                        }
                        return [...list]
                    })
                    for (const problem of problems) report(problem, `${screen.name} ${route}`)
                }
            } finally {
                await context.close()
            }
        })
    })

    part("questions", ["/"], async () => {
        const targets = sizes
            .filter((size) => size.quick || size.width === 390)
            .sort((a, b) => screenPixelArea(b) - screenPixelArea(a))
        await inParallel(targets, async (size) => {
            const { context, page } = await openPage(size, "immersive", { webgl: false, blankImages: true })
            const where = `${size.width}x${size.height}`
            try {
                await page.addInitScript(watchLine)
                // Straight to a question by its link, as a shared address does
                await page.goto(`${ctx.site.url}/#question-testing`, { waitUntil: "load" })
                // Wake Night.astro's deferred build immediately instead of waiting 1500 ms for its fallback timer
                await page.evaluate(() => window.dispatchEvent(new Event("scroll")))
                await page.evaluate(() => document.fonts.ready.then(() => {}))
                await page.waitForFunction(
                    () => !document.querySelector("astro-island[ssr]:not([client=visible])"),
                    null,
                    { timeout: 30000 },
                )
                const linked = await page.evaluate(async () => {
                    const item = document.querySelector("#question-testing")
                    const frame = () => new Promise((done) => requestAnimationFrame(done))
                    // The acts above take their place on the page while the browser holds the question on the screen
                    for (let calm = 0, last = NaN, tries = 0; calm < 20 && tries < 600; tries++) {
                        await frame()
                        const top = item.getBoundingClientRect().top
                        calm = top === last ? calm + 1 : 0
                        last = top
                    }
                    const box = item.querySelector("summary").getBoundingClientRect()
                    const open = item.open
                    item.open = false
                    return { open, seen: box.top >= 0 && box.bottom <= innerHeight }
                })
                if (!linked.open) report("a link to a question doesn't open its answer", where)
                if (!linked.seen) report("a link to a question leaves it off the screen", where)
                // Whoever arrives far down the page still gets the train, whose line starts far above
                if (size.width >= 1280) {
                    await page
                        .waitForFunction(() => document.querySelector("[data-train]").dataset.running !== undefined, null, { timeout: 8000 })
                        .catch(() => report("the train never came for a visitor who arrived far down the page", where))
                }

                // The answer closed above glides shut, and the line is drawn again a moment after that. Neither may fall into the glide measured next
                await page.evaluate(async () => {
                    const night = document.querySelector("[data-night]")
                    for (let calm = 0, last = 0, tries = 0; calm < 45 && tries < 900; tries++) {
                        await new Promise((done) => requestAnimationFrame(done))
                        calm = night.offsetHeight === last && !window.lineDue ? calm + 1 : 0
                        last = night.offsetHeight
                    }
                })
                await page.waitForFunction(() => !window.lineDue, null, { timeout: 30000 })
                // Regression guard against FAQ open/close lag: pointer parallax must never write inherited
                // --cam-x/--cam-y onto [data-night] (which invalidates ~1,800 elements per frame), and full-page
                // backdrop/starfield/thread layers must stay pinned during the 360 ms glide instead of resizing
                // and re-rasterizing every frame, then re-sync cleanly once settled
                if (size.width >= 1280 && !size.touch) {
                    const summaryBox = await page.evaluate(() => {
                        const first = document.querySelector("#questions details.item summary")
                        first?.scrollIntoView({ block: "center", behavior: "instant" })
                        const rect = first?.getBoundingClientRect()
                        return rect ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } : null
                    })
                    if (summaryBox) {
                        await page.mouse.move(summaryBox.x + 80, summaryBox.y - 40, { steps: 4 })
                        await frames(page, 3)
                        const perfGuard = await page.evaluate(async () => {
                            const night = document.querySelector("[data-night]")
                            const first = document.querySelector("#questions details.item")
                            const summary = first?.querySelector("summary")
                            if (!(night instanceof HTMLElement) || !(first instanceof HTMLDetailsElement) || !(summary instanceof HTMLElement)) {
                                return null
                            }
                            const rootCamMutated =
                                night.style.getPropertyValue("--cam-x") !== "" ||
                                night.style.getPropertyValue("--cam-y") !== ""
                            const fieldFar = night.querySelector(":scope > .field-far")
                            const directCamActive = fieldFar instanceof HTMLElement && fieldFar.style.translate !== ""
                            const heights = () => ({
                                night: night.getBoundingClientRect().height,
                                backdrop: night.querySelector("[data-night-backdrop]")?.getBoundingClientRect().height ?? 0,
                                fieldFar: fieldFar?.getBoundingClientRect().height ?? 0,
                                fieldNear: night.querySelector(":scope > .field-near")?.getBoundingClientRect().height ?? 0,
                                threadReveal: night.querySelector("[data-thread-reveal]")?.getBoundingClientRect().height ?? 0,
                                threadStations: night.querySelector("[data-thread-stations]")?.getBoundingClientRect().height ?? 0,
                            })
                            const before = heights()
                            summary.click()
                            // Sample mid-glide (~120 ms into the 360 ms height transition)
                            await new Promise((done) => window.setTimeout(done, 120))
                            const mid = heights()
                            const maxLayerDriftMidGlide = Math.max(
                                Math.abs(mid.backdrop - before.backdrop),
                                Math.abs(mid.fieldFar - before.fieldFar),
                                Math.abs(mid.fieldNear - before.fieldNear),
                                Math.abs(mid.threadReveal - before.threadReveal),
                                Math.abs(mid.threadStations - before.threadStations),
                            )
                            // Wait for the 360 ms height glide plus the 460 ms post-settle rebuild to complete
                            await new Promise((done) => window.setTimeout(done, 1150))
                            for (let tries = 0; window.lineDue && tries < 180; tries++) {
                                await new Promise((done) => requestAnimationFrame(done))
                            }
                            const settledOpen = heights()
                            const backdropGapAfterSettle = Math.abs(settledOpen.backdrop - settledOpen.night)
                            const stationsGapAfterSettle = Math.abs(settledOpen.threadStations - settledOpen.night)
                            // Close back cleanly before the remaining questions sweep runs
                            summary.click()
                            await new Promise((done) => window.setTimeout(done, 1150))
                            for (let tries = 0; window.lineDue && tries < 180; tries++) {
                                await new Promise((done) => requestAnimationFrame(done))
                            }
                            return {
                                rootCamMutated,
                                directCamActive,
                                maxLayerDriftMidGlide,
                                backdropGapAfterSettle,
                                stationsGapAfterSettle,
                            }
                        })
                        if (perfGuard) {
                            if (perfGuard.rootCamMutated)
                                report(
                                    "pointer parallax wrote --cam-x/--cam-y onto [data-night], invalidating the whole subtree every frame",
                                    `${size.width}x${size.height}`,
                                )
                            if (!perfGuard.directCamActive)
                                report(
                                    "2.5D pointer parallax did not move .field-far directly on desktop pointermove",
                                    `${size.width}x${size.height}`,
                                )
                            if (perfGuard.maxLayerDriftMidGlide > 2)
                                report(
                                    `full-page night layers resized by ${Math.round(perfGuard.maxLayerDriftMidGlide)} px mid-FAQ glide`,
                                    `${size.width}x${size.height}`,
                                )
                            if (perfGuard.backdropGapAfterSettle > 3 || perfGuard.stationsGapAfterSettle > 3)
                                report(
                                    `pinned night layers did not re-sync after FAQ settled (backdrop gap ${Math.round(perfGuard.backdropGapAfterSettle)} px, stations gap ${Math.round(perfGuard.stationsGapAfterSettle)} px)`,
                                    `${size.width}x${size.height}`,
                                )
                        }
                    }
                }
                await page.addStyleTag({ content: questionsBackdropCss })
                const result = await page.evaluate(async () => {
                    const list = document.querySelector("#questions .list")
                    const items = [...list.querySelectorAll("details.item")]
                    const frame = () => new Promise((done) => requestAnimationFrame(done))
                    const settled = async (element) => {
                        let still = 0
                        for (let last = NaN, frames = 0; still < 2 && frames < 600; frames++) {
                            await frame()
                            const top = element.getBoundingClientRect().top
                            still = top === last ? still + 1 : 0
                            last = top
                        }
                    }
                    // Frame by frame until it holds, with a bound only so a broken page can't hang the run
                    const until = async (holds) => {
                        for (let frames = 0; !holds() && frames < 6000; frames++) await frame()
                    }
                    // After a press or a scroll: the answers' transitions over and the sizes they leave seen, the page done
                    // following the press, the signal line drawn again for the page's new height, and then the question still
                    const rested = async (element) => {
                        await frame()
                        await frame()
                        const timed = list
                            .getAnimations({ subtree: true })
                            .filter(
                                (animation) =>
                                    animation instanceof CSSTransition &&
                                    animation.playState === "running" &&
                                    animation.timeline instanceof DocumentTimeline,
                            )
                        await Promise.allSettled(timed.map((animation) => animation.finished))
                        // Questions.astro clears this once it stops following a press
                        await until(() => !document.documentElement.style.overflowAnchor)
                        await until(() => !window.lineDue)
                        await settled(element)
                    }
                    const summaryOf = (index) => items[index].querySelector("summary")
                    const answer = getComputedStyle(items[1], "::details-content")
                    const glides =
                        getComputedStyle(items[1]).interpolateSize === "allow-keywords" &&
                        answer.transitionProperty.split(", ").includes("height") &&
                        parseFloat(answer.transitionDuration) > 0

                    // Nothing open above: the pressed question stays where it is
                    summaryOf(0).scrollIntoView({ block: "center", behavior: "instant" })
                    // Wait for the one-time [data-rise] 16 px reveal transition to trigger and finish before reading firstTop
                    await until(() => list.classList.contains("is-in"))
                    await rested(summaryOf(0))
                    const firstTop = summaryOf(0).getBoundingClientRect().top
                    summaryOf(0).click()
                    await rested(summaryOf(0))
                    const firstMoved = Math.abs(summaryOf(0).getBoundingClientRect().top - firstTop)

                    // Tapping the next question again and again, as long as it's on screen: the page stays put and each answer opens on screen
                    let pageMoved = 0
                    let sank = 0
                    for (let index = 1; index < items.length; index++) {
                        const summary = summaryOf(index)
                        const before = summary.getBoundingClientRect().top
                        if (before + summary.offsetHeight > innerHeight) {
                            summary.scrollIntoView({ block: "center", behavior: "instant" })
                            await settled(summary)
                        }
                        const y = scrollY
                        const top = summary.getBoundingClientRect().top
                        summary.click()
                        await rested(summary)
                        const after = summary.getBoundingClientRect().top
                        // At the header the page has to follow, so only a question clear of it counts
                        if (after > 100) pageMoved = Math.max(pageMoved, Math.abs(scrollY - y))
                        sank = Math.max(sank, after - top)
                    }

                    // A long answer above and the next question near the top: it stays clear of the header instead of leaving the screen
                    summaryOf(0).click()
                    await rested(summaryOf(0))
                    summaryOf(1).scrollIntoView({ block: "start", behavior: "instant" })
                    window.scrollBy({ top: -100, behavior: "instant" })
                    await settled(summaryOf(1))
                    summaryOf(1).click()
                    await rested(summaryOf(1))
                    const hidden = summaryOf(1).getBoundingClientRect().top < 80

                    // Scrolling right after a press still scrolls
                    const other = summaryOf(2)
                    other.scrollIntoView({ block: "center", behavior: "instant" })
                    await settled(other)
                    other.click()
                    await frame()
                    await frame()
                    const before = other.getBoundingClientRect().top
                    window.scrollBy({ top: 120, behavior: "instant" })
                    await rested(other)
                    const scrolled = before - other.getBoundingClientRect().top

                    // Deep in the list with the heading pinned: opening an answer leaves the signal line above it alone
                    const lineAbove = () => {
                        const index = [...document.querySelectorAll("[data-station]")].indexOf(
                            document.querySelector('[data-station="questions"]'),
                        )
                        const station = document.querySelectorAll(".thread-stations .station")[index]
                        return {
                            station,
                            place: station?.getAttribute("transform"),
                            bead: document.querySelector("[data-beads] .bead"),
                            line: document.querySelector("[data-thread-line]").getAttribute("d").split(" L ")[0],
                        }
                    }
                    const deep = summaryOf(items.length - 1)
                    deep.scrollIntoView({ block: "center", behavior: "instant" })
                    await rested(deep)
                    const lineBefore = lineAbove()
                    deep.click()
                    await rested(deep)
                    const lineAfter = lineAbove()
                    const lineMoved = lineBefore.place !== lineAfter.place || lineBefore.line !== lineAfter.line
                    const lineRemade = lineBefore.station !== lineAfter.station || lineBefore.bead !== lineAfter.bead
                    return {
                        glides,
                        firstMoved,
                        pageMoved,
                        sank,
                        hidden,
                        open: items.filter((item) => item.open).length,
                        scrolled,
                        lineMoved,
                        lineRemade,
                    }
                })
                if (!result.glides)
                    report("a question's answer jumps open instead of gliding", `${size.width}x${size.height}`)
                if (result.open !== 1) report(`${result.open} questions open at once`, `${size.width}x${size.height}`)
                if (result.firstMoved > 6)
                    report(
                        `a pressed question with nothing open above it moved ${Math.round(result.firstMoved)} px`,
                        `${size.width}x${size.height}`,
                    )
                if (result.pageMoved > 6)
                    report(
                        `tapping a question below an open one scrolled the page ${Math.round(result.pageMoved)} px`,
                        `${size.width}x${size.height}`,
                    )
                if (result.sank > 6)
                    report(
                        `a pressed question sank ${Math.round(result.sank)} px down the screen`,
                        `${size.width}x${size.height}`,
                    )
                if (result.hidden) report("a pressed question slid under the header", `${size.width}x${size.height}`)
                if (result.lineMoved)
                    report(
                        "opening an answer deep in the list moved the signal line above it",
                        `${size.width}x${size.height}`,
                    )
                if (result.lineRemade)
                    report(
                        "opening an answer remade the line's markers and beads above it",
                        `${size.width}x${size.height}`,
                    )
                if (result.scrolled < 60)
                    report(
                        `scrolling after pressing a question moved only ${Math.round(result.scrolled)} px`,
                        `${size.width}x${size.height}`,
                    )
            } finally {
                await context.close()
            }
        })
    })

    part("sky", ["/", "/docs/"], async () => {
        // A screen this size picks the small file of each, which nothing else on the page asks for
        const screen = { width: 1366, height: 768 }
        await inParallel(
            [
                // With time stopped the sky's icons and the frozen frame appear without a fade
                async () => {
                    const context = await newContext({ viewport: screen, reducedMotion: "reduce" })
                    try {
                        const page = await context.newPage()
                        await page.goto(`${ctx.site.url}/`, { waitUntil: "load" })
                        // The frozen frame arrives after the page has loaded, and a missing one would pass unchecked
                        await page.waitForSelector("canvas[data-scene-frame]", { state: "attached", timeout: 30000 })
                        // Once the frame shows, another rule hides the icons with no fade, so they're read without it
                        const fades = await page.evaluate(() => {
                            document.querySelector(".hero").removeAttribute("data-scene")
                            return [".sky-icons", "canvas[data-scene-frame]"].filter(
                                (selector) =>
                                    getComputedStyle(document.querySelector(selector)).transitionDuration !== "0s",
                            )
                        })
                        // Still mode freezes Night's near field, hides ocean rays and keeps .ocean-water paused at y = 0
                        const stillOceanIssues = await page.evaluate(() => {
                            const issues = []
                            const near = document.querySelector("[data-night] > .field-near")
                            if (near && getComputedStyle(near).animationName !== "none") {
                                issues.push(`field-near still animates in Still (${getComputedStyle(near).animationName})`)
                            }
                            const rays = document.querySelector("[data-night] .ocean-rays")
                            if (rays && Number(getComputedStyle(rays).opacity) > 0.01) {
                                issues.push(`ocean-rays visible in Still (opacity=${getComputedStyle(rays).opacity})`)
                            }
                            const water = document.querySelector("[data-ocean-water]")
                            if (water && water.hasAttribute("data-on")) {
                                issues.push("ocean-water activated at scrollY = 0 on Hero")
                            }
                            return issues
                        })
                        for (const issue of stillOceanIssues) report(issue, "sky")
                        for (const selector of fades) report(`${selector} still fades with time stopped`, "sky")
                    } finally {
                        await context.close()
                    }
                },
                // A first visit asks for the sky's icons only once the conductor is whole. With its picture held back the hero's script has run and placed
                // them, and none is asked for. Each then comes once it is let through. The page holds them back until the conductor is whole, or for a
                // few seconds at most on a slow network, so each request is timed against the moment the page lets them go, both by the page's own clock
                async () => {
                    const { context, page } = await openPage(screen, "immersive")
                    try {
                        await page.addInitScript(() => {
                            performance.setResourceTimingBufferSize(10000)
                            new MutationObserver((changes, watch) => {
                                if (document.documentElement.hasAttribute("data-icons-held")) return
                                window.iconsLetGo = performance.now()
                                watch.disconnect()
                            }).observe(document, {
                                subtree: true,
                                attributes: true,
                                attributeFilter: ["data-icons-held"],
                            })
                        })
                        let letThrough = () => {}
                        const held = new Promise((done) => (letThrough = done))
                        await context.route(/\/art\/mascot-/, async (route) => {
                            await held
                            await route.continue()
                        })
                        await page.goto(`${ctx.site.url}/`, { waitUntil: "domcontentloaded" })
                        await page.waitForFunction(
                            () => [...document.querySelectorAll("[data-sky-icon]")].some((icon) => !icon.hidden),
                            null,
                            { timeout: 30000 },
                        )
                        letThrough()
                        const shown = await page
                            .waitForFunction(
                                () =>
                                    [...document.querySelectorAll("[data-sky-icon]")]
                                        .filter((icon) => !icon.hidden)
                                        .every((icon) => icon.complete && icon.naturalWidth > 0),
                                null,
                                { timeout: 30000 },
                            )
                            .then(
                                () => true,
                                () => false,
                            )
                        const early = await page.evaluate(() => {
                            const fetched = [
                                ...new Set(
                                    [...document.querySelectorAll("[data-sky-icon]")].flatMap((icon) =>
                                        [icon.currentSrc, icon.getAttribute("src")]
                                            .filter(Boolean)
                                            .map((src) => new URL(src, location.href).pathname),
                                    ),
                                ),
                            ]
                            return performance
                                .getEntriesByType("resource")
                                .filter(
                                    (entry) =>
                                        fetched.includes(new URL(entry.name).pathname) &&
                                        !(entry.startTime >= window.iconsLetGo),
                                ).length
                        })
                        if (early)
                            report(`${early} of the sky's icons are asked for before the conductor is whole`, "/")
                        if (!shown) report("the sky's icons never come after the conductor is whole", "/")
                    } finally {
                        await context.close()
                    }
                },
                // A return shows them at once: no fade, and the head knows it before the first paint
                async () => {
                    const { context, page } = await openPage(screen, "immersive")
                    try {
                        await page.goto(`${ctx.site.url}/`, { waitUntil: "load" })
                        const known = await page
                            .waitForFunction((key) => localStorage.getItem(key) !== null, skyIconsKey, {
                                timeout: 30000,
                            })
                            .then(
                                () => true,
                                () => false,
                            )
                        if (!known) report("a visit never records that the sky's icons have arrived", "/")
                        await page.goto(`${ctx.site.url}/docs/`, { waitUntil: "load" })
                        await page.addInitScript(() =>
                            new MutationObserver((changes, watch) => {
                                if (!document.querySelector("[data-hero]")) return
                                window.artKnownBeforeHero = document.documentElement.hasAttribute("data-art-here")
                                watch.disconnect()
                            }).observe(document, { subtree: true, childList: true }),
                        )
                        await page.goto(`${ctx.site.url}/`, { waitUntil: "load" })
                        // The conductor resolves out of its preview, with no jump, which the alive part's reload check measures frame by frame
                        const back = await page.evaluate(() => ({
                            known: window.artKnownBeforeHero,
                            fade: parseFloat(getComputedStyle(document.querySelector(".sky-icons")).transitionDuration),
                            held: document.documentElement.hasAttribute("data-icons-held"),
                        }))
                        if (!back.known)
                            report(
                                "a return to the homepage doesn't know the sky's icons are cached before the first paint",
                                "/",
                            )
                        if (back.held) report("a return to the homepage holds the sky's icons back", "/")
                        if (back.fade > 0) report("the sky's icons fade in on a return to the homepage", "/")
                    } finally {
                        await context.close()
                    }
                },
            ],
            (task) => task(),
            { priority: 125, webgl: true },
        )
    })
}
