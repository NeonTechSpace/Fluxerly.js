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
import { findHeroParts, measureHero, type HeroLayout } from "./layout"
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
    // Stage-local vertical exit offset in CSS pixels (0 while pinned on sticky runway, > 0 once unpinned)
    scrollY: number
    // Viewport Y of the sticky stage top edge (0 while pinned, negative as it glides upward into the drowned band)
    heroTop: number
    // Normalized 0 -> 1 progress from pinned full-screen underwater settle to landed drowned overhead band
    emerge: number
    // Smoothed viewport-relative distance from the top edge down to the glowing horizon line
    diveView: number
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
export const restPose: Readonly<Pose> = { time: 0, bob: 0, breath: 1, shiftX: 0, shiftY: 0, lift: 0, dip: 0, scrollY: 0, heroTop: 0, emerge: 0, diveView: 1, sink: 0, tilt: 0, glow: 0, drift: 0, notice: 0, pointerX: 0, pointerY: 0 }

export interface World {
    readonly canvas: HTMLCanvasElement
    readonly layout: HeroLayout | null
    // The companion the pointer rests on in the last rendered frame
    readonly under: Readonly<Under>
    // Loads the textures and compiles every shader without blocking the page
    load(): Promise<void>
    // Brings the multi-part icons' parts, for the live scene alone
    loadParts(): Promise<void>
    relayout(): boolean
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
// The ring a message leaves on the water under the conductor: its radius as shares of the conductor
// width as it starts and as it fades
const ringFrom = 0.12
const ringTo = 1.3

// The ribbon and nebula are painted in shares of a box. That box is the hero, except on an upright phone, where shares of a
// narrow, tall hero would press them together sideways to a quarter of their width. There the box keeps the wide shape they are
// composed for, and the conductor stands at the share of it where it stands on a wide screen, so the phone shows the slice around it
const artAspect = 16 / 9
const artConductor = 0.74

// Layers: the twin is seen only by the reflection camera, the stars and the dome only by the main camera,
// and the underwater submerge pass sits on its own layer so full-dive frames render only it without touching
// any per-mesh visibility flags owned by companions.place() or shootingStar.update()
const twinLayer = 1
const skyLayer = 2
const submergeLayer = 3

const smoothstep = (edge0: number, edge1: number, x: number) => {
    const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)))
    return t * t * (3 - 2 * t)
}

// Viewport-relative distance from the top edge down to the real glowing horizon line:
// > 0.28 = strictly above water, 0.28 -> -0.02 = smooth 3-click optical submersion, <= -0.02 = fully submerged
export function horizonViewportShare(horizon: number, lift: number, scrollY: number, height: number) {
    return (horizon - lift - scrollY) / Math.max(1, height)
}

export interface WorldOptions {
    // Still mode captures a single rest frame at dip = 0 and never enters the underwater dive,
    // so it skips allocating the refraction render target and compiling the submerge shader
    readonly still?: boolean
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
    renderer.setClearColor(0x02040c, 1)

    const scene = new Scene()
    const camera = new PerspectiveCamera()
    const plane = new PlaneGeometry(1, 1)
    const size = new Vector2()
    const artSize = new Vector2()
    const artLeft = { value: 0 }
    const pulseAlong = new Vector3(-1, -1, -1)
    const pulseStrength = new Vector3()

    const backdropUniforms = (ratio: number) => ({
        uSize: { value: size },
        uHorizon: { value: 0 },
        uTime: { value: 0 },
        uHalfWidth: { value: 0 },
        uRestHeight: { value: 0 },
        uDepthRatio: { value: ratio },
    })

    // Far void and the horizon light
    const sky = new Mesh(plane, new ShaderMaterial({ ...skyShader, uniforms: backdropUniforms(skyRatio), depthTest: false, depthWrite: false }))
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
            uniforms: { ...backdropUniforms(veilRatio), uArtSize: { value: artSize }, uArtLeft: artLeft, uPulseAlong: { value: pulseAlong }, uPulseStrength: { value: pulseStrength } },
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
    water.rotation.x = -Math.PI / 2
    water.renderOrder = 5
    water.frustumCulled = false
    scene.add(water)

