// Help for scripts that wait for a place on the page. The place can still change after they start, since something above may close or
// open and move everything under it

/** How far the page is zoomed on wide screens. Measured boxes are divided by this before they move anything */
export const zoomOf = (element: HTMLElement) => (element.offsetWidth > 0 ? element.getBoundingClientRect().width / element.offsetWidth : 1)

/** Whether an element is still below the screen. Only such an element may start hidden, so nothing seen ever blinks out */
export const isBelow = (element: Element) => element.getBoundingClientRect().top > window.innerHeight * 0.92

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
