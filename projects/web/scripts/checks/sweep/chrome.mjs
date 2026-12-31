import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { titleCase } from "../../../src/lib/title-case.ts"
import { experienceKey } from "../lib.mjs"
import { calm, chunkScreens, frames, routes, screenPixelArea } from "./runtime.mjs"

// Runs inside a browser page (such as about:blank) to extract candidate titles from built HTML via DOMParser
export function extractTitlesFromHtml(html) {
    const doc = new DOMParser().parseFromString(html, "text/html")
    const seen = new Set()
    for (const element of doc.querySelectorAll(
        "h1,h2,h3,h4,nav a,.control,.go-link,.nav-item,.trigger,.next-title,.pager-title,.part-tab,.station-head,.course-list a,.toc-list a,.outline-title,summary,.side-open,.search-open,.way,.fr-tab",
    )) {
        if (element.closest("pre,.mode-tip,header .panel a") || element.matches(".next-link")) continue
        // An outline link repeats a heading of the page without marking the code in it, and the heading itself is checked
        const target = element.getAttribute("href")?.match(/^#(.+)/)?.[1]
        if (target && doc.getElementById(decodeURIComponent(target))?.querySelector("code")) continue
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
}

// Checks extracted title candidates against the site's Title Case rules
export function findTitleCaseViolations(titles) {
    const violations = []
    for (const title of titles) {
        // A single lower case word is a name from the code, such as an option, and keeps its spelling
        if (/^[a-z_][\w.-]*$/.test(title) || /[{}()<>=]/.test(title)) continue
        const parts = title.split(" \u0000 ")
        const cased = parts
            .map((part, index) => titleCase(part, { first: index === 0, last: index === parts.length - 1 }))
            .join(" \u0000 ")
        if (cased !== title) violations.push(title.replaceAll("\u0000", "code"))
    }
    return violations
}

export function registerChromeParts(ctx) {
    const { sizes, builtPages, covers, report, inParallel, part, newContext, openPage } = ctx

    part("tour", ["/", "/docs/commands/", "/does-not-exist/"], async (entries) => {
        // A first visit on each screen: the tip shows, around the switch, whole on the screen and goes for good
        const byRoute = new Map(entries.map((route) => [route, []]))
        sizes.forEach((screen, index) => {
            const route = entries[index % entries.length]
            byRoute.get(route).push(screen)
        })
        // Each screen opens a fresh context so Playwright's context-scoped fake clock and localStorage never carry across screens
        const jobs = []
        for (const [route, routeScreens] of byRoute) {
            for (const screen of routeScreens) jobs.push({ route, screen, area: screenPixelArea(screen) })
        }
        jobs.sort((a, b) => b.area - a.area)
        await inParallel(jobs, async ({ route, screen }) => {
            // The tip has nothing to do with the 3D sky, which on a machine without a graphics card can hold a huge screen for many seconds
            const { context, page } = await openPage(screen, null, {
                tour: true,
                webgl: false,
                blankImages: true,
            })
            try {
                await page.clock.install()
                await page.goto(ctx.site.url + route, { waitUntil: "load" })
                const where = `${screen.name} ${route}`
                // A zero-interaction arrival stays unobstructed so crawlers and automated snapshots never see a dimmed hero
                await page.clock.fastForward(1400)
                await page.clock.runFor(50)
                if (await page.evaluate(() => Boolean(document.querySelector(".tour:popover-open")))) {
                    report("first visit tip opened before any user interaction", where)
                }
                // First trusted interaction arms the tip, which then appears around the switch
                await page.keyboard.press("Shift")
                await page.clock.fastForward(1200)
                await page.clock.resume()
                const shown = await page.waitForSelector(".tour[data-on]", { timeout: 15000 }).then(
                    () => true,
                    () => false,
                )
                if (!shown) {
                    report("first visit tip never showed", where)
                    return
                }
                // The dark and the card come in with a transition, so they are read where they come to rest
                await calm(page, ".tour")
                const problems = await page.evaluate(() => {
                    const list = []
                    const round = (value) => Math.round(value * 10) / 10
                    const card = document.querySelector(".tour-card").getBoundingClientRect()
                    if (card.left < 0 || card.top < 0 || card.right > innerWidth || card.bottom > innerHeight)
                        list.push(
                            `first visit tip off screen: ${round(card.left)},${round(card.top)} to ${round(card.right)},${round(card.bottom)} on ${innerWidth}x${innerHeight}`,
                        )
                    const light = document.querySelector(".tour-light").getBoundingClientRect()
                    const toggle = document.querySelector(".motion").getBoundingClientRect()
                    if (
                        light.left > toggle.left ||
                        light.right < toggle.right ||
                        light.top > toggle.top ||
                        light.bottom < toggle.bottom
                    )
                        list.push("first visit light misses the switch")
                    const at = document.elementFromPoint(toggle.left + toggle.width / 2, toggle.top + toggle.height / 2)
                    if (!at?.closest(".motion")) list.push("the switch can't be pressed through the first visit tip")
                    // The tip stands beside the page, not in front of it
                    if (document.elementFromPoint(innerWidth / 2, innerHeight * 0.7)?.closest(".tour"))
                        list.push("the first visit tip catches presses meant for the page")
                    if (document.querySelector(".tour").contains(document.activeElement))
                        list.push("the first visit tip takes the focus")
                    return list
                })
                for (const problem of problems) report(problem, where)
                // A press anywhere else puts it away. At the page's very edge, where nothing else answers one
                await page.mouse.click(1, screen.height - 8)
                await page.clock.fastForward(400)
                await page.clock.resume()
                const gone = await page
                    .waitForFunction(() => !document.querySelector(".tour:popover-open"), null, { timeout: 3000 })
                    .then(
                        () => true,
                        () => false,
                    )
                if (!gone) report("first visit tip won't close", where)
                // After dismissal, interacting again on reload must never bring the tip back
                await page.reload({ waitUntil: "load" })
                await page.keyboard.press("Shift")
                await page.clock.fastForward(5000)
                await page.clock.runFor(50)
                if (await page.evaluate(() => Boolean(document.querySelector(".tour:popover-open"))))
                    report("first visit tip came back", where)
            } finally {
                await context.close()
            }
        })
    })

    part(
        "parts",
        [
            "/",
            "/cli/",
            "/commands/",
            "/effect/",
            "/first-reply/",
            "/testing/",
            "/production/",
            "/data/",
            "/results/",
            "/logs/",
            "/raw/",
        ],
        async (pages) => {
            // A multi-part icon at rest, with its shadow, must look like the whole picture it takes over from, on the page, not only on its own
            const screen = sizes.find((candidate) => !candidate.touch && candidate.width >= 1280) ?? sizes[0]
            let sharpPromise
            const getSharp = () => (sharpPromise ??= import("sharp").then((module) => module.default))
            await inParallel(pages.filter(covers), async (route) => {
                const sharp = await getSharp()
                const { context, page } = await openPage(screen, "immersive", { webgl: false })
                try {
                    await page.goto(ctx.site.url + route, { waitUntil: "load" })
                    // Also without the line, which the train may still be drawing behind an icon between its two pictures
                    await page.addStyleTag({
                        content: "*,*::before,*::after{animation:none!important;transition:none!important}.train,.beads,.thread-reveal{display:none!important}",
                    })
                    // Icons are compared at rest, and one without its trick's name never plays it
                    await page.evaluate(() => document.querySelectorAll("[data-toy]").forEach((figure) => (figure.dataset.toy = "")))
                    for (const figure of await page.$$(".companion[data-parts]")) {
                        await figure.scrollIntoViewIfNeeded()
                        // Bounded only so a broken page can't hang the run. A busy machine took more than 8 s for the homepage's first icon
                        const live = await figure.evaluate(
                            (element) =>
                                new Promise((done) => {
                                    if (element.dataset.live !== undefined) {
                                        done(true)
                                        return
                                    }
                                    let settled = false
                                    const finish = (value) => {
                                        if (settled) return
                                        settled = true
                                        observer.disconnect()
                                        clearTimeout(timer)
                                        done(value)
                                    }
                                    const observer = new MutationObserver(() => {
                                        if (element.dataset.live !== undefined) finish(true)
                                    })
                                    observer.observe(element, { attributes: true, attributeFilter: ["data-live"] })
                                    const timer = setTimeout(() => finish(element.dataset.live !== undefined), 60000)
                                    if (element.dataset.live !== undefined) finish(true)
                                }),
                        )
                        const name = await figure.evaluate(
                            (element) => element.querySelector(".part")?.dataset.src?.split("/").at(-2) ?? "?",
                        )
                        if (!live) {
                            report("a moving icon never took over", `${route} ${name}`)
                            continue
                        }
                        // Each picture shown is whole and drawn before it is taken
                        const drawn = () =>
                            figure
                                .evaluate((element) =>
                                    Promise.all(
                                        [...element.querySelectorAll("img")].map((picture) =>
                                            picture.decode().catch(() => {}),
                                        ),
                                    ),
                                )
                                .then(() => frames(page))
                        await drawn()
                        // The toolbox may just be handing this one over, so its trick ends and it lands first. The page can move while it does
                        await page.waitForFunction(() => !document.querySelector("[data-passing]"), null, { timeout: 15000 })
                        await figure.evaluate(async (element) => {
                            for (let at = element; at; at = at.parentElement)
                                for (const animation of at.getAnimations())
                                    if (Number.isFinite(animation.effect.getComputedTiming().endTime))
                                        await animation.finished.catch(() => {})
                        })
                        await figure.scrollIntoViewIfNeeded()
                        const box = await figure.boundingBox()
                        if (!box) continue
                        const clip = {
                            x: Math.max(0, box.x - box.width * 0.3),
                            y: Math.max(0, box.y - box.height * 0.3),
                            width: box.width * 1.6,
                            height: box.height * 1.6,
                        }
                        const parts = await page.screenshot({ clip })
                        await figure.evaluate((element) => delete element.dataset.live)
                        await drawn()
                        const whole = await page.screenshot({ clip })
                        await figure.evaluate((element) => (element.dataset.live = ""))
                        // Soft focus, so a browser smoothing thin edges its own way doesn't count, and a wrong shadow or a shifted part still does.
                        // At 2 the fine lines of a correct icon already reach 2.1 levels in the smallest sizes, at 3 they stay below 1.8
                        const [a, b] = await Promise.all([
                            sharp(parts).removeAlpha().blur(3).raw().toBuffer(),
                            sharp(whole).removeAlpha().blur(3).raw().toBuffer(),
                        ])
                        let total = 0
                        for (let i = 0; i < a.length; i++) total += Math.abs(a[i] - b[i])
                        const mean = total / a.length
                        if (mean > 2)
                            report(
                                `a moving icon doesn't match its whole picture at rest: ${mean.toFixed(1)} levels`,
                                `${route} ${name}`,
                            )
                    }
                } finally {
                    await context.close()
                }
            })
        },
    )

    part("menus", ["/docs/commands/"], async () => {
        const chunks = chunkScreens(sizes, 9)
        const searchBox = () =>
            [...document.querySelectorAll("input")].find(
                (element) =>
                    element.offsetWidth > 0 &&
                    /search/i.test(`${element.placeholder}${element.type}${element.getAttribute("aria-label") ?? ""}`),
            )
        await inParallel(chunks, async (chunk) => {
            const { context, page } = await openPage(chunk[0], "still", { webgl: false, blankImages: true })
            try {
                await page.goto(`${ctx.site.url}/docs/commands/`, { waitUntil: "load" })
                await page.waitForFunction(() => !document.querySelector("astro-island[ssr]"), null, { timeout: 15000 })
                for (const screen of chunk) {
                    // Move the pointer off the header and reset focus before resizing so hover timers on Discover never carry over
                    await page.mouse.move(0, 0)
                    await page.evaluate(() => {
                        if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
                    })
                    await page.setViewportSize({ width: screen.width, height: screen.height })
                    await frames(page)
                    if (
                        await page.evaluate(
                            () =>
                                document.querySelector("[data-discover-trigger]")?.getAttribute("aria-expanded") ===
                                "true",
                        )
                    ) {
                        await page.keyboard.press("Escape")
                        await page
                            .waitForFunction(
                                () =>
                                    document.querySelector("[data-discover-trigger]")?.getAttribute("aria-expanded") !==
                                    "true",
                                null,
                                { timeout: 5000 },
                            )
                            .catch(() => {})
                    }
                    const trigger = await page.$("header .trigger")
                    if (trigger && (await trigger.isVisible())) {
                        await trigger.click({ force: true })
                        // A click opens the menu at once, and it is read where its panel finishes entering
                        await calm(page, "header .panel")
                        const problem = await page.evaluate(() => {
                            const panel = [...document.querySelectorAll("header .panel")].find(
                                (element) => element.getBoundingClientRect().width > 0,
                            )
                            if (!panel) return "did not open"
                            const rect = panel.getBoundingClientRect()
                            if (rect.right > innerWidth + 1 || rect.left < -1 || rect.bottom > innerHeight + 1)
                                return "off screen"
                            const objects = [...panel.querySelectorAll("img")].map((image) => image.getBoundingClientRect())
                            if (objects.length !== 10) return `shows ${objects.length} of ten pages`
                            if (objects.some((object) => object.width < 60)) return "shows its objects small"
                            // Two that touch would read as one
                            const links = [...panel.querySelectorAll("a")].map((link) => link.getBoundingClientRect())
                            return links.some((a, i) =>
                                links.some(
                                    (b, j) =>
                                        j > i &&
                                        a.left < b.right - 1 &&
                                        b.left < a.right - 1 &&
                                        a.top < b.bottom - 1 &&
                                        b.top < a.bottom - 1,
                                ),
                            )
                                ? "has pages over each other"
                                : ""
                        })
                        if (problem) report(`Discover menu ${problem}`, screen.name)
                        // The arrow keys go along a row and down a column, whatever the row's length on this screen
                        await page.locator("header .trigger").focus()
                        await page.keyboard.press("ArrowDown")
                        const steps = []
                        for (const key of ["ArrowRight", "ArrowDown", "ArrowUp", "ArrowLeft", "End"]) {
                            await page.keyboard.press(key)
                            steps.push(
                                await page.evaluate(() => {
                                    const box = document.activeElement.getBoundingClientRect()
                                    return [
                                        [...document.querySelectorAll("header .panel a")].indexOf(document.activeElement),
                                        Math.round(box.left),
                                    ]
                                }),
                            )
                        }
                        const [right, down, up, left, end] = steps
                        if (right[0] !== 1 || down[1] !== right[1] || down[0] <= 1 || up[0] !== 1 || left[0] !== 0 || end[0] !== 9)
                            report(`Discover menu's arrow keys go astray: ${JSON.stringify(steps)}`, screen.name)
                        await page.keyboard.press("Escape")
                        await page
                            .waitForFunction(
                                () =>
                                    document.querySelector("[data-discover-trigger]")?.getAttribute("aria-expanded") !==
                                    "true",
                                null,
                                { timeout: 5000 },
                            )
                            .catch(() => {})
                        // Move pointer away immediately so hovering over Discover cannot reopen it via the 110 ms hover timer
                        await page.mouse.move(0, 0)
                    } else report("Discover button missing", screen.name)
                    await page.keyboard.press("Control+k")
                    // The search box, once it shows and its dialog has come to rest. One that never shows is reported below
                    if (
                        await page.waitForFunction(searchBox, null, { timeout: 15000 }).then(
                            () => true,
                            () => false,
                        )
                    )
                        await calm(page, ".search-dialog")
                    const search = await (
                        await page.evaluateHandle(searchBox)
                    ).evaluate((input) => {
                        if (!input) return "did not open"
                        const rect = input.getBoundingClientRect()
                        return rect.right > innerWidth + 1 ||
                            rect.left < -1 ||
                            rect.top < -1 ||
                            rect.bottom > innerHeight + 1
                            ? "off screen"
                            : ""
                    })
                    if (search) report(`search ${search}`, screen.name)
                    if (await page.evaluate(() => Boolean(document.querySelector("dialog[open]")))) {
                        await page.keyboard.press("Escape")
                        await page
                            .waitForFunction(() => !document.querySelector("dialog[open]"), null, { timeout: 5000 })
                            .catch(() => {})
                    }
                }
            } finally {
                await context.close()
            }
        })
    })

    part("titles", builtPages, async (pages) => {
        const covered = pages.filter(covers)
        if (covered.length === 0) return
        // Parse the built HTML directly from dist/ inside 1 to 4 persistent about:blank Chromium pages via DOMParser
        const chunkCount = Math.min(4, Math.max(1, Math.ceil(covered.length / 20)))
        const chunks = Array.from({ length: chunkCount }, () => [])
        covered.forEach((route, index) => chunks[index % chunkCount].push(route))
        const distPathOf = (route) =>
            route.endsWith("/") ? resolve("dist", route.slice(1), "index.html") : resolve("dist", route.slice(1))
        await inParallel(chunks, async (chunk) => {
            const { context, page } = await openPage({ width: 1440, height: 900 }, null, {
                webgl: false,
                blankImages: true,
            })
            try {
                for (const route of chunk) {
                    const html = await readFile(distPathOf(route), "utf8")
                    const titles = await page.evaluate(extractTitlesFromHtml, html)
                    for (const violation of findTitleCaseViolations(titles))
                        report(`not in Title Case: ${violation}`, route)
                }
            } finally {
                await context.close()
            }
        })
    })

    part("choice", ["/", "/commands/", "/docs/commands/"], async (pages) => {
        // A press of the switch wins over the system asking for less motion: still with nothing saved, moving after a press and after a reload,
        // on each kind of page, with no moment of the other mode, and still again after a second press
        const { width, height } = sizes.find((candidate) => !candidate.touch && candidate.width >= 1280) ?? sizes[0]
        const open = async (extra, { webgl = true } = {}) => {
            const context = await newContext({ viewport: { width, height }, reducedMotion: "reduce" }, { webgl })
            const page = await context.newPage()
            page.on("pageerror", (error) => report(`page error: ${error.message.slice(0, 120)}`, "choice"))
            // Every mode this page load has shown, from the first moment the body exists
            await page.addInitScript(() => {
                const seen = (window.seenStill = [])
                let started = false
                new MutationObserver(() => {
                    if (!document.body) return
                    if (!started) seen.push(document.documentElement.hasAttribute("data-still"))
                    started = true
                    for (const element of document.querySelectorAll("[data-still]:not(.peek-card)"))
                        if (!seen.includes(element.tagName)) seen.push(element.tagName)
                }).observe(document, {
                    subtree: true,
                    childList: true,
                    attributes: true,
                    attributeFilter: ["data-still"],
                })
            })
            if (extra) await page.addInitScript(extra)
            return { context, page }
        }
        // Whether each moving thing on the page is running, once the header's switch knows the state
        const reading = async (page) => {
            await page.waitForSelector(".motion[data-ready]", { timeout: 30000 })
            // The homepage's scenes are moved by acts, which start once the page has settled. One that never starts is reported below
            await page
                .waitForFunction(
                    () =>
                        document.documentElement.hasAttribute("data-still") ||
                        !document.querySelector(".night [data-act]") ||
                        document.querySelector(".night [data-act-live]"),
                    null,
                    { timeout: 15000 },
                )
                .catch(() => {})
            return page.evaluate(() => {
                const running = (element, subtree = false) =>
                    element.getAnimations({ subtree }).filter((animation) => animation.playState === "running").length >
                    0
                const world = document.querySelector(".night, .docs-night")
                return {
                    still: document.documentElement.hasAttribute("data-still"),
                    held: document.querySelectorAll("[data-still]:not(html):not(.peek-card)").length > 0,
                    checked: document.querySelector(".motion").getAttribute("aria-checked") === "true",
                    logo: running(document.querySelector(".home-waves")),
                    wave: running(document.querySelector(".motion-strip")),
                    // Its own animations, or an act that has brought a scene to life
                    world: running(world, true) || world.querySelector("[data-act-live]") !== null,
                    seen: window.seenStill,
                }
            })
        }
        // The feature pages have no part that keeps a copy of the mode. Their acts end with it instead, which the models part and
        // the watch over endless animations below cover, so there only a part that is still while the page moves is wrong
        const expectMode = (state, moving, where, { copies = !/(^| )\/commands\/$/.test(where) } = {}) => {
            if (state.still === moving)
                report(`<html> has the wrong mode for ${moving ? "a saved press to run" : "still"}`, where)
            if (state.held === moving && (moving || copies))
                report(`a page part has the wrong mode for ${moving ? "a saved press to run" : "still"}`, where)
            if (state.checked !== moving) report(`the switch reads ${state.checked ? "on" : "off"}`, where)
            if (state.logo !== moving) report(`the logo's waves ${moving ? "stand still" : "move"}`, where)
            if (state.wave !== moving) report(`the switch's waves ${moving ? "stand still" : "move"}`, where)
            if (state.world !== moving) report(`the page's world ${moving ? "stands still" : "moves"}`, where)
        }
        // On the homepage, whether the sky has reached the state asked for. The live scene takes over from the frozen frame in its own time
        const skyIs = (page, mode) =>
            page
                .waitForFunction(
                    (want) =>
                        (document.querySelector("[data-hero]").dataset.scene === "live") === (want === "immersive"),
                    mode,
                    { timeout: 60000 },
                )
                .then(
                    () => true,
                    () => false,
                )

        // Nothing is left turning once a page goes still, whichever way it got there. Moving icons are the ones to watch, so each case waits for them
        const forever = (page) =>
            page.evaluate(() =>
                document
                    .getAnimations()
                    .filter(
                        (animation) =>
                            animation.playState === "running" && animation.effect.getTiming().iterations === Infinity,
                    )
                    .map(
                        (animation) =>
                            `${animation.animationName} on ${animation.effect.target.getAttribute("class")?.split(" ")[0]}`,
                    ),
            )
        const iconMoving = (page) =>
            page
                .waitForSelector(".motion[data-ready]", { timeout: 30000 })
                .then(() =>
                    page.waitForFunction(
                        () =>
                            document.querySelector(".companion[data-live] .part[data-move]")?.getAnimations().length >
                            0,
                        null,
                        { timeout: 30000 },
                    ),
                )
                .then(
                    () => true,
                    () => false,
                )
        const expectStopped = async (page, how) => {
            await page
                .waitForFunction(() => document.documentElement.hasAttribute("data-still"), null, { timeout: 15000 })
                .catch(() => report(`<html> isn't still ${how}`, "/commands/"))
            // A frame for the styles to apply, and asked of the animations themselves
            await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
            for (const left of await forever(page)) report(`${left} keeps running ${how}`, "/commands/")
        }

        const tasks = [
            {
                priority: 145,
                webgl: true,
                run: async () => {
                    const { context, page } = await open()
                    try {
                        for (const route of pages) {
                            await page.goto(ctx.site.url + route, { waitUntil: "load" })
                            expectMode(await reading(page), false, `nothing saved ${route}`)
                        }
                        await page.goto(`${ctx.site.url}/`, { waitUntil: "load" })
                        await reading(page)
                        await page.click(".motion")
                        expectMode(await reading(page), true, "after a press /")
                        if (!(await skyIs(page, "immersive"))) report("the hero's sky stays frozen after a press", "/")
                        if ((await page.evaluate((key) => localStorage.getItem(key), experienceKey)) !== "immersive")
                            report("a press isn't saved", "/")
                        for (const route of pages) {
                            await page.goto(ctx.site.url + route, { waitUntil: "load" })
                            const state = await reading(page)
                            expectMode(state, true, `after a reload ${route}`)
                            if (state.seen.some(Boolean))
                                report(
                                    `a saved press to run shows still for a moment: ${state.seen.filter(Boolean).join(",")}`,
                                    route,
                                )
                        }
                        await page.goto(`${ctx.site.url}/`, { waitUntil: "load" })
                        if (!(await skyIs(page, "immersive")))
                            report("the hero's sky stays frozen after a reload with a saved press", "/")
                        await page.click(".motion[data-ready]")
                        expectMode(await reading(page), false, "after a second press /")
                        if (!(await skyIs(page, "still")))
                            report("the hero's sky keeps moving after a second press", "/")
                        for (const route of pages) {
                            await page.goto(ctx.site.url + route, { waitUntil: "load" })
                            const state = await reading(page)
                            expectMode(state, false, `after a second press and a reload ${route}`)
                            if (state.seen[0] !== true) report("a saved still shows motion for a moment", route)
                        }
                    } finally {
                        await context.close()
                    }
                },
            },
            {
                // With storage blocked a press lasts for the page, and the system decides again on the next
                priority: 130,
                webgl: true,
                run: async () => {
                    const blocked = await open(() =>
                        Object.defineProperty(window, "localStorage", {
                            get: () => {
                                throw new DOMException("blocked", "SecurityError")
                            },
                        }),
                    )
                    try {
                        await blocked.page.goto(`${ctx.site.url}/`, { waitUntil: "load" })
                        expectMode(await reading(blocked.page), false, "storage blocked")
                        await blocked.page.click(".motion")
                        expectMode(await reading(blocked.page), true, "storage blocked, after a press")
                        await blocked.page.reload({ waitUntil: "load" })
                        expectMode(await reading(blocked.page), false, "storage blocked, after a reload")
                    } finally {
                        await blocked.context.close()
                    }
                },
            },
            {
                priority: 130,
                run: async () => {
                    const pressed = await open(undefined, { webgl: false })
                    try {
                        await pressed.page.goto(`${ctx.site.url}/commands/`, { waitUntil: "load" })
                        await pressed.page.waitForSelector(".motion[data-ready]", { timeout: 30000 })
                        await pressed.page.click(".motion")
                        if (!(await iconMoving(pressed.page)))
                            report("a moving icon never moved after a press", "/commands/")
                        await pressed.page.click(".motion")
                        await expectStopped(pressed.page, "after a press to run and a press to still")
                    } finally {
                        await pressed.context.close()
                    }
                },
            },
            {
                priority: 130,
                run: async () => {
                    const context = await newContext({ viewport: { width, height } }, { webgl: false })
                    try {
                        const page = await context.newPage()
                        await page.goto(`${ctx.site.url}/commands/`, { waitUntil: "load" })
                        if (!(await iconMoving(page))) report("a moving icon never moved", "/commands/")
                        await page.emulateMedia({ reducedMotion: "reduce" })
                        await expectStopped(page, "after the system asks for less motion")
                    } finally {
                        await context.close()
                    }
                },
            },
            {
                // The system's setting changes while the page's scripts are still on their way
                priority: 130,
                run: async () => {
                    const context = await newContext({ viewport: { width, height } }, { webgl: false })
                    try {
                        const page = await context.newPage()
                        let letThrough = () => {}
                        const held = new Promise((done) => (letThrough = done))
                        await context.route(/\/_astro\/.*\.js$/, async (route) => {
                            await held
                            await route.continue()
                        })
                        // Waiting modules hold up DOMContentLoaded, so this waits for the page's markup instead
                        await page.goto(`${ctx.site.url}/commands/`, { waitUntil: "commit" })
                        await page.waitForSelector(".motion", { state: "attached", timeout: 30000 })
                        await page.emulateMedia({ reducedMotion: "reduce" })
                        letThrough()
                        await page.waitForSelector(".motion[data-ready]", { timeout: 30000 })
                        await expectStopped(page, "after the system asks for less motion while the scripts load")
                    } finally {
                        await context.close()
                    }
                },
            },
        ]

        await inParallel(
            tasks,
            (task) => task.run(),
            (task) => ({ priority: task.priority, webgl: Boolean(task.webgl) }),
        )
    })

    part("noscript", routes, async () => {
        // Without script nothing can read a saved choice, so the system asking for less motion stops everything, and that includes what a * rule can't reach
        const covered = routes.filter(covers)
        const chunks = []
        for (let index = 0; index < covered.length; index += 4) chunks.push(covered.slice(index, index + 4))
        await inParallel(chunks, async (chunk) => {
            const context = await newContext(
                {
                    viewport: { width: 1366, height: 768 },
                    reducedMotion: "reduce",
                    javaScriptEnabled: false,
                    extraHTTPHeaders: { "x-check-blank-images": "1" },
                },
                { webgl: false },
            )
            try {
                const page = await context.newPage()
                for (const route of chunk) {
                    await page.goto(ctx.site.url + route, { waitUntil: "load" })
                    const moving = await page.evaluate(() => ({
                        running: document
                            .getAnimations()
                            .filter((animation) => animation.playState === "running")
                            .map((animation) => animation.animationName ?? animation.transitionProperty),
                        drawn: [...document.querySelectorAll("animate,animateMotion,animateTransform")].filter(
                            (animation) => getComputedStyle(animation.parentElement).display !== "none",
                        ).length,
                        gliding: [...document.querySelectorAll("details")].filter((details) =>
                            getComputedStyle(details, "::details-content")
                                .transitionDuration.split(", ")
                                .some((time) => parseFloat(time) > 0),
                        ).length,
                    }))
                    for (const name of new Set(moving.running))
                        report(`without script ${name} runs under reduced motion`, route)
                    if (moving.drawn)
                        report(
                            `without script ${moving.drawn} SVG animations stay on screen under reduced motion`,
                            route,
                        )
                    if (moving.gliding)
                        report(
                            `without script ${moving.gliding} folding sections glide open under reduced motion`,
                            route,
                        )
                }
            } finally {
                await context.close()
            }
        })
    })

    part("pages", ["/", "/cli/", "/logs/", "/results/", "/no-such-page/"], async () => {
        const tasks = [
            // Nothing in a log panel scrolls, so all of its text has to fit
            ...[320, 390].map((width) => async () => {
                const { context, page } = await openPage({ width, height: 800, touch: true }, "still", { webgl: false })
                try {
                    for (const route of ["/cli/", "/logs/", "/results/"]) {
                        await page.goto(ctx.site.url + route, { waitUntil: "load" })
                        const cut = await page.evaluate(() => {
                            const over = []
                            const range = document.createRange()
                            for (const panel of document.querySelectorAll(".log-panel, .report-panel")) {
                                const edge = panel.getBoundingClientRect().right
                                const walker = document.createTreeWalker(panel, NodeFilter.SHOW_TEXT)
                                while (walker.nextNode()) {
                                    if (!walker.currentNode.textContent.trim()) continue
                                    range.selectNodeContents(walker.currentNode)
                                    const right = Math.max(...[...range.getClientRects()].map((rect) => rect.right))
                                    if (right > edge + 0.5)
                                        over.push(
                                            `${walker.currentNode.textContent.trim().slice(0, 30)} by ${Math.round(right - edge)} px`,
                                        )
                                }
                            }
                            return over
                        })
                        for (const text of cut) report(`a log panel cuts off text: ${text}`, `${width} ${route}`)
                    }
                } finally {
                    await context.close()
                }
            }),

            // From the Discover menu to a page: the painted object goes along, the header stays, a press lands on the new page at
            // once, and in Still the page simply changes
            ...["immersive", "still"].map((mode) => async () => {
                const { context, page } = await openPage({ width: 1366, height: 768 }, mode, { webgl: false })
                try {
                    await page.addInitScript(() => {
                        addEventListener("pagereveal", (event) => {
                            window.change = { on: Boolean(event.viewTransition) }
                            event.viewTransition?.ready.then(
                                () => {
                                    window.change.parts = document
                                        .getAnimations()
                                        .map((animation) => animation.effect.pseudoElement)
                                        .filter((name) => name?.startsWith("::view-transition"))
                                    window.change.press = getComputedStyle(document.documentElement, "::view-transition").pointerEvents
                                },
                                () => (window.change.on = false),
                            )
                            event.viewTransition?.finished.then(() => (window.change.done = true))
                        })
                    })
                    await page.goto(`${ctx.site.url}/results/`, { waitUntil: "load" })
                    await page.waitForSelector(".motion[data-ready]")
                    const place = () =>
                        page.evaluate(() => {
                            const { x, y, width } = document.querySelector(".site-header .home").getBoundingClientRect()
                            return [x, y, width].map(Math.round).join()
                        })
                    const before = await place()
                    await page.click("[data-discover-trigger]")
                    await page.click('header .panel a[href="/logs/"]')
                    await page.waitForURL(`${ctx.site.url}/logs/`)
                    await page.waitForFunction(() => window.change && (!window.change.on || window.change.done), null, { timeout: 15000 })
                    const change = await page.evaluate(() => window.change)
                    if (mode === "still" && change.on) report("Still moves from page to page", "/logs/")
                    if (mode === "immersive") {
                        if (!change.parts?.some((name) => name.includes("(page-object)")))
                            report(`the painted object doesn't travel to its page: ${JSON.stringify(change)}`, "/logs/")
                        if (change.press !== "none") report("the way to the next page catches presses", "/logs/")
                        if (await page.evaluate(() => Boolean(document.querySelector('[style*="view-transition-name"]'))))
                            report("a page keeps the name of its travelling object", "/logs/")
                    }
                    if ((await place()) !== before) report("the header moves from page to page", "/logs/")
                } finally {
                    await context.close()
                }
            }),

            // The lost plane: nothing of its toy loads before it is touched, three stations light the way, and it ends on the home page
            async () => {
                const { context, page } = await openPage({ width: 1366, height: 768 }, "immersive", { webgl: false })
                try {
                    const loaded = []
                    page.on("request", (request) => /paper-plane|p5/.test(request.url()) && loaded.push(request.url()))
                    await page.goto(`${ctx.site.url}/no-such-page/`, { waitUntil: "load" })
                    await page.waitForTimeout(400)
                    if (loaded.length) report(`the lost plane loads ${loaded.length} files before a touch`, "/no-such-page/")
                    await page.getByRole("button", { name: "Guide the Plane Home" }).click()
                    await page.waitForSelector(".air[data-sketch]", { timeout: 30000 })
                    for (let stop = 0; stop < 3; stop++) {
                        const spot = await page.locator("[data-stop]").nth(stop).boundingBox()
                        await page.mouse.move(spot.x + spot.width / 2, spot.y + spot.height / 2, { steps: 5 })
                        await page.waitForFunction(
                            (count) => document.querySelectorAll("[data-stop][data-lit]").length > count || location.pathname === "/",
                            stop,
                            { timeout: 30000 },
                        )
                    }
                    await page.waitForURL(`${ctx.site.url}/`, { timeout: 30000 })
                } catch (error) {
                    report(`the lost plane never comes home: ${String(error.message).split("\n")[0]}`, "/no-such-page/")
                } finally {
                    await context.close()
                }
            },

            // The missing page fills one screen with whatever height its footer wraps to, without a scroll or a gap
            ...[
                { width: 900, height: 700 },
                { width: 1100, height: 700 },
                { width: 1366, height: 768 },
                { width: 2560, height: 1440 },
            ].map((size) => async () => {
                const { context, page } = await openPage(size, "still", { webgl: false })
                try {
                    await page.goto(`${ctx.site.url}/no-such-page/`, { waitUntil: "load" })
                    // Until the page's script has measured its footer the page has the styles' guess, so a busy machine that ran the script late
                    // read the guess as a scroll. Bounded only so a broken page can't hang the run
                    const measured = await page
                        .waitForFunction(
                            () => document.querySelector("[data-lost]")?.style.getPropertyValue("--footer"),
                            null,
                            { timeout: 60000 },
                        )
                        .then(
                            () => true,
                            () => false,
                        )
                    const fit = await page.evaluate(() => ({
                        page: document.documentElement.scrollHeight,
                        screen: innerHeight,
                    }))
                    if (!measured) report("the missing page never measures its footer", `${size.width}x${size.height}`)
                    else if (fit.page > fit.screen + 1)
                        report(
                            `the missing page scrolls by ${fit.page - fit.screen} px`,
                            `${size.width}x${size.height}`,
                        )
                } finally {
                    await context.close()
                }
            }),

            async () => {
                const { context, page } = await openPage({ width: 1366, height: 768 }, "immersive", { webgl: false })
                try {
                    await page.goto(`${ctx.site.url}/`, { waitUntil: "load" })

                    // The demo runs one message at a time, and Send says so
                    await page.locator(".fr-input").scrollIntoViewIfNeeded()
                    await page.waitForFunction(
                        () => Object.keys(document.querySelector(".fr-input")).some((key) => key.startsWith("__react")),
                        null,
                        { timeout: 30000 },
                    )
                    await page.fill(".fr-input", "!ping")
                    // Watched from inside the page, since a slow runner can let the whole run end between two of this script's steps. React
                    // writes busy and disabled in one commit, so each change seen here has both. The draft stays after Send, so only busy can
                    // turn the button off
                    await page.evaluate(() => {
                        const send = document.querySelector(".fr-send")
                        const seen = (window.sendSeen = { busy: false, busyOn: false })
                        new MutationObserver(() => {
                            if (send.dataset.busy === undefined) return
                            seen.busy = true
                            if (!send.disabled) seen.busyOn = true
                        }).observe(send, { attributes: true, attributeFilter: ["data-busy", "disabled"] })
                    })
                    await page.click(".fr-send")
                    await page.waitForFunction(() => window.sendSeen.busy, null, { timeout: 10000 }).catch(() => {})
                    await page.waitForSelector(".fr-send:not([data-busy])", { timeout: 30000 })
                    const sendSeen = await page.evaluate(() => window.sendSeen)
                    if (!sendSeen.busy) report("Send never shows the demo running", "/")
                    if (sendSeen.busyOn) report("Send looks available while the demo runs", "/")
                    if (await page.locator(".fr-send").isDisabled()) report("Send stays off after the demo ends", "/")

                    // The install menu's choices follow the arrow keys, in both groups
                    await page.evaluate(() => scrollTo({ top: 0, behavior: "instant" }))
                    await page.click("[data-pick]")
                    await page.locator('[data-group="pm"] input:checked').focus()
                    const pmBefore = await page.locator('[data-group="pm"] input:checked').inputValue()
                    await page.keyboard.press("ArrowRight")
                    const pmAfter = await page.evaluate(() => ({
                        focused: document.activeElement.value,
                        checked: document.querySelector('[data-group="pm"] input:checked').value,
                        command: document.querySelector("[data-waterline] [data-tool]").textContent,
                    }))
                    if (pmAfter.checked === pmBefore || pmAfter.focused !== pmAfter.checked)
                        report("the install menu's package managers ignore the arrow keys", "/")
                    if (!pmAfter.command.startsWith(pmAfter.checked))
                        report("an arrow key changes the package manager without changing the command", "/")
                    await page.locator('[data-group="mode"] input:checked').focus()
                    await page.keyboard.press("ArrowRight")
                    const modeAfter = await page.evaluate(() => ({
                        focused: document.activeElement.value,
                        checked: document.querySelector('[data-group="mode"] input:checked').value,
                    }))
                    if (modeAfter.checked !== "init" || modeAfter.focused !== "init")
                        report("the install menu's commands ignore the arrow keys", "/")
                } finally {
                    await context.close()
                }
            },
        ]

        await inParallel(tasks, (task) => task())
    })
}
