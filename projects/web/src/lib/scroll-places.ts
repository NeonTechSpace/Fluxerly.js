// Help for acts whose place on the page can still change after they start, since an act above may close or open something and move
// everything under it
import { ScrollTrigger } from "./motion/gsap"

/** Call once when an element reaches this share of the screen's height, counted from its top. Follows the element, not a measured place */
export function onArrival(element: Element, share: number, signal: AbortSignal, arrive: () => void) {
    const watcher = new IntersectionObserver(
        (entries) => {
            if (!entries.some((entry) => entry.isIntersecting)) return
            watcher.disconnect()
            arrive()
        },
        { rootMargin: `0px 0px ${((share - 1) * 100).toFixed(1)}% 0px` },
    )
    watcher.observe(element)
    signal.addEventListener("abort", () => watcher.disconnect())
}

let users = 0
let watcher: ResizeObserver | undefined

/** Measure every scroll scene again once the page has taken another height */
export function followPageHeight(signal: AbortSignal) {
    users++
    if (!watcher) {
        let height = document.body.offsetHeight
        let timer = 0
        watcher = new ResizeObserver(() => {
            window.clearTimeout(timer)
            timer = window.setTimeout(() => {
                const next = document.body.offsetHeight
                if (Math.abs(next - height) < 2) return
                height = next
                ScrollTrigger.refresh()
            }, 160)
        })
        watcher.observe(document.body)
    }
    signal.addEventListener("abort", () => {
        if (--users > 0) return
        watcher?.disconnect()
        watcher = undefined
    })
}
