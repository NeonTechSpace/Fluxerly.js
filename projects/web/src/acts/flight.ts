// The first message arrives. The paper plane flies in over the title and settles beside the chat it lands in
import { gsap, scene } from "../lib/motion/gsap"

export function mount(section: HTMLElement) {
    const plane = section.querySelector<HTMLElement>("[data-plane]")!
    return scene(section, () => {
        gsap.timeline({ defaults: { ease: "none" }, scrollTrigger: { trigger: section, start: "top 96%", end: "top -30%", scrub: 0.7 } })
            .fromTo(plane, { xPercent: 60, yPercent: -70, rotation: 24, scale: 0.7 }, { xPercent: 0, yPercent: 0, rotation: 0, scale: 1, duration: 6, ease: "power1.out" })
            .to(plane, { xPercent: -36, yPercent: 46, rotation: -14, duration: 4 })
    })
}
