import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { readFileSync } from "node:fs"
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { registerHooks } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import vm from "node:vm"
import { experienceKey, screens, tourKey } from "../scripts/checks/lib.mjs"
import {
    checkScreensInMenu,
    deviceKind,
    pixelArea,
    plannedBrowserCount,
    planScreenGroups,
} from "../scripts/checks/versions.mjs"
import {
    buildPublicRedirects,
    buildVersionHeaders,
    planPublicBuild,
    prepareDocsSrcDir,
    prepareIsolatedAstroRoot,
    publicBuildConcurrency,
    rewriteVersionDocs,
    runPublicPipeline,
} from "../scripts/docs/build-public.mjs"
import { planDocsChannels } from "../scripts/versions.js"
import playgroundRuntime from "../scripts/playground-runtime.mjs"

function createFakePageEnv(initialViewport, cutAtWidth) {
    const state = {
        viewport: { ...initialViewport },
        sideOpen: false,
        menuOpen: false,
        menuListScrollTop: 0,
        courseScrollTop: 0,
        windowScrollY: 0,
        focused: false,
        initStorage: {},
        gotos: [],
        resizes: [],
        checkedViewports: [],
        leaks: [],
    }

    class FakeElement {
        blur() {
            state.focused = false
        }
    }

    const activeButton = new FakeElement()
    const makeRect = (left, top, right, bottom) => ({
        left,
        top,
        right,
        bottom,
        width: right - left,
        height: bottom - top,
    })
    const summaryLabel = { matches: () => false, getBoundingClientRect: () => makeRect(12, 12, 140, 28) }
    const caret = {
        matches: (selector) => selector === ".version-caret",
        getBoundingClientRect: () => makeRect(190, 14, 204, 28),
    }
    const summary = {
        children: [summaryLabel, caret],
        getBoundingClientRect: () => makeRect(10, 10, 210, 44),
        querySelector: (selector) => (selector === ".version-caret" ? caret : null),
    }
    const numberNode = {
        textContent: "1000.0.0-nightly.20261101.1",
        get scrollWidth() {
            return state.viewport.width === cutAtWidth ? 240 : 160
        },
        clientWidth: 160,
        parentElement: { getBoundingClientRect: () => makeRect(12, 50, 208, 90) },
        getBoundingClientRect: () => makeRect(16, 54, 176, 70),
    }
    const versionList = {
        get scrollTop() {
            return state.menuListScrollTop
        },
        set scrollTop(value) {
            state.menuListScrollTop = value
        },
        getBoundingClientRect: () => makeRect(10, 48, 210, 180),
    }
    const menu = {
        get open() {
            return state.menuOpen
        },
        set open(value) {
            state.menuOpen = Boolean(value)
        },
        contains: (node) => node === summary || node === versionList,
        querySelector: (selector) => {
            if (selector === "summary") return summary
            if (selector === ".version-list") return versionList
            return null
        },
        querySelectorAll: (selector) => (selector === ".version-number" ? [numberNode] : []),
    }
    const sideCloseButton = {
        click() {
            state.sideOpen = false
            state.focused = true
            state.windowScrollY = 18
        },
    }
    const docsSide = { getBoundingClientRect: () => makeRect(0, 0, 240, 500) }
    const courseScroll = {
        get scrollTop() {
            return state.courseScrollTop
        },
        set scrollTop(value) {
            state.courseScrollTop = value
        },
        getBoundingClientRect: () => makeRect(0, 200, 240, 500),
    }
    const courseRow = {
        textContent: "Commands",
        closest: (selector) => (selector === ".course-scroll" ? courseScroll : null),
        getBoundingClientRect: () => makeRect(12, 210, 200, 240),
    }

    const sandbox = vm.createContext({
        HTMLElement: FakeElement,
        requestAnimationFrame: (callback) => queueMicrotask(() => callback(0)),
        window: {
            scrollTo({ top = 0 } = {}) {
                state.windowScrollY = top
            },
        },
        document: {
            fonts: { ready: Promise.resolve() },
            get activeElement() {
                return state.focused ? activeButton : null
            },
            createRange: () => ({
                selectNodeContents() {},
                getClientRects: () => [makeRect(16, 54, 176, 70)],
            }),
            querySelector(selector) {
                if (selector === ".version-menu") return menu
                if (selector === ".version-list") return versionList
                if (selector === ".docs-side") return docsSide
                if (selector === ".course-scroll") return courseScroll
                if (selector === "[data-side][data-open]") return state.sideOpen ? docsSide : null
                if (selector === "button[data-side-close]") return sideCloseButton
                return null
            },
            querySelectorAll(selector) {
                if (selector === ".docs-side :is(a, summary, button, p)") {
                    state.checkedViewports.push({ ...state.viewport })
                    // Dirty scroll and focus state so the reset step must clear them before the next screen
                    state.menuListScrollTop = 42
                    state.courseScrollTop = 96
                    state.windowScrollY = 24
                    state.focused = true
                    return [courseRow]
                }
                return []
            },
        },
    })

    const page = {
        async addInitScript(script, argument) {
            const storage = new Map()
            const runner = vm.runInNewContext(`(${script.toString()})`, {
                localStorage: { setItem: (key, value) => storage.set(key, value) },
            })
            runner(argument)
            Object.assign(state.initStorage, Object.fromEntries(storage))
        },
        async goto(url) {
            state.gotos.push(url)
        },
        async setViewportSize(size) {
            // Every previous screen's state must already be reset before resizing to the next screen
            if (state.menuOpen) state.leaks.push(`menu open before ${size.width}x${size.height}`)
            if (state.sideOpen) state.leaks.push(`sheet open before ${size.width}x${size.height}`)
            if (state.menuListScrollTop !== 0)
                state.leaks.push(`menu scroll leaked before ${size.width}x${size.height}`)
            if (state.courseScrollTop !== 0)
                state.leaks.push(`course scroll leaked before ${size.width}x${size.height}`)
            if (state.windowScrollY !== 0) state.leaks.push(`window scroll leaked before ${size.width}x${size.height}`)
            if (state.focused) state.leaks.push(`focus leaked before ${size.width}x${size.height}`)
            state.viewport = { ...size }
            state.resizes.push({ ...size })
        },
        locator(selector) {
            const handle = {
                first: () => handle,
                async isVisible() {
                    if (selector === ".side-open") return state.viewport.width <= 899
                    return true
                },
                async click() {
                    if (selector === ".side-open") {
                        state.sideOpen = true
                        return
                    }
                    if (selector === ".version-menu summary") {
                        if (state.viewport.width <= 899 && !state.sideOpen) {
                            state.leaks.push(
                                `summary clicked with closed sheet at ${state.viewport.width}x${state.viewport.height}`,
                            )
                        }
                        if (state.menuOpen) {
                            state.leaks.push(
                                `summary clicked with open menu at ${state.viewport.width}x${state.viewport.height}`,
                            )
                        }
                        state.menuOpen = true
                    }
                },
            }
            return handle
        },
        async evaluate(fn, argument) {
            const runner = vm.runInContext(`(${fn.toString()})`, sandbox)
            return runner(argument)
        },
    }

    return { page, state }
}

