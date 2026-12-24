import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { runInNewContext } from "node:vm"
import { transformSync } from "esbuild"
import sharp from "sharp"
import { faceArt, mascotArt } from "../src/lib/art.ts"

const read = (path: string) => readFileSync(path, "utf8").replaceAll("\r\n", "\n")

const styleOf = (source: string) => [...source.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((match) => match[1]!).join("\n")
const scriptOf = (source: string) => [...source.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1]!).join("\n")

test("ending body and base art bake the bottom fade into their alpha channel", async () => {
    for (const file of ["public/art/ending-body-584.webp", "public/art/ending-base-584.webp"]) {
        const { data, info } = await sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
        const rowMaxAlpha = (fraction: number) => {
            const y = Math.min(info.height - 1, Math.round(fraction * (info.height - 1)))
            let max = 0
            for (let x = 0; x < info.width; x++) {
                const alpha = data[(y * info.width + x) * 4 + 3]!
                if (alpha > max) max = alpha
            }
            return max
        }
        assert.equal(rowMaxAlpha(0.5), 255, `${file} must stay opaque at 50% height`)
        assert.equal(rowMaxAlpha(0.84), 255, `${file} must stay opaque above 84% height`)
        const midFade = rowMaxAlpha(0.9)
        assert.ok(midFade > 80 && midFade < 220, `${file} should fade smoothly around 90% height (got ${midFade})`)
        const fadeEndRow = Math.ceil(0.97 * (info.height - 1))
        let tailMax = 0
        for (let y = fadeEndRow; y < info.height; y++) {
            for (let x = 0; x < info.width; x++) {
                const alpha = data[(y * info.width + x) * 4 + 3]!
                if (alpha > tailMax) tailMax = alpha
            }
        }
        assert.equal(tailMax, 0, `${file} must reach zero alpha by 97% height`)
    }
})