    // Dedicated power-of-two mipmapped target for underwater looking-up refraction:
    // 1024x512 (~4x fewer pixels than reflectionTarget) with hardware mipmaps for silky, zero-ghosting
    // optical water blur from the very first pixel of the dive (skipped in Still mode)
    const refractionTarget = stillOnly
        ? null
        : new WebGLRenderTarget(1024, 512, {
              type: UnsignedByteType,
              minFilter: LinearMipmapLinearFilter,
              magFilter: LinearFilter,
              generateMipmaps: true,
              depthBuffer: false,
              stencilBuffer: false,
              samples: 0,
          })

    // Full-screen 3D underwater plunge pass (hidden at rest scrollY = 0 for zero idle overhead).
    // Renders organic wave-broken submersion, mipmap-blurred Snell's Window refraction of the live above-water world,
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
    if (submergeUniforms && refractionTarget) {
        submergeUniforms.tAbove!.value = refractionTarget.texture
        submergeUniforms.uSize!.value = size
        submergeUniforms.uRing!.value = ring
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
        // Refract the full above-water sky, companions and floating Conductor twin into Snell's Window
        refractionCamera.layers.set(0)
        refractionCamera.layers.enable(skyLayer)
        refractionCamera.layers.enable(twinLayer)
    }
    camera.layers.set(0)
    camera.layers.enable(skyLayer)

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
    let mainScissorHeight = 0
    let restHeight = 0
    let focal = 1
    let twinX = 0
    let twinY = 0
    let lift = 0
    let pulseHitPixel = 0
    let key = ""
    let textures: Texture[] = []
    let released = false

