import assert from "node:assert/strict"
import { get } from "node:http"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { screens, serveSite } from "../scripts/checks/lib.mjs"
import { registerAlivePart } from "../scripts/checks/sweep/alive-motion.mjs"
import { registerChromeParts } from "../scripts/checks/sweep/chrome.mjs"
import { registerDocsPart } from "../scripts/checks/sweep/docs.mjs"
import { registerHomeParts } from "../scripts/checks/sweep/home.mjs"
import { registerScenesPart } from "../scripts/checks/sweep/scenes.mjs"
import { registerFeaturesPart } from "../scripts/checks/sweep/features.mjs"
import { registerLayoutPart } from "../scripts/checks/sweep/layout.mjs"
import {
    chunkScreens,
    createLaneScheduler,
    groups,
    partPriority,
    registerPlaygroundPart,
    resolveBrowserCount,
    screenPixelArea,
} from "../scripts/checks/sweep/runtime.mjs"
import { buildUiPlan, parseUiFlags, resolveSweepWorkers } from "../scripts/checks/ui.mjs"

const fetchText = (url, path, headers = {}) =>
    new Promise((done, fail) => {
        const { hostname, port } = new URL(url)
        get({ hostname, port, path, headers }, (response) => {
            const chunks = []
            response.on("data", (chunk) => chunks.push(chunk))
            response.on("end", () =>
                done({
                    status: response.statusCode,
                    contentType: response.headers["content-type"],
                    body: Buffer.concat(chunks).toString(),
                }),
            )
        }).on("error", fail)
    })

// Catches: FIFO scheduling letting short pools starve heavy checks at the tail of a sweep
test("priority lane scheduler runs higher-priority tasks first and keeps equal priorities FIFO", async () => {
    const { lane } = createLaneScheduler(1)
    const started = []
    let releaseFirst = () => {}
    const holdFirst = new Promise((done) => (releaseFirst = done))

    const first = lane(async () => {
        started.push("first")
        await holdFirst
    }, 10)
    const lowA = lane(async () => started.push("lowA"), 40)
    const lowB = lane(async () => started.push("lowB"), 40)
    const high = lane(async () => started.push("high"), 160)
    const mid = lane(async () => started.push("mid"), 110)

    releaseFirst()
    await Promise.all([first, lowA, lowB, high, mid])
    assert.deepEqual(started, ["first", "high", "mid", "lowA", "lowB"])
    assert.ok(partPriority.alive > partPriority.tour)
    assert.ok(partPriority.questions > partPriority.titles)
    assert.ok(partPriority.scroll > partPriority.noscript)
})

// Catches: Concurrent WebGL tasks saturating every lane instead of capping to the browser pool while non-WebGL lanes stay busy
test("priority lane scheduler caps concurrent WebGL tasks without blocking non-WebGL lanes", async () => {
    const { lane } = createLaneScheduler(3, () => 0, { webglLimit: 1 })
    const started = []
    let releaseGl = () => {}
    const holdGl = new Promise((done) => (releaseGl = done))

    const gl1 = lane(
        async () => {
            started.push("gl1")
            await holdGl
        },
        { priority: 200, webgl: true },
    )
    const gl2 = lane(async () => started.push("gl2"), { priority: 190, webgl: true })
    const plain = lane(async () => started.push("plain"), { priority: 50, webgl: false })

    await plain
    assert.deepEqual(started, ["gl1", "plain"])
    releaseGl()
    await Promise.all([gl1, gl2])
    assert.deepEqual(started, ["gl1", "plain", "gl2"])
})

// Catches: Software SwiftShader runs collapsing back to 1 browser on multi-core hosts or scaling past 1 under GPU CHECK_BROWSER
test("browser count auto-scales above 1 for multi-core SwiftShader and stays 1 when CHECK_BROWSER is set", () => {
    assert.equal(resolveBrowserCount({ workers: 13, env: {} }), 4)
    assert.equal(resolveBrowserCount({ workers: 9, env: {} }), 3)
    assert.equal(resolveBrowserCount({ workers: 6, env: {} }), 2)
    assert.equal(resolveBrowserCount({ workers: 4, env: {} }), 1)
    assert.equal(resolveBrowserCount({ workers: 13, env: { CHECK_BROWSER: "/usr/bin/chromium" } }), 1)
    assert.equal(resolveBrowserCount({ workers: 13, env: { BROWSERS: "2" } }), 2)
})

// Catches: Screen chunking dropping a screen, mixing touch/dpr device kinds or regressing back to 35-screen serial chunks
test("chunkScreens preserves all 66 screens in balanced device-kind chunks", () => {
    assert.equal(screens.length, 66)
    const chunks = chunkScreens(screens, 9)
    const flattened = chunks.flat()
    assert.equal(flattened.length, 66)
    assert.deepEqual(flattened.map((screen) => screen.name).sort(), screens.map((screen) => screen.name).sort())
    for (const chunk of chunks) {
        assert.ok(chunk.length >= 1 && chunk.length <= 9, `unexpected chunk size ${chunk.length}`)
        const expected = `${Boolean(chunk[0].touch)}|${chunk[0].dpr ?? 1}`
        for (const screen of chunk) assert.equal(`${Boolean(screen.touch)}|${screen.dpr ?? 1}`, expected)
    }
})