function createFakeBrowser(browserIndex, records, { cutAtWidth = -1, failAtWidth = -1 } = {}) {
    return {
        async newContext(options) {
            const record = { browserIndex, options, closed: false, pages: [] }
            records.push(record)
            return {
                async newPage() {
                    const env = createFakePageEnv(options.viewport, cutAtWidth)
                    if (failAtWidth > 0) {
                        const originalResize = env.page.setViewportSize
                        env.page.setViewportSize = async (size) => {
                            if (size.width === failAtWidth) throw new Error(`simulated crash at ${size.width}`)
                            return originalResize(size)
                        }
                    }
                    record.pages.push(env.state)
                    return env.page
                },
                async close() {
                    record.closed = true
                },
            }
        },
    }
}

test("planScreenGroups partitions all 66 screens by device kind and balances oversized groups across lanes", () => {
    for (const concurrency of [1, 4, 6]) {
        const groups = planScreenGroups(screens, concurrency)
        const flattened = groups.flat()
        assert.equal(flattened.length, screens.length)
        assert.deepEqual(new Set(flattened.map((screen) => screen.name)), new Set(screens.map((screen) => screen.name)))
        assert.ok(groups.length <= Math.max(5, concurrency))
        assert.ok(groups.length < screens.length / 8)
        for (const group of groups) {
            assert.ok(group.length > 0)
            const expectedKind = deviceKind(group[0])
            assert.ok(group.every((screen) => deviceKind(screen) === expectedKind))
        }
    }
    // At 6 lanes, a device kind of more than 20 screens splits where that evens the lanes out, so none carries a third of them
    const balanced = planScreenGroups(screens, 6)
    assert.equal(balanced.length, 6)
    assert.ok(Math.max(...balanced.map((group) => group.length)) < screens.length / 3)
})

test("checkScreensInMenu reuses one page per device-kind chunk, resets state cleanly and checks all 66 screens", async () => {
    const records = []
    const browsers = [createFakeBrowser(0, records), createFakeBrowser(1, records)]
    const problems = await checkScreensInMenu({ browsers, siteUrl: "http://127.0.0.1:4321", concurrency: 6 })
    assert.deepEqual(problems, [])
    // 6 reused contexts instead of 66 cold contexts and navigations
    assert.equal(records.length, 6)
    assert.ok(records.every((record) => record.closed))
    assert.deepEqual(new Set(records.map((record) => record.browserIndex)), new Set([0, 1]))
    let totalChecked = 0
    for (const record of records) {
        assert.equal(record.pages.length, 1)
        const pageState = record.pages[0]
        assert.equal(pageState.gotos.length, 1)
        assert.equal(pageState.initStorage[tourKey], "1")
        assert.equal(pageState.initStorage[experienceKey], "still")
        assert.deepEqual(pageState.leaks, [])
        assert.equal(pageState.resizes.length, pageState.checkedViewports.length - 1)
        totalChecked += pageState.checkedViewports.length
    }
    assert.equal(totalChecked, screens.length)
})

test("checkScreensInMenu reports a failing screen and closes every context when a page crashes", async () => {
    const cutRecords = []
    const cutProblems = await checkScreensInMenu({
        browsers: [createFakeBrowser(0, cutRecords, { cutAtWidth: 320 })],
        siteUrl: "http://127.0.0.1:4321",
        concurrency: 4,
    })
    assert.deepEqual(cutProblems, ["phone-320: 1000.0.0-nightly.20261101.1 is cut"])
    assert.ok(cutRecords.every((record) => record.closed))

    const crashRecords = []
    await assert.rejects(
        checkScreensInMenu({
            browsers: [createFakeBrowser(0, crashRecords, { failAtWidth: 360 })],
            siteUrl: "http://127.0.0.1:4321",
            concurrency: 4,
        }),
        /simulated crash at 360/,
    )
    assert.ok(crashRecords.every((record) => record.closed))
})

test("runPublicPipeline overlaps post-processing with sequential astro builds, serializes search words and copies last", async () => {
    const newest = { version: "1000.1.0", label: "Stable", path: "1000.1.0" }
    const builds = [
        { version: "1000.0.0-nightly.1", label: "Nightly", path: "nightly" },
        { version: "1000.0.0", label: "1000.0.0", path: "1000.0.0" },
    ]
    const events = []
    let activeBuilds = 0
    let maxActiveBuilds = 0
    let activeSearchWords = 0
    let maxActiveSearchWords = 0
    let overlappedPostWithBuild = false
    const pagefindGates = new Map()
    const buildGates = new Map()
    const searchGates = new Map()
    for (const key of ["out", "nightly", "1000.0.0"]) {
        pagefindGates.set(key, Promise.withResolvers())
        searchGates.set(key, Promise.withResolvers())
    }
    for (const key of ["1000.1.0", "nightly", "1000.0.0"]) buildGates.set(key, Promise.withResolvers())

    const labelOf = (directory) =>
        directory === "/out" ? "out" : directory.includes("nightly") ? "nightly" : "1000.0.0"
    const pendingPagefinds = new Set()

    const pipeline = runPublicPipeline({
        newest,
        builds,
        out: "/out",
        temporary: "/tmp/public",
        async buildVersion(target) {
            activeBuilds++
            maxActiveBuilds = Math.max(maxActiveBuilds, activeBuilds)
            if (pendingPagefinds.size > 0) overlappedPostWithBuild = true
            events.push(`build:start:${target.path}`)
            await buildGates.get(target.path).promise
            events.push(`build:end:${target.path}`)
            activeBuilds--
        },
        async rewriteDocs(docs, base) {
            events.push(`rewrite:${labelOf(docs)}:${base}`)
        },
        async runPagefind(directory) {
            const label = labelOf(directory)
            pendingPagefinds.add(label)
            events.push(`pagefind:start:${label}`)
            await pagefindGates.get(label).promise
            pendingPagefinds.delete(label)
            events.push(`pagefind:end:${label}`)
        },
        async writeWords(directory) {
            const label = labelOf(directory)
            activeSearchWords++
            maxActiveSearchWords = Math.max(maxActiveSearchWords, activeSearchWords)
            events.push(`words:start:${label}`)
            await searchGates.get(label).promise
            events.push(`words:end:${label}`)
            activeSearchWords--
        },
        async copyVersion({ target }) {
            events.push(`copy:${target.path}`)
        },
        async writeMetadata() {
            events.push("metadata")
        },
        async cleanup(directory) {
            events.push(`cleanup:${directory}`)
        },
    })

    // Finish newest build: its pagefind must start immediately, and nightly's astro build must start while newest's pagefind is still pending
    buildGates.get("1000.1.0").resolve()
    await new Promise((done) => setImmediate(done))
    assert.ok(events.includes("pagefind:start:out"))
    assert.ok(events.includes("build:start:nightly"))
    assert.equal(overlappedPostWithBuild, true)

    // Finish nightly build while newest pagefind is still open: older astro build starts while nightly rewrites and runs pagefind
    buildGates.get("nightly").resolve()
    await new Promise((done) => setImmediate(done))
    assert.ok(events.includes("rewrite:nightly:/docs/nightly/"))
    assert.ok(events.includes("pagefind:start:nightly"))
    assert.ok(events.includes("build:start:1000.0.0"))

    // Release both pagefinds at once to verify writeSearchWords stays strictly serialized
    pagefindGates.get("out").resolve()
    pagefindGates.get("nightly").resolve()
    await new Promise((done) => setImmediate(done))
    assert.equal(activeSearchWords, 1)

    // Finish the third astro build and release remaining gates
    buildGates.get("1000.0.0").resolve()
    await new Promise((done) => setImmediate(done))
    assert.ok(!events.some((entry) => entry.startsWith("copy:")))
    pagefindGates.get("1000.0.0").resolve()
    searchGates.get("out").resolve()
    searchGates.get("nightly").resolve()
    searchGates.get("1000.0.0").resolve()

    await pipeline
    assert.equal(maxActiveBuilds, 1)
    assert.equal(maxActiveSearchWords, 1)
    const lastWordEnd = Math.max(
        events.indexOf("words:end:out"),
        events.indexOf("words:end:nightly"),
        events.indexOf("words:end:1000.0.0"),
    )
    const firstCopy = events.indexOf("copy:nightly")
    assert.ok(firstCopy > lastWordEnd)
    assert.ok(events.indexOf("copy:1000.0.0") > firstCopy)
    assert.ok(events.indexOf("metadata") > events.indexOf("copy:1000.0.0"))
    assert.equal(events.at(-1), "cleanup:/tmp/public")
})

