// The hero world: raw WebGL2 water with a planar reflection, the sky layers, the glass dome, stars,
// fine dust, a shooting star, the conductor's companions and the conductor twin. The live scene and
// the Still frame both draw it, so both show the same sky. It renders whatever pose it is given and
// owns no clock.
//
// Coordinates: the camera sits above the water at y = restHeight and looks down -z.
// The conductor twin sits at depth `focal`, where one world unit equals one CSS pixel,
// so DOM measurements map straight into the scene. Each backdrop layer sits at its own
// multiple of that depth, which sets how far it moves when the camera shifts

import { faceArt, mascotArt, supportsAvif } from "../lib/art"
import { createStars } from "../lib/stars"
import { createCompanions, type CompanionLoader, type CompanionTexture, type PointerView, type Under } from "./companions"
import { buildDome } from "./dome"
import { createDust, type Dust } from "./dust"
import {
    applyObliqueClipPlane,
    bindTextureUnit,
    createCanvasTexture,
    createDataTexture,
    createGeometryMesh,
    createGLContext,
    createPointsMesh,
    createProgramBatch,
    createQuadMesh,
    createRenderTarget,
    createRowsTexture,
    createWaterMesh,
    decodeBitmap,
    decodeElement,
    detectSoftwareRenderer,
    mat4Compose2D,
    mat4ComposeWater,
    mat4Copy,
    mat4Create,
    mat4Multiply,
    mat4Perspective,
    mat4Translate,
    setBlendMode,
    uniform1f,
    uniform2f,
    uniform3f,
    uniform4f,
    uniform4fv,
    uniformMat4,
    uploadBitmapTexture,
    type DecodedBitmap,
    type GLCanvasTexture,
    type GLGeometryMesh,
    type GLProgram,
    type GLRenderTarget,
    type GLTexture,
    type ProgramSpec,
} from "./gl"
import { computeVeilFrame, findHeroParts, measureHero, stackedQuery, underwaterFrame, UW_K_ARCH, UW_NEARER, type HeroLayout } from "./layout"
import { placePulses, sinceArrival } from "./pulses"
import { domeShader, dustShader, shootingStarShader, skyShader, starShader, twinShader, veilShader, waterShader, wavesShader, companionShader } from "./shaders"
import { createShootingStar, type ShootingStar } from "./shooting-star"
import { lasts, rippleRows, rippleSpan, rippleTexels, writeRipple, type Push } from "./ripples.ts"
import { frameKey, scenePixelRatio } from "./still-frame"
import { createSpray, spraySeconds, sprayShader } from "./spray"
import type { Underwater } from "./underwater"

export interface Pose {
    // Scene seconds
    time: number
    // How far the conductor has sunk, in CSS pixels
    bob: number
    breath: number
    // Camera offset in CSS pixels at the conductor's depth: sideways, and how far it has dropped toward the water
    shiftX: number
    shiftY: number
    // How far the horizon has risen on screen, in CSS pixels
    lift: number
    // How far the viewer has sunk toward the surface, from 0 to 1
    dip: number
    // Normalized 0 -> 1 scroll progress from top Hero (0) to landed underwater FirstReply (1)
    dive: number
    // Viewport Y in CSS pixels of the single unbroken horizon line across both above-water and underwater frames
    horizonScreenY: number
    // Stage-local vertical exit offset in CSS pixels (0 while pinned on sticky runway, > 0 once unpinned)
    scrollY: number
    // Viewport Y of the sticky stage top edge (0 while pinned, negative as it glides upward into the drowned band)
    heroTop: number
    // Landed underwater ceiling band height in CSS pixels
    drownedBand: number
    // True while the smooth Hero dive/resurface glide owns scrollY so scissoring never outruns scroll commit
    gliding: boolean
    // DOM conductor scroll-timeline vertical sink in viewport pixels so twin stays locked to it
    sink: number
    // Conductor sway/lean roll angle in radians so twin matches the DOM conductor pixel-for-pixel
    tilt: number
    // Highlight on the twin's waves
    glow: number
    // How much of their slow drift the companions show, 0 at rest
    drift: number
    // How much the companions may notice the pointer, 0 outside Immersive, and the pointer in hero pixels
    notice: number
    pointerX: number
    pointerY: number
    // Where the water was pressed last, in hero pixels, how many scene seconds ago, and whether that was from below the surface
    touchX: number
    touchY: number
    touchFor: number
    touchUnder: boolean
}

// The pose the Still frame shows and the live scene starts from
export const restPose: Readonly<Pose> = {
    time: 0,
    bob: 0,
    breath: 1,
    shiftX: 0,
    shiftY: 0,
    lift: 0,
    dip: 0,
    dive: 0,
    horizonScreenY: 0,
    scrollY: 0,
    heroTop: 0,
    drownedBand: 0,
    gliding: false,
    sink: 0,
    tilt: 0,
    glow: 0,
    drift: 0,
    notice: 0,
    pointerX: 0,
    pointerY: 0,
    touchX: 0,
    touchY: 0,
    touchFor: Infinity,
    touchUnder: false,
}

export interface World {
    readonly canvas: HTMLCanvasElement
    readonly layout: HeroLayout | null
    // True when the WebGL context is backed by a CPU software rasterizer (e.g. SwiftShader, llvmpipe)
    readonly software: boolean
    // True only once the lazy underwater pass has loaded and compiled cleanly
    readonly underwaterReady: boolean
    // The companion the pointer rests on in the last rendered frame
    readonly under: Readonly<Under>
    // Loads the textures and compiles every shader without blocking the page
    load(): Promise<void>
    // Warms the underwater Hero UI snapshot, refraction pass and submerge shader across staggered frames after hero-ready
    warmUnderwater(): void
    // Cancels any pending staggered underwater warmup frames
    cancelWarm(): void
    // Brings the multi-part icons' parts, for the live scene alone
    loadParts(): Promise<void>
    // Informs deferred companion texture loading whether the hero is currently near the viewport
    setInView(visible: boolean): void
    relayout(): boolean
    // Repaints the Hero UI refraction snapshot after package-manager or command changes
    repaintUi(): void
    // Binds the live face canvas so the water reflection and underwater Snell's Window share blinking and gaze
    setFace(faceCanvas: HTMLCanvasElement | null): void
    render(pose: Readonly<Pose>): void
    // Copies the last rendered frame into a 2D canvas
    capture(frame: HTMLCanvasElement): void
    release(): void
}

// Focal length as a share of the hero height
const focalScale = 1.25
// Depth of each layer as a multiple of the conductor's depth. A layer moves 1 / ratio as far as the
// conductor when the camera shifts. With the conductor at 90 px on a full pointer shift, the near
// companions move 130 px, mid ones 60, the ribbon and nebula 25, far ones 15, the dome and stars 8
const skyRatio = 40
const starRatio = 11.25
const farRatio = 6
const veilRatio = 3.6
const midRatio = 1.5
const nearRatio = 0.69
// Reflection render target size relative to the canvas
const reflectionScale = 0.75
// Pixel budgets: keeps <= 1920x1080 @ 1.5 (4.67 MPx) completely unchanged while bounding 4K/5K fill rate.
// Software WebGL renderers use tighter budgets so CPU rasterization stays under long-task thresholds
const maxScenePixels = 4_700_000
const maxReflectionPixels = 1_200_000
const softwareMaxScenePixels = 320_000
const softwareMaxPixelRatio = 0.75
const softwareReflectionScale = 0.45
const softwareMaxReflectionPixels = 100_000

const yieldTask = () => new Promise<void>((done) => window.setTimeout(done, 0))
// What a message does to the water under the conductor, and what a press does: how wide the push is, as a share of the conductor's
// width and of the hero's height, how high it would raise the water, as a share of the viewer's height over it, and how it runs
const messageWidth = 0.19
const messageHeight = 1.25
const messageTilt = 0.2
// Seconds a message falls from the bow tie into the lake
const messageFall = 0.34
const messagePush: Push = { builds: 0.55, speed: 5 }
const pressWidth = 0.062
const pressHeight = 0.75
const pressTilt = 0.34
const pressPush: Push = { builds: 0.36, speed: 4 }
// Where the horizon lies in the mirror image under the water, from its bottom. The rest below it is sky for the waves to mirror
const mirrorHorizon = 0.955

interface Wave {
    // When it began, in scene seconds
    readonly from: number
    // Where its center is on the water, how wide the push is there and how high it raises the water
    readonly x: number
    readonly z: number
    readonly width: number
    readonly height: number
    // How much flatter than wide its ring looks, see ripples.ts
    readonly tilt: number
    readonly push: Push
    // What it throws up, in shares of a press's splash
    readonly power: number
}

const smoothstep = (edge0: number, edge1: number, x: number) => {
    const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)))
    return t * t * (3 - 2 * t)
}

const noiseSize = 128
const noiseBasePeriod = 16
let cachedNoiseData: Uint8Array | null = null
let preloadedWavesGlow: HTMLImageElement | null = null

export function preloadWavesGlow(): HTMLImageElement | null {
    if (!preloadedWavesGlow && typeof Image !== "undefined") {
        const img = new Image()
        img.decoding = "async"
        preloadedWavesGlow = img
        void supportsAvif().then((ok) => {
            if (!img.src) img.src = ok ? mascotArt.wavesAvif : mascotArt.wavesSmall
        })
    }
    return preloadedWavesGlow
}

