// The live hero sky for Immersive. It drives the shared world with native requestAnimationFrame
// easing, which the Still frame draws as well so both states show the same sky, and the conductor's
// living face, cap and bow tie, see face.ts, cap.ts, bow.ts and face-life.ts.

import { seededRandom } from "../lib/stars"
import { createBow, type Bow } from "./bow"
import { createCap, type Cap } from "./cap"
import { createFace, type Face, type FaceFrame } from "./face"
import { createFaceLife, type FaceMood } from "./face-life"
import { setHeroFaceMoving } from "./face-turn"
import { lastArrival, quietAt } from "./rhythm"
import { createWorld, horizonViewportShare, restPose, type Pose } from "./world"
import { hideFrame, showFrame, stillFrame } from "./still-frame"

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
const dipDrop = 0.84
// Smooth C1 cubic Hermite glide: deliberate downward dive (0.96-1.16s) and brisk, crisp upward
// resurface (0.56-0.72s) with velocity-matched re-blending on reversals or momentum handoff
const downMinDuration = 0.96
const downMaxDuration = 1.16
const downPixelsPerSecond = 860
const upMinDuration = 0.56
const upMaxDuration = 0.72
const upPixelsPerSecond = 1480
const dipFollowRate = 24
const diveFollowRate = 24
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

