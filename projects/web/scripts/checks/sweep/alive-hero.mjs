import { runBounded } from "../../../../scripts/concurrency.mjs"
import { frames } from "./runtime.mjs"

// Returns parallel tasks for logo waves, header SVG animation cost and hero conductor loading, reload continuity and resize behavior
export function heroConductorTasks(ctx, screen, getSharp) {
    const { report, openPage } = ctx

    // The conductor is continuous from its first painted frame to its final one. Each frame is read in the conductor's box, with the sky
    // and the words behind it hidden where they would change the reading. The mean difference of two pictures is on a 0 to 255 scale
    const conductorBox = (page) =>
        page.evaluate(() => {
            const { left, top, width, height } = document.querySelector("[data-conductor-slot]").getBoundingClientRect()
            return { x: Math.round(left), y: Math.round(top), width: Math.round(width), height: Math.round(height) }
        })
    const difference = (a, b) => a.reduce((sum, value, index) => sum + Math.abs(value - b[index]), 0) / a.length

    return [
        // The logo's waves roll by themselves while the site moves, and rest in Still
        ...[
            ["immersive", true],
            ["still", false],
        ].map(([mode, moves]) => ({
            priority: 170,
            run: async () => {
                const { context, page } = await openPage(screen, mode, { webgl: false })
                try {
                    await page.goto(`${ctx.site.url}/`, { waitUntil: "load" })
                    // Asked of the animation itself, not of two readings in time, since the 3D sky's start can hold the page up for a moment
                    const running = await page.evaluate(
                        () =>
                            document
                                .querySelector(".home-waves")
                                .getAnimations()
                                .filter((animation) => animation.playState === "running").length,
                    )
                    if (Boolean(running) !== moves)
                        report(
                            moves ? "the logo's waves don't move by themselves" : "the logo's waves move in Still",
                            mode,
                        )
                    // A browser runs an endless animation of a part inside an SVG on the main thread and draws it again on every frame, which made
                    // the page stutter while it scrolled. The header's endless motions move whole SVGs, which the compositor runs alone
                    const inside = await page.evaluate(() =>
                        document
                            .querySelector(".site-header")
                            .getAnimations({ subtree: true })
                            .filter(
                                (animation) =>
                                    animation.effect?.getComputedTiming().iterations === Infinity &&
                                    animation.effect.target?.ownerSVGElement,
                            )
                            .map(
                                (animation) => animation.animationName ?? animation.effect.target.getAttribute("class"),
                            ),
                    )
                    for (const name of inside)
                        report(`the header runs an endless animation inside an SVG: ${name}`, mode)
                } finally {
                    await context.close()
                }
            },
        })),

        // After a reload in Motion the conductor's head never leaves the screen while its face, cap and bow tie come alive over the painted
        // one. A mask on the painted conductor hid the whole head for a few hundred milliseconds. Every frame the browser drew is read
        {
            priority: 195,
            webgl: true,
            run: async () => {
                const sharp = await getSharp()
                const { context, page } = await openPage(screen, "immersive")
                try {
                    await page.goto(`${ctx.site.url}/`, { waitUntil: "load" })
                    await page
                        .waitForSelector("[data-conductor] [data-bow]", { state: "attached", timeout: 60000 })
                        .catch(() => {})
                    const clip = await conductorBox(page)
                    const cdp = await context.newCDPSession(page)
                    const drawn = []
                    cdp.on("Page.screencastFrame", (frame) => {
                        drawn.push(frame.data)
                        cdp.send("Page.screencastFrameAck", { sessionId: frame.sessionId }).catch(() => {})
                    })
                    // Small frames are enough to see a head go, and keep a run of hundreds of them quick to read
                    await cdp.send("Page.startScreencast", {
                        format: "jpeg",
                        quality: 80,
                        maxWidth: 720,
                        maxHeight: 720,
                    })
                    await page.reload({ waitUntil: "load" })
                    const alive = await page
                        .waitForFunction(
                            () =>
                                document.querySelector("[data-bow]") &&
                                getComputedStyle(document.querySelector("[data-mascot]")).visibility === "hidden",
                            null,
                            { timeout: 60000 },
                        )
                        .then(
                            () => true,
                            () => false,
                        )
                    // Some frames more, so a head that blinks out after the bow came alive is drawn too
                    await page.evaluate(
                        () =>
                            new Promise((done) => {
                                let count = 0
                                const next = () => (++count >= 30 ? done() : requestAnimationFrame(next))
                                requestAnimationFrame(next)
                            }),
                    )
                    await cdp.send("Page.stopScreencast")
                    await cdp.detach()
                    if (!alive) report("the hero's bow tie never takes over from the painted one after a reload", "/")
                    // The head, below the cap: the frame's rim and glass, which the face animates only a little
                    const heads = await runBounded(drawn, 4, async (data) => {
                        const picture = sharp(Buffer.from(data, "base64"))
                        const { width } = await picture.metadata()
                        const scale = width / screen.width
                        const head = await picture
                            .extract({
                                left: Math.round((clip.x + clip.width * 0.02) * scale),
                                top: Math.round((clip.y + clip.height * 0.4) * scale),
                                width: Math.round(clip.width * 0.96 * scale),
                                height: Math.round(clip.height * 0.5 * scale),
                            })
                            .removeAlpha()
                            .raw()
                            .toBuffer()
                        return head.reduce((sum, value) => sum + value, 0) / head.length
                    })
                    const middle = [...heads].sort((a, b) => a - b)[Math.floor(heads.length / 2)]
                    if (heads.length < 3)
                        report(`only ${heads.length} frames were drawn across a reload, too few to read`, "/")
                    else if (Math.min(...heads) < middle * 0.8)
                        report(
                            `the conductor's head vanishes for a moment after a reload in Motion: ${Math.round(Math.min(...heads))} against ${Math.round(middle)}`,
                            "/",
                        )
                } finally {
                    await context.close()
                }
            },
        },

        // On a slow connection the conductor's preview stands in from the first frame for as long as its picture takes, longer than any
        // of the page's own waits, and the picture then resolves out of it with no jump. The picture is held until the check lets it through,
        // and the reveal's animations are paused as they start and stepped through, so no timing decides the result. Both modes reveal it
        // with the same rules, and Still keeps the scene from moving the conductor between two readings
        {
            priority: 200,
            run: async () => {
                const sharp = await getSharp()
                const pixelsOf = (picture) =>
                    sharp(picture).resize(80, 115, { fit: "fill" }).removeAlpha().raw().toBuffer()
                const mode = "still"
                const { context, page } = await openPage(screen, mode, { webgl: false })
                try {
                    await page.goto(`${ctx.site.url}/`, { waitUntil: "load" })
                    let letThrough = () => {}
                    const held = new Promise((done) => (letThrough = done))
                    await page.route(/\/art\/mascot-\d+\.(?:avif|webp)/, async (route) => {
                        await held
                        await route.continue()
                    })
                    const cdp = await context.newCDPSession(page)
                    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true })
                    await page.addInitScript(() => {
                        new MutationObserver((changes, watch) => {
                            if (
                                !document.documentElement ||
                                document.documentElement.hasAttribute("data-mascot-wait") ||
                                !document.querySelector("[data-mascot]")
                            )
                                return
                            // The conductor's own fades, its picture's, its reflection's and its preview's. The page's endless motions don't count
                            window.reveal = document
                                .getAnimations()
                                .filter((animation) =>
                                    animation.effect?.target?.closest?.(
                                        "[data-conductor], [data-conductor-reflection]",
                                    ),
                                )
                            for (const animation of window.reveal) animation.pause()
                            watch.disconnect()
                        }).observe(document, { subtree: true, attributes: true, attributeFilter: ["data-mascot-wait"] })
                    })
                    await page.clock.install()
                    await page.reload({ waitUntil: "domcontentloaded" })
                    await page.addStyleTag({
                        content:
                            ".hero .backdrop > :not(.conductor-reflection), .hero .scene, .hero .sky-icons, .hero .copy, .hero .face { visibility: hidden !important }",
                    })
                    await frames(page)
                    const clip = await conductorBox(page)
                    const look = async () => pixelsOf(await page.screenshot({ clip }))
                    const first = await look()
                    // Past the page's longest wait (4000 ms in Hero.astro and hero-runtime.ts), on its own clock, and one turn of its timers after
                    await page.clock.fastForward(4500)
                    await page.clock.runFor(50)
                    await page.clock.resume()
                    await frames(page)
                    const meanwhile = await look()
                    if (difference(first, meanwhile) > 1.5)
                        report(
                            `the conductor's preview doesn't stand in while its picture is on its way, in ${mode}: it changed by ${difference(first, meanwhile).toFixed(1)}`,
                            "/",
                        )
                    if (await page.evaluate(() => Array.isArray(window.reveal)))
                        report(`the conductor's preview gives way before its picture has arrived, in ${mode}`, "/")
                    letThrough()
                    const revealed = await page
                        .waitForFunction(() => Array.isArray(window.reveal), null, { timeout: 30000 })
                        .then(
                            () => true,
                            () => false,
                        )
                    if (!revealed) report(`the conductor's picture never shows after it arrives, in ${mode}`, "/")
                    else {
                        const end = await page.evaluate(() =>
                            Math.max(
                                0,
                                ...window.reveal
                                    .map((animation) => Number(animation.effect?.getComputedTiming().endTime))
                                    .filter(Number.isFinite),
                            ),
                        )
                        const pictures = [first]
                        for (let time = 0; time <= end + 40; time += 40) {
                            await page.evaluate(
                                (at) => window.reveal.forEach((animation) => (animation.currentTime = at)),
                                time,
                            )
                            await frames(page)
                            pictures.push(await look())
                        }
                        await page.evaluate(() => window.reveal.forEach((animation) => animation.finish()))
                        await frames(page)
                        const final = await look()
                        pictures.push(final)
                        const jump = Math.max(
                            ...pictures.slice(1).map((picture, index) => difference(pictures[index], picture)),
                        )
                        if (jump > 3)
                            report(
                                `the conductor jumps from its preview to its picture, in ${mode}: ${jump.toFixed(1)} in one frame`,
                                "/",
                            )
                        if (difference(first, final) > 4)
                            report(
                                `the conductor's preview looks unlike its picture, in ${mode}: ${difference(first, final).toFixed(1)}`,
                                "/",
                            )
                    }
                    await cdp.detach()
                } finally {
                    await context.close()
                }
            },
        },

        // A window that grows while the conductor's picture is on its way picks a larger file, and the browser turns down the decode it
        // was asked for. The picture still shows once that file is there, instead of the preview standing for the whole visit. On a
        // screen of double density, where the two sizes pick different files
        {
            priority: 185,
            run: async () => {
                const { context, page } = await openPage({ width: 1280, height: 720, dpr: 2 }, "still", {
                    webgl: false,
                })
                try {
                    await page.goto(`${ctx.site.url}/`, { waitUntil: "load" })
                    let letThrough = () => {}
                    const held = new Promise((done) => (letThrough = done))
                    const asked = new Set()
                    const waiters = []
                    const notifyAsked = () => {
                        for (let index = waiters.length - 1; index >= 0; index--) {
                            if (asked.size >= waiters[index].count) {
                                const [waiter] = waiters.splice(index, 1)
                                waiter.done(true)
                            }
                        }
                    }
                    await page.route(/\/art\/mascot-\d+\.(?:avif|webp)/, async (route) => {
                        asked.add(new URL(route.request().url()).pathname)
                        notifyAsked()
                        await held
                        await route.continue()
                    })
                    const cdp = await context.newCDPSession(page)
                    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true })
                    // Waits on the check's own side for the page to ask for a file. Bounded only so a broken page can't hang the run
                    const askedFor = (count) => {
                        if (asked.size >= count) return Promise.resolve(true)
                        return new Promise((resolve) => {
                            let settled = false
                            const entry = {
                                count,
                                done(value) {
                                    if (settled) return
                                    settled = true
                                    clearTimeout(timer)
                                    const at = waiters.indexOf(entry)
                                    if (at !== -1) waiters.splice(at, 1)
                                    resolve(value)
                                },
                            }
                            const timer = setTimeout(() => entry.done(asked.size >= count), 30000)
                            waiters.push(entry)
                        })
                    }
                    await page.reload({ waitUntil: "domcontentloaded" })
                    await askedFor(1)
                    await page.setViewportSize({ width: 2560, height: 1440 })
                    const switched = await askedFor(2)
                    letThrough()
                    if (!switched)
                        report(
                            "the conductor's picture keeps its file after the window grows, so the check can't try a decode turned down",
                            "/",
                        )
                    else {
                        const shown = await page
                            .waitForFunction(() => !document.documentElement.hasAttribute("data-mascot-wait"), null, {
                                timeout: 30000,
                            })
                            .then(
                                () => true,
                                () => false,
                            )
                        if (!shown)
                            report(
                                `the conductor stays on its preview when the window grows while its picture loads: asked for ${[...asked].join(", ")}`,
                                "/",
                            )
                    }
                    await cdp.detach()
                } finally {
                    await context.close()
                }
            },
        },

        // The bow tie's copy of the painted conductor follows the file the window picks: after the bow has taken over, a window that
        // grows on a screen of double density gives the painted conductor a larger file, and the copy is drawn again from it
        {
            priority: 190,
            webgl: true,
            run: async () => {
                const { context, page } = await openPage({ width: 1280, height: 720, dpr: 2 }, "immersive")
                try {
                    await page.goto(`${ctx.site.url}/`, { waitUntil: "load" })
                    const tookOver = await page
                        .waitForFunction(
                            () =>
                                document.querySelector("[data-bow-body]") &&
                                getComputedStyle(document.querySelector("[data-mascot]")).visibility === "hidden",
                            null,
                            { timeout: 60000 },
                        )
                        .then(
                            () => true,
                            () => false,
                        )
                    if (!tookOver)
                        report("the hero's bow tie never takes over, so its copy can't be checked after a resize", "/")
                    else {
                        const before = await page.evaluate(() => document.querySelector("[data-bow-body]").width)
                        await page.setViewportSize({ width: 2560, height: 1440 })
                        // Its file at the new size, then the copy at that file's width. Bounded only so a broken page can't hang the run
                        const file = await page
                            .waitForFunction(
                                (before) => {
                                    const width = Number(
                                        /mascot-(\d+)\.(?:avif|webp)/.exec(
                                            document.querySelector("[data-mascot]").currentSrc,
                                        )?.[1],
                                    )
                                    return width > before && document.querySelector("[data-mascot]").complete && width
                                },
                                before,
                                { timeout: 30000 },
                            )
                            .then(
                                (handle) => handle.jsonValue(),
                                () => null,
                            )
                        if (!file)
                            report(
                                "the painted conductor keeps its file after the window grows, so the check can't compare its copy",
                                "/",
                            )
                        else {
                            const followed = await page
                                .waitForFunction(
                                    (file) => document.querySelector("[data-bow-body]")?.width === file,
                                    file,
                                    { timeout: 30000 },
                                )
                                .then(
                                    () => true,
                                    () => false,
                                )
                            const now = await page.evaluate(() => document.querySelector("[data-bow-body]")?.width)
                            if (!followed)
                                report(
                                    `the bow tie's copy of the conductor stays ${now} px wide after the window grows and the conductor's file is ${file} px`,
                                    "/",
                                )
                        }
                    }
                } finally {
                    await context.close()
                }
            },
        },
    ]
}

