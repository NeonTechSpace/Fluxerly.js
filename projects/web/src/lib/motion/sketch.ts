// The host of every p5.js sketch. A sketch is a small working model beside words that say the same in HTML, so nothing is
// lost where it never runs. It loads with its act, draws only while it is on screen and the tab is shown, and draws at
// fewer pixels when the machine can't keep up. Only p5's core, shapes, colors and math are used, a third of the library
import type P5 from "p5"

export type { P5 }

export interface SketchSize {
    readonly width: number
    readonly height: number
}

export interface Pointer {
    /** Whether the pointer is over the sketch */
    readonly over: boolean
    readonly x: number
    readonly y: number
}

export interface Sketch {
    /** Runs at the start and after every change of size */
    readonly layout?: (p: P5, size: SketchSize) => void
    /** Draws one frame. Seconds since the last frame are capped, so a pause never makes things jump */
    readonly draw: (p: P5, frame: SketchSize & { readonly seconds: number; readonly time: number; readonly pointer: Pointer }) => void
    readonly press?: (point: { readonly x: number; readonly y: number }) => void
}

/** A pause in which the page can draw, so reading p5 and starting a sketch are two short jobs and not one long one */
const breath = () => new Promise<void>((done) => ("requestIdleCallback" in window ? requestIdleCallback(() => done(), { timeout: 400 }) : setTimeout(done, 50)))

async function loadP5(): Promise<typeof P5> {
    const [{ default: Core }, ...parts] = await Promise.all([import("p5/core"), import("p5/shape"), import("p5/color"), import("p5/math")])
    for (const { default: add } of parts) add(Core)
    // Every change of a canvas' size asks p5's accessibility part whether to describe the drawing again. That part is left
    // out here, because the words beside a sketch describe it, so the answer is no
    const asked = Core.prototype as unknown as { _addAccsOutput?: () => boolean }
    asked._addAccsOutput ??= () => false
    await breath()
    return Core
}

let library: Promise<typeof P5> | undefined

/** Mount a sketch into a sized element and return what removes it */
export function mountSketch(host: HTMLElement, create: (p: P5) => Sketch): () => void {
    let instance: P5 | undefined
    let ended = false
    const cleanUp: (() => void)[] = []

    const begin = (Core: typeof P5) => {
        if (ended) return
        const pointer = { over: false, x: 0, y: 0 }
        // The host's own pixels, which stay the same however far the page is zoomed
        const sizeOf = (): SketchSize => ({ width: Math.max(1, host.clientWidth), height: Math.max(1, host.clientHeight) })
        let size = sizeOf()
        let density = Math.min(window.devicePixelRatio || 1, 2)
        let slow = 0
        let time = 0

        instance = new Core((p: P5) => {
            let sketch: Sketch
            p.setup = () => {
                p.pixelDensity(density)
                const canvas = p.createCanvas(size.width, size.height)
                canvas.elt.setAttribute("aria-hidden", "true")
                canvas.elt.style.display = "block"
                sketch = create(p)
                sketch.layout?.(p, size)
                p.noLoop()
                host.dataset.sketch = "on"

                let onScreen = false
                const sync = () => (onScreen && !document.hidden ? p.loop() : p.noLoop())
                const seen = new IntersectionObserver(([entry]) => {
                    onScreen = Boolean(entry?.isIntersecting)
                    sync()
                })
                seen.observe(host)
                document.addEventListener("visibilitychange", sync)
                const resized = new ResizeObserver(() => {
                    const next = sizeOf()
                    if (next.width === size.width && next.height === size.height) return
                    size = next
                    p.resizeCanvas(size.width, size.height, true)
                    sketch.layout?.(p, size)
                    if (!p.isLooping()) void p.redraw()
                })
                resized.observe(host)

                const place = (event: PointerEvent) => {
                    const box = host.getBoundingClientRect()
                    pointer.x = ((event.clientX - box.left) / box.width) * size.width
                    pointer.y = ((event.clientY - box.top) / box.height) * size.height
                    pointer.over = event.type !== "pointerleave"
                }
                const press = (event: PointerEvent) => {
                    place(event)
                    sketch.press?.({ x: pointer.x, y: pointer.y })
                }
                host.addEventListener("pointermove", place, { passive: true })
                host.addEventListener("pointerleave", place, { passive: true })
                host.addEventListener("pointerdown", press, { passive: true })
                cleanUp.push(() => {
                    seen.disconnect()
                    resized.disconnect()
                    document.removeEventListener("visibilitychange", sync)
                    host.removeEventListener("pointermove", place)
                    host.removeEventListener("pointerleave", place)
                    host.removeEventListener("pointerdown", press)
                })
            }
            p.draw = () => {
                const seconds = Math.min(p.deltaTime / 1000, 0.05)
                time += seconds
                sketch.draw(p, { ...size, seconds, time, pointer })
                // About a second of frames under 40 a second halves the pixels, down to one per CSS pixel
                slow = p.deltaTime > 25 ? slow + 1 : Math.max(0, slow - 2)
                if (slow > 40 && density > 1) {
                    slow = 0
                    density = Math.max(1, density / 2)
                    p.pixelDensity(density)
                }
            }
        }, host)
    }

    library ??= loadP5()
    library.then(begin).catch((error: unknown) => {
        library = undefined
        console.warn("A sketch didn't start, so its text stands alone:", error)
    })

    return () => {
        ended = true
        for (const undo of cleanUp) undo()
        instance?.remove()
        delete host.dataset.sketch
    }
}
