// Small things every sketch draws with. A glow is painted once into a picture of its own and only copied after that, since
// blurring on every frame is what makes a canvas slow
import type { P5 } from "../../../lib/motion/sketch"

export const ink = { cyan: "70, 227, 239", violet: "165, 124, 255", gold: "236, 196, 110", red: "255, 143, 156", ink: "238, 240, 255", faint: "154, 161, 198" } as const
export type Ink = keyof typeof ink

const pictures = new Map<string, HTMLCanvasElement>()

/** A spark has a white core. A halo is only light, for large faint ones */
function pictureOf(kind: "spark" | "halo", color: Ink) {
    const made = pictures.get(kind + color)
    if (made) return made
    const picture = document.createElement("canvas")
    picture.width = picture.height = 128
    const brush = picture.getContext("2d")!
    const light = brush.createRadialGradient(64, 64, 0, 64, 64, 64)
    if (kind === "spark") {
        light.addColorStop(0, "rgba(255, 255, 255, 1)")
        light.addColorStop(0.14, `rgba(${ink[color]}, 1)`)
        light.addColorStop(0.32, `rgba(${ink[color]}, 0.32)`)
    } else {
        light.addColorStop(0, `rgba(${ink[color]}, 1)`)
        light.addColorStop(0.5, `rgba(${ink[color]}, 0.34)`)
    }
    light.addColorStop(1, `rgba(${ink[color]}, 0)`)
    brush.fillStyle = light
    brush.fillRect(0, 0, 128, 128)
    pictures.set(kind + color, picture)
    return picture
}

export const brushOf = (p: P5) => p.drawingContext as CanvasRenderingContext2D

export function glow(brush: CanvasRenderingContext2D, color: Ink, x: number, y: number, size: number, strength = 1) {
    brush.globalAlpha = Math.min(1, strength)
    brush.drawImage(pictureOf("spark", color), x - size / 2, y - size / 2, size, size)
    brush.globalAlpha = 1
}

export function halo(brush: CanvasRenderingContext2D, color: Ink, x: number, y: number, size: number, strength: number) {
    brush.globalAlpha = Math.min(1, strength)
    brush.drawImage(pictureOf("halo", color), x - size / 2, y - size / 2, size, size)
    brush.globalAlpha = 1
}

export function words(brush: CanvasRenderingContext2D, text: string, x: number, y: number, size: number, color: Ink, { strength = 1, mono = false, align = "center" as CanvasTextAlign } = {}) {
    brush.font = `600 ${size}px ${mono ? '"JetBrains Mono", monospace' : '"Outfit Variable", sans-serif'}`
    brush.textAlign = align
    brush.textBaseline = "middle"
    brush.fillStyle = `rgba(${ink[color]}, ${strength})`
    brush.fillText(text, x, y)
}

export const ease = (share: number) => 1 - (1 - Math.min(1, Math.max(0, share))) ** 3
export const mix = (from: number, to: number, share: number) => from + (to - from) * share
