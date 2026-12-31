import { holdClock } from "../lib.mjs"
import { heroConductorTasks, heroEffectTasks } from "./alive-hero.mjs"
import { frames } from "./runtime.mjs"

// Runs in the page: Holds it just above its end until the selector matches. It scrolls only while the page is somewhere else, after its
// height changed or something moved it, so waiting never resets the 250 ms of rest the footer looks for
const heldAtPageEnd = (selector) => {
    const end = document.documentElement.scrollHeight - innerHeight - 40
    if (Math.abs(scrollY - end) > 2) window.scrollTo({ top: end, behavior: "instant" })
    return document.querySelector(selector)
}

// Returns parallel tasks for docs water continuity, navigation, header scroll/focus behavior, code folding, Discover reflex click and touch feedback
function pageInteractionTasks(ctx, screen) {
    const { sizes, report, openPage } = ctx
    const wide = sizes.find((candidate) => !candidate.touch && candidate.width >= 1680) ?? screen

    return [
        // The docs' water moves by itself and never follows the page's scroll, and rests in Still. No script draws it. Its bubbles rise
        // in the gap beside the outline and the outer margins on wide screens
        ...[
            ["immersive", true],
            ["still", false],
        ].map(([mode, moves]) => ({
            priority: 170,
            run: async () => {
                const { context, page } = await openPage(wide, mode, { webgl: false })
                try {
                    await page.goto(`${ctx.site.url}/docs/commands/`, { waitUntil: "load" })
                    const night = await page.evaluate(() => {
                        const box = document.querySelector("[data-night]")
                        const running = box.getAnimations({ subtree: true })
                        return {
                            running: running.length,
                            tied: running.filter((animation) => !(animation.timeline instanceof DocumentTimeline))
                                .length,
                            canvases: box.querySelectorAll("canvas").length,
                            bubbles: running.filter((animation) => animation.effect.target.matches(".docs-bubble"))
                                .length,
                        }
                    })
                    if (Boolean(night.running) !== moves)
                        report(moves ? "the docs' water doesn't move" : "the docs' water moves in Still", mode)
                    if (night.tied) report("something in the docs' background follows the scroll", mode)
                    if (night.canvases)
                        report("the docs' background draws on a canvas, which costs the page work on every frame", mode)
                    if (moves && !night.bubbles) report("the docs' water has no crystal bubbles", mode)
                } finally {
                    await context.close()
                }
            },
        })),

        // A link takes the page past whole sections. The train does not race after it, it stands at its place once the page has arrived. And a
        // painted object does what it does to its end, however often it is pressed meanwhile
        {
            priority: 175,
            run: async () => {
                const { context, page } = await openPage(wide, "immersive", { webgl: false })
                try {
                    await page.goto(`${ctx.site.url}/`, { waitUntil: "load" })
                    await page.waitForFunction(() => document.querySelector("[data-train]").dataset.running !== undefined, null, { timeout: 20000 })
                    const raced = await page.evaluate(async () => {
                        const train = document.querySelector("[data-train]")
                        const engine = train.querySelector("[data-engine]")
                        const frame = () => new Promise((done) => requestAnimationFrame(done))
                        document.querySelector("a.dream").click()
                        const places = []
                        for (let rested = 0, last = scrollY, tries = 0; rested < 90 && tries < 1200; tries++) {
                            await frame()
                            rested = scrollY === last && scrollY > innerHeight ? rested + 1 : 0
                            last = scrollY
                            const shown = Number(getComputedStyle(train).opacity) * Number(getComputedStyle(engine).opacity)
                            if (shown > 0.1 && scrollY > innerHeight * 1.5) places.push(Math.round(engine.getBoundingClientRect().top))
                        }
                        return { seen: places.length, way: Math.max(...places) - Math.min(...places) }
                    })
                    if (!raced.seen) report("the train isn't there after a link to a section", "/")
                    else if (raced.way > 60) report(`the train races ${raced.way} px after a link to a section`, "/")
                    const hops = await page.evaluate(async () => {
                        const figure = document.querySelector('[data-toy="neonflux-bot"]')
                        const whole = figure.querySelector("[data-whole]")
                        const wait = (time) => new Promise((done) => setTimeout(done, time))
                        for (let tries = 0; figure.dataset.passing !== undefined && tries < 60; tries++) await wait(100)
                        let count = 0
                        const animate = whole.animate
                        whole.animate = function (...how) {
                            count++
                            return animate.apply(this, how)
                        }
                        for (let press = 0; press < 12; press++) {
                            figure.click()
                            await wait(70)
                        }
                        for (let tries = 0; (!count || figure.dataset.passing !== undefined) && tries < 80; tries++) await wait(100)
                        return count
                    })
                    if (hops !== 1) report(`twelve quick presses make the NeonFlux bot jump ${hops} times`, "/")
                } finally {
                    await context.close()
                }
            },
        },

        // The water carries on across a page change instead of starting over: from one page to the next, it has moved on by exactly the
        // time between them, whichever page it is on
        {
            priority: 180,
            run: async () => {
                const { context, page } = await openPage(screen, "immersive", { webgl: false })
                try {
                    const reading = () =>
                        page.evaluate(() => {
                            const [sway] = document.querySelector(".ray-b").getAnimations()
                            return { water: sway.currentTime - sway.effect.getTiming().delay, at: Date.now() }
                        })
                    await page.goto(`${ctx.site.url}/docs/commands/`, { waitUntil: "load" })
                    const before = await reading()
                    // About time itself: The water has to run a while for a restart to show, and a longer wait on a busy machine only makes
                    // a restart plainer, since the reading compares the water with the page's own clock
                    await page.waitForTimeout(3000)
                    await page.goto(`${ctx.site.url}/docs/messages/`, { waitUntil: "load" })
                    const after = await reading()
                    const off = after.water - before.water - (after.at - before.at)
                    if (Math.abs(off) > 1000)
                        report(
                            `the docs' water doesn't carry on across a page change: ${Math.round(off)} ms off`,
                            "/docs/messages/",
                        )
                } finally {
                    await context.close()
                }
            },
        },

        // Back and Forward return the reader to where they were, with the header as it was
        {
            priority: 170,
            run: async () => {
                const { context, page } = await openPage(screen, "immersive", { webgl: false })
                try {
                    await page.goto(`${ctx.site.url}/docs/create-a-bot/`, { waitUntil: "load" })
                    await page.locator('.docs-side a[href*="/docs/quick-start"]').first().click()
                    await page.waitForURL("**/docs/quick-start/")
                    await page.goBack({ waitUntil: "load" })
                    await page.goForward({ waitUntil: "load" })
                    // The scroll the browser restores and the header's answer to it have both run after two frames
                    await frames(page)
                    const place = await page.evaluate(() => ({
                        y: scrollY,
                        hidden: document.querySelector(".site-header").hasAttribute("data-hidden"),
                    }))
                    if (place.y !== 0 || place.hidden)
                        report(
                            `Forward lands at ${Math.round(place.y)} px with the header ${place.hidden ? "hidden" : "shown"}, not where the reader left`,
                            "/docs/quick-start/",
                        )
                } finally {
                    await context.close()
                }
            },
        },

        // The header goes after one scroll down, on any kind of page, and comes back on the way up
        ...["/", "/commands/", "/docs/commands/"].map((route) => ({
            priority: 175,
            run: async () => {
                const { context, page } = await openPage(screen, "immersive", { webgl: false })
                try {
                    await page.goto(ctx.site.url + route, { waitUntil: "load" })
                    await page.mouse.move(screen.width / 2, screen.height / 2)
                    // Waits for the state itself, up to well past any hold-up from the 3D sky's start, so a slow frame can't fail it
                    const reaches = (hidden) =>
                        page
                            .waitForFunction(
                                (want) => document.querySelector(".site-header").hasAttribute("data-hidden") === want,
                                hidden,
                                { timeout: 15000 },
                            )
                            .then(
                                () => true,
                                () => false,
                            )
                    await page.mouse.wheel(0, 100)
                    if (!(await reaches(true))) report("the header stays after the first scroll down", route)
                    await page.mouse.wheel(0, -60)
                    if (!(await reaches(false))) report("the header doesn't come back on the way up", route)
                } finally {
                    await context.close()
                }
            },
        })),

        // The train's engine comes when the dive into the night has ended. On the way back up it leaves as soon as that starts, at the
        // line's end where it came. Left standing on the page, it once slid out of the screen while the line went without it
        {
            priority: 180,
            webgl: true,
            run: async () => {
                const { context, page } = await openPage(wide, "immersive")
                try {
                    await page.goto(`${ctx.site.url}/`, { waitUntil: "load" })
                    await page.mouse.move(wide.width / 2, wide.height / 2)
                    // The dive is the 3D hero's, and the train runs once the line is drawn
                    await page.waitForFunction(
                        () => document.querySelector("[data-train]").dataset.running !== undefined && document.querySelector("[data-hero] canvas"),
                        null,
                        { timeout: 60000 },
                    )
                    await page.mouse.wheel(0, 120)
                    const came = await page
                        .waitForFunction(
                            () => {
                                const engine = document.querySelector("[data-engine]")
                                return document.documentElement.dataset.heroGliding === undefined && getComputedStyle(engine).opacity === "1"
                            },
                            null,
                            { timeout: 30000 },
                        )
                        .then(
                            () => true,
                            () => false,
                        )
                    if (!came) return report("the train doesn't come after the dive from the hero", "/")
                    const kept = page.evaluate(
                        () =>
                            new Promise((done) => {
                                const engine = document.querySelector("[data-engine]")
                                const night = document.querySelector("[data-night]")
                                const until = performance.now() + 15000
                                let astray = 0
                                let joined = false
                                // Told by the page itself, since on a slow machine the whole way can fit between two frames
                                let started = false
                                window.addEventListener("fluxerly:hero-glide", () => (started ||= document.documentElement.dataset.heroGliding === "up"))
                                const look = () => {
                                    const up = document.documentElement.dataset.heroGliding === "up"
                                    if ((started && !up) || performance.now() > until) return done({ astray: Math.round(astray), joined, started })
                                    if (up) {
                                        joined ||= engine.dataset.joined !== undefined
                                        // The page has just moved on in this frame, and hears of its scroll only in the next one
                                        window.dispatchEvent(new Event("scroll"))
                                        // The line ends at 0.72 of the screen's height, or where it starts once that is further down
                                        const end = Math.max(innerHeight * 0.72, night.getBoundingClientRect().top)
                                        if (Number(getComputedStyle(engine).opacity) > 0.05) astray = Math.max(astray, engine.getBoundingClientRect().top - end)
                                    }
                                    requestAnimationFrame(look)
                                }
                                look()
                            }),
                    )
                    await page.mouse.wheel(0, -120)
                    const { astray, joined, started } = await kept
                    if (!started) return report("a scroll up from below the hero doesn't lead back to it", "/")
                    if (joined || astray > 40) report(`the train doesn't leave with the line on the way up to the hero, it ${joined ? "stays" : `stands ${astray} px below the line's end`}`, "/")
                } finally {
                    await context.close()
                }
            },
        },

        // On an open foldable a finger moves between the hero and the first section as the wheel does. However short the swipe, the
        // dive never rests halfway, where the reflections are gone and nothing has come yet
        ...sizes
            .filter(({ name }) => name === "fold-8-ultra-main")
            .map((fold) => ({
                priority: 175,
                webgl: true,
                run: async () => {
                    const { context, page } = await openPage({ ...fold, dpr: 1 }, "immersive")
                    try {
                        await page.goto(`${ctx.site.url}/`, { waitUntil: "load" })
                        await page.waitForSelector("[data-hero][data-scene-settled]", { timeout: 60000 })
                        const cdp = await context.newCDPSession(page)
                        const swipe = async (up, { rest = true } = {}) => {
                            const send = (type, y) =>
                                cdp.send("Input.dispatchTouchEvent", { type, touchPoints: y === undefined ? [] : [{ x: fold.width / 3, y, id: 1 }] })
                            const from = up > 0 ? fold.height * 0.7 : fold.height * 0.3
                            await send("touchStart", from)
                            for (let step = 1; step <= 6; step++) await send("touchMove", from - (up * step) / 6)
                            await send("touchEnd")
                            return rest ? resting() : undefined
                        }
                        // Where the page has stood for a while with no glide under way
                        const resting = () =>
                            page.evaluate(
                                () =>
                                    new Promise((done) => {
                                        let last = -1
                                        let since = performance.now()
                                        const look = () => {
                                            if (scrollY !== last || document.documentElement.dataset.heroGliding !== undefined) {
                                                last = scrollY
                                                since = performance.now()
                                            }
                                            if (performance.now() - since > 450) done(Math.round(scrollY))
                                            else requestAnimationFrame(look)
                                        }
                                        look()
                                    }),
                            )
                        const wrong = (what, y) => report(`${what}, the page rests at ${y} px`, "/")
                        const land = await swipe(30)
                        if (land < fold.height * 0.4) return wrong("a short swipe down from the hero doesn't lead to the first section", land)
                        const back = await swipe(-30)
                        if (back !== 0) wrong("a short swipe up from the first section doesn't lead back to the hero", back)
                        await swipe(30, { rest: false })
                        await page.touchscreen.tap(fold.width * 0.8, fold.height * 0.6)
                        const tapped = await resting()
                        if (tapped !== land) wrong("a tap during the dive stops it halfway", tapped)
                        const on = await swipe(200)
                        if (on < land + 80) wrong("a swipe on from the first section doesn't scroll the page", on)
                        // The browser scrolls this one itself, from below the first section into the water
                        const into = await swipe(land - on - fold.height * 0.25)
                        if (into !== 0 && into !== land) wrong("a swipe from further down comes to rest halfway into the water", into)
                    } finally {
                        await context.close()
                    }
                },
            })),

        // The focus a click leaves on the motion switch lets the header go. Keyboard focus keeps it
        {
            priority: 180,
            run: async () => {
                const { context, page } = await openPage(screen, "immersive", { webgl: false })
                try {
                    await page.goto(`${ctx.site.url}/`, { waitUntil: "load" })
                    const header = page.locator(".site-header")
                    const motion = header.locator(".motion[data-ready]")
                    const hidden = (want) =>
                        page
                            .waitForFunction(
                                (value) => document.querySelector(".site-header").hasAttribute("data-hidden") === value,
                                want,
                                { timeout: 15000 },
                            )
                            .then(
                                () => true,
                                () => false,
                            )
                    await motion.click()
                    await page.mouse.move(screen.width / 2, screen.height / 2)
                    await page.mouse.wheel(0, 100)
                    if (!(await hidden(true)))
                        report("the header stays after clicking the motion switch and scrolling down", "/")
                    // A fresh page for the keyboard, because the header hiding took the focus off the switch
                    await page.reload({ waitUntil: "load" })
                    await motion.waitFor()
                    // A reload can restore the old position, so the page starts from the top before the keyboard moves
                    await page.evaluate(() => scrollTo({ top: 0, behavior: "instant" }))
                    await page.waitForFunction(() => scrollY === 0)
                    for (
                        let press = 0;
                        press < 20 && !(await motion.evaluate((element) => element === document.activeElement));
                        press += 1
                    )
                        await page.keyboard.press("Tab")
                    if (
                        !(await motion.evaluate(
                            (element) => element === document.activeElement && element.matches(":focus-visible"),
                        ))
                    )
                        report("the motion switch can't be reached with the keyboard", "/")
                    await page.mouse.move(screen.width / 2, screen.height / 2)
                    await page.mouse.wheel(0, 100)
                    await page.waitForFunction(() => scrollY > 12)
                    // The scroll event and the frame that handles it have both run after two more frames
                    await page.evaluate(
                        () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
                    )
                    if (await header.evaluate((element) => element.hasAttribute("data-hidden")))
                        report("the header leaves while the keyboard is on the motion switch", "/")
                } finally {
                    await context.close()
                }
            },
        },

        // A long code block starts short, opens and closes with its button, and copies whole. A line never frames a thing from both sides
        {
            priority: 170,
            run: async () => {
                const { context, page } = await openPage(screen, "still", { webgl: false })
                try {
                    await context.grantPermissions(["clipboard-read", "clipboard-write"])
                    await page.goto(`${ctx.site.url}/docs/examples/`, { waitUntil: "load" })
                    const button = page.locator(".code-more:visible").first()
                    const frame = button.locator("xpath=ancestor::figure")
                    const height = async () => (await frame.boundingBox()).height
                    const closed = await height()
                    if (closed > 700)
                        report(`a long code block starts ${Math.round(closed)} px tall`, "/docs/examples/")
                    await button.click()
                    const opened = await height()
                    if (opened < closed + 300) report("a long code block's button doesn't open it", "/docs/examples/")
                    await button.click()
                    if (Math.abs((await height()) - closed) > 1)
                        report("a long code block's button doesn't close it", "/docs/examples/")
                    const lines = Number((await button.textContent()).match(/\d+/)?.[0])
                    await frame.locator("[data-copy]").click()
                    const copied = await page.evaluate(() => navigator.clipboard.readText())
                    if (copied.split("\n").length !== lines)
                        report(
                            `copying a long code block gave ${copied.split("\n").length} of its ${lines} lines`,
                            "/docs/examples/",
                        )
                    if (/Show All|Show Less/.test(copied))
                        report("copying a long code block includes its button", "/docs/examples/")
                } finally {
                    await context.close()
                }
            },
        },
        {
            priority: 170,
            run: async () => {
                const { context, page } = await openPage(screen, "still", { webgl: false })
                try {
                    for (const route of ["/docs/examples/", "/docs/logging/", "/docs/api/tasks/"]) {
                        await page.goto(ctx.site.url + route, { waitUntil: "load" })
                        const framed = await page.evaluate(() =>
                            [...document.querySelectorAll(".docs-main *")]
                                .filter((element) => {
                                    const style = getComputedStyle(element)
                                    return (
                                        !element.closest("table") &&
                                        element.getBoundingClientRect().height > 20 &&
                                        parseFloat(style.borderTopWidth) >= 1 &&
                                        parseFloat(style.borderBottomWidth) >= 1 &&
                                        style.borderTopStyle !== "none" &&
                                        style.borderBottomStyle !== "none" &&
                                        style.borderTopColor !== "rgba(0, 0, 0, 0)" &&
                                        style.borderBottomColor !== "rgba(0, 0, 0, 0)"
                                    )
                                })
                                .map((element) => element.className),
                        )
                        for (const name of new Set(framed)) report(`two lines frame one thing: ${name}`, route)
                    }
                } finally {
                    await context.close()
                }
            },
        },

        // A page change never goes blank. The browser's own page transitions did, for their whole length and now and then, whenever
        // the page being left had animations running while its picture was taken. So it holds still for that moment: 4 of 40
        // changes were blank without, none of 190 with it. A page come back to moves again
        ...[
            ["/docs/commands/", '.docs-side a[href*="/docs/messages"]', "/docs/messages/"],
            ["/commands/", '.site-header .nav-item[href="/docs/"]', "/docs/"],
        ].map(([from, link, to]) => ({
            priority: 170,
            run: async () => {
                const { context, page } = await openPage(screen, "immersive", { webgl: false })
                try {
                    await page.goto(ctx.site.url + from, { waitUntil: "load" })
                    // Added after the page's own listener, so it reads the page the way its picture is taken
                    const moving = await page.evaluate(() => {
                        const running = () =>
                            document
                                .getAnimations()
                                .filter((animation) => animation instanceof CSSAnimation && animation.playState === "running").length
                        addEventListener("pageswap", (event) =>
                            sessionStorage.setItem("left", JSON.stringify({ taken: Boolean(event.viewTransition), running: running() })),
                        )
                        return running()
                    })
                    if (!moving) report("nothing moves on the page to leave, so the check proves nothing", from)
                    await page.locator(link).first().click()
                    await page.waitForURL(`**${to}`)
                    const left = await page.evaluate(() => JSON.parse(sessionStorage.getItem("left")))
                    if (left?.taken && left.running)
                        report(`${left.running} animations run while a page's picture is taken, which can leave the change blank`, from)
                    await page.goBack()
                    await page.waitForURL(`**${from}`)
                    const back = await page.waitForFunction(
                        () =>
                            !document.documentElement.hasAttribute("data-leaving") &&
                            document
                                .getAnimations()
                                .some((animation) => animation instanceof CSSAnimation && animation.playState === "running"),
                        null,
                        { timeout: 15000 },
                    ).then(
                        () => true,
                        () => false,
                    )
                    if (!back) report("a page come back to stays held", from)
                } finally {
                    await context.close()
                }
            },
        })),

        // No code block anywhere in the docs is long and uncut, and its two languages are cut alike
        {
            priority: 170,
            run: async () => {
                const { context, page } = await openPage(screen, "still", { webgl: false })
                try {
                    for (const route of [
                        "/docs/api/effect-testing/testing/",
                        "/docs/api/effect/client-and-lifecycle/",
                        "/docs/logging/",
                        "/docs/examples/",
                    ]) {
                        await page.goto(ctx.site.url + route, { waitUntil: "load" })
                        const result = await page.evaluate(() => ({
                            uncut: [...document.querySelectorAll(".docs-main pre")].filter(
                                (pre) => pre.querySelectorAll(".line").length > 28 && !pre.querySelector(".code-rest"),
                            ).length,
                            uneven: [...document.querySelectorAll(".code-frame")].filter(
                                (frame) =>
                                    new Set(
                                        [...frame.querySelectorAll("[data-copy-text]")].map((variant) =>
                                            Boolean(variant.querySelector(".code-rest")),
                                        ),
                                    ).size > 1,
                            ).length,
                        }))
                        if (result.uncut) report(`${result.uncut} long code blocks aren't cut`, route)
                        if (result.uneven) report(`${result.uneven} code blocks are cut in one language only`, route)
                    }
                } finally {
                    await context.close()
                }
            },
        },

        // With every picture still on its way the hero already has its words, its install row and the conductor's preview
        {
            priority: 170,
            run: async () => {
                const { context, page } = await openPage(screen, "immersive", { webgl: false })
                try {
                    await context.route(/\.(?:avif|webp|png|jpg)(\?|$)/, () => {})
                    await page.goto(`${ctx.site.url}/`, { waitUntil: "domcontentloaded" })
                    const hero = await page.evaluate(() => {
                        const seen = (selector) => {
                            const element = document.querySelector(selector)
                            return (
                                element && element.checkVisibility({ visibilityProperty: true, opacityProperty: true })
                            )
                        }
                        return {
                            words: seen("[data-hero-text]"),
                            install: seen("[data-waterline]"),
                            preview:
                                getComputedStyle(document.querySelector("[data-conductor]"), "::before").opacity ===
                                "1",
                        }
                    })
                    for (const [part, there] of Object.entries(hero))
                        if (!there) report(`the hero holds back its ${part} until the pictures come`, "/")
                } finally {
                    await context.close()
                }
            },
        },

        // A click right after hovering opened the Discover menu is a reflex and leaves it open. A later click closes it. The
        // page's clock stands still between the steps, so a slow machine can't turn the reflex click into a later one. It
        // starts at a set time and stops two load limits later, so however slow the load, the stop is never in the past. A
        // load past its limit fails as a load
        {
            priority: 180,
            run: async () => {
                const loadLimit = 60_000
                const start = Date.UTC(2026, 0, 1)
                const { context, page } = await openPage(screen, "immersive", { webgl: false })
                try {
                    await page.clock.install({ time: start })
                    await page.goto(`${ctx.site.url}/commands/`, { waitUntil: "load", timeout: loadLimit })
                    await page.clock.pauseAt(start + 2 * loadLimit)
                    const trigger = page.locator("[data-discover-trigger]")
                    const open = () => trigger.getAttribute("aria-expanded")
                    await trigger.hover()
                    // Past the pause before hovering opens the menu
                    await page.clock.runFor(120)
                    if ((await open()) !== "true") report("hovering doesn't open the Discover menu", "/commands/")
                    await trigger.click()
                    if ((await open()) !== "true")
                        report("a reflex click closes the Discover menu that hovering just opened", "/commands/")
                    await page.clock.runFor(900)
                    await trigger.click()
                    if ((await open()) !== "false")
                        report("a later click doesn't close the Discover menu", "/commands/")
                } finally {
                    await context.close()
                }
            },
        },

        // Controls don't shrink under a finger on a touch screen
        {
            priority: 170,
            run: async () => {
                const { context, page } = await openPage({ width: 390, height: 844, touch: true }, "immersive", {
                    webgl: false,
                })
                try {
                    await page.goto(`${ctx.site.url}/docs/commands/`, { waitUntil: "load" })
                    const shrinking = await page.evaluate(() => {
                        const walk = (rules) =>
                            [...rules].flatMap((rule) =>
                                rule.selectorText
                                    ? [rule]
                                    : !rule.cssRules || (rule.media && !matchMedia(rule.media.mediaText).matches)
                                      ? []
                                      : walk(rule.cssRules),
                            )
                        return [...document.styleSheets]
                            .flatMap((sheet) => walk(sheet.cssRules))
                            .filter(
                                (rule) =>
                                    rule.selectorText?.includes(":active") &&
                                    (rule.style.scale || /scale/.test(rule.style.transform)),
                            )
                            .map((rule) => rule.selectorText)
                    })
                    for (const selector of shrinking) report(`a control shrinks under a finger: ${selector}`, "touch")
                } finally {
                    await context.close()
                }
            },
        },
    ]
}

// Returns parallel tasks for page-end black hole fallback layers, eyes glide, shader sharing, scroll deferral and Still mode
function endingBlackHoleTasks(ctx, screen, getSharp) {
    const { report, openPage } = ctx

    return [
        // Without WebGL the page end's black hole moves as plain layers, as it did before the hero's shader drew it,
        // and the light stays on the rim that is painted. With its head where the hole has no rim, it adds nothing
        {
            priority: 185,
            run: async () => {
                const sharp = await getSharp()
                const { context, page } = await openPage(screen, "immersive", { webgl: false })
                try {
                    await page.goto(`${ctx.site.url}/`, { waitUntil: "load" })
                    const living = await page
                        .waitForFunction(heldAtPageEnd, ".alive[data-live]", { timeout: 60000, polling: 100 })
                        .then(
                            () => true,
                            () => false,
                        )
                    if (!living) {
                        const [asked, short] = await page.evaluate(() => [
                            document.querySelector("[data-ending-alive]").dataset.loading !== undefined,
                            Math.round(document.documentElement.scrollHeight - innerHeight - scrollY),
                        ])
                        report(
                            `the living parts at the end of the page never show, ${asked ? "though they were asked for" : "and were never asked for"}, ${short} px above the end`,
                            "/",
                        )
                        return
                    }
                    // Once it has found it can't draw the hole, it says so
                    const decided = await page
                        .waitForSelector("[data-ending-alive][data-hole]", { state: "attached", timeout: 30000 })
                        .then(
                            () => true,
                            () => false,
                        )
                    const layers = await page.evaluate(() => ({
                        drawn: Boolean(document.querySelector("[data-ending-face]")),
                        hole: document.querySelector("[data-ending-alive]").dataset.hole,
                        turning: document.querySelector(".hole-ring").getAnimations().length,
                    }))
                    const asLayers = decided && !layers.drawn && layers.hole === "layers" && layers.turning > 0
                    if (!asLayers) report("without WebGL the page end's black hole doesn't move as plain layers", "/")
                    const headBelow =
                        asLayers &&
                        (await page.evaluate(() => {
                            for (const animation of document.getAnimations()) animation.pause()
                            const [turning] = document.querySelector(".hole-ring").getAnimations()
                            turning.currentTime = (turning.effect.getTiming().duration * 200) / 360
                            return true
                        }))
                    if (headBelow) {
                        await frames(page)
                        const angle = await page.locator(".hole-ring").evaluate((ring) => {
                            const m = new DOMMatrix(getComputedStyle(ring).transform)
                            return (Math.atan2(m.b, m.a) * 180 / Math.PI + 360) % 360
                        })
                        if (Math.abs(angle - 200) > 1) report(`The fallback rim stopped turning at ${angle.toFixed(1)} degrees`, "/")
                        const box = await page.locator(".hole-rim").boundingBox()
                        const picture = async () =>
                            sharp(await page.screenshot({ clip: box }))
                                .removeAlpha()
                                .raw()
                                .toBuffer()
                        await frames(page)
                        const lit = await picture()
                        await page.addStyleTag({ content: ".hole-ring{visibility:hidden!important}" })
                        await frames(page)
                        const dark = await picture()
                        let added = 0
                        for (let i = 0; i < lit.length; i++) added += Math.abs(lit[i] - dark[i])
                        if (added / lit.length > 0.4)
                            report(
                                `the black hole's light runs where no rim is painted: ${(added / lit.length).toFixed(1)} levels`,
                                "/",
                            )
                    }

                    // The page end's conductor glides from one look to the next. Stepped through its own time a frame at a time, so a jump shows
                    // whatever the machine's speed
                    const eyesJump = await page.evaluate(() => {
                        const looks = document.querySelector(".alive[data-live] .looks")
                        const [look] = looks.getAnimations()
                        let last = null
                        let jump = 0
                        for (let at = 0; at <= look.effect.getTiming().duration; at += 1000 / 60) {
                            look.currentTime = at
                            const moved = new DOMMatrix(getComputedStyle(looks).transform)
                            if (last) jump = Math.max(jump, Math.hypot(moved.m41 - last.m41, moved.m42 - last.m42))
                            last = moved
                        }
                        return jump
                    })
                    if (eyesJump > 1.5)
                        report(`the page end's conductor's eyes jump ${eyesJump.toFixed(1)} px in one frame`, "/")
                } finally {
                    await context.close()
                }
            },
        },

        // The page end's black hole is drawn by the hero's own face shader and moves while the site moves. Only one face moves at a time:
        // with both on screen, the page end's holds while the hero's moves. Still lets it go. The page's CSS motion is paused for the
        // pictures, so only the shader can change them, and each wait is for a change to show, never a fixed time
        {
            priority: 215,
            webgl: true,
            run: async () => {
                const sharp = await getSharp()
                const { context, page } = await openPage(screen, "immersive")
                try {
                    await page.goto(`${ctx.site.url}/`, { waitUntil: "load" })
                    const heroFace = await page
                        .waitForSelector("[data-face-slot] canvas[data-on]", { timeout: 60000 })
                        .then(
                            () => true,
                            () => false,
                        )
                    await page
                        .waitForFunction(
                            heldAtPageEnd,
                            // Faded in over the plain layers, which have gone, so the fade can't pass for motion
                            "[data-ending-alive][data-hole='live'] [data-ending-face][data-on]",
                            { timeout: 60000, polling: 100 },
                        )
                        .catch(() => {})
                    // A non-passive listener on window would force every wheel event and swipe through the
                    // main thread even here, far beyond the hero's scroll interaction.
                    const cdp = await context.newCDPSession(page)
                    try {
                        const { result } = await cdp.send("Runtime.evaluate", { expression: "window" })
                        const { listeners } = await cdp.send("DOMDebugger.getEventListeners", { objectId: result.objectId, depth: 0 })
                        for (const { type, passive } of listeners)
                            if (/^(wheel|touchmove)$/.test(type) && !passive) report(`A blocking ${type} listener is still attached at the footer`, "/")
                    } finally {
                        await cdp.detach()
                    }
                    const shaders = await page.evaluate(() => {
                        const sources = (canvas) => {
                            const gl = canvas?.getContext("webgl2")
                            const program = gl?.getParameter(gl.CURRENT_PROGRAM)
                            return program
                                ? gl
                                      .getAttachedShaders(program)
                                      .filter(
                                          (shader) =>
                                              gl.getShaderParameter(shader, gl.SHADER_TYPE) === gl.FRAGMENT_SHADER,
                                      )
                                      .map((shader) => gl.getShaderSource(shader))[0]
                                : null
                        }
                        return {
                            ending: sources(document.querySelector("[data-ending-face][data-on]")),
                            hero: sources(document.querySelector("[data-face-slot] canvas")),
                        }
                    })
                    // Its own lines are the hero's, after HOLE_ONLY and the precision three.js puts before them
                    const body = shaders.ending?.split("precision highp float;\n")[1]
                    if (!heroFace)
                        report(
                            "the hero's face never comes alive, so the page end's black hole can't be compared with it",
                            "/",
                        )
                    else if (!shaders.ending) report("the page end's black hole is not drawn by a shader", "/")
                    else if (!shaders.ending.startsWith("#define HOLE_ONLY") || !body || !shaders.hero?.includes(body))
                        report("the page end's black hole is drawn by a shader other than the hero's face", "/")
                    else {
                        const shot = async (selector, from, to) => {
                            const box = await page.locator(selector).boundingBox()
                            const clip = {
                                x: box.x + box.width * from[0],
                                y: box.y + box.height * from[1],
                                width: box.width * (to[0] - from[0]),
                                height: box.height * (to[1] - from[1]),
                            }
                            return sharp(await page.screenshot({ clip }))
                                .removeAlpha()
                                .raw()
                                .toBuffer()
                        }
                        const change = (a, b) => {
                            let sum = 0
                            for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i])
                            return a.length === b.length ? sum / a.length : Infinity
                        }
                        // The hole and the glass round it, which is opaque, so nothing behind the canvas shows
                        const hole = () => shot(".hole-face", [0.2, 0.62], [0.8, 0.92])
                        const heroHole = () => shot("[data-face-slot]", [0.2, 0.62], [0.8, 0.92])
                        // Bounded by a time far past a slow machine's frames, only so a broken page can't hang the run
                        const changes = async (picture, from) => {
                            for (const until = Date.now() + 20000; Date.now() < until;)
                                if (change(from, await picture()) > 0.3) return true
                            return false
                        }
                        // Keyframes only: the header's slide back in when the page goes up is a transition, and it must run
                        await page.evaluate(() => {
                            for (const animation of document.getAnimations())
                                if (animation instanceof CSSAnimation) animation.pause()
                        })
                        if (!(await changes(hole, await hole())))
                            report("the page end's black hole stands still while the site moves", "/")

                        // Back at the top with the page end held on screen too
                        await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }))
                        await page.addStyleTag({
                            // CSS animations are recreated when the footer comes back into view.
                            // Hold their position too, so both samples measure only the WebGL shader.
                            content: ".ending{position:fixed!important;left:0;right:0;bottom:0;z-index:50}.ending *{animation-play-state:paused!important}",
                        })
                        const shown = await page.evaluate(() => {
                            const box = document.querySelector(".hole-face").getBoundingClientRect()
                            return (
                                box.top >= 0 &&
                                box.bottom <= innerHeight &&
                                document.querySelector("[data-face-slot]").getBoundingClientRect().bottom > 0
                            )
                        })
                        if (!shown) report("the check can't put both faces on screen at once", "/")
                        else {
                            // Once the hero's face has moved, its turn has come. From then the page end's must stay as it is while the hero's moves on
                            const heroMoves = await changes(heroHole, await heroHole())
                            const held = await hole()
                            const heroMovesOn = await changes(heroHole, await heroHole())
                            const drift = change(held, await hole())
                            if (!heroMoves || !heroMovesOn) report("the hero's face stands still on screen", "/")
                            else if (drift > 0.05)
                                report(
                                    `two faces move at once: the page end's black hole changes by ${drift.toFixed(2)} levels while the hero's moves`,
                                    "/",
                                )
                        }

                        await page.waitForSelector(".site-header:not([data-hidden]) .motion[data-ready]", {
                            timeout: 15000,
                        })
                        await page.click(".motion[data-ready]")
                        const gone = await page
                            .waitForFunction(() => !document.querySelector("[data-ending-face]"), null, {
                                timeout: 15000,
                            })
                            .then(
                                () => true,
                                () => false,
                            )
                        if (!gone) report("the page end's black hole keeps drawing after a press to Still", "/")
                    }
                } finally {
                    await context.close()
                }
            },
        },

        // Starting the page end's shader costs long frames, so its context, its program and each picture it takes in wait until the
        // page rests from scrolling, also when scrolling starts again while its code or pictures are on their way. Its code is held
        // until scrolling has started again, then let through while the scrolling goes on. Its pictures' decoding is held the same way
        // once it has its context. Time is the page's fake clock, moved a tenth of a second after each scroll, so only the page's own
        // rules decide when it rests, however busy the machine is
        {
            priority: 210,
            webgl: true,
            run: async () => {
                const route = "/commands/"
                const { context, page } = await openPage(screen, "immersive")
                try {
                    await page.addInitScript(() => {
                        window.scrolls = 0
                        window.glWork = []
                        addEventListener("scroll", () => window.scrolls++, { passive: true, capture: true })
                        const getContext = HTMLCanvasElement.prototype.getContext
                        HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
                            const made = getContext.call(this, type, ...rest)
                            if (type === "webgl2" && made && !this.isConnected) window.glWork.push("context")
                            return made
                        }
                        for (const step of ["linkProgram", "texImage2D"]) {
                            const own = WebGL2RenderingContext.prototype[step]
                            WebGL2RenderingContext.prototype[step] = function (...args) {
                                window.glWork.push(step)
                                return own.apply(this, args)
                            }
                        }
                        // The shader's pictures are its own, never on the page, and their decoding waits for the check
                        let letDecode = () => {}
                        const decodeHeld = new Promise((done) => (letDecode = done))
                        window.letDecode = letDecode
                        window.decoded = 0
                        const decode = HTMLImageElement.prototype.decode
                        HTMLImageElement.prototype.decode = function () {
                            if (this.isConnected || !this.src.includes("/art/face/")) return decode.call(this)
                            return decodeHeld
                                .then(() => decode.call(this))
                                .then(() => {
                                    window.decoded++
                                })
                        }
                    })
                    let letThrough = () => {}
                    const held = new Promise((done) => (letThrough = done))
                    let asked = false
                    let arrived = false
                    page.on(
                        "requestfinished",
                        (request) => /\/_astro\/ending-face\./.test(request.url()) && (arrived = true),
                    )
                    await page.route(/\/_astro\/ending-face\.[^/]*\.js$/, async (request) => {
                        asked = true
                        await held
                        await request.continue()
                    })
                    await page.clock.install()
                    await page.goto(ctx.site.url + route, { waitUntil: "load" })
                    await holdClock(page)
                    // Waits on the real clock, which the page's fake one doesn't hold. Bounded only so a broken page can't hang the run
                    const until = async (check) => {
                        for (let tries = 0; tries < 600; tries++) {
                            if (await check()) return true
                            await new Promise((done) => setTimeout(done, 50))
                        }
                        return false
                    }
                    // One step of a scroll: up or down a little, near the page end, and a tenth of a second on its clock once the page has seen it
                    let steps = 0
                    const scroll = async () => {
                        const seen = await page.evaluate(
                            (up) => {
                                window.scrollBy({ top: up ? -40 : 40, behavior: "instant" })
                                return window.scrolls
                            },
                            steps++ % 2 === 0,
                        )
                        await until(() => page.evaluate((seen) => window.scrolls > seen, seen))
                        await page.clock.runFor(100)
                    }
                    const work = () => page.evaluate(() => window.glWork)
                    await page.evaluate(() =>
                        window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" }),
                    )
                    await page.evaluate(() => window.scrollBy({ top: -200, behavior: "instant" }))
                    const live = await until(async () => {
                        await page.clock.runFor(100)
                        return page.evaluate(() => document.querySelector("[data-ending-alive][data-live]") !== null)
                    })
                    // At rest, so it asks for its code
                    const askedAtRest =
                        live &&
                        (await until(async () => {
                            await page.clock.runFor(100)
                            return asked
                        }))
                    if (!live || !askedAtRest)
                        report("the page end's black hole never asks for its shader at rest", route)
                    else {
                        for (let step = 0; step < 4; step++) await scroll()
                        letThrough()
                        await until(() => arrived)
                        for (let step = 0; step < 20; step++) await scroll()
                        const whileScrolling = await work()
                        if (whileScrolling.length)
                            report(
                                `the page end's shader starts while the page scrolls: ${[...new Set(whileScrolling)].join(", ")}`,
                                route,
                            )
                        // At rest it makes its context, then waits for its pictures
                        const madeContext = await until(async () => {
                            await page.clock.runFor(100)
                            return (await work()).includes("context")
                        })
                        if (!madeContext) report("the page end's shader makes no context once the page rests", route)
                        else {
                            await scroll()
                            await page.evaluate(() => window.letDecode())
                            await until(() => page.evaluate(() => window.decoded >= 6))
                            // A turn of the page's tasks, so whatever its decoded pictures let go has run. Its timers wait for the fake clock
                            await page.evaluate(
                                () =>
                                    new Promise((done) => {
                                        const channel = new MessageChannel()
                                        channel.port1.onmessage = () => done()
                                        channel.port2.postMessage(0)
                                    }),
                            )
                            for (let step = 0; step < 4; step++) await scroll()
                            const afterScroll = (await work()).filter((step) => step !== "context")
                            if (afterScroll.length)
                                report(
                                    `the page end's shader builds or takes in pictures while the page scrolls: ${[...new Set(afterScroll)].join(", ")}`,
                                    route,
                                )
                            const shown = await until(async () => {
                                await page.clock.runFor(100)
                                return page.evaluate(
                                    () => document.querySelector("[data-ending-face][data-on]") !== null,
                                )
                            })
                            if (!shown) report("the page end's shader never shows once the page rests", route)
                        }
                    }
                } finally {
                    await context.close()
                }
            },
        },

        // In Still it never starts: the page end's living parts are not asked for, so nothing draws the black hole
        {
            priority: 170,
            webgl: true,
            run: async () => {
                const { context, page } = await openPage(screen, "still")
                try {
                    await page.goto(`${ctx.site.url}/`, { waitUntil: "load" })
                    await page.waitForFunction(
                        () => {
                            // Again until it stands there, since the page may still take its height
                            const end = document.documentElement.scrollHeight - window.innerHeight
                            if (window.scrollY < end - 2) window.scrollTo({ top: end, behavior: "instant" })
                            return document.querySelector(".ending[data-on]")
                        },
                        null,
                        { timeout: 30000, polling: 100 },
                    )
                    const started = await page.evaluate(() =>
                        Boolean(
                            document.querySelector("[data-ending-face]") ||
                            document.querySelector("[data-ending-alive]").dataset.loading !== undefined,
                        ),
                    )
                    if (started) report("the page end's black hole comes alive in Still", "/")
                } finally {
                    await context.close()
                }
            },
        },
    ]
}

export function registerAlivePart(ctx) {
    const { sizes, inParallel, part } = ctx

    part("alive", ["/", "/commands/", "/docs/"], async () => {
        const screen = sizes.find((candidate) => !candidate.touch && candidate.width >= 1280) ?? sizes[0]
        let sharpPromise
        const getSharp = () => (sharpPromise ??= import("sharp").then((module) => module.default))
        const tasks = [
            ...heroEffectTasks(ctx, screen),
            ...endingBlackHoleTasks(ctx, screen, getSharp),
            ...heroConductorTasks(ctx, screen, getSharp),
            ...pageInteractionTasks(ctx, screen),
        ].sort((a, b) => b.priority - a.priority)
        await inParallel(
            tasks,
            (task) => task.run(),
            (task) => ({ priority: task.priority, webgl: Boolean(task.webgl) }),
        )
    })
}
