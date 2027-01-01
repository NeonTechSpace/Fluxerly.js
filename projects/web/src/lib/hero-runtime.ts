// Runs on every page load in both states. Keep it small: WebGL scene code arrives only through the
// dynamic imports below. Still loads the frame chunk once to paint its frozen sky and then
// holds no WebGL

import { mascotArt, supportsAvif } from "./art"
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
    let sceneModule: Promise<typeof import("../scene/hero-scene")> | null = null
    let frameModule: Promise<typeof import("../scene/hero-frame")> | null = null
    let preloadedWaves: HTMLImageElement | null = null
    const ensureWaves = () => {
        if (!preloadedWaves && typeof Image !== "undefined") {
            const img = new Image()
            img.decoding = "async"
            preloadedWaves = img
            void supportsAvif().then((ok) => {
                if (!img.src) img.src = ok ? mascotArt.wavesAvif : mascotArt.wavesSmall
            })
        }
        return preloadedWaves
    }
    const preloadScene = (mode: Experience) => {
        if (mode === "still") {
            if (!frameModule) {
                frameModule = import("../scene/hero-frame").catch((reason) => {
                    frameModule = null
                    throw reason
                })
            }
            return frameModule
        }
        if (!sceneModule) {
            sceneModule = import("../scene/hero-scene").catch((reason) => {
                sceneModule = null
                throw reason
            })
        }
        ensureWaves()
        // The conductor's parts come beside the scene instead of after it, since preparing the face takes the longest. The scene asks again
        // for what didn't arrive
        void import("../scene/face").catch(() => {})
        return sceneModule
    }

    // Start downloading the scene chunk right after first paint so it overlaps mascot decode and sky icons,
    // then mount immediately once both the conductor and scene chunk are ready. Switching mode or scrolling wakes immediately
    let booted = false
    const boot = () => {
        if (booted) return
        booted = true
        stopWake()
        driveScene(hero, mascotHere, {
            getSceneModule: () => sceneModule,
            setSceneModule: (next) => {
                sceneModule = next
            },
            getFrameModule: () => frameModule,
            setFrameModule: (next) => {
                frameModule = next
            },
            ensureWaves,
        })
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
    // The code starts on its way at once, behind everything the first picture needs. Only putting it to work waits for that picture
    const sceneMod = preloadScene(getExperience())
    // The face's parts come right behind the conductor's picture, before there is a scene to ask for them
    void Promise.all([mascotHere, sceneMod]).then(
        ([, module]) => {
            if ("prefetchConductor" in module) void module.prefetchConductor(hero.querySelector<HTMLImageElement>("[data-mascot]")).catch(() => {})
        },
        () => {},
    )
    void Promise.all([mascotHere, firstPicture(), sceneMod.catch(() => {})]).then(() => {
        if (!booted) boot()
    })
}

