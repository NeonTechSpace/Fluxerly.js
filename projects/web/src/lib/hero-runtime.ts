// Runs on every page load in both states. Keep it small: Three.js arrives only through the
// dynamic imports below. Still loads the frame chunk once to paint its frozen sky and then
// holds no WebGL.

import { getExperience, subscribeExperience, type Experience } from "./experience"
import { skyIconsKey, specs } from "../scene/companion-specs"
import { findHeroParts, measureHero } from "../scene/layout"
import type { HeroFrame } from "../scene/hero-frame"
import type { HeroScene } from "../scene/hero-scene"

// A control counts as near the water when the gap to the waterline is under this share of the hero height
const nearWater = 0.09
// How long the scene waits for the sky's icons on a slow network, and the words for them, which is far less
const iconLimit = 1000
// How long the scene's code waits for the conductor's picture on a slow network before it loads anyway
const pictureLimit = 4000

export function startHero(hero: HTMLElement) {
    watchControlReflections(hero)
    const mascotHere = pictureReady(hero)
    void placeSkyIcons(hero, mascotHere)
    // Defer importing Three.js and mounting WebGL until the mascot has decoded, first paint and load have settled,
    // and the main thread hits idle so above-the-fold paint and client:idle islands run unblocked. Switching mode or
    // scrolling wakes the scene immediately
    let booted = false
    const boot = () => {
        if (booted) return
        booted = true
        stopWake()
        driveScene(hero)
    }
    const unsubscribeWake = subscribeExperience(boot)
    const onScrollWake = () => {
        if (window.scrollY > 12) boot()
    }
    window.addEventListener("scroll", onScrollWake, { passive: true })
    const stopWake = () => {
        unsubscribeWake()
        window.removeEventListener("scroll", onScrollWake)
    }
    void Promise.all([mascotHere, pageLoaded()]).then(afterPaint).then(() => whenIdle()).then(boot)
}

// The icons in the sky take the places the scene will draw them in, read from the same numbers, so nothing appears or moves when it takes over
async function placeSkyIcons(hero: HTMLElement, mascotHere: Promise<void>): Promise<void> {
    const box = hero.querySelector<HTMLElement>(".sky-icons")
    const icons = [...hero.querySelectorAll<HTMLImageElement>("[data-sky-icon]")]
    const parts = findHeroParts(hero)
    const lift = () => {
        delete document.documentElement.dataset.iconsWait
    }
    if (!box || !parts) {
        lift()
        return
    }
    const place = () => {
        const layout = measureHero(hero, parts)
        const zoom = parts.stage.offsetWidth > 0 ? layout.width / parts.stage.offsetWidth : 1
        icons.forEach((icon, index) => {
            const spec = specs[index]!
            const shown = !layout.stacked && (spec.fits?.(layout) ?? true)
            icon.hidden = !shown
            if (!shown) return
            if (document.documentElement.dataset.iconsHeld === undefined) icon.loading = "eager"
            const [x, y] = spec.place(layout)
            icon.style.height = `${(spec.size * layout.height) / zoom}px`
            icon.style.transform = `translate(${x / zoom}px, ${y / zoom}px) translate(-50%, -50%) rotate(${-spec.tilt[0]}deg)`
        })
    }
    new ResizeObserver(place).observe(parts.stage)
    void document.fonts?.ready.then(place)
    place()
    // On a first visit, switch visible sky icons from lazy to eager as soon as the conductor's picture settles
    if (document.documentElement.dataset.iconsHeld !== undefined) {
        void mascotHere.then(() => {
            for (const icon of icons) if (!icon.hidden) icon.loading = "eager"
        })
    }
    // Not longer than a slow network's patience: the scene doesn't wait for a picture that never comes
    const mascot = hero.querySelector<HTMLImageElement>("[data-mascot]")
    const pictures = [...icons.filter((icon) => !icon.hidden), ...(mascot ? [mascot] : [])]
    // Already here, as on a return to a phone's page, they are simply there. Only pictures that had to arrive fade in. Where the sky has icons the head decides this, see Hero.astro
    if (pictures.every((picture) => picture.complete && picture.naturalWidth > 0)) document.documentElement.dataset.artHere = ""
    const decoded = Promise.all(pictures.map((picture) => picture.decode().catch(() => {})))
    void decoded.then(() => {
        const shown = icons.filter((icon) => !icon.hidden)
        if (!shown.length || !shown.every((icon) => icon.complete && icon.naturalWidth > 0)) return
        try {
            localStorage.setItem(skyIconsKey, "1")
        } catch {
            // Storage is blocked, so the next visit counts as a first one
        }
    })
    await Promise.race([decoded, new Promise<void>((done) => window.setTimeout(done, iconLimit))])
    lift()
}

const afterPaint = () => new Promise<void>((done) => requestAnimationFrame(() => window.setTimeout(done, 0)))

const pageLoaded = () =>
    document.readyState === "complete"
        ? Promise.resolve()
        : new Promise<void>((done) => window.addEventListener("load", () => done(), { once: true }))

