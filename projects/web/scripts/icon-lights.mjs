// The light a painted object gives off by itself, for the objects that have a lamp, a flame or a screen. It starts at the painted lamp in
// that shape and color, falls on the object's own surfaces as their paint takes it, and fades in the air around it. All of it is worked out
// here, in linear light, and kept as one small picture with room around the object, so a page only lays it over and the graphics card has
// nothing to blur or blend. src/lib/art.ts lists the objects, and src/components/Lamp.astro places the picture
import sharp from "sharp"

// The object's own pixels and the room around it on each side, a quarter of them. Light has no edges, so this is enough at any size
const side = 320
const room = side / 4
const full = side + 2 * room
// The lamps are marked in the 640 pixels of the painting
const marks = 640 / side

const clamp = (value) => Math.min(1, Math.max(0, value))
// How much a paint shines where a lamp is marked. A casing in the same box stays dark, since its color is another one
const paints = {
    cyan: (r, g, b) => clamp((Math.min(g, b) - 0.62) / 0.2) * clamp((Math.min(g, b) - r - 0.08) / 0.14),
    warm: (r, g, b) => clamp((r - 0.72) / 0.18) * clamp((g - 0.42) / 0.2) * clamp((r - b - 0.12) / 0.16),
    pale: (r, g, b) => clamp((Math.min(r, g, b) - 0.6) / 0.25),
    fire: (r, _g, b) => clamp((r - 0.5) / 0.25) * clamp((r - b + 0.12) / 0.3),
}

// Each object's lamps, marked by hand in the 640 pixels of its picture: left, top, right, bottom, the paint that shines there and how
// strongly. `air` is how much of the light leaves the object, little where a casing stands around the lamp
export const lamps = {
    "neonflux-bot": { air: 0.1, at: [[188, 160, 262, 255, "cyan", 1.3], [303, 185, 377, 280, "cyan", 1.3], [245, 380, 320, 460, "cyan", 0.5]] },
    "errors-beacon": { air: 0.34, at: [[245, 100, 385, 490, "warm", 1.05], [158, 210, 252, 338, "cyan", 0.8], [384, 210, 472, 338, "cyan", 0.8]] },
    "community-campfire": { air: 0.5, at: [[165, 190, 425, 450, "warm", 1.15], [165, 190, 425, 450, "pale", 1.1]] },
    "first-reply-radio": { air: 0.16, at: [[245, 205, 405, 340, "cyan", 1.15], [140, 10, 395, 120, "cyan", 1], [208, 345, 248, 388, "cyan", 0.9]] },
    "status-lighthouse": { air: 0.4, at: [[258, 130, 378, 205, "warm", 1.5], [258, 130, 378, 205, "pale", 1.5], [45, 70, 262, 240, "warm", 0.34], [374, 105, 600, 230, "warm", 0.34], [290, 300, 325, 352, "warm", 0.9]] },
    "cli-terminal": { air: 0.04, at: [[140, 130, 360, 335, "cyan", 1.2], [250, 205, 345, 245, "warm", 1.2], [355, 360, 388, 390, "cyan", 1]] },
    "testing-flask": { air: 0.12, at: [[215, 285, 420, 480, "cyan", 1], [140, 455, 500, 520, "cyan", 0.8]] },
    "production-server": { air: 0.05, at: [[165, 150, 385, 560, "cyan", 1.15], [165, 150, 385, 560, "warm", 1.1]] },
    "quick-start-rocket": { air: 0.42, at: [[205, 395, 370, 580, "warm", 1.3], [205, 395, 370, 580, "pale", 1.2], [205, 395, 370, 580, "fire", 0.5]] },
    "rate-limit-signal": { air: 0.14, at: [[225, 215, 350, 320, "warm", 1.1]] },
    "health-gauge": { air: 0.05, at: [[135, 85, 345, 375, "cyan", 0.8], [345, 95, 465, 235, "warm", 0.8], [165, 285, 430, 350, "cyan", 1]] },
    "star-drop": { air: 0.1, at: [[250, 225, 400, 370, "warm", 1.4]] },
    "cache-disc": { air: 0.14, at: [[205, 45, 465, 560, "warm", 0.7], [205, 45, 465, 560, "pale", 0.4]] },
    "events-bell": { air: 0.3, at: [[405, 120, 590, 375, "cyan", 1.15], [405, 120, 590, 375, "pale", 0.9]] },
    "announce-megaphone": { air: 0.3, at: [[0, 70, 100, 290, "cyan", 1.2], [320, 265, 430, 380, "cyan", 0.5]] },
    "shard-crystals": { air: 0.16, at: [[60, 0, 595, 600, "cyan", 0.42], [60, 0, 595, 600, "pale", 0.5]] },
    "config-sliders": { air: 0.05, at: [[395, 195, 525, 320, "cyan", 1.1], [92, 500, 142, 545, "cyan", 1.3], [205, 522, 250, 560, "warm", 1.3], [305, 545, 355, 585, "cyan", 1.3], [365, 395, 515, 545, "cyan", 0.5]] },
    "oauth-keycard": { air: 0.04, at: [[100, 480, 265, 560, "cyan", 1.1], [335, 425, 465, 545, "cyan", 1.1], [335, 425, 465, 545, "pale", 1]] },
    "commands-key": { air: 0.04, at: [[225, 125, 405, 330, "cyan", 1.2], [225, 125, 405, 330, "pale", 0.8]] },
}

