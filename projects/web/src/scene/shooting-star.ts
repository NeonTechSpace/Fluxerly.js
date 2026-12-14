// A shooting star once in each breath of the conductor's waves, while they are at their darkest.
// It falls at the depth of the stars and the dome, high across the open sky between the words and
// the conductor, above the observatory, and is gone before it reaches the hat. The sky only: the
// water does not mirror it

import { mat4Compose2D, mat4Multiply, setBlendMode, uniform1f, uniformMat4, type GLMesh, type GLProgram } from "./gl"
import type { HeroLayout } from "./layout"
import { breathSeconds, noise, starSeconds, starStart } from "./rhythm"

// Room past the head for its glow, and half the quad's width, in pixels
const pad = 12
const half = 7

export interface ShootingStar {
    visible: boolean
    place(layout: HeroLayout, focal: number, restHeight: number, ratio: number): void
    update(time: number): void
    draw(
        gl: WebGL2RenderingContext,
        program: GLProgram,
        quad: GLMesh,
        viewMatrix: Float32Array,
        projectionMatrix: Float32Array,
        modelMat: Float32Array,
        mvMat: Float32Array,
    ): void
    dispose(): void
}

export function createShootingStar(): ShootingStar {
    let layout: HeroLayout | null = null
    let restHeight = 0
    let depth = 0
    let ratio = 1
    let x = 0
    let y = 0
    let z = 0
    let rotZ = 0
    let scaleX = 1
    let scaleY = 1
    let length = 1
    let reach = 1
    let alpha = 0

    const star: ShootingStar = {
        visible: false,

        place(next, focal, height, depthRatio) {
            layout = next
            restHeight = height
            ratio = depthRatio
            depth = focal * depthRatio
        },

        // Runs every frame and allocates nothing
        update(time) {
            star.visible = false
            if (!layout || layout.stacked) return
            const breath = Math.floor(time / breathSeconds)
            const p = (time - starStart(breath)) / starSeconds
            if (p <= 0 || p >= 1) return
            const { width, height } = layout
            // Each star takes its own line: where it starts, how steeply it falls and how far it goes
            const fromX = width * (0.31 + 0.05 * noise(breath, 7))
            const fromY = height * (0.012 + 0.02 * noise(breath, 8))
            const angle = ((14 + 6 * noise(breath, 9)) * Math.PI) / 180
            const travel = width * (0.18 + 0.04 * noise(breath, 10))
            const trail = height * (0.09 + 0.03 * noise(breath, 11))
            const dx = Math.cos(angle)
            const dy = Math.sin(angle)
            // Quick at first, easing as it burns out
            const reached = travel * (1 - (1 - p) ** 1.5)
            length = Math.max(1, Math.min(trail, reached + 2))
            const headX = fromX + dx * reached
            const headY = fromY + dy * reached
            reach = length + pad
            // The quad's middle, from the tail to just past the head
            const midX = headX - dx * (length - pad) * 0.5
            const midY = headY - dy * (length - pad) * 0.5
            x = (midX - width / 2) * ratio
            y = restHeight + (layout.horizon - midY) * ratio
            z = -depth
            rotZ = -angle
            scaleX = reach * ratio
            scaleY = half * 2 * ratio
            alpha = Math.min(1, p / 0.12) * Math.min(1, (1 - p) / 0.4) * 0.9
            star.visible = true
        },

        draw(gl, program, quad, viewMatrix, projectionMatrix, modelMat, mvMat) {
            if (!star.visible) return
            mat4Compose2D(modelMat, x, y, z, rotZ, scaleX, scaleY)
            mat4Multiply(mvMat, viewMatrix, modelMat)
            gl.useProgram(program.program)
            setBlendMode(gl, "additive")
            uniformMat4(gl, program, "projectionMatrix", projectionMatrix)
            uniformMat4(gl, program, "modelViewMatrix", mvMat)
            uniform1f(gl, program, "uLength", length)
            uniform1f(gl, program, "uReach", reach)
            uniform1f(gl, program, "uHalf", half)
            uniform1f(gl, program, "uAlpha", alpha)
            quad.draw()
        },

        dispose() {},
    }

    return star
}
