// Each check gets its postmark as the reader comes to it: brought down by hand, a bump, and the ink stays
import { isBelow, onArrival } from "../lib/motion/places"
import { play } from "../lib/motion/toys"

export function mount(section: HTMLElement) {
    const ended = new AbortController()
    const shield = section.querySelector<HTMLElement>(".keepsake")!
    const waiting = new Set<SVGElement>()

    for (const mark of section.querySelectorAll<SVGElement>("[data-postmark]")) {
        // Only a mark nobody has seen yet is still to come
        if (!isBelow(mark)) continue
        waiting.add(mark)
        mark.style.opacity = "0"
        onArrival(mark, 0.74, ended.signal, () => {
            waiting.delete(mark)
            mark.style.opacity = ""
            const press = mark.animate(
                [
                    { transform: "translate(18px, -46px) scale(1.9) rotate(9deg)", opacity: 0, easing: "cubic-bezier(0.6, 0, 0.9, 0.5)" },
                    { transform: "translate(0, 0) scale(0.95) rotate(0deg)", opacity: 1, offset: 0.55, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
                    { transform: "none" },
                ],
                { duration: 460 },
            )
            const bump = mark.closest("li")!.animate([{ translate: "0 0", offset: 0.5 }, { translate: "0 3px", offset: 0.62 }, { translate: "0 0" }], { duration: 460 })
            window.setTimeout(() => !ended.signal.aborted && play(shield), 250)
            ended.signal.addEventListener("abort", () => {
                press.cancel()
                bump.cancel()
            })
        })
    }
    return () => {
        ended.abort()
        for (const mark of waiting) mark.style.opacity = ""
    }
}
