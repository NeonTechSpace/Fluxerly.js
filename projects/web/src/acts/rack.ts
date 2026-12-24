// The units of a rack. Each one slides over the last, which steps back under it. They hold still by position: sticky alone, and
// a unit taller than the screen has shown its last line before the next one comes, which is measured here
import { gsap, scene, ScrollTrigger, zoomOf } from "../lib/motion/gsap"

const top = 72

export function mount(rack: HTMLElement) {
    const units = [...rack.querySelectorAll<HTMLElement>(":scope > .step")]
    const measure = () => {
        for (const unit of units) unit.style.setProperty("--stop", `${Math.min(top, window.innerHeight / zoomOf(unit) - unit.offsetHeight - 24).toFixed(0)}px`)
    }
    // Reports each unit's size once at the start as well, after the page has laid itself out anyway
    const sized = new ResizeObserver(measure)
    for (const unit of units) sized.observe(unit)
    ScrollTrigger.addEventListener("refreshInit", measure)
    let end = () => {}
    // Reading GSAP was a job of its own, so the page draws once before the next one
    const begin = window.setTimeout(() => {
        end = scene(rack, () => {
            units.forEach((unit, index) => {
                const next = units[index + 1]
                if (!next) return
                gsap.to(unit.querySelector(".plate"), { scale: 0.93, transformOrigin: "50% 100%", ease: "none", scrollTrigger: { trigger: next, start: "top 92%", end: "top 12%", scrub: true } })
            })
        })
    }, 60)
    return () => {
        clearTimeout(begin)
        sized.disconnect()
        ScrollTrigger.removeEventListener("refreshInit", measure)
        for (const unit of units) unit.style.removeProperty("--stop")
        end()
    }
}
