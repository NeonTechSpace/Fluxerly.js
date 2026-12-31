// The starter command, typed. The full command stays in the HTML and keeps its room, and a twin above it is uncovered letter by
// letter. The twin holds every letter from the start, so a word never begins on one line and hops to the next
import { whenSeen } from "../components/features/models/stage"

export function mount(section: HTMLElement) {
    const ended = new AbortController()
    const { signal } = ended
    let frame = 0
    let rest = 0
    let twin: HTMLElement | undefined
    let typed: HTMLElement | undefined

    const clear = () => {
        cancelAnimationFrame(frame)
        clearTimeout(rest)
        twin?.remove()
        for (const outcome of section.querySelectorAll<HTMLElement>(".outcome")) delete outcome.dataset.typing
        if (typed) typed.style.opacity = ""
    }
    const play = () => {
        if (section.dataset.started !== undefined) return
        section.dataset.started = ""
        const [first, second] = [...section.querySelectorAll<HTMLInputElement>("input:checked")].map((input) => input.value)
        const outcome = section.querySelector<HTMLElement>(`.outcome[data-first="${first}"][data-second="${second}"]`)!
        typed = outcome.querySelector<HTMLElement>("pre code")!
        // Keep the command's break opportunities and unbroken flags in the typing layer too
        twin = typed.cloneNode(true) as HTMLElement
        twin.className = "typing"
        twin.setAttribute("aria-hidden", "true")
        const words = document.createTreeWalker(twin, NodeFilter.SHOW_TEXT)
        const nodes: Text[] = []
        while (words.nextNode()) nodes.push(words.currentNode as Text)
        const letters = nodes.flatMap((node) => {
            const parts = Array.from(node.data, (letter) => {
                const part = document.createElement("span")
                part.className = "untyped"
                part.textContent = letter
                return part
            })
            node.replaceWith(...parts)
            return parts
        })
        const caret = document.createElement("i")
        twin.prepend(caret)
        typed.parentElement!.append(twin)
        typed.style.opacity = "0"
        outcome.dataset.typing = ""
        const start = performance.now()
        let shown = 0
        const step = (at: number) => {
            const count = Math.min(letters.length, Math.floor((at - start) / 17))
            if (count > shown) {
                while (shown < count) letters[shown++]!.className = ""
                letters[shown - 1]!.after(caret)
            }
            if (shown < letters.length) frame = requestAnimationFrame(step)
            else rest = window.setTimeout(clear, 260)
        }
        frame = requestAnimationFrame(step)
    }
    whenSeen(section.querySelector(".outcomes")!, play, signal)
    section.addEventListener("change", clear, { signal, once: true })
    return () => {
        ended.abort()
        clear()
    }
}
