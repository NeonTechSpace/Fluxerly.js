// The room of six instruments. The page's scroll walks through it sideways, each instrument turns toward the reader as it
// arrives, and the names below lead straight to one. The section's height and the held screen come from the stylesheet
import { gsap, scene, ScrollTrigger, zoomOf } from "../lib/motion/gsap"

export function mount(section: HTMLElement) {
    const track = section.querySelector<HTMLElement>("[data-track]")!
    const parts = [...section.querySelectorAll<HTMLElement>("[data-part]")]
    const places = [...section.querySelectorAll<HTMLAnchorElement>("[data-place]")]
    const bar = section.querySelector<HTMLElement>("[data-reached-bar]")!
    track.scrollLeft = 0

    return scene(section, (signal) => {
        // How far each part is from the first, in the track's own pixels
        let stops: number[] = []
        const measure = () => {
            const first = parts[0]!.offsetLeft
            const furthest = track.scrollWidth - track.clientWidth
            stops = parts.map((part) => Math.min(part.offsetLeft - first, Math.max(furthest, 0)))
        }
        measure()
        // A last part narrower than the screen would stop the walk early, so the walk ends with it where the first one stood
        const walk = () => parts.at(-1)!.offsetLeft - parts[0]!.offsetLeft

        let current = -1
        const show = (progress: number) => {
            const next = Math.round(progress * (parts.length - 1))
            if (next === current) return
            current = next
            places.forEach((place, index) => {
                if (index === next) place.setAttribute("aria-current", "true")
                else place.removeAttribute("aria-current")
            })
        }
        show(0)

        const trip = gsap.timeline({
            defaults: { ease: "none" },
            scrollTrigger: {
                trigger: section,
                start: "top top",
                end: "bottom bottom",
                scrub: 0.6,
                invalidateOnRefresh: true,
                onRefresh: measure,
                onUpdate: ({ progress }) => show(progress),
            },
        })
        trip.to(track, { x: () => -walk(), duration: 1 }, 0)
        trip.to(bar, { scaleX: 1, duration: 1 }, 0)
        const share = 1 / (parts.length - 1)
        parts.forEach((part, index) => {
            const object = part.querySelector("[data-object]")!
            // The object moves a little against the room, so it stands in front of its words
            trip.fromTo(object, { xPercent: 26, rotation: 9 }, { xPercent: -26, rotation: -9, duration: share * 2 }, (index - 1) * share)
        })

        const goTo = (index: number, behavior: ScrollBehavior) => {
            const { start, end } = trip.scrollTrigger!
            window.scrollTo({ top: start + ((end - start) * index) / (parts.length - 1), behavior })
        }
        for (const [index, place] of places.entries()) {
            place.addEventListener(
                "click",
                (event) => {
                    event.preventDefault()
                    goTo(index, "smooth")
                },
                { signal },
            )
        }
        // A link reached with the keyboard brings its part into the room. The browser would scroll the held room sideways instead
        track.addEventListener(
            "focusin",
            (event) => {
                const index = parts.findIndex((part) => part.contains(event.target as Node))
                track.scrollLeft = 0
                section.querySelector<HTMLElement>("[data-room]")!.scrollLeft = 0
                if (index >= 0 && index !== current) goTo(index, "instant")
            },
            { signal },
        )

        // A drag walks as well, so the room answers a hand
        let from: { x: number; y: number } | undefined
        track.addEventListener(
            "pointerdown",
            (event) => {
                if (event.pointerType !== "mouse" || event.button !== 0 || (event.target as Element).closest("a, pre, code, p, h3")) return
                from = { x: event.clientX, y: window.scrollY }
                track.setPointerCapture(event.pointerId)
            },
            { signal },
        )
        track.addEventListener(
            "pointermove",
            (event) => {
                if (!from) return
                const { start, end } = trip.scrollTrigger!
                const perPixel = (end - start) / (walk() * zoomOf(track))
                window.scrollTo({ top: Math.min(end, Math.max(start, from.y + (from.x - event.clientX) * perPixel)), behavior: "instant" })
            },
            { signal },
        )
        const release = () => (from = undefined)
        track.addEventListener("pointerup", release, { signal })
        track.addEventListener("pointercancel", release, { signal })

        document.fonts?.ready.then(() => {
            if (!signal.aborted) ScrollTrigger.refresh()
        })
    })
}