const toLinear = (value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
const toScreen = (value) => (value <= 0.0031308 ? 12.92 * value : 1.055 * value ** (1 / 2.4) - 0.055)

// Three boxes in a row come as close to a soft lens as the eye can tell. Each goes along the rows and writes what it finds as columns, so
// the second pass over the same lines goes down the picture
function spread(light, radius) {
    let from = light
    for (let pass = 0; pass < 6; pass++) {
        const to = new Float32Array(from.length)
        for (let c = 0; c < 3; c++) {
            for (let row = 0; row < full; row++) {
                const start = row * full * 3 + c
                const last = start + (full - 1) * 3
                let sum = from[start] * (radius + 1)
                for (let index = 1; index <= radius; index++) sum += from[start + index * 3]
                for (let index = 0; index < full; index++) {
                    to[(index * full + row) * 3 + c] = sum / (2 * radius + 1)
                    sum += from[Math.min(last, start + (index + radius + 1) * 3)] - from[Math.max(start, start + (index - radius) * 3)]
                }
            }
        }
        from = to
    }
    return from
}

// Further from its lamp a color is purer, as at dusk: gold goes to amber and cyan to sea blue
function purer(light, by) {
    const out = new Float32Array(light.length)
    for (let at = 0; at < light.length; at += 3) {
        const middle = (light[at] + light[at + 1] + light[at + 2]) / 3
        for (let c = 0; c < 3; c++) out[at + c] = Math.max(0, middle + (light[at + c] - middle) * by)
    }
    return out
}

/** The light of one object, as a transparent picture to lay over it. `picture` is its whole painting */
export async function lightOf(picture, { air, at: marked }) {
    const art = await sharp(picture).resize(side, side, { fit: "contain", background: "#0000" }).ensureAlpha().raw().toBuffer()
    const lit = new Float32Array(full * full * 3)
    const paint = new Float32Array(full * full * 3)
    const solid = new Float32Array(full * full)
    for (let y = 0; y < side; y++) {
        for (let x = 0; x < side; x++) {
            const from = (y * side + x) * 4
            const to = (y + room) * full + x + room
            const color = [art[from] / 255, art[from + 1] / 255, art[from + 2] / 255]
            solid[to] = art[from + 3] / 255
            let shines = 0
            for (const [left, top, right, bottom, kind, power] of marked) if (x * marks >= left && x * marks < right && y * marks >= top && y * marks < bottom) shines = Math.max(shines, paints[kind](...color) * power)
            for (let c = 0; c < 3; c++) {
                paint[to * 3 + c] = toLinear(color[c]) * solid[to]
                lit[to * 3 + c] = paint[to * 3 + c] * shines
            }
        }
    }
    // Parts of an object move a little under its light, so the light holds no sharp shape that would stay behind them
    const skin = spread(paint, 5)
    const close = spread(lit, 7)
    const around = purer(spread(lit, 19), 1.25)
    const far = purer(spread(lit, 46), 1.55)
    const out = Buffer.alloc(full * full * 4)
    // The same grain every time, so the long fade shows no steps and a second run writes the same file
    let seed = 7
    const grain = () => (seed = (seed * 16807) % 2147483647) / 2147483647
    for (let index = 0; index < full * full; index++) {
        const p = index * 3
        // Gold in cyan light and cyan in golden light would both turn green. Painted metal shows little of a light that is not its own
        const gold = (skin[p] - skin[p + 2]) / (Math.max(skin[p], skin[p + 2]) + 0.02)
        const warmth = (around[p] + far[p] - around[p + 2] - far[p + 2]) / (Math.max(around[p] + far[p], around[p + 2] + far[p + 2]) + 1e-6)
        const takes = 1 - 0.82 * Math.max(0, gold) * Math.max(0, -warmth) - 0.8 * Math.max(0, -gold) * Math.max(0, warmth)
        const color = [0, 1, 2].map((c) => {
            const at = p + c
            const onSkin = (1.3 * close[at] + 4.6 * around[at] + 2.2 * far[at]) * takes * (0.045 + 1.9 * skin[at]) * (1 - 0.72 * Math.min(1, close[at] * 3)) + 0.14 * close[at]
            const inAir = (0.9 * close[at] + around[at] + 0.8 * far[at]) * air
            return toScreen(Math.min(1, onSkin * solid[index] + inAir * (1 - solid[index])))
        })
        const strength = Math.max(...color)
        const x = index % full
        const y = Math.floor(index / full)
        // Gone before the picture ends
        const edge = Math.min(1, Math.min(x, y, full - 1 - x, full - 1 - y) / 35)
        for (let c = 0; c < 3; c++) out[index * 4 + c] = strength ? (color[c] / strength) * 255 : 0
        out[index * 4 + 3] = Math.min(255, Math.max(0, strength * edge * edge * (3 - 2 * edge) * 255 + (strength > 0.004 ? (grain() + grain() - 1) * 0.6 : 0)))
    }
    return sharp(out, { raw: { width: full, height: full, channels: 4 } })
}
