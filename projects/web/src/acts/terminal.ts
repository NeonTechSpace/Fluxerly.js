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
        clear()
        const [first, second] = [...section.querySelectorAll<HTMLInputElement>("input:checked")].map((input) => input.value)
        const outcome = section.querySelector<HTMLElement>(`.outcome[data-first="${first}"][data-second="${second}"]`)!
        typed = outcome.querySelector<HTMLElement>("pre code")!
        const text = typed.textContent!
        twin = document.createElement("span")
        twin.className = "typing"
        twin.setAttribute("aria-hidden", "true")
        const shown = document.createElement("span")
        const caret = document.createElement("i")
        const hidden = document.createElement("span")
        hidden.className = "untyped"
        hidden.textContent = text
        twin.append(shown, caret, hidden)
        typed.parentElement!.append(twin)
        typed.style.opacity = "0"
        outcome.dataset.typing = ""
        const start = performance.now()
        const step = (at: number) => {
            const letters = Math.floor((at - start) / 17)
            shown.textContent = text.slice(0, letters)
            hidden.textContent = text.slice(letters)
            if (letters < text.length) frame = requestAnimationFrame(step)
            else rest = window.setTimeout(clear, 260)
        }
        frame = requestAnimationFrame(step)
    }
    whenSeen(section.querySelector(".outcomes")!, play, signal)
    section.addEventListener("change", play, { signal })
    return () => {
        ended.abort()
        clear()
    }
}
