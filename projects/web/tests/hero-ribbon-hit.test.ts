import assert from "node:assert/strict"
import { test } from "node:test"
import { setImmediate as turn } from "node:timers/promises"
import sharp from "sharp"
import { PlaneGeometry, Texture, type TextureLoader } from "three"
import { mascotArt } from "../src/lib/art.ts"
import { createCompanions } from "../src/scene/companions.ts"
import { computeVeilFrame, veilThreadY, VEIL_ART_CONDUCTOR, type HeroLayout } from "../src/scene/layout.ts"
import { absorb, pulseFade, pulsePosition } from "../src/scene/pulses.ts"

const mascotRatio = mascotArt.height / mascotArt.width
const eyeLine = mascotArt.eyeLine

interface SimulatedHero {
    width: number
    height: number
    stacked: boolean
    centeredConductor: boolean
    conductor: { left: number, top: number, width: number, height: number }
}

// Mirrors Hero.astro and global.css layout rules so the test evaluates real CSS conductor geometry per viewport
function simulateHeroBox(vw: number, vh: number): SimulatedHero {
    let zoom = 1
    if (vw >= 3200) zoom = 1.5
    else if (vw >= 1800 && vw / vh <= 4 / 5) zoom = 1.5
    else if (vw >= 2400) zoom = 1.15

    const stacked = vw <= 899 || vh <= 480 || vw / vh <= 4 / 5 + 1e-9
    const shortLandscape = vh <= 480
    const centeredConductor = stacked && !shortLandscape

    if (!stacked) {
        const width = vw
        const height = Math.max(560 * zoom, vh)
        const m = Math.max(20 * zoom, Math.min(48 * zoom, 0.025 * width))
        const g = Math.max(14 * zoom, Math.min(24 * zoom, 0.0125 * width))
        const col = (width - 2 * m - 11 * g) / 12
        const step = col + g
        const unzoomW = width / zoom
        const unzoomH = height / zoom
        let eyeFrac = 0.38
        if (unzoomH <= 860) eyeFrac = 0.33
        if (unzoomH <= 700) eyeFrac = 0.42
        if (unzoomH >= 940 && unzoomW >= 900 && unzoomW / unzoomH >= 4 / 5) eyeFrac = 0.415
        const cSpan = 4 * col + 3 * g
        const cClear = 84 * zoom
        const cW = Math.min(cSpan, 0.54 * height, (eyeFrac * height - cClear) / (eyeLine * mascotRatio))
        const cH = cW * mascotRatio
        const cLeft = m + 7 * step + (cSpan - cW) / 2
        const cTop = eyeFrac * height - eyeLine * cH
        return { width, height, stacked, centeredConductor, conductor: { left: cLeft, top: cTop, width: cW, height: cH } }
    }

    if (shortLandscape) {
        const cW = Math.min(0.34 * vw, (vh - 80) / 1.435)
        const cH = cW * mascotRatio
        const cLeft = vw - 20 - cW
        const cTop = 72 + Math.max(0, (vh - 72 - 12 - cH) / 2)
        return { width: vw, height: vh, stacked, centeredConductor, conductor: { left: cLeft, top: cTop, width: cW, height: cH } }
    }

    const minH = Math.min(vh, 2.55 * vw)
    let padTop = Math.max(84 * zoom, Math.min(120 * zoom, 0.14 * vh))
    let padBot = Math.max(32 * zoom, Math.min(72 * zoom, 0.08 * vh))
    let gap = Math.min(28 * zoom, 0.034 * vh)
    let cW = Math.min(0.52 * vw, 0.27 * vh)
    if (vw <= 899 && vh <= 740 && vh >= 481) gap = Math.min(28, 0.02 * vh)
    if (vw <= 399 && vh >= 741 && vh <= 800) {
        gap = Math.min(28, 0.02 * vh)
        padTop = 84
    }
    if (vw <= 899 && vh <= 700 && vh >= 481) {
        padBot = 48
        cW = Math.min(0.52 * vw, 0.22 * vh)
    }
    if (vw <= 359 && vh <= 700 && vh >= 481) {
        gap = 10
        padTop = 70
        padBot = 24
        cW = Math.min(0.46 * vw, 0.19 * vh)
    }
    if (vw <= 340 && vh <= 600) {
        gap = 8
        padTop = 62
        padBot = 48
        cW = Math.min(0.4 * vw, 0.16 * vh)
    }
    const cH = cW * mascotRatio
    const copyEst = (vh <= 740 || vw <= 360 ? 220 : 275) * zoom
    const contentH = cH + copyEst + 52 * zoom + 2 * gap
    const height = Math.max(minH, padTop + padBot + contentH)
    const cTop = padTop + Math.max(0, (height - padTop - padBot - contentH) / 2)
    const cLeft = (vw - cW) / 2
    return { width: vw, height, stacked, centeredConductor, conductor: { left: cLeft, top: cTop, width: cW, height: cH } }
}

