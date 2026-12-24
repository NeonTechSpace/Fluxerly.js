// The toolbox answers each pull of a drawer with a short rock. The drawers themselves are details elements
import { animate } from "motion/mini"

export function mount(section: HTMLElement) {
    const box = section.querySelector<HTMLElement>(".box")
    if (!box) return
    const ended = new AbortController()
    const rock = (event: Event) => {
        const { open } = event.target as HTMLDetailsElement
        if (open) animate(box, { rotate: ["0deg", "-3deg", "0deg"] }, { duration: 0.45, ease: [0.22, 1.28, 0.36, 1] })
    }
    // Drawers that were open or opened as the page loaded report it once, which is no pull
    const ready = requestAnimationFrame(() => section.addEventListener("toggle", rock, { capture: true, signal: ended.signal }))
    return () => {
        cancelAnimationFrame(ready)
        ended.abort()
        box.style.removeProperty("rotate")
    }
}
