import { AsyncLocalStorage } from "node:async_hooks"
import { existsSync, globSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { cpuBudget, parsePositiveInt } from "../../../../scripts/concurrency.mjs"
import { snapshotContent } from "../../docs/snapshot-content.mjs"
import { channelTargets, validateSnapshot } from "../../versions.js"
import { areasForChanges, baseFlag, changedPaths, repositoryRoot } from "../changed.mjs"
import { experienceKey, launchBrowser, screens, serveSite, tourKey } from "../lib.mjs"

// Every check part, longest first, so the long ones start first instead of finishing alone at the end. A misspelled name
// in --only would otherwise run nothing and report clean
export const groups = [
    "alive",
    "questions",
    "scroll",
    "install",
    "layout",
    "docs",
    "choice",
    "tour",
    "menus",
    "water",
    "pages",
    "playground",
    "titles",
    "parts",
    "sky",
    "noscript",
]

// Default scheduling priority per part: heavier checks take lanes ahead of large pools of short jobs
export const partPriority = {
    alive: 160,
    questions: 150,
    scroll: 140,
    choice: 130,
    sky: 125,
    docs: 120,
    layout: 110,
    parts: 100,
    tour: 95,
    install: 90,
    water: 85,
    menus: 80,
    pages: 70,
    playground: 60,
    titles: 40,
    noscript: 30,
}

// Auto-scales SwiftShader browsers on multi-core software runs while keeping 1 browser under explicit GPU checks
export function resolveBrowserCount({ workers, env = process.env }) {
    const explicit = parsePositiveInt(env.BROWSERS)
    if (explicit !== undefined) return explicit
    if (env.CHECK_BROWSER) return 1
    return Math.min(4, Math.max(1, Math.floor(workers / 3)))
}

// Priority lane scheduler: hands out busy-page slots highest priority first (FIFO within equal priority)
// and caps concurrent WebGL tasks so SwiftShader GPU processes never thrash one another while other lanes stay busy
export function createLaneScheduler(workers, defaultPriority = () => 0, { webglLimit } = {}) {
    let free = Math.max(1, Math.floor(workers))
    let freeWebgl = webglLimit === undefined ? free : Math.max(1, Math.floor(webglLimit))
    let ticket = 0
    const waiting = []

    const dispatch = () => {
        while (free > 0 && waiting.length > 0) {
            let best = -1
            for (let index = 0; index < waiting.length; index++) {
                const candidate = waiting[index]
                if (candidate.webgl && freeWebgl <= 0) continue
                if (
                    best === -1 ||
                    candidate.rank > waiting[best].rank ||
                    (candidate.rank === waiting[best].rank && candidate.order < waiting[best].order)
                ) {
                    best = index
                }
            }
            if (best === -1) break
            const [next] = waiting.splice(best, 1)
            free--
            if (next.webgl) freeWebgl--
            next.go()
        }
    }

    const lane = async (work, schedule) => {
        const opts = typeof schedule === "number" ? { priority: schedule } : (schedule ?? {})
        const rank = opts.priority ?? defaultPriority()
        const webgl = Boolean(opts.webgl)
        if (free > 0 && (!webgl || freeWebgl > 0)) {
            free--
            if (webgl) freeWebgl--
        } else {
            await new Promise((go) => waiting.push({ go, rank, order: ticket++, webgl }))
        }
        try {
            return await work()
        } finally {
            free++
            if (webgl) freeWebgl++
            dispatch()
        }
    }
    const inParallel = (jobs, work, schedule) =>
        Promise.all(jobs.map((job) => lane(() => work(job), typeof schedule === "function" ? schedule(job) : schedule)))
    return { lane, inParallel }
}

// Physical pixel area of a screen viewport, used to balance and prioritize software raster work
export const screenPixelArea = (screen) => screen.width * screen.height * (screen.dpr ?? 1) ** 2

// Splits screens by device kind (touch and pixel ratio) into LPT pixel-area balanced chunks so no lane trails on huge viewports
export function chunkScreens(list, maxSize = 9) {
    const limit = Math.max(1, Math.floor(maxSize))
    const byKind = new Map()
    for (const screen of list) {
        const key = `${Boolean(screen.touch)}|${screen.dpr ?? 1}`
        if (!byKind.has(key)) byKind.set(key, [])
        byKind.get(key).push(screen)
    }
    const buckets = []
    for (const group of byKind.values()) {
        const count = Math.ceil(group.length / limit)
        const sorted = [...group].sort((a, b) => screenPixelArea(b) - screenPixelArea(a))
        const groupBuckets = Array.from({ length: count }, () => ({ screens: [], area: 0 }))
        for (const screen of sorted) {
            let pick = null
            for (const candidate of groupBuckets) {
                if (candidate.screens.length >= limit) continue
                if (
                    !pick ||
                    candidate.area < pick.area ||
                    (candidate.area === pick.area && candidate.screens.length < pick.screens.length)
                ) {
                    pick = candidate
                }
            }
            pick.screens.push(screen)
            pick.area += screenPixelArea(screen)
        }
        for (const bucket of groupBuckets) {
            if (bucket.screens.length > 0) buckets.push(bucket)
        }
    }
    buckets.sort((a, b) => b.area - a.area)
    return buckets.map((bucket) => bucket.screens)
}

// Disables WebGL contexts for checks that never inspect the 3D sky or black hole shaders
function disableWebgl() {
    const getContext = HTMLCanvasElement.prototype.getContext
    HTMLCanvasElement.prototype.getContext = function (kind, ...rest) {
        return typeof kind === "string" && kind.includes("webgl") ? null : getContext.call(this, kind, ...rest)
    }
}

export const routes = [
    "/",
    "/cli/",
    "/commands/",
    "/effect/",
    "/first-reply/",
    "/playground/",
    "/docs/",
    "/docs/commands/",
    "/docs/api/",
    "/docs/api/tasks/",
    "/docs/api/endpoints/",
    "/docs/codes/",
    "/does-not-exist/",
]

// Parses CLI flags and rejects any unknown --only check before starting a server or browser
export function parseSweepFlags(flags) {
    const quick = flags.includes("--quick")
    const only = flags
        .find((flag) => flag.startsWith("--only="))
        ?.slice(7)
        .split(",")
    const unknown = only?.find((name) => !groups.includes(name))
    if (unknown !== undefined) {
        console.error(`Unknown screen check ${JSON.stringify(unknown)}. Known checks: ${groups.join(", ")}`)
        process.exit(1)
    }
    return { quick, only, changed: flags.includes("--changed"), base: baseFlag(flags) }
}

// The area of the site a page is in, as changed.mjs names them: home, docs, missing for a page the site doesn't have, or
// the page's own name, such as commands
export const areaOf = (path) => {
    if (path === "/" || path === "/index.html") return "home"
    if (path.startsWith("/docs/")) return "docs"
    const name = path.split("/")[1]
    return existsSync(resolve("dist", name, "index.html")) ? name : "missing"
}

// On a public build, the Fluxer commit the version at /docs/ was checked against, picked from released/ the way
// build-public.mjs picks it. Only that build writes _redirects. Undefined for a build of the current source
export async function publicPin() {
    if (!existsSync(resolve("dist/_redirects"))) return undefined
    const snapshots = await Promise.all(
        globSync("released/*.json").map(async (file) => validateSnapshot(JSON.parse(await readFile(file, "utf8")))),
    )
    const newest = snapshots.find(
        (snapshot) => snapshot.version === channelTargets(snapshots.map((snapshot) => snapshot.version))[0]?.version,
    )
    const endpoints = newest?.files.find((file) => file.path === "reference/endpoints.json")
    if (!newest || !endpoints)
        throw new Error("A public build needs the published snapshots it was built from in released/")
    return JSON.parse(snapshotContent(newest, endpoints)).source.fluxer.commit
}

// The waits below are for the state a check reads, never for a set time, since a busy machine can hold a page's frames and
// timers back for seconds. Two frames: The first runs the resize, scroll and style changes waiting for it, and by the second
// that frame has been drawn
export const frames = (page) =>
    page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))))

