// What a splash throws up. The lake holds the night sky, so what flies out of it is stardust: droplets that fall back in, some of them as
// small stars, and fine dust that hangs over the water and twinkles out. A message falls from the conductor's bow tie as a small comet.
// Everything follows from a number and the time alone, so nothing is stored between frames

import { seededRandom } from "../lib/stars"
import { createPointsMesh, setBlendMode, uniform1f, uniform2f, uniformMat4, type GLProgram } from "./gl"

const count = 84
// Pixels per second and per second squared, at the conductor's size
const fall = 640

export const sprayShader = {
    vertexShader: /* glsl */ `
        // Which way it flies, how fast, how high, and a seed, all from 0 to 1
        attribute vec4 aDrop;
        uniform mat4 viewProjection;
        // Where on the water, and how many world units a pixel is there
        uniform vec2 uOrigin;
        uniform float uUnit;
        uniform float uAge;
        uniform float uPower;
        // Below 0 the droplets fly. From 0 to 1 the drop of light is on its way down, from this height
        uniform float uFall;
        uniform float uHeight;
        // 1 for the droplets, -1 for their mirror image in the water
        uniform float uSide;
        uniform float uPixelRatio;
        // The comet is close enough to the eye from below as well
        uniform float uClose;
        varying float vLight;
        varying vec3 vColor;
        varying float vStar;

        // The site's cyan and violet, a pink between them and a little gold
        vec3 cosmic(float pick) {
            vec3 color = mix(vec3(0.34, 0.92, 1.0), vec3(0.62, 0.45, 1.0), smoothstep(0.28, 0.46, pick));
            color = mix(color, vec3(1.0, 0.48, 0.86), smoothstep(0.62, 0.72, pick));
            return mix(color, vec3(1.0, 0.83, 0.48), smoothstep(0.86, 0.92, pick));
        }

        void main() {
            vec3 at = vec3(0.0);
            float size = 0.0;
            float pick = fract(aDrop.w * 7.31 + aDrop.x * 3.17);
            vLight = 0.0;
            vStar = 0.0;
            vColor = cosmic(pick);
            if (uFall >= 0.0) {
                // The comet: a white head, and a tail that turns from cyan to violet and pink and frays into sparks
                float back = aDrop.w;
                float t = uFall - back * 0.42;
                at = vec3((aDrop.x - 0.5) * 15.0 * back * back, uHeight * (1.0 - t * t), 0.0);
                size = mix(8.5, 2.2, sqrt(back)) * uClose;
                vLight = step(0.0, t) * (back < 0.05 ? 1.0 : mix(0.34, 0.2, back));
                vColor = mix(vec3(0.86, 0.98, 1.0), cosmic(0.16 + back * 0.62), smoothstep(0.02, 0.3, back));
                vStar = step(back, 0.02) + step(0.75, back) * step(0.5, aDrop.y);
            } else {
                // Every third one is dust: it slows down in the air, floats and twinkles out. The others fall back into the water
                float dust = step(0.66, fract(aDrop.z * 5.7 + aDrop.y));
                float t = uAge - aDrop.w * 0.09;
                float rise = (120.0 + 260.0 * aDrop.z * aDrop.z) * uPower;
                float out2 = (22.0 + 120.0 * aDrop.y) * uPower;
                float angle = aDrop.x * 6.28318;
                float slowed = mix(t, (1.0 - exp(-2.6 * t)) / 2.6, dust);
                float high = rise * slowed - mix(${(fall / 2).toFixed(1)}, 14.0, dust) * t * t;
                at = vec3(cos(angle) * out2 * slowed, high, sin(angle) * out2 * slowed);
                at.x += dust * sin(uAge * 2.2 + aDrop.x * 40.0) * 5.0 * t;
                size = mix(2.6 + 5.0 * aDrop.w * aDrop.w, 1.8 + 1.8 * aDrop.w, dust);
                float twinkle = 0.62 + 0.38 * sin(uAge * (11.0 + 14.0 * aDrop.x) + aDrop.w * 50.0);
                vLight = step(0.0, t) * smoothstep(-0.5, 2.5, high) * smoothstep(0.0, 0.05, t) * mix(1.0, twinkle * (1.0 - smoothstep(0.7, 1.9, t)), dust) * mix(1.0, twinkle, 0.35);
                vStar = step(0.62, fract(aDrop.w * 3.3 + aDrop.z)) * (1.0 - dust * 0.5);
                vColor = mix(vColor, vec3(1.0), 0.28 * exp(-t * 4.0));
            }
            at.y *= uSide;
            vLight *= uSide > 0.0 ? 1.0 : 0.34;
            gl_Position = viewProjection * vec4(vec3(uOrigin.x, 0.0, uOrigin.y) + at * uUnit, 1.0);
            // A star needs room for its points
            gl_PointSize = vLight > 0.0 ? size * mix(2.6, 4.6, min(vStar, 1.0)) * uPixelRatio : 0.0;
        }
    `,
    fragmentShader: /* glsl */ `
        varying float vLight;
        varying vec3 vColor;
        varying float vStar;

        void main() {
            vec2 p = gl_PointCoord * 2.0 - 1.0;
            float r2 = dot(p, p);
            float star = min(vStar, 1.0);
            // A hot white middle in a colored haze, and for a star four fine points
            float middle = exp(-r2 * mix(11.0, 60.0, star));
            float haze = exp(-r2 * mix(3.0, 9.0, star)) * (1.0 - r2) * 0.55;
            vec2 q = abs(p);
            float points = (exp(-q.x * 26.0 - q.y * 3.6) + exp(-q.y * 26.0 - q.x * 3.6)) * star * (1.0 - smoothstep(0.7, 1.0, max(q.x, q.y)));
            gl_FragColor = vec4((mix(vColor, vec3(1.0), 0.72) * middle + vColor * (max(haze, 0.0) + points * 0.8)) * vLight, 1.0);
        }
    `,
}

export interface Splash {
    readonly x: number
    readonly z: number
    readonly unit: number
    readonly power: number
}

export function createSpray(gl: WebGL2RenderingContext, program: GLProgram) {
    const random = seededRandom(7741)
    const data = new Float32Array(count * 4)
    for (let index = 0; index < count * 4; index++) data[index] = random()
    const mesh = createPointsMesh(gl, program, { aDrop: { data, size: 4 } }, count)

    // From below there is no mirror image, since the water it would lie in is what the viewer looks through
    const draw = (viewProjection: Float32Array, pixelRatio: number, splash: Splash, age: number, falling: number, height: number, fromBelow: boolean) => {
        gl.useProgram(program.program)
        setBlendMode(gl, "additive")
        uniformMat4(gl, program, "viewProjection", viewProjection)
        uniform2f(gl, program, "uOrigin", splash.x, splash.z)
        uniform1f(gl, program, "uUnit", splash.unit)
        uniform1f(gl, program, "uPower", splash.power)
        uniform1f(gl, program, "uPixelRatio", pixelRatio)
        uniform1f(gl, program, "uAge", age)
        uniform1f(gl, program, "uFall", falling)
        uniform1f(gl, program, "uHeight", height)
        uniform1f(gl, program, "uClose", fromBelow ? 0.6 : 1)
        for (const side of fromBelow ? [1] : [-1, 1]) {
            uniform1f(gl, program, "uSide", side)
            mesh.draw()
        }
    }
    return { draw, dispose: () => mesh.dispose() }
}

/** Seconds until the last droplet is back in the water and the dust is out */
export const spraySeconds = 2
