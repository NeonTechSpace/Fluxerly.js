// Three claims, read aloud by light: each word brightens as it comes up the screen. The shield turns with the page, takes a pulse of
// light when a claim has been read, and the list under it keeps the score
import { gsap, scene, ScrollTrigger } from "../lib/motion/gsap"
import { followPageHeight } from "../lib/scroll-places"

export function mount(section: HTMLElement) {
    const guard = section.querySelector<HTMLElement>("[data-guard]")!
    const picture = section.querySelector<HTMLElement>("[data-shield] img")!
    const flash = section.querySelector<HTMLElement>("[data-flash]")!
    const checks = [...section.querySelectorAll<HTMLElement>("[data-check]")]
    const titles = [...section.querySelectorAll<HTMLElement>("[data-words]")]
    const whole = titles.map((title) => title.textContent ?? "")

    // One box per word, with the spaces between them kept as text
    const words = titles.map((title, index) => {
        const boxes = whole[index]!.split(" ").map((word) => {
            const box = document.createElement("span")
            box.className = "word"
            box.textContent = word
            return box
        })
        title.replaceChildren(...boxes.flatMap((box, at) => (at ? [" ", box] : [box])))
        return boxes
    })

    const end = scene(section, (signal) => {
        followPageHeight(signal)
        gsap.fromTo(picture, { rotationY: -30, rotation: -5 }, { rotationY: 24, rotation: 4, ease: "none", scrollTrigger: { trigger: section, start: "top 80%", end: "bottom 70%", scrub: 0.8 } })

        const pulse = gsap
            .timeline({ paused: true })
            .fromTo(flash, { opacity: 0 }, { opacity: 1, duration: 0.16, ease: "power2.out" })
            .to(flash, { opacity: 0, duration: 0.9, ease: "power2.inOut" })
            .fromTo(guard.querySelector("[data-shield]"), { scale: 1 }, { scale: 1.06, duration: 0.14, ease: "power2.out" }, 0)
            .to(guard.querySelector("[data-shield]"), { scale: 1, duration: 0.8, ease: "elastic.out(1.1, 0.45)" }, 0.14)

        titles.forEach((title, index) => {
            gsap.fromTo(words[index]!, { opacity: 0.5 }, { opacity: 1, ease: "none", stagger: 0.5, scrollTrigger: { trigger: title, start: "top 78%", end: "bottom 46%", scrub: 0.4 } })
            ScrollTrigger.create({
                trigger: title,
                start: "bottom 50%",
                onEnter: () => {
                    checks[index]?.setAttribute("data-read", "")
                    pulse.restart()
                },
                onLeaveBack: () => checks[index]?.removeAttribute("data-read"),
            })
        })

        // It answers a hand as a real one would
        if (matchMedia("(hover: hover) and (pointer: fine)").matches) {
            const holder = guard.querySelector<HTMLElement>("[data-shield]")!
            const tiltX = gsap.quickTo(holder, "rotationX", { duration: 0.7, ease: "power3.out" })
            const tiltY = gsap.quickTo(holder, "rotationY", { duration: 0.7, ease: "power3.out" })
            gsap.set(holder, { transformPerspective: 1100 })
            section.addEventListener(
                "pointermove",
                (event) => {
                    tiltX((0.5 - event.clientY / window.innerHeight) * 14)
                    tiltY((event.clientX / window.innerWidth - 0.5) * 16)
                },
                { signal, passive: true },
            )
        }
    })

    return () => {
        end()
        titles.forEach((title, index) => (title.textContent = whole[index]!))
        for (const check of checks) check.removeAttribute("data-read")
    }
}
