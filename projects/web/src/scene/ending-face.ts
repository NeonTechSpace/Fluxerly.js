// The black hole of the conductor at the end of the page, drawn by the hero's own face shader with HOLE_ONLY, see face-shader.ts, so
// it moves as the hero's does: space streams in and bends around the void and its far side's light arcs over the top. Plain
// WebGL rather than three.js, so a page without the hero's scene loads only this. It draws only while it is on screen and the
// hero's face is not moving, see face-turn.ts, and at its first frame it is the painted glass again, so it takes over unseen

import { faceArt, lightest, type FacePartName } from "../lib/art"
import { heroFaceMoving, onHeroFace } from "./face-turn"
import { createTide, faceDustCount, faceShader, fillFaceDust, fillHoleLights, fillSwallow, holeLightCount } from "./face-shader"

export interface EndingFace {
    readonly canvas: HTMLCanvasElement
    // Loads the parts and builds the program without holding the page up
    load(): Promise<void>
    release(): void
}

// The picture's sharpest size, matching the hero's face cap
const maxPixelRatio = 1.5
// How long it takes to come alive from the painted glass, as the hero's face
const wakeSeconds = 2.6
// The parts the black hole, its water and the glass under them are made of. The rest are the end of the page's own layers
const partNames = ["far", "lens", "flow", "violet", "sheen", "water", "glass"] as const satisfies readonly FacePartName[]
const uniformOf: Record<(typeof partNames)[number], string> = { far: "uFar", lens: "uLens", flow: "uFlow", violet: "uViolet", sheen: "uSheen", water: "uWater", glass: "uGlass" }

// When in each round of the mouth's own charge its light nears the end of the strokes, in seconds, see ending-charge-run in
// src/components/sections/FooterSeaFloor.astro. That is when a message has reached this conductor
const mouthFull = 5.45
// How far the floating conductor leans to each side, see ending-float there
const floatLean = (1.4 * Math.PI) / 180

const smooth = (from: number, to: number, x: number) => {
    const t = Math.min(1, Math.max(0, (x - from) / (to - from)))
    return t * t * (3 - 2 * t)
}

// The sources as three.js would give them to the GPU: its attributes and precision before them, and nothing else changed
export const endingFaceSources = {
    vertex: `precision highp float;\nattribute vec3 position;\nattribute vec2 uv;\n${faceShader.vertexShader}`,
    fragment: `#define HOLE_ONLY\nprecision highp float;\n${faceShader.fragmentShader}`,
}

const compile = (gl: WebGL2RenderingContext, type: number, source: string) => {
    const shader = gl.createShader(type)!
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(`the black hole's shader: ${gl.getShaderInfoLog(shader)}`)
    return shader
}

