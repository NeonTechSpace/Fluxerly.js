// The live conductor's bow tie, which wiggles from its knot as src/scene/face-life.ts decides. Nothing but the sky lies under most
// of the painted bow, so a turned copy over it would show the painted one behind. Instead a copy of the painted conductor drawn
// without the bow's own shape, with what lay under the bow (the frame's rim) back in its place, stands over the painted one, and the
// live bow goes over it. At rest they are the painted conductor again, so it takes over without being seen. The copy is drawn whole
// before it is shown: A CSS mask on the painted conductor hid the whole head for a moment while the browser readied the mask's
// picture. The painted conductor stays on the page, hidden, and still picks its file for the window's size, so when a window that
// grows gives it a larger file the copy is drawn again from that one

import { bowAvifSrcset, bowFile, bowSrcset, bowUnderFile, mascotArt, mascotWidthOf, supportsAvif } from "../lib/art"
import { prefetchCap } from "./cap"
import type { FacePart } from "./face-life"

export interface Bow {
    // Loads the pictures and puts them on the conductor once decoded; optional gate waits before DOM mount
    load(readyToMount?: Promise<void>): Promise<void>
    render(bow: FacePart): void
    release(): void
}

// The knot, as shares of the trimmed mascot
const knot = "49.23% 94.51%"

const prefetchedUrls = new Map<string, HTMLImageElement>()

const warmImage = (url: string): HTMLImageElement => {
    const existing = prefetchedUrls.get(url)
    if (existing) return existing
    const image = new Image()
    image.decoding = "async"
    image.src = url
    prefetchedUrls.set(url, image)
    return image
}

// Low-overhead image prefetch for cap cloth layers and matching-width bow layers once the mascot has resolved in Motion mode
export function prefetchCapAndBow(mascot?: HTMLImageElement | null): void {
    prefetchCap()
    if (typeof Image === "undefined") return
    const width = mascot?.currentSrc ? mascotWidthOf(mascot.currentSrc) : undefined
    if (!width) return
    void supportsAvif().then((avif) => {
        warmImage(avif ? mascotArt.bowAvif(width) : bowFile(width))
        warmImage(avif ? mascotArt.bowUnderAvif(width) : bowUnderFile(width))
    })
}

const decodeWithFallback = async (primary: string, fallback: string): Promise<HTMLImageElement> => {
    const first = prefetchedUrls.get(primary) ?? (() => {
        const image = new Image()
        image.decoding = "async"
        image.src = primary
        return image
    })()
    try {
        if (!(first.complete && first.naturalWidth > 0)) await first.decode()
        return first
    } catch {
        if (primary === fallback) throw new Error(`bow picture ${primary} failed to decode`)
        const second = new Image()
        second.decoding = "async"
        second.src = fallback
        await second.decode()
        return second
    }
}