test("runPublicPipeline propagates post-processing and build failures cleanly after settling in-flight post-tasks", async () => {
    const newest = { version: "1000.1.0", label: "Stable", path: "1000.1.0" }
    const builds = [
        { version: "1000.0.0-nightly.1", label: "Nightly", path: "nightly" },
        { version: "1000.0.0", label: "1000.0.0", path: "1000.0.0" },
    ]

    // Case 1: Early post-processing failure skips subsequent astro builds and still waits for active post-tasks before cleanup
    {
        const events = []
        const nightlyBuildGate = Promise.withResolvers()
        const nightlyPagefindGate = Promise.withResolvers()
        const run = runPublicPipeline({
            newest,
            builds,
            out: "/out",
            temporary: "/tmp/fail-post",
            async buildVersion(target) {
                events.push(`build:${target.path}`)
                if (target.path === "nightly") await nightlyBuildGate.promise
            },
            async rewriteDocs() {},
            async runPagefind(directory) {
                if (directory === "/out") throw new Error("pagefind failed on newest")
                events.push("pagefind:nightly:start")
                await nightlyPagefindGate.promise
                events.push("pagefind:nightly:end")
            },
            async writeWords() {},
            async copyVersion() {
                events.push("copy")
            },
            async writeMetadata() {
                events.push("metadata")
            },
            async cleanup(directory) {
                events.push(`cleanup:${directory}`)
            },
        })
        await new Promise((done) => setImmediate(done))
        // Nightly build started before newest's pagefind rejected, so once nightly finishes, older build must be skipped
        nightlyBuildGate.resolve()
        await new Promise((done) => setImmediate(done))
        assert.ok(!events.includes("build:1000.0.0"))
        assert.ok(!events.includes("cleanup:/tmp/fail-post"))
        nightlyPagefindGate.resolve()
        await assert.rejects(run, /pagefind failed on newest/)
        assert.ok(!events.includes("copy"))
        assert.ok(!events.includes("metadata"))
        assert.ok(events.indexOf("cleanup:/tmp/fail-post") > events.indexOf("pagefind:nightly:end"))
    }

    // Case 2: Astro build failure waits for an already-running post-task before deleting the temp directory
    {
        const events = []
        const newestPagefindGate = Promise.withResolvers()
        const run = runPublicPipeline({
            newest,
            builds: [builds[0]],
            out: "/out",
            temporary: "/tmp/fail-build",
            async buildVersion(target) {
                if (target.path === "nightly") throw new Error("astro failed on nightly")
            },
            async rewriteDocs() {},
            async runPagefind() {
                events.push("pagefind:newest:start")
                await newestPagefindGate.promise
                events.push("pagefind:newest:end")
            },
            async writeWords() {},
            async copyVersion() {
                events.push("copy")
            },
            async writeMetadata() {},
            async cleanup(directory) {
                events.push(`cleanup:${directory}`)
            },
        })
        await new Promise((done) => setImmediate(done))
        assert.ok(events.includes("pagefind:newest:start"))
        assert.ok(!events.includes("cleanup:/tmp/fail-build"))
        newestPagefindGate.resolve()
        await assert.rejects(run, /astro failed on nightly/)
        assert.ok(!events.includes("copy"))
        assert.ok(events.indexOf("cleanup:/tmp/fail-build") > events.indexOf("pagefind:newest:end"))
    }
})

test("rewriteVersionDocs updates HTML links and peek.json concurrently while keeping version-switch links intact", async () => {
    const folder = await mkdtemp(join(tmpdir(), "rewrite-docs-"))
    try {
        const htmlPath = join(folder, "index.html")
        const excludedPath = join(folder, "excluded.html")
        const peekPath = join(folder, "peek.json")
        const notePath = join(folder, "note.txt")
        await writeFile(
            htmlPath,
            [
                '<link rel="canonical" href="https://fluxerly.neontechspace.com/docs/commands/" />',
                '<meta property="og:url" content="https://fluxerly.neontechspace.com/docs/commands/" />',
                '<a href="/docs/quick-start/">Quick Start</a>',
                '<a href="/docs/" data-docs-version="/docs/">Stable</a>',
            ].join("\n"),
        )
        await writeFile(excludedPath, '<meta name="robots" content="noindex" />')
        await writeFile(peekPath, JSON.stringify({ target: "/docs/glossary/#bot" }))
        await writeFile(notePath, 'href="/docs/untouched/"')

        await rewriteVersionDocs(folder, "/docs/nightly/", 4)

        const html = await readFile(htmlPath, "utf8")
        assert.ok(html.includes('<meta name="robots" content="noindex, nofollow" />'))
        assert.ok(!html.includes('rel="canonical"'))
        assert.ok(html.includes('content="https://fluxerly.neontechspace.com/docs/nightly/commands/"'))
        assert.ok(html.includes('<a href="/docs/nightly/quick-start/">Quick Start</a>'))
        assert.ok(html.includes('<a href="/docs/" data-docs-version="/docs/">Stable</a>'))
        assert.equal(await readFile(excludedPath, "utf8"), '<meta name="robots" content="noindex, nofollow" />')
        assert.equal(await readFile(peekPath, "utf8"), JSON.stringify({ target: "/docs/nightly/glossary/#bot" }))
        assert.equal(await readFile(notePath, "utf8"), 'href="/docs/untouched/"')
    } finally {
        await rm(folder, { recursive: true, force: true })
    }
})

test("buildVersionHeaders emits deduplicated noindex, nofollow headers for every non-newest version tree", () => {
    const headers = buildVersionHeaders([{ path: "nightly" }, { path: "1006.0.0" }, { path: "1006.0.0" }])
    assert.equal(
        headers,
        [
            "/docs/nightly/*",
            "  ! X-Robots-Tag",
            "  X-Robots-Tag: noindex, nofollow",
            "",
            "/docs/1006.0.0/*",
            "  ! X-Robots-Tag",
            "  X-Robots-Tag: noindex, nofollow",
            "",
        ].join("\n"),
    )
    assert.equal(buildVersionHeaders([]), "")
})

