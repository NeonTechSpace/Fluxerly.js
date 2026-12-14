// The live conductor's cap: The cloth of the cap apart, the same pictures the conductor at the end of the page fills, laid over the
// painted cap and moved as src/scene/face-life.ts decides. At rest they cover the painted cap exactly, and they only ever grow, so
// it can take over without being seen and the painted cap never shows behind it

import { mascotArt, supportsAvif } from "../lib/art"
import type { FaceState } from "./face-life"

export interface Cap {
    // Loads the pictures and puts them on the conductor once decoded; optional gate waits before DOM mount
    load(readyToMount?: Promise<void>): Promise<void>
    render(cap: FaceState["cap"]): void
    release(): void
}

// Where the air comes in, as shares of the trimmed mascot: The whole cap grows from its band, the fan and the fold from under them
const capOrigin = "49.7% 45%"
const clothOrigin = "49.7% 33.5%"

const layer = <Element extends HTMLElement>(element: Element, origin: string) => {
    Object.assign(element.style, { position: "absolute", inset: "0", width: "100%", height: "100%", maxWidth: "none", transformOrigin: origin, willChange: "transform", pointerEvents: "none" })
    return element
}

const picture = () => {
    const image = new Image()
    image.alt = ""
    image.decoding = "async"
    return layer(image, clothOrigin)
}

const loadPicture = async (image: HTMLImageElement, primary: string, fallback: string) => {
    image.src = primary
    try {
        await image.decode()
    } catch {
        if (primary === fallback) throw new Error(`cap picture ${primary} failed to decode`)
        image.src = fallback
        await image.decode()
    }
}

let capPrefetched: HTMLImageElement[] | null = null

// Warms the three cap cloth images in the browser cache once AVIF support is known
export function prefetchCap(): void {
    if (capPrefetched || typeof Image === "undefined") return
    const refs: HTMLImageElement[] = []
    capPrefetched = refs
    void supportsAvif().then((avif) => {
        const urls = avif
            ? [mascotArt.endingFanAvif, mascotArt.endingFoldAvif, mascotArt.endingSeatAvif]
            : [mascotArt.endingFan, mascotArt.endingFold, mascotArt.endingSeat]
        for (const url of urls) {
            const img = new Image()
            img.decoding = "async"
            img.src = url
            refs.push(img)
        }
    })
}

export function createCap(conductor: HTMLElement): Cap {
    const box = layer(document.createElement("div"), capOrigin)
    box.dataset.cap = ""
    const fan = picture()
    const fold = picture()
    const seat = picture()
    seat.style.willChange = ""
    box.append(fan, fold, seat)
    let released = false
    let lastWhole = ""
    let lastFan = ""
    let lastFold = ""

    const transform = (part: FaceState["cap"]["whole"]) => `scale(${part.scaleX.toFixed(5)}, ${part.scaleY.toFixed(5)}) rotate(${part.turn.toFixed(5)}rad)`

    return {
        async load(readyToMount) {
            const avif = await supportsAvif()
            if (released) throw new Error("released")
            await Promise.all([
                loadPicture(fan, avif ? mascotArt.endingFanAvif : mascotArt.endingFan, mascotArt.endingFan),
                loadPicture(fold, avif ? mascotArt.endingFoldAvif : mascotArt.endingFold, mascotArt.endingFold),
                loadPicture(seat, avif ? mascotArt.endingSeatAvif : mascotArt.endingSeat, mascotArt.endingSeat),
            ])
            if (readyToMount) await readyToMount
            if (released) throw new Error("released")
            conductor.append(box)
        },
        render({ whole, fan: fanState, fold: foldState }) {
            const nextWhole = transform(whole)
            if (nextWhole !== lastWhole) {
                lastWhole = nextWhole
                box.style.transform = nextWhole
            }
            const nextFan = transform(fanState)
            if (nextFan !== lastFan) {
                lastFan = nextFan
                fan.style.transform = nextFan
            }
            const nextFold = transform(foldState)
            if (nextFold !== lastFold) {
                lastFold = nextFold
                fold.style.transform = nextFold
            }
        },
        release() {
            released = true
            box.remove()
        },
    }
}