// Two frames, then until every transition and timed animation under selector has ended. Endless ones and ones tied to the
// scroll never end, so they don't count
export const calm = (page, selector = "html") =>
    page.evaluate(async (selector) => {
        await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())))
        const timed = document
            .querySelector(selector)
            .getAnimations({ subtree: true })
            .filter(
                (animation) =>
                    animation.playState === "running" &&
                    animation.timeline instanceof DocumentTimeline &&
                    animation.effect?.getTiming().iterations !== Infinity,
            )
        await Promise.allSettled(timed.map((animation) => animation.finished))
    }, selector)

// In the page from its start, as an init script: whether the homepage's signal line has yet to be drawn again for the
// night's present size. Night.astro draws it at once the first time and then a while after the size last changed, so it is
// due from each resize until the line's viewBox is written again
export function watchLine() {
    addEventListener("DOMContentLoaded", () => {
        const night = document.querySelector("[data-night]")
        const svg = night?.querySelector("[data-thread]")
        if (!svg) return
        let first = true
        // Night.astro's own observer was made first, so it has seen the same size by the time this one runs
        new ResizeObserver(() => {
            const box = night.getBoundingClientRect()
            window.lineDue = !first || svg.getAttribute("viewBox") !== `0 0 ${box.width} ${box.height}`
            first = false
        }).observe(night)
        new MutationObserver(() => (window.lineDue = false)).observe(svg, {
            attributes: true,
            attributeFilter: ["viewBox"],
        })
    })
}

