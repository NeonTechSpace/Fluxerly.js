// The host of every sketch, a small working model on a canvas beside words that say the same in HTML, so nothing is lost where it
// never runs. It loads with its act, draws only while it is on screen and the tab is shown, and draws at fewer pixels when the
// machine can't keep up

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
    readonly layout?: (size: SketchSize) => void
    /** Draws one frame on an empty canvas. Seconds since the last frame are capped, so a pause never makes things jump */
    readonly draw: (frame: SketchSize & { readonly seconds: number; readonly time: number; readonly pointer: Pointer }) => void
}

// Screens of 120 Hz and more show every second frame, which costs half and looks the same
const shortestFrame = 9

/** Mount a sketch into a sized element and return what removes it. The brush measures in the host's own pixels */
export function mountSketch(host: HTMLElement, create: (brush: CanvasRenderingContext2D) => Sketch): () => void {
    const canvas = document.createElement("canvas")
    const brush = canvas.getContext("2d")
    // Without a canvas the words beside it stand alone
    if (!brush) return () => undefined
    canvas.setAttribute("aria-hidden", "true")
    canvas.style.display = "block"

    const pointer = { over: false, x: 0, y: 0 }
    // The host's own pixels, which stay the same however far the page is zoomed
    const sizeOf = (): SketchSize => ({ width: Math.max(1, host.clientWidth), height: Math.max(1, host.clientHeight) })
    let size = sizeOf()
    let density = Math.min(window.devicePixelRatio || 1, 2)
    let slow = 0
    let time = 0
    let last = performance.now()
    let waiting = 0

    // A canvas forgets its scale and its line ends with every change of size
    const fit = () => {
        canvas.width = Math.floor(size.width * density)
        canvas.height = Math.floor(size.height * density)
        canvas.style.width = `${size.width}px`
        canvas.style.height = `${size.height}px`
        brush.scale(density, density)
        brush.lineCap = "round"
    }
    const paint = (now: number) => {
        const passed = Math.max(0, now - last)
        last = now
        // About a second of frames under 40 a second halves the pixels, down to one per CSS pixel
        slow = passed > 25 ? slow + 1 : Math.max(0, slow - 2)
        if (slow > 40 && density > 1) {
            slow = 0
            density = Math.max(1, density / 2)
            fit()
        }
        const seconds = Math.min(passed / 1000, 0.05)
        time += seconds
        brush.clearRect(0, 0, size.width, size.height)
        sketch.draw({ ...size, seconds, time, pointer })
    }
    const run = (now: number) => {
        waiting = requestAnimationFrame(run)
        if (now - last >= shortestFrame) paint(now)
    }

    fit()
    const sketch = create(brush)
    sketch.layout?.(size)
    host.append(canvas)
    host.dataset.sketch = "on"
    paint(last)

    const ended = new AbortController()
    const listening = { passive: true, signal: ended.signal }
    let onScreen = false
    const sync = () => {
        cancelAnimationFrame(waiting)
        if (onScreen && !document.hidden) waiting = requestAnimationFrame(run)
    }
    const seen = new IntersectionObserver((entries) => {
        onScreen = Boolean(entries.at(-1)?.isIntersecting)
        sync()
    })
    seen.observe(host)
    document.addEventListener("visibilitychange", sync, listening)
    const resized = new ResizeObserver(() => {
        const next = sizeOf()
        if (next.width === size.width && next.height === size.height) return
        size = next
        fit()
        sketch.layout?.(size)
        paint(performance.now())
    })
    resized.observe(host)

    const place = (event: PointerEvent) => {
        const box = host.getBoundingClientRect()
        pointer.x = ((event.clientX - box.left) / box.width) * size.width
        pointer.y = ((event.clientY - box.top) / box.height) * size.height
        pointer.over = event.type !== "pointerleave"
    }
    for (const type of ["pointermove", "pointerleave", "pointerdown"] as const) host.addEventListener(type, place, listening)

    return () => {
        ended.abort()
        cancelAnimationFrame(waiting)
        seen.disconnect()
        resized.disconnect()
        canvas.remove()
        delete host.dataset.sketch
    }
}
