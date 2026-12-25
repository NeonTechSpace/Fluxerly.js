// Reads the hero composition from the DOM. CSS owns the layout, the scene follows it.

export interface HeroParts {
    stage: HTMLElement
    horizon: HTMLElement
    conductorSlot: HTMLElement
    conductorReflection: HTMLElement
    // The words and controls the sky must keep clear of
    text: HTMLElement[]
}

export interface Box {
    left: number
    top: number
    right: number
    bottom: number
}

export interface HeroLayout {
    width: number
    height: number
    // Distances in CSS pixels from the top left of the hero box
    horizon: number
    conductor: { left: number, top: number, width: number, height: number }
    // Screen line of the water right under the conductor. Its reflection mirrors around it
    waterLine: number
    // Where the words and controls actually end, not their full width blocks
    text: Box
    // The wordmark alone, which the icons in the sky above the words must not touch on a short screen
    title: Box
    // The narrow layout stacks the conductor over the words, so nothing may float beside them
    stacked: boolean
    // Stacked layouts that center the conductor horizontally (all stacked viewports except short sideways phones)
    centeredConductor: boolean
}

// Everything but the wide composition: phones, short windows and upright tablets and monitors. The nearly square inner screen of a
// foldable, from 620 px wide and 600 px tall, stands wide like a desktop. Hero.astro and the hero's controls repeat this query
export const stackedQuery =
    "(max-width: 619px), (max-height: 480px), (max-width: 899px) and (max-height: 599px), (max-width: 899px) and (max-aspect-ratio: 6999/10000), (min-width: 900px) and (max-aspect-ratio: 4/5)"
// Hero.astro's CSS sky has the same media query
export const centeredConductorQuery = "(max-width: 899px) and (min-height: 481px), (max-aspect-ratio: 4/5) and (min-height: 481px)"

// The ribbon and nebula are painted in shares of a box. That box is the hero, except when the conductor is centered
// horizontally in stacked layouts, where shares of a narrower hero would place the ribbon and nebula far to the right
// of the mascot. Keeping the 16:9 composition anchored at 0.74 on the conductor center aligns both cleanly
export const VEIL_ART_ASPECT = 16 / 9
export const VEIL_ART_CONDUCTOR = 0.74
export const PULSE_HIT_OFFSET = 0.035

export interface VeilFrame {
    artWidth: number
    artHeight: number
    artLeft: number
    artTop: number
    pulseHitPixel: number
}

// Computes the veil shader's art box and vertical anchor so the ribbon's cyan thread and violet nebula align with
// the conductor's solid visor rim across every aspect ratio, while leaving standard desktops at artTop = 0
export function computeVeilFrame(
    width: number,
    height: number,
    conductor: { left: number, top: number, width: number, height: number },
    centeredConductor: boolean,
): VeilFrame {
    const artWidth = centeredConductor ? Math.max(width, height * VEIL_ART_ASPECT) : width
    const artHeight = height
    const artLeft = centeredConductor ? VEIL_ART_CONDUCTOR * artWidth - (conductor.left + conductor.width / 2) : 0
    const pulseHitPixel = conductor.left + conductor.width * PULSE_HIT_OFFSET
    const pHitX = (pulseHitPixel + artLeft) / Math.max(artWidth, 1)
    const k = Math.max(pHitX, 0)
    const k14 = k > 0 ? k ** 1.4 : 0
    // Mean ribbon Y (wave-free center of oscillation) at the conductor's left bezel
    const baseEdge = 0.6 - 0.05 * pHitX - 0.5 * k14 * k
    const baseY = baseEdge * artHeight
    // Worst-case vertical travel of the pulse thread (edge wave + crease + primary ridge) at pHitX
    const baseSlope = -0.05 - 1.2 * k14
    const rise = (baseSlope * artHeight) / Math.max(artWidth, 1)
    const scale = Math.max(width / 1600, height / 1000)
    const u = Math.min(1, Math.max(0, (pHitX + 0.06) / 1.1))
    const envelope = Math.sin(u * 1.5707963)
    const maxOsc = 0.014 * Math.abs(pHitX) * artHeight + (5 + 2.2 + 24) * envelope * scale * Math.sqrt(1 + rise * rise)
    // Solid opaque left rim of the mascot visor spans v in [0.435, 0.826] at x = 0.035. Keep a margin inside
    // [0.45, 0.81] while leaving standard desktops whose rest ribbon already sits in [0.52, 0.72] at artTop = 0
    const mid = conductor.top + 0.63 * conductor.height
    const safeMin = conductor.top + 0.45 * conductor.height + maxOsc
    const safeMax = conductor.top + 0.81 * conductor.height - maxOsc
    const lo = Math.min(mid, Math.max(conductor.top + 0.52 * conductor.height, safeMin))
    const hi = Math.max(mid, Math.min(conductor.top + 0.72 * conductor.height, safeMax))
    let artTop = 0
    if (baseY < lo) artTop = lo - baseY
    else if (baseY > hi) artTop = hi - baseY
    return { artWidth, artHeight, artLeft, artTop, pulseHitPixel }
}