// A page at rest: its fonts in, its islands that don't wait to be seen awake, its transitions over and its signal line drawn
export const settle = async (page) => {
    await page.evaluate(() => document.fonts.ready.then(() => {}))
    await page.waitForFunction(() => !document.querySelector("astro-island[ssr]:not([client=visible])"), null, {
        timeout: 30000,
    })
    await calm(page)
    await page.waitForFunction(() => !window.lineDue, null, { timeout: 30000 })
}

// Registers the playground layout, focus and split-resize checks
export function registerPlaygroundPart(ctx) {
    const { report, inParallel, part, openPage } = ctx

    part("playground", ["/playground/"], async () => {
        await inParallel(
            [
                // Desktop computed-style checks: hover bridge, inset :focus-visible rings, aligned pane headers and split resize
                async () => {
                    const { context, page } = await openPage({ width: 1440, height: 900 }, "still", { webgl: false })
                    try {
                        await page.goto(`${ctx.site.url}/playground/`, { waitUntil: "load" })
                        await settle(page)

                        const desktopChecks = await page.evaluate(() => {
                            const issues = []
                            const info = document.querySelector(".pg-channel-info")
                            if (info) {
                                const bridge = getComputedStyle(info, "::after")
                                if (bridge.position !== "absolute")
                                    issues.push("nightly tooltip hover bridge is not position: absolute")
                                if (!(Number.parseFloat(bridge.top) < 0))
                                    issues.push(`nightly tooltip hover bridge top is ${bridge.top}, expected negative`)
                                if (bridge.left !== "0px" || bridge.right !== "0px")
                                    issues.push(
                                        `nightly tooltip hover bridge does not span full width (${bridge.left}..${bridge.right})`,
                                    )
                            }

                            const editorHead = document
                                .querySelector(".pg-editor-pane .pg-pane-head")
                                ?.getBoundingClientRect()
                            const rightHead = document
                                .querySelector(".pg-right-pane .pg-pane-head")
                                ?.getBoundingClientRect()
                            if (!editorHead || !rightHead) {
                                issues.push("playground pane headers missing on desktop")
                            } else if (Math.abs(editorHead.height - rightHead.height) > 2) {
                                issues.push(
                                    `playground pane headers misaligned (${Math.round(editorHead.height)}px vs ${Math.round(rightHead.height)}px)`,
                                )
                            }

                            if (document.documentElement.scrollWidth > document.documentElement.clientWidth + 1) {
                                issues.push("playground overflows horizontally on desktop")
                            }
                            return issues
                        })
                        for (const issue of desktopChecks) report(issue, "desktop /playground/")

                        // Verify real :focus-visible inset cyan outline on .pg-chat-log and .pg-inspector-body via keyboard modality
                        await page.keyboard.press("Tab")
                        await page.locator(".pg-chat-log").focus()
                        const chatFocus = await page.evaluate(() => {
                            const el = document.querySelector(".pg-chat-log")
                            if (!el) return { found: false }
                            const style = getComputedStyle(el)
                            return {
                                found: true,
                                focusVisible: el.matches(":focus-visible"),
                                outlineStyle: style.outlineStyle,
                                outlineWidth: style.outlineWidth,
                                outlineOffset: Number.parseFloat(style.outlineOffset),
                                outlineColor: style.outlineColor,
                            }
                        })
                        if (!chatFocus.found) report("missing .pg-chat-log on desktop", "desktop /playground/")
                        else if (
                            !chatFocus.focusVisible ||
                            chatFocus.outlineStyle !== "solid" ||
                            chatFocus.outlineWidth !== "2px" ||
                            !(chatFocus.outlineOffset < 0) ||
                            chatFocus.outlineColor !== "rgb(70, 227, 239)"
                        ) {
                            report(
                                `chat log :focus-visible inset outline wrong (${JSON.stringify(chatFocus)})`,
                                "desktop /playground/",
                            )
                        }

                        await page.locator('[id$="-tab-channel"]').focus()
                        await page.keyboard.press("ArrowRight")
                        await frames(page)
                        await page.locator('[id$="-panel-logs"]').focus()
                        const inspectorFocus = await page.evaluate(() => {
                            const el = document.querySelector('[id$="-panel-logs"]')
                            if (!el) return { found: false }
                            const style = getComputedStyle(el)
                            return {
                                found: true,
                                focusVisible: el.matches(":focus-visible"),
                                outlineStyle: style.outlineStyle,
                                outlineWidth: style.outlineWidth,
                                outlineOffset: Number.parseFloat(style.outlineOffset),
                                outlineColor: style.outlineColor,
                            }
                        })
                        if (!inspectorFocus.found)
                            report("missing logs .pg-inspector-body on desktop", "desktop /playground/")
                        else if (
                            !inspectorFocus.focusVisible ||
                            inspectorFocus.outlineStyle !== "solid" ||
                            inspectorFocus.outlineWidth !== "2px" ||
                            !(inspectorFocus.outlineOffset < 0) ||
                            inspectorFocus.outlineColor !== "rgb(70, 227, 239)"
                        ) {
                            report(
                                `inspector :focus-visible inset outline wrong (${JSON.stringify(inspectorFocus)})`,
                                "desktop /playground/",
                            )
                        }

                        // Verify keyboard split resizing and Home reset on desktop separator
                        const separator = page.locator('.pg-split-handle[role="separator"]')
                        const beforeSplit = await page.evaluate(() => ({
                            width: document.querySelector(".pg-editor-pane")?.getBoundingClientRect().width ?? 0,
                            value: Number(
                                document
                                    .querySelector('.pg-split-handle[role="separator"]')
                                    ?.getAttribute("aria-valuenow"),
                            ),
                        }))
                        await separator.focus()
                        await page.keyboard.press("ArrowRight")
                        await page.keyboard.press("ArrowRight")
                        await frames(page)
                        const afterGrow = await page.evaluate(() => ({
                            width: document.querySelector(".pg-editor-pane")?.getBoundingClientRect().width ?? 0,
                            value: Number(
                                document
                                    .querySelector('.pg-split-handle[role="separator"]')
                                    ?.getAttribute("aria-valuenow"),
                            ),
                        }))
                        if (!(afterGrow.value > beforeSplit.value) || !(afterGrow.width > beforeSplit.width + 20)) {
                            report(
                                `desktop split resize did not expand editor (${beforeSplit.value}% -> ${afterGrow.value}%)`,
                                "desktop /playground/",
                            )
                        }
                        await page.keyboard.press("Home")
                        await frames(page)
                        const afterReset = Number(await separator.getAttribute("aria-valuenow"))
                        if (afterReset !== 54) {
                            report(`desktop split Home reset expected 54%, got ${afterReset}%`, "desktop /playground/")
                        }
                    } finally {
                        await context.close()
                    }
                },
                // Mobile 3-pane switcher check: single active pane at a time and zero horizontal overflow
                async () => {
                    const { context, page } = await openPage({ width: 390, height: 844, touch: true }, "still", {
                        webgl: false,
                    })
                    try {
                        await page.goto(`${ctx.site.url}/playground/`, { waitUntil: "load" })
                        await settle(page)

                        const readMobileState = () =>
                            page.evaluate(() => ({
                                switcherVisible:
                                    (document.querySelector(".pg-mobile-switcher")?.getBoundingClientRect().height ??
                                        0) > 0,
                                handleHidden:
                                    getComputedStyle(document.querySelector(".pg-split-handle")).display === "none",
                                editorVisible:
                                    (document.querySelector(".pg-editor-pane")?.getBoundingClientRect().width ?? 0) > 0,
                                rightVisible:
                                    (document.querySelector(".pg-right-pane")?.getBoundingClientRect().width ?? 0) > 0,
                                overflow:
                                    document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
                            }))

                        const initial = await readMobileState()
                        if (
                            !initial.switcherVisible ||
                            !initial.handleHidden ||
                            !initial.editorVisible ||
                            initial.rightVisible ||
                            initial.overflow
                        ) {
                            report(`mobile Code pane state wrong (${JSON.stringify(initial)})`, "mobile /playground/")
                        }

                        await page.locator(".pg-mobile-seg", { hasText: "Channel" }).click()
                        await frames(page)
                        const onChannel = await readMobileState()
                        if (onChannel.editorVisible || !onChannel.rightVisible || onChannel.overflow) {
                            report(
                                `mobile Channel pane state wrong (${JSON.stringify(onChannel)})`,
                                "mobile /playground/",
                            )
                        }

                        await page.locator(".pg-mobile-seg", { hasText: "Inspector" }).click()
                        await frames(page)
                        const onInspector = await readMobileState()
                        if (onInspector.editorVisible || !onInspector.rightVisible || onInspector.overflow) {
                            report(
                                `mobile Inspector pane state wrong (${JSON.stringify(onInspector)})`,
                                "mobile /playground/",
                            )
                        }

                        await page.locator(".pg-mobile-seg", { hasText: "Code" }).click()
                        await frames(page)
                        const backToCode = await readMobileState()
                        if (!backToCode.editorVisible || backToCode.rightVisible || backToCode.overflow) {
                            report(
                                `mobile switch back to Code failed (${JSON.stringify(backToCode)})`,
                                "mobile /playground/",
                            )
                        }
                    } finally {
                        await context.close()
                    }
                },
            ],
            (task) => task(),
        )
    })
}

