// The way of one reply. The plane flies along the dotted line as far as the chosen failure lets it, and each stop says what it knows
// once the plane was there. The end is always the state the HTML already shows
import { chosen, current, whenSeen } from "../components/features/models/stage"
import { gsap, scene } from "../lib/motion/gsap"

export function mount(section: HTMLElement) {
    const stage = section.querySelector<HTMLElement>(".crossing")!
    const plane = section.querySelector<HTMLElement>("[data-plane]")!
    const way = section.querySelector<SVGSVGElement>(".way")!
    const path = way.querySelector("path")!
    const { width: wide, height: tall } = way.viewBox.baseVal
    const total = path.getTotalLength()
    // Where the plane is on the line, from 0 to 1, how far it is shaken or pushed off it, and which way it flies. Fluxer stands where
    // the line crosses the middle of the page
    const flight = { at: 0, off: 0, turn: 0, facing: 1 }
    let fluxer = 0.5
    for (let at = 0; at <= 1; at += 0.005) if (path.getPointAtLength(total * at).x <= wide / 2) fluxer = at
    const place = () => {
        // The drawing is stretched to the stage, so its places are as well
        const [across, down] = [way.clientWidth / wide, way.clientHeight / tall]
        const at = path.getPointAtLength(total * flight.at)
        const start = path.getPointAtLength(0)
        const slopeAt = (along: number) => {
            const before = path.getPointAtLength(Math.max(0, along - 12))
            const after = path.getPointAtLength(Math.min(total, along + 12))
            return (Math.atan2((after.y - before.y) * down, (after.x - before.x) * across) * 180) / Math.PI
        }
        // It is painted climbing, as the line does where the way begins, and mirrored on the way back
        const turn = slopeAt(total * flight.at) - slopeAt(0) * flight.facing + flight.turn
        plane.style.transform = `translate(${((at.x - start.x) * across + flight.off).toFixed(1)}px, ${((at.y - start.y) * down).toFixed(1)}px) rotate(${turn.toFixed(1)}deg) scaleX(${flight.facing})`
    }
    const end = scene(section, (signal, later) => {
        let trip: gsap.core.Timeline | undefined
        const play = later(() => {
            trip?.revert()
            plane.style.transform = ""
            section.toggleAttribute("data-running", true)
            const pair = chosen(section)
            const shown = (selector: string) => current(section, selector)
            const appear = { opacity: 0, scale: 0.4, duration: 0.45, ease: "back.out(2)" }
            const line = (trip = gsap.timeline({ defaults: { ease: "power1.inOut", duration: 0.75 }, onUpdate: place, onComplete: () => section.removeAttribute("data-running") }))
            Object.assign(flight, { at: 0, off: 0, turn: 0, facing: 1 })
            const toFluxer = () => line.to(flight, { at: fluxer })
            const toChannel = () => line.to(flight, { at: 1 })
            // Back along the same line, nose first
            const home = () => line.set(flight, { facing: -1 }).to(flight, { at: 0, duration: 1 }).set(flight, { facing: 1 })
            // Fluxer turns it away: it bounces off and flies back
            const refused = () => line.to(flight, { off: -26, turn: -24, duration: 0.16, ease: "power2.out" }).set(flight, { facing: -1 }).to(flight, { at: 0, off: 0, turn: 0 }, "+=0.15").set(flight, { facing: 1 })

            if (pair.startsWith("0")) {
                toFluxer()
                toChannel()
                line.from(shown("[data-pong]")[0]!, appear, "-=0.1")
                // The answer to the bot starts back and never arrives
                line.set(flight, { facing: -1 }).to(flight, { at: fluxer * 0.62, duration: 1 }).to(plane, { opacity: 0, duration: 0.4 }, "-=0.4")
                line.from(shown("[data-lost]"), appear, "-=0.35").from(shown(".unsure"), appear, "<0.2")
                line.set(flight, { at: 0, facing: 1 }).to(plane, { opacity: 1, duration: 0.3 })
                if (pair === "0/1") {
                    toFluxer()
                    toChannel()
                    line.from(shown("[data-pong]")[1]!, appear, "-=0.1")
                    home()
                }
            } else if (pair.startsWith("1")) {
                line.to(flight, { off: 14, duration: 0.08, repeat: 7, yoyo: true, ease: "none" })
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
        plane.style.transform = ""
        plane.style.opacity = ""
    }
}