test("runPublicPipeline passes DOCS_PUBLIC_DIR only on non-primary builds and honors skipSearch", async () => {
    const newest = { version: "1000.1.0", label: "Stable", path: "1000.1.0" }
    const builds = [
        { version: "1000.0.0-nightly.1", label: "Nightly", path: "nightly" },
        { version: "1000.0.0", label: "1000.0.0", path: "1000.0.0" },
    ]
    const expectedEmptyPublic = join("/tmp/public-env", "empty-public")

    // Default mode: passes DOCS_PUBLIC_DIR on non-primary builds only and runs search indexing
    {
        const buildCalls = []
        const pagefindCalls = []
        const wordCalls = []
        await runPublicPipeline({
            newest,
            builds,
            out: "/out",
            temporary: "/tmp/public-env",
            async buildVersion(target, outDir, options) {
                buildCalls.push({ path: target.path, outDir, env: options?.env })
            },
            async rewriteDocs() {},
            async runPagefind(directory) {
                pagefindCalls.push(directory)
            },
            async writeWords(directory) {
                wordCalls.push(directory)
            },
            async copyVersion() {},
            async writeMetadata() {},
            async cleanup() {},
        })
        assert.equal(buildCalls.length, 3)
        assert.equal(buildCalls[0].path, "1000.1.0")
        assert.equal("DOCS_PUBLIC_DIR" in (buildCalls[0].env ?? {}), false)
        assert.equal(buildCalls[1].env?.DOCS_PUBLIC_DIR, expectedEmptyPublic)
        assert.equal(buildCalls[2].env?.DOCS_PUBLIC_DIR, expectedEmptyPublic)
        assert.equal(pagefindCalls.length, 3)
        assert.equal(wordCalls.length, 3)
    }

    // Opt-in skipSearch: omits pagefind and search-words while preserving rewrites, copies, metadata and cleanup
    {
        const buildCalls = []
        const rewrites = []
        const copies = []
        let pagefindCount = 0
        let wordCount = 0
        let metadataWritten = false
        let cleaned = ""
        await runPublicPipeline({
            newest,
            builds: [builds[0]],
            out: "/out",
            temporary: "/tmp/public-env",
            skipSearch: true,
            async buildVersion(target, outDir, options) {
                buildCalls.push({ path: target.path, outDir, env: options?.env })
            },
            async rewriteDocs(docs, base) {
                rewrites.push({ docs, base })
            },
            async runPagefind() {
                pagefindCount++
            },
            async writeWords() {
                wordCount++
            },
            async copyVersion({ target }) {
                copies.push(target.path)
            },
            async writeMetadata() {
                metadataWritten = true
            },
            async cleanup(directory) {
                cleaned = directory
            },
        })
        assert.equal("DOCS_PUBLIC_DIR" in (buildCalls[0].env ?? {}), false)
        assert.equal(buildCalls[1].env?.DOCS_PUBLIC_DIR, expectedEmptyPublic)
        assert.equal(pagefindCount, 0)
        assert.equal(wordCount, 0)
        assert.deepEqual(rewrites, [
            { docs: join("/tmp/public-env", "built", "nightly", "docs"), base: "/docs/nightly/" },
        ])
        assert.deepEqual(copies, ["nightly"])
        assert.equal(metadataWritten, true)
        assert.equal(cleaned, "/tmp/public-env")
    }
})

test("sitemap defers Git lookups and shares the release history with articles across build days", async (t) => {
    const gitCalls = []
    const snapshot = "b".repeat(40)
    const links = "projects/web/src/lib/links.ts"
    const recent = "a".repeat(40)
    const older = "c".repeat(40)
    const checkout = resolve("fixture-checkout")
    const prevBuildDate = process.env.DOCS_BUILD_DATE
    const prevSnapshotCommit = process.env.DOCS_SNAPSHOT_COMMIT
    delete process.env.DOCS_BUILD_DATE
    process.env.DOCS_SNAPSHOT_COMMIT = snapshot
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-01T12:00:00Z") })

    const stubUrl = "virtual:test-child-process"
    globalThis.__testSitemapExecFileSync = (command, args, options) => {
        gitCalls.push([command, ...args])
        if (args.includes("--is-shallow-repository")) return `false\n${checkout}\n`
        if (options.cwd !== checkout) return ""
        if (args.includes("HEAD") && args.includes("projects/web/src")) {
            return [
                `DATE:2026-11-26:${recent}`,
                "projects/web/src/pages/index.astro",
                "projects/web/src/pages/docs/index.astro",
                "projects/web/src/pages/docs/api/endpoints.astro",
                links,
                `DATE:2026-10-10:${older}`,
                "projects/web/src/pages/docs/api/index.astro",
                "projects/web/src/pages/docs/api/tasks.astro",
                links,
            ].join("\n")
        }
        if (args.includes("cat-file")) {
            const sources = options.input.trim().split("\n").map((key) => {
                const title = key === `${recent}:${links}` ? "Commands · Bots" : "Commands"
                const source = `const featurePages = [{ slug: "commands", title: "${title}" }, { slug: "testing", title: "Test" }]`
                return `${"e".repeat(40)} blob ${Buffer.byteLength(source)}\n${source}\n`
            })
            return Buffer.from(sources.join(""))
        }
        if (!args.includes(snapshot)) return ""
        return [
            "DATE:2026-11-22",
            "projects/web/content/guides/index.md",
            "projects/web/content/guides/quick-start.md",
            "projects/sdk/src/core.ts",
            "projects/sdk/src/rest-routes.ts",
            "projects/sdk/src/api/default/messages.ts",
            "DATE:2026-09-10",
            "projects/web/content/guides/quick-start.md",
            "projects/sdk/src/builders.ts",
        ].join("\n")
    }
    const hooks = registerHooks({
        resolve(specifier, context, nextResolve) {
            if (specifier === "node:child_process" && context.parentURL?.includes("sitemap.mjs?lazy-git")) {
                return { shortCircuit: true, url: stubUrl }
            }
            return nextResolve(specifier, context)
        },
        load(url, context, nextLoad) {
            if (url === stubUrl) {
                return {
                    shortCircuit: true,
                    format: "module",
                    source: "export const execFileSync = (...args) => globalThis.__testSitemapExecFileSync(...args)",
                }
            }
            return nextLoad(url, context)
        },
    })

    const outDir = await mkdtemp(join(tmpdir(), "sitemap-lazy-"))
    try {
        const { default: lazySitemap, resolveDocsPageDates } = await import("../scripts/sitemap.mjs?lazy-git")
        const integration = lazySitemap()
        assert.deepEqual(gitCalls, [])
        integration.hooks["astro:config:done"]({ config: { site: "https://fluxerly.neontechspace.com" } })
        assert.deepEqual(gitCalls, [])

        await integration.hooks["astro:build:done"]({
            dir: pathToFileURL(`${outDir}/`),
            pages: [
                "", "commands/", "testing/", "docs/", "docs/quick-start/", "docs/api/",
                "docs/api/endpoints/", "docs/api/tasks/", "docs/api/core/builders-and-formatting/",
            ].map((pathname) => ({ pathname })),
        })
        assert.ok(gitCalls.length >= 2)
        assert.ok(gitCalls.some((call) => call[0] === "git" && call[1] === "log"))
        const xml = await readFile(join(outDir, "sitemap.xml"), "utf8")
        assert.match(xml, /<loc>https:\/\/fluxerly\.neontechspace\.com\/<\/loc><lastmod>2026-11-26<\/lastmod>/)
        assert.match(xml, /\/commands\/<\/loc><lastmod>2026-11-26<\/lastmod>/)
        assert.match(xml, /\/testing\/<\/loc><lastmod>2026-10-10<\/lastmod>/)
        assert.match(
            xml,
            /<loc>https:\/\/fluxerly\.neontechspace\.com\/docs\/quick-start\/<\/loc><lastmod>2026-11-22<\/lastmod>/,
        )
        assert.match(xml, /\/docs\/<\/loc><lastmod>2026-11-26<\/lastmod>/)
        assert.match(xml, /\/docs\/api\/endpoints\/<\/loc><lastmod>2026-11-26<\/lastmod>/)
        assert.match(xml, /\/docs\/api\/<\/loc><lastmod>2026-11-22<\/lastmod>/)
        assert.match(xml, /\/docs\/api\/tasks\/<\/loc><lastmod>2026-11-22<\/lastmod>/)
        assert.match(xml, /\/docs\/api\/core\/builders-and-formatting\/<\/loc><lastmod>2026-11-22<\/lastmod>/)
        const expected = { dateModified: "2026-11-22" }
        assert.deepEqual(resolveDocsPageDates("/docs/api/endpoints/"), { dateModified: "2026-11-26" })
        assert.deepEqual(resolveDocsPageDates("/docs/api/"), expected)
        assert.deepEqual(resolveDocsPageDates("/docs/api/tasks/"), expected)
        assert.deepEqual(resolveDocsPageDates("/docs/api/core/builders-and-formatting/"), expected)
        assert.deepEqual(resolveDocsPageDates("/docs/quick-start/"), expected)
        t.mock.timers.setTime(Date.parse("2026-12-02T12:00:00Z"))
        assert.deepEqual(resolveDocsPageDates("/docs/quick-start/"), expected)
        assert.equal(resolveDocsPageDates("/docs/faq/"), undefined)
        assert.equal(gitCalls.filter((call) => call.includes("HEAD")).length, 1)
        assert.equal(gitCalls.filter((call) => call.includes(snapshot)).length, 1)
    } finally {
        hooks.deregister()
        delete globalThis.__testSitemapExecFileSync
        if (prevBuildDate === undefined) delete process.env.DOCS_BUILD_DATE
        else process.env.DOCS_BUILD_DATE = prevBuildDate
        if (prevSnapshotCommit === undefined) delete process.env.DOCS_SNAPSHOT_COMMIT
        else process.env.DOCS_SNAPSHOT_COMMIT = prevSnapshotCommit
        await rm(outDir, { recursive: true, force: true })
    }
})

