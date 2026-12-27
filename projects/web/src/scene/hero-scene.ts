// The live hero sky for Immersive. It drives the shared world with native requestAnimationFrame
// easing, which the Still frame draws as well so both states show the same sky, and the conductor's
// living face, cap and bow tie, see face.ts, cap.ts, bow.ts and face-life.ts.

import { seededRandom } from "../lib/stars"
import type { Bow } from "./bow"
import type { Cap } from "./cap"
import type { Face, FaceFrame } from "./face"
import type { FaceMood } from "./face-life"
import { setHeroFaceMoving } from "./face-turn"
import { stackedQuery, underwaterFrame, UW_K_ARCH, UW_PITCH_TILT, type UnderwaterFrame } from "./layout"
import { lastArrival, quietAt } from "./rhythm"
import { createWorld, preloadWavesGlow, restPose, type Pose } from "./world"
import { currentFrameKey, hideFrame, showFrame, stillFrame } from "./still-frame"

export interface HeroScene {
    dispose(immediate?: boolean): void
}

const bobPixels = 6
const bobSeconds = 6.5
const breathAmount = 0.0035
const breathSeconds = 7.5
// The viewer floats on the same water: a slow sideways sway in two beats and a slight rise and fall,
// so the depths slide past each other even when nobody touches anything. Shares of the hero width
// and of the camera's height above the water
const swayWide = 0.01
const swayWideSeconds = 31
const swayShort = 0.0055
const swayShortSeconds = 19
const swayRise = 0.12
const swayRiseSeconds = 23
// Immersive parallax: the largest sideways camera shift as a share of the hero width, which moves the
// conductor about 90 px on a 1920 wide hero, and the largest change of the camera's height as a share
// of its rest height. A pointer low on the page lowers the camera toward the water
const parallaxX = 0.047
const parallaxY = 0.6
// Immersive drift under the parallax: the camera traces a slow figure eight, as wide as this share of
// the hero width and half as tall, so the scene never sits still even when the pointer does
const figureWidth = 0.006
const figureSeconds = 40
// Immersive scroll dip: as the hero scrolls away the viewer sinks smoothly toward the surface
const dipDrop = 0.65
// Balanced C1 cubic Hermite glide: deliberate dive (0.84-1.12s) and buoyant resurface (0.62-0.80s)
// with direction-aware braking on mid-glide reversals and zero multi-tick whip-snap
const downMinDuration = 0.84
const downMaxDuration = 1.12
const downPixelsPerSecond = 900
const upMinDuration = 0.62
const upMaxDuration = 0.8
const upPixelsPerSecond = 1100
const dipFollowRate = 32
const scrollKeys = new Set(["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Home", "End", " "])
// The eyes' center in the conductor box, which eye contact is measured from
const eyeX = 0.4837
const eyeY = 0.5791
// The head, hat to bow tie, as an ellipse in the conductor box. Hovering it lights the waves
const headRadiusX = 0.42
const headRadiusY = 0.47
// The conductor notices: the pointer resting on a companion this long turns the eyes to it, this
// much further than the pointer alone would, for this long
const dwellSeconds = 1
const glanceReach = 1.9
const glanceSeconds = 1.4
// The mouth ignites the instant a ribbon pulse strikes the conductor's left edge (or a command is copied):
// sharp responsive attack (~75ms), brisk wave sweep across the visor, glowing hold and graceful decay
const chargeAttack = 0.075
const chargeFill = 0.42
const chargeHold = 0.55
const chargeFade = 2.05
const chargeTotal = chargeFill + chargeHold + chargeFade
// How long the face takes to come alive once its parts are here, and how long the pointer rests before it looks around again
const faceWake = 2.6
const gazeRest = 3.5
// A body with weight: the slow lean it sways through, and how far it turns toward the pointer, in degrees
const swayDegrees = 0.9
const swayDegreesSeconds = 13
const leanDegrees = 1.4
// Frame-rate independent lean damping rate (matches 0.08 per frame at 60 fps)
const leanRate = 5
// Frame-rate independent parallax smoothing: responsive enough to track brisk left-right pointer sweeps without cancelling
// itself, and gentler when drifting back to center after the pointer leaves
const parallaxFollowRate = 7.5
const parallaxReturnRate = 2.6
const tau = Math.PI * 2

type Ease = (p: number) => number
const power2Out: Ease = (p) => 1 - (1 - p) * (1 - p)
const power2InOut: Ease = (p) => (p < 0.5 ? 2 * p * p : 1 - (-2 * p + 2) ** 2 / 2)

interface TweenSlot {
    active: boolean
    start: number
    from: number
    to: number
    duration: number
    ease: Ease
    onComplete: (() => void) | null
}

const makeSlot = (): TweenSlot => ({ active: false, start: 0, from: 0, to: 0, duration: 1, ease: power2Out, onComplete: null })

const smooth = (from: number, to: number, x: number) => {
    const t = Math.min(1, Math.max(0, (x - from) / (to - from)))
    return t * t * (3 - 2 * t)
}

// Only the newest scene may move the DOM conductor, an older one may still be fading out
let conductorOwner: object | null = null

