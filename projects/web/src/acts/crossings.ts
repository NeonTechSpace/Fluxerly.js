// The conductor's train where the page is too narrow for the signal line beside its words: a stretch of line crosses the empty
// space before each section, and the train rides over it as the reader scrolls by, one wagon longer every time
import { lightest } from "../lib/art"
import { firstGap, follow, noseLength, placeCar, wagonGap } from "../lib/motion/line"

const scale = 0.8
const step = 4

interface Crossing {
    /** Its middle on the page */
    readonly y: number
    readonly wagons: number
    readonly total: number
    readonly zoom: number
    pointAt(along: number): [number, number]
}

export function mount(driver: HTMLElement) {
    const ended = new AbortController()
    const { signal } = ended
    const train = driver.parentElement!.querySelector<HTMLElement>("[data-train]")!
    const night = train.closest<HTMLElement>("[data-night]")!
    const engine = train.querySelector<HTMLElement>("[data-engine]")!
    const cars = [...train.querySelectorAll<HTMLElement>("[data-car]")]
    const sections = [...night.querySelectorAll<HTMLElement>(":scope > section")]
    const ns = "http://www.w3.org/2000/svg"
    const rails = document.createElementNS(ns, "svg")
    rails.setAttribute("aria-hidden", "true")
    rails.classList.add("rails")
    // Under the train, which has the same layer and comes after it
    train.before(rails)

    let crossings: Crossing[] = []
    let current: Crossing | undefined
    const ride = { at: 0, speed: 0 }
    let last = 0
    let frame = 0

    const measure = () => {
        const box = night.getBoundingClientRect()
        const zoom = night.offsetWidth > 0 ? box.width / night.offsetWidth : 1
        const top = box.top + window.scrollY
        rails.setAttribute("viewBox", `0 0 ${box.width} ${box.height}`)
        rails.style.height = `${box.height / zoom}px`
        const paths: string[] = []
        crossings = sections.slice(1).map((section, index) => {
            const above = sections[index]!.getBoundingClientRect().bottom - box.top
            const below = section.getBoundingClientRect().top - box.top
            const y = (above + below) / 2
            const wagons = Math.min(cars.length, index + 1)
            const tail = (firstGap + wagonGap * wagons + noseLength) * scale * zoom
            // From off one side to off the other, in a lazy wave, the other way around every time
            const way = index % 2 ? -1 : 1
            const lift = Math.min(12, Math.max(0, (below - above) / 2 - 24)) * zoom
            const length = box.width + tail + noseLength * scale * zoom
            const pointAt = (along: number): [number, number] => {
                const x = way > 0 ? along - noseLength : box.width + noseLength - along
                return [x, y - Math.sin((along / box.width) * Math.PI * 2) * lift]
            }
            let path = ""
            for (let along = 0; along <= box.width + 2 * noseLength + step; along += step * 2) {
                const [x, at] = pointAt(along)
                path += `${path ? "L" : "M"}${x.toFixed(1)} ${at.toFixed(1)}`
            }
            paths.push(path)
            return { y: top + y, wagons, total: length, zoom, pointAt }
        })
        const made = ["rail-glow", "rail"].map((name) => {
            const rail = document.createElementNS(ns, "path")
            rail.setAttribute("class", name)
            rail.setAttribute("d", paths.join(""))
            return rail
        })
        rails.replaceChildren(...made)
        current = undefined
        wake()
    }

    // It comes on as its crossing enters the screen and has left before the crossing does
    const share = (crossing: Crossing) => (window.innerHeight * 0.94 - (crossing.y - window.scrollY)) / (window.innerHeight * 0.74)

    const draw = (crossing: Crossing) => {
        placeCar(engine, crossing, ride.at, scale)
        cars.forEach((car, index) => {
            const along = ride.at - (firstGap + wagonGap * index) * scale * crossing.zoom
            const on = index < crossing.wagons && along > 0
            car.toggleAttribute("data-joined", on)
            if (on) placeCar(car, crossing, along, scale)
        })
    }
    const ahead = (now: number) => {
        frame = 0
        const next = crossings.find((crossing) => share(crossing) > 0 && share(crossing) < 1)
        train.toggleAttribute("data-running", next !== undefined)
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
            engine.dataset.joined = ""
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
        for (const picture of train.querySelectorAll<HTMLImageElement>("img[data-src]")) void lightest(picture.dataset.src!).then((src) => (picture.src = src))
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
        rails.remove()
        delete train.dataset.running
        for (const car of [engine, ...cars]) {
            delete car.dataset.joined
            car.style.transform = ""
        }
    }
}
