// The gate in front of one route. Sends line up, as many as are free pass in the same moment, and the rest go one by one as
// places are freed. A refused send stays first in line until the pause Fluxer asked for is over
import { createGate, pass, press, retryAfterSeconds, type Send } from "../components/features/models/gate"
import { brushOf, ease, glow, halo, ink, mix, words } from "../components/features/models/paint"
import { say, whenSeen } from "../components/features/models/stage"
import { mountSketch } from "../lib/motion/sketch"
import type { SketchSize } from "../lib/motion/sketch"

interface Shown {
    readonly send: Send
    x: number
    y: number
    /** Seconds since it passed the gate */
    gone: number
    readonly lane: number
}

export function mount(section: HTMLElement) {
    const host = section.querySelector<HTMLElement>("[data-host]")!
    const arm = section.querySelector<HTMLButtonElement>("[data-arm]")!
    const record = section.querySelector<HTMLElement>("[data-record]")!
    const counts = { attempts: section.querySelector("[data-attempts]")!, delivered: section.querySelector("[data-delivered]")!, waiting: section.querySelector("[data-waiting]")! }
    const ended = new AbortController()
    const { signal } = ended

    const gate = createGate()
    let shown: Shown[] = []
    let refused = 0
    let size: SketchSize = { width: 1, height: 1 }
    let owed = 0
    const queue = (count: number) => {
        for (let index = 0; index < count && gate.queue.length < 60; index++) shown.push({ send: press(gate), x: -40 - index * 26, y: size.height * 0.56, gone: 0, lane: ((shown.length * 7) % 5) - 2 })
    }
    for (const button of section.querySelectorAll<HTMLButtonElement>("[data-send]")) button.addEventListener("click", () => queue(Number(button.dataset.send)), { signal })
    arm.addEventListener(
        "click",
        () => {
            gate.armed = !gate.armed
            arm.setAttribute("aria-pressed", String(gate.armed))
        },
        { signal },
    )
    whenSeen(host, () => queue(14), signal)

    const show = () => {
        const next = { attempts: String(gate.attempts), delivered: String(gate.delivered), waiting: String(gate.queue.length) }
        for (const key of ["attempts", "delivered", "waiting"] as const) say(counts[key], next[key])
    }

    const end = mountSketch(host, (p) => {
        const brush = brushOf(p)
        const capsule = (x: number, y: number, color: string, scale: number) => {
            brush.fillStyle = `rgb(${color})`
            brush.beginPath()
            brush.roundRect(x - 24 * scale, y - 18 * scale, 48 * scale, 36 * scale, 13 * scale)
            brush.fill()
            brush.fillStyle = "rgba(4, 5, 26, 0.72)"
            for (const at of [-9, 0, 9]) {
                brush.beginPath()
                brush.arc(x + at * scale, y, 2.7 * scale, 0, Math.PI * 2)
                brush.fill()
            }
        }
        return {
            layout: (_, next) => void (size = next),
            draw: (_, { seconds, time }) => {
                p.clear()
                // The limit counts in steps of a tenth of a second, however fast the frames come
                owed += seconds
                while (owed >= 0.1) {
                    owed -= 0.1
                    for (const event of pass(gate, 0.1)) {
                        if (event.type !== "refused") continue
                        refused = 1
                        record.dataset.logged = ""
                        arm.setAttribute("aria-pressed", "false")
                    }
                }
                show()
                refused = Math.max(0, refused - seconds * 0.7)

                const middle = size.height * 0.56
                const post = size.width * 0.54
                const scale = size.width < 620 ? 0.72 : 1
                const gap = 58 * scale
                const paused = gate.pause > 0

                brush.strokeStyle = `rgba(${ink.violet}, 0.26)`
                brush.lineWidth = 2
                brush.beginPath()
                brush.moveTo(0, middle)
                brush.lineTo(post, middle)
                brush.stroke()
                for (let lane = -2; lane <= 2; lane++) {
                    brush.strokeStyle = `rgba(${ink.cyan}, 0.12)`
                    brush.beginPath()
                    brush.moveTo(post, middle)
                    brush.bezierCurveTo(post + size.width * 0.16, middle, post + size.width * 0.16, middle + lane * size.height * 0.15, size.width, middle + lane * size.height * 0.15)
                    brush.stroke()
                }

                // The post, its five places and the pause
                halo(brush, paused ? "gold" : "cyan", post, middle, size.height * 0.86, 0.42 + refused * 0.5)
                brush.lineCap = "round"
                brush.lineWidth = 9
                brush.strokeStyle = paused ? `rgb(${ink.gold})` : `rgba(${ink.ink}, 0.94)`
                brush.beginPath()
                brush.moveTo(post, size.height * 0.1)
                brush.lineTo(post, middle - 42 * scale)
                brush.moveTo(post, middle + 42 * scale)
                brush.lineTo(post, size.height * 0.94)
                brush.stroke()
                for (let place = 0; place < gate.size; place++) {
                    const y = size.height * 0.1 + (place + 0.6) * ((middle - 48 * scale - size.height * 0.1) / gate.size)
                    const free = place < gate.free
                    brush.fillStyle = "#070a26"
                    brush.beginPath()
                    brush.arc(post, y, 11, 0, Math.PI * 2)
                    brush.fill()
                    brush.lineWidth = 2.5
                    brush.strokeStyle = `rgba(${free ? ink.cyan : ink.faint}, ${free ? 1 : 0.5})`
                    brush.stroke()
                    if (free) glow(brush, "cyan", post, y, 34)
                    else if (place === gate.free && !paused) {
                        brush.strokeStyle = `rgb(${ink.cyan})`
                        brush.beginPath()
                        brush.arc(post, y, 11, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * (1 - gate.refill))
                        brush.stroke()
                    }
                }
                if (paused) {
                    brush.lineWidth = 6
                    brush.strokeStyle = `rgb(${ink.gold})`
                    brush.beginPath()
                    brush.arc(post, middle, 40 * scale, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * (gate.pause / retryAfterSeconds))
                    brush.stroke()
                }

                const waiting = new Map(gate.queue.map((send, index) => [send, index]))
                shown = shown.filter((item) => {
                    const place = waiting.get(item.send)
                    if (place !== undefined) {
                        const held = item.send.state === "refused"
                        const to = post - 50 * scale - place * gap - (held ? 14 + Math.sin(time * 9) * 2 : 0)
                        const follow = 1 - Math.exp(-seconds * 7)
                        item.x = mix(item.x, to, follow)
                        item.y = middle
                        if (item.x > -40) capsule(item.x, item.y, held ? ink.gold : ink.violet, scale)
                        return true
                    }
                    item.gone += seconds
                    const share = item.gone / 1.35
                    if (share >= 1) return false
                    const x = mix(post - 40 * scale, size.width + 40, share)
                    const y = middle + ease(share * 1.4) * item.lane * size.height * 0.15
                    glow(brush, "cyan", x - 16, y, 96 * scale, 0.5)
                    capsule(x, y, ink.cyan, scale)
                    return true
                })
                if (gate.queue.length > 0) words(brush, paused ? "429, Waiting to Send Again" : "Waiting", Math.max(paused ? 118 : 48, post - 60 * scale), middle - 48 * scale, 17, paused ? "gold" : "ink", { align: "right", strength: 0.9 })
            },
        }
    })
    return () => {
        ended.abort()
        end()
        delete record.dataset.logged
        arm.setAttribute("aria-pressed", "false")
    }
}