const fract = (x: number) => x - Math.floor(x)

const hash12 = (x: number, y: number) => {
    let px = fract(x * 0.1031)
    let py = fract(y * 0.1031)
    let pz = px
    const d = px * (py + 33.33) + py * (pz + 33.33) + pz * (px + 33.33)
    px += d
    py += d
    pz += d
    return fract((px + py) * pz)
}

// Bakes a 128x128 tileable RGBA 4-octave value-noise fBm lookup table lazily inside load() once per page load.
// Period-wrapped integer grids keep RepeatWrapping + LinearFilter seamless across tile edges
// while 16 base cells per tile match the original fbm(p) frequency when sampled at p / 16.0
function getNoiseData(): Uint8Array {
    if (cachedNoiseData) return cachedNoiseData
    const maskSize = noiseSize - 1
    const acc = new Float32Array(noiseSize * noiseSize)
    const i0 = new Int32Array(noiseSize)
    const i1 = new Int32Array(noiseSize)
    const u = new Float32Array(noiseSize)
    let amp = 0.5
    for (let oct = 0; oct < 4; oct++) {
        const period = noiseBasePeriod << oct
        const mask = period - 1
        const ox = oct * 37.3
        const oy = oct * 71.9
        const grid = new Float32Array(period * period)
        for (let gy = 0; gy < period; gy++) {
            const row = gy * period
            for (let gx = 0; gx < period; gx++) grid[row + gx] = hash12(gx + ox, gy + oy)
        }
        const scale = period / noiseSize
        for (let k = 0; k < noiseSize; k++) {
            const p = (k + 0.5) * scale
            const fl = p | 0
            const f = p - fl
            i0[k] = fl & mask
            i1[k] = (fl + 1) & mask
            u[k] = f * f * (3 - 2 * f)
        }
        for (let y = 0; y < noiseSize; y++) {
            const r0 = i0[y]! * period
            const r1 = i1[y]! * period
            const uy = u[y]!
            const dstRow = y * noiseSize
            for (let x = 0; x < noiseSize; x++) {
                const x0 = i0[x]!
                const x1 = i1[x]!
                const ux = u[x]!
                const a = grid[r0 + x0]!
                const v0 = a + (grid[r0 + x1]! - a) * ux
                const c = grid[r1 + x0]!
                const v1 = c + (grid[r1 + x1]! - c) * ux
                acc[dstRow + x] = acc[dstRow + x]! + amp * (v0 + (v1 - v0) * uy)
            }
        }
        amp *= 0.5
    }
    const base = new Uint8Array(noiseSize * noiseSize)
    for (let i = 0; i < noiseSize * noiseSize; i++) {
        base[i] = Math.min(255, Math.max(0, (acc[i]! * 255 + 0.5) | 0))
    }
    const data = new Uint8Array(noiseSize * noiseSize * 4)
    for (let y = 0; y < noiseSize; y++) {
        const rRow = y * noiseSize
        const gRow = ((y + 173) & maskSize) * noiseSize
        const bRow = ((maskSize - y + 53) & maskSize) * noiseSize
        const aRow = ((maskSize - y + 211) & maskSize) * noiseSize
        for (let x = 0; x < noiseSize; x++) {
            const o = (rRow + x) * 4
            data[o] = base[rRow + x]!
            data[o + 1] = base[gRow + ((maskSize - x + 97) & maskSize)]!
            data[o + 2] = base[bRow + ((x + 193) & maskSize)]!
            data[o + 3] = base[aRow + ((maskSize - x + 41) & maskSize)]!
        }
    }
    cachedNoiseData = data
    return data
}

export interface WorldOptions {
    // Still mode captures a single rest frame at dip = 0 and never enters the underwater dive,
    // so it skips allocating the refraction render target and compiling underwater or motion-only shaders
    readonly still?: boolean
    // Pre-started waves-glow image so world.load() never waits on a sequential fetch
    readonly wavesImage?: HTMLImageElement | null
}

// Column-major bias matrix mapping clip [-1, 1] to texture UV [0, 1]
const biasMat = new Float32Array([0.5, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 0.5, 0, 0.5, 0.5, 0.5, 1])