// Returns parallel tasks for hero cap, bow tie, scene listener teardown and conductor mouth charge with water ring luminance
export function heroEffectTasks(ctx, screen) {
    const { report, openPage } = ctx

    return [
        // The hero's cap fills with the breath and its bow tie wiggles from its knot while the site moves, and once it goes
        // still both are gone and the painted conductor is whole again. How smoothly they move is tests/face-life.test.ts's
        // to check, since frames in a browser come when they will. A page opened in Still never asks for the bow tie
        {
            priority: 190,
            webgl: true,
            run: async () => {
                const { context, page } = await openPage(screen, "immersive")
                try {
                    await page.goto(`${ctx.site.url}/`, { waitUntil: "load" })
                    const [capHere, bowHere] = await Promise.all([
                        page
                            .waitForSelector("[data-conductor] [data-cap]", { state: "attached", timeout: 60000 })
                            .then(
                                () => true,
                                () => false,
                            ),
                        page
                            .waitForSelector("[data-conductor] [data-bow]", { state: "attached", timeout: 60000 })
                            .then(
                                () => true,
                                () => false,
                            ),
                    ])
                    if (!capHere) report("the hero's cap never comes alive", "/")
                    if (!bowHere) report("the hero's bow tie never comes alive", "/")
                    if (capHere || bowHere) {
                        const liveChecks = []
                        if (capHere) {
                            liveChecks.push(
                                (async () => {
                                    const first = await page.evaluate(
                                        () => document.querySelector("[data-cap]").style.transform,
                                    )
                                    const moves = await page
                                        .waitForFunction(
                                            (was) => document.querySelector("[data-cap]").style.transform !== was,
                                            first,
                                            { timeout: 15000 },
                                        )
                                        .then(
                                            () => true,
                                            () => false,
                                        )
                                    if (!moves) report("the hero's cap stands still while the site moves", "/")
                                })(),
                            )
                        }
                        if (bowHere) {
                            liveChecks.push(
                                (async () => {
                                    // Turned once, then turned to another angle, so a bow stuck at a tilt doesn't pass. Bounded by a few of its wiggles,
                                    // which come about every five seconds, only so a broken page can't hang the run
                                    const angle = () =>
                                        Number(
                                            /rotate\(([-\d.e]+)rad\)/.exec(
                                                document.querySelector("[data-bow]").style.transform,
                                            )?.[1] ?? 0,
                                        )
                                    const tilt = await page
                                        .waitForFunction(`Math.abs((${angle})()) > 0.005 && (${angle})()`, null, {
                                            timeout: 30000,
                                        })
                                        .then(
                                            (handle) => handle.jsonValue(),
                                            () => null,
                                        )
                                    const wiggles =
                                        tilt !== null &&
                                        (await page
                                            .waitForFunction(`Math.abs((${angle})() - ${tilt}) > 0.005`, null, {
                                                timeout: 30000,
                                            })
                                            .then(
                                                () => true,
                                                () => false,
                                            ))
                                    if (!wiggles) report("the hero's bow tie stands still while the site moves", "/")
                                })(),
                            )
                        }
                        await Promise.all(liveChecks)
                        await page.click(".motion[data-ready]")
                        const teardownChecks = []
                        if (capHere) {
                            teardownChecks.push(
                                page
                                    .waitForFunction(() => !document.querySelector("[data-cap]"), null, {
                                        timeout: 15000,
                                    })
                                    .then(
                                        () => true,
                                        () => false,
                                    )
                                    .then((gone) => {
                                        if (!gone) report("the hero's cap stays alive after a press to still", "/")
                                    }),
                            )
                        }
                        if (bowHere) {
                            teardownChecks.push(
                                page
                                    .waitForFunction(
                                        () =>
                                            !document.querySelector("[data-bow], [data-bow-body]") &&
                                            getComputedStyle(document.querySelector("[data-mascot]")).visibility ===
                                                "visible",
                                        null,
                                        { timeout: 15000 },
                                    )
                                    .then(
                                        () => true,
                                        () => false,
                                    )
                                    .then((gone) => {
                                        if (!gone)
                                            report(
                                                "the hero's bow tie stays alive after a press to still, or leaves the painted conductor hidden",
                                                "/",
                                            )
                                    }),
                            )
                        }
                        await Promise.all(teardownChecks)
                    }
                } finally {
                    await context.close()
                }
            },
        },
        {
            priority: 170,
            webgl: true,
            run: async () => {
                const { context, page } = await openPage(screen, "still")
                try {
                    const asked = []
                    page.on("request", (request) => /\/art\/bow-/.test(request.url()) && asked.push(request.url()))
                    await page.goto(`${ctx.site.url}/`, { waitUntil: "networkidle" })
                    await frames(page)
                    const live = await page.evaluate(() =>
                        Boolean(
                            document.querySelector("[data-bow], [data-bow-body]") ||
                            document.querySelector("[data-mascot]").style.visibility,
                        ),
                    )
                    if (live || asked.length) report("the hero's bow tie comes alive in Still", "/")
                } finally {
                    await context.close()
                }
            },
        },

        // A press to Still releases the hero's scene with every listener it added, so switching back and forth keeps one scene's
        // listeners instead of gaining a set per switch. Each count waits for the old scene's canvas to go, which happens as it is released
        {
            priority: 205,
            webgl: true,
            run: async () => {
                const { context, page } = await openPage(screen, "immersive")
                try {
                    await page.goto(`${ctx.site.url}/`, { waitUntil: "load" })
                    const cdp = await context.newCDPSession(page)
                    const listenersOn = async (expression) => {
                        const { result } = await cdp.send("Runtime.evaluate", { expression })
                        const { listeners } = await cdp.send("DOMDebugger.getEventListeners", {
                            objectId: result.objectId,
                        })
                        await cdp.send("Runtime.releaseObject", { objectId: result.objectId })
                        return listeners.map((listener) => listener.type)
                    }
                    const count = async () => {
                        const types = [
                            ...(await listenersOn("window")),
                            ...(await listenersOn('document.querySelector("[data-hero] .control.primary")')),
                        ]
                        return types.filter((type) =>
                            ["fluxerly:copied", "pointerenter", "pointerleave", "focus", "blur"].includes(type),
                        ).length
                    }
                    const live = () =>
                        page
                            .waitForSelector("[data-hero][data-scene=live]", { state: "attached", timeout: 60000 })
                            .then(
                                () => true,
                                () => false,
                            )
                    if (!(await live())) report("the hero's scene never comes alive", "/")
                    else {
                        const first = await count()
                        let switched = true
                        for (let round = 0; round < 3 && switched; round += 1) {
                            await page.click(".motion[data-ready]")
                            switched = await page
                                .waitForFunction(
                                    () => !document.querySelector("[data-scene-slot] canvas:not([data-scene-frame])"),
                                    null,
                                    { timeout: 15000 },
                                )
                                .then(
                                    () => true,
                                    () => false,
                                )
                            if (!switched) report("the hero's scene stays after a press to Still", "/")
                            else {
                                await page.click(".motion[data-ready]")
                                switched = await live()
                                if (!switched) report("the hero's scene doesn't come back after a press to Motion", "/")
                            }
                        }
                        const last = await count()
                        if (switched && last !== first)
                            report(
                                `the hero keeps old scenes' listeners: ${first} before switching to Still and back three times, ${last} after`,
                                "/",
                            )
                    }
                } finally {
                    await context.close()
                }
            },
        },

        // A message reaching the conductor charges its mouth and spreads a ring on the water under it, and both must be plain to see.
        // The page's clock stands still from before the page loads and moves only a tenth of a second at a time, so every run draws
        // the same frames for the same scene times, however busy the machine is, and the canvases keep what they drew so they can be
        // read. Each is measured against the moment just before the message, on one screen, in luminance levels out of 255: The
        // mouth's strokes on average, and the brightest rise of the water's rows under the conductor. They were 27 and about 32
        // levels when both were too faint to notice. With no ring at all, the water's own shimmer moves its rows by about 30 levels
        // over this message, and a ring at half its strength reads about 38
        {
            priority: 220,
            webgl: true,
            run: async () => {
                const { context, page } = await openPage({ width: 1280, height: 800 }, "immersive")
                try {
                    await page.addInitScript(() => {
                        const get = HTMLCanvasElement.prototype.getContext
                        HTMLCanvasElement.prototype.getContext = function (type, options) {
                            return get.call(
                                this,
                                type,
                                /webgl/.test(type) ? { ...options, preserveDrawingBuffer: true } : options,
                            )
                        }
                    })
                    // A clock left running while the page loads moves on with the machine's speed, and so did which message was measured
                    // and where in its charge the measuring began, which could leave the ring in the moment taken as before it
                    const opened = Date.now()
                    await page.clock.install({ time: opened })
                    await page.clock.pauseAt(opened + 1000)
                    await page.goto(`${ctx.site.url}/`, { waitUntil: "load" })
                    // The scene and its face load only as the clock moves. Frames are counted from the scene's first one, the scene time
                    // its rhythm follows. The wait is bounded only so a broken page can't hang the run
                    let steps = 0
                    let live = -1
                    let faceHere = false
                    for (const given = Date.now() + 120000; !faceHere && Date.now() < given;) {
                        await page.clock.fastForward(100)
                        steps++
                        const state = await page.evaluate(() => ({
                            live: document.querySelector("[data-hero]")?.dataset.scene === "live",
                            face: Boolean(document.querySelector("[data-face-slot] canvas")),
                        }))
                        if (state.live && live < 0) live = steps
                        faceHere = state.face
                    }
                    if (!faceHere)
                        report(
                            "the hero's face never comes alive, so its charge and the ring on the water can't be measured",
                            "/",
                        )
                    else {
                        // On to the scene's eighth second, or 3 s after the face came if it came late, so the face has woken. From the same
                        // frame in every run, however long the face took to load, so the same message is measured from the same place
                        const drawn = steps - live
                        for (let frame = drawn; frame < Math.max(80, drawn + 30); frame++)
                            await page.clock.fastForward(100)
                        // Where the conductor stands, taken once: it bobs, and the water must be read in the same place every frame
                        const stands = await page.evaluate(() => {
                            const box = document.querySelector("[data-conductor]").getBoundingClientRect()
                            return { left: box.left, bottom: box.bottom, width: box.width, height: box.height }
                        })
                        const read = (readWater) =>
                            page.evaluate(
                                ({ box, readWater }) => {
                                    const scratch = (window.__aliveScratch ??= {})
                                    const pixels = (slot, canvas, left, top, width, height) => {
                                        let entry = scratch[slot]
                                        if (!entry) {
                                            const copy = document.createElement("canvas")
                                            const context = copy.getContext("2d", { willReadFrequently: true })
                                            entry = scratch[slot] = { copy, context }
                                        }
                                        if (entry.copy.width !== width || entry.copy.height !== height) {
                                            entry.copy.width = width
                                            entry.copy.height = height
                                        }
                                        entry.context.clearRect(0, 0, width, height)
                                        entry.context.drawImage(canvas, left, top, width, height, 0, 0, width, height)
                                        return entry.context.getImageData(0, 0, width, height).data
                                    }
                                    const light = (data, index) =>
                                        0.2126 * data[index] + 0.7152 * data[index + 1] + 0.0722 * data[index + 2]
                                    // The mouth's strokes, in the face's own canvas: the 2048 canvas's box from 870,1140 to 1160,1260 in the glass's
                                    const face = document.querySelector("[data-face-slot] canvas")
                                    const left = Math.round(((870 - 537) / 992) * face.width)
                                    const top = Math.round(((1140 - 800) / 815) * face.height)
                                    const mouth = pixels(
                                        "face",
                                        face,
                                        left,
                                        top,
                                        Math.round((290 / 992) * face.width),
                                        Math.round((120 / 815) * face.height),
                                    )
                                    let sum = 0
                                    for (let index = 0; index < mouth.length; index += 4) sum += light(mouth, index)
                                    const mouthMean = sum / (mouth.length / 4)
                                    if (!readWater) return { mouth: mouthMean, rows: [] }
                                    // The water's rows under the conductor, two of its widths wide and from its feet down 60% of its height
                                    const world = document.querySelector("[data-scene-slot] canvas")
                                    const scale = world.width / world.clientWidth
                                    const width = Math.round(box.width * 2 * scale)
                                    const height = Math.round(box.height * 0.6 * scale)
                                    const water = pixels(
                                        "water",
                                        world,
                                        Math.round((box.left - box.width * 0.5) * scale),
                                        Math.round(box.bottom * scale),
                                        width,
                                        height,
                                    )
                                    const rows = []
                                    for (let row = 0; row < height; row++) {
                                        let line = 0
                                        for (let column = 0; column < width; column++)
                                            line += light(water, (row * width + column) * 4)
                                        rows.push(line / width)
                                    }
                                    return {
                                        mouth: mouthMean,
                                        rows: rows.map(
                                            (value, row) =>
                                                (value + (rows[row - 1] ?? value) + (rows[row + 1] ?? value)) / 3,
                                        ),
                                    }
                                },
                                { box: stands, readWater },
                            )
                        // Frames a tenth of a second apart. A message counts when its charge starts after a second of quiet in the mouth, never
                        // when one is already under way as the reading starts. Bounded by two of the rhythm's 22 s breaths, only so a broken
                        // page can't hang the run. Since onset >= 20 and water rows are only referenced from onset - 12 (>= 8) onward,
                        // frames 0..7 skip the WebGL water readback without changing any measurement
                        const seen = []
                        let onset = -1
                        for (let frame = 0; frame < 440 && (onset < 0 || frame < onset + 30); frame++) {
                            await page.clock.fastForward(100)
                            seen.push(await read(frame >= 8))
                            const now = seen.length - 1
                            const quiet = (from, to) =>
                                Math.max(...seen.slice(from, to).map((frame) => frame.mouth)) -
                                    Math.min(...seen.slice(from, to).map((frame) => frame.mouth)) <
                                2
                            const fills = (at) => seen[at].mouth - seen[at - 10].mouth > 3
                            if (onset < 0 && now >= 20 && fills(now) && !fills(now - 1) && quiet(now - 20, now - 9))
                                onset = now
                        }
                        if (onset < 0)
                            report("no message charges the conductor's mouth in two breaths of the rhythm", "/")
                        else {
                            // The message arrives a moment before the mouth starts to fill, and the ring starts with it, so the moment before
                            // both is a second earlier, in the quiet
                            const before = seen[onset - 12]
                            const after = seen.slice(onset - 11)
                            const charge = Math.max(...after.map((frame) => frame.mouth)) - before.mouth
                            const ring = Math.max(
                                ...after.map((frame) =>
                                    Math.max(...frame.rows.map((value, row) => value - before.rows[row])),
                                ),
                            )
                            if (charge < 36)
                                report(
                                    `the conductor's mouth charges by only ${charge.toFixed(1)} levels, too faint to notice`,
                                    "/",
                                )
                            if (ring < 44)
                                report(
                                    `the ring a message leaves on the water rises by only ${ring.toFixed(1)} levels, too faint to notice`,
                                    "/",
                                )
                        }
                        await checkStillScroll(page, report)
                    }
                } finally {
                    await context.close()
                }
            },
        },
    ]
}

// Reuse the live scene and paused clock to catch a jump halfway through the fade, before cleanup resets the transform
async function checkStillScroll(page, report) {
    await page.evaluate(() => {
        document.querySelector(".motion[data-ready]").click()
        scrollTo({ top: innerHeight / 2, behavior: "instant" })
        // Deliver the new position before advancing the scene clock, regardless of the browser's paint schedule
        window.dispatchEvent(new Event("scroll"))
    })
    await page.clock.runFor(250)
    const offset = await page.evaluate(() => {
        if (!document.documentElement.hasAttribute("data-still") || scrollY !== innerHeight / 2)
            throw new Error("The hero never scrolled halfway in Still")
        const center = (selector) => {
            const box = document.querySelector(selector).getBoundingClientRect()
            return box.top + box.height / 2
        }
        return center("[data-conductor]") - center("[data-conductor-slot]")
    })
    if (Math.abs(offset) > 24)
        report(`the conductor moves ${Math.round(offset)} px out of place while switching to Still`, "/")
}
