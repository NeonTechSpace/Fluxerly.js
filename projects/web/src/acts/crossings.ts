// The conductor's train where the page is too narrow for the signal line beside its words: a stretch of line crosses the empty
// space before each section, and the train rides over it as the reader scrolls by, one wagon longer every time.
// It is drawn on one low canvas in the gap it crosses. As elements, each car had surfaces of its own over a drawing as tall as the page,
// so the browser drew everything under them again whenever a train came or left, which a phone felt more with every wagon
import { lightest } from "../lib/art"
import { firstGap, follow, noseLength, wagonGap } from "../lib/motion/line"

const scale = 0.8
const step = 4
// In the night's own pixels: half as high as the train with its light and the waves of its line
const half = 74
// Sharper than this shows no more on things this small
const sharpest = 2

interface Crossing {
    /** Its middle on the page, and in the night */
    readonly y: number
    readonly top: number
    readonly wagons: number
    readonly total: number
    /** A place on it, from the left edge and from its middle */
    readonly pointAt: (along: number) => [number, number]
}

/** The engine's light on the line ahead, soft at every edge, as the train on wider pages has it from its styles */
function paintBeam(dots: number) {
    const canvas = document.createElement("canvas")
    canvas.width = 140 * dots
    canvas.height = 170 * dots
    const ink = canvas.getContext("2d")!
    ink.scale(dots, dots)
    const fan = ink.createConicGradient(((168 - 90) * Math.PI) / 180, 70, -8)
    for (const [turn, light] of [
        [0, 0],
        [8, 0.5],
        [16, 0.5],
        [24, 0],
        [360, 0],
    ] as const)
        fan.addColorStop(turn / 360, `rgb(190 246 255 / ${light})`)
    ink.fillStyle = fan
    ink.fillRect(0, 0, 140, 170)
    ink.globalCompositeOperation = "destination-in"
    ink.translate(70, 0)
    ink.scale(1, 170 / 150)
    const fade = ink.createRadialGradient(0, 0, 0, 0, 0, 150)
    fade.addColorStop(0, "#000")
    fade.addColorStop(1, "transparent")
    ink.fillStyle = fade
    ink.fillRect(-70, 0, 140, 150)
    return canvas
}