const mascotBitmapPromise = sharp("public/art/mascot-584.webp").ensureAlpha().raw().toBuffer({ resolveWithObject: true })

function sampleMascotAlpha(bitmap: { data: Buffer, info: { width: number, height: number } }, uFrac: number, vFrac: number) {
    if (uFrac < 0 || uFrac > 1 || vFrac < 0 || vFrac > 1) return 0
    const x = Math.min(bitmap.info.width - 1, Math.max(0, Math.round(uFrac * (bitmap.info.width - 1))))
    const y = Math.min(bitmap.info.height - 1, Math.max(0, Math.round(vFrac * (bitmap.info.height - 1))))
    return bitmap.data[(y * bitmap.info.width + x) * 4 + 3]!
}

function leftOpaqueEdgeAtRow(bitmap: { data: Buffer, info: { width: number, height: number } }, vFrac: number) {
    if (vFrac < 0 || vFrac > 1) return null
    const y = Math.min(bitmap.info.height - 1, Math.max(0, Math.round(vFrac * (bitmap.info.height - 1))))
    for (let x = 0; x < bitmap.info.width; x++) {
        if (bitmap.data[(y * bitmap.info.width + x) * 4 + 3]! >= 128) {
            return x / (bitmap.info.width - 1)
        }
    }
    return null
}

const criticalViewports: readonly { name: string, width: number, height: number }[] = [
    { name: "phone-320", width: 320, height: 568 },
    { name: "small-340x560", width: 340, height: 560 },
    { name: "phone-390", width: 390, height: 844 },
    { name: "fold-8-ultra-cover", width: 411, height: 846 },
    { name: "fold-open", width: 704, height: 840 },
    { name: "fold-tall-open", width: 750, height: 750 },
    { name: "tablet-768", width: 768, height: 1024 },
    { name: "fold-8-ultra-main-sideways", width: 800, height: 859 },
    { name: "fold-8-ultra-main", width: 859, height: 800 },
    { name: "phone-sideways-844x390", width: 844, height: 390 },
    { name: "edge-904x840", width: 904, height: 840 },
    { name: "tablet-1024", width: 1024, height: 1366 },
    { name: "laptop-1440x900", width: 1440, height: 900 },
    { name: "desktop-1920x560", width: 1920, height: 560 },
    { name: "desktop-1920x940", width: 1920, height: 940 },
    { name: "desktop-1920x1080", width: 1920, height: 1080 },
    { name: "desktop-2560x1300", width: 2560, height: 1300 },
    { name: "desktop-3840x2000", width: 3840, height: 2000 },
    { name: "ultrawide-5120x1300", width: 5120, height: 1300 },
]