test("FooterSeaFloor uses a single beams canvas without masked body or DOM beam layers, clamps glassFade, and stays below #install on stacked screens", () => {
    const source = read("src/components/sections/FooterSeaFloor.astro")
    const css = styleOf(source)
    const markup = source.slice(source.indexOf("---", 3) + 3, source.indexOf("<script>"))

    assert.match(markup, /<canvas[^>]*data-sea-beams/)
    assert.doesNotMatch(markup, /class="beam\b|class:list=\{\["beam"/)
    assert.doesNotMatch(source, /<mask id=/)
    assert.doesNotMatch(css, /\.beams\s*\{[^}]*mask-image\s*:/)
    assert.doesNotMatch(css, /\.conductor\s+\.body\s*\{[^}]*mask-image\s*:/)
    assert.match(css, /\.ending\s*\{[^}]*overflow:\s*clip/)
    assert.doesNotMatch(css, /\.ending\[data-on\][^{]*\{[^}]*will-change\s*:/)
    assert.doesNotMatch(css, /\.abyss\[data-on\]\s+\.bubble\s*\{[^}]*will-change\s*:/)

    // Verify glassFade clamps stops to <= 100% of faceArt.slot.height
    const glassFadeMatch = source.match(/const glassFade = \(at: number\) => share\((.+),\s*faceArt\.slot\.height\)/)
    assert.ok(glassFadeMatch, "FooterSeaFloor must define glassFade relative to faceArt.slot.height")
    const evaluateFade = (at: number) =>
        Number(
            runInNewContext(`((${glassFadeMatch[1]!}) / faceArt.slot.height) * 100`, {
                at,
                mascotBox: { height: mascotArt.height },
                faceArt,
            }),
        )
    const fadeFrom = evaluateFade(0.85)
    const fadeTo = evaluateFade(0.96)
    assert.ok(fadeFrom > 80 && fadeFrom < 95, `expected --fade-from near 88.7%, got ${fadeFrom}`)
    assert.ok(fadeTo > fadeFrom && fadeTo <= 100, `expected --fade-to clamped <= 100%, got ${fadeTo}`)

    // On <= 899px, clearance below #install is at least 250px (.ending) + 96px (.night padding-bottom), less than this bound
    const stackedBlock = css.match(/@media\s*\(max-width:\s*899px\)\s*\{([\s\S]*?)\n\s*\}/)
    assert.ok(stackedBlock, "FooterSeaFloor must tighten --reach at @media (max-width: 899px)")
    const reachLine = stackedBlock[1]!.match(/--reach:\s*([^;]+);/)
    assert.ok(reachLine, "stacked media query must set --reach")
    const pxBounds = [...reachLine[1]!.matchAll(/(\d+(?:\.\d+)?)px/g)].map((match) => Number(match[1]))
    assert.ok(pxBounds.length > 0, `stacked --reach must include a pixel bound: ${reachLine[1]}`)
    assert.ok(Math.max(...pxBounds) <= 286, `stacked --reach (${reachLine[1]}) exceeds 286px clearance below #install`)

    const installCss = styleOf(read("src/components/sections/Install.astro"))
    assert.match(installCss, /\.install\s+\.finale\s*\{[^}]*position:\s*relative[^}]*z-index:\s*2/)
    // A layer of its own on the section would put the light that ends the sea over the beams, which showed as an edge across the page
    assert.match(installCss, /\.install\.install\s*\{[^}]*z-index:\s*auto/)
})

// Runs Header.astro's watchHeader script in a lightweight DOM harness to test fold/unfold scroll clamping
function mountHeaderHarness(initialWidth: number, initialHeight: number) {
    const attrs = new Map<string, string>()
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
    const on = (target: Map<string, Set<(...args: unknown[]) => void>>, type: string, fn: (...args: unknown[]) => void) => {
        let bucket = target.get(type)
        if (!bucket) {
            bucket = new Set()
            target.set(type, bucket)
        }
        bucket.add(fn)
    }
    const emit = (target: Map<string, Set<(...args: unknown[]) => void>>, type: string, ...args: unknown[]) => {
        for (const fn of target.get(type) ?? []) fn(...args)
    }

    const header = {
        offsetHeight: 58,
        style: { transform: "" },
        querySelector: () => null,
        contains: () => false,
        addEventListener: () => {},
        toggleAttribute(name: string, force?: boolean) {
            const next = force === undefined ? !attrs.has(name) : Boolean(force)
            if (next) attrs.set(name, "")
            else attrs.delete(name)
            return next
        },
        hasAttribute: (name: string) => attrs.has(name),
    }

    let rafQueue: Array<(now: number) => void> = []
    let nextRafId = 1
    const rafMap = new Map<number, (now: number) => void>()
    const vvListeners = new Map<string, Set<(...args: unknown[]) => void>>()

    const win = {
        innerWidth: initialWidth,
        innerHeight: initialHeight,
        scrollY: 0,
        visualViewport: {
            addEventListener: (type: string, fn: (...args: unknown[]) => void) => on(vvListeners, type, fn),
        },
        matchMedia: () => ({ matches: true, addEventListener: () => {} }),
        addEventListener: (type: string, fn: (...args: unknown[]) => void) => on(listeners, type, fn),
    }

    const doc = {
        documentElement: { dataset: {} as Record<string, string> },
        activeElement: null,
        querySelector: (selector: string) => (selector === "[data-site-header]" ? header : null),
        addEventListener: () => {},
    }

    const rawScript = scriptOf(read("src/components/Header.astro"))
        .replace(/import\s+\{[^}]*\}\s+from\s+"[^"]*experience"/, 'const getExperience = () => "immersive"; const subscribeExperience = () => () => {}')
        .replace(/import\s+\{[^}]*\}\s+from\s+"[^"]*layout"/, 'const stackedQuery = "(max-width: 899px)"')
    const js = transformSync(rawScript, { loader: "ts", target: "es2022" }).code

    runInNewContext(js, {
        window: win,
        document: doc,
        Element: class {},
        CSS: { supports: () => true },
        getComputedStyle: () => ({ getPropertyValue: () => "1" }),
        requestAnimationFrame: (cb: (now: number) => void) => {
            const id = nextRafId++
            rafMap.set(id, cb)
            rafQueue.push(cb)
            return id
        },
        cancelAnimationFrame: (id: number) => {
            const cb = rafMap.get(id)
            if (cb) {
                rafMap.delete(id)
                rafQueue = rafQueue.filter((item) => item !== cb)
            }
        },
        MutationObserver: class {
            observe() {}
        },
        ResizeObserver: undefined,
        performance: { now: () => 0 },
    })

    const flush = () => {
        while (rafQueue.length > 0) {
            const batch = rafQueue.splice(0)
            for (const cb of batch) cb(0)
        }
    }

    return {
        header,
        win,
        scrollTo(y: number) {
            win.scrollY = y
            emit(listeners, "scroll")
            flush()
        },
        resize(width: number, height: number, clampedY: number, scrollFirst: boolean) {
            win.innerWidth = width
            win.innerHeight = height
            win.scrollY = clampedY
            if (scrollFirst) {
                emit(listeners, "scroll")
                flush()
                emit(listeners, "resize")
                emit(vvListeners, "resize")
                flush()
            } else {
                emit(listeners, "resize")
                emit(vvListeners, "resize")
                flush()
                emit(listeners, "scroll")
                flush()
            }
        },
    }
}