// Catches: Dropping a sweep group, regressing groups back to serial() or enabling WebGL on non-WebGL groups
test("all sweep groups stay registered in parallel with WebGL disabled on non-WebGL checks and enabled on 3D checks", async () => {
    class StopAfterOpen extends Error {}

    const registered = new Map()
    const serialCalls = []
    const opened = new Map()
    let activePart = ""

    const record = (name, webgl) => {
        if (!opened.has(name)) opened.set(name, [])
        opened.get(name).push(webgl)
    }

    const runCatching = async (work) => {
        try {
            await work()
        } catch (error) {
            if (!(error instanceof StopAfterOpen)) throw error
        }
    }

    const stubCtx = {
        quick: false,
        sizes: screens,
        folded: [],
        builtPages: ["/", "/docs/", "/commands/", "/404.html"],
        covers: () => true,
        report: () => {},
        lane: (work) => runCatching(work),
        inParallel: (jobs, work) => Promise.all(jobs.map((job) => runCatching(() => work(job)))),
        part: (name, pages, work) => registered.set(name, { name, pages, work }),
        serial: (name, pages, work) => {
            serialCalls.push(name)
            registered.set(name, { name, pages, work })
        },
        newContext: async (_options, { webgl = true } = {}) => {
            record(activePart, webgl)
            throw new StopAfterOpen()
        },
        openPage: async (_size, _mode = "still", options = {}) => {
            const { webgl = true } = typeof options === "boolean" ? { tour: options } : options
            record(activePart, webgl)
            throw new StopAfterOpen()
        },
        site: { url: "http://127.0.0.1:0" },
    }

    registerLayoutPart(stubCtx)
    registerHomeParts(stubCtx)
    registerAlivePart(stubCtx)
    registerDocsPart(stubCtx)
    registerFeaturesPart(stubCtx)
    registerChromeParts(stubCtx)
    registerPlaygroundPart(stubCtx)
    registerScenesPart(stubCtx)

    assert.deepEqual([...registered.keys()].sort(), [...groups].sort())
    assert.deepEqual(serialCalls, [])

    for (const [name, entry] of registered) {
        activePart = name
        await runCatching(() => entry.work(entry.pages))
    }

    const nonWebglGroups = [
        "install",
        "layout",
        "models",
        "scroll",
        "questions",
        "parts",
        "pages",
        "tour",
        "menus",
        "water",
        "titles",
        "playground",
        "docs",
        "noscript",
        "scenes",
    ]
    for (const name of nonWebglGroups) {
        const calls = opened.get(name) ?? []
        assert.ok(calls.length > 0, `${name} should open at least one page`)
        assert.ok(
            calls.every((webgl) => webgl === false),
            `${name} should disable WebGL on every page it opens`,
        )
    }

    // scroll chunks wide screens by (touch, dpr) rather than opening a fresh context per screen and route
    assert.ok(
        (opened.get("scroll")?.length ?? 0) <= 8,
        `scroll should chunk wide screens by device kind, opened ${opened.get("scroll")?.length ?? 0} contexts`,
    )

    for (const name of ["alive", "choice", "sky"]) {
        const calls = opened.get(name) ?? []
        assert.ok(calls.length > 0, `${name} should open at least one page`)
        assert.ok(
            calls.some((webgl) => webgl === true),
            `${name} should keep WebGL enabled on its 3D tasks`,
        )
        if (name === "sky") {
            assert.ok(
                calls.every((webgl) => webgl === true),
                `${name} should keep WebGL enabled on every page it opens`,
            )
        } else {
            assert.ok(
                calls.some((webgl) => webgl === false),
                `${name} should disable WebGL on its non-3D tasks`,
            )
        }
    }

    const aliveWebglCount = (opened.get("alive") ?? []).filter((webgl) => webgl === true).length
    assert.ok(
        // Nine on the shaders and Still, the train's way out of the 3D hero, and the finger that steers its dive
        aliveWebglCount <= 11,
        `alive should keep WebGL only on 3D shader and Still-guard tasks, got ${aliveWebglCount}`,
    )
})

