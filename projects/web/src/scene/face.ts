// Draws the conductor's face glass as a small raw WebGL2 picture over the painted conductor: Every part of the PSD at its
// own depth with its own motion, and the black hole's parts around a void that swallows light. With nothing moving it gives the
// painted glass again to within a few levels, see faceArt in src/lib/art.ts, so it can take over without being seen

import { faceArt, facePack, supportsAvif, type FacePartName } from "../lib/art"
import type { FaceState } from "./face-life"
import { createTide, faceDustCount, faceShader, fillFaceDust, fillHoleLights, fillSwallow, holeLightCount, swallowCalm } from "./face-shader"
import {
    bindTextureUnit,
    createGLContext,
    createProgramBatch,
    createQuadMesh,
    decodeBitmap,
    detectSoftwareRenderer,
    uniform1f,
    uniform2f,
    uniform4fv,
    uploadBitmapTexture,
    type DecodedBitmap,
    type GLMesh,
    type GLProgram,
    type GLTexture,
} from "./gl"

// The picture's sharpest size: Past this a phone's screen spends its memory on detail nobody can see
const maxPixelRatio = 1.5
const mistSpeed = (Math.PI * 2) / 90

export interface FaceFrame {
    time: number
    wake: number
    state: FaceState
    // The waves' light, 0 to 1, and their charge: How far it has filled them, and how strongly it shows, each 0 to 1
    glow: number
    charge: number
    chargeLevel: number
    // Where the viewer stands, each from -1 to 1, which moves the depths in the glass against each other
    viewX: number
    viewY: number
    // How far the conductor leans on screen, in radians, which the water in the glass answers
    tilt: number
}

export interface Face {
    readonly canvas: HTMLCanvasElement
    // Loads the parts and builds the program without holding the page up. The optional gate waits before anything is uploaded, and before
    // the program is built too where building it would hold the graphics card up
    load(readyToUpload?: Promise<void>): Promise<void>
    resize(): void
    render(frame: FaceFrame): void
    release(): void
}

const uniformOf: Record<FacePartName, string> = {
    far: "uFar",
    mist: "uMist",
    lens: "uLens",
    flow: "uFlow",
    violet: "uViolet",
    eyes: "uEyes",
    brows: "uBrows",
    waves: "uWaves",
    wavesLight: "uWavesLight",
    crescents: "uCrescents",
    sheen: "uSheen",
    water: "uWater",
    glass: "uGlass",
}

const partEntries = Object.entries(faceArt.parts) as [FacePartName, { readonly src: string }][]
const decodeOptions = { flipY: false, premultiplyAlpha: true } as const

let facePackPromise: Promise<ArrayBuffer | null> | null = null

// Idempotently prefetches the packed AVIF + WebP face bundle once AVIF support is confirmed
export function prefetchFacePack(): Promise<ArrayBuffer | null> {
    if (facePackPromise) return facePackPromise
    if (typeof fetch !== "function" || typeof createImageBitmap !== "function") {
        facePackPromise = Promise.resolve(null)
        return facePackPromise
    }
    const pending = supportsAvif()
        .then(async (avif) => {
            if (!avif) return null
            const res = await fetch(facePack.url)
            if (!res.ok) throw new Error(`HTTP ${res.status} for ${facePack.url}`)
            return res.arrayBuffer()
        })
        .catch(() => {
            if (facePackPromise === pending) facePackPromise = null
            return null
        })
    facePackPromise = pending
    return pending
}

async function decodeFacePart(packBuf: ArrayBuffer | null, name: FacePartName, fallbackSrc: string): Promise<DecodedBitmap> {
    if (packBuf && typeof createImageBitmap === "function") {
        const entry = facePack.parts[name]
        try {
            const blob = new Blob([packBuf.slice(entry.offset, entry.offset + entry.length)], { type: entry.type })
            return await decodeBitmap(blob, decodeOptions)
        } catch {
            // Fall back to the standalone WebP asset if packed decode fails
        }
    }
    return decodeBitmap(fallbackSrc, decodeOptions)
}

