// The first message arrives. The paper plane flies in over the title and settles beside the chat, which then answers the message
import { gsap, scene, ScrollTrigger } from "../lib/motion/gsap"

export function mount(section: HTMLElement) {
    const plane = section.querySelector<HTMLElement>("[data-plane]")!
    const demo = section.querySelector<HTMLElement>("[data-demo]")!
    return scene(section, () => {
        // Once the chat is well in view the message is delivered, and the demo below answers it by itself
        ScrollTrigger.create({ trigger: demo, start: "top 58%", once: true, onEnter: () => window.dispatchEvent(new Event("fluxerly:message-landed")) })
        gsap.timeline({ defaults: { ease: "none" }, scrollTrigger: { trigger: section, start: "top 96%", end: "top -30%", scrub: 0.7 } })
            .fromTo(plane, { xPercent: 60, yPercent: -70, rotation: 24, scale: 0.7 }, { xPercent: 0, yPercent: 0, rotation: 0, scale: 1, duration: 6, ease: "power1.out" })
            .to(plane, { xPercent: -36, yPercent: 46, rotation: -14, duration: 4 })
    })
}
