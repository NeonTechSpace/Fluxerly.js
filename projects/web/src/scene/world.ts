// The hero world: WebGL water with a planar reflection, the sky layers, the glass dome, stars,
// fine dust, a shooting star, the conductor's companions and the conductor twin. The live scene and the Still frame both draw
// it, so both show the same sky. It renders whatever pose it is given and owns no clock.
//
// Coordinates: the camera sits above the water at y = restHeight and looks down -z.
// The conductor twin sits at depth `focal`, where one world unit equals one CSS pixel,
// so DOM measurements map straight into the scene. Each backdrop layer sits at its own
// multiple of that depth, which sets how far it moves when the camera shifts.

import {
    AdditiveBlending,
    BufferAttribute,
    BufferGeometry,
    CanvasTexture,
    DataTexture,
    DoubleSide,
    LinearFilter,
    LinearMipmapLinearFilter,
    Matrix4,
    Mesh,
    NormalBlending,
    PerspectiveCamera,
    Plane,
    PlaneGeometry,
    Points,
    RepeatWrapping,
    RGBAFormat,
    Scene,
    ShaderMaterial,
    Texture,
    TextureLoader,
    UniformsUtils,
    UnsignedByteType,
    Vector2,
    Vector3,
    Vector4,
    WebGLRenderer,
    WebGLRenderTarget,
} from "three"
import { faceArt, mascotArt } from "../lib/art"
import { createStars } from "../lib/stars"
import { createCompanions, type PointerView, type Under } from "./companions"
import { buildDome } from "./dome"
import { createDust } from "./dust"
import { createHeroUiTwin } from "./hero-ui-twin"
import { computeVeilFrame, findHeroParts, measureHero, underwaterFrame, UW_K_ARCH, UW_PITCH_TILT, type HeroLayout } from "./layout"
import { placePulses, ringSeconds, sinceArrival } from "./pulses"
import { createShootingStar } from "./shooting-star"
import { domeShader, skyShader, starShader, submergeShader, twinShader, veilShader, waterShader } from "./shaders"
import { frameKey, scenePixelRatio } from "./still-frame"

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
}

// The pose the Still frame shows and the live scene starts from
export const restPose: Readonly<Pose> = { time: 0, bob: 0, breath: 1, shiftX: 0, shiftY: 0, lift: 0, dip: 0, dive: 0, horizonScreenY: 0, scrollY: 0, heroTop: 0, drownedBand: 0, gliding: false, sink: 0, tilt: 0, glow: 0, drift: 0, notice: 0, pointerX: 0, pointerY: 0 }

export interface World {
    readonly canvas: HTMLCanvasElement
    readonly layout: HeroLayout | null
    // True when the WebGL context is backed by a CPU software rasterizer (e.g. SwiftShader, llvmpipe)
    readonly software: boolean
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
const softwareRendererPattern = /SwiftShader|llvmpipe|Software Rasterizer|Microsoft Basic Render Driver|Apple Software Renderer/i

function detectSoftwareRenderer(gl: WebGLRenderingContext | WebGL2RenderingContext): boolean {
    try {
        const debugInfo = gl.getExtension("WEBGL_debug_renderer_info")
        const rendererName = String(
            (debugInfo ? gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) ?? "",
        )
        return softwareRendererPattern.test(rendererName)
    } catch {
        return false
    }
}

const yieldTask = () => new Promise<void>((done) => window.setTimeout(done, 0))
// The ring a message leaves on the water under the conductor: its radius as shares of the conductor
// width as it starts and as it fades
const ringFrom = 0.12
const ringTo = 1.3

// Layers: the twin is seen only by the reflection camera, the stars and the dome only by the main camera,
// and the underwater submerge pass sits on its own layer so full-dive frames render only it without touching
// any per-mesh visibility flags owned by companions.place() or shootingStar.update()
const twinLayer = 1
const skyLayer = 2
const submergeLayer = 3
const refractionUiLayer = 4
const waterLayer = 5

const smoothstep = (edge0: number, edge1: number, x: number) => {
    const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)))
    return t * t * (3 - 2 * t)
}

const noiseSize = 128
const noiseBasePeriod = 16
let cachedNoiseData: Uint8Array<ArrayBuffer> | null = null
let preloadedWavesGlow: HTMLImageElement | null = null

