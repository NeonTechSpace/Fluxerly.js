import { AsyncLocalStorage } from "node:async_hooks"
import { existsSync, globSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { cpuBudget, parsePositiveInt } from "../../../../scripts/concurrency.mjs"
import { snapshotContent } from "../../docs/snapshot-content.mjs"
import { channelTargets, validateSnapshot } from "../../versions.js"
import { areasForChanges, baseFlag, changedPaths, repositoryRoot } from "../changed.mjs"
import {
    layoutStorageKey,
    splitStorageKey,
    wideInspectorSplitStorageKey,
    wideSplitStorageKey,
} from "../../../src/lib/playground-layout.ts"
import { experienceKey, foldedScreens, launchBrowser, screens, serveSite, tourKey } from "../lib.mjs"
import { checkCompleteBots, checkFoldedChannel, checkPlaygroundTour, checkRuntimeRetry } from "./playground-bots.mjs"

// Every check part, longest first, so the long ones start first instead of finishing alone at the end. A misspelled name
// in --only would otherwise run nothing and report clean
export const groups = [
    "alive",
    "questions",
    "scroll",
    "install",
    "layout",
    "models",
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
    "scenes",
]

// Default scheduling priority per part: heavier checks take lanes ahead of large pools of short jobs
export const partPriority = {
    alive: 160,
    questions: 150,
    scroll: 140,
    choice: 130,
    sky: 125,
    scenes: 122,
    docs: 120,
    layout: 110,
    models: 105,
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

/**
 * What each painted icon covers of its square: For 64 rows from top to bottom, the share of the width where paint starts and
 * ends, or null for an empty row. An opening shows its object so large that the empty corners of its square reach over the words
 */
export async function paintedRows() {
    const { default: sharp } = await import("sharp")
    const rows = 64
    const icons = globSync("public/art/icons/*-640.webp")
    return Object.fromEntries(
        await Promise.all(
            icons.map(async (file) => {
                const { data } = await sharp(file).ensureAlpha().resize(rows, rows, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } }).extractChannel(3).raw().toBuffer({ resolveWithObject: true })
                const spans = Array.from({ length: rows }, (_, row) => {
                    const painted = [...data.subarray(row * rows, (row + 1) * rows)].flatMap((alpha, at) => (alpha > 24 ? [at] : []))
                    return painted.length ? [painted[0] / rows, (painted.at(-1) + 1) / rows] : null
                })
                return [file.replaceAll("\\", "/").split("/").at(-1).replace("-640.webp", ""), spans]
            }),
        ),
    )
}

/**
 * In the page: the boxes of the words in an element, without the padded boxes of the elements around them. A line's box also has
 * room over its capitals and under its last letters, which a poster's title doesn't paint: a fifth of the type's size above it,
 * and a quarter below it when no letter reaches down there
 */
export function wordLines(element) {
    const lines = []
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
    const range = document.createRange()
    while (walker.nextNode()) {
        if (!walker.currentNode.textContent.trim()) continue
        range.selectNodeContents(walker.currentNode)
        const size = Number.parseFloat(getComputedStyle(walker.currentNode.parentElement).fontSize) * (Number.parseFloat(getComputedStyle(document.body).zoom) || 1)
        for (const { left, right, top, bottom, width } of range.getClientRects()) lines.push({ left, right, width, top: top + size * 0.2, bottom: bottom - size * (/[gjpqy]/.test(walker.currentNode.data) ? 0.04 : 0.24) })
    }
    return lines
}