test("Header preserves hidden state when viewport unfold clamps scrollY downward", () => {
    for (const scrollFirst of [true, false]) {
        const harness = mountHeaderHarness(411, 846)
        assert.equal(harness.header.hasAttribute("data-hidden"), false)

        harness.scrollTo(4000)
        assert.equal(harness.header.hasAttribute("data-hidden"), true, "scrolling down must hide the header")

        // Unfold from 411x846 to 859x800 and clamp scrollY down by 1400px
        harness.resize(859, 800, 2600, scrollFirst)
        assert.equal(
            harness.header.hasAttribute("data-hidden"),
            true,
            `viewport resize scroll clamp must not unhide header (scrollFirst=${scrollFirst})`,
        )

        // Normal upward scroll after resize must still unhide the header
        harness.scrollTo(2520)
        assert.equal(harness.header.hasAttribute("data-hidden"), false, "normal upward scroll after resize must show header")
    }

    // Clamping all the way back into the top band must show the header
    const topClamp = mountHeaderHarness(411, 846)
    topClamp.scrollTo(600)
    assert.equal(topClamp.header.hasAttribute("data-hidden"), true)
    topClamp.resize(859, 800, 12, true)
    assert.equal(topClamp.header.hasAttribute("data-hidden"), false)
})

test("Near ResizeObserver skips writing 0px when hidden and restores height on unfold", () => {
    const props = new Map<string, string>()
    const nearEl = {
        style: {
            setProperty: (name: string, value: string) => props.set(name, value),
            removeProperty: (name: string) => props.delete(name),
        },
    }
    const callbacks: Array<(entries: Array<{ contentRect: { width: number; height: number } }>) => void> = []
    const js = transformSync(scriptOf(read("src/components/sections/Near.astro")), { loader: "ts", target: "es2022" }).code
    runInNewContext(js, {
        document: { querySelectorAll: () => [nearEl] },
        ResizeObserver: class {
            constructor(cb: (entries: Array<{ contentRect: { width: number; height: number } }>) => void) {
                callbacks.push(cb)
            }
            observe() {}
        },
    })
    const observerCallback = callbacks[0]
    assert.ok(observerCallback)

    // Folded (display: none): must not write 0px
    observerCallback([{ contentRect: { width: 0, height: 0 } }])
    assert.equal(props.get("--near-height"), undefined)

    // Unfolded to >= 900px: writes actual height
    observerCallback([{ contentRect: { width: 920, height: 4800 } }])
    assert.equal(props.get("--near-height"), "4800px")

    // Fold back to 0x0 and unfold to same width with new height: clears 0px and restores new height
    observerCallback([{ contentRect: { width: 0, height: 0 } }])
    assert.equal(props.get("--near-height"), undefined)
    observerCallback([{ contentRect: { width: 920, height: 5100 } }])
    assert.equal(props.get("--near-height"), "5100px")
})