export function mount(driver: HTMLElement) {
    const ended = new AbortController()
    const { signal } = ended
    const train = driver.parentElement!.querySelector<HTMLElement>("[data-train]")!
    const night = train.closest<HTMLElement>("[data-night]")!
    const sections = [...night.querySelectorAll<HTMLElement>(":scope > section")]
    const cars = [...train.querySelectorAll<HTMLElement>("[data-car]")]
    const ns = "http://www.w3.org/2000/svg"
    let rails: SVGSVGElement[] = []
    const canvas = document.createElement("canvas")
    canvas.setAttribute("aria-hidden", "true")
    canvas.className = "crossing"
    canvas.hidden = true
    const ink = canvas.getContext("2d")!
    train.before(canvas)

    // The pictures come ready to draw, so none is worked out while the page moves
    const pictures = new Map<string, ImageBitmap | HTMLImageElement>()
    const fetchPicture = async (source: string) => {
        const image = new Image()
        image.src = await lightest(source)
        await image.decode()
        const ready = await createImageBitmap(image).catch(() => image)
        if (!signal.aborted) pictures.set(source, ready)
    }
    const sourceOf = (element: Element, of: string) => element.querySelector<HTMLImageElement>(of)!.dataset.src!
    const loads = cars.map((car) => sourceOf(car, "[data-load] img"))
    const wagon = sourceOf(cars[0]!, ".wagon")
    const loco = sourceOf(train, ".loco")

    let crossings: Crossing[] = []
    let current: Crossing | undefined
    const ride = { at: 0, speed: 0 }
    let last = 0
    let frame = 0
    let dots = 1
    let width = 0
    let beam: HTMLCanvasElement | undefined

    const measure = () => {
        const box = night.getBoundingClientRect()
        const zoom = night.offsetWidth > 0 ? box.width / night.offsetWidth : 1
        const top = box.top + window.scrollY
        width = night.offsetWidth
        for (const rail of rails) rail.remove()
        crossings = sections.slice(1).map((section, index) => {
            const above = (sections[index]!.getBoundingClientRect().bottom - box.top) / zoom
            const below = (section.getBoundingClientRect().top - box.top) / zoom
            const y = (above + below) / 2
            const wagons = Math.min(cars.length, index + 1)
            const tail = (firstGap + wagonGap * wagons + noseLength) * scale
            // From off one side to off the other, in a lazy wave, the other way around every time
            const way = index % 2 ? -1 : 1
            const lift = Math.min(12, Math.max(0, (below - above) / 2 - 24))
            const pointAt = (along: number): [number, number] => [way > 0 ? along - noseLength : width + noseLength - along, -Math.sin((along / width) * Math.PI * 2) * lift]
            return { y: top + y * zoom, top: y, wagons, total: width + tail + noseLength * scale, pointAt }
        })
        rails = crossings.map(({ top: middle, pointAt }) => {
            let path = ""
            for (let along = 0; along <= width + 2 * noseLength + step; along += step * 2) {
                const [x, at] = pointAt(along)
                path += `${path ? "L" : "M"}${x.toFixed(1)} ${(at + 20).toFixed(1)}`
            }
            const rail = document.createElementNS(ns, "svg")
            rail.setAttribute("aria-hidden", "true")
            rail.setAttribute("viewBox", `0 0 ${width} 40`)
            rail.classList.add("rails")
            rail.style.top = `${(middle - 20).toFixed(1)}px`
            for (const name of ["rail-glow", "rail"]) {
                const line = document.createElementNS(ns, "path")
                line.setAttribute("class", name)
                line.setAttribute("d", path)
                rail.append(line)
            }
            return rail
        })
        // Under the train, which has the same layer and comes after it
        canvas.before(...rails)
        const sharp = Math.min(sharpest, window.devicePixelRatio || 1) * zoom
        if (sharp !== dots || !beam) {
            dots = sharp
            beam = paintBeam(dots * scale)
        }
        canvas.width = Math.round(width * dots)
        canvas.height = Math.round(half * 2 * dots)
        canvas.style.height = `${half * 2}px`
        current = undefined
        wake()
    }

    // It comes on as its crossing enters the screen and has left before the crossing does
    const share = (crossing: Crossing) => (window.innerHeight * 0.94 - (crossing.y - window.scrollY)) / (window.innerHeight * 0.74)

    /** Puts one car on the line. Its body turns the way the line runs there, taken between its two ends, and its load stays upright */
    const place = ({ total, pointAt }: Crossing, along: number, body: () => void, load?: ImageBitmap | HTMLImageElement) => {
        const middle = Math.min(total, Math.max(0, along))
        const [x, y] = pointAt(middle)
        const [x1, y1] = pointAt(Math.max(0, middle - 18 * scale))
        const [x2, y2] = pointAt(Math.min(total, middle + 18 * scale))
        ink.save()
        ink.translate(x, y + half)
        ink.scale(scale, scale)
        ink.save()
        ink.rotate(Math.atan2(y2 - y1, x2 - x1) - Math.PI / 2)
        body()
        ink.restore()
        if (load) ink.drawImage(load, -19, -19, 38, 38)
        ink.restore()
    }
    const draw = (crossing: Crossing) => {
        ink.setTransform(dots, 0, 0, dots, 0, 0)
        ink.clearRect(0, 0, width, half * 2)
        const cart = pictures.get(wagon)
        const engine = pictures.get(loco)
        for (let index = 0; cart && index < crossing.wagons; index++) {
            const along = ride.at - (firstGap + wagonGap * index) * scale
            if (along > 0) place(crossing, along, () => ink.drawImage(cart, -22, -27, 44, 54), pictures.get(loads[index]!))
        }
        if (engine)
            place(crossing, ride.at, () => {
                ink.drawImage(beam!, -70, 26, 140, 170)
                ink.drawImage(engine, -22, -33.5, 44, 67)
            })
    }
    const ahead = (now: number) => {
        frame = 0
        const next = crossings.find((crossing) => share(crossing) > 0 && share(crossing) < 1)
        canvas.hidden = next === undefined
        if (!next) {
            current = undefined
            last = 0
            return
        }
        const goal = share(next) * next.total
        if (next !== current) {
            current = next
            ride.at = goal
            ride.speed = 0
            canvas.style.transform = `translateY(${(next.top - half).toFixed(1)}px)`
        }
        const rests = follow(ride, goal, last ? (now - last) / 1000 : 0.016, 90)
        last = rests ? 0 : now
        draw(next)
        if (!rests) frame = requestAnimationFrame(ahead)
    }
    const wake = () => {
        if (!frame) frame = requestAnimationFrame(ahead)
    }

    // An answer that opens moves what is below it, frame by frame, so the line is laid again once the page has settled
    let settle = 0
    const size = new ResizeObserver(() => {
        window.clearTimeout(settle)
        settle = window.setTimeout(measure, 200)
    })
    // Nothing of it is on the first screen, so nothing is measured or fetched before the reader sets off
    const setOff = () => {
        for (const source of new Set([wagon, loco, ...loads])) void fetchPicture(source).then(wake, () => {})
        measure()
        size.observe(night)
        window.addEventListener("scroll", wake, { passive: true, signal })
    }
    if (window.scrollY > 0) setOff()
    else window.addEventListener("scroll", setOff, { once: true, passive: true, signal })

    return () => {
        ended.abort()
        size.disconnect()
        window.clearTimeout(settle)
        cancelAnimationFrame(frame)
        for (const rail of rails) rail.remove()
        canvas.remove()
    }
}
