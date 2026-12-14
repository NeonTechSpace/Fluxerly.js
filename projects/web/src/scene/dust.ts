// Fine dust in the conductor's sky: a sparse field of tiny specks at two depths, drifting slowly
// toward the conductor's side the way the story runs, from the first reply to the bot of your
// dreams. The far specks sit in the haze behind the ribbon and move least with the camera, the
// near ones just behind the mid companions. Barely visible, never reflected

import { seededRandom } from "../lib/stars"
import { createPointsMesh, setBlendMode, uniform1f, uniform2f, uniformMat4, type GLProgram } from "./gl"
import type { HeroLayout } from "./layout"

const farCount = 64
const nearCount = 48
// Depth of each layer as a multiple of the conductor's depth, between the far companions, the
// ribbon and the mid companions
const farRatio = 4.4
const nearRatio = 1.8

export interface Dust {
    visible: boolean
    place(layout: HeroLayout, focal: number, restHeight: number, pixelRatio: number): void
    update(time: number): void
    draw(viewMatrix: Float32Array, projectionMatrix: Float32Array): void
    dispose(): void
}

export function createDust(gl: WebGL2RenderingContext, program: GLProgram): Dust {
    const random = seededRandom(2203)
    const count = farCount + nearCount
    const data = new Float32Array(count * 4)
    for (let i = 0; i < count; i++) {
        // Sky only: under the header and above the horizon glow, which the shader also fades
        data.set([random(), 0.08 + random() * 0.5, i < farCount ? farRatio : nearRatio, random()], i * 4)
    }
    const mesh = createPointsMesh(gl, program, { aDust: { data, size: 4 } }, count)

    let width = 1
    let height = 1
    let halfWidth = 0.5
    let horizon = 0
    let restHeight = 0
    let focal = 1
    let pixelRatio = 1
    let time = 0

    const dust: Dust = {
        visible: true,

        place(layout, nextFocal, nextRestHeight, nextPixelRatio) {
            width = layout.width
            height = layout.height
            halfWidth = layout.width / 2
            horizon = layout.horizon
            restHeight = nextRestHeight
            focal = nextFocal
            pixelRatio = nextPixelRatio
        },

        update(nextTime) {
            time = nextTime
        },

        draw(viewMatrix, projectionMatrix) {
            if (!dust.visible) return
            gl.useProgram(program.program)
            setBlendMode(gl, "additive")
            uniformMat4(gl, program, "projectionMatrix", projectionMatrix)
            uniformMat4(gl, program, "viewMatrix", viewMatrix)
            uniform2f(gl, program, "uSize", width, height)
            uniform1f(gl, program, "uHalfWidth", halfWidth)
            uniform1f(gl, program, "uHorizon", horizon)
            uniform1f(gl, program, "uRestHeight", restHeight)
            uniform1f(gl, program, "uFocal", focal)
            uniform1f(gl, program, "uTime", time)
            uniform1f(gl, program, "uPixelRatio", pixelRatio)
            mesh.draw()
        },

        dispose() {
            mesh.dispose()
        },
    }

    return dust
}
