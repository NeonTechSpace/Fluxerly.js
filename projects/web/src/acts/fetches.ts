// One message and many callers. Each read runs to the copy. A fresh copy answers at once, a missing one makes getOrFetch send
// one request that every caller shares, and fetch goes past the copy with a request of its own for each caller
import { requestsFor, type Method } from "../components/features/models/fetches"
import { brushOf, ease, glow, halo, ink, mix, words, type Ink } from "../components/features/models/paint"
import { say } from "../components/features/models/stage"
import { mountSketch } from "../lib/motion/sketch"
import type { SketchSize } from "../lib/motion/sketch"

interface Dot {
    readonly path: readonly (readonly [number, number])[]
    readonly wait: number
    readonly color: Ink
    readonly size: number
    readonly seconds: number
    readonly done?: () => void
    at: number
}

const methods: Method[] = ["Cache First", "Cache Only", "Always Fetch"]

export function mount(section: HTMLElement) {
    const host = section.querySelector<HTMLElement>("[data-host]")!
    const told = section.querySelector<HTMLElement>("[data-told]")!
    const picks = [...section.querySelectorAll<HTMLButtonElement>("[data-callers]")]
    const before = told.textContent
    const ended = new AbortController()
    const { signal } = ended

    let callers = 5
    let size: SketchSize = { width: 1, height: 1 }
    let dots: Dot[] = []
    let answered = new Map<number, { text: string; color: Ink; at: number }>()
    let pulse = { copy: 0, fluxer: 0 }
    let holding = 0
    let round = 0

    const method = () => methods[Number(section.querySelector<HTMLInputElement>('[name="first"]:checked')?.value ?? 0)]!
    const fresh = () => section.querySelector<HTMLInputElement>('[name="second"]:checked')?.value !== "1"
    // The way runs left to right on a wide stage and top to bottom on a phone
    const tall = () => size.width < 620
    const spot = (along: number, across: number): [number, number] => (tall() ? [size.width * across, size.height * along] : [size.width * along, size.height * across])
    const callerAt = (index: number) => spot(tall() ? 0.12 : 0.09, callers === 1 ? 0.5 : 0.12 + (0.76 * index) / (callers - 1))
    const copyAt = () => spot(0.5, 0.5)
    const fluxerAt = () => spot(tall() ? 0.86 : 0.9, 0.5)

    const read = () => {
        const mine = ++round
        const now = (run: () => void) => () => {
            if (mine === round) run()
        }
        dots = []
        answered = new Map()
        holding = 0
        const how = method()
        const isFresh = fresh()
        const sent = requestsFor(how, isFresh, callers)
        const old = how !== "Always Fetch" && isFresh
        const answer = (index: number, text: string, color: Ink) => answered.set(index, { text, color, at: 0 })
        const reply = old ? "Doors at 6" : "Doors at 7"
        const back = (index: number, from: readonly [number, number], text: string, color: Ink, wait = 0) =>
            dots.push({ path: [from, callerAt(index)], wait, color, size: 26, seconds: 0.6, at: 0, done: now(() => answer(index, text, color)) })
        let gathered = 0
        for (let index = 0; index < callers; index++) {
            const wait = (index / callers) * 0.3
            if (how === "Always Fetch") {
                const [cx, cy] = copyAt()
                const side = callers === 1 ? 0.5 : index / (callers - 1)
                const around: [number, number] = tall() ? [mix(size.width * 0.06, size.width * 0.94, side), cy] : [cx, mix(size.height * 0.05, size.height * 0.95, side)]
                dots.push({ path: [callerAt(index), around, fluxerAt()], wait, color: "cyan", size: 30, seconds: 1.2, at: 0, done: now(() => {
                    pulse.fluxer = 1
                    back(index, fluxerAt(), reply, "cyan", 0.15)
                }) })
                continue
            }
            dots.push({ path: [callerAt(index), copyAt()], wait, color: "violet", size: 26, seconds: 0.7, at: 0, done: now(() => {
                pulse.copy = 1
                gathered++
                if (isFresh) back(index, copyAt(), reply, "gold")
                else if (how === "Cache Only") back(index, copyAt(), "undefined", "faint")
                else {
                    holding = gathered
                    if (gathered > 1) return
                    // The first caller to miss starts the one request, the others wait for it
                    dots.push({ path: [copyAt(), fluxerAt()], wait: 0.25, color: "cyan", size: 46, seconds: 0.85, at: 0, done: now(() => {
                        pulse.fluxer = 1
                        dots.push({ path: [fluxerAt(), copyAt()], wait: 0.15, color: "cyan", size: 46, seconds: 0.85, at: 0, done: now(() => {
                            pulse.copy = 1
                            holding = 0
                            for (let other = 0; other < callers; other++) back(other, copyAt(), reply, "cyan", other * 0.02)
                        }) })
                    }) })
                }
            }) })
        }
        say(told, `${callers === 1 ? "1 caller" : `${callers} callers at the same moment`}, ${sent === 1 ? "1 request" : `${sent} requests`}`)
    }

    for (const pick of picks) {
        pick.addEventListener(
            "click",
            () => {
                callers = Number(pick.dataset.callers)
                for (const other of picks) other.setAttribute("aria-pressed", String(other === pick))
                read()
            },
            { signal },
        )
    }
    section.querySelector("[data-read]")!.addEventListener("click", read, { signal })
    for (const input of section.querySelectorAll("input")) input.addEventListener("change", read, { signal })

    const end = mountSketch(host, (p) => {
        const brush = brushOf(p)
        const line = (from: readonly number[], to: readonly number[], color: Ink, strength: number, wide = 2) => {
            brush.strokeStyle = `rgba(${ink[color]}, ${strength})`
            brush.lineWidth = wide
            brush.beginPath()
            brush.moveTo(from[0]!, from[1]!)
            brush.lineTo(to[0]!, to[1]!)
            brush.stroke()
        }
        return {
            layout: (_, next) => {
                size = next
                read()
            },
            draw: (_, { seconds, time }) => {
                p.clear()
                const [cx, cy] = copyAt()
                const [fx, fy] = fluxerAt()
                const radius = Math.min(size.width, size.height) * (tall() ? 0.13 : 0.16)
                const isFresh = fresh()
                const passes = method() === "Always Fetch"
                pulse = { copy: Math.max(0, pulse.copy - seconds * 1.6), fluxer: Math.max(0, pulse.fluxer - seconds * 1.6) }

                for (let index = 0; index < callers; index++) line(callerAt(index), passes ? [fx, fy] : [cx, cy], "violet", passes ? 0.12 : 0.22)
                line([cx, cy], [fx, fy], "cyan", passes ? 0.08 : 0.24, 3)

                // The copy: bright while it is fresh, an empty ring once it has expired
                halo(brush, isFresh ? "gold" : "faint", cx, cy, radius * 4.4, (isFresh ? 0.42 : 0.16) + pulse.copy * 0.4)
                brush.fillStyle = "#070a26"
                brush.beginPath()
                brush.arc(cx, cy, radius, 0, Math.PI * 2)
                brush.fill()
                brush.setLineDash(isFresh ? [] : [6, 10])
                brush.lineWidth = 4 + pulse.copy * 4
                brush.strokeStyle = `rgba(${isFresh ? ink.gold : ink.faint}, 0.95)`
                brush.stroke()
                brush.setLineDash([])
                words(brush, isFresh ? "Doors at 6" : "Expired", cx, cy, Math.min(26, radius * 0.31), isFresh ? "gold" : "faint")
                words(brush, "Cache", cx, cy + radius + 24, 18, "ink", { strength: 0.8 })
                // Callers who wait for the shared request, turning around the copy
                for (let index = 0; index < holding; index++) {
                    const angle = time * 0.9 + (index / holding) * Math.PI * 2
                    glow(brush, "violet", cx + Math.cos(angle) * (radius + 1), cy + Math.sin(angle) * (radius + 1), 26)
                }

                halo(brush, "cyan", fx, fy, radius * (4 + pulse.fluxer * 1.6), 0.5)
                glow(brush, "cyan", fx, fy, radius * (1.5 + pulse.fluxer * 0.6), 1)
                words(brush, "Fluxer", fx, fy + (tall() ? 34 : radius * 0.72), 18, "ink", { strength: 0.8 })

                for (let index = 0; index < callers; index++) {
                    const [x, y] = callerAt(index)
                    const got = answered.get(index)
                    glow(brush, got ? got.color : "violet", x, y, callers > 8 ? 26 : 40, 1)
                    if (!got) continue
                    got.at += seconds
                    if (callers > 8 || (tall() && callers > 1)) continue
                    if (tall()) words(brush, got.text, x, y - 24, 17, got.color)
                    else words(brush, got.text, x + 24, y - 22 * ease(got.at * 3), 18, got.color, { align: "left" })
                }

                dots = dots.filter((dot) => {
                    dot.at += seconds
                    const share = (dot.at - dot.wait) / dot.seconds
                    if (share < 0) return true
                    const legs = dot.path.length - 1
                    const at = Math.min(0.9999, share) * legs
                    const from = dot.path[Math.floor(at)]!
                    const to = dot.path[Math.floor(at) + 1]!
                    if (share < 1) {
                        const part = legs === 1 ? ease(at) : at % 1
                        glow(brush, dot.color, mix(from[0], to[0], part), mix(from[1], to[1], part), dot.size)
                        return true
                    }
                    dot.done?.()
                    return false
                })
            },
        }
    })
    return () => {
        ended.abort()
        end()
        say(told, before ?? "")
        for (const pick of picks) pick.setAttribute("aria-pressed", String(pick.dataset.callers === "5"))
    }
}
