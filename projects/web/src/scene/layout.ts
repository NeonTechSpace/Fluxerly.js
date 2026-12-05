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
    // A phone held upright, where the sky's art keeps its own shape instead of the screen's, see world.ts
    uprightPhone: boolean
}

export const stackedQuery = "(max-width: 899px), (max-height: 480px), (max-aspect-ratio: 4/5)"
// Hero.astro's CSS sky has the same media query
export const uprightPhoneQuery = "(max-width: 599px) and (orientation: portrait)"

export const UW_HORIZON_SHARE = 0.85
export const UW_RIM_FRAC = 0.08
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

    return {
        width: box.width,
        height: box.height,
        horizon,
        conductor,
        waterLine: Math.max(bottom + gap, horizon + 4),
        text,
        title,
        stacked: window.matchMedia(stackedQuery).matches,
        uprightPhone: window.matchMedia(uprightPhoneQuery).matches,
    }
}