export function createBow(conductor: HTMLElement, mascot: HTMLImageElement): Bow {
    const bow = new Image()
    bow.alt = ""
    bow.decoding = "async"
    // The same size as the conductor's own picture, so the bow is exactly as sharp
    bow.sizes = mascot.sizes
    Object.assign(bow.style, { position: "absolute", inset: "0", width: "100%", height: "100%", maxWidth: "none", pointerEvents: "none" })
    bow.style.transformOrigin = knot
    bow.style.willChange = "transform"
    bow.dataset.bow = ""

    const body = document.createElement("canvas")
    body.dataset.bowBody = ""
    body.setAttribute("aria-hidden", "true")
    Object.assign(body.style, { position: "absolute", inset: "0", width: "100%", height: "100%", pointerEvents: "none" })

    let released = false
    let useAvif = false
    // The painted conductor's file the copy is drawn from, and the latest drawing asked for, so an older one that finishes late is dropped
    let drawn = ""
    let asked = 0
    let lastTransform = ""

    // Decoded whole. A window that grows or turns while a picture loads can pick a larger file, which turns its decode down, so it waits
    // for that file instead, and only a file that fails fails
    const whole = (image: HTMLImageElement): Promise<void> =>
        image.decode().catch((reason: unknown) => {
            if (image.complete && image.naturalWidth > 0) return
            if (image.complete) throw reason
            return new Promise<void>((done, fail) => {
                const settled = new AbortController()
                const { signal } = settled
                image.addEventListener("load", () => (settled.abort(), done(whole(image))), { signal })
                image.addEventListener("error", () => (settled.abort(), fail(reason)), { signal })
            })
        })

    const bowMatchesWidth = (width: number) => {
        if (!bow.complete || bow.naturalWidth === 0) return false
        const current = bow.currentSrc
        return current.endsWith(mascotArt.bowAvif(width)) || current.endsWith(bowFile(width))
    }

    // Draws the copy from the painted conductor's present file, with the bow and what lies under it at the same width.
    // Reuses the already-decoded mascot and bow overlay when their sources match instead of decoding second copies, while
    // reading the true pixel dimensions from `under` (whose size is never density-shrunk by srcset)
    const draw = async (bowReady?: Promise<void>) => {
        const source = mascot.currentSrc
        if (!source || source === drawn) return
        const turn = ++asked
        const width = mascotWidthOf(source)
        if (!width) throw new Error(`the conductor's picture ${source} is none of its sizes`)

        const underPrimary = useAvif ? mascotArt.bowUnderAvif(width) : bowUnderFile(width)
        const underPromise = decodeWithFallback(underPrimary, bowUnderFile(width))
        if (bowReady) await bowReady
        const under = await underPromise
        if (released) throw new Error("released")
        if (turn !== asked) return

        // Reuse the live bow overlay directly when it resolved to the exact same width, eliminating a second decode
        const cut = bowMatchesWidth(width)
            ? bow
            : await decodeWithFallback(useAvif ? mascotArt.bowAvif(width) : bowFile(width), bowFile(width))
        if (released) throw new Error("released")
        if (turn !== asked) return

        let painted: HTMLImageElement = mascot
        if (!mascot.complete || mascot.naturalWidth === 0 || mascot.currentSrc !== source) {
            const fresh = new Image()
            fresh.decoding = "async"
            fresh.src = source
            await fresh.decode()
            if (released) throw new Error("released")
            if (turn !== asked) return
            painted = fresh
        }

        // At the painted conductor's own pixel size, so the copy is exactly as sharp. All of it in one task, so no frame shows it part drawn
        body.width = under.naturalWidth
        body.height = under.naturalHeight
        const pen = body.getContext("2d")
        if (!pen) throw new Error("no 2D canvas to draw the conductor without its bow")
        pen.drawImage(painted, 0, 0, body.width, body.height)
        pen.globalCompositeOperation = "destination-out"
        pen.drawImage(cut, 0, 0, body.width, body.height)
        pen.globalCompositeOperation = "source-over"
        pen.drawImage(under, 0, 0, body.width, body.height)
        drawn = source
    }

    // The painted conductor's file has changed with the window. Until the new copy is drawn the old one stands, only softer
    const follow = () => {
        if (released) return
        draw().catch((reason) => {
            if (!released) console.warn("The conductor's bow tie keeps its picture at the size it had:", reason)
        })
    }

    return {
        async load(readyToMount) {
            const [, avif] = await Promise.all([whole(mascot), supportsAvif()])
            if (released) throw new Error("released")
            useAvif = avif
            bow.srcset = avif ? bowAvifSrcset : bowSrcset
            const bowReady = whole(bow).catch(async (reason) => {
                if (!avif || released) throw reason
                useAvif = false
                bow.srcset = bowSrcset
                await whole(bow)
            })
            await draw(bowReady)
            if (readyToMount) await readyToMount
            if (released) throw new Error("released")
            // Over the painted conductor (after its <picture> wrapper when present) and under its face and cap
            const mascotAnchor = mascot.parentElement?.tagName === "PICTURE" ? mascot.parentElement : mascot
            mascotAnchor.after(body)
            conductor.append(bow)
            mascot.addEventListener("load", follow)
            // The copy is drawn by now, so the painted conductor goes from under it a frame later, where the live bow's turns would
            // show its bow
            await new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())))
            if (released) throw new Error("released")
            mascot.style.visibility = "hidden"
            // A file the window picked while this loaded
            follow()
        },
        render(part) {
            const next = `scale(${part.scaleX.toFixed(5)}, ${part.scaleY.toFixed(5)}) rotate(${part.turn.toFixed(5)}rad)`
            if (next !== lastTransform) {
                lastTransform = next
                bow.style.transform = next
            }
        },
        release() {
            released = true
            mascot.removeEventListener("load", follow)
            body.remove()
            bow.remove()
            // Restore the painted mascot once no live bow remains mounted on the conductor
            if (!conductor.querySelector("[data-bow]")) mascot.style.visibility = ""
        },
    }
}