// Evaluates the veil shader's primary cyan pulse thread Y in hero CSS pixels at horizontal hero pixel `xPixel`
export function veilThreadY(xPixel: number, frame: Readonly<VeilFrame>, viewWidth: number, viewHeight: number, time = 0) {
    const px = (xPixel + frame.artLeft) / Math.max(frame.artWidth, 1)
    const k = Math.max(px, 0)
    const k14 = k > 0 ? k ** 1.4 : 0
    const wavePhase = time * 0.075 + px * 2.2
    const waveSin = Math.sin(wavePhase)
    const edge = 0.6 - 0.05 * px - 0.5 * k14 * k + 0.014 * waveSin * px
    const edgeSlope = -0.05 - 1.2 * k14 + 0.014 * (waveSin + 2.2 * px * Math.cos(wavePhase))
    const rise = (edgeSlope * frame.artHeight) / Math.max(frame.artWidth, 1)
    const scale = Math.max(viewWidth / 1600, viewHeight / 1000)
    const u = Math.min(1, Math.max(0, (px + 0.06) / 1.1))
    const envelope = Math.sin(u * 1.5707963)
    const crease = (Math.sin(u * 29 + time * 0.055) * 5 + Math.sin(u * 73 - time * 0.035) * 2.2) * envelope * scale
    const ridge = Math.sin(u * 11 + time * 0.08) * 150 * scale * 0.16 * envelope
    return frame.artTop + edge * frame.artHeight + (crease + ridge) * Math.sqrt(1 + rise * rise)
}

export const UW_HORIZON_SHARE = 0.85
export const UW_RIM_FRAC = 0.08
// How quickly the water overhead comes closer to the viewer toward the top of the view. Chosen so that a wave seen from above stays in
// view as the view sinks through the surface
export const UW_NEARER = 2.6
export const UW_K_ARCH = 0.04
export const UW_PITCH_TILT = 0.14

export interface UnderwaterFrame {
    landHorY: number
    rimPx1: number
    invScaleY1: number
    invScaleXBot1: number
}

// Single-act continuous underwater Snell framing shared by world.ts, submergeShader and conductorPoint.
// Keeps the full Hero (Fluxerly.js, tagline, subline, CTA pills, npm install bar and Conductor through its cap star)
// intact inside the overhead ocean ceiling with zero mid-dive split, zero Z-pullback and strictly monotonic travel
export function underwaterFrame(layout: HeroLayout, drownedBand: number): UnderwaterFrame {
    const band = drownedBand > 20 ? drownedBand : layout.height * 0.25
    const landHorY = band * UW_HORIZON_SHARE
    const rimPx1 = landHorY * UW_RIM_FRAC
    const padTop = Math.max(6, Math.min(12, landHorY * 0.035))
    // Fit the Conductor's gold cap star + visor + bowtie AND Fluxerly.js wordmark cleanly inside landHorY
    const capStarTop = layout.conductor.top + layout.conductor.height * 0.18
    const hStar = Math.max(1, layout.horizon - capStarTop)
    const hTitle = Math.max(1, layout.horizon - layout.title.top)
    const hFit = Math.max(hStar, hTitle * 1.16)
    const avail = Math.max(24, landHorY - padTop - rimPx1)
    const invScaleY1 = Math.min(0.48, Math.max(0.32, avail / hFit))
    // Keep expansive full-width presence while preserving natural ~1.72:1 Snell proportions on shorter viewports
    const invScaleXBot1 = Math.max(0.56, Math.min(0.78, invScaleY1 * 1.72))
    return { landHorY, rimPx1, invScaleY1, invScaleXBot1 }
}

