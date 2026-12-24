// The first reply. A message flies to the radio, which only hears its own prefix, and an answer springs out on the other side
import { chosen, current, whenSeen } from "../components/features/models/stage"
import { gsap, scene } from "../lib/motion/gsap"

export function mount(section: HTMLElement) {
    const radio = section.querySelector<HTMLElement>("[data-radio]")!
    const waves = section.querySelectorAll("[data-wave]")
    return scene(section, (signal, later) => {
        let trip: gsap.core.Timeline | undefined
        const play = later(() => {
            trip?.revert()
            // The answer comes out of the radio, so the two cross on the way
            radio.dataset.passing = ""
            const matched = ["0/0", "1/1"].includes(chosen(section))
            trip = gsap
                .timeline({ defaults: { ease: "power2.out" }, onComplete: () => delete radio.dataset.passing })
                .from(current(section, "[data-said]"), { x: () => -radio.offsetWidth * 0.5, rotation: -8, opacity: 0, duration: 0.45 })
                .to(radio, { rotation: 5, duration: 0.09, repeat: matched ? 5 : 1, yoyo: true, ease: "none" }, 0.42)
            if (!matched) {
                trip.from(section.querySelectorAll(".silent"), { opacity: 0, duration: 0.5 }, 0.8)
                return
            }
            trip.fromTo(waves, { scale: 0.5, opacity: 0.9 }, { scale: 1.9, opacity: 0, duration: 0.9, stagger: 0.16 }, 0.5)
                .from(current(section, "[data-pong]"), { x: () => -radio.offsetWidth * 0.42, scale: 0.3, rotation: 14, opacity: 0, duration: 0.6, ease: "back.out(1.9)" }, 0.78)
        })
        whenSeen(radio, play, signal)
        signal.addEventListener("abort", () => delete radio.dataset.passing)
        section.addEventListener("change", play, { signal })
    })
}