const decodePicture = async (image: HTMLImageElement): Promise<void> => {
    if (image.complete && image.naturalWidth > 0) return
    try {
        await image.decode()
    } catch {
        if (image.complete && image.naturalWidth > 0) return
        await new Promise<void>((done) => {
            const settled = new AbortController()
            const { signal } = settled
            const finish = () => {
                settled.abort()
                if (image.naturalWidth > 0) void image.decode().then(() => done(), () => done())
                else done()
            }
            image.addEventListener("load", finish, { signal })
            image.addEventListener("error", finish, { signal })
            // Failsafe so a permanently broken image never leaks listeners
            window.setTimeout(() => {
                settled.abort()
                done()
            }, 10000)
        })
    }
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
    // On a first visit, wait for the conductor before releasing the hold and flipping visible sky icons to eager,
    // so decode() awaits the real loads, localStorage records visit 1 reliably and all icons fade in together
    if (document.documentElement.dataset.iconsHeld !== undefined) {
        await mascotHere
        delete document.documentElement.dataset.iconsHeld
        await Promise.resolve()
        for (const icon of icons) if (!icon.hidden) icon.loading = "eager"
        await nextFrame()
    }
    // Not longer than a slow network's patience: The scene doesn't wait for a picture that never comes
    const mascot = hero.querySelector<HTMLImageElement>("[data-mascot]")
    const pictures = [...icons.filter((icon) => !icon.hidden), ...(mascot ? [mascot] : [])]
    // Already here, as on a return to a phone's page, they are simply there. Only pictures that had to arrive fade in. Where the sky has icons the head decides this, see Hero.astro
    if (pictures.every((picture) => picture.complete && picture.naturalWidth > 0)) document.documentElement.dataset.artHere = ""
    const decoded = Promise.all(pictures.map((picture) => decodePicture(picture)))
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

const nextFrame = () => new Promise<void>((done) => requestAnimationFrame(() => done()))

// Resolves once the browser has painted the page. A frame's callback runs before that, and the scene's shaders would then keep the
// graphics process from showing the first picture for as long as they compile. The browser reports that paint a good while after it, so
// the third frame counts as well: it only begins once the first is on its way to the screen, however slow the computer. Without paint
// timing, or in a tab nobody looks at, it waits no longer than paintLimit
const paintLimit = 1200
const firstPicture = () =>
    new Promise<void>((done) => {
        const painted = "first-contentful-paint"
        if (!PerformanceObserver.supportedEntryTypes.includes("paint") || performance.getEntriesByName(painted).length > 0) return done()
        const watcher = new PerformanceObserver((list) => {
            if (list.getEntriesByName(painted).length > 0) finish()
        })
        const timer = window.setTimeout(() => finish(), paintLimit)
        const finish = () => {
            window.clearTimeout(timer)
            watcher.disconnect()
            done()
        }
        watcher.observe({ type: "paint", buffered: true })
        void nextFrame().then(nextFrame).then(nextFrame).then(finish)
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

interface PreloadState {
    getSceneModule(): Promise<typeof import("../scene/hero-scene")> | null
    setSceneModule(next: Promise<typeof import("../scene/hero-scene")> | null): void
    getFrameModule(): Promise<typeof import("../scene/hero-frame")> | null
    setFrameModule(next: Promise<typeof import("../scene/hero-frame")> | null): void
    ensureWaves(): HTMLImageElement | null
}

function driveScene(hero: HTMLElement, mascotHere: Promise<void>, preload: PreloadState) {
    let scene: HeroScene | null = null
    let disposingScene: HeroScene | null = null
    let still: HeroFrame | null = null
    let deferObserver: IntersectionObserver | null = null
    let request = 0

    const clearDeferred = () => {
        deferObserver?.disconnect()
        deferObserver = null
    }

    const mountLiveScene = async (ticket: number) => {
        await mascotHere
        if (ticket !== request) return
        let pending = preload.getSceneModule()
        if (!pending) {
            pending = import("../scene/hero-scene")
            preload.setSceneModule(pending)
        }
        const waves = preload.ensureWaves()
        try {
            const module = await pending
            if (ticket !== request) return
            // Keep the captured Still frame visible underneath while replacing the resize observer with the live scene
            still?.dispose()
            still = null
            // Immediately finalize any fading previous scene so rapid toggles never overlap two live WebGL canvases
            disposingScene?.dispose(true)
            disposingScene = null
            scene = module.createHeroScene(hero, waves)
            if (!scene) window.dispatchEvent(new Event("fluxerly:hero-ready"))
        } catch {
            preload.setSceneModule(null)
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
            await mascotHere
            if (ticket !== request) return
            let pending = preload.getFrameModule()
            if (!pending) {
                pending = import("../scene/hero-frame")
                preload.setFrameModule(pending)
            }
            try {
                const module = await pending
                if (ticket !== request) return
                still = module.freezeHeroScene(hero)
            } catch {
                // Offline or blocked chunk: Stay on the CSS sky and allow a later retry
                preload.setFrameModule(null)
            }
            return
        }
        if (scene) return
        // When resuming Motion while scrolled well past the hero, wait until the hero nears the viewport
        // so compiling WebGL shaders never freezes CSS resume animations on lower sections. Keep the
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