export function createWorld(hero: HTMLElement, options: WorldOptions = {}): World | null {
    const stillOnly = Boolean(options.still)
    const parts = findHeroParts(hero)
    if (!parts) return null

    const canvas = document.createElement("canvas")
    const gl = createGLContext(canvas, { alpha: false, antialias: false, depth: false, stencil: false, powerPreference: "high-performance" })
    if (!gl) return null

    const software = detectSoftwareRenderer(gl)
    // Clear color 0x02040c, depth & face culling disabled (all drawables are 2D planes, points or single-pass dome)
    gl.clearColor(2 / 255, 4 / 255, 12 / 255, 1)
    gl.disable(gl.DEPTH_TEST)
    gl.depthMask(false)
    gl.disable(gl.CULL_FACE)

    const quad = createQuadMesh(gl)
    const waterMesh = createWaterMesh(gl)
    const blankTexture = createDataTexture(gl, new Uint8Array(4), 1, 1, { flipY: false, premultiplyAlpha: false, mipmaps: false })

    // Stars share their layout with the still sky
    const stars = createStars()
    const starPositions = new Float32Array(stars.length * 3)
    const starRadii = Float32Array.from(stars, (star) => star.r)
    const starAlphas = Float32Array.from(stars, (star) => star.a)
    const starPhases = Float32Array.from(stars, (star) => star.phase)

    // Face visor UV rectangle inside the trimmed mascot (bottom-up UV matching flipY = true)
    const faceRect = new Float32Array([
        faceArt.slot.left / mascotArt.width,
        1 - (faceArt.slot.top + faceArt.slot.height) / mascotArt.height,
        faceArt.slot.width / mascotArt.width,
        faceArt.slot.height / mascotArt.height,
    ])

    const companions = createCompanions({ far: farRatio, mid: midRatio, near: nearRatio })
    const pointer: PointerView = { x: 0, y: 0, notice: 0 }
    const shootingStar: ShootingStar | null = stillOnly ? null : createShootingStar()

    // Allocation-free scratch matrices and uniform vectors
    const mainProj = mat4Create()
    const mainView = mat4Create()
    const dryAirView = mat4Create()
    const mainViewProj = mat4Create()
    const reflView = mat4Create()
    const reflProj = mat4Create()
    const textureMatrix = mat4Create()
    const mirrorMatrix = mat4Create()
    const waterModelMat = mat4Create()
    const modelMat = mat4Create()
    const mvMat = mat4Create()
    const pulseAlong = new Float32Array([-1, -1, -1])
    const pulseStrength = new Float32Array(3)
    // The waves on the water now, the newest last, and what the shaders need of them, see ripples.ts
    const waves: Wave[] = []
    const rippleData = new Float32Array(rippleRows * rippleTexels * 2)
    const rippleSize = new Float32Array(3)
    const ripples = new Float32Array(rippleRows * 4)
    const rippleSizes = new Float32Array(rippleRows * 4)
    const splash = new Float32Array(4)
    let rippleRowsTexture: ReturnType<typeof createRowsTexture> | null = null
    let rippleCount = 0
    let rippleTop = 0
    let rippleLow = 0
    let sprayProg: GLProgram | null = null
    let wavesProg: GLProgram | null = null
    let spray: ReturnType<typeof createSpray> | null = null
    let lastScroll = 0
    // How far a message has fallen from the bow tie to the water, or -1
    let falling = -1
    let scrolls = false
    let lastArrival = -1
    let lastTouchFor = Infinity
    // How far a message's wave has run along the waterline seen from below, and how bright its light still is
    const run = new Float32Array(2)
    const wavesBelow = () => {
        rippleRowsTexture ??= createRowsTexture(gl, rippleTexels, rippleRows)
        return { rows: rippleRowsTexture.texture, count: rippleCount, places: ripples, sizes: rippleSizes, focal, run }
    }
    const startWave = (wave: Wave) => {
        rippleRowsTexture ??= createRowsTexture(gl, rippleTexels, rippleRows)
        // Waves run on while new ones start. Only when there are too many does the oldest make room
        if (waves.length === rippleRows) waves.shift()
        waves.push(wave)
    }

    // GPU programs and meshes (allocated during load() or lazily on demand)
    let skyProg: GLProgram | null = null
    let starProg: GLProgram | null = null
    let domeProg: GLProgram | null = null
    let veilProg: GLProgram | null = null
    let dustProg: GLProgram | null = null
    let twinProg: GLProgram | null = null
    let companionProg: GLProgram | null = null
    let waterProg: GLProgram | null = null
    let shootingStarProg: GLProgram | null = null
    let shootingStarLoading = false

    let starMesh: GLGeometryMesh | null = null
    let domeMesh: GLGeometryMesh | null = null
    let dust: Dust | null = null
    let domeKey = ""

    let noiseTexture: GLTexture | null = null
    let mapTexture: GLTexture | null = null
    let wavesTexture: GLTexture | null = null
    let reflectionTarget: GLRenderTarget | null = null
    let faceCanvas: HTMLCanvasElement | null = null
    let faceTexture: GLCanvasTexture | null = null

    // Lazy underwater module (never imported or compiled in Still mode, stacked layouts or before Hero Frame 1)
    let underwater: Underwater | null = null
    let underwaterPromise: Promise<Underwater | null> | null = null
    let underwaterWantWarm = false
    let underwaterRetryAt = 0

    // Lazy wide-mode readiness (when a session starts stacked and later unfolds to wide)
    let wideReady = false
    let wideLoading: Promise<void> | null = null

    // Layout & cached geometry parameters
    let layout: HeroLayout | null = null
    let pixelRatio = 1
    let cameraNear = 1
    let cameraFar = 1000
    let focal = 1
    let restHeight = 0
    let lift = 0
    let hasWater = false
    let skyMidY = 0
    let skyScaleX = 1
    let skyScaleY = 1
    let skyDepth = 1
    let veilMidY = 0
    let veilScaleX = 1
    let veilScaleY = 1
    let veilDepth = 1
    let artWidth = 1
    let artHeight = 1
    let artLeft = 0
    let artTop = 0
    let starDepth = 1
    let fadeTop = 0
    let fadeBottom = 0
    let twinX = 0
    let twinY = 0
    let twinPosY = 0
    let twinTilt = 0
    let twinScaleX = 1
    let twinScaleY = 1
    let pulseHitPixel = 0
    let waterBand = 1
    let waterTexelX = 1
    let waterTexelY = 1
    let lastDive = 0
    let prevHeroTop = 0
    let mainScissorPxH = 0
    let lastFaceUploadAt = -Infinity
    let key = ""
    let released = false

    // Companion texture loader wrapping gl.ts off-main-thread decode + deferred GPU upload
    const wrapDeferredTexture = (decoded: DecodedBitmap): CompanionTexture => {
        let uploaded: GLTexture | null = null
        let closed = false
        return {
            width: decoded.width,
            height: decoded.height,
            get glTexture() {
                return uploaded?.texture ?? null
            },
            upload() {
                if (closed || released || uploaded) return
                uploaded = uploadBitmapTexture(gl, decoded, { flipY: true, premultiplyAlpha: true, mipmaps: true })
            },
            dispose() {
                if (closed) return
                closed = true
                if (uploaded) {
                    uploaded.dispose()
                    uploaded = null
                } else {
                    decoded.close()
                }
            },
        }
    }

    const companionLoader: CompanionLoader = {
        async load(url: string) {
            const decoded = await decodeBitmap(url, { flipY: true, premultiplyAlpha: true })
            if (released) {
                decoded.close()
                throw new Error("released")
            }
            return wrapDeferredTexture(decoded)
        },
        async fromElement(img: HTMLImageElement) {
            const decoded = await decodeElement(img, { flipY: true, premultiplyAlpha: true })
            if (released) {
                decoded.close()
                throw new Error("released")
            }
            return wrapDeferredTexture(decoded)
        },
    }

    const decodeHeroMascot = async (): Promise<DecodedBitmap> => {
        const useAvif = await supportsAvif()
        const image = hero.querySelector<HTMLImageElement>("[data-mascot]")
        if (image) {
            try {
                return await decodeElement(image, { flipY: true, premultiplyAlpha: true })
            } catch {
                // Fall back to direct fetch when the DOM element fails to decode
            }
        }
        const primary = useAvif ? mascotArt.smallAvif : mascotArt.small
        return useAvif
            ? decodeBitmap(primary, { flipY: true, premultiplyAlpha: true }).catch(() =>
                  decodeBitmap(mascotArt.small, { flipY: true, premultiplyAlpha: true }),
              )
            : decodeBitmap(primary, { flipY: true, premultiplyAlpha: true })
    }

    const decodeWaves = async (): Promise<DecodedBitmap | null> => {
        if (stillOnly) return null
        const domWaves = hero.querySelector<HTMLImageElement>("[data-waves-glow]")
        if (domWaves) {
            try {
                return await decodeElement(domWaves, { flipY: true, premultiplyAlpha: true })
            } catch {
                // Fall through to fetch
            }
        }
        const useAvif = await supportsAvif()
        const preloaded = options.wavesImage ?? preloadedWavesGlow
        if (preloaded && preloaded.src) {
            try {
                return await decodeElement(preloaded, { flipY: true, premultiplyAlpha: true })
            } catch {
                // Fall through to fetch
            }
        }
        const primary = useAvif ? mascotArt.wavesAvif : mascotArt.wavesSmall
        return useAvif
            ? decodeBitmap(primary, { flipY: true, premultiplyAlpha: true }).catch(() =>
                  decodeBitmap(mascotArt.wavesSmall, { flipY: true, premultiplyAlpha: true }),
              )
            : decodeBitmap(primary, { flipY: true, premultiplyAlpha: true })
    }

    const ensureReflectionTarget = () => {
        if (released) return null
        if (!reflectionTarget) reflectionTarget = createRenderTarget(gl, 1, 1)
        return reflectionTarget
    }

    const syncReflectionTargetSize = (next: HeroLayout) => {
        if (!reflectionTarget) return
        if (hasWater) {
            const activeReflScale = software ? softwareReflectionScale : reflectionScale
            const reflBudget = software ? softwareMaxReflectionPixels : maxReflectionPixels
            const rawReflW = next.width * pixelRatio * activeReflScale
            const rawReflH = next.height * pixelRatio * activeReflScale
            const reflBudgetScale = Math.min(1, Math.sqrt(reflBudget / Math.max(1, rawReflW * rawReflH)))
            const targetWidth = Math.max(1, Math.round(rawReflW * reflBudgetScale))
            const targetHeight = Math.max(1, Math.round(rawReflH * reflBudgetScale))
            reflectionTarget.resize(targetWidth, targetHeight)
            waterTexelX = 1 / targetWidth
            waterTexelY = 1 / targetHeight
        } else {
            reflectionTarget.resize(1, 1)
            waterTexelX = 1
            waterTexelY = 1
        }
    }

    // Decodes mascot + waves bitmaps together and tracks each handle so cancellation or partial failure never leaks
    const decodeTwinBitmaps = () => {
        const tracked: DecodedBitmap[] = []
        let cancelled = false
        const track = (pending: Promise<DecodedBitmap | null>) =>
            pending.then((bmp) => {
                if (!bmp) return null
                if (cancelled || released) {
                    bmp.close()
                    return null
                }
                tracked.push(bmp)
                return bmp
            })
        const promise = Promise.all([track(decodeHeroMascot()), track(decodeWaves())]).then(
            ([mascotBmp, wavesBmp]) => {
                if (cancelled || released || !mascotBmp) {
                    mascotBmp?.close()
                    wavesBmp?.close()
                    throw new Error("released")
                }
                return [mascotBmp, wavesBmp] as const
            },
            (error) => {
                cancelled = true
                for (const bmp of tracked) bmp.close()
                tracked.length = 0
                throw error
            },
        )
        void promise.catch(() => {})
        return {
            promise,
            close() {
                cancelled = true
                for (const bmp of tracked) bmp.close()
                tracked.length = 0
            },
        }
    }

    const ensureWideReady = () => {
        if (wideReady || wideLoading || released) return
        wideLoading = (async () => {
            const twinJob = decodeTwinBitmaps()
            let programs: { twin: GLProgram; companion: GLProgram; water: GLProgram } | null = null
            try {
                programs = await createProgramBatch(
                    gl,
                    [
                        { name: "twin", ...twinShader },
                        { name: "companion", ...companionShader },
                        { name: "water", ...waterShader },
                    ] as const,
                    { software, isCancelled: () => released },
                )
                const [mascotBmp, wavesBmp] = await twinJob.promise
                if (released) {
                    twinJob.close()
                    programs.twin.dispose()
                    programs.companion.dispose()
                    programs.water.dispose()
                    return
                }
                twinProg = programs.twin
                companionProg = programs.companion
                waterProg = programs.water
                programs = null
                mapTexture = uploadBitmapTexture(gl, mascotBmp, { flipY: true, premultiplyAlpha: true, mipmaps: true })
                wavesTexture = wavesBmp ? uploadBitmapTexture(gl, wavesBmp, { flipY: true, premultiplyAlpha: true, mipmaps: true }) : null
                ensureReflectionTarget()
                if (layout) syncReflectionTargetSize(layout)
                wideReady = true
                underwater?.markRefractDirty()
            } catch {
                twinJob.close()
                if (programs) {
                    programs.twin.dispose()
                    programs.companion.dispose()
                    programs.water.dispose()
                }
            } finally {
                wideLoading = null
            }
        })()
    }

    const ensureShootingStarProgram = () => {
        if (stillOnly || released || shootingStarProg || shootingStarLoading) return
        shootingStarLoading = true
        void createProgramBatch(gl, [{ name: "shootingStar", ...shootingStarShader }, { name: "spray", ...sprayShader }, { name: "waves", ...wavesShader }] as const, { software, isCancelled: () => released }).then(
            (progs) => {
                shootingStarLoading = false
                if (released) {
                    progs.shootingStar.dispose()
                    progs.spray.dispose()
                    progs.waves.dispose()
                    return
                }
                shootingStarProg = progs.shootingStar
                sprayProg = progs.spray
                wavesProg = progs.waves
                spray = createSpray(gl, sprayProg)
                // The first wave would otherwise stop to work out what all of them share
                writeRipple(rippleData, 0, 0, pressPush, rippleSize)
            },
            () => {
                shootingStarLoading = false
            },
        )
    }

    // Off-center frustum: the horizon sits at its CSS line, not mid screen, raised by the given pixels
    const project = (next: HeroLayout, by: number) => {
        const { width, height, horizon } = next
        lift = by
        mat4Perspective(
            mainProj,
            (-width / 2 / focal) * cameraNear,
            (width / 2 / focal) * cameraNear,
            ((horizon - by) / focal) * cameraNear,
            (-(height - horizon + by) / focal) * cameraNear,
            cameraNear,
            cameraFar,
        )
    }

    const drawSky = (viewMat: Float32Array, projMat: Float32Array, time: number, hairlineFade: number) => {
        if (!skyProg || !layout || !noiseTexture) return
        mat4Compose2D(modelMat, 0, skyMidY, -skyDepth, 0, skyScaleX, skyScaleY)
        gl.useProgram(skyProg.program)
        setBlendMode(gl, "none")
        uniformMat4(gl, skyProg, "modelMatrix", modelMat)
        uniformMat4(gl, skyProg, "viewMatrix", viewMat)
        uniformMat4(gl, skyProg, "projectionMatrix", projMat)
        uniform2f(gl, skyProg, "uSize", layout.width, layout.height)
        uniform1f(gl, skyProg, "uHorizon", layout.horizon)
        uniform1f(gl, skyProg, "uTime", time)
        uniform1f(gl, skyProg, "uHalfWidth", layout.width / 2)
        uniform1f(gl, skyProg, "uRestHeight", restHeight)
        uniform1f(gl, skyProg, "uDepthRatio", skyRatio)
        uniform1f(gl, skyProg, "uHairlineFade", hairlineFade)
        uniform1f(gl, skyProg, "uHorizonGlow", hasWater ? 1 : 0)
        bindTextureUnit(gl, skyProg, "uNoise", 0, noiseTexture)
        quad.draw()
    }

    const drawStars = (viewMat: Float32Array, projMat: Float32Array, time: number) => {
        if (!starProg || !starMesh) return
        gl.useProgram(starProg.program)
        setBlendMode(gl, "additive")
        uniformMat4(gl, starProg, "modelViewMatrix", viewMat)
        uniformMat4(gl, starProg, "projectionMatrix", projMat)
        uniform1f(gl, starProg, "uPixelRatio", pixelRatio)
        uniform1f(gl, starProg, "uTime", time)
        uniform1f(gl, starProg, "uTwinkle", 1)
        starMesh.draw()
    }

    const drawDome = (viewMat: Float32Array, projMat: Float32Array, time: number) => {
        if (!domeProg || !domeMesh || !layout) return
        mat4Compose2D(modelMat, 0, restHeight, -starDepth, 0, starRatio, starRatio)
        mat4Multiply(mvMat, viewMat, modelMat)
        gl.useProgram(domeProg.program)
        setBlendMode(gl, "additive")
        uniformMat4(gl, domeProg, "modelViewMatrix", mvMat)
        uniformMat4(gl, domeProg, "projectionMatrix", projMat)
        uniform1f(gl, domeProg, "uHalfWidth", layout.width / 2)
        uniform1f(gl, domeProg, "uHorizon", layout.horizon)
        uniform1f(gl, domeProg, "uFadeTop", fadeTop)
        uniform1f(gl, domeProg, "uFadeBottom", fadeBottom)
        uniform1f(gl, domeProg, "uTime", time)
        uniform3f(gl, domeProg, "uPulseAlong", pulseAlong[0]!, pulseAlong[1]!, pulseAlong[2]!)
        uniform3f(gl, domeProg, "uPulseStrength", pulseStrength[0]!, pulseStrength[1]!, pulseStrength[2]!)
        domeMesh.draw()
    }

    const drawVeil = (viewMat: Float32Array, projMat: Float32Array, time: number) => {
        if (!veilProg || !layout || !noiseTexture) return
        mat4Compose2D(modelMat, 0, veilMidY, -veilDepth, 0, veilScaleX, veilScaleY)
        gl.useProgram(veilProg.program)
        setBlendMode(gl, "additive")
        uniformMat4(gl, veilProg, "modelMatrix", modelMat)
        uniformMat4(gl, veilProg, "viewMatrix", viewMat)
        uniformMat4(gl, veilProg, "projectionMatrix", projMat)
        uniform2f(gl, veilProg, "uSize", layout.width, layout.height)
        uniform1f(gl, veilProg, "uHorizon", layout.horizon)
        uniform1f(gl, veilProg, "uTime", time)
        uniform1f(gl, veilProg, "uHalfWidth", layout.width / 2)
        uniform1f(gl, veilProg, "uRestHeight", restHeight)
        uniform1f(gl, veilProg, "uDepthRatio", veilRatio)
        uniform2f(gl, veilProg, "uArtSize", artWidth, artHeight)
        uniform1f(gl, veilProg, "uArtLeft", artLeft)
        uniform1f(gl, veilProg, "uArtTop", artTop)
        uniform3f(gl, veilProg, "uPulseAlong", pulseAlong[0]!, pulseAlong[1]!, pulseAlong[2]!)
        uniform3f(gl, veilProg, "uPulseStrength", pulseStrength[0]!, pulseStrength[1]!, pulseStrength[2]!)
        bindTextureUnit(gl, veilProg, "uNoise", 0, noiseTexture)
        quad.draw()
    }

    const drawTwin = (viewMat: Float32Array, projMat: Float32Array, glow: number, liveFace: boolean) => {
        if (!twinProg || !mapTexture) return
        mat4Compose2D(modelMat, twinX, twinPosY, -focal, -twinTilt, twinScaleX, twinScaleY)
        mat4Multiply(mvMat, viewMat, modelMat)
        gl.useProgram(twinProg.program)
        setBlendMode(gl, "premultiplied")
        uniformMat4(gl, twinProg, "modelViewMatrix", mvMat)
        uniformMat4(gl, twinProg, "projectionMatrix", projMat)
        bindTextureUnit(gl, twinProg, "uMap", 0, mapTexture)
        bindTextureUnit(gl, twinProg, "uWaves", 1, wavesTexture ?? blankTexture)
        bindTextureUnit(gl, twinProg, "uFace", 2, liveFace && faceTexture ? faceTexture : blankTexture)
        uniform4f(gl, twinProg, "uFaceRect", faceRect[0]!, faceRect[1]!, faceRect[2]!, faceRect[3]!)
        uniform1f(gl, twinProg, "uHasFace", liveFace ? 1 : 0)
        uniform1f(gl, twinProg, "uGlow", glow)
        uniform1f(gl, twinProg, "uAlpha", 1)
        quad.draw()
    }

    // The lowest row of the mirror image that shows the scene: the hero's top edge, or less of the sky where the processor draws it
    const mirrorEnd = () => (layout ? Math.max(0.01, mirrorHorizon - (layout.horizon / layout.height) * (software ? 0.55 : 1) + 0.01) : 0)

    // The place on the water under a pressed pixel. From above, the further below the horizon, the closer to the viewer. From below,
    // the further above it, as submergeShader has the surface overhead
    const pressedPlace = (pose: Readonly<Pose>, camY: number): { x: number; z: number } | null => {
        if (!layout) return null
        const across = pose.touchX - layout.width / 2
        if (!pose.touchUnder) {
            const below = pose.touchY - (layout.horizon - lift)
            if (below <= 6) return null
            const away = (focal * camY) / below
            return { x: pose.shiftX + (across * away) / focal, z: -away }
        }
        const above = pose.horizonScreenY - pose.touchY - pose.heroTop
        if (above <= 2) return null
        const { landHorY, rimPx1, invScaleXBot1 } = underwaterFrame(layout, pose.drownedBand)
        const overhead = twinX / (layout.width / 2)
        const nearer = ((rimPx1 + UW_K_ARCH * landHorY * overhead * overhead + landHorY * 0.29) / (above + landHorY * 0.28)) ** UW_NEARER
        return { x: pose.shiftX + (across * nearer) / invScaleXBot1, z: -focal * nearer }
    }

    // Works out every wave's row for this moment and drops the ones that have calmed down
    const layWaves = (time: number, camY: number) => {
        for (let index = waves.length - 1; index >= 0; index--) {
            const age = time - waves[index]!.from
            // A message's wave waits for the drop to land. One further ahead means that the time jumped back
            if (age < -1 || age >= lasts(waves[index]!.push)) waves.splice(index, 1)
        }
        rippleTop = 0
        rippleLow = 0
        let index = 0
        const spent: Wave[] = []
        for (const wave of waves) {
            const age = time - wave.from
            if (age < 0) continue
            writeRipple(rippleData, index, age, wave.push, rippleSize)
            // Once it is too low to see, it only costs time
            if (age > 0.8 && Math.max(rippleSize[1]!, rippleSize[2]!) * wave.height < 0.004) {
                spent.push(wave)
                continue
            }
            ripples[index * 4] = wave.x
            ripples[index * 4 + 1] = wave.z
            ripples[index * 4 + 2] = 1 / (wave.width * rippleSpan)
            ripples[index * 4 + 3] = rippleSize[0]!
            rippleSizes[index * 4] = wave.height
            rippleSizes[index * 4 + 1] = (wave.height * camY) / wave.width
            rippleSizes[index * 4 + 2] = wave.tilt
            rippleSizes[index * 4 + 3] = Math.exp(-Math.max(0, time - wave.from) * 1.5)
            rippleTop += rippleSize[1]! * wave.height
            rippleLow += rippleSize[2]! * wave.height
            index++
        }
        for (const wave of spent) waves.splice(waves.indexOf(wave), 1)
        rippleCount = index
        rippleTop = Math.min(0.85, rippleTop)
        rippleLow = Math.max(0.001, rippleLow)
        rippleRowsTexture?.update(rippleData, rippleCount)
    }

    const drawWater = (
        viewMat: Float32Array,
        projMat: Float32Array,
        camX: number,
        camY: number,
        time: number,
        dip: number,
        waterBreak: number,
        glow: number,
        liveFace: boolean,
    ) => {
        if (!waterProg || !layout || !wideReady || !reflectionTarget) return
        // Lift only the horizon-closure lip (local z = 1 at z = -1.05 * skyDepth) up to camera height (+1/16 device px
        // subpixel guard) so finite plane depth never leaves an exposed white row of clipped sky below the horizon
        waterModelMat[9] = camY + (0.0625 / Math.max(pixelRatio, 0.1)) * skyRatio * 1.05
        // Planar reflection pass into reflectionTarget, scissored to the visible water band
        if (waterBreak < 0.8 && camY > 0) {
            const waterShare = Math.max(0, 1 - (layout.horizon - lift) / layout.height)
            if (waterShare > 0) {
                reflView[0] = -1
                reflView[1] = 0
                reflView[2] = 0
                reflView[3] = 0
                reflView[4] = 0
                reflView[5] = -1
                reflView[6] = 0
                reflView[7] = 0
                reflView[8] = 0
                reflView[9] = 0
                reflView[10] = 1
                reflView[11] = 0
                reflView[12] = camX
                reflView[13] = -camY
                reflView[14] = 0
                reflView[15] = 1

                // The mirror image hangs down from the horizon near its top edge, so there is room for all the sky a wave can mirror
                mat4Copy(reflProj, projMat)
                reflProj[9] = reflProj[9]! - 2 * (mirrorHorizon - waterShare)
                mat4Multiply(mirrorMatrix, reflProj, reflView)
                mat4Multiply(mirrorMatrix, biasMat, mirrorMatrix)
                mat4Multiply(textureMatrix, mirrorMatrix, waterModelMat)
                applyObliqueClipPlane(reflProj, 0, -1, 0, -camY)

                const rtW = reflectionTarget.width
                const rtH = reflectionTarget.height
                // Flat water mirrors only as much sky as it is tall
                const shown = rippleCount > 0 && wavesProg && !scrolls ? mirrorHorizon - mirrorEnd() : waterShare + 0.05
                const scissorY = Math.max(0, Math.floor((mirrorHorizon - shown) * rtH) - 10)
                reflectionTarget.bind()
                gl.enable(gl.SCISSOR_TEST)
                gl.scissor(0, scissorY, rtW, rtH - scissorY)
                gl.clear(gl.COLOR_BUFFER_BIT)

                drawSky(reflView, reflProj, time, 1)
                drawVeil(reflView, reflProj, time)
                if (companionProg) companions.drawDepth(gl, companionProg, quad, "mid", reflView, reflProj, modelMat, mvMat)
                drawTwin(reflView, reflProj, glow, liveFace)
                if (companionProg) companions.drawDepth(gl, companionProg, quad, "near", reflView, reflProj, modelMat, mvMat)

                gl.bindFramebuffer(gl.FRAMEBUFFER, null)
                gl.viewport(0, 0, canvas.width, canvas.height)
                if (mainScissorPxH > 0) {
                    gl.enable(gl.SCISSOR_TEST)
                    gl.scissor(0, 0, canvas.width, mainScissorPxH)
                } else {
                    gl.disable(gl.SCISSOR_TEST)
                }
            }
        }

        const program = rippleCount > 0 && wavesProg ? wavesProg : waterProg
        gl.useProgram(program.program)
        setBlendMode(gl, "none")
        uniformMat4(gl, program, "modelMatrix", waterModelMat)
        uniformMat4(gl, program, "viewMatrix", viewMat)
        uniformMat4(gl, program, "projectionMatrix", projMat)
        uniformMat4(gl, program, "textureMatrix", textureMatrix)
        bindTextureUnit(gl, program, "tDiffuse", 0, reflectionTarget.texture)
        uniform1f(gl, program, "uTime", time)
        uniform2f(gl, program, "uSize", layout.width, layout.height)
        uniform1f(gl, program, "uPixelRatio", pixelRatio)
        uniform1f(gl, program, "uHorizon", layout.horizon - lift)
        uniform1f(gl, program, "uWaterBand", waterBand)
        uniform1f(gl, program, "uFocal", focal)
        uniform2f(gl, program, "uTexel", waterTexelX, waterTexelY)
        uniform1f(gl, program, "uDip", dip)
        uniform1f(gl, program, "uSubmerge", waterBreak)
        uniformMat4(gl, program, "mirrorMatrix", mirrorMatrix)
        uniform1f(gl, program, "uMirrorEnd", mirrorEnd())
        uniform2f(gl, program, "uEye", camX, camY)
        uniform1f(gl, program, "uRippleCount", rippleCount)
        uniform1f(gl, program, "uRippleTop", rippleTop)
        uniform1f(gl, program, "uRippleLow", rippleLow)
        // Nobody sees the finest edge of a wave while the page runs past, so scrolling keeps its pace instead
        uniform1f(gl, program, "uRippleSteps", software ? (scrolls ? 0 : 6) : scrolls ? 7 : 26)
        uniform4f(gl, program, "uSplash", splash[0]!, splash[1]!, splash[2]!, splash[3]!)
        if (rippleRowsTexture && program === wavesProg) {
            bindTextureUnit(gl, program, "tRipples", 1, rippleRowsTexture.texture)
            uniform4fv(gl, program, "uRipples[0]", ripples)
            uniform4fv(gl, program, "uRippleSizes[0]", rippleSizes)
        }
        waterMesh.draw()
    }

    const drawMainAbove = (viewMat: Float32Array, projMat: Float32Array, time: number) => {
        drawSky(viewMat, projMat, time, 1)
        drawStars(viewMat, projMat, time)
        drawDome(viewMat, projMat, time)
        if (shootingStar && shootingStarProg) shootingStar.draw(gl, shootingStarProg, quad, viewMat, projMat, modelMat, mvMat)
        if (companionProg) companions.drawDepth(gl, companionProg, quad, "far", viewMat, projMat, modelMat, mvMat)
        drawVeil(viewMat, projMat, time)
        if (dust) dust.draw(viewMat, projMat)
        if (companionProg) {
            companions.drawDepth(gl, companionProg, quad, "mid", viewMat, projMat, modelMat, mvMat)
            companions.drawDepth(gl, companionProg, quad, "near", viewMat, projMat, modelMat, mvMat)
        }
    }

    // The droplets over the water and the drop a message falls as, drawn last so they fly in front of everything. The surface squeezes
    // what is seen through it from below, so they are bigger there
    const drawSpray = (viewProjection: Float32Array, time: number, fromBelow = false) => {
        if (!spray) return
        const ratio = pixelRatio * (fromBelow ? 1.9 : 1)
        for (const wave of waves) {
            const age = time - wave.from
            if (age < 0 || age >= spraySeconds) continue
            spray.draw(viewProjection, ratio, { x: wave.x, z: wave.z, unit: -wave.z / focal, power: wave.power }, age, -1, 0, fromBelow)
        }
        if (falling >= 0) spray.draw(viewProjection, ratio, { x: twinX, z: -focal, unit: 1, power: 1 }, 0, falling, twinPosY - twinScaleY / 2, fromBelow)
    }
    const sprayViewProj = mat4Create()

    const makeRefractionDrawer = (time: number, glow: number, liveFace: boolean) => {
        return (viewMat: Float32Array, projMat: Float32Array, drawUiTwin: () => void, hairlineFade: number) => {
            drawSky(viewMat, projMat, time, hairlineFade)
            drawStars(viewMat, projMat, time)
            drawDome(viewMat, projMat, time)
            if (companionProg) companions.drawDepth(gl, companionProg, quad, "far", viewMat, projMat, modelMat, mvMat)
            drawVeil(viewMat, projMat, time)
            if (companionProg) companions.drawDepth(gl, companionProg, quad, "mid", viewMat, projMat, modelMat, mvMat)
            drawTwin(viewMat, projMat, glow, liveFace)
            drawUiTwin()
            if (companionProg) companions.drawDepth(gl, companionProg, quad, "near", viewMat, projMat, modelMat, mvMat)
            mat4Multiply(sprayViewProj, projMat, viewMat)
            drawSpray(sprayViewProj, time, true)
        }
    }

    const makeWarmRefractionDrawer = () => {
        return (viewMat: Float32Array, projMat: Float32Array, drawUiTwin: () => void, hairlineFade: number) => {
            if (!layout) return
            const box = layout.conductor
            const prevY = twinPosY
            const prevTilt = twinTilt
            const prevSX = twinScaleX
            const prevSY = twinScaleY
            twinPosY = twinY
            twinTilt = 0
            twinScaleX = box.width
            twinScaleY = box.height
            makeRefractionDrawer(0, 0, false)(viewMat, projMat, drawUiTwin, hairlineFade)
            twinPosY = prevY
            twinTilt = prevTilt
            twinScaleX = prevSX
            twinScaleY = prevSY
        }
    }

    const ensureUnderwater = (warmAfterLoad: boolean) => {
        if (stillOnly || released || !layout || layout.stacked) return
        if (warmAfterLoad) underwaterWantWarm = true
        if (underwater) {
            if (warmAfterLoad && !underwater.warmed && reflectionTarget && lastDive <= 0.001) {
                underwater.warm(quad, reflectionTarget, makeWarmRefractionDrawer())
            }
            return
        }
        if (underwaterPromise || performance.now() < underwaterRetryAt) return
        underwaterPromise = import("./underwater")
            .then(async ({ createUnderwater }) => {
                if (released || !layout || layout.stacked) return null
                const made = await createUnderwater(gl, quad, software, () => released || Boolean(layout?.stacked))
                if (released || !layout || layout.stacked) {
                    made.dispose()
                    return null
                }
                underwater = made
                made.resize(layout, pixelRatio, focal, restHeight, cameraNear, cameraFar, lastDive, parts.stage)
                if (underwaterWantWarm && !made.warmed && reflectionTarget && lastDive <= 0.001) {
                    made.warm(quad, reflectionTarget, makeWarmRefractionDrawer())
                }
                return made
            })
            .catch(() => {
                underwaterRetryAt = performance.now() + 2000
                return null
            })
            .finally(() => {
                underwaterPromise = null
            })
    }

    const cancelWarm = () => {
        underwaterWantWarm = false
        underwater?.cancelWarm()
    }

    const warmUnderwater = () => {
        if (released || stillOnly || !layout || layout.stacked) return
        ensureUnderwater(true)
    }

    const relayout = () => {
        if (released) return false
        const next = measureHero(hero, parts)
        if (next.width < 1 || next.height < 1) return false
        layout = next
        const { width, height, horizon } = next
        const baseRatio = software ? Math.min(scenePixelRatio(), softwareMaxPixelRatio) : scenePixelRatio()
        const sceneBudget = software ? softwareMaxScenePixels : maxScenePixels
        pixelRatio = Math.min(baseRatio, Math.sqrt(sceneBudget / Math.max(1, width * height)))
        focal = focalScale * height
        restHeight = next.waterLine - horizon
        key = frameKey(width, height)

        const bufW = Math.max(1, Math.floor(width * pixelRatio))
        const bufH = Math.max(1, Math.floor(height * pixelRatio))
        if (canvas.width !== bufW || canvas.height !== bufH) {
            canvas.width = bufW
            canvas.height = bufH
        }
        gl.viewport(0, 0, canvas.width, canvas.height)

        const veilFrame = computeVeilFrame(width, height, next.conductor, next.centeredConductor)
        artWidth = veilFrame.artWidth
        artHeight = veilFrame.artHeight
        artLeft = veilFrame.artLeft
        artTop = veilFrame.artTop
        cameraNear = 1
        cameraFar = focal * skyRatio * 1.6
        project(next, next.stacked ? 0 : lift)

        skyDepth = focal * skyRatio
        const skyTop = restHeight + (horizon + height * 0.52) * skyRatio
        // Stop just under the water plane (y = 0) so the sky and veil do not shade hidden underwater pixels
        skyMidY = (skyTop - 1) / 2
        skyScaleX = width * 1.2 * skyRatio
        skyScaleY = skyTop + 1

        veilDepth = focal * veilRatio
        const veilTop = restHeight + (horizon + height * 0.52) * veilRatio
        veilMidY = (veilTop - 1) / 2
        veilScaleX = width * 1.2 * veilRatio
        veilScaleY = veilTop + 1

        starDepth = focal * starRatio
        for (let i = 0; i < stars.length; i++) {
            const star = stars[i]!
            const o = i * 3
            starPositions[o] = (star.x * width - width / 2) * starRatio
            starPositions[o + 1] = restHeight + (horizon - star.y * height) * starRatio
            starPositions[o + 2] = -starDepth
        }
        starMesh?.updateAttribute("position", starPositions)

        // The dome is laid out in rest pixels and scaled onto its plane like the stars
        fadeTop = horizon - height * 0.4
        fadeBottom = horizon - height * 0.13
        const nextDomeKey = `${Math.round(width)}x${Math.round(height)}:${Math.round(horizon)}`
        if (nextDomeKey !== domeKey && domeProg) {
            domeKey = nextDomeKey
            const built = buildDome({ width, height, horizon, fadeBottom })
            domeMesh?.dispose()
            domeMesh = createGeometryMesh(
                gl,
                domeProg,
                {
                    position: { data: built.attributes.position, size: 3 },
                    aBary: { data: built.attributes.aBary, size: 3 },
                    aHeights: { data: built.attributes.aHeights, size: 3 },
                    aCornersAB: { data: built.attributes.aCornersAB, size: 4 },
                    aCornerC: { data: built.attributes.aCornerC, size: 4 },
                    aPrimary: { data: built.attributes.aPrimary, size: 3 },
                    aMajor: { data: built.attributes.aMajor, size: 3 },
                    aSheen: { data: built.attributes.aSheen, size: 4 },
                    aCluster: { data: built.attributes.aCluster, size: 4 },
                    aHubGlow: { data: built.attributes.aHubGlow, size: 4 },
                },
                built.vertexCount,
                gl.TRIANGLES,
            )
        }

        const box = next.conductor
        twinX = box.left + box.width / 2 - width / 2
        twinY = restHeight + horizon - (box.top + box.height / 2)

        if (next.stacked) {
            cancelWarm()
            if (underwater) {
                underwater.dispose()
                underwater = null
            }
        } else {
            if (!wideReady) ensureWideReady()
            if (underwater) {
                underwater.resize(next, pixelRatio, focal, restHeight, cameraNear, cameraFar, lastDive, parts.stage)
                if (underwaterWantWarm && !underwater.warmed && reflectionTarget && lastDive <= 0.001) {
                    underwater.warm(quad, reflectionTarget, makeWarmRefractionDrawer())
                }
            }
        }

        // Exact hero CSS pixel X where the ribbon bead strikes the conductor's left silhouette bezel
        pulseHitPixel = veilFrame.pulseHitPixel

        companions.place(next, focal, restHeight, pixelRatio)
        dust?.place(next, focal, restHeight, pixelRatio)
        shootingStar?.place(next, focal, restHeight, starRatio)

        mat4ComposeWater(waterModelMat, 0, 0, -(skyDepth + 2) / 2, width * 1.2 * skyRatio, skyDepth - 2)
        hasWater = !next.stacked && height - horizon > 1
        if (hasWater) ensureReflectionTarget()
        syncReflectionTargetSize(next)
        waterBand = Math.max(1, height - horizon)
        return true
    }

    const setFace = (next: HTMLCanvasElement | null) => {
        if (next === faceCanvas) return
        faceTexture?.dispose()
        faceTexture = null
        faceCanvas = next
        lastFaceUploadAt = -Infinity
        underwater?.markRefractDirty()
        if (next) {
            faceTexture = createCanvasTexture(gl, next, { flipY: true, premultiplyAlpha: false, mipmaps: false })
        }
    }

    const render = (pose: Readonly<Pose>) => {
        if (!layout || released || !skyProg) return
        const box = layout.conductor
        const targetLift = layout.stacked ? 0 : pose.lift
        if (targetLift !== lift) project(layout, targetLift)
        const dive = pose.dive
        lastDive = dive

        // Trigger lazy underwater module download if the visitor starts diving before idle warmup ran
        if (!stillOnly && !layout.stacked && dive > 0.001 && !underwater) {
            ensureUnderwater(false)
        }
        // Lazily compile the tiny shootingStar program in wide live mode well before the first star at t >= 7.6s
        if (!stillOnly && !layout.stacked && pose.time >= 0.8 && !shootingStarProg) {
            ensureShootingStarProgram()
        }
        scrolls = pose.gliding || Math.abs(pose.heroTop - lastScroll) > 0.5
        lastScroll = pose.heroTop

        // One continuous physical plunge (zero cross-fade swap, zero dry-air UI swap):
        // - Phase 1 (0.001 < dive < 0.195): real live WebGL sky + real crisp DOM UI stay untouched above uwHorizonY while
        //   waterCamY compresses the Hero lake upward and submerge opens deep ocean cleanly below waterBotY
        // - Phase 2 (0.195 <= dive < 0.26): hand off 1:1 (snellT = 0) into DPR-crisp refractionTarget as water sweeps over npm
        // - Phase 3 (dive >= 0.26): submerge renders exclusively
        const uw = underwater && underwater.ready ? underwater : null
        const showSubmerge = Boolean(uw) && !layout.stacked && dive > 0.001
        const useSubmergeSky = showSubmerge && dive >= 0.195
        const fullSubmerge = showSubmerge && dive >= 0.26
        // Skip off-screen Snell refraction once the drowned ocean ceiling scrolls strictly above the viewport
        const needRefraction = useSubmergeSky && pose.horizonScreenY >= -8

        const refractCamY = Math.max(2, restHeight - pose.shiftY)
        const plungeT = layout.stacked ? 0 : Math.min(1, Math.max(0, dive / 0.24))
        const waterDrop = plungeT * plungeT * (3 - 2 * plungeT)
        const waterCamY = showSubmerge ? Math.max(2.5, refractCamY * (1 - 0.88 * waterDrop)) : refractCamY

        twinPosY = twinY - pose.bob - pose.sink
        twinTilt = pose.tilt
        twinScaleX = box.width * pose.breath
        twinScaleY = box.height * pose.breath

        const waterBreak = layout.stacked ? 0 : smoothstep(0.12, 0.24, dive)
        let phase1SubTopY = 0
        if (showSubmerge) {
            const botEase = waterDrop
            const visibleH = Math.max(1, layout.height + pose.heroTop)
            const waterBotBase = visibleH + (pose.horizonScreenY - visibleH) * botEase
            const botSineRaw = Math.sin(plungeT * Math.PI)
            const botSine = botSineRaw * botSineRaw
            const botAmp = Math.min(11, Math.max(5, layout.height * 0.008)) * botSine
            const meniscusFeather = 24 + 20 * plungeT
            phase1SubTopY = dive > 0.19 ? pose.horizonScreenY - 4 : Math.max(pose.horizonScreenY - 4, waterBotBase - botAmp - meniscusFeather - 4)
            waterBand = Math.max(waterBotBase - pose.horizonScreenY + botAmp * 1.15, Math.max(24, layout.height * 0.025))
        } else {
            waterBand = Math.max(1, layout.height - (layout.horizon - lift))
        }

        // Camera view & view-projection matrices for companion pointer projection
        mat4Translate(mainView, -pose.shiftX, -waterCamY, 0)
        mat4Multiply(mainViewProj, mainProj, mainView)

        pointer.x = pose.pointerX
        pointer.y = pose.pointerY
        pointer.notice = fullSubmerge ? 0 : pose.notice
        if (!layout.stacked) {
            // Keep companions anchored in the sky during dive instead of shooting upward and reversing mid-transition
            companions.update(pose.time, pose.drift, 0, pointer, mainViewProj)
        }
        dust?.update(pose.time)
        if (shootingStar && !fullSubmerge) shootingStar.update(pose.time)

        if (!stillOnly) {
            // Compensate the ribbon hit point for camera parallax difference between conductor (1x) and veil (1/veilRatio)
            // so the pulse bead always meets the mascot's exact visible left edge at arrivalTime(n) on any viewport
            const veilScale = Math.max(layout.width / 1600, layout.height / 1000)
            const minAbsorbSpan = Math.min(box.width * 0.18, 30 * veilScale) / layout.width
            const maxAbsorbSpan = (box.width * 0.5) / layout.width
            const hitEnd = (pulseHitPixel - pose.shiftX * (1 - 1 / veilRatio)) / layout.width
            placePulses(pose.time, hitEnd, pulseAlong, pulseStrength, minAbsorbSpan, maxAbsorbSpan)
            // A message that has just reached the conductor wells the water up under it
            const since = sinceArrival(pose.time)
            const arrival = pose.time - since
            if (hasWater && since >= 0 && since < 2 && Math.abs(arrival - lastArrival) > 0.01) {
                lastArrival = arrival
                startWave({ from: arrival + messageFall, power: 1.5, x: twinX, z: -focal, width: box.width * messageWidth, height: messageHeight, tilt: messageTilt, push: messagePush })
            }
            if (pose.touchFor < lastTouchFor) {
                const place = pressedPlace(pose, waterCamY)
                if (place) {
                    const width = (Math.min(84, Math.max(40, layout.height * pressWidth)) * -place.z) / focal
                    startWave({ from: pose.time - pose.touchFor, power: 1, ...place, width, height: pressHeight, tilt: pressTilt, push: pressPush })
                }
            }
            lastTouchFor = pose.touchFor
            layWaves(pose.time, waterCamY)
            splash[0] = twinX
            splash[1] = -focal
            const inWater = since - messageFall
            splash[2] = box.width * 0.2 + Math.max(0, inWater) * 160
            splash[3] = inWater >= 0 ? 0.7 * Math.exp(-inWater * 2.4) * Math.min(1, inWater / 0.06) : 0
            run[0] = Math.max(0, inWater - messagePush.builds / 2) * messagePush.speed * box.width * messageWidth
            // The light stays bright until it leaves the view to the sides
            run[1] = inWater >= 0 ? Math.min(1, inWater / 0.1) * 0.8 * Math.max(0, 1 - (run[0] / (layout.width * 0.85)) ** 4) : 0
            falling = since >= 0 && since < messageFall ? since / messageFall : -1
        }

        const liveFace = Boolean(faceTexture && faceCanvas && pose.drift > 0 && faceCanvas.width > 0 && faceCanvas.height > 0)
        let uploadedFace = false

        if (showSubmerge && uw) {
            uw.prepareFrame(
                parts.stage,
                layout,
                pose,
                refractCamY,
                focal,
                needRefraction,
                fullSubmerge,
                () => {
                    if (liveFace && faceTexture && faceCanvas) {
                        faceTexture.update(faceCanvas)
                        lastFaceUploadAt = pose.time
                        uploadedFace = true
                    }
                },
                makeRefractionDrawer(pose.time, pose.glow, liveFace),
            )
        } else if (uw) {
            uw.resetRestState(layout, restHeight, focal)
        }

        // Throttle cross-context live face uploads into the blurred 0.75x water reflection to ~30Hz on hardware (~6Hz software)
        const faceInterval = software ? 0.16 : 0.032
        if (
            liveFace &&
            faceTexture &&
            faceCanvas &&
            !uploadedFace &&
            !fullSubmerge &&
            hasWater &&
            waterBreak < 0.8 &&
            (pose.time - lastFaceUploadAt >= faceInterval || pose.time < lastFaceUploadAt)
        ) {
            faceTexture.update(faceCanvas)
            lastFaceUploadAt = pose.time
        }

        // Scissor off-screen top rows during both glides and manual scrolling, with a velocity-aware
        // safety margin on upward motion so compositor commits never expose an unrendered row
        const prevTop = prevHeroTop
        prevHeroTop = pose.heroTop
        const goingUp = pose.heroTop > prevTop + 0.5
        const scissorMargin = goingUp ? Math.max(128, Math.ceil((pose.heroTop - prevTop) * 3) + 64) : 32
        const rawScissorHeight = Math.max(1, Math.min(layout.height, Math.ceil(layout.height + pose.heroTop) + scissorMargin))
        const scissorBand = rawScissorHeight < layout.height && pose.heroTop < -scissorMargin

        gl.bindFramebuffer(gl.FRAMEBUFFER, null)
        gl.viewport(0, 0, canvas.width, canvas.height)
        if (scissorBand) {
            mainScissorPxH = Math.min(canvas.height, Math.ceil(rawScissorHeight * pixelRatio))
            gl.enable(gl.SCISSOR_TEST)
            gl.scissor(0, 0, canvas.width, mainScissorPxH)
        } else {
            mainScissorPxH = 0
            gl.disable(gl.SCISSOR_TEST)
        }

        if (fullSubmerge && uw) {
            gl.clear(gl.COLOR_BUFFER_BIT)
            uw.drawSubmerge(pose, layout, pixelRatio, true, wavesBelow(), quad)
        } else if (useSubmergeSky && uw) {
            // Crossing handoff: draw dissolving reflective water below horizon + refracting submerge overhead
            gl.clear(gl.COLOR_BUFFER_BIT)
            if (hasWater) drawWater(mainView, mainProj, pose.shiftX, waterCamY, pose.time, pose.dip, waterBreak, pose.glow, liveFace)
            uw.drawSubmerge(pose, layout, pixelRatio, true, wavesBelow(), quad)
        } else if (showSubmerge && uw) {
            // Phase 1 dry air: keep real live WebGL sky at refractCamY (matching real DOM UI 1:1),
            // then render the rising compressed Hero lake at waterCamY, then scissor submerge to the band below waterBotY
            mat4Translate(dryAirView, -pose.shiftX, -refractCamY, 0)
            gl.clear(gl.COLOR_BUFFER_BIT)
            drawMainAbove(dryAirView, mainProj, pose.time)
            if (hasWater) drawWater(mainView, mainProj, pose.shiftX, waterCamY, pose.time, pose.dip, waterBreak, pose.glow, liveFace)
            drawSpray(mainViewProj, pose.time)
            const subTopLocal = Math.max(0, Math.floor(phase1SubTopY - pose.heroTop))
            const rawSubH = Math.max(0, Math.min(layout.height, Math.ceil(layout.height - subTopLocal)))
            const rawSubPxH = Math.min(canvas.height, Math.ceil(rawSubH * pixelRatio))
            const subPxH = mainScissorPxH > 0 ? Math.min(rawSubPxH, mainScissorPxH) : rawSubPxH
            if (subPxH > 0) {
                gl.enable(gl.SCISSOR_TEST)
                gl.scissor(0, 0, canvas.width, subPxH)
                uw.drawSubmerge(pose, layout, pixelRatio, false, wavesBelow(), quad)
                if (scissorBand) {
                    gl.scissor(0, 0, canvas.width, mainScissorPxH)
                } else {
                    gl.disable(gl.SCISSOR_TEST)
                }
            }
        } else {
            gl.clear(gl.COLOR_BUFFER_BIT)
            drawMainAbove(mainView, mainProj, pose.time)
            if (hasWater) drawWater(mainView, mainProj, pose.shiftX, waterCamY, pose.time, pose.dip, waterBreak, pose.glow, liveFace)
            if (hasWater) drawSpray(mainViewProj, pose.time)
        }

        if (scissorBand) {
            gl.disable(gl.SCISSOR_TEST)
            mainScissorPxH = 0
        }
    }

    const load = async () => {
        const initialStacked = window.matchMedia(stackedQuery).matches
        const initialLayout = parts.stage.clientWidth > 0 && parts.stage.clientHeight > 0 ? measureHero(hero, parts) : null

        // Compile ONLY the shaders needed for Frame 1 on this layout and mode (4 stacked Still, 5 stacked Live, 7 wide Still, 8 wide Live)
        const specs: ProgramSpec[] = [
            { name: "sky", ...skyShader },
            { name: "stars", ...starShader },
            { name: "dome", ...domeShader },
            { name: "veil", ...veilShader },
        ]
        if (!stillOnly) specs.push({ name: "dust", ...dustShader })
        if (!initialStacked) {
            specs.push({ name: "twin", ...twinShader }, { name: "companion", ...companionShader }, { name: "water", ...waterShader })
        }

        let loadAborted = false
        let programsCommitted = false
        let compiledBatch: Record<string, GLProgram> | null = null
        const disposeBatch = (batch: Record<string, GLProgram> | null) => {
            if (!batch) return
            for (const prog of Object.values(batch)) prog.dispose()
        }
        const compiledPromise = createProgramBatch(gl, specs, { software, isCancelled: () => released })
        void compiledPromise.then(
            (res) => {
                if (loadAborted && !programsCommitted) {
                    disposeBatch(res)
                    return
                }
                compiledBatch = res
            },
            () => {},
        )

        // On stacked layouts, skip downloading mascot/waves/companions until the viewport ever widens
        const twinJob = initialStacked ? null : decodeTwinBitmaps()
        const heroIcons = new Map<string, HTMLImageElement>()
        if (!initialStacked) {
            for (const img of hero.querySelectorAll<HTMLImageElement>("[data-sky-icon]")) {
                const slug = img.dataset.skyIcon
                if (slug) heroIcons.set(slug, img)
            }
        }
        const companionsLoading = companions.load(companionLoader, parts.stage.clientHeight, scenePixelRatio(), heroIcons, initialLayout)
        void companionsLoading.then(
            (texs) => {
                if (loadAborted) {
                    for (const tex of texs) tex.dispose()
                }
            },
            () => {},
        )

        try {
            // Bake tileable fBm noise lazily while fetches and parallel shader compilation are underway
            const noiseData = getNoiseData()
            const [twinBitmaps, companionTextures, compiled] = await Promise.all([
                twinJob ? twinJob.promise : Promise.resolve(null),
                companionsLoading.catch(() => [] as CompanionTexture[]),
                compiledPromise,
            ])
            if (released) {
                loadAborted = true
                twinJob?.close()
                for (const tex of companionTextures) tex.dispose()
                for (const prog of Object.values(compiled)) prog.dispose()
                compiledBatch = null
                throw new Error("released")
            }

            skyProg = compiled.sky!
            starProg = compiled.stars!
            domeProg = compiled.dome!
            veilProg = compiled.veil!
            if (compiled.dust) {
                dustProg = compiled.dust
                dust = createDust(gl, dustProg)
            }
            if (compiled.twin && compiled.companion && compiled.water) {
                twinProg = compiled.twin
                companionProg = compiled.companion
                waterProg = compiled.water
                ensureReflectionTarget()
                wideReady = true
            }
            programsCommitted = true
            compiledBatch = null

            starMesh = createPointsMesh(
                gl,
                starProg,
                {
                    position: { data: starPositions, size: 3, dynamic: true },
                    aRadius: { data: starRadii, size: 1 },
                    aAlpha: { data: starAlphas, size: 1 },
                    aPhase: { data: starPhases, size: 1 },
                },
                stars.length,
            )

            noiseTexture = createDataTexture(gl, noiseData, noiseSize, noiseSize, {
                flipY: false,
                premultiplyAlpha: false,
                wrapS: gl.REPEAT,
                wrapT: gl.REPEAT,
                minFilter: gl.LINEAR,
                magFilter: gl.LINEAR,
                mipmaps: false,
            })

            // Upload decoded bitmaps to GPU, yielding between textures on software WebGL so no single upload loop blocks input
            let uploadStart = performance.now()
            const maybeYield = async () => {
                if (software && performance.now() - uploadStart >= 16) {
                    await yieldTask()
                    if (released) throw new Error("released")
                    uploadStart = performance.now()
                }
            }
            if (twinBitmaps) {
                mapTexture = uploadBitmapTexture(gl, twinBitmaps[0], { flipY: true, premultiplyAlpha: true, mipmaps: true })
                await maybeYield()
                if (twinBitmaps[1]) {
                    wavesTexture = uploadBitmapTexture(gl, twinBitmaps[1], { flipY: true, premultiplyAlpha: true, mipmaps: true })
                    await maybeYield()
                }
            }
            for (const tex of companionTextures) {
                tex.upload?.()
                await maybeYield()
            }

            // Hero Frame 1 draws zero text, so never block load() on document.fonts.ready;
            // if webfonts finish swapping later in live mode, re-measure companion bounds silently
            if (!stillOnly && typeof document !== "undefined" && document.fonts && document.fonts.status !== "loaded") {
                void document.fonts.ready.then(() => {
                    if (!released && layout) relayout()
                })
            }
        } catch (error) {
            loadAborted = true
            twinJob?.close()
            if (!programsCommitted) {
                disposeBatch(compiledBatch)
                compiledBatch = null
            }
            throw error
        }
    }

    const capture = (frame: HTMLCanvasElement) => {
        if (!layout || released || !canvas.width || !canvas.height) return
        if (frame.dataset.key === key && frame.width === canvas.width && frame.height === canvas.height) return
        if (frame.width !== canvas.width || frame.height !== canvas.height) {
            frame.width = canvas.width
            frame.height = canvas.height
        }
        const context = frame.getContext("2d", { alpha: false })
        if (!context) return
        // Same task as the render, so the drawing buffer still holds the frame
        context.drawImage(canvas, 0, 0)
        frame.dataset.key = key
    }

    const release = () => {
        if (released) return
        released = true
        cancelWarm()
        underwater?.dispose()
        underwater = null
        mapTexture?.dispose()
        mapTexture = null
        wavesTexture?.dispose()
        wavesTexture = null
        noiseTexture?.dispose()
        noiseTexture = null
        faceTexture?.dispose()
        faceTexture = null
        faceCanvas = null
        blankTexture.dispose()
        reflectionTarget?.dispose()
        reflectionTarget = null
        starMesh?.dispose()
        starMesh = null
        domeMesh?.dispose()
        domeMesh = null
        dust?.dispose()
        dust = null
        shootingStar?.dispose()
        companions.dispose()
        waterMesh.dispose()
        rippleRowsTexture?.dispose()
        spray?.dispose()
        sprayProg?.dispose()
        wavesProg?.dispose()
        quad.dispose()
        skyProg?.dispose()
        starProg?.dispose()
        domeProg?.dispose()
        veilProg?.dispose()
        dustProg?.dispose()
        twinProg?.dispose()
        companionProg?.dispose()
        waterProg?.dispose()
        shootingStarProg?.dispose()
        skyProg = null
        starProg = null
        domeProg = null
        veilProg = null
        dustProg = null
        twinProg = null
        companionProg = null
        waterProg = null
        shootingStarProg = null
        gl.getExtension("WEBGL_lose_context")?.loseContext()
        canvas.remove()
    }

    const repaintUi = () => {
        if (!layout || released || !underwater) return
        underwater.repaintUi(parts.stage, layout)
    }

    return {
        canvas,
        get layout() {
            return layout
        },
        software,
        get underwaterReady() {
            return Boolean(underwater && underwater.ready)
        },
        under: companions.under,
        loadParts: () => companions.loadParts(companionLoader),
        setInView: (visible: boolean) => companions.setInView(visible),
        load,
        warmUnderwater,
        cancelWarm,
        relayout,
        repaintUi,
        setFace,
        render,
        capture,
        release,
    }
}