// Catches: Full check:ui regressing back to serial execution or launching sweep.mjs without a polite WORKERS cap
test("ui.mjs runs astro check, pnpm test and sweep.mjs concurrently after pnpm build with a polite WORKERS cap", () => {
    const fullLocal = buildUiPlan({ quick: false, changed: false, env: {}, cores: 20, ci: false })
    assert.equal(fullLocal.build, "pnpm build")
    assert.deepEqual(
        fullLocal.concurrent.map((step) => step.command),
        ["pnpm run check:types:nosync", "pnpm test", "node scripts/checks/sweep.mjs"],
    )
    assert.equal(fullLocal.concurrent[2].env.WORKERS, "12")

    const fullCi = buildUiPlan({ quick: false, changed: false, env: {}, cores: 4, ci: true })
    assert.equal(fullCi.concurrent[2].env.WORKERS, "3")

    const quickChanged = buildUiPlan({ quick: true, changed: true, env: { WORKERS: "5" }, cores: 20, ci: false })
    assert.equal(quickChanged.concurrent[2].command, "node scripts/checks/sweep.mjs --changed --quick")
    assert.equal(quickChanged.concurrent[2].env.WORKERS, "5")

    assert.equal(resolveSweepWorkers({ env: {}, cores: 2, ci: false }), 1)
    assert.equal(resolveSweepWorkers({ env: {}, cores: 4, ci: false }), 1)

    const targeted = buildUiPlan({
        ...parseUiFlags(["--skip-build", "--skip-tests", "--only=docs,layout", "--quick"]),
        env: {},
        cores: 12,
        ci: false,
    })
    assert.equal(targeted.build, null)
    assert.deepEqual(
        targeted.concurrent.map((step) => step.command),
        ["pnpm run check:types:nosync", "node scripts/checks/sweep.mjs --quick --only=docs,layout"],
    )
    assert.throws(() => parseUiFlags(["--only=unknown-part"]), /Unknown screen check/)
    assert.throws(() => parseUiFlags(["--only="]), /requires one or more/)
})

// Catches: serveSite re-reading unchanged static files from disk on every request or failing blank-image substitution
test("serveSite serves repeated static reads from its in-memory buffer cache and supports blank-image headers", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "fluxerly-site-cache-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    await mkdir(root, { recursive: true })
    await writeFile(join(root, "index.html"), "cached-v1")
    await writeFile(join(root, "404.html"), "missing-v1")
    await writeFile(join(root, "pic.webp"), "real-webp-bytes")
    const site = await serveSite(root)
    t.after(() => site.close())

    const first = await fetchText(site.url, "/")
    assert.deepEqual({ status: first.status, body: first.body }, { status: 200, body: "cached-v1" })
    await writeFile(join(root, "index.html"), "disk-v2")
    const second = await fetchText(site.url, "/")
    assert.deepEqual({ status: second.status, body: second.body }, { status: 200, body: "cached-v1" })
    const missing = await fetchText(site.url, "/nope")
    assert.deepEqual({ status: missing.status, body: missing.body }, { status: 404, body: "missing-v1" })
    const blank = await fetchText(site.url, "/pic.webp", { "x-check-blank-images": "1" })
    assert.equal(blank.status, 200)
    assert.equal(blank.contentType, "image/png")
    assert.notEqual(blank.body, "real-webp-bytes")
})

// Catches: Naive sequential slicing packing all 4K/ultrawide screens into one trailing bucket instead of LPT pixel-area balancing
test("chunkScreens LPT bin-packing keeps per-group pixel-area skew under 1.8 across all 66 screens", () => {
    const chunks = chunkScreens(screens, 9)
    const areasByKind = new Map()
    for (const chunk of chunks) {
        const key = `${Boolean(chunk[0].touch)}|${chunk[0].dpr ?? 1}`
        const area = chunk.reduce((sum, screen) => sum + screenPixelArea(screen), 0)
        if (!areasByKind.has(key)) areasByKind.set(key, [])
        areasByKind.get(key).push(area)
    }
    let checkedGroups = 0
    for (const [key, areas] of areasByKind) {
        if (areas.length < 2) continue
        checkedGroups++
        const skew = Math.max(...areas) / Math.min(...areas)
        assert.ok(skew < 1.8, `pixel-area skew for ${key} was ${skew.toFixed(2)}, expected < 1.8`)
    }
    assert.ok(checkedGroups >= 2, "expected at least two multi-chunk device-kind groups across 66 screens")

    // Synthetic monotonically growing viewports where sequential slicing produces >5x skew
    const synthetic = Array.from({ length: 18 }, (_, index) => ({
        name: `screen-${index}`,
        width: 400 + index * 240,
        height: 400 + index * 140,
    }))
    const packed = chunkScreens(synthetic, 9)
    assert.equal(packed.length, 2)
    const [firstArea, secondArea] = packed.map((chunk) =>
        chunk.reduce((sum, screen) => sum + screenPixelArea(screen), 0),
    )
    const syntheticSkew = Math.max(firstArea, secondArea) / Math.min(firstArea, secondArea)
    assert.ok(syntheticSkew < 1.8, `synthetic LPT pixel-area skew was ${syntheticSkew.toFixed(2)}, expected < 1.8`)
})