/** In the page: whether the paint of an icon's picture covers part of a line of text by more than reach px both ways */
export function paintCovers(spans, image, line, reach) {
    if (Math.min(image.right, line.right) - Math.max(image.left, line.left) <= reach) return false
    const high = image.height / spans.length
    let covered = 0
    for (const [row, span] of spans.entries()) {
        const top = image.top + row * high
        const shared = Math.min(top + high, line.bottom) - Math.max(top, line.top)
        if (!span || shared <= 0) continue
        const left = image.left + span[0] * image.width
        const right = image.left + span[1] * image.width
        if (Math.min(right, line.right) - Math.max(left, line.left) > reach) covered += shared
    }
    return covered > reach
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
        // The deferred build can write the current size before ResizeObserver delivers it.
        // Match the actual viewBox in either callback, regardless of delivery order.
        const checkSize = () => {
            const box = night.getBoundingClientRect()
            window.lineDue = svg.getAttribute("viewBox") !== `0 0 ${box.width} ${box.height}`
        }
        new ResizeObserver(checkSize).observe(night)
        new MutationObserver(checkSize).observe(svg, {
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
    const { report, inParallel, part, newContext, openPage } = ctx

    // Hold the real island until the browser has painted the static editor, then compare the same boxes.
    const snapshot = (page) => page.evaluate(() => {
        const rect = (element) => {
            if (!element) return []
            const { x, y, width, height } = element.getBoundingClientRect()
            return width && height ? [x, y, width, height].map(Math.round) : []
        }
        const boxes = {}
        for (const selector of [".pg-workbench", ".pg-split", ".pg-mobile-switcher", ".pg-editor-pane", ".pg-right-pane", ".pg-inspector-pane", ".pg-chat-log"]) {
            boxes[selector] = rect(document.querySelector(selector))
        }
        const buttons = [...document.querySelectorAll(".pg-layout-btn")].filter((el) => rect(el).length)
        for (const button of buttons) boxes[button.dataset.panes] = rect(button)
        const code = document.querySelector(".cm-line") ?? document.querySelector(".pg-ssr-code")
        if (code) {
            const text = document.createTreeWalker(code, NodeFilter.SHOW_TEXT).nextNode()
            if (text?.length) {
                const range = document.createRange()
                range.setStart(text, 0)
                range.setEnd(text, 1)
                boxes.firstCharacter = rect(range)
            }
        }
        const headers = [...document.querySelectorAll(".pg-split > .pg-pane > .pg-pane-head")].map(rect).filter((box) => box.length)
        return {
            boxes,
            ready: document.querySelector(".pg")?.hasAttribute("data-layout-ready"),
            visible: document.querySelector(".pg-workbench")?.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
            colors: buttons.map((el) => getComputedStyle(el).color),
            pressed: buttons.find((el) => el.getAttribute("aria-pressed") === "true")?.dataset.panes,
            handles: [...document.querySelectorAll(".pg-split-handle")].filter((el) => rect(el).length).length,
            headers: headers.map((box) => box[3]),
            overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
        }
    })

    const firstPaint = async (width, height, pref, panes, split) => {
        // An upright screen has the code above, so its share is a height, and only a single view hides the choice of layouts
        const tall = (width >= 700 && height >= 960 && width / height < 0.8) || (width >= 620 && width <= 899 && height >= 780 && width / height <= 0.9)
        const along = tall && panes > 1 ? 3 : 2
        const where = `first paint ${width}x${height} preference ${pref} /playground/`
        const noJs = pref === "no-js"
        const context = await newContext({ viewport: { width, height }, reducedMotion: "reduce", javaScriptEnabled: !noJs }, { webgl: false })
        const page = await context.newPage()
        let release
        const held = new Promise((resolve) => { release = resolve })
        try {
            page.on("pageerror", (e) => report(e.message.slice(0, 140), where))
            page.on("console", (msg) => {
                if (msg.type() === "error") report(msg.text().slice(0, 140), where)
            })
            await page.addInitScript(({ pref, entries }) => {
                if (window !== top) return
                if (pref === "blocked") {
                    Object.defineProperty(window, "localStorage", { get() { throw new DOMException("Blocked", "SecurityError") } })
                } else {
                    for (const [k, v] of entries) localStorage.setItem(k, v)
                }
            }, {
                pref,
                entries: [[layoutStorageKey, pref], [splitStorageKey, pref === "invalid" ? "99" : "62"],
                    [wideSplitStorageKey, "34"], [wideInspectorSplitStorageKey, "28"]],
            })
            await page.route("**/_astro/Playground*.js", async (route) => {
                await held
                await route.continue()
            })
            await page.goto(ctx.site.url + "/playground/", { waitUntil: noJs ? "load" : "commit" })
            if (!noJs) {
                await page.locator(".pg-ssr-code").waitFor({ state: "visible" })
                await page.evaluate(() => document.fonts.ready.then(() => {}))
                await frames(page)
            }
            const before = await snapshot(page)
            const editor = before.boxes[".pg-editor-pane"]
            if (before.ready || !before.visible || !before.boxes.firstCharacter || before.overflow ||
                before.handles !== panes - 1 || Boolean(before.boxes[".pg-mobile-switcher"].length) !== (panes === 1) ||
                Math.abs(editor[along] - before.boxes[".pg-split"][along] * split / 100) > 2 ||
                before.headers.length !== panes || Math.max(...before.headers) - Math.min(...before.headers) > 2)
                report(`Wrong layout before hydration: ${JSON.stringify(before)}`, where)
            if (noJs) {
                if (!await page.locator(".playground-noscript").isVisible()) report("Missing noscript notice", where)
                return
            }
            if (await page.locator(".pg-tri-preview:not([aria-hidden=true]), .pg-tri-preview [id]").count())
                report("Preview must stay hidden from assistive technology and avoid duplicate IDs", where)
            release()
            await page.locator(".pg[data-layout-ready] .cm-line").first().waitFor({ state: "visible" })
            await settle(page)
            const after = await snapshot(page)
            if (!after.ready || after.overflow || after.handles !== panes - 1 || await page.locator(".pg-tri-preview").count() ||
                after.pressed !== (width > 1080 || tall || (width >= 740 && height >= 560) ? String(panes) : undefined) ||
                JSON.stringify(before.colors) !== JSON.stringify(after.colors))
                report(`Wrong layout after hydration: ${JSON.stringify(after)}`, where)
            for (const [label, box] of Object.entries(before.boxes)) {
                const next = after.boxes[label]
                if (box.length !== next?.length || box.some((n, i) => Math.abs(n - next[i]) > 2))
                    report(`${label} moved during hydration: ${box} -> ${next}`, where)
            }
            if (pref === "blocked") {
                await page.locator('.pg-layout-btn[data-panes="1"]').click()
                await page.locator('.pg-split[data-layout="single"]').waitFor()
            }
        } finally {
            release()
            await context.close()
        }
    }

    part("playground", ["/playground/"], async () => {
        await inParallel(
            [
                () => checkCompleteBots(ctx),
                () => checkFoldedChannel(ctx),
                () => checkPlaygroundTour(ctx),
                () => checkRuntimeRetry(ctx),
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
                                // The note stands above its button, so the bridge reaches down from it
                                if (!(Number.parseFloat(bridge.bottom) < 0))
                                    issues.push(
                                        `nightly tooltip hover bridge bottom is ${bridge.bottom}, expected negative`,
                                    )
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

                        // Verify desktop 1-pane / 2-pane switcher, zero horizontal shift, pane switching, events and faults within reach and preserved filter
                        const layoutBtns = page.locator(".pg-layout-switch button")
                        const layoutBtnCount = await layoutBtns.count()
                        if (layoutBtnCount !== 2) {
                            report(
                                `desktop /playground/ expected 2 layout buttons (1 Pane / 2 Panes), got ${layoutBtnCount}`,
                                "desktop /playground/",
                            )
                        }
                        await page.locator(".pg-filter-btn", { hasText: "All" }).click()
                        await frames(page)
                        const desktopOneBtn = page.locator(".pg-layout-switch button", { hasText: "1 Pane" })
                        const desktopTwoBtn = page.locator(".pg-layout-switch button", { hasText: "2 Panes" })
                        const readDesktopPaneState = () =>
                            page.evaluate(() => {
                                const events = document.querySelector(".pg-events-btn")
                                return {
                                    wbHeight: Math.round(
                                        document.querySelector(".pg-workbench")?.getBoundingClientRect().height ?? 0,
                                    ),
                                    switcherVisible:
                                        (document.querySelector(".pg-mobile-switcher")?.getBoundingClientRect()
                                            .height ?? 0) > 0,
                                    separators: document.querySelectorAll('.pg-split-handle[role="separator"]').length,
                                    editorVisible:
                                        (document.querySelector(".pg-editor-pane")?.getBoundingClientRect().width ??
                                            0) > 0,
                                    rightVisible:
                                        (document.querySelector(".pg-right-pane")?.getBoundingClientRect().width ?? 0) >
                                        0,
                                    eventsReachable: Boolean(
                                        events && !events.disabled && events.getBoundingClientRect().width >= 44,
                                    ),
                                    allPressed: [...document.querySelectorAll(".pg-filter-btn")]
                                        .find((b) => b.textContent?.trim() === "All")
                                        ?.getAttribute("aria-pressed"),
                                    overflow:
                                        document.documentElement.scrollWidth >
                                        document.documentElement.clientWidth + 1,
                                }
                            })

                        const beforeDesktopOneBox = await desktopOneBtn.boundingBox()
                        const beforeDesktopState = await readDesktopPaneState()
                        await desktopOneBtn.click()
                        await frames(page)
                        const afterDesktopOneBox = await desktopOneBtn.boundingBox()
                        if (
                            beforeDesktopOneBox &&
                            afterDesktopOneBox &&
                            Math.abs(beforeDesktopOneBox.x - afterDesktopOneBox.x) > 2
                        ) {
                            report(
                                `desktop 1-pane toggle shifted horizontally (${Math.round(beforeDesktopOneBox.x)}px -> ${Math.round(afterDesktopOneBox.x)}px)`,
                                "desktop /playground/",
                            )
                        }
                        const desktopOneCode = await readDesktopPaneState()
                        if (
                            !desktopOneCode.switcherVisible ||
                            desktopOneCode.separators !== 0 ||
                            !desktopOneCode.editorVisible ||
                            desktopOneCode.rightVisible ||
                            desktopOneCode.overflow ||
                            Math.abs(desktopOneCode.wbHeight - beforeDesktopState.wbHeight) > 2
                        ) {
                            report(
                                `desktop 1-pane Code state wrong (${JSON.stringify({ beforeWbH: beforeDesktopState.wbHeight, ...desktopOneCode })})`,
                                "desktop /playground/",
                            )
                        }

                        await page.locator(".pg-mobile-seg", { hasText: "Channel" }).click()
                        await frames(page)
                        const desktopOneChannel = await readDesktopPaneState()
                        if (
                            desktopOneChannel.editorVisible ||
                            !desktopOneChannel.rightVisible ||
                            !desktopOneChannel.eventsReachable ||
                            desktopOneChannel.overflow
                        ) {
                            report(
                                `desktop 1-pane Channel state wrong (${JSON.stringify(desktopOneChannel)})`,
                                "desktop /playground/",
                            )
                        }

                        await page.locator(".pg-mobile-seg", { hasText: "Inspector" }).click()
                        await frames(page)
                        const desktopOneInspector = await readDesktopPaneState()
                        if (
                            desktopOneInspector.editorVisible ||
                            !desktopOneInspector.rightVisible ||
                            desktopOneInspector.allPressed !== "true" ||
                            desktopOneInspector.overflow
                        ) {
                            report(
                                `desktop 1-pane Inspector state wrong (${JSON.stringify(desktopOneInspector)})`,
                                "desktop /playground/",
                            )
                        }

                        await page.locator(".pg-mobile-seg", { hasText: "Code" }).click()
                        await frames(page)
                        const beforeDesktopTwoBox = await desktopTwoBtn.boundingBox()
                        await desktopTwoBtn.click()
                        await frames(page)
                        const afterDesktopTwoBox = await desktopTwoBtn.boundingBox()
                        if (
                            beforeDesktopTwoBox &&
                            afterDesktopTwoBox &&
                            Math.abs(beforeDesktopTwoBox.x - afterDesktopTwoBox.x) > 2
                        ) {
                            report(
                                `desktop return to 2 Panes shifted horizontally (${Math.round(beforeDesktopTwoBox.x)}px -> ${Math.round(afterDesktopTwoBox.x)}px)`,
                                "desktop /playground/",
                            )
                        }
                        const desktopBackTwo = await readDesktopPaneState()
                        if (
                            desktopBackTwo.switcherVisible ||
                            desktopBackTwo.separators !== 1 ||
                            !desktopBackTwo.editorVisible ||
                            !desktopBackTwo.rightVisible ||
                            desktopBackTwo.allPressed !== "true" ||
                            desktopBackTwo.overflow
                        ) {
                            report(
                                `desktop return to 2 Panes state wrong (${JSON.stringify(desktopBackTwo)})`,
                                "desktop /playground/",
                            )
                        }
                    } finally {
                        await context.close()
                    }
                },
                // Wide 3-pane checks: header alignment, inspector divider drag clamping, anchored 2/3-pane toggle and preserved Inspector state
                async () => {
                    const { context, page } = await openPage({ width: 1920, height: 1080 }, "immersive", { webgl: false })
                    try {
                        await page.goto(`${ctx.site.url}/playground/`, { waitUntil: "load" })
                        await settle(page)
                        await page.waitForSelector(".pg-stage-title", { timeout: 20000 })

                        // The bot's painted object floats in Motion, whole inside the channel, and never lies over the commands to try
                        const stage = await page.evaluate(() => {
                            const box = (selector) => document.querySelector(selector)?.getBoundingClientRect()
                            const object = box(".pg-object")
                            const log = box(".pg-chat-log")
                            const commands = box(".pg-try-grid")
                            if (!object || !log || !commands) return undefined
                            return {
                                float: getComputedStyle(document.querySelector(".pg-object-float")).animationName,
                                size: Math.round(object.width),
                                cut: Math.round(
                                    Math.max(log.left - object.left, object.right - log.right, log.top - object.top),
                                ),
                                overCommands: Math.round(object.bottom - commands.top),
                            }
                        })
                        if (!stage) report("wide /playground/ misses its stage", "wide /playground/")
                        else if (stage.float === "none" || stage.size < 180 || stage.cut > 12 || stage.overCommands > 8)
                            report(`wide /playground/ stage is off (${JSON.stringify(stage)})`, "wide /playground/")

                        const checkHeaders = () =>
                            page.evaluate(() => {
                                const heads = [
                                    document.querySelector(".pg-editor-pane .pg-pane-head")?.getBoundingClientRect(),
                                    document.querySelector(".pg-right-pane .pg-pane-head")?.getBoundingClientRect(),
                                    document.querySelector(".pg-inspector-pane .pg-pane-head")?.getBoundingClientRect(),
                                ]
                                return {
                                    heights: heads.map((h) => (h ? Math.round(h.height) : 0)),
                                    overflow:
                                        document.documentElement.scrollWidth >
                                        document.documentElement.clientWidth + 1,
                                    separators: document.querySelectorAll('.pg-split-handle[role="separator"]').length,
                                }
                            })

                        const initial = await checkHeaders()
                        if (initial.separators !== 2) {
                            report(`wide /playground/ expected 2 separators, got ${initial.separators}`, "wide /playground/")
                        }
                        if (
                            initial.heights.some((h) => h === 0) ||
                            Math.max(...initial.heights) - Math.min(...initial.heights) > 2
                        ) {
                            report(
                                `wide /playground/ 3-pane headers misaligned (${initial.heights.join("px / ")}px)`,
                                "wide /playground/",
                            )
                        }
                        if (initial.overflow) {
                            report("wide /playground/ overflows horizontally", "wide /playground/")
                        }

                        // Drag Inspector divider far left: Editor must not shrink and Channel header must stay aligned below 420px
                        const editorBefore = Number(
                            await page.locator(".pg-split-handle-editor").getAttribute("aria-valuenow"),
                        )
                        const insHandle = page.locator(".pg-split-handle-inspector")
                        const box = await insHandle.boundingBox()
                        if (!box) {
                            report("wide /playground/ missing inspector split handle box", "wide /playground/")
                        } else {
                            const cx = box.x + box.width / 2
                            const cy = box.y + box.height / 2
                            await page.mouse.move(cx, cy)
                            await page.mouse.down()
                            await page.mouse.move(200, cy, { steps: 6 })
                            await page.mouse.up()
                            await frames(page)
                            const editorAfter = Number(
                                await page.locator(".pg-split-handle-editor").getAttribute("aria-valuenow"),
                            )
                            const insAfter = Number(await insHandle.getAttribute("aria-valuenow"))
                            const resizingAttr = await page.locator(".pg-split").getAttribute("data-resizing")
                            if (editorAfter !== editorBefore) {
                                report(
                                    `dragging inspector divider altered editor width (${editorBefore}% -> ${editorAfter}%)`,
                                    "wide /playground/",
                                )
                            }
                            if (insAfter !== 22) {
                                report(`inspector divider drag expected 22% clamp, got ${insAfter}%`, "wide /playground/")
                            }
                            if (resizingAttr !== null) {
                                report(`split stayed in resizing state (${resizingAttr}) after pointerup`, "wide /playground/")
                            }
                            // Verify narrow Channel header (< 420px) stays aligned with Editor and Inspector headers
                            const narrowHeaders = await checkHeaders()
                            if (Math.max(...narrowHeaders.heights) - Math.min(...narrowHeaders.heights) > 2) {
                                report(
                                    `narrow 3-pane Channel header misaligned (${narrowHeaders.heights.join("px / ")}px)`,
                                    "wide /playground/",
                                )
                            }
                        }

                        // Populate logs so the Logs panel scrolls to bottom, open Logs in 2 Panes too, and verify exact scrollTop & zero animation replays on 3 -> 2 -> 3
                        await page.locator(".pg-filter-btn", { hasText: "All" }).click()
                        for (let i = 0; i < 6; i++) {
                            // The empty stage offers the commands large, and the row of them takes over after the first
                            await page.locator(i === 0 ? ".pg-try-card" : ".pg-quick-chip", { hasText: "!ping" }).first().click()
                            await page.waitForFunction(
                                (expected) => document.querySelectorAll(".pg-msg-bot").length >= expected,
                                i + 1,
                                { timeout: 10000 },
                            )
                        }
                        await frames(page)

                        // A message, its request, the reply, the log line, the code that answered and the inspector's rows are
                        // one trip: Together in the channel, under the same number, and lit together when any part is pointed at
                        await page.locator('.pg-trip[data-trip="2"] .pg-msg-user').hover()
                        const trip = await page.evaluate(() => {
                            const own = document.querySelector('.pg-trip[data-trip="2"]')
                            const order = [".pg-msg-user", ".pg-stop:not(.pg-stop-log)", ".pg-msg-bot", ".pg-stop-log"].map(
                                (part) => own?.querySelector(part)?.getBoundingClientRect().top ?? -1,
                            )
                            const rows = document.querySelectorAll('.pg-inspector-pane .pg-log-row[data-trip="2"]')
                            return {
                                order,
                                number: own?.querySelector(".pg-msg-number")?.textContent,
                                head: document.querySelector('.pg-inspector-pane .pg-trip-head[data-trip="2"]')?.textContent,
                                rows: rows.length,
                                linked: [...rows].every((row) => row.hasAttribute("data-linked-part")),
                                foreign: document.querySelectorAll('[data-trip]:not([data-trip="2"])[data-linked-part]').length,
                                code: document.querySelector(".cm-lit")?.textContent?.trim(),
                            }
                        })
                        if (
                            trip.order.some((top, index) => top < 0 || (index > 0 && top <= trip.order[index - 1])) ||
                            trip.number !== "02" ||
                            !trip.head?.includes("!ping") ||
                            trip.rows === 0 ||
                            !trip.linked ||
                            trip.foreign > 0 ||
                            !trip.code?.startsWith("ping")
                        )
                            report(`a message's trip doesn't hold together (${JSON.stringify(trip)})`, "wide /playground/")

                        const scrolledBefore = await page.evaluate(() => {
                            const panel = document.querySelector('[id$="-panel-logs"]')
                            if (!panel) return 0
                            panel.scrollTop = Math.max(0, panel.scrollHeight - panel.clientHeight)
                            panel.dispatchEvent(new Event("scroll"))
                            return Math.round(panel.scrollTop)
                        })
                        if (scrolledBefore <= 20) {
                            report(
                                `wide /playground/ Logs panel did not overflow enough to verify scroll preservation (${scrolledBefore}px)`,
                                "wide /playground/",
                            )
                        }

                        const wideLayoutCount = await page.locator(".pg-layout-switch button").count()
                        if (wideLayoutCount !== 3) {
                            report(
                                `wide /playground/ expected 3 layout buttons (1/2/3 Panes), got ${wideLayoutCount}`,
                                "wide /playground/",
                            )
                        }
                        const oneBtn = page.locator(".pg-layout-switch button", { hasText: "1 Pane" })
                        const twoBtn = page.locator(".pg-layout-switch button", { hasText: "2 Panes" })
                        const threeBtn = page.locator(".pg-layout-switch button", { hasText: "3 Panes" })
                        const beforeBtnBox = await twoBtn.boundingBox()
                        await twoBtn.click()
                        await frames(page)
                        const afterBtnBox = await twoBtn.boundingBox()
                        if (
                            beforeBtnBox &&
                            afterBtnBox &&
                            Math.abs(beforeBtnBox.x - afterBtnBox.x) > 2
                        ) {
                            report(
                                `layout toggle shifted horizontally on switch (${Math.round(beforeBtnBox.x)}px -> ${Math.round(afterBtnBox.x)}px)`,
                                "wide /playground/",
                            )
                        }
                        if ((await page.locator('.pg-split-handle[role="separator"]').count()) !== 1) {
                            report("switching to 2 Panes on wide screen did not collapse to 1 separator", "wide /playground/")
                        }
                        // Open Logs while in wider 2-pane mode so clamped scrollTop is exercised before testing 1-pane and returning to 3-pane
                        await page.locator('[id$="-tab-logs"]').click()
                        await frames(page)

                        const readWideSingleState = () =>
                            page.evaluate(() => {
                                const events = document.querySelector(".pg-events-btn")
                                return {
                                    switcherVisible:
                                        (document.querySelector(".pg-mobile-switcher")?.getBoundingClientRect()
                                            .height ?? 0) > 0,
                                    separators: document.querySelectorAll('.pg-split-handle[role="separator"]').length,
                                    editorVisible:
                                        (document.querySelector(".pg-editor-pane")?.getBoundingClientRect().width ??
                                            0) > 0,
                                    rightVisible:
                                        (document.querySelector(".pg-right-pane")?.getBoundingClientRect().width ?? 0) >
                                        0,
                                    eventsReachable: Boolean(
                                        events && !events.disabled && events.getBoundingClientRect().width >= 44,
                                    ),
                                    allPressed: [...document.querySelectorAll(".pg-filter-btn")]
                                        .find((b) => b.textContent?.trim() === "All")
                                        ?.getAttribute("aria-pressed"),
                                    reanimatedRows: document.querySelectorAll(
                                        '[id$="-panel-logs"] .pg-log-row[data-animate="true"]',
                                    ).length,
                                    overflow:
                                        document.documentElement.scrollWidth >
                                        document.documentElement.clientWidth + 1,
                                }
                            })

                        // 2 -> 1: verify anchored toggle, pane switcher, events and faults within reach and preserved Inspector filter
                        const beforeOneBox = await oneBtn.boundingBox()
                        await oneBtn.click()
                        await frames(page)
                        const afterOneBox = await oneBtn.boundingBox()
                        if (beforeOneBox && afterOneBox && Math.abs(beforeOneBox.x - afterOneBox.x) > 2) {
                            report(
                                `wide 1-pane toggle shifted horizontally (${Math.round(beforeOneBox.x)}px -> ${Math.round(afterOneBox.x)}px)`,
                                "wide /playground/",
                            )
                        }
                        const wideOneCode = await readWideSingleState()
                        if (
                            !wideOneCode.switcherVisible ||
                            wideOneCode.separators !== 0 ||
                            !wideOneCode.editorVisible ||
                            wideOneCode.rightVisible ||
                            wideOneCode.overflow
                        ) {
                            report(
                                `wide 1-pane Code state wrong (${JSON.stringify(wideOneCode)})`,
                                "wide /playground/",
                            )
                        }
                        await page.locator(".pg-mobile-seg", { hasText: "Channel" }).click()
                        await frames(page)
                        const wideOneChannel = await readWideSingleState()
                        if (
                            wideOneChannel.editorVisible ||
                            !wideOneChannel.rightVisible ||
                            !wideOneChannel.eventsReachable ||
                            wideOneChannel.overflow
                        ) {
                            report(
                                `wide 1-pane Channel state wrong (${JSON.stringify(wideOneChannel)})`,
                                "wide /playground/",
                            )
                        }
                        await page.locator(".pg-mobile-seg", { hasText: "Inspector" }).click()
                        await frames(page)
                        const wideOneInspector = await readWideSingleState()
                        if (
                            wideOneInspector.editorVisible ||
                            !wideOneInspector.rightVisible ||
                            wideOneInspector.allPressed !== "true" ||
                            wideOneInspector.reanimatedRows > 0 ||
                            wideOneInspector.overflow
                        ) {
                            report(
                                `wide 1-pane Inspector state wrong (${JSON.stringify(wideOneInspector)})`,
                                "wide /playground/",
                            )
                        }

                        // 1 -> 2 -> 3: verify anchored return, restored separators, filter, scrollTop and zero animation replays
                        const beforeBackTwoBox = await twoBtn.boundingBox()
                        await twoBtn.click()
                        await frames(page)
                        const afterBackTwoBox = await twoBtn.boundingBox()
                        if (
                            beforeBackTwoBox &&
                            afterBackTwoBox &&
                            Math.abs(beforeBackTwoBox.x - afterBackTwoBox.x) > 2
                        ) {
                            report(
                                `wide 1 -> 2 toggle shifted horizontally (${Math.round(beforeBackTwoBox.x)}px -> ${Math.round(afterBackTwoBox.x)}px)`,
                                "wide /playground/",
                            )
                        }
                        if ((await page.locator('.pg-split-handle[role="separator"]').count()) !== 1) {
                            report("returning from 1 Pane to 2 Panes did not restore 1 separator", "wide /playground/")
                        }

                        await threeBtn.click()
                        await frames(page)
                        const afterReturn = await page.evaluate(() => {
                            const panel = document.querySelector('[id$="-panel-logs"]')
                            return {
                                separators: document.querySelectorAll('.pg-split-handle[role="separator"]').length,
                                allPressed: [...document.querySelectorAll(".pg-filter-btn")]
                                    .find((b) => b.textContent?.trim() === "All")
                                    ?.getAttribute("aria-pressed"),
                                scrollTop: panel ? Math.round(panel.scrollTop) : -1,
                                reanimatedRows: document.querySelectorAll('[id$="-panel-logs"] .pg-log-row[data-animate="true"]').length,
                            }
                        })
                        if (afterReturn.separators !== 2) {
                            report(
                                `returning to 3 Panes expected 2 separators, got ${afterReturn.separators}`,
                                "wide /playground/",
                            )
                        }
                        if (afterReturn.allPressed !== "true") {
                            report(
                                `Inspector All filter reset after 3 -> 2 -> 1 -> 2 -> 3 layout switch (aria-pressed=${afterReturn.allPressed})`,
                                "wide /playground/",
                            )
                        }
                        if (scrolledBefore > 20 && Math.abs(afterReturn.scrollTop - scrolledBefore) > 4) {
                            report(
                                `Inspector scrollTop drifted after 3 -> 2 -> 1 -> 2 -> 3 layout switch (${scrolledBefore}px -> ${afterReturn.scrollTop}px)`,
                                "wide /playground/",
                            )
                        }
                        if (afterReturn.reanimatedRows > 0) {
                            report(
                                `Inspector replayed ${afterReturn.reanimatedRows} row entrance animations after 3 -> 2 -> 1 -> 2 -> 3 switch`,
                                "wide /playground/",
                            )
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
                            page.evaluate(() => {
                                const h = document.querySelector(".pg-split-handle")
                                const sw = document.querySelector(".pg-layout-switch")
                                return {
                                    switcherVisible:
                                        (document.querySelector(".pg-mobile-switcher")?.getBoundingClientRect()
                                            .height ?? 0) > 0,
                                    handleHidden: !h || getComputedStyle(h).display === "none",
                                    layoutSwitchHidden: !sw || getComputedStyle(sw).display === "none",
                                    editorVisible:
                                        (document.querySelector(".pg-editor-pane")?.getBoundingClientRect().width ??
                                            0) > 0,
                                    rightVisible:
                                        (document.querySelector(".pg-right-pane")?.getBoundingClientRect().width ?? 0) >
                                        0,
                                    overflow:
                                        document.documentElement.scrollWidth >
                                        document.documentElement.clientWidth + 1,
                                }
                            })

                        const initial = await readMobileState()
                        if (
                            !initial.switcherVisible ||
                            !initial.handleHidden ||
                            !initial.layoutSwitchHidden ||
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
                // Still mode desktop check: the painted object stands whole and nothing moves, before and after a message
                async () => {
                    const { context, page } = await openPage({ width: 1440, height: 900 }, "still", { webgl: false })
                    try {
                        await page.goto(`${ctx.site.url}/playground/`, { waitUntil: "load" })
                        await settle(page)
                        await page.waitForSelector(".pg-object-whole", { timeout: 20000 })
                        const stillCheck = await page.evaluate(() => {
                            const object = document.querySelector(".pg-object").getBoundingClientRect()
                            const whole = document.querySelector(".pg-object-whole").getBoundingClientRect()
                            return {
                                overflow: Math.round(Math.max(whole.bottom - object.bottom, object.top - whole.top)),
                                parts: document.querySelectorAll(".pg-object-parts").length,
                                running: document
                                    .querySelector(".pg")
                                    .getAnimations({ subtree: true })
                                    .filter((animation) => animation.playState === "running").length,
                            }
                        })
                        if (stillCheck.overflow > 2 || stillCheck.parts || stillCheck.running)
                            report(`Still /playground/ isn't at rest (${JSON.stringify(stillCheck)})`, "still /playground/")
                        // Sending in Still answers all the same, with nothing left moving
                        await page.locator(".pg-try-card").first().click()
                        await page.locator(".pg-trip .pg-msg-bot").waitFor()
                        await page.locator(".pg-trip .pg-stop-log").waitFor()
                        const left = await page.evaluate(
                            () =>
                                document
                                    .querySelector(".pg")
                                    .getAnimations({ subtree: true })
                                    .filter((animation) => animation.playState === "running").length,
                        )
                        if (left) report(`Still /playground/ moves after a message (${left} animations)`, "still /playground/")
                    } finally {
                        await context.close()
                    }
                },
                // Every panel a button opens stays on the screen, on all of them
                ...chunkScreens(ctx.sizes, 11).map((chunk) => async () => {
                    const { context, page } = await openPage(chunk[0], "still", { webgl: false })
                    try {
                        await page.goto(`${ctx.site.url}/playground/`, { waitUntil: "load" })
                        await page.locator(".pg-try-card:enabled").first().waitFor({ state: "attached", timeout: 30000 })
                        for (const screen of chunk) {
                            await page.setViewportSize({ width: screen.width, height: screen.height })
                            await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }))
                            await frames(page)
                            const single = await page.locator(".pg-mobile-switcher").isVisible()
                            for (const [pane, trigger, panel, reach] of [
                                ["Code", ".pg-library-btn", ".pg-library-panel", ".pg-complete-btn"],
                                ["Code", ".pg-code-menu-btn", ".pg-code-menu-panel", ".pg-head-btn"],
                                ["Channel", ".pg-events-btn", ".pg-events-panel", ".pg-fault-btn"],
                            ]) {
                                if (single)
                                    await page
                                        .locator(".pg-mobile-switcher")
                                        .getByRole("button", { name: pane, exact: true })
                                        .click()
                                await page.locator(trigger).click()
                                const problem = await page.evaluate(
                                    ([panel, reach]) => {
                                        const box = document.querySelector(panel).getBoundingClientRect()
                                        if (box.width === 0) return "did not open"
                                        if (box.left < -1 || box.right > innerWidth + 1 || box.top < -1) return "off screen"
                                        // The last thing in it, once it is scrolled to, can be pressed
                                        const last = [...document.querySelectorAll(`${panel} ${reach}`)].at(-1)
                                        last.scrollIntoView({ block: "nearest", behavior: "instant" })
                                        const at = last.getBoundingClientRect()
                                        const found = document.elementFromPoint(at.x + at.width / 2, at.y + at.height / 2)
                                        return last.contains(found) ? "" : "has a button out of reach"
                                    },
                                    [panel, reach],
                                )
                                if (problem) report(`${panel} ${problem}`, `${screen.name} /playground/`)
                                await page.keyboard.press("Escape")
                                if (await page.locator(panel).isVisible())
                                    report(`${panel} stays open on Escape`, `${screen.name} /playground/`)
                                await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }))
                            }
                            // One screen holds the whole studio, from its bar to the switch between its views
                            const studio = await page.evaluate(() => {
                                const switcher = document.querySelector(".pg-mobile-switcher").getBoundingClientRect()
                                const split = document.querySelector(".pg-split").getBoundingClientRect()
                                return { bottom: Math.round(Math.max(switcher.bottom, split.bottom)), height: Math.round(split.height) }
                            })
                            if (screen.height >= 540 && studio.bottom > screen.height + 1)
                                report(`the studio ends ${studio.bottom - screen.height} px below the screen`, `${screen.name} /playground/`)
                            if (studio.height < 180) report(`the studio's panes are only ${studio.height} px tall`, `${screen.name} /playground/`)
                        }
                    } finally {
                        await context.close()
                    }
                }),
                // An upright screen has the code above and what it does below, with a divider that moves up and down
                async () => {
                    const { context, page } = await openPage({ width: 820, height: 1180, touch: true }, "still", { webgl: false })
                    try {
                        await page.goto(`${ctx.site.url}/playground/`, { waitUntil: "load" })
                        await settle(page)
                        const read = () =>
                            page.evaluate(() => {
                                const code = document.querySelector(".pg-editor-pane").getBoundingClientRect()
                                const channel = document.querySelector(".pg-right-pane").getBoundingClientRect()
                                return { code: Math.round(code.height), above: code.bottom <= channel.top, wide: code.width > 760 }
                            })
                        const before = await read()
                        const divider = page.locator(".pg-split-handle-editor")
                        if ((await divider.getAttribute("aria-orientation")) !== "horizontal")
                            report("the divider of the upright layout isn't announced as horizontal", "upright /playground/")
                        await divider.focus()
                        await page.keyboard.press("ArrowUp")
                        await page.keyboard.press("ArrowUp")
                        await frames(page)
                        const after = await read()
                        if (!before.above || !before.wide || !(after.code < before.code - 20))
                            report(`upright layout is off (${JSON.stringify({ before, after })})`, "upright /playground/")
                    } finally {
                        await context.close()
                    }
                },
                () => firstPaint(1440, 900, "1", 1, 100),
                () => firstPaint(1440, 900, "2", 2, 62),
                () => firstPaint(1440, 700, "1", 1, 100),
                () => firstPaint(1920, 1080, "1", 1, 100),
                () => firstPaint(1920, 1080, "2", 2, 62),
                () => firstPaint(1920, 1080, "3", 3, 34),
                () => firstPaint(390, 844, "2", 1, 100),
                () => firstPaint(820, 1180, "3", 2, 62),
                // A foldable's inner screen, held upright and turned
                () => firstPaint(690, 829, "2", 2, 62),
                () => firstPaint(829, 690, "2", 2, 62),
                () => firstPaint(1200, 1800, "3", 3, 62),
                () => firstPaint(1200, 1800, "1", 1, 100),
                () => firstPaint(1440, 900, "blocked", 2, 54),
                () => firstPaint(1440, 900, "invalid", 2, 54),
                () => firstPaint(1440, 900, "no-js", 2, 54),
            ],
            (task) => task(),
        )
    })
}