    water.onBeforeRender = (activeRenderer, activeScene, activeCamera) => {
        if (!layout) return
        // Once waterBreak reaches 0.84 (diveView <= 0.16), planar mirror weight is 0 so skip the reflection pass
        // completely (making reflectionTarget and refractionTarget 100% mutually exclusive with zero double-pass spike)
        if ((waterUniforms.uSubmerge!.value as number) >= 0.84) return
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
        const top = restHeight + (next.horizon + next.height * 0.36) * ratio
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
        const pixelRatio = scenePixelRatio()
        focal = focalScale * height
        restHeight = next.waterLine - horizon
        key = frameKey(width, height)

        renderer.setPixelRatio(pixelRatio)
        renderer.setSize(width, height, false)
        size.set(width, height)
        const artWidth = next.uprightPhone ? Math.max(width, height * artAspect) : width
        artSize.set(artWidth, height)
        artLeft.value = next.uprightPhone ? artConductor * artWidth - (next.conductor.left + next.conductor.width / 2) : 0
        camera.near = 1
        camera.far = focal * skyRatio * 1.6
        project(next, lift)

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
        const nextDomeKey = `${width}x${height}:${horizon}`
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
        // Exact hero CSS pixel X where the ribbon bead strikes the conductor's left silhouette bezel
        pulseHitPixel = box.left + box.width * 0.035

        companions.place(next, focal, restHeight)
        dust.place(next, focal, restHeight, pixelRatio)
        shootingStar.place(next, focal, restHeight, starRatio)

        const skyDepth = focal * skyRatio
        water.position.set(0, 0, -(skyDepth + 2) / 2)
        water.scale.set(width * 1.2 * skyRatio, skyDepth - 2, 1)
        const targetWidth = Math.max(1, Math.round(width * pixelRatio * reflectionScale))
        const targetHeight = Math.max(1, Math.round(height * pixelRatio * reflectionScale))
        reflectionTarget.setSize(targetWidth, targetHeight)
        ;(waterUniforms.uTexel!.value as Vector2).set(1 / targetWidth, 1 / targetHeight)
        waterUniforms.uPixelRatio!.value = pixelRatio
        waterUniforms.uFocal!.value = focal
        if (submergeUniforms) {
            submergeUniforms.uPixelRatio!.value = pixelRatio
            submergeUniforms.uFocal!.value = focal
            submergeUniforms.uSkyHorizon!.value = horizon
            submergeUniforms.uRestHeight!.value = restHeight
            submergeUniforms.uConductorX!.value = (next.conductor.left + next.conductor.width / 2) / width
        }
        if (!refractionWarmed && refractionTarget && refractionCamera) {
            refractionWarmed = true
            const dustWasVisible = dust.points.visible
            const starWasVisible = shootingStar.mesh.visible
            const submergeWasVisible = submergeMesh?.visible ?? false
            water.visible = false
            dust.points.visible = false
            shootingStar.mesh.visible = false
            if (submergeMesh) submergeMesh.visible = false
            twin.position.set(twinX, twinY, -focal)
            twin.rotation.z = 0
            twin.scale.set(box.width, box.height, 1)
            twinMaterial.uniforms.uAlpha!.value = 1
            refractionCamera.position.set(0, restHeight, 0)
            refractionCamera.lookAt(0, restHeight, -1)
            refractionCamera.far = camera.far
            refractionCamera.updateMatrixWorld()
            const near = camera.near
            refractionCamera.projectionMatrix.makePerspective(
                (-width / 2 / focal) * near,
                (width / 2 / focal) * near,
                (horizon / focal) * near,
                (-(height - horizon) / focal) * near,
                near,
                camera.far,
            )
            const currentRenderTarget = renderer.getRenderTarget()
            renderer.setRenderTarget(refractionTarget)
            if (renderer.autoClear === false) renderer.clear()
            renderer.render(scene, refractionCamera)
            renderer.setRenderTarget(currentRenderTarget)
            // Execute a 1x1 scissored pre-warm draw of submergeMesh so ANGLE/D3D11/Vulkan/SwiftShader
            // compiles and caches the full underwater fragment PSO before hero-ready instead of stalling
            // on the first downward dive when diveView crosses 0.42
            if (submergeMesh && submergeUniforms) {
                submergeMesh.visible = true
                submergeUniforms.uTime!.value = 0.01
                submergeUniforms.uHorizon!.value = horizon
                submergeUniforms.uDip!.value = 1
                submergeUniforms.uDiveView!.value = -0.1
                submergeUniforms.uScrollY!.value = 0
                submergeUniforms.uHeroTop!.value = 0
                submergeUniforms.uEmerge!.value = 0.5
                submergeUniforms.uShiftX!.value = 0
                renderer.setScissorTest(true)
                renderer.setScissor(Math.floor(width * 0.58), Math.floor(height * 0.8), 1, 1)
                camera.layers.set(submergeLayer)
                renderer.render(scene, camera)
                renderer.setScissorTest(false)
                camera.layers.set(0)
                camera.layers.enable(skyLayer)
            }
            water.visible = true
            dust.points.visible = dustWasVisible
            shootingStar.mesh.visible = starWasVisible
            if (submergeMesh) submergeMesh.visible = submergeWasVisible
        }
        return true
    }

