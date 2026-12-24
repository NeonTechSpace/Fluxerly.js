// What a test sees. The member's message drops through the neck, the bot answers from the bottom, and the first send meets the
// answer the test asked for at the surface: A 429 sends it back to wait and rise again, a 403 ends it
import { brushOf, ease, glow, halo, ink, mix, words, type Ink } from "../components/features/models/paint"
import { say } from "../components/features/models/stage"
import { mountSketch } from "../lib/motion/sketch"
import type { SketchSize } from "../lib/motion/sketch"

type Phase = "fall" | "answer" | "rise" | "wait" | "again" | "refused" | "there"

const lengths: Record<Phase, number> = { fall: 1.05, answer: 0.35, rise: 0.95, wait: 1.7, again: 0.95, refused: 1.2, there: Infinity }

export function mount(section: HTMLElement) {
    const host = section.querySelector<HTMLElement>("[data-host]")!
    const attempts = section.querySelector<HTMLElement>("[data-attempts]")!
    const delivered = section.querySelector<HTMLElement>("[data-delivered]")!
    const before = { attempts: attempts.innerHTML, delivered: delivered.innerHTML }
    const ended = new AbortController()
    const { signal } = ended

    let phase: Phase | undefined
    let spent = 0
    let ripple = 0
    let sinking = 0
    const limited = () => section.querySelector<HTMLInputElement>('[name="first"]:checked')?.value !== "1"
    const count = (sent: number, arrived: number) => {
        say(attempts, String(sent))
        say(delivered, String(arrived))
    }
    const enter = (next: Phase) => {
        phase = next
        spent = 0
        // The verdict names the counts, so it waits until they stand
        section.toggleAttribute("data-running", next !== "there" && next !== "refused")
        if (next === "wait" || next === "refused") count(1, 0)
        if (next === "there") count(2, 1)
        if (next === "refused") sinking = 1
        if (next !== "answer" && next !== "fall") ripple = 1
    }
    const drop = () => {
        count(0, 0)
        sinking = 0
        enter("fall")
    }
    const after: Partial<Record<Phase, () => Phase>> = { fall: () => "answer", answer: () => "rise", rise: () => (limited() ? "wait" : "refused"), wait: () => "again", again: () => "there" }

    section.querySelector("[data-drop]")!.addEventListener("click", drop, { signal })
    for (const input of section.querySelectorAll('[name="first"]')) input.addEventListener("change", drop, { signal })

    const end = mountSketch(host, (p) => {
        const brush = brushOf(p)
        let size: SketchSize = { width: 1, height: 1 }
        const bubbles = Array.from({ length: 16 }, (_, index) => ({ at: index / 16, x: ((index * 61) % 100) / 100, size: 2 + (index % 4) }))
        // The flask's own measure: 520 wide and 560 tall, fitted into the stage
        const fit = () => {
            const scale = Math.min(size.width / 520, size.height / 590)
            return { scale, x: size.width / 2 - 260 * scale, y: size.height - 556 * scale }
        }
        const glass = () => {
            brush.beginPath()
            brush.moveTo(204, 40)
            brush.lineTo(204, 190)
            brush.lineTo(62, 468)
            brush.quadraticCurveTo(40, 524, 100, 526)
            brush.lineTo(420, 526)
            brush.quadraticCurveTo(480, 524, 458, 468)
            brush.lineTo(316, 190)
            brush.lineTo(316, 40)
        }
        const message = (text: string, x: number, y: number, color: Ink, scale = 1) => {
            halo(brush, color, x, y, 210 * scale, 0.6)
            brush.font = '600 25px "Outfit Variable", sans-serif'
            const wide = brush.measureText(text).width / 2 + 17
            brush.fillStyle = `rgb(${ink[color]})`
            brush.beginPath()
            brush.roundRect(x - wide * scale, y - 23 * scale, wide * 2 * scale, 46 * scale, 17 * scale)
            brush.fill()
            brush.font = `600 ${25 * scale}px "Outfit Variable", sans-serif`
            brush.textAlign = "center"
            brush.textBaseline = "middle"
            brush.fillStyle = "#04051a"
            brush.fillText(text, x, y + 1)
        }
        drop()
        return {
            layout: (_, next) => void (size = next),
            draw: (_, { seconds, time, pointer }) => {
                p.clear()
                const { scale, x: left, y: top } = fit()
                spent += seconds
                ripple = Math.max(0, ripple - seconds * 0.8)
                if (phase && spent >= lengths[phase]) {
                    const next = after[phase]
                    if (next) enter(next())
                }
                brush.save()
                brush.translate(left, top)
                brush.scale(scale, scale)
                const surface = 372
                // The liquid leans toward the pointer
                const lean = pointer.over ? Math.max(-1, Math.min(1, (pointer.x - size.width / 2) / (size.width / 2))) * 14 : 0
                const level = (x: number) => surface + Math.sin(x / 46 + time * 1.7) * (4 + ripple * 13) + ((x - 260) / 200) * lean

                brush.save()
                glass()
                brush.fillStyle = "rgba(110, 150, 255, 0.08)"
                brush.fill()
                brush.clip()
                const water = brush.createLinearGradient(0, surface, 0, 530)
                water.addColorStop(0, "rgba(70, 200, 239, 0.5)")
                water.addColorStop(1, "rgba(92, 62, 214, 0.62)")
                brush.fillStyle = water
                brush.beginPath()
                brush.moveTo(30, 540)
                for (let x = 30; x <= 490; x += 10) brush.lineTo(x, level(x))
                brush.lineTo(490, 540)
                brush.fill()
                brush.strokeStyle = "rgba(200, 251, 255, 0.85)"
                brush.lineWidth = 3
                brush.beginPath()
                for (let x = 30; x <= 490; x += 10) brush.lineTo(x, level(x))
                brush.stroke()
                for (const bubble of bubbles) {
                    bubble.at = (bubble.at + seconds * 0.16) % 1
                    const y = mix(520, surface + 6, bubble.at)
                    brush.strokeStyle = `rgba(200, 251, 255, ${0.5 * (1 - bubble.at)})`
                    brush.lineWidth = 1.6
                    brush.beginPath()
                    brush.arc(110 + bubble.x * 300 + Math.sin(time + bubble.x * 9) * 5, y, bubble.size, 0, Math.PI * 2)
                    brush.stroke()
                }
                brush.restore()

                const shine = brush.createLinearGradient(60, 0, 460, 0)
                shine.addColorStop(0, `rgb(${ink.cyan})`)
                shine.addColorStop(0.55, "rgb(120, 140, 255)")
                shine.addColorStop(1, `rgb(${ink.violet})`)
                brush.strokeStyle = shine
                brush.lineWidth = 9
                brush.lineCap = "round"
                brush.lineJoin = "round"
                glass()
                brush.stroke()
                brush.lineWidth = 15
                brush.beginPath()
                brush.moveTo(192, 42)
                brush.lineTo(328, 42)
                brush.stroke()
                // The golden ring the painted flask wears on its neck
                brush.strokeStyle = `rgb(${ink.gold})`
                brush.lineWidth = 6
                brush.beginPath()
                brush.moveTo(203, 74)
                brush.quadraticCurveTo(260, 90, 317, 74)
                brush.stroke()
                brush.strokeStyle = "rgba(255, 255, 255, 0.5)"
                brush.lineWidth = 5
                brush.beginPath()
                brush.moveTo(196, 236)
                brush.lineTo(116, 392)
                brush.stroke()

                // The bot at the bottom, brighter while it answers
                const busy = phase === "answer" ? 1 : 0
                halo(brush, "cyan", 260, 474, 190 + busy * 40, 0.6)
                glow(brush, "cyan", 260, 472, 74 + busy * 34, 1)
                words(brush, "Bot", 260, 506, 20, "ink")

                const share = phase ? Math.min(1, spent / lengths[phase]) : 0
                if (phase === "fall") message("!ping", 260, mix(-6, 440, share * share), "violet", mix(1, 0.6, Math.max(0, share - 0.8) * 5))
                if (phase === "rise" || phase === "again") message("Pong!", 260 + Math.sin(share * 5) * 9, mix(446, phase === "rise" ? surface - 6 : 132, ease(share)), phase === "rise" ? "cyan" : "cyan")
                if (phase === "wait") {
                    const y = surface + 40 + Math.sin(time * 3) * 4
                    message("429", 260, mix(surface - 6, y, ease(share * 4)), "gold")
                    brush.strokeStyle = `rgb(${ink.gold})`
                    brush.lineWidth = 6
                    brush.beginPath()
                    brush.arc(260, y, 56, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * share)
                    brush.stroke()
                }
                if (phase === "refused" || sinking > 0) {
                    const fallen = phase === "refused" ? ease(share) : 1
                    message("403", 260 + fallen * 104, mix(surface - 6, 494, fallen), "red", 0.94)
                }
                if (phase === "there") message("Pong!", 260, 126 + Math.sin(time * 1.6) * 6, "cyan", 1 + Math.max(0, 0.24 - spent * 0.6))
                brush.restore()
            },
        }
    })
    return () => {
        ended.abort()
        end()
        section.removeAttribute("data-running")
        attempts.innerHTML = before.attempts
        delivered.innerHTML = before.delivered
    }
}