test("hero ribbon pulse hits opaque mascot visor across all viewports and 50 wave phases", async () => {
    const bitmap = await mascotBitmapPromise
    for (const vp of criticalViewports) {
        const hero = simulateHeroBox(vp.width, vp.height)
        const box = hero.conductor
        const frame = computeVeilFrame(hero.width, hero.height, box, hero.centeredConductor)
        const scale = Math.max(hero.width / 1600, hero.height / 1000)
        const end = frame.pulseHitPixel / hero.width
        const minAbsorbPx = Math.min(box.width * 0.18, 30 * scale)
        const minAbsorbSpan = minAbsorbPx / hero.width
        const maxAbsorbSpan = (box.width * 0.5) / hero.width

        // At u = 1.0, exact contact occurs at pulseHitPixel with full luminance
        assert.ok(Math.abs(pulsePosition(1, end, minAbsorbSpan, maxAbsorbSpan) - end) < 1e-9, `${vp.name}: u=1 deviates from end`)
        assert.equal(pulseFade(1), 1, `${vp.name}: u=1 should remain at full brightness`)

        let rimMisses = 0
        let midAbsorbMisses = 0
        for (let phase = 0; phase < 50; phase++) {
            const t = phase * 3.7
            // 1. Exact rim arrival (u = 1.0)
            const xHit = pulsePosition(1, end, minAbsorbSpan, maxAbsorbSpan) * hero.width
            const yHit = veilThreadY(xHit, frame, hero.width, hero.height, t)
            const uHit = (xHit - box.left) / box.width
            const vHit = (yHit - box.top) / box.height
            if (sampleMascotAlpha(bitmap, uHit, vHit) < 128) rimMisses++

            // 2. Mid absorption (u = 1.0 + absorb * 0.5)
            const xMid = pulsePosition(1 + absorb * 0.5, end, minAbsorbSpan, maxAbsorbSpan) * hero.width
            const yMid = veilThreadY(xMid, frame, hero.width, hero.height, t)
            const uMid = (xMid - box.left) / box.width
            const vMid = (yMid - box.top) / box.height
            if (sampleMascotAlpha(bitmap, uMid, vMid) < 128) midAbsorbMisses++
        }

        assert.equal(rimMisses, 0, `${vp.name}: ${rimMisses}/50 wave phases missed opaque mascot at u = 1.0`)
        assert.equal(midAbsorbMisses, 0, `${vp.name}: ${midAbsorbMisses}/50 wave phases missed opaque mascot during absorption`)

        // 3. Absorption penetration behind left opaque silhouette edge before fadeout completes
        const xEnd = pulsePosition(1 + absorb * 0.95, end, minAbsorbSpan, maxAbsorbSpan) * hero.width
        const yEnd = veilThreadY(xEnd, frame, hero.width, hero.height, 0)
        const uEnd = (xEnd - box.left) / box.width
        const vEnd = (yEnd - box.top) / box.height
        assert.ok(sampleMascotAlpha(bitmap, uEnd, vEnd) >= 128, `${vp.name}: bead left opaque silhouette before fadeout`)
        const leftEdgeFrac = leftOpaqueEdgeAtRow(bitmap, vEnd)
        assert.notEqual(leftEdgeFrac, null, `${vp.name}: no opaque pixels on absorption row`)
        const penetrationPx = xEnd - (box.left + leftEdgeFrac! * box.width)
        assert.ok(
            penetrationPx >= minAbsorbPx * 0.95,
            `${vp.name}: penetration ${penetrationPx.toFixed(1)}px fell below ${minAbsorbPx.toFixed(1)}px minimum`,
        )
    }
})

test("standard desktop viewports keep artTop === 0 and centered stacked layouts center the violet nebula on the mascot", () => {
    const standardDesktops = [
        { name: "laptop-1440x900", width: 1440, height: 900 },
        { name: "desktop-1920x940", width: 1920, height: 940 },
        { name: "desktop-1920x1080", width: 1920, height: 1080 },
        { name: "desktop-2560x1300", width: 2560, height: 1300 },
        { name: "desktop-3840x2000", width: 3840, height: 2000 },
    ]
    for (const vp of standardDesktops) {
        const hero = simulateHeroBox(vp.width, vp.height)
        const frame = computeVeilFrame(hero.width, hero.height, hero.conductor, hero.centeredConductor)
        assert.equal(frame.artTop, 0, `${vp.name}: expected artTop === 0, got ${frame.artTop}`)
        assert.equal(frame.artLeft, 0, `${vp.name}: expected artLeft === 0, got ${frame.artLeft}`)
    }

    const centeredViewports = [
        { name: "fold-8-ultra-cover", width: 411, height: 846 },
        { name: "fold-8-ultra-main", width: 859, height: 800 },
        { name: "fold-8-ultra-main-sideways", width: 800, height: 859 },
        { name: "fold-open", width: 704, height: 840 },
        { name: "fold-tall-open", width: 750, height: 750 },
        { name: "tablet-768", width: 768, height: 1024 },
        { name: "small-340x560", width: 340, height: 560 },
    ]
    for (const vp of centeredViewports) {
        const hero = simulateHeroBox(vp.width, vp.height)
        assert.equal(hero.centeredConductor, true, `${vp.name}: should be centeredConductor`)
        const frame = computeVeilFrame(hero.width, hero.height, hero.conductor, hero.centeredConductor)
        const centerX = hero.conductor.left + hero.conductor.width / 2
        const anchorAtCenter = (centerX + frame.artLeft) / frame.artWidth
        assert.ok(
            Math.abs(anchorAtCenter - VEIL_ART_CONDUCTOR) < 1e-9,
            `${vp.name}: nebula anchor landed at ${anchorAtCenter}, expected ${VEIL_ART_CONDUCTOR}`,
        )
    }
})

