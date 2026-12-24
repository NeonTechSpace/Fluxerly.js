// The toolbox. Each title becomes the button of its drawer, one drawer is open at a time, and the box answers each pull
import { animate } from "motion/mini"

export function mount(section: HTMLElement) {
    const drawers = [...section.querySelectorAll<HTMLElement>("[data-drawer]")]
    const box = section.querySelector<HTMLElement>(".box .float") ?? undefined
    const ended = new AbortController()

    const open = (drawer: HTMLElement | undefined) => {
        for (const other of drawers) {
            other.toggleAttribute("data-open", other === drawer)
            other.querySelector(".pull")!.setAttribute("aria-expanded", String(other === drawer))
        }
    }

    for (const [index, drawer] of drawers.entries()) {
        const title = drawer.querySelector<HTMLElement>("[data-drawer-title]")!
        const inside = drawer.querySelector<HTMLElement>("[data-drawer-inside]")!
        inside.id ||= `tool-${index + 1}`
        const pull = document.createElement("button")
        pull.type = "button"
        pull.className = "pull"
        pull.setAttribute("aria-controls", inside.id)
        pull.append(...title.childNodes)
        title.append(pull)
        pull.addEventListener(
            "click",
            () => {
                const wasOpen = drawer.hasAttribute("data-open")
                open(wasOpen ? undefined : drawer)
                if (box) animate(box, { rotate: [0, wasOpen ? 2 : -3, 0] }, { duration: 0.45, ease: [0.22, 1.28, 0.36, 1] })
            },
            { signal: ended.signal },
        )
    }
    open(drawers[0])

    return () => {
        ended.abort()
        for (const drawer of drawers) {
            const title = drawer.querySelector<HTMLElement>("[data-drawer-title]")!
            title.replaceChildren(...title.querySelector(".pull")!.childNodes)
            drawer.removeAttribute("data-open")
        }
    }
}