export function preloadWavesGlow(): HTMLImageElement | null {
    if (!preloadedWavesGlow && typeof Image !== "undefined") {
        const img = new Image()
        img.decoding = "async"
        img.src = mascotArt.wavesSmall
        preloadedWavesGlow = img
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
function getNoiseData(): Uint8Array<ArrayBuffer> {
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
    // so it skips allocating the refraction render target and compiling the submerge shader
    readonly still?: boolean
    // Pre-started waves-glow image so world.load() never waits on a sequential fetch
    readonly wavesImage?: HTMLImageElement | null
}

export function createWorld(hero: HTMLElement, options: WorldOptions = {}): World | null {
    const stillOnly = Boolean(options.still)
    const parts = findHeroParts(hero)
    if (!parts) return null

    const canvas = document.createElement("canvas")
    let renderer: WebGLRenderer
    try {
        renderer = new WebGLRenderer({ canvas, antialias: false, alpha: false, depth: false, stencil: false, powerPreference: "high-performance" })
    } catch {
        return null
    }
    const software = detectSoftwareRenderer(renderer.getContext())
    renderer.setClearColor(0x02040c, 1)

    const scene = new Scene()
    const camera = new PerspectiveCamera()
    const plane = new PlaneGeometry(1, 1)
    const size = new Vector2()
    const artSize = new Vector2()
    const artLeft = { value: 0 }
    const artTop = { value: 0 }
    const pulseAlong = new Vector3(-1, -1, -1)
    const pulseStrength = new Vector3()

    let noiseTexture: DataTexture | null = null

    const backdropUniforms = (ratio: number) => ({
        uSize: { value: size },
        uHorizon: { value: 0 },
        uTime: { value: 0 },
        uHalfWidth: { value: 0 },
        uRestHeight: { value: 0 },
        uDepthRatio: { value: ratio },
        uNoise: { value: null as DataTexture | null },
    })

    // Far void and the horizon light
    const sky = new Mesh(
        plane,
        new ShaderMaterial({
            ...skyShader,
            uniforms: { ...backdropUniforms(skyRatio), uHairlineFade: { value: 1 }, uHorizonGlow: { value: 1 } },
            depthTest: false,
            depthWrite: false,
        }),
    )
    sky.renderOrder = 0
    sky.frustumCulled = false
    scene.add(sky)

    // Stars share their layout with the still sky
    const stars = createStars()
    const starGeometry = new BufferGeometry()
    starGeometry.setAttribute("position", new BufferAttribute(new Float32Array(stars.length * 3), 3))
    starGeometry.setAttribute("aRadius", new BufferAttribute(Float32Array.from(stars, (star) => star.r), 1))
    starGeometry.setAttribute("aAlpha", new BufferAttribute(Float32Array.from(stars, (star) => star.a), 1))
    starGeometry.setAttribute("aPhase", new BufferAttribute(Float32Array.from(stars, (star) => star.phase), 1))
    const starMaterial = new ShaderMaterial({
        ...starShader,
        uniforms: { uPixelRatio: { value: 1 }, uTime: { value: 0 }, uTwinkle: { value: 1 } },
        transparent: true,
        blending: AdditiveBlending,
        premultipliedAlpha: true,
        depthTest: false,
        depthWrite: false,
    })
    const starPoints = new Points(starGeometry, starMaterial)
    starPoints.layers.set(skyLayer)
    starPoints.renderOrder = 1
    starPoints.frustumCulled = false
    scene.add(starPoints)

    // The glass dome. Its geometry follows the layout, so it is rebuilt on resize
    const domeMaterial = new ShaderMaterial({
        ...domeShader,
        uniforms: {
            uHalfWidth: { value: 0 },
            uHorizon: { value: 0 },
            uFadeTop: { value: 0 },
            uFadeBottom: { value: 0 },
            uTime: { value: 0 },
            uPulseAlong: { value: pulseAlong },
            uPulseStrength: { value: pulseStrength },
        },
        transparent: true,
        blending: AdditiveBlending,
        premultipliedAlpha: true,
        depthTest: false,
        depthWrite: false,
        // Seen from inside, the panes wind the other way
        side: DoubleSide,
    })
    const dome = new Mesh(new BufferGeometry(), domeMaterial)
    dome.layers.set(skyLayer)
    dome.renderOrder = 2
    dome.frustumCulled = false
    scene.add(dome)
    let domeKey = ""

    // Nebula and ribbon, nearer than the stars and seen by the water
    const veil = new Mesh(
        plane,
        new ShaderMaterial({
            ...veilShader,
            uniforms: { ...backdropUniforms(veilRatio), uArtSize: { value: artSize }, uArtLeft: artLeft, uArtTop: artTop, uPulseAlong: { value: pulseAlong }, uPulseStrength: { value: pulseStrength } },
            transparent: true,
            blending: AdditiveBlending,
            premultipliedAlpha: true,
            depthTest: false,
            depthWrite: false,
        }),
    )
    veil.renderOrder = 3
    veil.frustumCulled = false
    scene.add(veil)

    // The conductor twin renders into the planar water reflection and underwater Snell's Window refraction
    const faceRect = new Vector4(
        faceArt.slot.left / mascotArt.width,
        1 - (faceArt.slot.top + faceArt.slot.height) / mascotArt.height,
        faceArt.slot.width / mascotArt.width,
        faceArt.slot.height / mascotArt.height,
    )
    let faceCanvas: HTMLCanvasElement | null = null
    let faceTexture: CanvasTexture | null = null
    const twinMaterial = new ShaderMaterial({
        ...twinShader,
        uniforms: {
            uMap: { value: null },
            uWaves: { value: null },
            uFace: { value: null },
            uFaceRect: { value: faceRect },
            uHasFace: { value: 0 },
            uGlow: { value: 0 },
            uAlpha: { value: 1 },
        },
        transparent: true,
        blending: NormalBlending,
        premultipliedAlpha: true,
        depthTest: false,
        depthWrite: false,
    })
    const twin = new Mesh(plane, twinMaterial)
    twin.layers.set(twinLayer)
    twin.renderOrder = 4
    twin.frustumCulled = false
    scene.add(twin)

    // Snapshot of the Hero's wordmark, tagline, CTA pills and npm install bar on the Conductor's plane,
    // visible only to refractionCamera so looking back up from underwater reveals the entire Hero
    const heroUiTwin = stillOnly ? null : createHeroUiTwin(plane, refractionUiLayer)
    if (heroUiTwin) scene.add(heroUiTwin.mesh)

    // The conductor's companions. Far ones are hidden from the water like the stars
    const companions = createCompanions(plane, { far: farRatio, mid: midRatio, near: nearRatio }, { far: skyLayer, mid: 0, near: 0 })
    for (const mesh of companions.meshes) scene.add(mesh)
    const pointer: PointerView = { x: 0, y: 0, notice: 0 }

    // Dust drifting in the sky and the shooting star, both only seen by the main camera
    const dust = createDust(size, skyLayer)
    scene.add(dust.points)
    const shootingStar = createShootingStar(plane, skyLayer)
    scene.add(shootingStar.mesh)

    // Water with a planar reflection of everything above, except the stars and the dome. Uses an 8-bit
    // color-only render target scissored to the visible water band, skipping depth and hidden rows above the horizon
    const reflectionTarget = new WebGLRenderTarget(1, 1, {
        type: UnsignedByteType,
        depthBuffer: false,
        stencilBuffer: false,
        samples: 0,
    })
    const textureMatrix = new Matrix4()
    const waterMaterial = new ShaderMaterial({
        name: waterShader.name,
        uniforms: UniformsUtils.clone(waterShader.uniforms),
        vertexShader: waterShader.vertexShader,
        fragmentShader: waterShader.fragmentShader,
        depthTest: false,
        depthWrite: false,
    })
    const waterUniforms = waterMaterial.uniforms
    waterUniforms.tDiffuse!.value = reflectionTarget.texture
    waterUniforms.textureMatrix!.value = textureMatrix
    waterUniforms.uSize!.value = size
    waterUniforms.uTexel!.value = new Vector2()
    const ring = new Vector4()
    waterUniforms.uRing!.value = ring

    const water = new Mesh(plane, waterMaterial)
    water.layers.set(waterLayer)
    water.rotation.x = -Math.PI / 2
    water.renderOrder = 5
    water.frustumCulled = false
    scene.add(water)

    // Dedicated target for underwater looking-up refraction, allocated lazily only on wide non-Still layouts
    // and right-sized up to 2560x1280 in relayout() with bilinear filtering and no mipmap generation
    let refractionTarget: WebGLRenderTarget | null = null

    // Full-screen 3D underwater plunge pass (hidden at rest scrollY = 0 for zero idle overhead).
    // Renders organic wave-broken submersion, Snell's Window refraction of the live above-water world,
    // silky Total Internal Reflection wave undersides, downwelling surface light rays and seamless handoff into Night
    const submergeMaterial = stillOnly
        ? null
        : new ShaderMaterial({
              name: submergeShader.name,
              uniforms: UniformsUtils.clone(submergeShader.uniforms),
              vertexShader: submergeShader.vertexShader,
              fragmentShader: submergeShader.fragmentShader,
              transparent: true,
              blending: NormalBlending,
              depthTest: false,
              depthWrite: false,
          })
    const submergeUniforms = submergeMaterial?.uniforms ?? null
    if (submergeUniforms) {
        submergeUniforms.uSize!.value = size
        submergeUniforms.uRing!.value = ring
    }
    const ensureRefractionTarget = () => {
        if (stillOnly || released) return null
        if (!refractionTarget) {
            refractionTarget = new WebGLRenderTarget(1, 1, {
                type: UnsignedByteType,
                minFilter: LinearFilter,
                magFilter: LinearFilter,
                generateMipmaps: false,
                depthBuffer: false,
                stencilBuffer: false,
                samples: 0,
            })
            if (submergeUniforms) submergeUniforms.tAbove!.value = refractionTarget.texture
        }
        return refractionTarget
    }
    const submergeMesh = submergeMaterial ? new Mesh(plane, submergeMaterial) : null
    if (submergeMesh) {
        submergeMesh.layers.set(submergeLayer)
        submergeMesh.renderOrder = 10
        submergeMesh.frustumCulled = false
        submergeMesh.visible = false
        scene.add(submergeMesh)
    }

    const reflectionCamera = new PerspectiveCamera()
    reflectionCamera.layers.set(0)
    reflectionCamera.layers.enable(twinLayer)
    const refractionCamera = stillOnly ? null : new PerspectiveCamera()
    if (refractionCamera) {
        // Refract the full above-water sky, companions, Hero UI snapshot and floating Conductor twin
        refractionCamera.layers.set(0)
        refractionCamera.layers.enable(skyLayer)
        refractionCamera.layers.enable(twinLayer)
        refractionCamera.layers.enable(refractionUiLayer)
    }
    camera.layers.set(0)
    camera.layers.enable(skyLayer)
    camera.layers.enable(waterLayer)

    // Scratch math objects for the planar reflection pass, allocated once
    const reflectorPlane = new Plane()
    const reflectorNormal = new Vector3()
    const reflectorWorldPosition = new Vector3()
    const cameraWorldPosition = new Vector3()
    const rotationMatrix = new Matrix4()
    const lookAtPosition = new Vector3()
    const clipPlane = new Vector4()
    const view = new Vector3()
    const target = new Vector3()
    const q = new Vector4()

    let layout: HeroLayout | null = null
    let refractionWarmed = false
    let warmStarted = false
    let warmRaf = 0
    let heroUiTwinHeight = 1
    let uiDirty = true
    let uiRepaintRaf = 0
    let lastDive = 0
    let cachedFrameBand = -1
    let cachedFrame: ReturnType<typeof underwaterFrame> | null = null
    let mainScissorHeight = 0
    let prevHeroTop = 0
    let refractDirty = true
    let lastRefractAt = -Infinity
    let lastRefractShiftX = Number.NaN
    let lastRefractHeroTop = Number.NaN
    let lastRefractSettled = false
    let lastFaceUploadAt = -Infinity
    let restHeight = 0
    let focal = 1
    let twinX = 0
    let twinY = 0
    let lift = 0
    let pulseHitPixel = 0
    let key = ""
    let textures: Texture[] = []
    let released = false

    const paintUiNow = () => {
        if (!layout || released || !heroUiTwin) return
        uiDirty = false
        refractDirty = true
        heroUiTwin.paint(parts.stage, layout.width, heroUiTwinHeight)
        renderer.initTexture(heroUiTwin.texture)
    }

    const updateRefractionProjection = (next: HeroLayout) => {
        if (!refractionCamera) return
        const near = camera.near
        const skyPadBot = next.height * 0.02
        refractionCamera.far = camera.far
        refractionCamera.projectionMatrix.makePerspective(
            (-next.width / 2 / focal) * near,
            (next.width / 2 / focal) * near,
            (next.horizon / focal) * near,
            (-skyPadBot / focal) * near,
            near,
            camera.far,
        )
    }

    water.onBeforeRender = (activeRenderer, activeScene, activeCamera) => {
        if (!layout) return
        // Once mirror finishes dissolving (uSubmerge >= 0.80), planar mirror weight is 0 so skip the reflection pass
        if ((waterUniforms.uSubmerge!.value as number) >= 0.8) return
        // Only the band from the bottom of the screen up to the horizon (plus ripple, ring and blur margin) is sampled
        const waterShare = Math.max(0, 1 - (layout.horizon - lift) / layout.height)
        if (waterShare <= 0) return

        reflectorWorldPosition.setFromMatrixPosition(water.matrixWorld)
        cameraWorldPosition.setFromMatrixPosition(activeCamera.matrixWorld)
        rotationMatrix.extractRotation(water.matrixWorld)

        reflectorNormal.set(0, 0, 1).applyMatrix4(rotationMatrix)
        view.subVectors(reflectorWorldPosition, cameraWorldPosition)
        if (view.dot(reflectorNormal) > 0) return

        view.reflect(reflectorNormal).negate().add(reflectorWorldPosition)
        rotationMatrix.extractRotation(activeCamera.matrixWorld)
        lookAtPosition.set(0, 0, -1).applyMatrix4(rotationMatrix).add(cameraWorldPosition)

        target.subVectors(reflectorWorldPosition, lookAtPosition).reflect(reflectorNormal).negate().add(reflectorWorldPosition)

        reflectionCamera.position.copy(view)
        reflectionCamera.up.set(0, 1, 0).applyMatrix4(rotationMatrix).reflect(reflectorNormal)
        reflectionCamera.lookAt(target)
        reflectionCamera.far = (activeCamera as PerspectiveCamera).far
        reflectionCamera.updateMatrixWorld()
        reflectionCamera.projectionMatrix.copy(activeCamera.projectionMatrix)

        textureMatrix.set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1)
        textureMatrix.multiply(reflectionCamera.projectionMatrix)
        textureMatrix.multiply(reflectionCamera.matrixWorldInverse)
        textureMatrix.multiply(water.matrixWorld)

        // Oblique near clip plane on the water plane, matching Three.js Reflector
        reflectorPlane.setFromNormalAndCoplanarPoint(reflectorNormal, reflectorWorldPosition)
        reflectorPlane.applyMatrix4(reflectionCamera.matrixWorldInverse)
        clipPlane.set(reflectorPlane.normal.x, reflectorPlane.normal.y, reflectorPlane.normal.z, reflectorPlane.constant)

        const projection = reflectionCamera.projectionMatrix
        const elements = projection.elements
        q.x = (Math.sign(clipPlane.x) + elements[8]!) / elements[0]!
        q.y = (Math.sign(clipPlane.y) + elements[9]!) / elements[5]!
        q.z = -1
        q.w = (1 + elements[10]!) / elements[14]!
        clipPlane.multiplyScalar(2 / clipPlane.dot(q))
        elements[2] = clipPlane.x
        elements[6] = clipPlane.y
        elements[10] = clipPlane.z + 1
        elements[14] = clipPlane.w

        const rtWidth = reflectionTarget.width
        const rtHeight = reflectionTarget.height
        const scissorHeight = Math.min(rtHeight, Math.ceil((waterShare + 0.05) * rtHeight) + 10)
        reflectionTarget.scissor.set(0, 0, rtWidth, scissorHeight)
        reflectionTarget.scissorTest = true

        water.visible = false
        if (mainScissorHeight > 0) activeRenderer.setScissorTest(false)
        const currentRenderTarget = activeRenderer.getRenderTarget()
        const currentXrEnabled = activeRenderer.xr.enabled
        const currentShadowAutoUpdate = activeRenderer.shadowMap.autoUpdate
        activeRenderer.xr.enabled = false
        activeRenderer.shadowMap.autoUpdate = false
        activeRenderer.setRenderTarget(reflectionTarget)
        if (activeRenderer.autoClear === false) activeRenderer.clear()
        activeRenderer.render(activeScene, reflectionCamera)
        activeRenderer.xr.enabled = currentXrEnabled
        activeRenderer.shadowMap.autoUpdate = currentShadowAutoUpdate
        activeRenderer.setRenderTarget(currentRenderTarget)
        if (mainScissorHeight > 0) {
            activeRenderer.setScissorTest(true)
            activeRenderer.setScissor(0, 0, layout.width, mainScissorHeight)
        }
        water.visible = true
    }

    // Off-center frustum: the horizon sits at its CSS line, not mid screen, raised by the given pixels
    const project = (next: HeroLayout, by: number) => {
        const { width, height, horizon } = next
        const near = camera.near
        lift = by
        camera.projectionMatrix.makePerspective(
            (-width / 2 / focal) * near,
            (width / 2 / focal) * near,
            ((horizon - by) / focal) * near,
            (-(height - horizon + by) / focal) * near,
            near,
            camera.far,
        )
        camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert()
        waterUniforms.uHorizon!.value = horizon - by
    }

    const placeBackdrop = (mesh: Mesh, ratio: number, next: HeroLayout) => {
        const depth = focal * ratio
        const top = restHeight + (next.horizon + next.height * 0.52) * ratio
        // Stop just under the water plane (y = 0) so the sky and veil do not shade hidden underwater pixels
        const bottom = -1
        mesh.position.set(0, (top + bottom) / 2, -depth)
        mesh.scale.set(next.width * 1.2 * ratio, top - bottom, 1)
        const uniforms = (mesh.material as ShaderMaterial).uniforms
        uniforms.uHorizon!.value = next.horizon
        uniforms.uHalfWidth!.value = next.width / 2
        uniforms.uRestHeight!.value = restHeight
    }

    const relayout = () => {
        if (released) return false
        const next = measureHero(hero, parts)
        if (next.width < 1 || next.height < 1) return false
        layout = next
        const { width, height, horizon } = next
        const baseRatio = software ? Math.min(scenePixelRatio(), softwareMaxPixelRatio) : scenePixelRatio()
        const sceneBudget = software ? softwareMaxScenePixels : maxScenePixels
        const pixelRatio = Math.min(baseRatio, Math.sqrt(sceneBudget / Math.max(1, width * height)))
        focal = focalScale * height
        restHeight = next.waterLine - horizon
        key = frameKey(width, height)

        if (renderer.getPixelRatio() !== pixelRatio) renderer.setPixelRatio(pixelRatio)
        renderer.setSize(width, height, false)
        size.set(width, height)
        const veilFrame = computeVeilFrame(width, height, next.conductor, next.centeredConductor)
        artSize.set(veilFrame.artWidth, veilFrame.artHeight)
        artLeft.value = veilFrame.artLeft
        artTop.value = veilFrame.artTop
        camera.near = 1
        camera.far = focal * skyRatio * 1.6
        project(next, next.stacked ? 0 : lift)

        placeBackdrop(sky, skyRatio, next)
        placeBackdrop(veil, veilRatio, next)

        const starDepth = focal * starRatio
        const positions = starGeometry.getAttribute("position") as BufferAttribute
        stars.forEach((star, i) => {
            positions.setXYZ(i, (star.x * width - width / 2) * starRatio, restHeight + (horizon - star.y * height) * starRatio, -starDepth)
        })
        positions.needsUpdate = true
        starMaterial.uniforms.uPixelRatio!.value = pixelRatio

        // The dome is laid out in rest pixels and scaled onto its plane like the stars
        const fadeTop = horizon - height * 0.4
        const fadeBottom = horizon - height * 0.13
        const nextDomeKey = `${Math.round(width)}x${Math.round(height)}:${Math.round(horizon)}`
        if (nextDomeKey !== domeKey) {
            domeKey = nextDomeKey
            const built = buildDome({ width, height, horizon, fadeBottom })
            dome.geometry.dispose()
            dome.geometry = built.geometry
        }
        dome.position.set(0, restHeight, -starDepth)
        dome.scale.set(starRatio, starRatio, 1)
        domeMaterial.uniforms.uHalfWidth!.value = width / 2
        domeMaterial.uniforms.uHorizon!.value = horizon
        domeMaterial.uniforms.uFadeTop!.value = fadeTop
        domeMaterial.uniforms.uFadeBottom!.value = fadeBottom

        const box = next.conductor
        twinX = box.left + box.width / 2 - width / 2
        twinY = restHeight + horizon - (box.top + box.height / 2)
        cachedFrameBand = -1
        cachedFrame = null
        const skyPadBot = height * 0.02
        const skyFrustumH = horizon + skyPadBot
        heroUiTwinHeight = Math.min(height, Math.ceil(Math.max(horizon + Math.max(16, height * 0.02), next.waterLine + 12)))
        if (next.stacked) {
            cancelWarm()
            if (uiRepaintRaf) {
                cancelAnimationFrame(uiRepaintRaf)
                uiRepaintRaf = 0
            }
            if (refractionTarget) {
                refractionTarget.dispose()
                refractionTarget = null
                refractionWarmed = false
                warmStarted = false
                if (submergeUniforms) submergeUniforms.tAbove!.value = null
            }
            if (submergeMesh) submergeMesh.visible = false
        }
        if (heroUiTwin) {
            heroUiTwin.mesh.position.set(0, restHeight + horizon - heroUiTwinHeight / 2, -focal)
            heroUiTwin.mesh.scale.set(width, heroUiTwinHeight, 1)
            uiDirty = true
            if (!next.stacked && refractionWarmed) {
                if (lastDive > 0.001) {
                    paintUiNow()
                } else if (!uiRepaintRaf) {
                    uiRepaintRaf = requestAnimationFrame(() => {
                        uiRepaintRaf = 0
                        if (uiDirty && !released && layout && !layout.stacked) paintUiNow()
                    })
                }
            }
        }
        // Exact hero CSS pixel X where the ribbon bead strikes the conductor's left silhouette bezel
        pulseHitPixel = veilFrame.pulseHitPixel

        companions.place(next, focal, restHeight, pixelRatio)
        dust.place(next, focal, restHeight, pixelRatio)
        shootingStar.place(next, focal, restHeight, starRatio)

        const skyDepth = focal * skyRatio
        water.position.set(0, 0, -(skyDepth + 2) / 2)
        water.scale.set(width * 1.2 * skyRatio, skyDepth - 2, 1)
        const hasWater = !next.stacked && height - horizon > 1
        sky.material.uniforms.uHorizonGlow!.value = hasWater ? 1 : 0
        if (hasWater) {
            const activeReflScale = software ? softwareReflectionScale : reflectionScale
            const reflBudget = software ? softwareMaxReflectionPixels : maxReflectionPixels
            const rawReflW = width * pixelRatio * activeReflScale
            const rawReflH = height * pixelRatio * activeReflScale
            const reflBudgetScale = Math.min(1, Math.sqrt(reflBudget / Math.max(1, rawReflW * rawReflH)))
            const targetWidth = Math.max(1, Math.round(rawReflW * reflBudgetScale))
            const targetHeight = Math.max(1, Math.round(rawReflH * reflBudgetScale))
            if (reflectionTarget.width !== targetWidth || reflectionTarget.height !== targetHeight) {
                reflectionTarget.setSize(targetWidth, targetHeight)
            }
            ;(waterUniforms.uTexel!.value as Vector2).set(1 / targetWidth, 1 / targetHeight)
        } else {
            if (reflectionTarget.width !== 1 || reflectionTarget.height !== 1) reflectionTarget.setSize(1, 1)
            ;(waterUniforms.uTexel!.value as Vector2).set(1, 1)
        }
        waterUniforms.uPixelRatio!.value = pixelRatio
        waterUniforms.uFocal!.value = focal
        waterUniforms.uWaterBand!.value = Math.max(1, height - horizon)
        if (!next.stacked && !stillOnly) {
            const target = ensureRefractionTarget()
            if (target) {
                const maxTex = Math.min(4096, renderer.capabilities.maxTextureSize || 4096)
                const refW = Math.min(2560, maxTex, Math.max(512, (Math.round(width * pixelRatio) + 1) & ~1))
                const refH = Math.min(1280, maxTex, Math.max(256, (Math.round(skyFrustumH * pixelRatio) + 1) & ~1))
                if (target.width !== refW || target.height !== refH) {
                    target.setSize(refW, refH)
                }
                refractDirty = true
            }
            updateRefractionProjection(next)
        }
        if (submergeUniforms) {
            submergeUniforms.uPixelRatio!.value = pixelRatio
            submergeUniforms.uSkyHorizon!.value = horizon
            submergeUniforms.uSkyFrustumH!.value = skyFrustumH
            submergeUniforms.uSkyPadBot!.value = skyPadBot
            submergeUniforms.uConductorX!.value = (next.conductor.left + next.conductor.width / 2) / width
        }
        return true
    }

    const cancelWarm = () => {
        if (warmRaf) {
            cancelAnimationFrame(warmRaf)
            warmRaf = 0
        }
        if (!refractionWarmed) warmStarted = false
    }

    const warmUnderwater = () => {
        if (released || stillOnly || warmStarted || refractionWarmed || !layout || layout.stacked || !refractionTarget || !refractionCamera || !submergeMesh || !submergeUniforms) {
            return
        }
        warmStarted = true
        // Spread underwater UI paint, shader compile and 1x1 PSO warm across 3 frames after hero-ready
        warmRaf = requestAnimationFrame(() => {
            warmRaf = 0
            if (released || refractionWarmed || !layout || layout.stacked) return
            if (uiDirty && heroUiTwin) paintUiNow()
            warmRaf = requestAnimationFrame(() => {
                warmRaf = 0
                if (released || refractionWarmed || !layout || layout.stacked || !refractionTarget || !refractionCamera) return
                const box = layout.conductor
                const dustWasVisible = dust.points.visible
                const starWasVisible = shootingStar.mesh.visible
                const submergeWasVisible = submergeMesh.visible
                water.visible = false
                dust.points.visible = false
                shootingStar.mesh.visible = false
                submergeMesh.visible = false
                twin.position.set(twinX, twinY, -focal)
                twin.rotation.z = 0
                twin.scale.set(box.width, box.height, 1)
                twinMaterial.uniforms.uAlpha!.value = 1
                refractionCamera.position.set(0, restHeight, 0)
                refractionCamera.lookAt(0, restHeight, -1)
                refractionCamera.updateMatrixWorld()
                const currentRenderTarget = renderer.getRenderTarget()
                renderer.setRenderTarget(refractionTarget)
                if (renderer.autoClear === false) renderer.clear()
                renderer.render(scene, refractionCamera)
                renderer.setRenderTarget(currentRenderTarget)
                water.visible = true
                dust.points.visible = dustWasVisible
                shootingStar.mesh.visible = starWasVisible
                submergeMesh.visible = submergeWasVisible
                warmRaf = requestAnimationFrame(() => {
                    warmRaf = 0
                    if (released || refractionWarmed || !layout || layout.stacked || !submergeMesh || !submergeUniforms) return
                    refractionWarmed = true
                    const wasVisible = submergeMesh.visible
                    submergeMesh.visible = true
                    submergeUniforms.uTime!.value = 0.01
                    submergeUniforms.uDive!.value = 0.85
                    submergeUniforms.uShowSky!.value = 1
                    submergeUniforms.uHorScreenY!.value = layout.height * 0.24
                    submergeUniforms.uLandHorY!.value = layout.height * 0.24
                    submergeUniforms.uHeroTop!.value = 0
                    submergeUniforms.uShiftX!.value = 0
                    const activeTarget = renderer.getRenderTarget()
                    const prevScissorTest = reflectionTarget.scissorTest
                    const prevScissor = reflectionTarget.scissor.clone()
                    reflectionTarget.scissor.set(0, 0, 1, 1)
                    reflectionTarget.scissorTest = true
                    renderer.setRenderTarget(reflectionTarget)
                    camera.layers.set(submergeLayer)
                    renderer.render(scene, camera)
                    reflectionTarget.scissor.copy(prevScissor)
                    reflectionTarget.scissorTest = prevScissorTest
                    renderer.setRenderTarget(activeTarget)
                    camera.layers.set(0)
                    camera.layers.enable(skyLayer)
                    camera.layers.enable(waterLayer)
                    submergeMesh.visible = wasVisible
                })
            })
        })
    }

    const setFace = (next: HTMLCanvasElement | null) => {
        if (next === faceCanvas) return
        faceTexture?.dispose()
        faceTexture = null
        faceCanvas = next
        refractDirty = true
        if (next) {
            const tex = new CanvasTexture(next)
            tex.minFilter = LinearFilter
            tex.magFilter = LinearFilter
            tex.generateMipmaps = false
            tex.premultiplyAlpha = false
            faceTexture = tex
            twinMaterial.uniforms.uFace!.value = tex
        } else {
            twinMaterial.uniforms.uFace!.value = null
            twinMaterial.uniforms.uHasFace!.value = 0
        }
    }

    const render = (pose: Readonly<Pose>) => {
        if (!layout || released) return
        const box = layout.conductor
        const targetLift = layout.stacked ? 0 : pose.lift
        if (targetLift !== lift) project(layout, targetLift)
        const dive = pose.dive
        lastDive = dive
        // One continuous physical plunge (zero cross-fade swap, zero dry-air UI swap):
        // - Phase 1 (0.001 < dive < 0.195): real live WebGL sky + real crisp DOM UI stay untouched above uwHorizonY while
        //   waterCamY compresses the Hero lake upward and submergeMesh opens deep ocean cleanly below waterBotY
        // - Phase 2 (0.195 <= dive < 0.26): hand off 1:1 (snellT = 0) into DPR-crisp refractionTarget as water sweeps over npm
        // - Phase 3 (dive >= 0.26): submergeMesh renders exclusively
        const showSubmerge = Boolean(refractionTarget && submergeMesh && submergeUniforms && refractionCamera) && !layout.stacked && dive > 0.001
        const useSubmergeSky = showSubmerge && dive >= 0.195
        const fullSubmerge = showSubmerge && dive >= 0.26
        // Skip off-screen Snell refraction once the drowned ocean ceiling scrolls strictly above the viewport
        const needRefraction = useSubmergeSky && pose.horizonScreenY >= -8

        const refractCamY = Math.max(2, restHeight - pose.shiftY)
        const plungeT = layout.stacked ? 0 : Math.min(1, Math.max(0, dive / 0.24))
        const waterDrop = plungeT * plungeT * (3 - 2 * plungeT)
        const waterCamY = showSubmerge ? Math.max(2.5, refractCamY * (1 - 0.88 * waterDrop)) : refractCamY
        camera.position.set(pose.shiftX, waterCamY, 0)
        twin.position.set(twinX, twinY - pose.bob - pose.sink, -focal)
        twin.rotation.z = -pose.tilt
        twin.scale.set(box.width * pose.breath, box.height * pose.breath, 1)
        twinMaterial.uniforms.uGlow!.value = pose.glow

        const waterBreak = layout.stacked ? 0 : smoothstep(0.12, 0.24, dive)
        waterUniforms.uSubmerge!.value = waterBreak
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
            waterUniforms.uWaterBand!.value = Math.max(waterBotBase - pose.horizonScreenY + botAmp * 1.15, Math.max(24, layout.height * 0.025))
        } else {
            waterUniforms.uWaterBand!.value = Math.max(1, layout.height - (layout.horizon - lift))
        }

        pointer.x = pose.pointerX
        pointer.y = pose.pointerY
        pointer.notice = fullSubmerge ? 0 : pose.notice
        // Keep companions anchored in the sky during dive instead of shooting upward and reversing mid-transition
        companions.update(pose.time, pose.drift, 0, pointer, camera)
        dust.update(pose.time)
        if (!fullSubmerge) shootingStar.update(pose.time)
        // Compensate the ribbon hit point for camera parallax difference between conductor (1x) and veil (1/veilRatio)
        // so the pulse bead always meets the mascot's exact visible left edge at arrivalTime(n) on any viewport
        const veilScale = Math.max(layout.width / 1600, layout.height / 1000)
        const minAbsorbSpan = Math.min(box.width * 0.18, 30 * veilScale) / layout.width
        const maxAbsorbSpan = (box.width * 0.5) / layout.width
        const hitEnd = (pulseHitPixel - pose.shiftX * (1 - 1 / veilRatio)) / layout.width
        placePulses(pose.time, hitEnd, pulseAlong, pulseStrength, minAbsorbSpan, maxAbsorbSpan)
        // A message that has just reached the conductor spreads one ring on the water right underneath it
        const since = sinceArrival(pose.time)
        if (since >= 0 && since < ringSeconds) {
            const p = since / ringSeconds
            const radius = box.width * (ringFrom + (ringTo - ringFrom) * (1 - (1 - p) ** 2.2))
            ring.set(twinX, -focal, radius, (1 - p) ** 1.6 * Math.min(1, p / 0.035))
        } else {
            ring.w = 0
        }
        sky.material.uniforms.uTime!.value = pose.time
        veil.material.uniforms.uTime!.value = pose.time
        starMaterial.uniforms.uTime!.value = pose.time
        waterUniforms.uTime!.value = pose.time
        waterUniforms.uDip!.value = pose.dip
        domeMaterial.uniforms.uTime!.value = pose.time

        const liveFace = Boolean(faceTexture && faceCanvas && pose.drift > 0 && faceCanvas.width > 0 && faceCanvas.height > 0)
        twinMaterial.uniforms.uHasFace!.value = liveFace ? 1 : 0

        const camY = refractCamY
        let uploadedFace = false
        if (showSubmerge && refractionTarget && submergeMesh && submergeUniforms && refractionCamera) {
            if (warmRaf) {
                cancelAnimationFrame(warmRaf)
                warmRaf = 0
            }
            const uiWasDirty = uiDirty
            if (uiDirty && heroUiTwin) paintUiNow()
            refractionWarmed = true
            if (!cachedFrame || Math.abs(pose.drownedBand - cachedFrameBand) > 0.5) {
                cachedFrameBand = pose.drownedBand
                cachedFrame = underwaterFrame(layout, pose.drownedBand)
            }
            const frame = cachedFrame
            const settledUnderwater = fullSubmerge && dive >= 0.999 && !pose.gliding
            const skipRefraction =
                settledUnderwater &&
                lastRefractSettled &&
                !refractDirty &&
                !uiWasDirty &&
                Math.abs(pose.shiftX - lastRefractShiftX) < 0.25 &&
                Math.abs(pose.heroTop - lastRefractHeroTop) < 0.5 &&
                pose.time >= lastRefractAt &&
                pose.time - lastRefractAt < 0.032
            if (needRefraction && !skipRefraction) {
                if (liveFace && faceTexture) {
                    faceTexture.needsUpdate = true
                    uploadedFace = true
                }
                const dustWasVisible = dust.points.visible
                const starWasVisible = shootingStar.mesh.visible
                const savedTwinY = twin.position.y
                // Lock refractionCamera at z = 0 (zero backward dolly!) and exact camY for 0.0px handoff
                water.visible = false
                dust.points.visible = false
                shootingStar.mesh.visible = false
                twin.position.y = twinY - pose.bob - pose.sink
                twinMaterial.uniforms.uAlpha!.value = 1
                if (heroUiTwin) {
                    heroUiTwin.mesh.position.set(pose.shiftX, camY + layout.horizon - heroUiTwinHeight / 2, -focal)
                }
                refractionCamera.position.set(pose.shiftX, camY, 0)
                refractionCamera.lookAt(pose.shiftX, camY, -1)
                refractionCamera.updateMatrixWorld()
                // Dissolve skyShader's baked 2px horizon hairline as rimOffset lifts the sky into Snell's Window
                // so uwHorizonY owns the single underwater horizon glow with zero double line
                sky.material.uniforms.uHairlineFade!.value = 1 - smoothstep(0.2, 0.4, dive)
                const currentRenderTarget = renderer.getRenderTarget()
                renderer.setRenderTarget(refractionTarget)
                if (renderer.autoClear === false) renderer.clear()
                renderer.render(scene, refractionCamera)
                renderer.setRenderTarget(currentRenderTarget)
                sky.material.uniforms.uHairlineFade!.value = 1
                twin.position.y = savedTwinY
                water.visible = true
                dust.points.visible = dustWasVisible
                shootingStar.mesh.visible = starWasVisible
                refractDirty = false
                lastRefractAt = pose.time
                lastRefractShiftX = pose.shiftX
                lastRefractHeroTop = pose.heroTop
                lastRefractSettled = settledUnderwater
            } else if (!needRefraction) {
                lastRefractSettled = false
            }
            submergeMesh.visible = true
            submergeUniforms.uTime!.value = pose.time
            submergeUniforms.uDive!.value = dive
            submergeUniforms.uShowSky!.value = useSubmergeSky ? 1 : 0
            submergeUniforms.uHorScreenY!.value = pose.horizonScreenY
            submergeUniforms.uLandHorY!.value = frame.landHorY
            submergeUniforms.uHeroTop!.value = pose.heroTop
            submergeUniforms.uShiftX!.value = pose.shiftX
            submergeUniforms.uInvScaleY1!.value = frame.invScaleY1
            submergeUniforms.uInvScaleXBot1!.value = frame.invScaleXBot1
            submergeUniforms.uRimPx1!.value = frame.rimPx1
            submergeUniforms.uKArch!.value = UW_K_ARCH
            submergeUniforms.uPitchTilt!.value = UW_PITCH_TILT
        } else if (submergeMesh) {
            lastRefractSettled = false
            submergeMesh.visible = false
            if (heroUiTwin) heroUiTwin.mesh.position.set(0, restHeight + layout.horizon - heroUiTwinHeight / 2, -focal)
        }
        const hasWaterReflection = !layout.stacked && layout.height - layout.horizon > 1
        if (
            liveFace &&
            faceTexture &&
            !uploadedFace &&
            !fullSubmerge &&
            hasWaterReflection &&
            waterBreak < 0.8 &&
            (!software || pose.time - lastFaceUploadAt >= 0.16 || pose.time < lastFaceUploadAt)
        ) {
            faceTexture.needsUpdate = true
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
        if (scissorBand) {
            mainScissorHeight = rawScissorHeight
            renderer.setScissorTest(true)
            renderer.setScissor(0, 0, layout.width, mainScissorHeight)
        }
        if (fullSubmerge) {
            camera.layers.set(submergeLayer)
            renderer.render(scene, camera)
            camera.layers.set(0)
            camera.layers.enable(skyLayer)
            camera.layers.enable(waterLayer)
        } else if (useSubmergeSky) {
            // Crossing handoff: draw dissolving reflective water below horizon + refracting submergeMesh overhead
            camera.layers.set(waterLayer)
            camera.layers.enable(submergeLayer)
            renderer.render(scene, camera)
            camera.layers.set(0)
            camera.layers.enable(skyLayer)
            camera.layers.enable(waterLayer)
        } else if (showSubmerge) {
            // Phase 1 dry air: keep real live WebGL sky at refractCamY (matching real DOM UI 1:1),
            // then render the rising compressed Hero lake at waterCamY, then scissor submergeMesh to the band below waterBotY
            camera.position.set(pose.shiftX, refractCamY, 0)
            camera.layers.set(0)
            camera.layers.enable(skyLayer)
            renderer.render(scene, camera)
            camera.position.set(pose.shiftX, waterCamY, 0)
            const prevAutoClear = renderer.autoClear
            renderer.autoClear = false
            camera.layers.set(waterLayer)
            renderer.render(scene, camera)
            const subTopLocal = Math.max(0, Math.floor(phase1SubTopY - pose.heroTop))
            const rawSubH = Math.max(0, Math.min(layout.height, Math.ceil(layout.height - subTopLocal)))
            const subH = mainScissorHeight > 0 ? Math.min(rawSubH, mainScissorHeight) : rawSubH
            if (subH > 0) {
                renderer.setScissorTest(true)
                renderer.setScissor(0, 0, layout.width, subH)
                camera.layers.set(submergeLayer)
                renderer.render(scene, camera)
                if (scissorBand) {
                    renderer.setScissor(0, 0, layout.width, mainScissorHeight)
                } else {
                    renderer.setScissorTest(false)
                }
            }
            renderer.autoClear = prevAutoClear
            camera.layers.set(0)
            camera.layers.enable(skyLayer)
            camera.layers.enable(waterLayer)
        } else {
            camera.layers.set(0)
            camera.layers.enable(skyLayer)
            camera.layers.enable(waterLayer)
            renderer.render(scene, camera)
        }
        if (scissorBand) {
            renderer.setScissorTest(false)
            mainScissorHeight = 0
        }
    }

    const load = async () => {
        const loader = new TextureLoader()
        // The conductor and its waves as textures come from the hero's own pictures, which the page has
        // already asked for and decoded, instead of a second download of their small sizes. The texture is as
        // large as the picture the hero chose, up to 1168 wide. A picture that failed is downloaded small
        const fromHero = async (selector: string, fallback: string): Promise<Texture> => {
            const image = hero.querySelector<HTMLImageElement>(selector)
            if (!image) return loader.loadAsync(fallback)
            try {
                await image.decode()
            } catch {
                return loader.loadAsync(fallback)
            }
            // Drawn into a canvas of its own size: uploaded straight from the page's picture, whose source can change with the
            // screen, the browser refused it and the conductor had no reflection at all
            const held = document.createElement("canvas")
            held.width = image.naturalWidth
            held.height = image.naturalHeight
            held.getContext("2d")?.drawImage(image, 0, 0)
            const texture = new Texture(held)
            texture.needsUpdate = true
            return texture
        }
        const loadWaves = async (): Promise<Texture> => {
            if (stillOnly) {
                // Still mode renders only restPose (uGlow = 0), so the waves-glow texture contributes zero
                const blank = new DataTexture(new Uint8Array(4), 1, 1, RGBAFormat, UnsignedByteType)
                blank.minFilter = LinearFilter
                blank.magFilter = LinearFilter
                blank.generateMipmaps = false
                blank.needsUpdate = true
                return blank
            }
            const domWaves = hero.querySelector<HTMLImageElement>("[data-waves-glow]")
            if (domWaves) return fromHero("[data-waves-glow]", mascotArt.wavesSmall)
            const preloaded = options.wavesImage ?? preloadedWavesGlow
            if (preloaded) {
                try {
                    await preloaded.decode()
                    if (preloaded.naturalWidth > 0 && preloaded.naturalHeight > 0) {
                        const texture = new Texture(preloaded)
                        texture.needsUpdate = true
                        return texture
                    }
                } catch {
                    // Fall back to TextureLoader when a preloaded image fails
                }
            }
            return loader.loadAsync(mascotArt.wavesSmall)
        }
        const loading = Promise.all([fromHero("[data-mascot]", mascotArt.small), loadWaves()])
        const heroIcons = new Map<string, HTMLImageElement>()
        for (const img of hero.querySelectorAll<HTMLImageElement>("[data-sky-icon]")) {
            const slug = img.dataset.skyIcon
            if (slug) heroIcons.set(slug, img)
        }
        const companionsLoading = companions.load(loader, parts.stage.clientHeight, scenePixelRatio(), heroIcons)
        // Companions take their places from where the words end, so wait for the real fonts
        const fonts = document.fonts?.ready.catch(() => {})
        // Compile above-water shaders now; underwater refraction and submerge shaders warm later on idle or scroll.
        // Without KHR_parallel_shader_compile, time-slice mesh compiles across tasks so software WebGL never freezes load
        const parallelCompile = Boolean(renderer.getContext().getExtension("KHR_parallel_shader_compile"))
        const compileInChunks = async (targetCamera: PerspectiveCamera, target: WebGLRenderTarget | null) => {
            const items = scene.children.filter((child) => child.visible && child.layers.test(targetCamera.layers))
            for (const child of items) child.visible = false
            let sliceStart = performance.now()
            try {
                for (let i = 0; i < items.length; i++) {
                    items[i]!.visible = true
                    renderer.setRenderTarget(target)
                    renderer.compile(scene, targetCamera)
                    renderer.setRenderTarget(null)
                    items[i]!.visible = false
                    if (performance.now() - sliceStart >= 16) {
                        await yieldTask()
                        if (released) throw new Error("released")
                        sliceStart = performance.now()
                    }
                }
            } finally {
                for (const child of items) child.visible = true
                renderer.setRenderTarget(null)
            }
        }
        const compileShaders = async () => {
            if (submergeMesh) submergeMesh.visible = false
            if (parallelCompile) {
                water.visible = false
                renderer.setRenderTarget(reflectionTarget)
                const reflected = renderer.compileAsync(scene, reflectionCamera)
                water.visible = true
                renderer.setRenderTarget(null)
                const direct = renderer.compileAsync(scene, camera)
                await Promise.all([reflected, direct])
                return
            }
            water.visible = false
            await compileInChunks(reflectionCamera, reflectionTarget)
            water.visible = true
            await compileInChunks(camera, null)
        }
        const compiled = compileShaders()
        void compiled.catch(() => {})
        const [map, waves] = await loading
        textures = [map, waves]
        if (released) {
            for (const texture of textures) texture.dispose()
            throw new Error("released")
        }
        for (const texture of textures) {
            if (texture instanceof DataTexture) continue
            texture.premultiplyAlpha = true
            texture.minFilter = LinearMipmapLinearFilter
            texture.magFilter = LinearFilter
            texture.generateMipmaps = true
        }
        twinMaterial.uniforms.uMap!.value = map
        twinMaterial.uniforms.uWaves!.value = waves
        // Bake tileable fBm noise lazily inside load() once fetches and parallel shader compilation are underway
        noiseTexture = new DataTexture(getNoiseData(), noiseSize, noiseSize, RGBAFormat, UnsignedByteType)
        noiseTexture.wrapS = RepeatWrapping
        noiseTexture.wrapT = RepeatWrapping
        noiseTexture.minFilter = LinearFilter
        noiseTexture.magFilter = LinearFilter
        noiseTexture.generateMipmaps = false
        noiseTexture.needsUpdate = true
        sky.material.uniforms.uNoise!.value = noiseTexture
        veil.material.uniforms.uNoise!.value = noiseTexture
        const companionTextures = await companionsLoading.catch(() => [])
        if (released) throw new Error("released")
        await compiled
        if (released) throw new Error("released")
        // Upload now, yielding between textures on software WebGL so no single upload loop blocks input
        let uploadStart = performance.now()
        for (const texture of [noiseTexture, ...textures, ...companionTextures]) {
            renderer.initTexture(texture)
            if (software && performance.now() - uploadStart >= 16) {
                await yieldTask()
                if (released) throw new Error("released")
                uploadStart = performance.now()
            }
        }
        await fonts
        if (released) throw new Error("released")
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
        if (warmRaf) {
            cancelAnimationFrame(warmRaf)
            warmRaf = 0
        }
        if (uiRepaintRaf) {
            cancelAnimationFrame(uiRepaintRaf)
            uiRepaintRaf = 0
        }
        for (const texture of textures) texture.dispose()
        textures = []
        noiseTexture?.dispose()
        noiseTexture = null
        faceTexture?.dispose()
        faceTexture = null
        faceCanvas = null
        plane.dispose()
        starGeometry.dispose()
        dome.geometry.dispose()
        sky.material.dispose()
        veil.material.dispose()
        starMaterial.dispose()
        domeMaterial.dispose()
        twinMaterial.dispose()
        heroUiTwin?.dispose()
        companions.dispose()
        dust.dispose()
        shootingStar.dispose()
        reflectionTarget.dispose()
        refractionTarget?.dispose()
        waterMaterial.dispose()
        submergeMaterial?.dispose()
        renderer.dispose()
        renderer.forceContextLoss()
        canvas.remove()
    }

    const repaintUi = () => {
        if (!layout || released || !heroUiTwin) return
        uiDirty = true
        if (refractionWarmed) paintUiNow()
    }

    return {
        canvas,
        get layout() {
            return layout
        },
        software,
        under: companions.under,
        loadParts: () =>
            companions.loadParts(
                new TextureLoader(),
                (mesh) => scene.add(mesh),
                (texture) => renderer.initTexture(texture),
            ),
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