test("companions defer late unstacked texture loading while hero is off screen and load with fresh metrics on return", async () => {
    const listeners = new Set<() => void>()
    const query = {
        matches: true,
        addEventListener: (_type: string, listener: () => void) => void listeners.add(listener),
        removeEventListener: (_type: string, listener: () => void) => void listeners.delete(listener),
    }
    const globals = globalThis as { window?: unknown; requestAnimationFrame?: unknown; cancelAnimationFrame?: unknown }
    const prevWindow = globals.window
    const prevRaf = globals.requestAnimationFrame
    const prevCancelRaf = globals.cancelAnimationFrame
    globals.window = { matchMedia: () => query }
    globals.requestAnimationFrame = (cb: () => void) => {
        queueMicrotask(cb)
        return 1
    }
    globals.cancelAnimationFrame = () => {}

    try {
        const loadedUrls: string[] = []
        const initedTextures = new Set<Texture>()
        const uploaded = Promise.withResolvers<void>()
        const loader = {
            loadAsync: async (url: string) => {
                loadedUrls.push(url)
                const tex = new Texture()
                tex.image = { width: 320, height: 320 }
                return tex
            },
        } as unknown as TextureLoader

        const companions = createCompanions(new PlaneGeometry(), { far: 1, mid: 1, near: 1 }, { far: 1, mid: 2, near: 3 })
        await companions.load(loader, 600, 1)
        companions.setInView(false)
        await companions.loadParts(loader, undefined, (tex) => {
            initedTextures.add(tex)
            if (initedTextures.size === companions.meshes.length) uploaded.resolve()
        })

        // Unfold while scrolled to footer: must defer all texture downloads and GPU uploads
        query.matches = false
        for (const listener of listeners) listener()
        await turn()
        assert.equal(loadedUrls.length, 0, "unfolding while off screen should not download companion textures")
        assert.equal(initedTextures.size, 0, "unfolding while off screen should not upload companion textures")

        // Refold while still off screen and scroll back: still loads nothing
        query.matches = true
        for (const listener of listeners) listener()
        companions.setInView(true)
        await turn()
        assert.equal(loadedUrls.length, 0, "returning while still stacked should not download companion textures")
        assert.equal(initedTextures.size, 0)

        // Scroll off screen again, unfold, update layout metrics to tall HiDPI screen, then return to view
        companions.setInView(false)
        query.matches = false
        for (const listener of listeners) listener()
        const freshLayout: HeroLayout = {
            width: 1920,
            height: 1600,
            horizon: 1088,
            conductor: { left: 1200, top: 200, width: 360, height: 516 },
            waterLine: 1120,
            text: { left: 100, top: 300, right: 700, bottom: 700 },
            title: { left: 100, top: 300, right: 600, bottom: 400 },
            stacked: false,
            centeredConductor: false,
        }
        companions.place(freshLayout, 2000, 32, 1.5)
        companions.setInView(true)
        await uploaded.promise

        // Fresh 1600px @ 1.5x layout requests 640px art for large icons (0.15 * 1600 * 1.5 * 1.15 = 414 > 320)
        assert.ok(loadedUrls.some((url) => url.endsWith("-640.webp")), "late unstacked load should use fresh tall layout metrics")
        assert.ok(initedTextures.size >= 7, "late unstacked load should initialize each companion texture")
        companions.dispose()
    } finally {
        globals.window = prevWindow
        globals.requestAnimationFrame = prevRaf
        globals.cancelAnimationFrame = prevCancelRaf
    }
})
