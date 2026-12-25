// The units of a rack. Each one slides over the last, which steps back under it. They hold still by position: sticky alone, and
// a unit taller than the screen has shown its last line before the next one comes, which is measured here. Nothing runs between
// two scrolls
import { zoomOf } from "../lib/motion/places"

const top = 72
// Where the next unit's upper edge is on the screen when the one before starts to step back, and when it is all the way back
const from = 0.92
const to = 0.12
const back = 0.07

export function mount(rack: HTMLElement) {
    const units = [...rack.querySelectorAll<HTMLElement>(":scope > .step")]
    const plates = units.map((unit) => unit.querySelector<HTMLElement>(".plate")!)
    const ended = new AbortController()

    const measure = () => {
        const room = window.innerHeight / (units[0] ? zoomOf(units[0]) : 1)
        const stops = units.map((unit) => Math.min(top, room - unit.offsetHeight - 24))
        units.forEach((unit, index) => unit.style.setProperty("--stop", `${stops[index]!.toFixed(0)}px`))
    }

    let frame = 0
    const step = () => {
        frame = 0
        const shares = units.slice(1).map((next) => Math.min(1, Math.max(0, (from - next.getBoundingClientRect().top / window.innerHeight) / (from - to))))
        shares.forEach((share, index) => {
            // On its own layer only while it moves
            plates[index]!.style.transform = share === 0 ? "" : `${share < 1 ? "translateZ(0) " : ""}scale(${(1 - back * share).toFixed(4)})`
        })
    }
    const wake = () => {
        frame ||= requestAnimationFrame(step)
    }
    // Follows the scroll only while the rack is on the screen, and settles once as it leaves
    let near = false
    window.addEventListener("scroll", () => near && wake(), { passive: true, signal: ended.signal })
    const seen = new IntersectionObserver(([entry]) => {
        near = Boolean(entry?.isIntersecting)
        wake()
    })
    seen.observe(rack)
    // Reports each unit's size once at the start as well, after the page has laid itself out anyway
    const sized = new ResizeObserver(() => {
        measure()
        wake()
    })
    for (const unit of units) sized.observe(unit)
    window.addEventListener(
        "resize",
        () => {
            measure()
            wake()
        },
        { signal: ended.signal },
    )
    for (const plate of plates) plate.style.transformOrigin = "50% 100%"

    return () => {
        ended.abort()
        cancelAnimationFrame(frame)
        seen.disconnect()
        sized.disconnect()
        for (const unit of units) unit.style.removeProperty("--stop")
        for (const plate of plates) {
            plate.style.transform = ""
            plate.style.transformOrigin = ""
        }
    }
}
