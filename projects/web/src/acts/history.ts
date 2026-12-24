// The history of the downloads grows across the screen with the page's scroll, and the mark at its end rides along. Two boxes that
// move against each other uncover the line, so it is painted once. Reading it by pointer, finger and keys belongs to the section
import { gsap, isBelow, scene, ScrollTrigger } from "../lib/motion/gsap"
import { followPageHeight } from "../lib/scroll-places"

export function mount(section: HTMLElement) {
    const figure = section.querySelector<HTMLElement>("[data-downloads]")!
    const plot = figure.querySelector<HTMLElement>("[data-plot]")!
    const veil = figure.querySelector<HTMLElement>("[data-veil]")!
    const behind = figure.querySelector<HTMLElement>("[data-behind]")!
    const drop = figure.querySelector<HTMLElement>("[data-drop]")!
    const say = (share: number) => figure.dispatchEvent(new CustomEvent("history:grown", { detail: share }))

    const end = scene(section, (signal) => {
        followPageHeight(signal)
        // Only a line nobody has seen yet starts from nothing
        if (isBelow(plot)) {
            const grown = { share: 0 }
            const growth = gsap
                .timeline({ paused: true, defaults: { ease: "none", duration: 1 }, onUpdate: () => say(grown.share) })
                .fromTo(veil, { xPercent: -100 }, { xPercent: 0 }, 0)
                .fromTo(behind, { xPercent: 100 }, { xPercent: 0 }, 0)
                .fromTo(grown, { share: 0 }, { share: 1 }, 0)
            say(0)
            figure.addEventListener("history:ready", () => say(grown.share), { signal })
            // What has grown stays, and a reader who points at it or comes with the keyboard gets all of it
            let furthest = 0
            const growTo = (share: number) => {
                if (share <= furthest) return
                furthest = share
                gsap.to(growth, { progress: share, duration: 0.5, ease: "power2.out", overwrite: true })
            }
            ScrollTrigger.create({ trigger: plot, start: "bottom 110%", end: "bottom 78%", onUpdate: ({ progress }) => growTo(progress), onRefresh: ({ progress }) => growTo(progress) })
            for (const reason of ["focus", "pointerdown", "pointermove"]) plot.addEventListener(reason, () => growTo(1), { signal, passive: true })
        }

        // The mark leans into its way and swings back
        let last = 0
        let rest = 0
        plot.addEventListener(
            "pointermove",
            (event) => {
                gsap.to(drop, { rotation: gsap.utils.clamp(-24, 24, (last - event.clientX) * 1.6), duration: 0.5, ease: "power2.out", overwrite: true })
                last = event.clientX
                window.clearTimeout(rest)
                rest = window.setTimeout(() => {
                    gsap.to(drop, { rotation: 0, duration: 1.4, ease: "elastic.out(1, 0.35)", overwrite: true })
                }, 90)
            },
            { signal, passive: true },
        )
        plot.addEventListener("pointerenter", (event) => (last = event.clientX), { signal, passive: true })
    })
    return () => {
        end()
        gsap.set(drop, { clearProps: "transform" })
        say(1)
    }
}
