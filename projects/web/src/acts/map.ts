// The docs' map answers a pointer: the object of the directory and of each place turns into the object of the page whose link is
// pointed at or reached with the keyboard, and back soon after the reader has left the links. Only a link turns it, never the empty
// room beside one. What arrives does its own small trick, made from its painted parts, as the objects of the homepage do. Its pictures are
// asked for when its link is first pointed at. The objects of the first screen also lean toward the pointer, each by how near it floats,
// and the key goes down when the search it opens is pointed at
import { animate } from "motion/mini"
import { partFile, supportsAvif, type IconName, type IconPartSet } from "../lib/art"
import { partName, placePart, placeShadow } from "../lib/icon-parts-place"
import { play } from "../lib/motion/toys"

const settle = [0.22, 1.28, 0.36, 1] as const
// How long a pointer rests on a link before the object turns, so one on its way across the list turns nothing, and how long after the
// last link it turns back, so going from one to the next never shows the first object in between
const rests = 70
const leaves = 420
// How far the objects of the first screen lean toward the pointer, in pixels, the nearest one the furthest
const leans = [
    [".start-book", 7],
    [".start-key", 13],
    [".start-plane", 20],
] as const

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
    const pieces = set.pieces.map((piece) => {
        const image = part.cloneNode() as HTMLImageElement
        image.dataset.part = partName(piece.src)
        if (piece.move) image.dataset.move = piece.move.kind
        else delete image.dataset.move
        image.style.cssText = placePart(piece)
        return { image, src: avif ? partFile(piece.src, set, covers) : piece.src }
    })
    box.replaceChildren(shadow, ...pieces.map(({ image }) => image))
    await Promise.all([loaded(shadow, set.shadow), ...pieces.map(({ image, src }) => loaded(image, src))])
    figure.dataset.live = ""
}

export function mount(map: HTMLElement) {
    const ended = new AbortController()
    const { signal } = ended
    const undo: (() => void)[] = []
    const model = map.querySelector<HTMLElement>(".companion:has(.part)")

    for (const place of map.querySelectorAll<HTMLElement>("[data-turns]")) {
        const object = place.querySelector<HTMLElement>("[data-turned]")
        const own = object?.querySelector("picture")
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
                const arrived = new Promise((done) => window.setTimeout(done, 240))
                void Promise.all([bringToLife(figure, name).catch((reason) => console.warn("An object stays whole:", reason)), arrived]).then(() => {
                    if (mine === turn && !signal.aborted) play(figure)
                })
            }
            // The reader left before the other object was here, so nothing has changed
            if (next === front) return
            const last = front
            front = next
            place.toggleAttribute("data-turned-to", name !== home)
            for (const picture of [last, next]) for (const running of picture.getAnimations()) running.cancel()
            void animate(last, { opacity: [1, 0], transform: ["none", "translateX(-26px) rotate(-7deg) scale(0.9)"] }, { duration: 0.16, ease: "easeIn" }).then(() => {
                if (last !== own && last !== front) last.remove()
            })
            animate(next, { opacity: [0, 1], transform: ["translateX(34px) rotate(9deg) scale(0.88)", "none"] }, { duration: 0.28, ease: settle })
        }

        const soon = (name: string, delay: number) => {
            window.clearTimeout(timer)
            timer = window.setTimeout(() => void show(name), delay)
        }
        for (const link of links) {
            link.addEventListener("pointerenter", () => soon(link.dataset.shows!, rests), { signal })
            link.addEventListener("focus", () => soon(link.dataset.shows!, 0), { signal })
            for (const gone of ["pointerleave", "blur"]) link.addEventListener(gone, () => soon(home, leaves), { signal })
        }
        undo.push(() => {
            turn++
            window.clearTimeout(timer)
            place.removeAttribute("data-turned-to")
            for (const shown of [...object.children] as HTMLElement[]) {
                for (const running of shown.getAnimations()) running.cancel()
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
                for (const { object, reach } of floating) object.style.transform = `translate(${(x * reach).toFixed(1)}px, ${(y * reach * 0.7).toFixed(1)}px) rotate(${(x * reach * 0.14).toFixed(2)}deg)`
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
        if (key && field) for (const near of ["pointerenter", "focus"]) field.addEventListener(near, () => play(key), { signal })
    }

    return () => {
        ended.abort()
        for (const end of undo) end()
    }
}