test("renderMarkdown memoizes repeated lookups cleanly with identical output", async () => {
    const { createMarkdownProcessor } = await import("@astrojs/markdown-remark")
    const themeJson = readFileSync(new URL("../src/styles/shiki-fluxerly.json", import.meta.url), "utf8")
    const renderCalls = []
    globalThis.__testCreateMarkdownProcessor = async (config) => {
        const real = await createMarkdownProcessor(config)
        return {
            ...real,
            render(markdown, opts) {
                renderCalls.push({ markdown, frontmatter: opts?.frontmatter })
                return real.render(markdown, opts)
            },
        }
    }
    globalThis.__testPeekData = () => ({
        index: { entries: {} },
        terms: {
            entries: ["js-ts", "effect"],
            known: new Set(["/docs/api/js-ts/client/#runbot", "/docs/api/effect/client/#runbot"]),
            declarations: new Map([
                [
                    "runBot",
                    new Map([
                        ["js-ts", { kind: "function", key: "/docs/api/js-ts/client/#runbot", members: new Map() }],
                        ["effect", { kind: "function", key: "/docs/api/effect/client/#runbot", members: new Map() }],
                    ]),
                ],
            ]),
            options: new Map(),
            instances: new Map(),
            byUrl: new Map(),
            codes: new Map(),
            http: new Map(),
            close: new Map(),
            levels: new Map([["info", "/docs/logging/#levels"]]),
            glossary: [],
            hrefs: new Map(),
        },
    })

    const hooks = registerHooks({
        resolve(specifier, context, nextResolve) {
            if (!context.parentURL?.includes("/src/lib/")) return nextResolve(specifier, context)
            if (specifier === "@astrojs/markdown-remark") return { shortCircuit: true, url: "virtual:test-md-remark" }
            if (specifier === "./peek-data") return { shortCircuit: true, url: "virtual:test-peek-data" }
            if (specifier === "../styles/shiki-fluxerly.json")
                return { shortCircuit: true, url: "virtual:test-shiki-theme" }
            if (specifier === "./rehype-peek") return nextResolve("./rehype-peek.ts", context)
            return nextResolve(specifier, context)
        },
        load(url, context, nextLoad) {
            if (url === "virtual:test-md-remark") {
                return {
                    shortCircuit: true,
                    format: "module",
                    source: "export const createMarkdownProcessor = (...args) => globalThis.__testCreateMarkdownProcessor(...args)",
                }
            }
            if (url === "virtual:test-peek-data") {
                return {
                    shortCircuit: true,
                    format: "module",
                    source: "export const peekData = () => globalThis.__testPeekData()",
                }
            }
            if (url === "virtual:test-shiki-theme") {
                return { shortCircuit: true, format: "module", source: `export default ${themeJson}` }
            }
            return nextLoad(url, context)
        },
    })

    try {
        const { renderMarkdown } = await import("../src/lib/markdown.ts?memo-test")
        const [first, second] = await Promise.all([
            renderMarkdown("Call `runBot` here", { self: "/docs/api/js-ts/other/", entry: "js-ts" }),
            renderMarkdown("Call `runBot` here", { self: "/docs/api/js-ts/other/", entry: "js-ts" }),
        ])
        const third = await renderMarkdown("Call `runBot` here", { self: "/docs/api/js-ts/other/", entry: "js-ts" })
        assert.equal(first, second)
        assert.equal(first, third)
        assert.equal(renderCalls.length, 1)
        assert.match(first, /href="\/docs\/api\/js-ts\/client\/#runbot"/)

        const effectHtml = await renderMarkdown("Call `runBot` here", {
            self: "/docs/api/js-ts/other/",
            entry: "effect",
        })
        assert.equal(renderCalls.length, 2)
        assert.match(effectHtml, /href="\/docs\/api\/effect\/client\/#runbot"/)

        const selfHtml = await renderMarkdown("Call `runBot` here", {
            self: "/docs/api/js-ts/client/#runbot",
            entry: "js-ts",
        })
        assert.equal(renderCalls.length, 3)
        assert.doesNotMatch(selfHtml, /href="\/docs\/api\/js-ts\/client\/#runbot"/)
    } finally {
        hooks.deregister()
        delete globalThis.__testCreateMarkdownProcessor
        delete globalThis.__testPeekData
    }
})