// Creates the shared sweep runtime: worker lanes, part registry, browser context tracking and result reporting
export function createSweepRuntime({ quick, only, changed, base }) {
    const started = Date.now()
    // SCREENS=phone-390,laptop-1440 looks at only those, for a problem that a full run found there
    const named = process.env.SCREENS?.split(",")
    const sizes = screens.filter((screen) => (named ? named.includes(screen.name) : !quick || screen.quick))
    const folded = foldedScreens.filter((screen) => (named ? named.includes(screen.name) : !quick || screen.quick))
    if (sizes.length === 0 && folded.length === 0) throw new Error(`No screen is named ${process.env.SCREENS}`)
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

    // What lies below the homepage's hero joins the page right after the first frame, see data-landing in scripts/hero-build-opt.mjs.
    // On a busy machine that can be after the load event, so a page that is asked for whole is given out once it is
    const arrivesWhole = (page) => {
        for (const way of ["goto", "reload", "goBack", "goForward"]) {
            const go = page[way].bind(page)
            page[way] = async (...input) => {
                const answer = await go(...input)
                if (["commit", "domcontentloaded"].includes(input.at(-1)?.waitUntil)) return answer
                const landing = () => page.evaluate(() => document.documentElement.hasAttribute("data-landing")).catch(() => false)
                for (let tries = 0; tries < 400 && (await landing()); tries++) await new Promise((done) => setTimeout(done, 25))
                return answer
            }
        }
        return page
    }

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
        const newPage = context.newPage.bind(context)
        context.newPage = async () => arrivesWhole(await newPage())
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
        folded,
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
