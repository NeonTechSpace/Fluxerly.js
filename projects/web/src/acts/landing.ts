// The parcel lands on the title, and jumps for joy when the command has been copied
import { gsap, isBelow, scene } from "../lib/motion/gsap"
import { onArrival } from "../lib/motion/places"

export function mount(section: HTMLElement) {
    const parcel = section.querySelector<HTMLElement>("[data-parcel]")!
    const picker = section.querySelector<HTMLElement>("[data-picker]")!
    const title = section.querySelector<HTMLElement>(".section-title")!
    const sparks: HTMLElement[] = []

    const end = scene(section, (signal) => {
        if (isBelow(parcel)) {
            const landing = gsap
                .timeline({ paused: true })
                .fromTo(parcel, { y: () => -Math.min(520, window.innerHeight * (window.innerWidth < 900 ? 0.24 : 0.62)), rotation: -16, autoAlpha: 0 }, { y: 0, rotation: 0, duration: 0.62, ease: "power2.in" }, 0)
                .to(parcel, { autoAlpha: 1, duration: 0.18, ease: "none" }, 0)
                .to(parcel, { scaleY: 0.84, scaleX: 1.09, duration: 0.09, ease: "power2.out" }, 0.62)
                .to(title, { y: 9, duration: 0.09, ease: "power2.out" }, 0.62)
                .to(parcel, { scaleY: 1, scaleX: 1, duration: 0.95, ease: "elastic.out(1.1, 0.4)" }, 0.71)
                .to(title, { y: 0, duration: 0.8, ease: "elastic.out(1, 0.45)", clearProps: "transform" }, 0.71)
            onArrival(title, 0.8, signal, () => {
                landing.play()
            })
        }

        // Small stars out of the parcel, made for one jump and taken away after it
        const cheer = () => {
            const burst = Array.from({ length: 14 }, (_, index) => {
                const spark = document.createElement("span")
                spark.setAttribute("aria-hidden", "true")
                spark.style.cssText = `position:absolute;left:50%;top:30%;width:18px;height:18px;margin:-9px;background:${["#46e3ef", "#ecc46e", "#a57cff"][index % 3]};clip-path:polygon(50% 0,60% 40%,100% 50%,60% 60%,50% 100%,40% 60%,0 50%,40% 40%);pointer-events:none`
                parcel.append(spark)
                sparks.push(spark)
                return spark
            })
            gsap.timeline({ onComplete: () => burst.forEach((spark) => spark.remove()) })
                .to(parcel, { scaleY: 0.86, scaleX: 1.08, duration: 0.1, ease: "power2.out", overwrite: true })
                .to(parcel, { y: -110, rotation: 9, scaleY: 1.05, scaleX: 0.97, duration: 0.34, ease: "power2.out" })
                .fromTo(
                    burst,
                    { x: 0, y: 0, scale: 0.2, rotation: 0 },
                    { x: () => gsap.utils.random(-260, 260), y: () => gsap.utils.random(-230, 60), scale: () => gsap.utils.random(0.7, 2), rotation: 180, duration: 1, ease: "power3.out" },
                    0.12,
                )
                .to(burst, { opacity: 0, duration: 0.45, ease: "power1.in" }, 0.6)
                .to(parcel, { y: 0, rotation: 0, duration: 0.3, ease: "power2.in" }, 0.46)
                .to(parcel, { scaleY: 0.85, scaleX: 1.08, duration: 0.08, ease: "power2.out" }, 0.76)
                .to(parcel, { scaleY: 1, scaleX: 1, duration: 0.9, ease: "elastic.out(1.1, 0.4)" }, 0.84)
        }
        // The copy button marks itself once the browser took the command
        const watcher = new MutationObserver((changes) => {
            if (changes.some(({ target }) => (target as HTMLElement).dataset.copied !== undefined)) cheer()
        })
        watcher.observe(picker, { subtree: true, attributes: true, attributeFilter: ["data-copied"] })
        signal.addEventListener("abort", () => watcher.disconnect())
    })
    return () => {
        end()
        for (const spark of sparks) spark.remove()
        gsap.killTweensOf([parcel, title])
        gsap.set([parcel, title], { clearProps: "all" })
    }
}
