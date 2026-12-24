// NeonFlux at work. The robot is a puppet whose arms, head and key answer, the ring of features turns with a spring, by hand or by
// choice, and the exchange on the console plays as if it happened now. What is shown and which part is open belongs to the section's
// own script, so the scene only adds the movement
import { gsap, isBelow, scene, ScrollTrigger, zoomOf } from "../lib/motion/gsap"
import { followPageHeight, onArrival } from "../lib/scroll-places"

const count = 7

/** The way to a moon from where the ring stands, the short way around */
function nearest(turn: number, index: number) {
    const away = (((index - turn) % count) + count) % count
    return turn + (away > count / 2 ? away - count : away)
}

/** Lay the robot's parts over its picture once they are all there */
async function wakePuppet(robot: HTMLElement, signal: AbortSignal) {
    const pictures = [...robot.querySelectorAll<HTMLImageElement>("[data-joints] img")]
    for (const picture of pictures) picture.src ||= picture.dataset.src ?? ""
    await Promise.all(pictures.map((picture) => picture.decode()))
    if (!signal.aborted) robot.dataset.puppet = ""
}

export function mount(section: HTMLElement) {
    const stage = section.querySelector<HTMLElement>("[data-stage]")!
    const ring = section.querySelector<HTMLElement>("[data-ring]")!
    const robot = section.querySelector<HTMLElement>("[data-robot]")!
    const giant = section.querySelector<HTMLElement>("[data-giant]")!
    const console_ = section.querySelector<HTMLElement>("[data-console]")!
    const panels = [...section.querySelectorAll<HTMLElement>("[data-panel]")]
    const moons = [...section.querySelectorAll<HTMLAnchorElement>("[data-moon]")]
    const joints = [...robot.querySelectorAll<HTMLElement>("[data-joint]")]
    const joint = (name: string) => joints.find((part) => part.dataset.joint === name)!
    const front = () => Number(ring.dataset.front ?? 0)

    const end = scene(section, (signal) => {
        followPageHeight(signal)
        const state = { turn: front() }
        const draw = () => ring.style.setProperty("--turn", state.turn.toFixed(4))

        // The robot's own life, only while it is on screen. It starts from where an answer left the parts, so nothing jumps
        let onStage = false
        const breathe = () =>
            gsap
                .timeline({ paused: !onStage, repeat: -1, yoyo: true, defaults: { ease: "sine.inOut", duration: 2.6 } })
                .to(joint("head"), { yPercent: -2.4 }, 0)
                .to(joint("antenna-star"), { rotation: 18, yPercent: -16 }, 0)
                .to(joint("left-arm"), { rotation: 11 }, 0)
                .to(joint("right-arm"), { rotation: -11 }, 0)
        let idle = breathe()
        const winding = gsap.to(joint("key"), { rotationX: "+=360", duration: 5, ease: "none", repeat: -1, paused: true })
        ScrollTrigger.create({
            trigger: stage,
            start: "top bottom",
            end: "bottom top",
            onToggle: ({ isActive }) => {
                onStage = isActive
                idle.paused(!isActive)
                winding.paused(!isActive)
            },
        })
        wakePuppet(robot, signal).catch((reason: unknown) => console.warn("The robot stays as painted:", reason))

        // The name stays back while the robot comes forward, where it stands in front of it
        if (matchMedia("(min-width: 900px)").matches) {
            gsap.fromTo(giant, { yPercent: -8 }, { yPercent: 22, ease: "none", scrollTrigger: { trigger: section, start: "top 60%", end: "top -70%", scrub: 0.6 } })
        }
        gsap.fromTo(robot, { y: 90 }, { y: 0, ease: "none", scrollTrigger: { trigger: stage, start: "top bottom", end: "top 34%", scrub: 0.6 } })

        // What it looks after flies out from behind it
        if (isBelow(stage)) {
            const spread = { of: 0.1 }
            const open = () => ring.style.setProperty("--spread", spread.of.toFixed(3))
            open()
            gsap.set(moons, { opacity: 0 })
            const burst = gsap
                .timeline({ paused: true })
                .to(moons, { opacity: 1, duration: 0.35, stagger: 0.05, clearProps: "opacity" }, 0)
                .to(spread, { of: 1, duration: 1.5, ease: "elastic.out(1, 0.72)", onUpdate: open }, 0)
                .from(state, { turn: state.turn - 1.6, duration: 1.5, ease: "power3.out", onUpdate: draw }, 0)
            onArrival(robot, 0.72, signal, () => {
                burst.play()
            })
            // Reached with the keyboard first, it opens then
            ring.addEventListener(
                "focusin",
                () => {
                    burst.play()
                },
                { signal, once: true },
            )
        }

        // The exchange on the console
        let talk: gsap.core.Timeline | undefined
        const dots = document.createElement("span")
        dots.className = "typing"
        dots.setAttribute("aria-hidden", "true")
        dots.append(...Array.from({ length: 3 }, () => document.createElement("i")))
        const typed = new Map<HTMLElement, HTMLElement[]>()
        // A member's words appear letter by letter. The text itself stays whole for readers and search
        const lettersOf = (text: HTMLElement) => {
            const known = typed.get(text)
            if (known) return known
            const letters = (text.textContent ?? "").split("").map((letter) => {
                const span = document.createElement("span")
                span.textContent = letter
                return span
            })
            text.replaceChildren(...letters)
            typed.set(text, letters)
            return letters
        }
        const settle = () => {
            talk?.progress(1).kill()
            dots.remove()
        }
        const play = (index: number) => {
            settle()
            const panel = panels[index]
            if (!panel) return
            talk = gsap.timeline({ defaults: { ease: "back.out(1.5)", duration: 0.45 } })
            talk.from([...panel.querySelector(".topic")!.children], { y: 22, opacity: 0, stagger: 0.06, ease: "power3.out", clearProps: "all" }, 0)
            for (const [order, message] of [...panel.querySelectorAll<HTMLElement>("[data-message]")].entries()) {
                const at = order === 0 ? 0.12 : ">"
                if (message.dataset.message === "you") {
                    const letters = lettersOf(message.querySelector<HTMLElement>("[data-typed]")!)
                    talk.from(message, { opacity: 0, y: 16, scale: 0.94, transformOrigin: "100% 100%", clearProps: "all" }, at)
                    talk.from(letters, { opacity: 0, duration: 0.01, stagger: 0.028, ease: "none", clearProps: "all" }, "<0.15")
                } else {
                    if (message.dataset.message === "bot") {
                        talk.call(() => panel.querySelector(".log")!.append(dots), undefined, at)
                        talk.set(dots, { top: () => message.offsetTop + 4 }, "<")
                        talk.fromTo(dots.children, { y: 0 }, { y: -6, duration: 0.18, ease: "sine.inOut", stagger: { each: 0.09, repeat: 3, yoyo: true } }, "<0.02")
                        talk.call(() => dots.remove(), undefined, ">")
                    }
                    talk.from(message, { opacity: 0, y: 26, scale: 0.95, transformOrigin: "0% 100%", clearProps: "all" }, message.dataset.message === "bot" ? "<" : at)
                    talk.from(message.querySelectorAll("[data-field]"), { opacity: 0, y: 12, stagger: 0.08, ease: "power3.out", clearProps: "all" }, "<0.2")
                }
            }
        }

        // The robot answers: an arm goes up on the side the moon comes from, the head leans to it, and the key gives an extra turn
        let reply: gsap.core.Timeline | undefined
        const answer = (from: number) => {
            const left = from < 0
            const parts = [joint("left-arm"), joint("right-arm"), joint("head")]
            idle.kill()
            reply?.kill()
            reply = gsap
                .timeline({
                    onComplete: () => {
                        idle = breathe()
                    },
                })
                .to(joint("left-arm"), { rotation: left ? 34 : -16, duration: 0.28, ease: "power2.out" }, 0)
                .to(joint("right-arm"), { rotation: left ? 14 : -40, duration: 0.28, ease: "power2.out" }, 0)
                .to(joint("head"), { rotation: left ? -5 : 5, yPercent: 3, duration: 0.24, ease: "power2.out" }, 0)
                .to(robot, { scaleY: 0.965, scaleX: 1.02, transformOrigin: "50% 98%", duration: 0.14, ease: "power2.out" }, 0)
                .to(robot, { scaleY: 1, scaleX: 1, duration: 0.7, ease: "elastic.out(1.1, 0.5)" }, 0.14)
                .to(parts, { rotation: 0, yPercent: 0, duration: 0.9, ease: "elastic.out(1, 0.55)" }, 0.42)
            gsap.fromTo(winding, { timeScale: 9 }, { timeScale: 1, duration: 1.6, ease: "power2.out", overwrite: true })
        }

        ring.addEventListener(
            "orbit:choose",
            (event) => {
                const index = (event as CustomEvent<number>).detail
                const target = nearest(state.turn, index)
                answer(target - state.turn)
                gsap.to(state, { turn: target, duration: 1.15, ease: "elastic.out(1, 0.78)", overwrite: true, onUpdate: draw })
                play(index)
            },
            { signal },
        )

        // The first exchange plays as the console comes up, once
        if (isBelow(console_)) onArrival(console_, 0.74, signal, () => play(front()))

        // The ring by hand. It keeps some of its swing, and the moon that ends in front is chosen
        let held: { x: number; turn: number; id: number; far: boolean; perMoon: number; last: number; speed: number; at: number } | undefined
        let dragged = false
        stage.addEventListener(
            "pointerdown",
            (event) => {
                if (event.button !== 0) return
                dragged = false
                held = { x: event.clientX, turn: state.turn, id: event.pointerId, far: false, perMoon: (stage.offsetWidth * zoomOf(stage)) / 5, last: event.clientX, speed: 0, at: event.timeStamp }
            },
            { signal },
        )
        window.addEventListener(
            "pointermove",
            (event) => {
                if (!held || event.pointerId !== held.id) return
                const gone = event.clientX - held.x
                if (!held.far && Math.abs(gone) < 7) return
                if (!held.far) {
                    held.far = dragged = true
                    gsap.killTweensOf(state)
                    stage.dataset.held = ""
                }
                const passed = Math.max(1, event.timeStamp - held.at)
                held.speed = held.speed * 0.6 + ((event.clientX - held.last) / passed) * 0.4
                held.last = event.clientX
                held.at = event.timeStamp
                state.turn = held.turn - gone / held.perMoon
                draw()
            },
            { signal, passive: true },
        )
        const release = (event: PointerEvent) => {
            if (!held || event.pointerId !== held.id) return
            const { far, perMoon } = held
            // A hand that stopped before it let go gives no swing
            const speed = event.timeStamp - held.at < 90 ? held.speed : 0
            held = undefined
            delete stage.dataset.held
            if (!far) return
            const swing = gsap.utils.clamp(-1.6, 1.6, (speed * 260) / perMoon)
            const index = ((Math.round(state.turn - swing) % count) + count) % count
            moons[index]!.dispatchEvent(new MouseEvent("click", { cancelable: true }))
        }
        window.addEventListener("pointerup", release, { signal })
        window.addEventListener("pointercancel", release, { signal })
        // The press that ends a drag chooses nothing by itself
        stage.addEventListener(
            "click",
            (event) => {
                if (!dragged || !event.isTrusted) return
                dragged = false
                event.preventDefault()
                event.stopPropagation()
            },
            { capture: true, signal },
        )
        stage.addEventListener("dragstart", (event) => event.preventDefault(), { signal })

        // It looks at a pointer that moves over its stage
        if (matchMedia("(hover: hover) and (pointer: fine)").matches) {
            const lookX = gsap.quickTo(joint("head"), "x", { duration: 0.6, ease: "power3.out" })
            const lookTurn = gsap.quickTo(joint("head"), "rotationY", { duration: 0.6, ease: "power3.out" })
            let box: DOMRect | undefined
            stage.addEventListener("pointerenter", () => (box = stage.getBoundingClientRect()), { signal })
            section.addEventListener(
                "pointermove",
                (event) => {
                    box ??= stage.getBoundingClientRect()
                    const side = gsap.utils.clamp(-1, 1, (event.clientX - box.left - box.width / 2) / (box.width / 2))
                    lookX(side * 7)
                    lookTurn(side * 9)
                },
                { signal, passive: true },
            )
            window.addEventListener("resize", () => (box = undefined), { signal })
        }

        // The plug comes home as its slab comes up, and the figures rise into place
        const plug = section.querySelector<HTMLElement>("[data-plug]")!
        gsap.fromTo(plug, { xPercent: 26, yPercent: -34, rotation: 16 }, { xPercent: 0, yPercent: 0, rotation: 0, ease: "none", scrollTrigger: { trigger: plug, start: "top bottom", end: "top 30%", scrub: 0.7 } })
        const figures = [...section.querySelectorAll<HTMLElement>("[data-figure]")]
        if (figures[0] && isBelow(figures[0])) {
            const rise = gsap.from(figures, { yPercent: 108, duration: 1, stagger: 0.12, ease: "power4.out", clearProps: "transform", paused: true })
            onArrival(figures[0].parentElement!, 0.9, signal, () => {
                rise.play()
            })
        }
        // The larger objects drift against the page
        for (const [index, object] of section.querySelectorAll<HTMLElement>(".more .object").entries()) {
            gsap.fromTo(object, { yPercent: 6 }, { yPercent: -12 - index * 4, ease: "none", scrollTrigger: { trigger: object, start: "top bottom", end: "bottom top", scrub: 0.6 } })
        }

        signal.addEventListener("abort", () => {
            settle()
            idle.kill()
            reply?.kill()
            gsap.killTweensOf([state, robot, ...joints])
            gsap.set([robot, ...joints], { clearProps: "transform,scale,rotate,translate" })
            for (const [text, letters] of typed) text.textContent = letters.map((letter) => letter.textContent).join("")
            delete robot.dataset.puppet
        })
    })

    return () => {
        end()
        ring.style.setProperty("--turn", String(front()))
        ring.style.removeProperty("--spread")
    }
}
