// The docs' map answers a reader who stops at a link of its directory: the book fades into the object of that page, and back some time
// after the reader has left the links. A pointer on its way across the list changes nothing, and neither does the room beside a link or
// a page without an object of its own. It stays a quiet answer, so nothing slides, turns or plays by itself. Its pictures are asked for
// when a link is first stopped at. The objects also lean a little toward the pointer, each by how near it floats, and the key goes down
// when the search it opens is reached
import { animate } from "motion/mini"
import { lampOf, lightSrc, litPart, partFile, supportsAvif, type IconName, type IconPartSet } from "../lib/art"
import { partName, placePart, placeShadow } from "../lib/icon-parts-place"
import { lightLamp } from "../lib/motion/lamps"
import { play } from "../lib/motion/toys"

// How long a reader stops at a link before the object changes, and how long after the last link it changes back, in milliseconds
const rests = 200
const leaves = 900
// How far the objects of the first screen lean toward the pointer, in pixels, the nearest one the furthest
const leans = [
    [".start-book", 3],
    [".start-key", 5],
    [".start-plane", 8],
] as const

// The book goes on floating by its stylesheet while it fades
const endFades = (shown: HTMLElement) => {
    for (const running of shown.getAnimations()) if (!(running instanceof CSSAnimation)) running.cancel()
}

const loaded = async (image: HTMLImageElement, src: string) => {
    image.src = src
    await image.decode()
}

// Another object in the shape of a living one that is on the page already, whole at first
function objectLike(model: HTMLElement, name: string) {
    const figure = model.cloneNode(true) as HTMLElement
    for (const state of ["live", "partsLoading", "passing", "halt"]) delete figure.dataset[state]
    figure.dataset.toy = name
    figure.dataset.seen = ""
    figure.style.setProperty("--size", "640px")
    const source = figure.querySelector("source")!
    source.removeAttribute("sizes")
    source.srcset = `/art/icons/${name}-640.avif`
    const image = figure.querySelector<HTMLImageElement>(".whole")!
    image.src = `/art/icons/${name}-640.webp`
    image.loading = "eager"
    figure.querySelector(".lamp")?.remove()
    const burns = lampOf[name as IconName]
    if (burns) {
        const lamp = new Image()
        lamp.className = "lamp"
        lamp.dataset.burns = burns
        lamp.alt = ""
        lamp.src = lightSrc(name as IconName, 640)
        lightLamp(lamp)
        figure.querySelector("[data-whole]")!.append(lamp)
    }
    figure.addEventListener("click", () => play(figure))
    return { figure, image }
}

// Its painted parts take the whole picture's place once all of them are decoded, so it is never seen in pieces
async function bringToLife(figure: HTMLElement, name: string) {
    const box = figure.querySelector<HTMLElement>(".parts")
    const [shadow, part] = [box?.querySelector<HTMLImageElement>(".part-shadow"), box?.querySelector<HTMLImageElement>(".part")]
    const [{ default: all }, avif] = await Promise.all([import("../lib/icon-parts.json"), supportsAvif()])
    const set = (all as Partial<Record<IconName, IconPartSet>>)[name as IconName]
    const covers = figure.getBoundingClientRect().width * window.devicePixelRatio
    // A browser without AVIF has only the plain parts. Where they would be blurry, the object stays whole
    if (!box || !shadow || !part || !set || (!avif && covers > set.size * 1.5)) return
    shadow.style.cssText = placeShadow(set)
    const fileOf = (src: string) => (avif ? partFile(src, set, covers) : src)
    const painted = (src: string) => {
        const image = part.cloneNode() as HTMLImageElement
        for (const name of ["class", "style", "data-part", "data-move"]) image.removeAttribute(name)
        return { image, src: fileOf(src) }
    }
    const pictures: ReturnType<typeof painted>[] = []
    const lamps: HTMLImageElement[] = []
    const pieces = set.pieces.map((piece) => {
        const own = painted(piece.src)
        pictures.push(own)
        let element: HTMLElement = own.image
        // A part that changes with the lamp on carries its light along wherever it moves
        if (piece.lit) {
            const lit = painted(litPart(piece.src))
            lit.image.className = "lamp"
            lit.image.dataset.burns = lampOf[name as IconName]
            pictures.push(lit)
            lamps.push(lit.image)
            element = document.createElement("span")
            // The styles of Companion.astro only reach what carries their mark
            for (const { name: mark } of own.image.attributes) if (mark.startsWith("data-astro-cid-")) element.setAttribute(mark, "")
            element.append(own.image, lit.image)
        }
        element.className = "part"
        element.dataset.part = partName(piece.src)
        if (piece.move) element.dataset.move = piece.move.kind
        element.style.cssText = placePart(piece)
        return element
    })
    box.replaceChildren(shadow, ...pieces)
    await Promise.all([loaded(shadow, set.shadow), ...pictures.map(({ image, src }) => loaded(image, src))])
    figure.querySelector(".lamp:not(.parts *)")?.remove()
    figure.dataset.live = ""
    for (const lamp of lamps) lightLamp(lamp)
}