// Gives null where WebGL 2 is missing. If the GPU drops it later, it lets go and calls onLost. Building the program and taking in each
// picture each wait for resting(), such as until the page has stopped scrolling, since each can cost a long frame
export function createEndingFace(slot: HTMLElement, onLost: () => void, resting: () => Promise<void> = async () => {}): EndingFace | null {
    const canvas = document.createElement("canvas")
    const gl = canvas.getContext("webgl2", { alpha: true, antialias: false, depth: false, stencil: false, premultipliedAlpha: true })
    if (!gl) return null
    canvas.dataset.endingFace = ""

    let released = false
    let ready = false
    let program: WebGLProgram | null = null
    const textures: WebGLTexture[] = []
    const buffers: WebGLBuffer[] = []
    let uTime: WebGLUniformLocation | null = null
    let uWake: WebGLUniformLocation | null = null
    let uDustPath: WebGLUniformLocation | null = null
    let uDustMeta: WebGLUniformLocation | null = null
    let uSwallow: WebGLUniformLocation | null = null
    let uTide: WebGLUniformLocation | null = null
    let uChop: WebGLUniformLocation | null = null
    let uGrain: WebGLUniformLocation | null = null
    let uHoleLight: WebGLUniformLocation | null = null
    const dustPath = new Float32Array(faceDustCount * 4)
    const dustMeta = new Float32Array(faceDustCount * 4)
    const swallow = new Float32Array(4)
    const holeLight = new Float32Array(holeLightCount * 4)
    const tide = new Float32Array(5)
    const tideOfWaves = tide.subarray(0, 4)
    const moveTide = createTide()
    fillFaceDust(0, -1, dustPath, dustMeta)

    // Its own clock runs only while it draws, so it carries on where it stopped rather than jumping
    let sceneTime = 0
    let last = -1
    let frame = 0
    let onScreen = false

    let sized = false
    const resize = () => {
        const width = slot.clientWidth
        const height = slot.clientHeight
        if (!width || !height) return
        // Its own pixels at the conductor's size on screen, which a page zoom makes larger than its layout says
        const zoom = slot.offsetWidth > 0 ? slot.getBoundingClientRect().width / slot.offsetWidth : 1
        const ratio = Math.min(maxPixelRatio, window.devicePixelRatio * zoom)
        const nextWidth = Math.max(1, Math.round(width * ratio))
        const nextHeight = Math.max(1, Math.round(height * ratio))
        if (sized && canvas.width === nextWidth && canvas.height === nextHeight) return
        sized = true
        canvas.width = nextWidth
        canvas.height = nextHeight
        if (ready) draw()
    }

    // The mouth beside it charges by the stylesheet, and the hole swallows what it took in. The animation ends whenever the page's
    // end leaves the screen, and another takes its place
    let mouth: Animation | undefined
    const swallowAge = () => {
        if (!mouth || mouth.playState === "idle") mouth = slot.parentElement?.querySelector(".charge")?.getAnimations()[0]
        const round = mouth?.effect?.getComputedTiming()
        return round?.progress == null ? -1 : (round.progress * Number(round.duration)) / 1000 - mouthFull
    }

    // The conductor floats by the stylesheet, which leans it to one side and then the other
    const floatsIn = slot.closest(".afloat")
    let floating: Animation | undefined
    const tilt = () => {
        if (!floating || floating.playState === "idle") floating = floatsIn?.getAnimations().find((one) => (one as CSSAnimation).animationName === "ending-float")
        const progress = floating?.effect?.getComputedTiming().progress
        return progress == null ? 0 : -floatLean * Math.sin(progress * Math.PI * 2)
    }

    const draw = () => {
        const wake = smooth(0, wakeSeconds, sceneTime)
        gl.viewport(0, 0, canvas.width, canvas.height)
        gl.uniform1f(uTime, sceneTime)
        gl.uniform1f(uWake, wake)
        const grain = faceArt.glass.width / canvas.width
        gl.uniform1f(uGrain, grain)
        moveTide(sceneTime, wake, tilt(), tide)
        gl.uniform4fv(uTide, tideOfWaves)
        gl.uniform1f(uChop, tide[4]!)
        if (wake > 0) {
            const age = swallowAge()
            fillSwallow(age, swallow)
            gl.uniform4fv(uSwallow, swallow)
            fillHoleLights(sceneTime + 9, grain, holeLight)
            gl.uniform4fv(uHoleLight, holeLight)
            fillFaceDust(sceneTime, age, dustPath, dustMeta)
            gl.uniform4fv(uDustPath, dustPath)
            gl.uniform4fv(uDustMeta, dustMeta)
        }
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    }

    const tick = (now: number) => {
        frame = 0
        if (last >= 0) sceneTime += Math.min(0.1, (now - last) / 1000)
        last = now
        draw()
        frame = requestAnimationFrame(tick)
    }

    // Moves while it is on screen, the tab is visible, and the hero's face is not moving. Held, it keeps its last frame
    const follow = () => {
        const moves = ready && !released && onScreen && !document.hidden && !heroFaceMoving()
        if (moves && !frame) {
            last = -1
            frame = requestAnimationFrame(tick)
        } else if (!moves && frame) {
            cancelAnimationFrame(frame)
            frame = 0
        }
    }
    const leaveTurn = onHeroFace(follow)
    document.addEventListener("visibilitychange", follow)
    const viewObserver = new IntersectionObserver((entries) => {
        onScreen = Boolean(entries[entries.length - 1]?.isIntersecting)
        follow()
    })
    const resizeObserver = new ResizeObserver(resize)

    const release = () => {
        if (released) return
        released = true
        follow()
        leaveTurn()
        document.removeEventListener("visibilitychange", follow)
        window.removeEventListener("resize", resize)
        window.visualViewport?.removeEventListener("resize", resize)
        viewObserver.disconnect()
        resizeObserver.disconnect()
        for (const texture of textures) gl.deleteTexture(texture)
        for (const buffer of buffers) gl.deleteBuffer(buffer)
        if (program) gl.deleteProgram(program)
        gl.getExtension("WEBGL_lose_context")?.loseContext()
        canvas.remove()
    }
    canvas.addEventListener("webglcontextlost", () => {
        if (released) return
        release()
        onLost()
    })

    return {
        canvas,
        release,
        async load() {
            const pictures = await Promise.all(
                partNames.map(async (name) => {
                    const picture = new Image()
                    // The glass has no AVIF file, a mask has to stay exact
                    picture.src = name === "glass" ? faceArt.parts.glass.src : await lightest(faceArt.parts[name].src)
                    await picture.decode()
                    return picture
                }),
            )
            await resting()
            if (released) throw new Error("released")

            program = gl.createProgram()!
            gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, endingFaceSources.vertex))
            gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, endingFaceSources.fragment))
            gl.linkProgram(program)
            if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(`the black hole's shader: ${gl.getProgramInfoLog(program)}`)
            gl.useProgram(program)

            // One quad over the glass, as three.js's plane of 1 by 1 with its texture's top row at the top
            const attribute = (name: string, values: number[], size: number) => {
                const buffer = gl.createBuffer()!
                buffers.push(buffer)
                gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
                gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(values), gl.STATIC_DRAW)
                const at = gl.getAttribLocation(program!, name)
                if (at < 0) return
                gl.enableVertexAttribArray(at)
                gl.vertexAttribPointer(at, size, gl.FLOAT, false, 0, 0)
            }
            attribute("position", [-0.5, -0.5, 0, 0.5, -0.5, 0, -0.5, 0.5, 0, 0.5, 0.5, 0], 3)
            attribute("uv", [0, 0, 1, 0, 0, 1, 1, 1], 2)

            uTime = gl.getUniformLocation(program, "uTime")
            uWake = gl.getUniformLocation(program, "uWake")
            uDustPath = gl.getUniformLocation(program, "uDustPath")
            uDustMeta = gl.getUniformLocation(program, "uDustMeta")
            uSwallow = gl.getUniformLocation(program, "uSwallow")
            uTide = gl.getUniformLocation(program, "uTide")
            uChop = gl.getUniformLocation(program, "uChop")
            uGrain = gl.getUniformLocation(program, "uGrain")
            uHoleLight = gl.getUniformLocation(program, "uHoleLight")
            gl.uniform1f(gl.getUniformLocation(program, "uGlow"), 0)
            gl.uniform2f(gl.getUniformLocation(program, "uView"), 0, 0)
            gl.uniform2f(gl.getUniformLocation(program, "uCharge"), 0, 0)
            gl.uniform4fv(uDustPath, dustPath)
            gl.uniform4fv(uDustMeta, dustMeta)

            // As the hero's face takes them: the top row first, color already multiplied by its alpha and no color conversion
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true)
            gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE)
            for (const [index, name] of partNames.entries()) {
                await resting()
                if (released) throw new Error("released")
                const texture = gl.createTexture()!
                textures.push(texture)
                gl.activeTexture(gl.TEXTURE0 + index)
                gl.bindTexture(gl.TEXTURE_2D, texture)
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, pictures[index]!)
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, name === "water" ? gl.REPEAT : gl.CLAMP_TO_EDGE)
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
                gl.generateMipmap(gl.TEXTURE_2D)
                gl.uniform1i(gl.getUniformLocation(program, uniformOf[name]), index)
                // One upload a frame, so the page keeps moving while they land
                await new Promise((done) => requestAnimationFrame(done))
                if (released) throw new Error("released")
            }
            gl.disable(gl.BLEND)
            gl.clearColor(0, 0, 0, 0)

            // Its first frame, where the GPU may finish building the program
            await resting()
            if (released) throw new Error("released")
            ready = true
            resize()
            resizeObserver.observe(slot)
            viewObserver.observe(slot)
            window.addEventListener("resize", resize, { passive: true })
            window.visualViewport?.addEventListener("resize", resize)
        },
    }
}