export function createHeroScene(hero: HTMLElement): HeroScene | null {
    const stagePin = hero.querySelector<HTMLElement>("[data-stage-pin]") ?? hero
    const drownedProbe = hero.querySelector<HTMLElement>("[data-drowned-band]")
    const slot = hero.querySelector<HTMLElement>("[data-scene-slot]")
    const conductor = hero.querySelector<HTMLElement>("[data-conductor]")
    const copyEl = hero.querySelector<HTMLElement>(".stage > .copy")
    const copyControls = copyEl ? [...copyEl.querySelectorAll<HTMLElement>("a, button")] : []
    const waterlineEl = hero.querySelector<HTMLElement>("[data-waterline]")
    const headerEl = document.querySelector<HTMLElement>("[data-site-header]")
    const faceSlot = hero.querySelector<HTMLElement>("[data-face-slot]")
    const explore = hero.querySelector<HTMLElement>("[data-explore]")
    if (!slot || !conductor) return null

    const supportsScrollTimeline = typeof CSS !== "undefined" && CSS.supports("animation-timeline", "scroll()")
    const world = createWorld(hero)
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
    const life = createFaceLife(seededRandom(4817), quietAt)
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
    const faceFrame: FaceFrame = { time: 0, wake: 0, state: life.update(faceMood), glow: 0, charge: 0, chargeLevel: 0, viewX: 0, viewY: 0 }
    const pointScratch: [number, number] = [0, 0]

    // Scene time starts at zero on the first frame, so that frame is the Still frame
    let clockStart = -1
    let lastTickTime = -1
    let sceneTime = 0
    let loaded = false
    let running = false
    let rafId = 0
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
    let zoom = 1
    let lastConductorOpacity = ""
    let lastCopyTransform = ""
    let lastCopyOpacity = ""
    let lastCopyHidden = false
    let lastWaterlineOpacity = ""
    let lastWaterlineHidden = false
    let lastHeaderTransform = ""
    let glideActive = false
    let glidePos = 0
    let glideVel = 0
    let glideFrom = 0
    let glideFromVel = 0
    let glideTarget = 0
    let glideStart = 0
    let glideDuration = 1.05
    let glideStartedAt = 0
    let glideWriting = false
    let glideWrittenY = 0
    let lastScrollTime = -1
    let lastScrollY = window.scrollY
    let nativeScrollVel = 0
    let smoothDiveView = 1
    let diveViewReady = false

    const cancelGlide = () => {
        const wasActive = glideActive
        glideActive = false
        glideVel = 0
        glideFromVel = 0
        if (wasActive) {
            delete document.documentElement.dataset.heroGliding
            if (lastHeaderTransform !== "") {
                lastHeaderTransform = ""
                if (headerEl) headerEl.style.transform = ""
            }
            window.dispatchEvent(new Event("fluxerly:hero-glide"))
        }
    }

    const startGlideTo = (nextTarget: number, now: number, resetGesture: boolean, overrideDuration?: number) => {
        const currentY = glideActive ? glidePos : window.scrollY
        const freshNativeVel = !glideActive && now - lastScrollTime < 0.09 ? nativeScrollVel : 0
        const currentV = glideActive ? glideVel : freshNativeVel
        const dist = Math.abs(nextTarget - currentY)
        const goingDown = nextTarget > currentY
        glideActive = true
        document.documentElement.dataset.heroGliding = goingDown ? "down" : "up"
        window.dispatchEvent(new Event("fluxerly:hero-glide"))
        glidePos = currentY
        glideFrom = currentY
        glideTarget = nextTarget
        glideStart = now
        const baseDuration = goingDown
            ? Math.max(downMinDuration, Math.min(downMaxDuration, dist / downPixelsPerSecond))
            : Math.max(upMinDuration, Math.min(upMaxDuration, dist / upPixelsPerSecond))
        glideDuration = overrideDuration !== undefined ? Math.min(baseDuration, overrideDuration) : baseDuration
        // Clamp initial tangent well below 3 * dist / T so cubic Hermite stays strictly monotone with zero overshoot
        const maxInitVel = Math.max(240, (dist / Math.max(0.2, glideDuration)) * 1.8)
        glideFromVel = Math.max(-maxInitVel, Math.min(maxInitVel, currentV))
        if (resetGesture) glideStartedAt = now
        // Halt any in-flight native browser wheel smooth-scroll so compositor momentum never fights the glide
        glideWrittenY = currentY
        glideWriting = true
        window.scrollTo({ top: currentY, behavior: "instant" })
        glideWriting = false
        pageY = window.scrollY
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
                control.style.visibility = hidden ? "hidden" : ""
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
            if (waterlineEl) {
                waterlineEl.style.visibility = hidden ? "hidden" : ""
                waterlineEl.style.pointerEvents = hidden ? "none" : ""
            }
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
    const onPageScroll = () => {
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
        }
        const cancelSlack = Math.max(72, Math.abs(glideVel) * 0.12)
        if (glideActive && !glideWriting && now - glideStart > 0.12 && Math.abs(pageY - glideWrittenY) > cancelSlack) {
            cancelGlide()
        }
        if (!glideActive && !disposed && !released && conductorOwner === owner && pageY <= heroTop + 4 && pose.lift > 1) {
            state.dip = 0
            smoothDiveView = 1
            pose.lift = 0
            conductor.style.transform = ""
            setCopyTransform("")
            setCopyVisual("", false)
            setWaterlineVisual("", false)
            if (lastConductorOpacity !== "") {
                conductor.style.opacity = ""
                lastConductorOpacity = ""
            }
        }
    }
    window.addEventListener("scroll", onPageScroll, { passive: true })

    const measurePage = () => {
        const heroBox = hero.getBoundingClientRect()
        const stageBox = stagePin.getBoundingClientRect()
        onPageScroll()
        heroLeft = heroBox.left + pageX
        heroTop = heroBox.top + pageY
        heroHeight = heroBox.height
        stageHeight = stageBox.height
        runway = Math.max(0, heroHeight - stageHeight)
        drownedBand = drownedProbe ? drownedProbe.getBoundingClientRect().height : 0
        viewportHeight = window.innerHeight
        zoom = stagePin.offsetWidth > 0 ? stageBox.width / stagePin.offsetWidth : 1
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

    const nowSeconds = () => performance.now() / 1000

    const scheduleFrame = () => {
        if (!rafId && !released && (running || activeTweens > 0)) rafId = requestAnimationFrame(onFrame)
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
        const span = Math.max(220, (land > heroTop + 80 ? land - heroTop : layout.height * 0.72) * 0.82)
        const raw = Math.min(1, Math.max(0, (scrollTop - heroTop) / span))
        // C2 smootherstep eliminates any velocity corner when dip settles at 1
        return raw * raw * raw * (raw * (raw * 6 - 15) + 10)
    }

    const computeConductorSink = (layout: NonNullable<typeof world.layout>) => {
        if (!supportsScrollTimeline || layout.stacked || !immersive) return 0
        return 0.036 * Math.max(1, viewportHeight) * state.dip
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
            const done = u >= 1 || (u > 0.72 && Math.abs(glidePos - glideTarget) < 0.75)
            const nextY = done ? Math.round(glideTarget) : glidePos
            glideWrittenY = nextY
            glideWriting = true
            window.scrollTo({ top: nextY, behavior: "instant" })
            glideWriting = false
            pageY = window.scrollY
            if (done) {
                glidePos = nextY
                glideFinishedThisFrame = true
                cancelGlide()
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
        const restHeight = layout.waterLine - layout.horizon
        const swayX = swayWide * Math.sin((tau * t) / swayWideSeconds) + swayShort * Math.sin((tau * t) / swayShortSeconds)
        const rise = swayRise * Math.sin((tau * t) / swayRiseSeconds)
        const figureX = figureWidth * Math.sin((tau * t) / figureSeconds) * immerse * motion
        const figureY = figureWidth * 0.5 * Math.sin((2 * tau * t) / figureSeconds) * immerse * motion
        const approach = smooth(0, 0.78, state.dip)
        // Gentler camera lift (~0.24H) paired with C2 dip spreads the optical waterline crossing smoothly
        const maxDiveLift = layout.stacked ? 0 : 0.24
        const rawHeight = restHeight * (1 - state.py * parallaxY + rise * motion) * (1 - dipDrop * approach) - figureY * layout.width
        // Keep the camera strictly above the water surface (y = 0) at every pointer position and viewport width
        const height = Math.max(Math.max(8, restHeight * 0.14), rawHeight)
        const stageTop = stageViewportTop()
        const stageExit = Math.max(0, pageY - heroTop - runway)
        const emergeSpan = Math.max(1, stageHeight - drownedBand)
        pose.time = t
        pose.bob = -bobPixels * 0.5 * (1 - Math.cos((tau * t) / bobSeconds)) * motion
        pose.breath = 1 + breathAmount * 0.5 * (1 - Math.cos((tau * t) / breathSeconds)) * motion
        pose.shiftX = (state.px * parallaxX + swayX * motion + figureX) * layout.width
        pose.shiftY = restHeight - height
        pose.lift = maxDiveLift * state.dip * layout.height
        pose.dip = state.dip
        pose.scrollY = stageExit
        pose.heroTop = stageTop
        pose.emerge = !layout.stacked ? Math.min(1, Math.max(0, stageExit / emergeSpan)) : 0
        const targetDiveView = horizonViewportShare(layout.horizon, pose.lift, pose.scrollY, layout.height)
        if (!diveViewReady || glidingThisFrame || dt <= 0 || Math.abs(targetDiveView - smoothDiveView) > 0.65) {
            smoothDiveView = targetDiveView
            diveViewReady = true
        } else {
            smoothDiveView += (targetDiveView - smoothDiveView) * (1 - Math.exp(-dt * diveFollowRate))
        }
        pose.diveView = disposed ? 1 : smoothDiveView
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
        const tilt = (swayDegrees * Math.sin((tau * t) / swayDegreesSeconds) + leanDegrees * state.px) * motion
        pose.tilt = (tilt * Math.PI) / 180
        pose.notice = immerse * motion
        pose.pointerX = pointer.inside ? pointer.x - heroLeft + pageX : -1e5
        pose.pointerY = pointer.inside ? pointer.y - stageTop : -1e5

        // Render the living face right BEFORE world.render so its WebGL drawing buffer holds the exact current
        // frame (blinking, cursor gaze, wave ignition) for both the water reflection and underwater Snell's Window
        if (face && t >= faceFrom) {
            const wake = smooth(0, faceWake, t - faceFrom) * motion
            // Immersive: resting the pointer on a companion turns the conductor's eyes to it after a blink
            if (immersive && pointer.inside && pose.diveView > 0.25 && world.under.index >= 0) {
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
            faceFrame.viewX = state.px
            faceFrame.viewY = state.py
            face.render(faceFrame)
            if (lastConductorOpacity !== "0") {
                cap?.render(faceState.cap)
                bow?.render(faceState.bow)
            }
        }

        world.render(pose)

        if (conductorOwner !== owner) return
        // The camera follows the pointer, so the conductor drifts the other way; pose.sink carries the scroll-sink
        // offset on the exact same frame as WebGL's twin so compositor scroll-timeline lag can never double the bowtie
        const y = pose.bob - pose.shiftY - pose.lift + pose.sink
        conductor.style.transform = `translate3d(${(-pose.shiftX / zoom).toFixed(2)}px, ${(y / zoom).toFixed(2)}px, 0) rotate(${tilt.toFixed(3)}deg) scale(${pose.breath.toFixed(5)})`

        // Keep .copy and [data-waterline] on one GPU layer throughout the glide so releasing translate3d at y ~= 22px
        // never triggers a mid-motion subpixel antialiasing snap right before landing at y = 0
        const holdCopyLayer = glidingThisFrame && !glideFinishedThisFrame
        const nextCopyTransform = !layout.stacked && (pose.lift > 0.05 || holdCopyLayer) ? `translate3d(0, ${(-pose.lift / zoom).toFixed(2)}px, 0)` : ""
        setCopyTransform(nextCopyTransform)

        // Move the attached Hero header in lockstep with the scrolling Hero top on the exact same rAF
        if (headerEl && headerEl.hasAttribute("data-hero-attached")) {
            const headerScroll = holdCopyLayer ? glidePos : pageY
            const headerOffset = Math.min(110, Math.max(0, (headerScroll - heroTop) / zoom))
            const nextHeaderTransform = `translate3d(0, ${(-headerOffset).toFixed(2)}px, 0)`
            if (nextHeaderTransform !== lastHeaderTransform) {
                lastHeaderTransform = nextHeaderTransform
                headerEl.style.transform = nextHeaderTransform
            }
        } else if (lastHeaderTransform !== "") {
            lastHeaderTransform = ""
        }

        if (!disposed && !layout.stacked && pose.diveView < 0.52) {
            const cOp = smooth(0.3, 0.52, pose.diveView)
            const cHidden = cOp <= 0.004
            setCopyVisual(cHidden ? "0" : cOp.toFixed(3), cHidden)
        } else {
            setCopyVisual("", false)
        }

        if (!disposed && !layout.stacked && pose.diveView < 0.54) {
            const wOp = smooth(0.32, 0.54, pose.diveView)
            const wHidden = wOp <= 0.004
            setWaterlineVisual(wHidden ? "0" : wOp.toFixed(3), wHidden)
        } else {
            setWaterlineVisual("", false)
        }

        // Dissolve the receding DOM Conductor gently before the midnight surface wave sweeps overhead
        let nextOpacity = ""
        if (!disposed && !layout.stacked && pose.diveView < 0.38) {
            const op = smooth(0.22, 0.38, pose.diveView)
            nextOpacity = op <= 0.004 ? "0" : op.toFixed(3)
        }
        if (nextOpacity !== lastConductorOpacity) {
            conductor.style.opacity = nextOpacity
            lastConductorOpacity = nextOpacity
        }
    }

    const onFrame = () => {
        rafId = 0
        if (released) return
        const time = nowSeconds()
        stepTweens(time)
        if (released) return
        if (running) tick(time)
        scheduleFrame()
    }

    // The sky renders only while some of the hero is on screen. Below it, a frame nobody sees would
    // still cost the GPU a full redraw of the scene on every frame of the reader's scroll
    let inView = true

    const start = () => {
        if (running || !loaded || released || document.hidden || !inView) return
        running = true
        lastTickTime = -1
        setHeroFaceMoving(owner, face !== null)
        scheduleFrame()
    }

    const stop = () => {
        if (!running) return
        running = false
        setHeroFaceMoving(owner, false)
        if (rafId && activeTweens === 0) {
            cancelAnimationFrame(rafId)
            rafId = 0
        }
    }

    const onVisibility = () => {
        if (document.hidden) {
            if (disposed) release()
            else stop()
        } else {
            start()
        }
    }
    document.addEventListener("visibilitychange", onVisibility)
    const viewObserver = new IntersectionObserver((entries) => {
        inView = entries[entries.length - 1]!.isIntersecting
        if (inView) {
            if (immersive) onScroll()
            start()
        } else {
            cancelGlide()
            stop()
            // Park the already-hidden DOM conductor back at its rest box while off-screen so instant
            // jumps back to top (Home key or scrollTo(0)) never catch it shifted above the viewport
            if (!disposed && conductorOwner === owner && pose.lift > 1 && lastConductorOpacity === "0") {
                conductor.style.transform = ""
                setCopyTransform("")
                setCopyVisual("", false)
                setWaterlineVisual("", false)
            }
        }
    })
    viewObserver.observe(hero)

    const resizeObserver = new ResizeObserver(() => {
        if (!loaded || released) return
        world.relayout()
        measurePage()
        face?.resize()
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

    // A point of the conductor box in viewport pixels, where the conductor is right now
    const conductorPoint = (u: number, v: number) => {
        const box = world.layout!.conductor
        if (!world.layout!.stacked && pose.diveView <= 0.15) {
            // Underwater: exact Snell-refracted screen coordinates of the Conductor inside the overhead canopy
            const visibleH = Math.max(80, stageViewportTop() + stageHeight)
            pointScratch[0] = heroLeft - pageX + world.layout!.width * 0.59 - pose.shiftX * 0.5
            pointScratch[1] = visibleH * 0.32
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
        const [headX, headY] = conductorPoint(0.5, 0.5)
        const hx = (pointer.x - headX) / (box.width * headRadiusX)
        const hy = (pointer.y - headY) / (box.height * headRadiusY)
        const over = hx * hx + hy * hy < 1
        if (over !== headHovered) {
            headHovered = over
            updateGlow()
        }
        // A glance at a companion holds the eyes until it ends
        if (glanceUntil < 0 || sceneTime > glanceUntil) look(pointer.x, pointer.y, 1)
    }

    const onPointerMove = (event: PointerEvent) => {
        if (event.pointerType === "touch") return
        followX((event.clientX / window.innerWidth) * 2 - 1)
        followY((event.clientY / window.innerHeight) * 2 - 1)
        pointer.x = event.clientX
        pointer.y = event.clientY
        pointer.inside = true
        pointerMoved = sceneTime
        watchPointer()
    }
    const onPointerLeave = () => {
        followX(0)
        followY(0)
        pointer.inside = false
        glanceUntil = -1
        watchPointer()
    }
    const onWheel = (event: WheelEvent) => {
        const layout = world.layout
        if (!layout || layout.stacked || !supportsScrollTimeline || !immersive || disposed || released) return
        if (event.ctrlKey || event.defaultPrevented) return
        const deltaY = event.deltaMode === 1 ? event.deltaY * 36 : event.deltaMode === 2 ? event.deltaY * viewportHeight : event.deltaY
        const deltaX = event.deltaMode === 1 ? event.deltaX * 36 : event.deltaMode === 2 ? event.deltaX * viewportHeight : event.deltaX
        if (Math.abs(deltaY) < 1 || Math.abs(deltaX) > Math.abs(deltaY)) return
        const land = landingY()
        if (land <= heroTop + 80) return
        const y = window.scrollY
        pageY = y
        const maxScroll = Math.max(land, document.documentElement.scrollHeight - viewportHeight)

        const now = nowSeconds()
        if (glideActive) {
            if (deltaY > 0) {
                if (glidePos >= land - 8) {
                    cancelGlide()
                    return
                }
                if (glideTarget < land) {
                    startGlideTo(land, now, true)
                } else if (now - glideStartedAt > 0.22 || glidePos > heroTop + (land - heroTop) * 0.55) {
                    const extended = Math.min(maxScroll, glideTarget + deltaY)
                    startGlideTo(extended, now, false, Math.max(0.45, Math.min(0.85, Math.abs(extended - glidePos) / 1100)))
                }
                event.preventDefault()
            } else if (glidePos <= land + 48) {
                if (glideTarget !== heroTop) {
                    startGlideTo(heroTop, now, true)
                } else if (now - glideStartedAt > 0.12) {
                    // Extra upward wheel flicks gently brisken the remaining climb with smooth velocity continuity
                    const remaining = Math.max(0.22, (glideStart + glideDuration - now) * 0.8)
                    startGlideTo(heroTop, now, false, remaining)
                }
                event.preventDefault()
            } else {
                cancelGlide()
            }
            return
        }

        if (deltaY > 0 && y >= heroTop - 2 && y < land - 8) {
            startGlideTo(land, now, true)
            event.preventDefault()
        } else if (deltaY < 0 && y > heroTop + 4 && y <= land + 48) {
            startGlideTo(heroTop, now, true)
            event.preventDefault()
        }
    }

    const onGlideKey = (event: KeyboardEvent) => {
        if (glideActive && scrollKeys.has(event.key)) cancelGlide()
    }

    const onScroll = () => {
        const layout = world.layout
        // Out of view the sky does not render, so its dip waits until the hero comes back
        if (!layout || !inView) return
        pageX = window.scrollX
        pageY = window.scrollY
        // Keep the RAF loop ticking smoothly when scrolling; tick() glides state.dip and smoothDiveView
        if (pointer.inside) watchPointer()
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
        [window, "scroll", onScroll],
        [window, "touchstart", cancelGlide],
        [window, "pointerdown", cancelGlide],
        [window, "keydown", onGlideKey as EventListener],
        [document.documentElement, "pointerleave", onPointerLeave],
        [explore, "pointerenter", onExploreEnter],
        [explore, "pointerleave", onExploreLeave],
        [explore, "focus", onExploreFocus],
        [explore, "blur", onExploreBlur],
    ]

    let immersive = false
    const setImmersive = (on: boolean) => {
        if (on === immersive) return
        immersive = on
        for (const [target, type, listener] of immersiveListeners) {
            if (on) target?.addEventListener(type, listener, { passive: true })
            else target?.removeEventListener(type, listener)
        }
        if (on) window.addEventListener("wheel", onWheel, { passive: false })
        else {
            window.removeEventListener("wheel", onWheel)
            cancelGlide()
        }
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

    const release = () => {
        if (released) return
        released = true
        disposed = true
        killAllTweens()
        stop()
        if (rafId) {
            cancelAnimationFrame(rafId)
            rafId = 0
        }
        cancelGlide()
        setImmersive(false)
        killAllTweens()
        document.removeEventListener("visibilitychange", onVisibility)
        viewObserver.disconnect()
        resizeObserver.disconnect()
        window.removeEventListener("scroll", onPageScroll)
        canvas.removeEventListener("webglcontextlost", onContextLost)
        listening.abort()
        if (conductorOwner === owner) {
            conductor.style.transform = ""
            conductor.style.opacity = ""
            conductor.style.willChange = ""
            lastConductorOpacity = ""
            setCopyTransform("")
            setCopyVisual("", false)
            setWaterlineVisual("", false)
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
            const frame = stillFrame(hero)
            if (frame) hideFrame(frame)
        }
        release()
    }
    canvas.addEventListener("webglcontextlost", onContextLost)

    // Download face, cap and bow textures in parallel with the sky while gating face GPU compile, upload and DOM mount
    // until after the sky renders its first live frame so the sky never stalls and early release cleans every pending part
    let faceStarted = false
    const startFace = () => {
        if (faceStarted || !faceSlot || released) return
        faceStarted = true
        const made = createFace(faceSlot)
        if (!made) return
        const madeCap = createCap(conductor)
        const mascot = conductor.querySelector<HTMLImageElement>("[data-mascot]")
        const madeBow = mascot ? createBow(conductor, mascot) : null
        pendingFace = made
        pendingCap = madeCap
        pendingBow = madeBow
        const partHere = (madePart: Cap | Bow | null, name: string) =>
            madePart
                ? madePart.load(skyReady).then(
                      () => true,
                      (reason) => {
                          if (!disposed && !released) console.warn(`The conductor's ${name} stays as painted:`, reason)
                          madePart.release()
                          return false
                      },
                  )
                : false
        Promise.all([made.load(skyReady), partHere(madeCap, "cap"), partHere(madeBow, "bow tie")])
            .then(([, withCap, withBow]) => {
                if (disposed || released || conductorOwner !== owner) {
                    made.release()
                    madeCap.release()
                    madeBow?.release()
                    return
                }
                pendingFace = null
                pendingCap = null
                pendingBow = null
                faceSlot.append(made.canvas)
                face = made
                world.setFace(made.canvas)
                setHeroFaceMoving(owner, running)
                if (withCap) cap = madeCap
                if (withBow) bow = madeBow
                faceFrom = sceneTime
                // Its first frame at rest, then it fades in over the painted glass, whose sharpness differs a little
                tick(nowSeconds())
                requestAnimationFrame(() => (made.canvas.dataset.on = ""))
            })
            .catch((reason) => {
                if (!disposed && !released) console.warn("The conductor's face stays as painted:", reason)
                if (pendingFace === made) pendingFace = null
                if (pendingCap === madeCap) pendingCap = null
                if (pendingBow === madeBow) pendingBow = null
                made.release()
                madeCap.release()
                madeBow?.release()
            })
    }

    startFace()

    world
        .load()
        .then(() => {
            if (disposed || !world.relayout()) {
                release()
                return
            }
            loaded = true
            measurePage()
            setImmersive(true)
            world.loadParts().catch((reason) => {
                if (!disposed && !released) console.warn("The sky's icons stay whole:", reason)
            })
            tick(nowSeconds())
            start()
            hero.dataset.scene = "live"
            window.dispatchEvent(new Event("fluxerly:hero-ready"))
            // Let the first live sky frame paint before compiling face shaders and mounting live face layers
            requestAnimationFrame(() => {
                if (!disposed && !released && conductorOwner === owner) signalSkyReady()
            })
            // Once the live sky covers the Still frame, the frame stops costing a layer. Leaving repaints it
            const frame = slot.querySelector<HTMLCanvasElement>("canvas[data-scene-frame]")
            tweenTo("opacity", 1, 0.45, power2Out, () => {
                if (frame) hideFrame(frame)
            })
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
            if (conductorOwner === owner) delete hero.dataset.scene
            if (!loaded) {
                // Still loading. The load handler releases everything
                if (immediate) release()
                return
            }
            // Leave the rest frame under the canvas for Still, then put the live frame back
            const frame = stillFrame(hero)
            if (frame && world.layout) {
                world.render(restPose)
                world.capture(frame)
                world.render(pose)
                showFrame(frame, true)
                if (conductorOwner === owner) hero.dataset.scene = "frame"
            }
            if (immediate || document.hidden || !inView) {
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
                const tilt = (swayDegrees * Math.sin((tau * sceneTime) / swayDegreesSeconds) + leanDegrees * state.px) * state.motion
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
