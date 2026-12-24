// Two reads as fibers. Time runs over their lines until each ends the way the HTML says, and a visitor can interrupt whatever
// still runs
import { current, whenSeen } from "../components/features/models/stage"
import { gsap, scene } from "../lib/motion/gsap"

const seconds = 4.2

export function mount(section: HTMLElement) {
    const time = section.querySelector<HTMLElement>("[data-time]")!
    const now = section.querySelector<HTMLElement>("[data-now]")!
    const lane = section.querySelector<HTMLElement>(".lane")!
    const told = section.querySelector<HTMLElement>("[data-told]")!
    const cut = section.querySelector<HTMLButtonElement>("[data-interrupt]")!
    const words = told.textContent!

    const end = scene(section, (signal, later) => {
        let run: gsap.core.Timeline | undefined
        let marks: HTMLElement[] = []
        const clear = () => {
            for (const mark of marks) mark.remove()
            marks = []
            run?.revert()
            run = undefined
        }
        const finish = () => {
            cut.disabled = true
            section.toggleAttribute("data-running", false)
        }
        const play = later(() => {
            clear()
            cut.disabled = false
            section.toggleAttribute("data-running", true)
            told.textContent = "Both reads are running"
            const left = lane.offsetLeft
            run = gsap.timeline({ defaults: { ease: "none" }, onComplete: finish })
            run.set(now, { opacity: 1, left }, 0).fromTo(now, { x: 0 }, { x: () => lane.offsetWidth, duration: seconds }, 0)
            for (const bar of current(section, "[data-bar]")) run.from(bar, { scaleX: 0, duration: Number(bar.dataset.until) * seconds }, 0)
            const states = current(section, "[data-state]")
            const bars = current(section, "[data-bar]")
            for (const [index, state] of states.entries()) run.from(state, { opacity: 0, x: -14, duration: 0.3, ease: "power2.out" }, Number(bars[index]!.dataset.until) * seconds)
            run.call(() => (told.textContent = words), undefined, Math.max(...bars.map((bar) => Number(bar.dataset.until))) * seconds)
            // A failure that ends everything also ends the time
            const last = Math.max(...bars.map((bar) => Number(bar.dataset.until)))
            if (last < 1) run.to(now, { opacity: 0, duration: 0.3 }, last * seconds + 0.15).call(finish, undefined, last * seconds)
        })
        const interrupt = later(() => {
            if (!run || cut.disabled) return
            const share = run.time() / seconds
            run.pause()
            const states = current(section, "[data-state]")
            current(section, "[data-bar]").forEach((bar, index) => {
                if (Number(bar.dataset.until) <= share) return
                const mark = document.createElement("span")
                mark.className = states[index]!.className
                mark.dataset.tone = "interrupted"
                mark.textContent = "Interrupted"
                states[index]!.after(mark)
                // The style scope of the stage, so the mark looks like the state it stands in for
                for (const name of states[index]!.getAttributeNames()) if (name.startsWith("data-astro-cid")) mark.setAttribute(name, "")
                marks.push(mark)
            })
            gsap.from(marks, { opacity: 0, x: -14, duration: 0.3 })
            told.textContent = "The interruption reached every read that was still running, and Effect.all ends after their cleanup"
            finish()
        })
        whenSeen(time, play, signal)
        section.addEventListener("change", play, { signal })
        section.querySelector("[data-run]")!.addEventListener("click", play, { signal })
        cut.addEventListener("click", interrupt, { signal })
        signal.addEventListener("abort", () => {
            for (const mark of marks) mark.remove()
        })
    })
    return () => {
        end()
        section.removeAttribute("data-running")
        told.textContent = words
        cut.disabled = false
    }
}