test("guideNav memoizes getCollection lookups once while computing per-page current flags", async () => {
    let collectionCalls = 0
    globalThis.__testGetCollection = async (name) => {
        assert.equal(name, "guides")
        collectionCalls++
        return [
            { id: "index", data: { title: "Overview" } },
            { id: "quick-start", data: { title: "Quick Start Full", navTitle: "Quick Start" } },
            { id: "commands", data: { title: "Commands" } },
        ]
    }
    const inventoryJson = JSON.stringify({
        groups: [
            { title: "start here", items: ["index", "quick-start"] },
            { title: "build", items: ["commands", { title: "changelog", href: "/docs/changelog/" }] },
        ],
    })

    const hooks = registerHooks({
        resolve(specifier, context, nextResolve) {
            if (!context.parentURL?.includes("docs-nav.ts")) return nextResolve(specifier, context)
            if (specifier === "astro:content") return { shortCircuit: true, url: "virtual:test-astro-content" }
            if (specifier === "@content/guides/meta.json")
                return { shortCircuit: true, url: "virtual:test-guide-inventory" }
            if (specifier === "./title-case") return nextResolve("./title-case.ts", context)
            if (specifier === "./reference") return { shortCircuit: true, url: "virtual:test-reference" }
            return nextResolve(specifier, context)
        },
        load(url, context, nextLoad) {
            if (url === "virtual:test-astro-content") {
                return {
                    shortCircuit: true,
                    format: "module",
                    source: "export const getCollection = (...args) => globalThis.__testGetCollection(...args)",
                }
            }
            if (url === "virtual:test-guide-inventory") {
                return { shortCircuit: true, format: "module", source: `export default ${inventoryJson}` }
            }
            if (url === "virtual:test-reference") {
                return {
                    shortCircuit: true,
                    format: "module",
                    source: 'export const codesUrl = "/docs/codes/"; export const endpointsUrl = "/docs/api/endpoints/"; export const isReexport = () => false; export const model = { entries: [] }; export const referenceUrl = "/docs/api/"; export const tasksUrl = "/docs/api/tasks/"',
                }
            }
            return nextLoad(url, context)
        },
    })

    try {
        const { guideNav } = await import("../src/lib/docs-nav.ts?memo-test")
        const [first, second] = await Promise.all([guideNav("/docs/quick-start/"), guideNav("/docs/commands/")])
        const third = await guideNav("/docs/quick-start/")
        assert.equal(collectionCalls, 1)
        assert.deepEqual(first, third)
        assert.deepEqual(first, [
            {
                title: "Start Here",
                items: [
                    { title: "Overview", href: "/docs/", current: false },
                    { title: "Quick Start", href: "/docs/quick-start/", current: true },
                ],
            },
            {
                title: "Build",
                items: [
                    { title: "Commands", href: "/docs/commands/", current: false },
                    { title: "Changelog", href: "/docs/changelog/", current: false },
                ],
            },
        ])
        assert.equal(second[0].items[1].current, false)
        assert.equal(second[1].items[0].current, true)
    } finally {
        hooks.deregister()
        delete globalThis.__testGetCollection
    }
})

test("the dev Playground picks up SDK rebuilds outside the website root without a server restart", async (t) => {
    const external = await mkdtemp(join(tmpdir(), "playground-external-"))
    const previous = process.env.PLAYGROUND_NIGHTLY_SDK_DIR
    t.after(async () => {
        if (previous === undefined) delete process.env.PLAYGROUND_NIGHTLY_SDK_DIR
        else process.env.PLAYGROUND_NIGHTLY_SDK_DIR = previous
        await rm(external, { recursive: true, force: true })
    })
    process.env.PLAYGROUND_NIGHTLY_SDK_DIR = external
    const dist = join(external, "dist")
    const sdk = fileURLToPath(new URL("../../sdk/", import.meta.url))
    await symlink(join(sdk, "dist"), dist, "junction")
    const { imports } = JSON.parse(await readFile(join(sdk, "package.json"), "utf8"))
    const watched = new Set()
    const watcher = Object.assign(new EventEmitter(), { add(files) { for (const file of files) watched.add(file) } })
    let middleware
    playgroundRuntime().hooks["astro:server:setup"]({
        server: { watcher, middlewares: { use(handler) { middleware = handler } } },
    })
    assert.ok(watched.has(join(sdk, "dist")) && watched.has(dist))
    const packageFile = join(external, "package.json")
    const runtime = async () => {
        let body
        await middleware({ url: "/playground/runtime-nightly.js" }, { setHeader() {}, end(text) { body = text } }, assert.fail)
        return body
    }
    await writeFile(packageFile, JSON.stringify({ imports, type: "module", version: "1.0.0-before-rebuild" }))
    assert.ok((await runtime()).includes("1.0.0-before-rebuild"))
    await writeFile(packageFile, JSON.stringify({ imports, type: "module", version: "1.0.0-after-rebuild" }))
    watcher.emit("add", join(dist, "index.js"))
    assert.ok((await runtime()).includes("1.0.0-after-rebuild"))
})

test("playgroundRuntime skips bundling when DOCS_SKIP_PLAYGROUND=1", async () => {
    const prevSkip = process.env.DOCS_SKIP_PLAYGROUND
    const prevBase = process.env.PUBLIC_DOCS_BASE
    process.env.DOCS_SKIP_PLAYGROUND = "1"
    delete process.env.PUBLIC_DOCS_BASE
    const outDir = await mkdtemp(join(tmpdir(), "playground-skip-"))
    try {
        await playgroundRuntime().hooks["astro:build:done"]({ dir: pathToFileURL(`${outDir}/`) })
        assert.deepEqual(await readdir(outDir), [])
    } finally {
        if (prevSkip === undefined) delete process.env.DOCS_SKIP_PLAYGROUND
        else process.env.DOCS_SKIP_PLAYGROUND = prevSkip
        if (prevBase === undefined) delete process.env.PUBLIC_DOCS_BASE
        else process.env.PUBLIC_DOCS_BASE = prevBase
        await rm(outDir, { recursive: true, force: true })
    }
})

test("planScreenGroups balances desktop 4K and 5K screens by pixelArea LPT descending and checkScreensInMenu requests blank images", async () => {
    const groups = planScreenGroups(screens, 6)
    assert.equal(groups.length, 6)
    const desktopKind = deviceKind(screens.find((screen) => screen.name === "desktop-3840"))
    const desktopGroups = groups.filter((group) => deviceKind(group[0]) === desktopKind)
    assert.equal(desktopGroups.length, 2)

    const groupArea = (group) => group.reduce((sum, screen) => sum + pixelArea(screen), 0)
    const [areaA, areaB] = desktopGroups.map(groupArea)
    const imbalance = Math.abs(areaA - areaB) / Math.max(areaA, areaB)
    assert.ok(
        imbalance < 0.05,
        `expected desktop LPT pixelArea balance within 5%, got ${(imbalance * 100).toFixed(2)}%`,
    )

    // Heaviest 4K/5K/upright screens must spread across both desktop lanes instead of clumping in one
    const heavyNames = new Set(["desktop-3840", "ultrawide-5120", "upright-2160", "ultrawide-3440"])
    const heavyCounts = desktopGroups.map((group) => group.filter((screen) => heavyNames.has(screen.name)).length)
    assert.ok(
        heavyCounts[0] > 0 && heavyCounts[1] > 0,
        `expected heavy screens split across lanes, got ${heavyCounts.join("/")}`,
    )

    // Returned groups are ordered heaviest first so the two desktop lanes land on separate browsers
    const groupAreas = groups.map(groupArea)
    for (let index = 1; index < groupAreas.length; index++) {
        assert.ok(groupAreas[index - 1] >= groupAreas[index])
    }

    assert.equal(plannedBrowserCount(6, {}), 3)
    assert.equal(plannedBrowserCount(4, {}), 2)
    assert.equal(plannedBrowserCount(1, {}), 1)
    assert.equal(plannedBrowserCount(6, { BROWSERS: "2" }), 2)
    assert.equal(plannedBrowserCount(6, { CHECK_BROWSER: "/usr/bin/chromium" }), 1)

    const records = []
    const browsers = [createFakeBrowser(0, records), createFakeBrowser(1, records), createFakeBrowser(2, records)]
    const problems = await checkScreensInMenu({ browsers, siteUrl: "http://127.0.0.1:4321", concurrency: 6 })
    assert.deepEqual(problems, [])
    assert.ok(records.every((record) => record.options.extraHTTPHeaders?.["x-check-blank-images"] === "1"))
})