// Creates the shared sweep runtime: worker lanes, part registry, browser context tracking and result reporting
export function createSweepRuntime({ quick, only, changed, base }) {
    const started = Date.now()
    const sizes = quick ? screens.filter((screen) => screen.quick) : screens
    // Every built page, and the missing page's own file
    const builtPages = [
        ...globSync("**/index.html", { cwd: resolve("dist") }).map((file) => {
            const folder = file.split(/[\\/]/).slice(0, -1).join("/")
            return folder ? `/${folder}/` : "/"
        }),
        "/404.html",
    ]
    // WORKERS or FLUXERLY_MAX_CONCURRENCY overrides the default worker count from concurrency.mjs
    const workers = cpuBudget({ envVar: "WORKERS" })
    const browserCount = resolveBrowserCount({ workers })
    // Software SwiftShader draws in each browser's single GPU process, so cap concurrent WebGL tasks to 1 per browser
    const webglLimit = process.env.CHECK_BROWSER ? workers : browserCount

    // With --changed, the areas the changed files reach. Without it, or when they reach everything, every page counts
    let reach
    if (changed) {
        let paths
        try {
            paths = changedPaths(repositoryRoot, base)
        } catch (error) {
            // A base that a force push left out of the history can't say what changed, so every screen is tested instead
            console.log(`${error instanceof Error ? error.message : error}, so every part and page is tested`)
        }
        if (paths) {
            const { areas, reasons } = areasForChanges(paths, repositoryRoot)
            for (const reason of reasons) console.log(reason)
            if (areas !== "all") reach = areas
        }
    }
    const covers = (route) => !reach || reach.has(areaOf(route))

    const found = new Map()
    const report = (rule, where) => {
        if (!found.has(rule)) found.set(rule, new Set())
        found.get(rule).add(where)
    }

    // Every context comes from here. A part that opens a page in an area its list leaves out fails, since --changed would
    // skip it for a change there
    const running = new AsyncLocalStorage()

    // The places for busy pages that every part shares, handed out highest priority first so long checks never wait behind small ones
    const { lane, inParallel } = createLaneScheduler(
        workers,
        () => {
            const owner = running.getStore()
            return owner ? (partPriority[owner.name] ?? 0) : 0
        },
        { webglLimit },
    )

    // Each part with the pages it opens, which say the areas a --changed run picks it for. A part that works one page at a
    // time is serial and holds one place for its whole run
    const parts = new Map()
    const part = (name, pages, work) => {
        if (!groups.includes(name)) throw new Error(`The screen check ${name} is missing from the group list`)
        parts.set(name, { name, pages, work, areas: new Set(pages.map(areaOf)) })
    }
    const serial = (name, pages, work) => part(name, pages, (list) => lane(() => work(list)))

    let site
    let browsers = []
    let activeWebgl = []
    let opened = 0

    const newContext = async (options, { webgl = true } = {}) => {
        let pick
        if (webgl && browsers.length > 1) {
            pick = 0
            for (let index = 1; index < browsers.length; index++) {
                if (activeWebgl[index] < activeWebgl[pick]) pick = index
            }
            activeWebgl[pick]++
        } else {
            pick = opened++ % browsers.length
        }
        let context
        try {
            context = await browsers[pick].newContext(options)
        } catch (error) {
            if (webgl && browsers.length > 1) activeWebgl[pick]--
            throw error
        }
        if (webgl && browsers.length > 1) {
            let released = false
            context.on("close", () => {
                if (released) return
                released = true
                activeWebgl[pick]--
            })
        }
        const owner = running.getStore()
        context.on("request", (request) => {
            if (!owner || !request.isNavigationRequest() || request.frame().parentFrame()) return
            const url = new URL(request.url())
            if (url.origin === site.url && !owner.areas.has(areaOf(url.pathname)))
                report(`the ${owner.name} check opens a page its list leaves out: ${url.pathname}`, owner.name)
        })
        return context
    }

    const openPage = async ({ width, height, touch, dpr }, mode = "still", options = {}) => {
        const {
            tour = false,
            webgl = true,
            blankImages = false,
        } = typeof options === "boolean" ? { tour: options } : options
        // A phone's browser, with a coarse pointer, so the touch rules apply as they do on a device
        const context = await newContext(
            {
                viewport: { width, height },
                hasTouch: Boolean(touch),
                isMobile: Boolean(touch),
                deviceScaleFactor: dpr ?? 1,
                ...(blankImages ? { extraHTTPHeaders: { "x-check-blank-images": "1" } } : {}),
            },
            { webgl },
        )
        const page = await context.newPage()
        page.on("pageerror", (error) => report(`page error: ${error.message.slice(0, 120)}`, `${width}x${height}`))
        if (mode)
            await page.addInitScript(
                ([key, value]) => {
                    try {
                        localStorage.setItem(key, value)
                    } catch {}
                },
                [experienceKey, mode],
            )
        if (!tour)
            await page.addInitScript((key) => {
                try {
                    localStorage.setItem(key, "1")
                } catch {}
            }, tourKey)
        if (!webgl) await page.addInitScript(disableWebgl)
        return { context, page }
    }

    async function run() {
        const chosen = groups
            .map((name) => parts.get(name))
            .filter((check) => (!only || only.includes(check.name)) && check.pages.some(covers))
        if (chosen.length === 0) {
            console.log("No screen check covers the changed files")
            process.exit(0)
        }
        site = await serveSite()
        // BROWSERS starts that many browsers and hands out contexts in turn. Software drawing goes through each browser's one GPU
        // process, so a few browsers share a machine with many cores better than one, with raster threads capped to avoid oversubscription
        const launchOptions = browserCount > 1 ? { rasterThreads: 2 } : {}
        browsers = await Promise.all(Array.from({ length: browserCount }, () => launchBrowser(site.url, launchOptions)))
        activeWebgl = Array.from({ length: browsers.length }, () => 0)
        opened = 0
        const seconds = () => Math.round((Date.now() - started) / 1000)
        // Says which parts are on, so a long run is never silent. A part that stops on an error fails the run and the others go on
        const outcomes = await Promise.allSettled(
            chosen.map((check) =>
                running.run(check, async () => {
                    console.log(`${check.name}: starting at ${seconds()} s`)
                    await check.work(check.pages)
                    console.log(`${check.name}: done at ${seconds()} s`)
                }),
            ),
        )
        outcomes.forEach((outcome, index) => {
            if (outcome.status === "fulfilled") return
            console.error(outcome.reason)
            report(
                `the ${chosen[index].name} check stopped: ${String(outcome.reason?.message ?? outcome.reason).split("\n")[0]}`,
                chosen[index].name,
            )
        })
        await Promise.all(browsers.map((browser) => browser.close()))
        site.close()

        const ran = chosen.length < groups.length ? `, ${chosen.map((check) => check.name).join(", ")}` : ""
        if (found.size === 0) {
            console.log(`Sweep clean: ${sizes.length} screens${ran}`)
        } else {
            console.log(`Sweep found ${found.size} kinds of problem across ${sizes.length} screens`)
            for (const [rule, where] of [...found].sort((a, b) => b[1].size - a[1].size)) {
                const places = [...where]
                console.log(
                    `[${places.length}] ${rule}: ${places.slice(0, 6).join(" | ")}${places.length > 6 ? " ..." : ""}`,
                )
            }
            process.exitCode = 1
        }
    }

    const runtime = {
        quick,
        sizes,
        builtPages,
        covers,
        report,
        lane,
        inParallel,
        part,
        serial,
        newContext,
        openPage,
        get site() {
            return site
        },
        run,
    }
    registerPlaygroundPart(runtime)
    return runtime
}
