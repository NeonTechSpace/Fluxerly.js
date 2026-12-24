// The one place GSAP is set up. Only acts import it, which load after the page, so no page waits for it
import gsap from "gsap"
import { ScrollTrigger } from "gsap/ScrollTrigger"

gsap.registerPlugin(ScrollTrigger)
// A phone's address bar changes the height while scrolling, which must not rebuild every scene
ScrollTrigger.config({ ignoreMobileResize: true, limitCallbacks: true })
gsap.defaults({ ease: "power3.out", duration: 0.8 })

/** How far the page is zoomed on wide screens. Measured boxes are divided by this before they move anything */
export const zoomOf = (element: HTMLElement) => (element.offsetWidth > 0 ? element.getBoundingClientRect().width / element.offsetWidth : 1)

/** Wraps what an act runs after its setup, such as in a click, so the tweens it starts there end with the act as well */
type Later = <A extends unknown[]>(run: (...input: A) => void) => (...input: A) => void

/**
 * Run the setup of one act with every tween, trigger and inline style tied to its element, and return what undoes all of
 * it. Listeners belong to the signal, which ends with the act. GSAP ties only what the setup itself starts, so whatever
 * starts tweens later goes through later()
 */
export function scene(element: HTMLElement, setup: (signal: AbortSignal, later: Later) => void): () => void {
    const ended = new AbortController()
    const context = gsap.context(() => {}, element)
    const later: Later =
        (run) =>
        (...input) => {
            if (!ended.signal.aborted) context.add(() => run(...input))
        }
    context.add(() => setup(ended.signal, later))
    return () => {
        ended.abort()
        context.revert()
    }
}

/** Whether an element is still below the screen. Only such an element may start hidden, so nothing seen ever blinks out */
export const isBelow = (element: Element) => element.getBoundingClientRect().top > window.innerHeight * 0.92

export { gsap, ScrollTrigger }
