// Reading a step. The passage in the middle of the screen lights its lines in the code beside it, and pointing at another
// passage lights that one's. The columns hold still by position: sticky alone, this only measures where each one rests, so
// a column taller than the screen has shown its last line before it stops
// The same as zoomOf in lib/motion/gsap, which would bring all of GSAP to an act that only toggles attributes
const zoomOf = (element: HTMLElement) => (element.offsetWidth > 0 ? element.getBoundingClientRect().width / element.offsetWidth : 1)

const headerRoom = 96

/** The lines a passage names: "3-5,8" in the first panel, "2:4-6" in the second. Numbers count from 1 */
export function linesOf(spec: string): { panel: number; from: number; to: number }[] {
    return spec.split(",").map((part) => {
        const match = /^(?:(\d+):)?(\d+)(?:-(\d+))?$/.exec(part.trim())
        if (!match) throw new Error(`Not a range of lines: ${part}`)
        return { panel: Number(match[1] ?? 1) - 1, from: Number(match[2]) - 1, to: Number(match[3] ?? match[2]) - 1 }
    })
}

export function mount(step: HTMLElement) {
    const ended = new AbortController()
    const { signal } = ended
    const columns = [...step.querySelectorAll<HTMLElement>("[data-holds]")]
    const passages = [...step.querySelectorAll<HTMLElement>("[data-lines]")]
    const panels = [...step.querySelectorAll<HTMLElement>("[data-panel]")].map((panel) => [...panel.querySelectorAll<HTMLElement>(".ln, [data-line]")])
    const named = passages.map((passage) => linesOf(passage.dataset.lines!).flatMap(({ panel, from, to }) => panels[panel]?.slice(from, to + 1) ?? []))

    const rest = () => {
        for (const column of columns) {
            const room = window.innerHeight / zoomOf(column)
            column.style.setProperty("--rest", `${Math.min(headerRoom, room - column.offsetHeight - 28).toFixed(0)}px`)
        }
    }
    const sized = new ResizeObserver(rest)
    for (const column of columns) sized.observe(column)
    window.addEventListener("resize", rest, { signal })

    let shown = -1
    let reached = 0
    const light = (index: number) => {
        if (index === shown) return
        shown = index
        passages.forEach((passage, at) => passage.toggleAttribute("data-now", at === index))
        for (const lines of panels) for (const line of lines) line.toggleAttribute("data-lit", named[index]!.includes(line))
    }
    // A thin band a little above the middle of the screen, where a reader's eyes rest
    const reading = new IntersectionObserver(
        (entries) => {
            for (const entry of entries) if (entry.isIntersecting) reached = passages.indexOf(entry.target as HTMLElement)
            light(reached)
        },
        { rootMargin: "-46% 0px -53% 0px" },
    )
    if (passages.length > 0) {
        step.dataset.reading = ""
        light(0)
    }
    passages.forEach((passage, index) => {
        reading.observe(passage)
        passage.addEventListener("pointerenter", () => light(index), { signal })
        passage.addEventListener("pointerleave", () => light(reached), { signal })
        passage.addEventListener("focusin", () => light(index), { signal })
    })

    return () => {
        ended.abort()
        sized.disconnect()
        reading.disconnect()
        delete step.dataset.reading
        for (const column of columns) column.style.removeProperty("--rest")
        for (const passage of passages) passage.removeAttribute("data-now")
        for (const lines of panels) for (const line of lines) line.removeAttribute("data-lit")
    }
}