test("runPublicPipeline runs isolated builds concurrently up to buildConcurrency, serializes search words and cleans up after failure", async () => {
    const newest = { version: "1000.1.0", label: "Stable", path: "1000.1.0" }
    const builds = [
        { version: "1000.0.0-nightly.1", label: "Nightly", path: "nightly" },
        { version: "1000.0.0", label: "1000.0.0", path: "1000.0.0" },
    ]
    const expectedDocsSrc = join("/tmp/public-par", "src-docs")

    assert.equal(publicBuildConcurrency({ cores: 20, ci: false, env: {} }), 3)
    assert.equal(publicBuildConcurrency({ cores: 4, ci: false, env: {} }), 1)
    assert.equal(publicBuildConcurrency({ cores: 20, ci: false, env: { FLUXERLY_PUBLIC_BUILD_CONCURRENCY: "2" } }), 2)

    // Case 1: 3 concurrent isolated builds with distinct rootDir/caches, serialized search words and deterministic copy order
    {
        const buildCalls = []
        const copies = []
        const events = []
        let activeBuilds = 0
        let maxActiveBuilds = 0
        let activeWords = 0
        let maxActiveWords = 0
        const buildGates = new Map(["1000.1.0", "nightly", "1000.0.0"].map((key) => [key, Promise.withResolvers()]))
        const pagefindGates = new Map(["out", "nightly", "1000.0.0"].map((key) => [key, Promise.withResolvers()]))
        const wordGates = new Map(["out", "nightly", "1000.0.0"].map((key) => [key, Promise.withResolvers()]))
        const labelOf = (directory) =>
            directory === "/out" ? "out" : directory.includes("nightly") ? "nightly" : "1000.0.0"

        const pipeline = runPublicPipeline({
            newest,
            builds,
            out: "/out",
            temporary: "/tmp/public-par",
            buildConcurrency: 3,
            async buildVersion(target, outDir, options) {
                activeBuilds += 1
                maxActiveBuilds = Math.max(maxActiveBuilds, activeBuilds)
                buildCalls.push({ path: target.path, outDir, rootDir: options?.rootDir, env: options?.env })
                await buildGates.get(target.path).promise
                activeBuilds -= 1
            },
            async rewriteDocs() {},
            async runPagefind(directory) {
                await pagefindGates.get(labelOf(directory)).promise
            },
            async writeWords(directory) {
                activeWords += 1
                maxActiveWords = Math.max(maxActiveWords, activeWords)
                await wordGates.get(labelOf(directory)).promise
                activeWords -= 1
            },
            async copyVersion({ target }) {
                copies.push(target.path)
            },
            async writeMetadata() {
                events.push("metadata")
            },
            async cleanup(directory) {
                events.push(`cleanup:${directory}`)
            },
        })

        await new Promise((done) => setImmediate(done))
        assert.equal(activeBuilds, 3)
        assert.equal(maxActiveBuilds, 3)

        // Distinct isolated root, ASTRO_CACHE_DIR and VITE_CACHE_DIR per build, and DOCS_SRC_DIR only on non-newest
        assert.equal(new Set(buildCalls.map((call) => call.rootDir)).size, 3)
        assert.equal(new Set(buildCalls.map((call) => call.env?.ASTRO_CACHE_DIR)).size, 3)
        assert.equal(new Set(buildCalls.map((call) => call.env?.VITE_CACHE_DIR)).size, 3)
        const newestCall = buildCalls.find((call) => call.path === "1000.1.0")
        const nonNewestCalls = buildCalls.filter((call) => call.path !== "1000.1.0")
        assert.equal("DOCS_SRC_DIR" in (newestCall.env ?? {}), false)
        assert.equal("DOCS_PUBLIC_DIR" in (newestCall.env ?? {}), false)
        for (const call of nonNewestCalls) assert.equal(call.env?.DOCS_SRC_DIR, expectedDocsSrc)

        // Finish builds in reverse order to verify copyVersion still preserves builds[] order
        buildGates.get("1000.0.0").resolve()
        buildGates.get("nightly").resolve()
        buildGates.get("1000.1.0").resolve()
        await new Promise((done) => setImmediate(done))

        // Release all three pagefinds together and verify writeSearchWords stays strictly serialized
        for (const gate of pagefindGates.values()) gate.resolve()
        await new Promise((done) => setImmediate(done))
        assert.equal(activeWords, 1)
        for (const gate of wordGates.values()) gate.resolve()

        await pipeline
        assert.equal(maxActiveWords, 1)
        assert.deepEqual(copies, ["nightly", "1000.0.0"])
        assert.deepEqual(events, ["metadata", "cleanup:/tmp/public-par"])
    }

    // Case 2: Concurrent build failure waits for sibling in-flight builds and post-tasks before cleanup
    {
        const events = []
        const olderBuildGate = Promise.withResolvers()
        const newestPagefindGate = Promise.withResolvers()
        const run = runPublicPipeline({
            newest,
            builds,
            out: "/out",
            temporary: "/tmp/public-par-fail",
            buildConcurrency: 3,
            async buildVersion(target) {
                if (target.path === "nightly") throw new Error("astro failed in parallel lane")
                if (target.path === "1000.0.0") {
                    events.push("build:older:start")
                    await olderBuildGate.promise
                    events.push("build:older:end")
                }
            },
            async rewriteDocs() {},
            async runPagefind() {
                events.push("pagefind:newest:start")
                await newestPagefindGate.promise
                events.push("pagefind:newest:end")
            },
            async writeWords() {},
            async copyVersion() {
                events.push("copy")
            },
            async writeMetadata() {},
            async cleanup(directory) {
                events.push(`cleanup:${directory}`)
            },
        })

        await new Promise((done) => setImmediate(done))
        assert.ok(events.includes("build:older:start"))
        assert.ok(!events.includes("cleanup:/tmp/public-par-fail"))
        olderBuildGate.resolve()
        newestPagefindGate.resolve()
        await assert.rejects(run, /astro failed in parallel lane/)
        assert.ok(!events.includes("copy"))
        assert.ok(events.indexOf("cleanup:/tmp/public-par-fail") > events.indexOf("build:older:end"))
        if (events.includes("pagefind:newest:start")) {
            assert.ok(events.indexOf("cleanup:/tmp/public-par-fail") > events.indexOf("pagefind:newest:end"))
        }
    }
})