export function createFace(slot: HTMLElement, software?: boolean, onLost?: () => void): Face | null {
    const canvas = document.createElement("canvas")
    const gl = createGLContext(canvas, { alpha: true, premultipliedAlpha: true })
    if (!gl) return null

    const isSoftware = software ?? detectSoftwareRenderer(gl)

    const eyeData = new Float32Array(8)
    const browData = new Float32Array(8)
    const cheekData = new Float32Array(8)
    const dustPath = new Float32Array(faceDustCount * 4)
    const dustMeta = new Float32Array(faceDustCount * 4)
    const swallow = new Float32Array(4)
    const holeLight = new Float32Array(holeLightCount * 4)
    const tide = new Float32Array(5)
    const tideOfWaves = tide.subarray(0, 4)
    const moveTide = createTide()
    // When the last message reached the conductor, by the scene's clock. The hole swallows it once the mouth has taken its light
    let messageAt = -1e9
    let lastCharge = 0
    fillFaceDust(0, -1, dustPath, dustMeta)

    let program: GLProgram | null = null
    let quad: GLMesh | null = null
    const textures: GLTexture[] = []
    let released = false
    let sized = false

    const resize = () => {
        if (released) return
        const width = slot.clientWidth
        const height = slot.clientHeight
        if (!width || !height) return
        // Its own pixels at the conductor's size on screen, which a page zoom makes larger than its layout says
        const zoom = slot.offsetWidth > 0 ? slot.getBoundingClientRect().width / slot.offsetWidth : 1
        const ratio = Math.min(maxPixelRatio, (window.devicePixelRatio || 1) * zoom)
        const nextWidth = Math.max(1, Math.round(width * ratio))
        const nextHeight = Math.max(1, Math.round(height * ratio))
        if (sized && canvas.width === nextWidth && canvas.height === nextHeight) return
        sized = true
        canvas.width = nextWidth
        canvas.height = nextHeight
    }

    const onContextLost = (event: Event) => {
        event.preventDefault()
        if (released) return
        release()
        onLost?.()
    }
    canvas.addEventListener("webglcontextlost", onContextLost)

    const release = () => {
        if (released) return
        released = true
        canvas.removeEventListener("webglcontextlost", onContextLost)
        for (const texture of textures) texture.dispose()
        textures.length = 0
        quad?.dispose()
        quad = null
        program?.dispose()
        program = null
        gl.getExtension("WEBGL_lose_context")?.loseContext()
        canvas.remove()
    }

    return {
        canvas,
        resize,
        async load(readyToUpload) {
            const trackedBitmaps: DecodedBitmap[] = []
            const decodeAll = async () => {
                const packBuf = await prefetchFacePack()
                if (released) throw new Error("released")
                return Promise.all(
                    partEntries.map(async ([name, part]) => {
                        const bmp = await decodeFacePart(packBuf, name, part.src)
                        if (released) {
                            bmp.close()
                            throw new Error("released")
                        }
                        trackedBitmaps.push(bmp)
                        return bmp
                    }),
                )
            }
            const decodedPromise = decodeAll()
            // Prevent unhandled rejections if readyToUpload settles after release
            void decodedPromise.catch(() => {})

            // Raw GLSL ES 1.00 headers match ending-face.ts verbatim so the shared fragment body check passes
            const build = () =>
                createProgramBatch(
                    gl,
                    [
                        {
                            name: "face",
                            raw: true,
                            vertexShader: `precision highp float;\nattribute vec3 position;\nattribute vec2 uv;\n${faceShader.vertexShader}`,
                            fragmentShader: `precision highp float;\n${faceShader.fragmentShader}`,
                        },
                    ] as const,
                    {
                        software: isSoftware,
                        isCancelled: () => released,
                    },
                )
            // A new browser session has to prepare this program from nothing, which takes longer than all of the sky's together. Where the
            // driver does that beside everything else, it starts while the sky is still on its way, so the face is there soon after it
            const early = !isSoftware && gl.getExtension("KHR_parallel_shader_compile") ? build() : null
            void early?.catch(() => {})

            try {
                if (readyToUpload) await readyToUpload
                if (released) throw new Error("released")

                const [batch, bitmaps] = await Promise.all([early ?? build(), decodedPromise])

                if (released) {
                    batch.face.dispose()
                    throw new Error("released")
                }

                program = batch.face
                quad = createQuadMesh(gl)
                gl.useProgram(program.program)
                gl.disable(gl.BLEND)
                gl.clearColor(0, 0, 0, 0)
                uniform2f(gl, program, "uMistTurn", 1, 0)
                uniform4fv(gl, program, "uDustPath", dustPath)
                uniform4fv(gl, program, "uDustMeta", dustMeta)
                resize()

                // Off-thread decoding is already done, so hardware GPUs upload in one pass while software WebGL staggers 3 per frame
                const uploadsPerFrame = isSoftware ? 3 : bitmaps.length
                for (let i = 0; i < bitmaps.length; i += uploadsPerFrame) {
                    const end = Math.min(bitmaps.length, i + uploadsPerFrame)
                    for (let j = i; j < end; j++) {
                        const [name] = partEntries[j]!
                        // Activate the target unit before uploading so bindTexture inside uploadBitmapTexture never clobbers an earlier unit
                        gl.activeTexture(gl.TEXTURE0 + j)
                        const texture = uploadBitmapTexture(gl, bitmaps[j]!, {
                            flipY: false,
                            premultiplyAlpha: true,
                            mipmaps: true,
                            // The water goes on sideways without an end
                            wrapS: name === "water" ? gl.REPEAT : gl.CLAMP_TO_EDGE,
                            wrapT: gl.CLAMP_TO_EDGE,
                            minFilter: gl.LINEAR_MIPMAP_LINEAR,
                            magFilter: gl.LINEAR,
                        })
                        textures.push(texture)
                        bindTextureUnit(gl, program, uniformOf[name], j, texture)
                    }
                    if (end < bitmaps.length) {
                        await new Promise<void>((done) => requestAnimationFrame(() => done()))
                        if (released) throw new Error("released")
                    }
                }
                trackedBitmaps.length = 0
            } catch (error) {
                for (const bmp of trackedBitmaps) bmp.close()
                trackedBitmaps.length = 0
                throw error
            }
        },
        render(frame) {
            if (released || !program || !quad || canvas.width < 1 || canvas.height < 1 || gl.isContextLost()) return
            const { time, wake, state, glow, charge, chargeLevel, viewX, viewY, tilt } = frame
            gl.viewport(0, 0, canvas.width, canvas.height)
            gl.useProgram(program.program)
            uniform1f(gl, program, "uTime", time)
            uniform1f(gl, program, "uWake", wake)
            const grain = faceArt.glass.width / canvas.width
            uniform1f(gl, program, "uGrain", grain)
            uniform1f(gl, program, "uBlink", state.blink)
            const eye0 = state.eyes[0]
            const eye1 = state.eyes[1]
            eyeData[0] = eye0.x
            eyeData[1] = eye0.y
            eyeData[2] = eye0.scaleX
            eyeData[3] = eye0.scaleY
            eyeData[4] = eye1.x
            eyeData[5] = eye1.y
            eyeData[6] = eye1.scaleX
            eyeData[7] = eye1.scaleY
            uniform4fv(gl, program, "uEye", eyeData)
            const brow0 = state.brows[0]
            const brow1 = state.brows[1]
            browData[0] = brow0.x
            browData[1] = brow0.y
            browData[2] = Math.cos(-brow0.turn)
            browData[3] = Math.sin(-brow0.turn)
            browData[4] = brow1.x
            browData[5] = brow1.y
            browData[6] = Math.cos(-brow1.turn)
            browData[7] = Math.sin(-brow1.turn)
            uniform4fv(gl, program, "uBrow", browData)
            const cheek0 = state.cheeks[0]
            const cheek1 = state.cheeks[1]
            cheekData[0] = cheek0.x
            cheekData[1] = cheek0.y
            cheekData[2] = Math.cos(-cheek0.turn)
            cheekData[3] = Math.sin(-cheek0.turn)
            cheekData[4] = cheek1.x
            cheekData[5] = cheek1.y
            cheekData[6] = Math.cos(-cheek1.turn)
            cheekData[7] = Math.sin(-cheek1.turn)
            uniform4fv(gl, program, "uCheek", cheekData)
            uniform2f(gl, program, "uGaze", state.gaze.x, state.gaze.y)
            uniform2f(gl, program, "uCharge", charge, chargeLevel)
            uniform1f(gl, program, "uGlow", glow)
            uniform2f(gl, program, "uView", viewX, viewY)
            moveTide(time, wake, tilt, tide)
            uniform4fv(gl, program, "uTide", tideOfWaves)
            uniform1f(gl, program, "uChop", tide[4]!)
            if (wake > 0) {
                const mistAngle = time * mistSpeed
                uniform2f(gl, program, "uMistTurn", Math.cos(mistAngle), Math.sin(mistAngle))
                // One on its way in finishes before the next, so a second press on Copy doesn't cut it off
                if (chargeLevel > 0 && lastCharge === 0 && time - messageAt > swallowCalm) messageAt = time
                lastCharge = chargeLevel
                fillSwallow(time - messageAt, swallow)
                uniform4fv(gl, program, "uSwallow", swallow)
                // It starts as the still picture shows it, nine seconds in
                fillHoleLights(time + 9, grain, holeLight)
                uniform4fv(gl, program, "uHoleLight", holeLight)
                fillFaceDust(time, time - messageAt, dustPath, dustMeta)
                uniform4fv(gl, program, "uDustPath", dustPath)
                uniform4fv(gl, program, "uDustMeta", dustMeta)
            }
            quad.draw()
        },
        release,
    }
}