export function findHeroParts(hero: HTMLElement): HeroParts | null {
    const stage = hero.querySelector<HTMLElement>("[data-stage-pin]") ?? hero
    const horizon = hero.querySelector<HTMLElement>("[data-horizon]")
    const conductorSlot = hero.querySelector<HTMLElement>("[data-conductor-slot]")
    const conductorReflection = hero.querySelector<HTMLElement>("[data-conductor-reflection]")
    if (!horizon || !conductorSlot || !conductorReflection) return null
    const text = [...hero.querySelectorAll<HTMLElement>("[data-hero-text], [data-controls] > :first-child, [data-slab]")]
    return { stage, horizon, conductorSlot, conductorReflection, text }
}

// The ink of an element: the union of its line boxes and child boxes
function inkBox(element: HTMLElement) {
    const range = document.createRange()
    range.selectNodeContents(element)
    const box = range.getBoundingClientRect()
    return box.width > 0 ? box : element.getBoundingClientRect()
}

export function measureHero(hero: HTMLElement, parts: HeroParts): HeroLayout {
    const box = parts.stage.getBoundingClientRect()
    const slot = parts.conductorSlot.getBoundingClientRect()
    const reflection = parts.conductorReflection.getBoundingClientRect()
    const horizon = parts.horizon.getBoundingClientRect().top - box.top
    const conductor = {
        left: slot.left - box.left,
        top: slot.top - box.top,
        width: slot.width,
        height: slot.height,
    }
    const bottom = conductor.top + conductor.height

    // The still reflection is placed by CSS at bottom + 2 * gap. Reuse that gap so both skies agree
    let gap = (reflection.top - box.top - bottom) / 2
    if (!(reflection.height > 0) || !(gap > 0)) gap = Math.max(box.height * 0.024, horizon + box.height * 0.03 - bottom)

    // Strip any active scroll-timeline translate or live lift transform on .copy so mid-dive resizes keep rest companion anchors
    const copy = hero.querySelector<HTMLElement>(".stage > .copy")
    let copyShiftY = 0
    if (copy) {
        const style = getComputedStyle(copy)
        const zoom = parts.stage.offsetWidth > 0 ? box.width / parts.stage.offsetWidth : 1
        const rawTranslate = style.translate
        if (rawTranslate && rawTranslate !== "none") {
            const partsY = rawTranslate.trim().split(/\s+/)
            const parsedY = parseFloat(partsY[1] ?? "0")
            if (Number.isFinite(parsedY)) copyShiftY += parsedY * zoom
        }
        const rawTransform = style.transform
        if (rawTransform && rawTransform !== "none") {
            let transformY = 0
            if (rawTransform.startsWith("matrix3d(")) {
                transformY = parseFloat(rawTransform.slice(9, -1).split(",")[13] ?? "0")
            } else if (rawTransform.startsWith("matrix(")) {
                transformY = parseFloat(rawTransform.slice(7, -1).split(",")[5] ?? "0")
            }
            if (Number.isFinite(transformY)) copyShiftY += transformY * zoom
        }
    }

    const text: Box = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity }
    for (const element of parts.text) {
        const ink = inkBox(element)
        if (!(ink.width > 0)) continue
        const shift = copy?.contains(element) ? copyShiftY : 0
        text.left = Math.min(text.left, ink.left - box.left)
        text.top = Math.min(text.top, ink.top - box.top - shift)
        text.right = Math.max(text.right, ink.right - box.left)
        text.bottom = Math.max(text.bottom, ink.bottom - box.top - shift)
    }
    if (!(text.right > text.left)) Object.assign(text, { left: 0, top: horizon, right: 0, bottom: horizon })

    const titleInk = hero.querySelector<HTMLElement>(".wordmark")?.getBoundingClientRect()
    const title: Box = titleInk
        ? {
              left: titleInk.left - box.left,
              top: titleInk.top - box.top - copyShiftY,
              right: titleInk.right - box.left,
              bottom: titleInk.bottom - box.top - copyShiftY,
          }
        : text

    const stacked = window.matchMedia(stackedQuery).matches
    const conductorCenterRatio = (conductor.left + conductor.width / 2) / Math.max(box.width, 1)
    const centeredConductor =
        stacked && (conductor.width > 0 ? Math.abs(conductorCenterRatio - 0.5) < 0.1 : window.matchMedia(centeredConductorQuery).matches)

    return {
        width: box.width,
        height: box.height,
        horizon,
        conductor,
        waterLine: Math.max(bottom + gap, horizon + 4),
        text,
        title,
        stacked,
        centeredConductor,
    }
}