test("prepareDocsSrcDir exposes only pages/docs and prepareIsolatedAstroRoot isolates config and src cleanly", async (t) => {
    const webDir = fileURLToPath(new URL("..", import.meta.url))
    const temp = await mkdtemp(join(tmpdir(), "fluxerly-docs-src-"))
    t.after(() => rm(temp, { recursive: true, force: true }))

    const docsSrc = await prepareDocsSrcDir({ siteDir: webDir, targetDir: join(temp, "src-docs") })
    const topEntries = (await readdir(docsSrc)).sort()
    const realSrcEntries = (await readdir(join(webDir, "src"))).sort()
    assert.deepEqual(topEntries, realSrcEntries)

    const pageEntries = await readdir(join(docsSrc, "pages"))
    assert.deepEqual(pageEntries, ["docs"])
    // pages/docs must be a real directory (not a symlink) so Astro's page CSS matcher aligns with Vite's resolved module IDs
    assert.equal((await lstat(join(docsSrc, "pages", "docs"))).isDirectory(), true)
    assert.equal((await lstat(join(docsSrc, "pages", "docs"))).isSymbolicLink(), false)
    assert.deepEqual(
        (await readdir(join(docsSrc, "pages", "docs"))).sort(),
        (await readdir(join(webDir, "src", "pages", "docs"))).sort(),
    )
    assert.equal((await lstat(join(docsSrc, "layouts"))).isSymbolicLink(), true)

    const isolatedRoot = await prepareIsolatedAstroRoot({
        siteDir: webDir,
        rootDir: join(temp, "astro-root", "nightly"),
        srcDir: docsSrc,
    })
    assert.equal(await realpath(join(isolatedRoot, "src")), await realpath(docsSrc))
    assert.equal(await realpath(join(isolatedRoot, "node_modules")), await realpath(join(webDir, "node_modules")))
    const configSource = await readFile(join(isolatedRoot, "astro.config.mjs"), "utf8")
    assert.match(
        configSource,
        new RegExp(pathToFileURL(resolve(webDir, "astro.config.mjs")).href.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
    )
})

test("permanent channel redirects cover both slash forms only for moved pages in the current docs", async (t) => {
    const out = await mkdtemp(join(tmpdir(), "fluxerly-redirects-"))
    t.after(() => rm(out, { recursive: true, force: true }))
    const { redirects } = planPublicBuild({ versions: ["1008.1.0", "1009.0.0"] })
    const page = async (path) => {
        await mkdir(join(out, path), { recursive: true })
        await writeFile(join(out, path, "index.html"), "")
    }
    const rules = () => buildPublicRedirects(out, redirects).trim().split("\n").map((line) => line.split(/\s+/))
    await page("/docs/1008.1.0/api/js-ts/channels-and-threads/")
    await page("/docs/api/bulk/channels/")
    const versions = redirects.map((line) => line.split(/\s+/))
    assert.deepEqual(rules(), versions)

    const moved = []
    for (const entry of ["js-ts", "core", "edge", "effect"]) {
        const path = `/docs/api/${entry}/channels-and-threads`
        const target = `/docs/api/${entry}/channels/`
        await page(target)
        moved.push([path, target, "301"], [`${path}/`, target, "301"])
    }
    assert.deepEqual(rules().sort(), [...moved, ...versions].sort())

    // A snapshot from before the move can contain both categories
    await page("/docs/api/core/channels-and-threads/")
    assert.ok(!rules().some(([from]) => from.startsWith("/docs/api/core/")))
})

test("planDocsChannels and planPublicBuild handle Nightly ahead of Stable, Stable >= Nightly, deprecations and Nightly-only", () => {
    // 1. Live Nightly strictly newer than Stable: both channels are served and Nightly carries aheadOfStable
    {
        const channels = planDocsChannels(["1000.0.0", "1000.1.0", "1000.2.0-nightly.20261105.1"])
        assert.equal(channels.newest?.version, "1000.1.0")
        assert.equal(channels.nightlyAhead, true)
        assert.equal(channels.nightlyMatchesStable, false)
        assert.deepEqual(
            channels.servedChannels.map((target) => target.label),
            ["Stable", "Nightly"],
        )

        const plan = planPublicBuild({
            versions: ["1000.0.0", "1000.1.0", "1000.2.0-nightly.20261105.1"],
            deprecated: { "1000.0.0": "Upgrade to 1000.1.0" },
        })
        assert.deepEqual(plan.shown, [
            { label: "Stable", version: "1000.1.0", base: "/docs/" },
            {
                label: "Nightly",
                version: "1000.2.0-nightly.20261105.1",
                base: "/docs/nightly/",
                aheadOfStable: true,
            },
        ])
        assert.deepEqual(
            plan.builds.map((target) => target.path),
            ["nightly", "1000.0.0"],
        )
        assert.ok(!plan.redirects.some((line) => line.startsWith("/docs/nightly")))
    }

    // 2. Deprecated or removed newer Nightly still builds at /docs/nightly/ but does NOT advertise aheadOfStable
    for (const status of [
        { deprecated: { "1000.2.0-nightly.20261105.1": "Broken nightly" } },
        { removed: { "1000.2.0-nightly.20261105.1": "Removed from npm" } },
    ]) {
        const plan = planPublicBuild({
            versions: ["1000.1.0", "1000.2.0-nightly.20261105.1"],
            ...status,
        })
        const nightlyEntry = plan.shown.find((entry) => entry.label === "Nightly")
        assert.equal(nightlyEntry?.base, "/docs/nightly/")
        assert.equal(nightlyEntry?.aheadOfStable, undefined)
        assert.deepEqual(
            plan.builds.map((target) => target.path),
            ["nightly"],
        )
    }

    // 3. Stable newer than or equal to Nightly: skip /docs/nightly/ build, redirect to /docs/, mark nightlyMatchesStable
    for (const staleNightly of ["1000.1.0-nightly.20261101.1", "1000.0.0-nightly.20261101.1"]) {
        const plan = planPublicBuild({
            versions: ["1000.0.0", "1000.1.0", staleNightly],
        })
        assert.equal(plan.nightlyAhead, false)
        assert.equal(plan.nightlyMatchesStable, true)
        // DOCS_VERSIONS keeps only served bases so llms.txt never emits a stale /docs/nightly/llms.txt link
        assert.deepEqual(plan.shown, [
            { label: "Stable", version: "1000.1.0", base: "/docs/", nightlyMatchesStable: true },
        ])
        assert.deepEqual(
            plan.builds.map((target) => target.path),
            ["1000.0.0"],
        )
        assert.ok(plan.redirects.includes("/docs/nightly /docs/ 302"))
        assert.ok(plan.redirects.includes("/docs/nightly/* /docs/:splat 302"))
    }

    // 4. Nightly-only (no Stable yet): Nightly owns /docs/ and is never disabled
    {
        const plan = planPublicBuild({ versions: ["1000.0.0-nightly.20261101.1"] })
        assert.equal(plan.newest.label, "Nightly")
        assert.equal(plan.nightlyAhead, false)
        assert.equal(plan.nightlyMatchesStable, false)
        assert.deepEqual(plan.shown, [
            { label: "Nightly", version: "1000.0.0-nightly.20261101.1", base: "/docs/" },
        ])
        assert.deepEqual(plan.builds, [])
        assert.equal(
            plan.redirects.filter((line) => line === "/docs/nightly /docs/ 302").length,
            1,
        )
    }
})