export function mount(map: HTMLElement) {
    const ended = new AbortController()
    const { signal } = ended
    const undo: (() => void)[] = []
    const model = map.querySelector<HTMLElement>(".companion:has(.part)")

    for (const place of map.querySelectorAll<HTMLElement>("[data-turns]")) {
        const object = place.querySelector<HTMLElement>("[data-turned]")
        const own = object?.querySelector<HTMLElement>(".painted-whole")
        const links = [...place.querySelectorAll<HTMLElement>("a[data-shows]")]
        if (!object || !own || !links.length || !model) continue
        const home = object.dataset.painted!
        let showing = home
        let front: HTMLElement = own
        let turn = 0
        let timer = 0

        const show = async (name: string) => {
            if (name === showing) return
            showing = name
            const mine = ++turn
            let next: HTMLElement = own
            if (name !== home) {
                const { figure, image } = objectLike(model, name)
                next = figure
                // A picture still on its way is waited for, so the place is never empty
                await image.decode().catch(() => {})
                if (mine !== turn || signal.aborted) return
                object.append(next)
                void bringToLife(figure, name).catch((reason) => console.warn("An object stays whole:", reason))
            }
            // The reader left before the other object was here, so nothing has changed
            if (next === front) return
            const last = front
            front = next
            place.toggleAttribute("data-turned-to", name !== home)
            for (const picture of [last, next]) endFades(picture)
            void animate(last, { opacity: [1, 0] }, { duration: 0.22, ease: "easeOut" }).then(() => {
                if (last !== own && last !== front) last.remove()
            })
            animate(next, { opacity: [0, 1] }, { duration: 0.34, ease: "easeOut" })
        }

        const soon = (name: string, delay: number) => {
            window.clearTimeout(timer)
            timer = window.setTimeout(() => void show(name), delay)
        }
        for (const link of links) {
            link.addEventListener("pointerenter", () => soon(link.dataset.shows!, rests), { signal })
            link.addEventListener("focus", () => soon(link.dataset.shows!, rests), { signal })
            for (const gone of ["pointerleave", "blur"]) link.addEventListener(gone, () => soon(home, leaves), { signal })
        }
        undo.push(() => {
            turn++
            window.clearTimeout(timer)
            place.removeAttribute("data-turned-to")
            for (const shown of [...object.children] as HTMLElement[]) {
                endFades(shown)
                if (shown !== own) shown.remove()
                else shown.removeAttribute("style")
            }
        })
    }

    const sky = map.querySelector<HTMLElement>(".start-sky")
    const floating = leans.flatMap(([name, reach]) => {
        const object = sky?.querySelector<HTMLElement>(name)
        return object ? [{ object, reach }] : []
    })
    if (sky && floating.length) {
        let frame = 0
        const lean = (x: number, y: number) => {
            cancelAnimationFrame(frame)
            frame = requestAnimationFrame(() => {
                for (const { object, reach } of floating) object.style.transform = `translate(${(x * reach).toFixed(1)}px, ${(y * reach * 0.7).toFixed(1)}px) rotate(${(x * reach * 0.1).toFixed(2)}deg)`
            })
        }
        sky.addEventListener("pointermove", ({ clientX, clientY }) => lean((clientX / window.innerWidth) * 2 - 1, (clientY / window.innerHeight) * 2 - 1), { signal, passive: true })
        sky.addEventListener("pointerleave", () => lean(0, 0), { signal })
        undo.push(() => {
            cancelAnimationFrame(frame)
            for (const { object } of floating) object.style.transform = ""
        })

        const key = sky.querySelector<HTMLElement>(".start-key [data-toy]")
        const field = sky.querySelector<HTMLElement>(".start-field")
        if (key && field) field.addEventListener("focus", () => play(key), { signal })
    }

    return () => {
        ended.abort()
        for (const end of undo) end()
    }
}
