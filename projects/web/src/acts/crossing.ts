// The way of one reply. The plane goes as far as the chosen failure lets it, and each stop says what it knows once the plane
// was there. The end is always the state the HTML already shows
import { chosen, current, whenSeen } from "../components/features/models/stage"
import { gsap, scene } from "../lib/motion/gsap"

export function mount(section: HTMLElement) {
    const stage = section.querySelector<HTMLElement>(".crossing")!
    const plane = section.querySelector<HTMLElement>("[data-plane]")!
    const end = scene(section, (signal, later) => {
        let trip: gsap.core.Timeline | undefined
        const play = later(() => {
            trip?.revert()
            section.toggleAttribute("data-running", true)
            const pair = chosen(section)
            const leg = () => stage.offsetWidth * 0.4167
            const shown = (selector: string) => current(section, selector)
            const appear = { opacity: 0, scale: 0.4, duration: 0.45, ease: "back.out(2)" }
            const line = (trip = gsap.timeline({ defaults: { ease: "power1.inOut", duration: 0.75 }, onComplete: () => section.removeAttribute("data-running") }))
            const toFluxer = () => line.to(plane, { x: leg, y: -24, rotation: 8 })
            const toChannel = () => line.to(plane, { x: () => leg() * 2, y: 6, rotation: -4 })
            const home = () => line.set(plane, { scaleX: 1 }).to(plane, { x: 0, y: 0, rotation: 0, opacity: 1, duration: 0.6 })
            const refused = () => line.to(plane, { x: () => leg() * 0.86, rotation: -26, y: 26, duration: 0.18 }).to(plane, { x: 0, y: 0, rotation: 0 }, "+=0.15")

            if (pair.startsWith("0")) {
                toFluxer()
                toChannel()
                line.from(shown("[data-pong]")[0]!, appear, "-=0.1")
                // The answer to the bot starts back and never arrives
                line.set(plane, { scaleX: -1 }).to(plane, { x: () => leg() * 0.62, y: -18, opacity: 0, duration: 0.9 })
                line.from(shown("[data-lost]"), appear, "-=0.35").from(shown(".unsure"), appear, "<0.2")
                line.set(plane, { x: 0, y: 0, rotation: 0, scaleX: 1 }).to(plane, { opacity: 1, duration: 0.3 })
                if (pair === "0/1") {
                    toFluxer()
                    toChannel()
                    line.from(shown("[data-pong]")[1]!, appear, "-=0.1")
                    home()
                }
            } else if (pair.startsWith("1")) {
                line.to(plane, { x: 14, duration: 0.08, repeat: 7, yoyo: true, ease: "none" })
                if (pair === "1/0") line.from(shown(".held"), appear)
                else {
                    toFluxer().addLabel("over", "+=0")
                    toChannel()
                    line.from(shown("[data-pong]"), appear, "-=0.1")
                    home().from(shown(".knows"), appear)
                }
            } else {
                toFluxer()
                refused()
                if (pair === "2/1") {
                    toFluxer()
                    refused()
                }
                line.from(shown("[data-shut]"), appear, "-=0.7").from(shown(".knows"), appear, "-=0.1")
            }
        })
        whenSeen(stage, play, signal)
        section.addEventListener("change", play, { signal })
        section.querySelector("[data-again]")?.addEventListener("click", play, { signal })
    })
    return () => {
        end()
        section.removeAttribute("data-running")
        // A way cut off between two legs would leave the plane where the second one began
        gsap.set(plane, { clearProps: "transform,opacity" })
    }
}
