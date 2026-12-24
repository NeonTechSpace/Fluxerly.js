// The toolbox hands out its tools. As the reader comes to a row, the lid opens and that row's tool springs up in its place. It
// never crosses the page to get there, since the words lie between
import { isBelow, onArrival } from "../lib/motion/places"
import { play } from "../lib/motion/toys"

export function mount(section: HTMLElement) {
    const ended = new AbortController()
    const box = section.querySelector<HTMLElement>(".keepsake")!
    const waiting = new Set<HTMLElement>()
    let next = 0

    for (const tool of section.querySelectorAll<HTMLElement>("[data-tool]")) {
        // Only a tool nobody has seen yet waits in the box
        if (!isBelow(tool)) continue
        waiting.add(tool)
        tool.style.opacity = "0"
        onArrival(tool, 0.96, ended.signal, () => {
            waiting.delete(tool)
            tool.style.opacity = ""
            // Tools that come into sight together leave the box one after another
            const now = performance.now()
            next = Math.max(now, next)
            const delay = next - now
            next += 170
            play(box)
            const jump = tool.animate(
                [
                    { translate: "0 34%", scale: "0.2", rotate: "-150deg", opacity: 0, easing: "cubic-bezier(0.2, 0.7, 0.3, 1)" },
                    { translate: "0 -9%", scale: "1.04", rotate: "8deg", opacity: 1, offset: 0.52, easing: "cubic-bezier(0.45, 0, 0.55, 1)" },
                    { translate: "0 2%", scale: "1.04 0.93", rotate: "-3deg", offset: 0.76, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
                    { translate: "0 0", scale: "1", rotate: "0deg", opacity: 1 },
                ],
                { duration: 680, delay, fill: "backwards" },
            )
            ended.signal.addEventListener("abort", () => jump.cancel())
        })
    }
    return () => {
        ended.abort()
        for (const tool of waiting) tool.style.opacity = ""
    }
}