export function createHeroScene(hero: HTMLElement, wavesImage?: HTMLImageElement | null): HeroScene | null {
    const stagePin = hero.querySelector<HTMLElement>("[data-stage-pin]") ?? hero
    const drownedProbe = hero.querySelector<HTMLElement>("[data-drowned-band]")
    const slot = hero.querySelector<HTMLElement>("[data-scene-slot]")
    const conductor = hero.querySelector<HTMLElement>("[data-conductor]")
    const copyEl = hero.querySelector<HTMLElement>(".stage > .copy")
    const copyControls = copyEl ? [...copyEl.querySelectorAll<HTMLElement>("a, button")] : []
    const waterlineEl = hero.querySelector<HTMLElement>("[data-waterline]")
    const waterlineForeground = waterlineEl
        ? ([...waterlineEl.children].filter((el) => !el.classList.contains("reflection")) as HTMLElement[])
        : []
    const headerEl = document.querySelector<HTMLElement>("[data-site-header]")
    const faceSlot = hero.querySelector<HTMLElement>("[data-face-slot]")
    const explore = hero.querySelector<HTMLElement>("[data-explore]")
    if (!slot || !conductor) return null

    const supportsScrollTimeline = typeof CSS !== "undefined" && CSS.supports("animation-timeline", "scroll()")
    // Read layout visibility BEFORE mutating DOM (slot.append / conductor.style) to avoid forced synchronous layout
    let inView = hero.getBoundingClientRect().bottom > -64
    const world = createWorld(hero, { wavesImage: wavesImage ?? preloadWavesGlow() })
    if (!world) return null
    const canvas = world.canvas
    slot.append(canvas)

    const owner = {}
    conductorOwner = owner
    conductor.style.willChange = "transform"

    let face: Face | null = null
    let cap: Cap | null = null
    let bow: Bow | null = null
    let pendingFace: Face | null = null
    let pendingCap: Cap | null = null
    let pendingBow: Bow | null = null
    let resolveSkyReady: (() => void) | null = null
    const skyReady = new Promise<void>((resolve) => {
        resolveSkyReady = resolve
    })
    const signalSkyReady = () => {
        resolveSkyReady?.()
        resolveSkyReady = null
    }
    // The scene second the face's parts were all here, which it wakes from
    let faceFrom = Infinity
    let life: ReturnType<(typeof import("./face-life"))["createFaceLife"]> | null = null
    let pointerMoved = -1e9

    // `immerse` eases from 0 to 1 as the scene wakes, so the pointer response never jumps in
    const state = { motion: 1, immerse: 0, glow: 0, px: 0, py: 0, dip: 0, sinkHold: 0, opacity: 0 }
    type TweenKey = keyof typeof state
    const tweenKeys: readonly TweenKey[] = ["motion", "immerse", "glow", "px", "py", "dip", "sinkHold", "opacity"]
    const tweens: Record<TweenKey, TweenSlot> = {
        motion: makeSlot(),
        immerse: makeSlot(),
        glow: makeSlot(),
        px: makeSlot(),
        py: makeSlot(),
        dip: makeSlot(),
        sinkHold: makeSlot(),
        opacity: makeSlot(),
    }
    let activeTweens = 0

    const pose: Pose = { ...restPose }
    const faceMood: FaceMood = { time: 0, wake: 0, gaze: null, attention: 0, joy: 0, breath: 0, charge: 0 }
    let faceFrame: FaceFrame | null = null
    const pointScratch: [number, number] = [0, 0]

    // Scene time starts at zero on the first frame, so that frame is the Still frame
    let clockStart = -1
    let lastTickTime = -1
    let sceneTime = 0
    let loaded = false
    let running = false
    let rafId = 0
    let softwareTimer = 0
    let warmIdleId = 0
    let warmTimeoutId = 0
    let underwaterWarmed = false
    let settleTimer = 0
    let settleDone = false
    let partsIdleId = 0
    let partsTimeoutId = 0
    let resizeRaf = 0
    const softwareFrameInterval = 80
    let needsRelayout = false
    let faceMoving = false
    let lastFaceRenderAt = -Infinity
    let disposed = false
    let released = false
    // Where the hero track and sticky stage sit on the page, cached so pointer and scroll handlers never read layout
    let heroLeft = 0
    let heroTop = 0
    let heroHeight = window.innerHeight
    let stageHeight = window.innerHeight
    let runway = 0
    let drownedBand = 0
    let viewportHeight = window.innerHeight
    let headerMaxOffset = 80
    let cachedUwLayout: typeof world.layout = null
    let cachedUwBand = -1
    let cachedUwFrame: UnderwaterFrame | null = null
    let zoom = 1
    let lastConductorOpacity = ""
    let lastCopyTransform = ""
    let lastCopyOpacity = ""
    let lastCopyHidden = false
    let lastWaterlineOpacity = ""
    let lastWaterlineHidden = false
    let lastReflectionOpacity = ""
    let lastHeaderTransform = ""
    const waterlineReflection = hero.querySelector<HTMLElement>("[data-waterline] .reflection")
    let glideActive = false
    let glidePos = 0
    let glideVel = 0
    let glideFrom = 0
    let glideFromVel = 0
    let glideTarget = 0
    let glideStart = 0
    let glideDuration = 1.05
    let glideStartedAt = 0
    let lastUpBoostAt = -1e9
    let lastDownExtendAt = -1e9
    let lastBelowLandAt = -1e9
    let glideWriting = false
    let glideWrittenY = 0
    let lastScrollTime = -1
    let lastScrollY = window.scrollY
    let nativeScrollVel = 0

    const finishGlide = () => {
        delete document.documentElement.dataset.heroGliding
        delete hero.dataset.gliding
        lastHeaderTransform = ""
        syncSteering()
        if (partsDeferred && !partsStarted && inView) {
            partsDeferred = false
            scheduleParts()
        }
        queueMicrotask(() => {
            if (!glideActive && !released) window.dispatchEvent(new Event("fluxerly:hero-glide"))
        })
    }

    const cancelGlide = () => {
        const wasActive = glideActive
        glideActive = false
        glideVel = 0
        glideFromVel = 0
        nativeScrollVel = 0
        syncSteering()
        if (wasActive) {
            delete document.documentElement.dataset.heroGliding
            delete hero.dataset.gliding
            lastHeaderTransform = ""
            if (partsDeferred && !partsStarted && inView) {
                partsDeferred = false
                scheduleParts()
            }
            window.dispatchEvent(new Event("fluxerly:hero-glide"))
        }
    }

    const startGlideTo = (nextTarget: number, now: number, resetGesture: boolean, overrideDuration?: number, deltaY?: number) => {
        const wasActive = glideActive
        const currentY = wasActive ? glidePos : window.scrollY
        const freshNativeVel = !wasActive && now - lastScrollTime < 0.09 ? nativeScrollVel : 0
        const currentV = wasActive ? glideVel : freshNativeVel
        const dist = Math.abs(nextTarget - currentY)
        const goingDown = nextTarget > currentY
        const dir = goingDown ? 1 : -1
        const glideDir = goingDown ? "down" : "up"
        glideActive = true
        syncSteering()
        document.documentElement.dataset.heroGliding = glideDir
        hero.dataset.gliding = glideDir
        window.dispatchEvent(new Event("fluxerly:hero-glide"))
        glidePos = currentY
        glideFrom = currentY
        glideTarget = nextTarget
        glideStart = now
        const baseDuration = goingDown
            ? Math.max(downMinDuration, Math.min(downMaxDuration, dist / downPixelsPerSecond))
            : Math.max(upMinDuration, Math.min(upMaxDuration, dist / upPixelsPerSecond))
        glideDuration = overrideDuration !== undefined ? Math.min(baseDuration, overrideDuration) : baseDuration
        const sameDir = currentV * dir >= 0
        // Seed a crisp monotone directional launch velocity from near-rest so Frame 1 moves cleanly,
        // and clamp mid-glide reversals so reversing never coasts the wrong way across the waterline
        const avgSpeed = dist / Math.max(0.2, glideDuration)
        if (!wasActive && Math.abs(currentV) < 120) {
            glideFromVel = goingDown
                ? dir * Math.min(avgSpeed * 0.85, Math.max(320, Math.abs(deltaY ?? 100) * 4))
                : dir * Math.min(avgSpeed * 0.72, Math.max(260, Math.abs(deltaY ?? 100) * 3.2))
        } else {
            const maxInitVel = sameDir ? Math.max(240, avgSpeed * 1.8) : Math.min(280, avgSpeed * 0.35)
            glideFromVel = Math.max(-maxInitVel, Math.min(maxInitVel, currentV))
        }
        if (resetGesture) {
            glideStartedAt = now
            lastUpBoostAt = now
            lastDownExtendAt = now
        }
        // Halt any in-flight native browser wheel smooth-scroll so compositor momentum never fights the glide
        glideWrittenY = currentY
        if (wasActive || currentY !== 0 || Math.abs(freshNativeVel) >= 1) {
            glideWriting = true
            window.scrollTo({ top: currentY, behavior: "instant" })
            glideWriting = false
            pageY = window.scrollY
        } else {
            pageY = 0
        }
        scheduleFrame()
    }

    const landingY = () => {
        if (stageHeight < 420 || drownedBand < 80) return heroTop
        return heroTop + Math.max(120, Math.round(stageHeight - drownedBand))
    }

    const setCopyTransform = (value: string) => {
        if (value === lastCopyTransform) return
        lastCopyTransform = value
        if (copyEl) copyEl.style.transform = value
        if (waterlineEl) waterlineEl.style.transform = value
    }

    const setCopyVisual = (opacity: string, hidden: boolean) => {
        if (opacity !== lastCopyOpacity) {
            lastCopyOpacity = opacity
            if (copyEl) copyEl.style.opacity = opacity
        }
        if (hidden !== lastCopyHidden) {
            lastCopyHidden = hidden
            if (copyEl) copyEl.style.pointerEvents = hidden ? "none" : ""
            for (const control of copyControls) {
                control.inert = hidden
                control.style.pointerEvents = hidden ? "none" : ""
            }
        }
    }

    const setWaterlineVisual = (opacity: string, hidden: boolean) => {
        if (opacity !== lastWaterlineOpacity) {
            lastWaterlineOpacity = opacity
            if (waterlineEl) waterlineEl.style.opacity = opacity
        }
        if (hidden !== lastWaterlineHidden) {
            lastWaterlineHidden = hidden
            if (waterlineEl) waterlineEl.style.pointerEvents = hidden ? "none" : ""
            for (const el of waterlineForeground) {
                el.inert = hidden
                el.style.pointerEvents = hidden ? "none" : ""
            }
        }
    }

    const setWaterlineReflection = (opacity: string) => {
        if (!waterlineReflection || opacity === lastReflectionOpacity) return
        lastReflectionOpacity = opacity
        waterlineReflection.style.opacity = opacity
    }

    const resetSubmergedDom = () => {
        if (conductorOwner !== owner) return
        cancelGlide()
        setCopyTransform("")
        setCopyVisual("", false)
        setWaterlineVisual("", false)
        setWaterlineReflection("")
        if (lastConductorOpacity !== "") {
            conductor.style.opacity = ""
            lastConductorOpacity = ""
        }
        if (lastHeaderTransform !== "" && headerEl) {
            headerEl.style.transform = ""
            lastHeaderTransform = ""
        }
    }

    // The conductor notices a companion the pointer rests on
    let dwellIndex = -1
    let dwellSince = 0
    let glanceUntil = -1

    // The page's scroll offsets, taken in the scroll event. Reading them inside a frame, after styles have
    // changed, would make the browser work out styles and layout early on every frame the sky renders
    let pageX = window.scrollX
    let pageY = window.scrollY
    const stageViewportTop = () => heroTop + Math.min(runway, Math.max(0, pageY - heroTop)) - pageY
    const syncScroll = (trackPointer = true) => {
        const now = nowSeconds()
        pageX = window.scrollX
        pageY = window.scrollY
        if (!glideActive) {
            const dtScroll = lastScrollTime >= 0 ? now - lastScrollTime : 0
            if (dtScroll > 0.002 && dtScroll < 0.14) {
                const inst = (pageY - lastScrollY) / dtScroll
                nativeScrollVel = Math.abs(inst) < 6000 ? inst : nativeScrollVel
            } else {
                nativeScrollVel = 0
            }
            lastScrollTime = now
            lastScrollY = pageY
            const land = landingY()
            if (land > heroTop + 80 && pageY > land + 8) lastBelowLandAt = now
        }
        // Eagerly wake the scene on instant jumps back to the Hero (Home key / scrollbar jump from deep down)
        // instead of waiting 1-2 frames for IntersectionObserver
        if (!inView && loaded && !released && !document.hidden && pageY <= heroTop + heroHeight + 200) {
            inView = true
            wakeInView(false)
        }
        const cancelSlack = Math.max(72, Math.abs(glideVel) * 0.12)
        if (glideActive && !glideWriting && now - glideStart > 0.12 && Math.abs(pageY - glideWrittenY) > cancelSlack) {
            cancelGlide()
        }
        if (trackPointer && immersive && inView && world.layout && pointer.inside) watchPointer()
        if (loaded && !disposed && !released && !world.underwaterReady && pageY > heroTop + 12) warmUnderwaterNow(true)
    }
    // A swipe that ran up from further down, which the browser scrolls, does not come to rest halfway into the water either
    let byFinger = false
    let touching = false
    let restTimer = 0
    let scrollWay = 0
    const restLater = () => {
        window.clearTimeout(restTimer)
        if (!byFinger || touching || glideActive) return
        restTimer = window.setTimeout(() => {
            if (touching || glideActive || !canSteer()) return
            const land = landingY()
            if (pageY <= heroTop + 2 || pageY >= land - 8) return
            startGlideTo(scrollWay < 0 && pageY < land - 140 ? heroTop : land, nowSeconds(), true)
        }, 130)
    }
    const onScroll = () => {
        if (glideWriting) return
        const before = pageY
        syncScroll(true)
        if (pageY !== before) scrollWay = Math.sign(pageY - before)
        restLater()
    }
    window.addEventListener("scroll", onScroll, { passive: true })

    const measurePage = () => {
        const heroBox = hero.getBoundingClientRect()
        const stageBox = world.layout ?? (stagePin === hero ? heroBox : stagePin.getBoundingClientRect())
        syncScroll(false)
        heroLeft = heroBox.left + pageX
        heroTop = heroBox.top + pageY
        heroHeight = heroBox.height
        stageHeight = stageBox.height
        runway = Math.max(0, heroHeight - stageHeight)
        drownedBand = drownedProbe ? drownedProbe.getBoundingClientRect().height : 0
        viewportHeight = window.innerHeight
        headerMaxOffset = headerEl ? Math.min(82, (headerEl.offsetHeight || 76) + 4) : 80
        cachedUwLayout = null
        cachedUwBand = -1
        cachedUwFrame = null
        zoom = stagePin.offsetWidth > 0 ? stageBox.width / stagePin.offsetWidth : 1
    }

    const getUnderwaterFrame = (layout: NonNullable<typeof world.layout>) => {
        if (!cachedUwFrame || cachedUwLayout !== layout || Math.abs(drownedBand - cachedUwBand) > 0.5) {
            cachedUwLayout = layout
            cachedUwBand = drownedBand
            cachedUwFrame = underwaterFrame(layout, drownedBand)
        }
        return cachedUwFrame
    }

    const pointer = { x: 0, y: 0, inside: false }
    let targetPx = 0
    let targetPy = 0

    let lean = 0
    let leaning = false
    let copiedAt = -1e9
    let chargeAt = -1e9
    const mainButton = hero.querySelector<HTMLElement>(".control.primary")
    // Released with the scene, so switching to Still and back leaves no listener holding an old scene
    const listening = new AbortController()
    const { signal } = listening
    for (const on of ["pointerenter", "focus"]) mainButton?.addEventListener(on, () => (leaning = true), { signal })
    for (const off of ["pointerleave", "blur"]) mainButton?.addEventListener(off, () => (leaning = false), { signal })
    window.addEventListener("fluxerly:copied", () => (copiedAt = sceneTime), { signal })
    const refreshUiTwin = () => world.repaintUi()
    window.addEventListener("fluxerly:pm", refreshUiTwin, { signal })
    waterlineEl?.addEventListener("change", refreshUiTwin, { signal })

    const nowSeconds = () => performance.now() / 1000

    const clearSoftwareTimer = () => {
        if (!softwareTimer) return
        window.clearTimeout(softwareTimer)
        softwareTimer = 0
    }

    const cancelDeferredWarm = () => {
        if (warmIdleId && window.cancelIdleCallback) window.cancelIdleCallback(warmIdleId)
        warmIdleId = 0
        if (warmTimeoutId) {
            window.clearTimeout(warmTimeoutId)
            warmTimeoutId = 0
        }
    }

    const cancelDeferredParts = () => {
        if (partsIdleId && window.cancelIdleCallback) window.cancelIdleCallback(partsIdleId)
        partsIdleId = 0
        if (partsTimeoutId) {
            window.clearTimeout(partsTimeoutId)
            partsTimeoutId = 0
        }
    }

    const warmUnderwaterNow = (force = false) => {
        if ((!force && world.software) || disposed || released || !world.layout || world.layout.stacked) return
        if (underwaterWarmed && world.underwaterReady) return
        underwaterWarmed = true
        cancelDeferredWarm()
        world.warmUnderwater()
    }

    const scheduleWarmUnderwater = () => {
        // Software WebGL compiles submerge shaders lazily only when the visitor dives, avoiding load-time stalls
        if (world.software || disposed || released || underwaterWarmed || !world.layout || world.layout.stacked) return
        cancelDeferredWarm()
        const run = () => {
            warmIdleId = 0
            warmTimeoutId = 0
            if (!disposed && !released && !underwaterWarmed && world.layout && !world.layout.stacked) {
                underwaterWarmed = true
                world.warmUnderwater()
            }
        }
        if (window.requestIdleCallback) warmIdleId = window.requestIdleCallback(run, { timeout: 2000 })
        else warmTimeoutId = window.setTimeout(run, 400)
    }

    const scheduleFrame = () => {
        if (released || (!running && activeTweens === 0)) return
        // Keep the 80ms software throttle active during immerse/glow tweens so software WebGL never pegs CPU while face loads
        if (world.software && !glideActive) {
            if (rafId || softwareTimer) return
            softwareTimer = window.setTimeout(() => {
                softwareTimer = 0
                if (!rafId && !released && (running || activeTweens > 0)) rafId = requestAnimationFrame(onFrame)
            }, softwareFrameInterval)
            return
        }
        clearSoftwareTimer()
        if (!rafId) rafId = requestAnimationFrame(onFrame)
    }

    const tweenTo = (key: TweenKey, to: number, duration: number, ease: Ease, onComplete: (() => void) | null = null) => {
        const slot = tweens[key]
        if (!slot.active) activeTweens++
        slot.active = true
        slot.start = nowSeconds()
        slot.from = state[key]
        slot.to = to
        slot.duration = duration
        slot.ease = ease
        slot.onComplete = onComplete
        scheduleFrame()
    }

    const stepTweens = (time: number) => {
        if (activeTweens === 0) return
        let opacityChanged = false
        for (let i = 0; i < tweenKeys.length; i++) {
            const key = tweenKeys[i]!
            const slot = tweens[key]
            if (!slot.active) continue
            const p = slot.duration > 0 ? Math.min(1, Math.max(0, (time - slot.start) / slot.duration)) : 1
            state[key] = slot.from + (slot.to - slot.from) * slot.ease(p)
            if (key === "opacity") opacityChanged = true
            if (p >= 1) {
                slot.active = false
                activeTweens--
                const done = slot.onComplete
                slot.onComplete = null
                done?.()
                if (released) return
            }
        }
        if (opacityChanged) canvas.style.opacity = state.opacity.toFixed(4)
    }

    const killAllTweens = () => {
        for (let i = 0; i < tweenKeys.length; i++) {
            const slot = tweens[tweenKeys[i]!]
            slot.active = false
            slot.onComplete = null
        }
        activeTweens = 0
    }

    const computeDip = (scrollTop: number, layout: NonNullable<typeof world.layout>) => {
        if (layout.stacked) return 0
        const land = landingY()
        const span = Math.max(120, land > heroTop + 80 ? land - heroTop : layout.height * 0.72)
        // Single-act smooth camera dip across the full dive 0 -> landY (zero u = 0.25 freeze cliff)
        return Math.min(1, Math.max(0, (scrollTop - heroTop) / span))
    }

    const computeConductorSink = (_layout: NonNullable<typeof world.layout>) => {
        // Keep the Conductor locked to its sky altitude so diving never pushes it downward before pulling up
        return 0
    }

    const tick = (time: number) => {
        const layout = world.layout
        if (!layout) return
        if (clockStart < 0) clockStart = time
        const t = time - clockStart
        const rawDt = lastTickTime >= 0 ? Math.min(0.25, Math.max(0, t - lastTickTime)) : 0
        const dt = Math.min(0.1, rawDt)
        lastTickTime = t
        sceneTime = t
        const glidingThisFrame = glideActive
        let glideFinishedThisFrame = false
        if (glideActive && !disposed && immersive && !layout.stacked) {
            const u = glideDuration > 0 ? Math.min(1, Math.max(0, (time - glideStart) / glideDuration)) : 1
            const u2 = u * u
            const u3 = u2 * u
            // C1 cubic Hermite spline: immediate soft launch from rest (zero dead-zone), lowest 1.5x peak speed
            // across the waterline, zero landing jolt and seamless velocity continuity on mid-glide reversals
            const h00 = 2 * u3 - 3 * u2 + 1
            const h10 = u3 - 2 * u2 + u
            const h01 = -2 * u3 + 3 * u2
            const m0 = glideFromVel * glideDuration
            glidePos = h00 * glideFrom + h10 * m0 + h01 * glideTarget
            glideVel = ((6 * u2 - 6 * u) * glideFrom + (3 * u2 - 4 * u + 1) * m0 + (-6 * u2 + 6 * u) * glideTarget) / Math.max(0.001, glideDuration)
            // Finish cleanly once within sub-pixel range instead of stair-stepping 1px/0px across the final frames
            const done = u >= 1 || (u > 0.78 && Math.abs(glidePos - glideTarget) < 0.5)
            const nextY = done ? Math.round(glideTarget) : glidePos
            glideWrittenY = nextY
            glideWriting = true
            window.scrollTo({ top: nextY, behavior: "instant" })
            glideWriting = false
            pageY = window.scrollY
            if (done) {
                glidePos = nextY
                glideFinishedThisFrame = true
                glideActive = false
                glideVel = 0
                glideFromVel = 0
                nativeScrollVel = 0
            }
        } else if (glideActive) {
            cancelGlide()
        }
        if (immersive && !disposed) {
            // Drive dip from smooth floating-point glidePos during active glides to eliminate 1px integer scroll stepping
            const dipScrollY = glidingThisFrame && !glideFinishedThisFrame ? glidePos : pageY
            const targetDip = computeDip(dipScrollY, layout)
            // Lock dip 1:1 to scrollY during the already-smooth Hermite glide so WebGL and DOM move in zero-lag sync
            if (glidingThisFrame || dt <= 0 || Math.abs(targetDip - state.dip) > 0.55) {
                state.dip = targetDip
            } else {
                state.dip += (targetDip - state.dip) * (1 - Math.exp(-dt * dipFollowRate))
            }
        }
        if (!disposed && dt > 0) {
            const parallaxStep = 1 - Math.exp(-dt * (pointer.inside ? parallaxFollowRate : parallaxReturnRate))
            state.px += (targetPx - state.px) * parallaxStep
            state.py += (targetPy - state.py) * parallaxStep
        }
        const motion = state.motion
        const immerse = state.immerse
        // Gate pointer parallax by immerse so moving the pointer during the WebGL fade-in never ghosts against static DOM layers
        const px = state.px * immerse
        const py = state.py * immerse
        const restHeight = layout.waterLine - layout.horizon
        const swayX = swayWide * Math.sin((tau * t) / swayWideSeconds) + swayShort * Math.sin((tau * t) / swayShortSeconds)
        const rise = swayRise * Math.sin((tau * t) / swayRiseSeconds)
        const figureX = figureWidth * Math.sin((tau * t) / figureSeconds) * immerse * motion
        const figureY = figureWidth * 0.5 * Math.sin((2 * tau * t) / figureSeconds) * immerse * motion
        const approach = state.dip
        const rawHeight = restHeight * (1 - py * parallaxY + rise * motion) * (1 - dipDrop * approach) - figureY * layout.width
        // Keep the camera strictly above the water surface (y = 0) at every pointer position and viewport width
        const height = Math.max(Math.max(8, restHeight * 0.14), rawHeight)
        const stageTop = stageViewportTop()
        const scrollForDive = glidingThisFrame && !glideFinishedThisFrame ? glidePos : pageY
        // Use committed pageY for stageExit so DOM/WebGL cancel integer scrollY quantization with zero +-0.5px jitter
        const stageExit = Math.max(0, pageY - heroTop - runway)
        const land = landingY()
        const landSpan = Math.max(1, land - heroTop)
        // During the fade to Still, the page already scrolls the conductor. Applying camera lift would undo that scroll.
        const canDive = !disposed && !layout.stacked && land > heroTop + 80
        const activeDive = canDive ? Math.min(1, Math.max(0, (scrollForDive - heroTop) / landSpan)) : 0
        const { landHorY } = getUnderwaterFrame(layout)
        // Symmetric linear horizon depth-parallax: smooth constant speed ratio both down and up (zero stall/lunge)
        let horizonScreenY = layout.horizon - stageExit
        let nextLift = 0
        if (canDive) {
            if (scrollForDive <= land) {
                horizonScreenY = layout.horizon - (layout.horizon - landHorY) * activeDive
                nextLift = layout.horizon - (stageExit + horizonScreenY)
            } else {
                const lockedLocalHor = stageHeight - (drownedBand - landHorY)
                nextLift = layout.horizon - lockedLocalHor
                horizonScreenY = stageTop + lockedLocalHor
            }
        }
        pose.time = t
        pose.bob = -bobPixels * 0.5 * (1 - Math.cos((tau * t) / bobSeconds)) * motion
        pose.breath = 1 + breathAmount * 0.5 * (1 - Math.cos((tau * t) / breathSeconds)) * motion
        pose.shiftX = (px * parallaxX + swayX * motion + figureX) * layout.width
        pose.shiftY = restHeight - height
        pose.lift = nextLift
        pose.dip = state.dip
        pose.dive = activeDive
        pose.horizonScreenY = horizonScreenY
        pose.scrollY = stageExit
        pose.heroTop = stageTop
        pose.drownedBand = drownedBand
        pose.gliding = glidingThisFrame && !glideFinishedThisFrame
        pose.sink = computeConductorSink(layout) + state.sinkHold
        pose.drift = motion
        lean += ((leaning ? 1 : 0) - lean) * (1 - Math.exp(-dt * leanRate))
        const copied = Math.exp(-(t - copiedAt) / 0.45)

        // Synchronized mouth ignition: computed before world.render so both the live face waves and the
        // water reflection's waves-glow texture light up on the exact same frame the ribbon light strikes
        const sent = Math.max(lastArrival(t), copiedAt)
        if (sent > chargeAt && t - sent < 0.25 && (sent === copiedAt || t - chargeAt > chargeTotal)) chargeAt = sent
        const charged = t - chargeAt
        const chargeRise = charged >= 0 ? 1 - (1 - Math.min(1, charged / chargeAttack)) ** 2 : 0
        const charge = charged >= 0 ? 1 - (1 - Math.min(1, charged / chargeFill)) ** 2.2 : 0
        const chargeOut = charged >= 0 ? 1 - smooth(chargeFill + chargeHold, chargeTotal, charged) : 0
        const mouthCharge = chargeRise * chargeOut

        const faceGlow = Math.max(state.glow, lean * 0.6 * motion, copied * 0.9 * motion)
        pose.glow = Math.max(faceGlow, mouthCharge * 0.95 * motion)
        const tilt = (swayDegrees * Math.sin((tau * t) / swayDegreesSeconds) + leanDegrees * px) * motion
        pose.tilt = (tilt * Math.PI) / 180
        pose.notice = immerse * motion
        pose.pointerX = pointer.inside ? pointer.x - heroLeft + pageX : -1e5
        pose.pointerY = pointer.inside ? pointer.y - stageTop : -1e5
        if (pressed.fresh) {
            pressed.fresh = false
            pose.touchX = pressed.x - heroLeft + pageX
            pose.touchY = pressed.y - stageTop
            pose.touchUnder = activeDive > 0.5
        }
        pose.touchFor = t - pressed.at

        if (!disposed && !layout.stacked && pose.dive > 0.001 && !world.underwaterReady) {
            warmUnderwaterNow(true)
        }
        // Keep real DOM copy, npm bar and Conductor live across Phase 1 dry air (dive < 0.195) with zero shift
        // or flattening, then hand off 1:1 (snellT = 0) right as the rising water surface reaches the horizon
        const submerged = !disposed && !layout.stacked && world.underwaterReady && pose.dive >= 0.195
        const faceOffscreen = submerged && pose.horizonScreenY < -8
        const settledUnderwater = submerged && pose.dive >= 0.999 && !pose.gliding

        // Render the living face right BEFORE world.render so its WebGL drawing buffer holds the exact current
        // frame (blinking, cursor gaze, wave ignition) for both the water reflection and underwater Snell's Window
        if (face && life && faceFrame && t >= faceFrom) {
            if (faceOffscreen) {
                syncFaceMoving(false)
            } else {
                syncFaceMoving(true)
                if (!settledUnderwater || t - lastFaceRenderAt >= 0.032 || t < lastFaceRenderAt) {
                    lastFaceRenderAt = t
                    const wake = smooth(0, faceWake, t - faceFrom) * motion
                    // Immersive: resting the pointer on a companion turns the conductor's eyes to it after a blink
                    if (immersive && pointer.inside && pose.dive < 0.22 && world.under.index >= 0) {
                        if (world.under.index !== dwellIndex) {
                            dwellIndex = world.under.index
                            dwellSince = t
                        } else if (dwellSince >= 0 && t - dwellSince > dwellSeconds) {
                            dwellSince = -1
                            glanceUntil = t + glanceSeconds
                            life.blink(t)
                            look(heroLeft - pageX + world.under.x, stageTop + world.under.y, glanceReach)
                        }
                    } else {
                        dwellIndex = -1
                    }
                    if (glanceUntil >= 0 && t > glanceUntil) {
                        glanceUntil = -1
                        watchPointer()
                    }
                    // Eye contact while the pointer moves or a glance holds. Otherwise it looks around by itself
                    const contact = pointer.inside && (t - pointerMoved < gazeRest || glanceUntil >= 0)
                    faceMood.time = t
                    faceMood.wake = wake
                    faceMood.gaze = contact ? gazeTarget : null
                    faceMood.attention = state.glow
                    faceMood.joy = copied
                    faceMood.breath = 0.5 * (1 - Math.cos((tau * t) / breathSeconds))
                    faceMood.charge = mouthCharge
                    const faceState = life.update(faceMood)
                    faceFrame.time = t
                    faceFrame.wake = wake
                    faceFrame.state = faceState
                    faceFrame.glow = faceGlow
                    faceFrame.charge = charge
                    faceFrame.chargeLevel = mouthCharge * wake
                    faceFrame.viewX = px
                    faceFrame.viewY = py
                    face.render(faceFrame)
                    if (!submerged) {
                        cap?.render(faceState.cap)
                        bow?.render(faceState.bow)
                    }
                }
            }
        }

        world.render(pose)

        if (conductorOwner !== owner) {
            if (glideFinishedThisFrame) finishGlide()
            return
        }
        // Skip DOM conductor transform writes while submerged (opacity 0), and restore on the exact frame it emerges
        if (!submerged) {
            // The camera follows the pointer, so the conductor drifts the other way; pose.sink carries the scroll-sink
            // offset on the exact same frame as WebGL's twin so compositor scroll-timeline lag can never double the bowtie
            const y = pose.bob - pose.shiftY - pose.lift + pose.sink
            conductor.style.transform = `translate3d(${(-pose.shiftX / zoom).toFixed(2)}px, ${(y / zoom).toFixed(2)}px, 0) rotate(${tilt.toFixed(3)}deg) scale(${pose.breath.toFixed(5)})`
        }

        // Keep .copy and [data-waterline] on one GPU layer across wide Motion so landing at y = 0 never drops
        // the compositor layer or triggers a Raster / subpixel font-AA snap
        const holdCopyLayer = glidingThisFrame && !glideFinishedThisFrame
        const nextCopyTransform =
            !layout.stacked && !disposed
                ? `translate3d(0, ${Math.abs(pose.lift) > 0.05 ? (-pose.lift / zoom).toFixed(2) : "0"}px, 0)`
                : ""
        setCopyTransform(nextCopyTransform)

        // Move the attached Hero header in lockstep with the scrolling Hero top on the exact same rAF
        if (headerEl && headerEl.hasAttribute("data-hero-attached")) {
            const headerScroll = holdCopyLayer ? glidePos : pageY
            const headerOffset = Math.min(headerMaxOffset, Math.max(0, (headerScroll - heroTop) / zoom))
            const nextHeaderTransform = `translate3d(0, ${(headerOffset > 0.005 ? -headerOffset : 0).toFixed(2)}px, 0)`
            if (nextHeaderTransform !== lastHeaderTransform) {
                lastHeaderTransform = nextHeaderTransform
                headerEl.style.transform = nextHeaderTransform
            }
        } else if (lastHeaderTransform !== "") {
            lastHeaderTransform = ""
        }

        if (submerged) {
            setCopyVisual("0", true)
            setWaterlineVisual("0", true)
        } else {
            setCopyVisual("", false)
            setWaterlineVisual("", false)
        }

        // Fade CSS .reflection via opacity alone (keeping visibility visible) so crossing dive = 0.185 never
        // re-rasterizes the #still-ripple SVG filter mid-motion
        if (waterlineReflection) {
            if (!disposed && !layout.stacked && world.underwaterReady && pose.dive > 0.001) {
                const reflFade = 1 - smooth(0.06, 0.185, pose.dive)
                setWaterlineReflection(reflFade > 0.005 ? (0.3 * reflFade).toFixed(4) : "0")
            } else {
                setWaterlineReflection("")
            }
        }

        const nextOpacity = submerged ? "0" : ""
        if (nextOpacity !== lastConductorOpacity) {
            conductor.style.opacity = nextOpacity
            lastConductorOpacity = nextOpacity
        }
        if (glideFinishedThisFrame) finishGlide()
    }

    const onFrame = () => {
        rafId = 0
        if (released) return
        if (needsRelayout && inView && !document.hidden && !disposed) applyRelayout()
        const time = nowSeconds()
        stepTweens(time)
        if (released) return
        if (running) tick(time)
        scheduleFrame()
    }

    // Visibility was read before DOM mutation so createHeroScene triggers no forced synchronous layout

    const syncFaceMoving = (active: boolean) => {
        const next = active && running && face !== null
        if (next === faceMoving) return
        faceMoving = next
        setHeroFaceMoving(owner, next)
    }

    const applyRelayout = () => {
        needsRelayout = false
        if (!loaded || released) return
        const prevStacked = world.layout?.stacked ?? false
        const resized = world.relayout()
        measurePage()
        face?.resize()
        if (!resized) return
        const nowStacked = world.layout?.stacked ?? false
        if (nowStacked) {
            underwaterWarmed = false
            resetSubmergedDom()
            pose.lift = 0
            pose.dive = 0
            pose.dip = 0
            state.dip = 0
        } else if (prevStacked && faceDone) {
            scheduleWarmUnderwater()
        }
        syncSteering()
    }

    const start = () => {
        if (running || !loaded || released || document.hidden || !inView) return
        running = true
        lastTickTime = -1
        const faceHidden = !disposed && !world.layout?.stacked && world.underwaterReady && pose.dive >= 0.195 && pose.horizonScreenY < -8
        syncFaceMoving(!faceHidden)
        scheduleFrame()
    }

    const stop = () => {
        if (!running) return
        running = false
        syncFaceMoving(false)
        clearSoftwareTimer()
        if (rafId && activeTweens === 0) {
            cancelAnimationFrame(rafId)
            rafId = 0
        }
    }

    const wakeInView = (syncScrollNow: boolean) => {
        const didRelayout = needsRelayout && loaded && !released && !disposed
        if (didRelayout) applyRelayout()
        world.setInView(true)
        syncSteering()
        if (partsDeferred && !partsStarted && inView && !glideActive) {
            partsDeferred = false
            scheduleParts()
        }
        if (syncScrollNow && immersive) onScroll()
        if (didRelayout && inView && !document.hidden && !disposed && !released) {
            tick(nowSeconds())
        }
        start()
    }

    const onVisibility = () => {
        if (document.hidden) {
            if (disposed) release()
            else stop()
        } else {
            if (inView && needsRelayout && loaded && !released && !disposed) {
                applyRelayout()
                tick(nowSeconds())
            }
            start()
        }
    }
    document.addEventListener("visibilitychange", onVisibility)
    const viewObserver = new IntersectionObserver(
        (entries) => {
            inView = entries[entries.length - 1]!.isIntersecting
            if (inView) {
                wakeInView(true)
            } else {
                world.setInView(false)
                cancelGlide()
                syncSteering()
                stop()
                // Only park DOM back to rest when scrolled to top; never un-hide copy while scrolled below Hero
                if (!disposed && conductorOwner === owner && pageY <= heroTop + 4 && Math.abs(pose.lift) > 1) {
                    conductor.style.transform = ""
                    setCopyTransform("")
                    setCopyVisual("", false)
                    setWaterlineVisual("", false)
                    setWaterlineReflection("")
                }
            }
        },
        { rootMargin: "64px 0px" },
    )
    viewObserver.observe(hero)

    const resizeObserver = new ResizeObserver(() => {
        if (!loaded || released || disposed) return
        needsRelayout = true
        // Defer WebGL relayout and render-target reallocation while scrolled off screen (e.g. fold/unfold at footer)
        if (!inView || document.hidden) {
            if (window.matchMedia(stackedQuery).matches) resetSubmergedDom()
            return
        }
        // When running, onFrame runs applyRelayout() immediately before tick() on the next rAF with zero blank flash.
        // Otherwise coalesce into one rAF so setSize() and render() still execute in the same frame
        if (!running && !resizeRaf) {
            resizeRaf = requestAnimationFrame(() => {
                resizeRaf = 0
                if (needsRelayout && inView && !document.hidden && !disposed && !released) {
                    applyRelayout()
                    tick(nowSeconds())
                }
            })
        }
    })
    resizeObserver.observe(hero)
    if (stagePin !== hero) resizeObserver.observe(stagePin)

    // Immersive only: pointer parallax, the waves highlight, the scroll dip and eye contact
    const followX = (to: number) => {
        targetPx = to
    }
    const followY = (to: number) => {
        targetPy = to
    }
    const followDip = (to: number) => {
        if (tweens.dip.active) {
            tweens.dip.active = false
            tweens.dip.onComplete = null
            activeTweens--
        }
        state.dip = to
    }
    // Where eye contact wants the eyes, each from -1 to 1. The face's own quick move carries them there
    const gazeTarget = { x: 0, y: 0 }
    let exploreHovered = false
    let exploreFocused = false
    let headHovered = false

    const updateGlow = () => {
        const on = exploreHovered || exploreFocused || headHovered
        tweenTo("glow", on ? 1 : 0, on ? 0.7 : 0.9, on ? power2Out : power2InOut)
    }

    const snellProgress = (dive: number) => {
        const lin = Math.min(1, Math.max(0, (dive - 0.195) / 0.805))
        return lin * 0.65 + lin * lin * (3 - 2 * lin) * 0.35
    }

    const conductorBoxScale = (layout: NonNullable<typeof world.layout>) => {
        if (layout.stacked || !world.underwaterReady || pose.dive < 0.195) return { invScaleX: 1, totalInvY: 1 }
        const snellT = snellProgress(pose.dive)
        const frame = getUnderwaterFrame(layout)
        const midAbove = Math.max(0, layout.horizon - (layout.conductor.top + layout.conductor.height * 0.5))
        const hNorm = Math.min(1, midAbove / Math.max(1, layout.horizon))
        const sX1 = frame.invScaleXBot1 / (1 + UW_PITCH_TILT * hNorm)
        return {
            invScaleX: 1 - (1 - sX1) * snellT,
            totalInvY: 1 - (1 - frame.invScaleY1) * snellT,
        }
    }

    // A point of the conductor box in viewport pixels, where the conductor is right now
    const conductorPoint = (u: number, v: number) => {
        const layout = world.layout!
        const box = layout.conductor
        if (!layout.stacked && world.underwaterReady && pose.dive >= 0.195) {
            // Exact closed-form forward projection matching submergeShader's single-act Snell mapping
            const snellT = snellProgress(pose.dive)
            const frame = getUnderwaterFrame(layout)
            const restX = box.left + box.width * u - pose.shiftX
            const restAboveHor = Math.max(0, layout.horizon - (box.top + box.height * v + pose.bob + pose.sink - pose.shiftY))
            const hNorm = Math.min(1, restAboveHor / Math.max(1, layout.horizon))
            const sY = 1 - (1 - frame.invScaleY1) * snellT
            const sX1 = frame.invScaleXBot1 / (1 + UW_PITCH_TILT * hNorm)
            const sX = 1 - (1 - sX1) * snellT
            const sxLocal = layout.width * 0.5 + (restX - layout.width * 0.5) * sX
            const xn = (sxLocal - layout.width * 0.5) / Math.max(1, layout.width * 0.5)
            const rimOffset = (frame.rimPx1 + UW_K_ARCH * frame.landHorY * xn * xn) * snellT
            pointScratch[0] = heroLeft - pageX + sxLocal
            pointScratch[1] = pose.horizonScreenY - restAboveHor * sY - rimOffset
        } else {
            pointScratch[0] = heroLeft - pageX + box.left + box.width * u - pose.shiftX
            pointScratch[1] = stageViewportTop() + box.top + box.height * v + pose.bob + pose.sink - pose.shiftY - pose.lift
        }
        return pointScratch
    }

    // Turns the eyes toward a point in viewport pixels, all the way once it is a head's width away
    const look = (x: number, y: number, reach: number) => {
        const box = world.layout!.conductor
        const [lookX, lookY] = conductorPoint(eyeX, eyeY)
        const dx = x - lookX
        const dy = y - lookY
        const distance = Math.hypot(dx, dy) || 1
        const pull = (Math.min(1, distance / box.width) * reach) / distance
        gazeTarget.x = Math.max(-1, Math.min(1, dx * pull))
        gazeTarget.y = Math.max(-1, Math.min(1, dy * pull))
    }

    const watchPointer = () => {
        const layout = world.layout
        if (!layout || !pointer.inside) {
            if (headHovered) {
                headHovered = false
                updateGlow()
            }
            return
        }
        const box = layout.conductor
        const { invScaleX, totalInvY } = conductorBoxScale(layout)
        const [headX, headY] = conductorPoint(0.5, 0.5)
        const hx = (pointer.x - headX) / (box.width * invScaleX * headRadiusX)
        const hy = (pointer.y - headY) / (box.height * totalInvY * headRadiusY)
        const over = hx * hx + hy * hy < 1
        if (over !== headHovered) {
            headHovered = over
            updateGlow()
        }
        // A glance at a companion holds the eyes until it ends
        if (glanceUntil < 0 || sceneTime > glanceUntil) look(pointer.x, pointer.y, 1)
    }

    const onPointerMove = (event: PointerEvent) => {
        if (!inView || event.pointerType === "touch") return
        followX((event.clientX / window.innerWidth) * 2 - 1)
        followY((event.clientY / window.innerHeight) * 2 - 1)
        pointer.x = event.clientX
        pointer.y = event.clientY
        pointer.inside = true
        pointerMoved = sceneTime
        watchPointer()
    }
    // A click on the water sends a wave out from there. What can be pressed itself keeps its press. A finger sends none: Phones and tablets
    // keep the one wave of the falling message, since several at once cost them their smooth picture
    const pressed = { x: 0, y: 0, at: -Infinity, fresh: false }
    const onWaterPress = (event: PointerEvent) => {
        const target = event.target instanceof Element ? event.target : null
        if (!inView || event.pointerType === "touch" || event.button !== 0 || !target?.closest("[data-hero]") || target.closest("a, button, input, [role=button]")) return
        pressed.x = event.clientX
        pressed.y = event.clientY
        pressed.at = sceneTime
        pressed.fresh = true
    }
    const onPointerLeave = () => {
        followX(0)
        followY(0)
        pointer.inside = false
        glanceUntil = -1
        watchPointer()
    }
    const canSteer = () =>
        (inView || glideActive) &&
        Boolean(world.layout && !world.layout.stacked) &&
        supportsScrollTimeline &&
        immersive &&
        !disposed &&
        !released &&
        landingY() > heroTop + 80
    // One scroll leads from the Hero to Your First Reply or back, never halfway. Returns false where the browser scrolls by itself
    const steer = (deltaY: number): boolean => {
        const land = landingY()
        const y = window.scrollY
        pageY = y

        const now = nowSeconds()
        if (glideActive) {
            if (deltaY > 0) {
                if (glidePos >= land - 8) {
                    cancelGlide()
                    return false
                }
                if (glideTarget < land) {
                    startGlideTo(land, now, true, undefined, deltaY)
                } else if (
                    (now - glideStartedAt > 0.26 || glidePos > heroTop + (land - heroTop) * 0.55) &&
                    now - lastDownExtendAt > 0.26 &&
                    Math.abs(deltaY) >= 40
                ) {
                    // Require a distinct extra wheel notch (260ms cooldown) before extending past land so
                    // continuous trackpad inertia settles naturally on Your First Reply
                    lastDownExtendAt = now
                    const maxScroll = Math.max(land, document.documentElement.scrollHeight - viewportHeight)
                    const extended = Math.min(maxScroll, glideTarget + deltaY)
                    startGlideTo(extended, now, false, Math.max(0.45, Math.min(0.85, Math.abs(extended - glidePos) / 1100)), deltaY)
                }
            } else if (glidePos <= land + 8) {
                if (glideTarget !== heroTop) {
                    startGlideTo(heroTop, now, true, undefined, deltaY)
                } else if (now - lastUpBoostAt > 0.28 && Math.abs(deltaY) >= 40) {
                    // Only a distinct extra wheel notch briskens the climb (280ms cooldown); trackpad inertia
                    // streams are absorbed smoothly without resetting or whip-snapping the Hermite spline
                    const remaining = glideStart + glideDuration - now
                    if (remaining > 0.36) {
                        lastUpBoostAt = now
                        startGlideTo(heroTop, now, false, Math.max(0.32, remaining * 0.85), deltaY)
                    }
                }
            } else {
                cancelGlide()
                return false
            }
            return true
        }

        if (deltaY > 0 && y >= heroTop - 2 && y < land - 8) {
            warmUnderwaterNow(true)
            startGlideTo(land, now, true, undefined, deltaY)
            return true
        }
        if (deltaY < 0 && y > heroTop + 4) {
            // Let readers scrolling up from deeper sections pause naturally at Your First Reply instead of
            // catapulting to 0; suppress resurface while actively arriving from below with upward momentum
            const arrivingFromBelow =
                nativeScrollVel < -80 && (now - lastScrollTime <= 0.18 || now - lastBelowLandAt <= 0.28)
            if (arrivingFromBelow && y >= land - 140) return false
            if (y < land - 8 || (y <= land + 8 && !arrivingFromBelow)) {
                startGlideTo(heroTop, now, true, undefined, deltaY)
                return true
            }
        }
        return false
    }

    const onWheel = (event: WheelEvent) => {
        byFinger = false
        if (event.ctrlKey || event.defaultPrevented || !canSteer()) return
        const unit = event.deltaMode === 1 ? 36 : event.deltaMode === 2 ? viewportHeight : 1
        const deltaY = event.deltaY * unit
        if (Math.abs(deltaY) < 1 || Math.abs(event.deltaX * unit) > Math.abs(deltaY)) return
        if (steer(deltaY)) event.preventDefault()
    }

    // A finger steers the Hero like the wheel. The first move of a swipe decides, since a scroll the browser started cannot be taken back
    const swipe = { x: 0, y: 0, way: 0, taken: false, free: false }
    const scrollsItself = (target: EventTarget | null) => {
        for (let el = target instanceof Element ? target : null; el && el !== document.body; el = el.parentElement)
            if (el.scrollHeight > el.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(el).overflowY)) return true
        return false
    }
    const onTouchStart = (event: TouchEvent) => {
        byFinger = true
        touching = true
        window.clearTimeout(restTimer)
        const touch = event.touches[0]!
        swipe.x = touch.clientX
        swipe.y = touch.clientY
        swipe.way = 0
        swipe.taken = false
        swipe.free = event.touches.length > 1 || (window.visualViewport?.scale ?? 1) > 1.01
        if (swipe.free) cancelGlide()
    }
    const onTouchMove = (event: TouchEvent) => {
        if (event.touches.length > 1) swipe.free = true
        if (swipe.free) return
        const touch = event.touches[0]!
        if (!swipe.way) {
            const moveX = swipe.x - touch.clientX
            const moveY = swipe.y - touch.clientY
            if (Math.max(Math.abs(moveX), Math.abs(moveY)) < 3) return
            swipe.way = Math.sign(moveY)
            swipe.taken =
                event.cancelable &&
                Math.abs(moveY) > Math.abs(moveX) &&
                canSteer() &&
                !scrollsItself(event.target) &&
                steer(swipe.way * viewportHeight * 0.4)
            swipe.free = !swipe.taken
            swipe.y = touch.clientY
        } else if ((swipe.y - touch.clientY) * swipe.way > 0) {
            swipe.y = touch.clientY
        } else if (Math.abs(swipe.y - touch.clientY) > 36 && canSteer()) {
            // The same finger turned back
            swipe.way = -swipe.way
            swipe.y = touch.clientY
            steer(swipe.way * viewportHeight * 0.4)
        }
        if (swipe.taken && event.cancelable) event.preventDefault()
    }
    const onTouchEnd = (event: TouchEvent) => {
        touching = event.touches.length > 0
        restLater()
    }
    const onPress = (event: PointerEvent) => {
        if (event.pointerType === "touch") return
        byFinger = false
        cancelGlide()
    }

    const onGlideKey = (event: KeyboardEvent) => {
        if (glideActive && scrollKeys.has(event.key)) cancelGlide()
    }

    const onExploreEnter = () => {
        exploreHovered = true
        updateGlow()
    }
    const onExploreLeave = () => {
        exploreHovered = false
        updateGlow()
    }
    const onExploreFocus = () => {
        exploreFocused = true
        updateGlow()
    }
    const onExploreBlur = () => {
        exploreFocused = false
        updateGlow()
    }

    const immersiveListeners: [EventTarget | null, string, EventListener][] = [
        [window, "pointermove", onPointerMove as EventListener],
        [window, "touchstart", onTouchStart as EventListener],
        [window, "touchend", onTouchEnd as EventListener],
        [window, "touchcancel", onTouchEnd as EventListener],
        [window, "pointerdown", onPress as EventListener],
        [window, "pointerdown", onWaterPress as EventListener],
        [window, "keydown", onGlideKey as EventListener],
        [document.documentElement, "pointerleave", onPointerLeave],
        [explore, "pointerenter", onExploreEnter],
        [explore, "pointerleave", onExploreLeave],
        [explore, "focus", onExploreFocus],
        [explore, "blur", onExploreBlur],
    ]

    let immersive = false
    let steering = false
    // Attach the non-passive wheel and touch listeners only while the wide Hero is near the viewport or gliding, so
    // scrolling anywhere down in Night or the footer stays on the compositor thread without main-thread hit-tests
    const syncSteering = () => {
        const want =
            immersive &&
            !disposed &&
            !released &&
            supportsScrollTimeline &&
            Boolean(world.layout && !world.layout.stacked) &&
            (inView || glideActive)
        if (want === steering) return
        steering = want
        if (want) {
            window.addEventListener("wheel", onWheel, { passive: false })
            window.addEventListener("touchmove", onTouchMove, { passive: false })
        } else {
            window.removeEventListener("wheel", onWheel)
            window.removeEventListener("touchmove", onTouchMove)
        }
    }

    const setImmersive = (on: boolean) => {
        if (on === immersive) return
        immersive = on
        for (const [target, type, listener] of immersiveListeners) {
            if (on) target?.addEventListener(type, listener, { passive: true })
            else target?.removeEventListener(type, listener)
        }
        if (!on) cancelGlide()
        syncSteering()
        tweenTo("immerse", on ? 1 : 0, 1.2, power2InOut)
        if (!on) {
            exploreHovered = false
            exploreFocused = false
            dwellIndex = -1
            onPointerLeave()
            // Preserve scrolled dip while dispose(false) eases it smoothly to 0 over 0.5s on Motion -> Still
            if (!disposed) followDip(0)
            updateGlow()
        } else {
            onScroll()
            if (explore) {
                exploreHovered = explore.matches(":hover")
                exploreFocused = explore.matches(":focus-visible")
                if (exploreHovered || exploreFocused) updateGlow()
            }
        }
    }

    const clearSettle = () => {
        if (settleTimer) {
            window.clearTimeout(settleTimer)
            settleTimer = 0
        }
        canvas.removeEventListener("transitionend", onSettleEnd)
    }

    const finishSettle = () => {
        if (settleDone) return
        settleDone = true
        clearSettle()
        canvas.style.transition = ""
        if (disposed || released) return
        state.opacity = 1
        canvas.style.opacity = "1"
        if (conductorOwner === owner) hero.dataset.sceneSettled = ""
        const frame = slot.querySelector<HTMLCanvasElement>("canvas[data-scene-frame]")
        if (frame) hideFrame(frame)
    }

    const onSettleEnd = (event: TransitionEvent) => {
        if (event.target === canvas && event.propertyName === "opacity") finishSettle()
    }

    const release = () => {
        if (released) return
        released = true
        disposed = true
        clearSettle()
        settleDone = true
        canvas.style.transition = ""
        killAllTweens()
        stop()
        clearSoftwareTimer()
        cancelDeferredWarm()
        cancelDeferredParts()
        if (rafId) {
            cancelAnimationFrame(rafId)
            rafId = 0
        }
        if (resizeRaf) {
            cancelAnimationFrame(resizeRaf)
            resizeRaf = 0
        }
        cancelGlide()
        setImmersive(false)
        syncSteering()
        killAllTweens()
        document.removeEventListener("visibilitychange", onVisibility)
        viewObserver.disconnect()
        resizeObserver.disconnect()
        window.removeEventListener("scroll", onScroll)
        window.clearTimeout(restTimer)
        canvas.removeEventListener("webglcontextlost", onContextLost)
        listening.abort()
        if (conductorOwner === owner) {
            delete hero.dataset.sceneSettled
            conductor.style.transform = ""
            conductor.style.opacity = ""
            conductor.style.willChange = ""
            lastConductorOpacity = ""
            setCopyTransform("")
            setCopyVisual("", false)
            setWaterlineVisual("", false)
            if (waterlineReflection) {
                waterlineReflection.style.opacity = ""
                lastReflectionOpacity = ""
            }
            conductorOwner = null
        }
        world.release()
        signalSkyReady()
        const activeFace = face
        const activeCap = cap
        const activeBow = bow
        face = null
        cap = null
        bow = null
        activeFace?.release()
        if (pendingFace && pendingFace !== activeFace) pendingFace.release()
        pendingFace = null
        activeCap?.release()
        if (pendingCap && pendingCap !== activeCap) pendingCap.release()
        pendingCap = null
        activeBow?.release()
        if (pendingBow && pendingBow !== activeBow) pendingBow.release()
        pendingBow = null
    }

    // If the GPU drops the context, fall back to the CSS sky underneath. A kept frame may be stale
    const onContextLost = () => {
        if (hero.dataset.scene === "live" && conductorOwner === owner) {
            delete hero.dataset.scene
            delete hero.dataset.sceneSettled
            const frame = stillFrame(hero)
            if (frame) hideFrame(frame)
        }
        release()
    }
    canvas.addEventListener("webglcontextlost", onContextLost)

    let faceStarted = false
    let faceDone = false
    let partsStarted = false
    let partsDeferred = false

    const finishStage2 = () => {
        faceDone = true
        scheduleWarmUnderwater()
        scheduleParts()
    }

    const startParts = () => {
        if (partsStarted || disposed || released || conductorOwner !== owner) return
        if (glideActive || !inView) {
            partsDeferred = true
            return
        }
        partsDeferred = false
        partsStarted = true
        cancelDeferredParts()
        world.loadParts().catch((reason) => {
            if (!disposed && !released) console.warn("The sky's icons stay whole:", reason)
        })
    }

    const scheduleParts = () => {
        if (partsStarted || disposed || released || conductorOwner !== owner) return
        cancelDeferredParts()
        if (window.requestIdleCallback) partsIdleId = window.requestIdleCallback(startParts, { timeout: 600 })
        else partsTimeoutId = window.setTimeout(startParts, 100)
    }

    type FaceModules = [typeof import("./face"), typeof import("./face-life"), typeof import("./cap"), typeof import("./bow")]

    const mascotEl = conductor.querySelector<HTMLImageElement>("[data-mascot]")

    // Stage 2: Mount the living face immediately once its textures upload (after Sky Frame 1 renders),
    // and let cap and bow attach independently without blocking it
    const startFace = (prefetched?: Promise<FaceModules> | null) => {
        if (faceStarted || released) return
        faceStarted = true
        if (!faceSlot) {
            finishStage2()
            return
        }
        const modules = prefetched ?? Promise.all([import("./face"), import("./face-life"), import("./cap"), import("./bow")])
        void modules
            .then(([{ createFace }, { createFaceLife }, { createCap }, { createBow }]) => {
                if (disposed || released || conductorOwner !== owner) return
                let boundFace: Face | null = null
                let boundCap: Cap | null = null
                let boundBow: Bow | null = null
                let faceFailed = false
                const handleFaceLost = () => {
                    faceFailed = true
                    if (pendingFace === boundFace) pendingFace = null
                    if (face === boundFace) {
                        face = null
                        life = null
                        faceFrame = null
                        world.setFace(null)
                        syncFaceMoving(false)
                    }
                    if (pendingCap === boundCap) pendingCap = null
                    if (pendingBow === boundBow) pendingBow = null
                    if (cap === boundCap) cap = null
                    if (bow === boundBow) bow = null
                    boundCap?.release()
                    boundBow?.release()
                }
                const made = createFace(faceSlot, world.software, handleFaceLost)
                if (!made) {
                    finishStage2()
                    return
                }
                const madeLife = createFaceLife(seededRandom(4817), quietAt)
                const madeCap = createCap(conductor)
                const madeBow = mascotEl ? createBow(conductor, mascotEl) : null
                boundFace = made
                boundCap = madeCap
                boundBow = madeBow
                pendingFace = made
                pendingCap = madeCap
                pendingBow = madeBow

                void madeCap.load(skyReady).then(
                    () => {
                        if (disposed || released || conductorOwner !== owner || faceFailed) {
                            if (pendingCap === madeCap) pendingCap = null
                            madeCap.release()
                            return
                        }
                        if (pendingCap === madeCap) pendingCap = null
                        cap = madeCap
                        if (faceFrame) madeCap.render(faceFrame.state.cap)
                    },
                    (reason) => {
                        if (!disposed && !released && !faceFailed) console.warn("The conductor's cap stays as painted:", reason)
                        if (pendingCap === madeCap) pendingCap = null
                        madeCap.release()
                    },
                )

                if (madeBow) {
                    void madeBow.load(skyReady).then(
                        () => {
                            if (disposed || released || conductorOwner !== owner || faceFailed) {
                                if (pendingBow === madeBow) pendingBow = null
                                madeBow.release()
                                return
                            }
                            if (pendingBow === madeBow) pendingBow = null
                            bow = madeBow
                            if (faceFrame) madeBow.render(faceFrame.state.bow)
                        },
                        (reason) => {
                            if (!disposed && !released && !faceFailed) console.warn("The conductor's bow tie stays as painted:", reason)
                            if (pendingBow === madeBow) pendingBow = null
                            madeBow.release()
                        },
                    )
                }

                return made.load(skyReady).then(
                    () => {
                        if (disposed || released || conductorOwner !== owner || faceFailed) {
                            if (pendingFace === made) pendingFace = null
                            made.release()
                            return
                        }
                        pendingFace = null
                        faceSlot.append(made.canvas)
                        life = madeLife
                        faceFrame = { time: 0, wake: 0, state: madeLife.update(faceMood), glow: 0, charge: 0, chargeLevel: 0, viewX: 0, viewY: 0 }
                        face = made
                        world.setFace(made.canvas)
                        syncFaceMoving(!(!disposed && !world.layout?.stacked && world.underwaterReady && pose.dive >= 0.195 && pose.horizonScreenY < -8))
                        faceFrom = sceneTime
                        // Render Frame 1 at rest (painted glass) synchronously before revealing so there is zero blank flash
                        if (inView && !document.hidden) tick(nowSeconds())
                        else made.render(faceFrame)
                        made.canvas.dataset.on = ""
                        // Stage 3: Warm underwater shaders and load multi-part companion sprites only after the living face has mounted
                        finishStage2()
                    },
                    (reason) => {
                        faceFailed = true
                        if (!disposed && !released) console.warn("The conductor's face stays as painted:", reason)
                        if (pendingFace === made) pendingFace = null
                        if (pendingCap === madeCap) pendingCap = null
                        if (pendingBow === madeBow) pendingBow = null
                        if (cap === madeCap) cap = null
                        if (bow === madeBow) bow = null
                        made.release()
                        madeCap.release()
                        madeBow?.release()
                        finishStage2()
                    },
                )
            })
            .catch((reason) => {
                if (!disposed && !released) console.warn("The conductor's face stays as painted:", reason)
                finishStage2()
            })
    }

    // Parallel Stage-2 network prefetch while world.load() runs (mascotHere has already resolved in Motion mode):
    // downloads the face runtime chunk, pack.bin, cap and bow assets in parallel while keeping WebGL2 context creation,
    // shader compilation and DOM mounting strictly gated after Sky Frame 1 renders
    let prefetchedFaceModules: Promise<FaceModules> | null = null
    if (faceSlot) {
        prefetchedFaceModules = Promise.all([import("./face"), import("./face-life"), import("./cap"), import("./bow")])
        void prefetchedFaceModules.then(
            ([{ prefetchFacePack }, , , { prefetchCapAndBow }]) => {
                if (disposed || released || conductorOwner !== owner) return
                void prefetchFacePack()
                prefetchCapAndBow(mascotEl)
            },
            () => {},
        )
    }

    world
        .load()
        .then(() => {
            if (disposed || !world.relayout()) {
                release()
                return
            }
            loaded = true
            needsRelayout = false
            measurePage()
            setImmersive(true)
            world.setInView(inView)
            tick(nowSeconds())
            start()
            hero.dataset.scene = "live"
            window.dispatchEvent(new Event("fluxerly:hero-ready"))
            // Warm underwater immediately if the page loaded already scrolled past the top of the Hero
            if (pageY > heroTop + 12) warmUnderwaterNow(true)
            // Sky Frame 1 has already rendered: release Stage-2 GPU compile and mount without an extra rAF delay on hardware GPUs
            signalSkyReady()
            if (world.software) window.setTimeout(() => startFace(prefetchedFaceModules), 0)
            else startFace(prefetchedFaceModules)
            // Compositor-driven 260ms fade-in so software WebGL throttling never stutters the reveal,
            // marking data-scene-settled once opacity reaches 1 so .stage-pin::after never disappears early
            canvas.style.transition = "opacity 260ms ease-out"
            canvas.addEventListener("transitionend", onSettleEnd)
            canvas.style.opacity = "1"
            state.opacity = 1
            settleTimer = window.setTimeout(finishSettle, 280)
        })
        .catch(() => {
            release()
        })

    return {
        dispose(immediate = false) {
            if (disposed) {
                if (immediate && !released) release()
                return
            }
            disposed = true
            signalSkyReady()
            cancelDeferredWarm()
            cancelDeferredParts()
            world.cancelWarm()
            if (!settleDone) {
                const currentOpacity = Number.parseFloat(getComputedStyle(canvas).opacity)
                clearSettle()
                settleDone = true
                canvas.style.transition = ""
                state.opacity = Number.isFinite(currentOpacity) ? currentOpacity : 1
                canvas.style.opacity = state.opacity.toFixed(4)
            }
            if (pendingFace && pendingFace !== face) {
                pendingFace.release()
                pendingFace = null
            }
            if (pendingCap && pendingCap !== cap) {
                pendingCap.release()
                pendingCap = null
            }
            if (pendingBow && pendingBow !== bow) {
                pendingBow.release()
                pendingBow = null
            }
            const heldSink = world.layout ? computeConductorSink(world.layout) : 0
            world.setFace(null)
            cancelGlide()
            setImmersive(false)
            if (conductorOwner === owner) {
                delete hero.dataset.scene
                delete hero.dataset.sceneSettled
            }
            if (!loaded) {
                // Still loading. The load handler releases everything
                if (immediate) release()
                return
            }
            // Leave the rest frame under the canvas for Still, then put the live frame back (skip if resized off screen
            // or if a matching Still frame is already cached)
            const frame = stillFrame(hero)
            if (frame && world.layout && !needsRelayout) {
                if (frame.dataset.key !== currentFrameKey(hero)) {
                    world.render(restPose)
                    world.capture(frame)
                    world.render(pose)
                }
                showFrame(frame, true)
                if (conductorOwner === owner) hero.dataset.scene = "frame"
            }
            // When scrolled into or past the underwater dive, release immediately so Still's layout switches
            // cleanly without flashing un-dived Hero copy and Conductor on top of Your First Reply for 500ms
            if (immediate || document.hidden || !inView || pose.dive > 0.001 || pageY > heroTop + 80) {
                release()
                return
            }
            // Capture the scroll-sink offset before html[data-still] clears CSS hero-conductor-sink so the
            // Conductor glides smoothly back to rest without jumping, and unmask immediately for the rest frame
            state.sinkHold = heldSink
            if (conductorOwner === owner) {
                if (lastConductorOpacity !== "") {
                    conductor.style.opacity = ""
                    lastConductorOpacity = ""
                }
                const holdY = pose.bob - pose.shiftY - pose.lift + state.sinkHold
                const tilt = (swayDegrees * Math.sin((tau * sceneTime) / swayDegreesSeconds) + leanDegrees * state.px * state.immerse) * state.motion
                conductor.style.transform = `translate3d(${(-pose.shiftX / zoom).toFixed(2)}px, ${(holdY / zoom).toFixed(2)}px, 0) rotate(${tilt.toFixed(3)}deg) scale(${pose.breath.toFixed(5)})`
            }
            // Settle the conductor and the companions back to rest while the canvas fades out over the frame
            tweenTo("motion", 0, 0.5, power2Out)
            tweenTo("immerse", 0, 0.5, power2Out)
            tweenTo("glow", 0, 0.5, power2Out)
            tweenTo("px", 0, 0.5, power2Out)
            tweenTo("py", 0, 0.5, power2Out)
            tweenTo("dip", 0, 0.5, power2Out)
            tweenTo("sinkHold", 0, 0.5, power2Out)
            tweenTo("opacity", 0, 0.5, power2Out, release)
        },
    }
}