    const setFace = (next: HTMLCanvasElement | null) => {
        if (next === faceCanvas) return
        faceTexture?.dispose()
        faceTexture = null
        faceCanvas = next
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
        if (pose.lift !== lift) project(layout, pose.lift)
        // Keep the camera strictly above the water plane (y = 0) so planar reflection and front-facing water
        // never back-face cull into a black void on wide monitors or low pointer positions
        camera.position.set(pose.shiftX, Math.max(2, restHeight - pose.shiftY), 0)
        twin.position.set(twinX, twinY - pose.bob - pose.sink, -focal)
        twin.rotation.z = -pose.tilt
        twin.scale.set(box.width * pose.breath, box.height * pose.breath, 1)
        twinMaterial.uniforms.uGlow!.value = pose.glow
        pointer.x = pose.pointerX
        pointer.y = pose.pointerY
        pointer.notice = pose.notice
        companions.update(pose.time, pose.drift, pose.dip, pointer, camera)
        dust.update(pose.time)
        shootingStar.update(pose.time)
        // Compensate the ribbon hit point for camera parallax difference between conductor (1x) and veil (1/veilRatio)
        // so the pulse bead always meets the mascot's exact visible left edge at arrivalTime(n) on any viewport
        const hitEnd = (pulseHitPixel - pose.shiftX * (1 - 1 / veilRatio)) / layout.width
        placePulses(pose.time, hitEnd, pulseAlong, pulseStrength)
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

        const currentHorizon = layout.horizon - pose.lift
        const diveView = pose.diveView
        const waterBreak = layout.stacked ? 0 : 1 - smoothstep(0.12, 0.42, diveView)
        waterUniforms.uSubmerge!.value = waterBreak
        const showSubmerge = Boolean(refractionTarget && submergeMesh && submergeUniforms && refractionCamera) && !layout.stacked && diveView < 0.42
        // Snell's Window (snellReveal) stays 0 above diveView 0.16, so skip refractionTarget + mipmaps there;
        // reflectionTarget is skipped below 0.16, guaranteeing the two off-screen targets never run on the same frame
        const needRefraction = showSubmerge && diveView < 0.16
        // Once diveView passes 0.08, submergeMesh is 100% opaque across every visible Hero pixel
        // (crestLift reaches 1 by 0.14 and waterAlpha reaches 1 well before 0.08)
        const fullSubmerge = showSubmerge && diveView <= 0.08
        const liveFace = Boolean(faceTexture && faceCanvas && pose.drift > 0 && faceCanvas.width > 0 && faceCanvas.height > 0)
        twinMaterial.uniforms.uHasFace!.value = liveFace ? 1 : 0
        if (liveFace && faceTexture && (needRefraction || (!fullSubmerge && waterBreak < 0.84))) {
            faceTexture.needsUpdate = true
        }

        if (showSubmerge && refractionTarget && submergeMesh && submergeUniforms && refractionCamera) {
            if (needRefraction) {
                const dustWasVisible = dust.points.visible
                const starWasVisible = shootingStar.mesh.visible
                const savedTwinY = twin.position.y
                water.visible = false
                dust.points.visible = false
                shootingStar.mesh.visible = false
                // Full-width rest framing of the sky, dome, aurora, companions and floating Conductor twin
                // so underwater Snell's Window (1.333 IOR) preserves natural un-squished Conductor proportions
                twin.position.y = twinY - pose.bob
                twinMaterial.uniforms.uAlpha!.value = 1
                refractionCamera.position.set(pose.shiftX, restHeight, 0)
                refractionCamera.lookAt(pose.shiftX, restHeight, -1)
                refractionCamera.far = camera.far
                refractionCamera.updateMatrixWorld()
                const near = camera.near
                refractionCamera.projectionMatrix.makePerspective(
                    (-layout.width / 2 / focal) * near,
                    (layout.width / 2 / focal) * near,
                    (layout.horizon / focal) * near,
                    (-(layout.height - layout.horizon) / focal) * near,
                    near,
                    camera.far,
                )
                const currentRenderTarget = renderer.getRenderTarget()
                renderer.setRenderTarget(refractionTarget)
                if (renderer.autoClear === false) renderer.clear()
                renderer.render(scene, refractionCamera)
                renderer.setRenderTarget(currentRenderTarget)
                twin.position.y = savedTwinY
                water.visible = true
                dust.points.visible = dustWasVisible
                shootingStar.mesh.visible = starWasVisible
            }
            submergeMesh.visible = true
            submergeUniforms.uTime!.value = pose.time
            submergeUniforms.uHorizon!.value = currentHorizon
            submergeUniforms.uDip!.value = pose.dip
            submergeUniforms.uDiveView!.value = diveView
            submergeUniforms.uScrollY!.value = pose.scrollY
            submergeUniforms.uHeroTop!.value = pose.heroTop
            submergeUniforms.uEmerge!.value = pose.emerge
            submergeUniforms.uShiftX!.value = pose.shiftX
        } else if (submergeMesh) {
            submergeMesh.visible = false
        }

        // Scissor the default framebuffer strictly to the visible viewport rows (+16px margin) whenever part of
        // Hero is scrolled above the top edge so hidden off-screen rows skip sky, water and submerge fragment work
        const scissorBand = pose.heroTop < -20
        if (scissorBand) {
            mainScissorHeight = Math.max(1, Math.min(layout.height, Math.ceil(layout.height + pose.heroTop) + 16))
            renderer.setScissorTest(true)
            renderer.setScissor(0, 0, layout.width, mainScissorHeight)
        }
        if (fullSubmerge) {
            camera.layers.set(submergeLayer)
            renderer.render(scene, camera)
            camera.layers.set(0)
            camera.layers.enable(skyLayer)
        } else {
            camera.layers.set(0)
            camera.layers.enable(skyLayer)
            if (showSubmerge) camera.layers.enable(submergeLayer)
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
        const loading = Promise.all([fromHero("[data-mascot]", mascotArt.small), fromHero("[data-waves-glow]", mascotArt.wavesSmall)])
        const heroIcons = new Map<string, HTMLImageElement>()
        for (const img of hero.querySelectorAll<HTMLImageElement>("[data-sky-icon]")) {
            const slug = img.dataset.skyIcon
            if (slug) heroIcons.set(slug, img)
        }
        const companionsLoading = companions.load(loader, parts.stage.clientHeight, scenePixelRatio(), heroIcons)
        // Companions take their places from where the words end, so wait for the real fonts
        const fonts = document.fonts?.ready.catch(() => {})
        // Compile shaders without triggering noisy KHR_parallel_shader_compile warnings when the extension is absent
        const parallelCompile = Boolean(renderer.getContext().getExtension("KHR_parallel_shader_compile"))
        water.visible = false
        if (submergeMesh) submergeMesh.visible = false
        renderer.setRenderTarget(reflectionTarget)
        const reflected = parallelCompile ? renderer.compileAsync(scene, reflectionCamera) : (renderer.compile(scene, reflectionCamera), Promise.resolve())
        let refracted: Promise<unknown> = Promise.resolve()
        if (refractionTarget && refractionCamera) {
            renderer.setRenderTarget(refractionTarget)
            refracted = parallelCompile ? renderer.compileAsync(scene, refractionCamera) : (renderer.compile(scene, refractionCamera), Promise.resolve())
        }
        water.visible = true
        if (submergeMesh) {
            submergeMesh.visible = true
            camera.layers.enable(submergeLayer)
        }
        renderer.setRenderTarget(null)
        const direct = parallelCompile ? renderer.compileAsync(scene, camera) : (renderer.compile(scene, camera), Promise.resolve())
        if (submergeMesh) {
            submergeMesh.visible = false
            camera.layers.disable(submergeLayer)
        }
        const [map, waves] = await loading
        textures = [map, waves]
        if (released) {
            for (const texture of textures) texture.dispose()
            throw new Error("released")
        }
        for (const texture of textures) {
            texture.premultiplyAlpha = true
            texture.minFilter = LinearMipmapLinearFilter
            texture.magFilter = LinearFilter
            texture.generateMipmaps = true
        }
        twinMaterial.uniforms.uMap!.value = map
        twinMaterial.uniforms.uWaves!.value = waves
        const companionTextures = await companionsLoading.catch(() => [])
        if (released) throw new Error("released")
        // Upload now, so the first live frame does not stall on it
        for (const texture of [...textures, ...companionTextures]) renderer.initTexture(texture)
        await Promise.all([reflected, refracted, direct, fonts])
        if (released) throw new Error("released")
    }

    const capture = (frame: HTMLCanvasElement) => {
        if (!layout || released) return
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
        for (const texture of textures) texture.dispose()
        textures = []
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

    return {
        canvas,
        get layout() {
            return layout
        },
        under: companions.under,
        loadParts: () => companions.loadParts(new TextureLoader()),
        load,
        relayout,
        setFace,
        render,
        capture,
        release,
    }
}
