// The three files of a growing bot. They stack by position: sticky alone. This measures where each file rests, lets a covered
// file step back, and lets the balloon rise while the reader goes through them
import { gsap, scene, ScrollTrigger, zoomOf } from "../lib/motion/gsap"

const headerRoom = 88

export function mount(section: HTMLElement) {
    const cards = [...section.querySelectorAll<HTMLElement>("[data-card]")]
    const balloon = section.querySelector<HTMLElement>("[data-balloon]")

    // A file taller than the screen rests higher, so its last line has been on screen before the next file covers it
    const rest = () => {
        for (const card of cards) {
            const room = window.innerHeight / zoomOf(card)
            card.style.setProperty("--rest", `${Math.min(headerRoom, room - card.offsetHeight - 32).toFixed(0)}px`)
        }
    }
    rest()
    ScrollTrigger.addEventListener("refreshInit", rest)

    const end = scene(section, () => {
        cards.forEach((card, index) => {
            const next = cards[index + 1]
            const file = card.querySelector("[data-window]")!
            if (next) {
                const covered = { trigger: next, start: "top 80%", end: "top 12%", scrub: true }
                gsap.to(file, { scale: 0.93, autoAlpha: 0.32, ease: "none", scrollTrigger: covered })
                gsap.to(card.querySelector(".words"), { y: -36, autoAlpha: 0, ease: "none", scrollTrigger: { ...covered, start: "top 70%", end: "top 34%" } })
            }
        })
        if (balloon) gsap.fromTo(balloon, { yPercent: 22, rotation: -3 }, { yPercent: -46, rotation: 4, ease: "none", scrollTrigger: { trigger: section, start: "top bottom", end: "top -60%", scrub: 0.8 } })
    })
    return () => {
        ScrollTrigger.removeEventListener("refreshInit", rest)
        for (const card of cards) card.style.removeProperty("--rest")
        end()
    }
}