const whenIdle = (timeout = 1200) =>
    new Promise<void>((done) => {
        let settled = false
        const finish = () => {
            if (settled) return
            settled = true
            if (idleId && window.cancelIdleCallback) window.cancelIdleCallback(idleId)
            window.clearTimeout(timer)
            done()
        }
        const timer = window.setTimeout(finish, timeout)
        const idleId = window.requestIdleCallback ? window.requestIdleCallback(finish, { timeout }) : 0
        if (!idleId) {
            window.clearTimeout(timer)
            window.setTimeout(finish, 120)
        }
    })

function watchControlReflections(hero: HTMLElement) {
    const stage = hero.querySelector<HTMLElement>("[data-stage-pin]") ?? hero
    const wrap = hero.querySelector<HTMLElement>("[data-controls]")
    const horizon = hero.querySelector<HTMLElement>("[data-horizon]")
    if (!wrap || !horizon) return
    const update = () => {
        const gap = horizon.getBoundingClientRect().top - wrap.getBoundingClientRect().bottom
        const near = gap > 0 && gap <= stage.clientHeight * nearWater
        wrap.dataset.reflect = near ? "on" : "off"
        // The mirrored row starts as far below the waterline as the real row ends above it
        wrap.style.setProperty("--reflect-gap", `${(gap * 2).toFixed(1)}px`)
    }
    new ResizeObserver(update).observe(stage)
    void document.fonts?.ready.then(update)
    update()
}

// The conductor's picture alone, decoded, or the wait given up on a slow network. Mounting WebGL waits for it so the
// painted conductor stands whole before the live sky fades in over it
function pictureReady(hero: HTMLElement): Promise<void> {
    const mascot = hero.querySelector<HTMLImageElement>("[data-mascot]")
    if (!mascot || (mascot.complete && mascot.naturalWidth > 0)) return Promise.resolve()
    return Promise.race([mascot.decode().catch(() => {}), new Promise<void>((resolve) => window.setTimeout(resolve, pictureLimit))])
}

function driveScene(hero: HTMLElement) {
    let scene: HeroScene | null = null
    let disposingScene: HeroScene | null = null
    let still: HeroFrame | null = null
    let sceneModule: Promise<typeof import("../scene/hero-scene")> | null = null
    let frameModule: Promise<typeof import("../scene/hero-frame")> | null = null
    let deferObserver: IntersectionObserver | null = null
    let request = 0

    const clearDeferred = () => {
        deferObserver?.disconnect()
        deferObserver = null
    }

    const mountLiveScene = async (ticket: number) => {
        await pictureReady(hero)
        if (ticket !== request) return
        sceneModule ??= import("../scene/hero-scene")
        try {
            const module = await sceneModule
            if (ticket !== request) return
            // Keep the captured Still frame visible underneath while replacing the resize observer with the live scene
            still?.dispose()
            still = null
            // Immediately finalize any fading previous scene so rapid toggles never overlap two live WebGL canvases
            disposingScene?.dispose(true)
            disposingScene = null
            scene = module.createHeroScene(hero)
            if (!scene) window.dispatchEvent(new Event("fluxerly:hero-ready"))
        } catch {
            sceneModule = null
        }
    }

    const apply = async (mode: Experience) => {
        const ticket = ++request
        clearDeferred()
        hero.dataset.experience = mode
        if (mode === "still") {
            // A live scene leaves its rest frame behind as it fades out
            if (scene) {
                disposingScene?.dispose(true)
                disposingScene = scene
                scene.dispose(false)
                scene = null
            }
            if (still) return
            await pictureReady(hero)
            if (ticket !== request) return
            frameModule ??= import("../scene/hero-frame")
            try {
                const module = await frameModule
                if (ticket !== request) return
                still = module.freezeHeroScene(hero)
            } catch {
                // Offline or blocked chunk: stay on the CSS sky and allow a later retry
                frameModule = null
            }
            return
        }
        if (scene) return
        // When resuming Motion while scrolled well past the hero, wait until the hero nears the viewport
        // so compiling Three.js shaders never freezes CSS resume animations on lower sections. Keep the
        // Still frame listener alive until the live scene actually mounts so resizes off screen stay crisp
        const heroBox = hero.getBoundingClientRect()
        if (heroBox.bottom < -120 && typeof IntersectionObserver !== "undefined") {
            deferObserver = new IntersectionObserver(
                (entries) => {
                    if (ticket !== request) {
                        clearDeferred()
                        return
                    }
                    if (entries.some((entry) => entry.isIntersecting)) {
                        clearDeferred()
                        void mountLiveScene(ticket)
                    }
                },
                { rootMargin: "240px 0px" },
            )
            deferObserver.observe(hero)
            return
        }
        await mountLiveScene(ticket)
    }

    void apply(getExperience())
    subscribeExperience((mode) => {
        void apply(mode)
    })
}
