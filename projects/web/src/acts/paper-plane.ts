// The lost message finds its way. The painted plane of the missing page follows a pointer, a finger or the arrow keys through
// three stations, lights the line between them again, and then flies on to the home page by itself. It loads when someone takes
// hold of the plane, never before. The canvas only draws light, the plane, the stations and the way home are the page's own HTML
import { mountSketch } from "../lib/motion/sketch"

interface Spot {
    x: number
    y: number
}

// The painted nose points this far up from straight right
const noseUp = (34 * Math.PI) / 180
const steer = 9
const drag = 3.4
const landing = 0.95

const between = (from: Spot, to: Spot, at: number): Spot => ({ x: from.x + (to.x - from.x) * at, y: from.y + (to.y - from.y) * at })

/** A soft bend from one stop to the next, always to the same side, so the line reads as one hand's stroke */
function bend(from: Spot, to: Spot, at: number): Spot {
    const middle = between(from, to, 0.5)
    const over = { x: middle.x + (to.y - from.y) * 0.24, y: middle.y - (to.x - from.x) * 0.24 }
    return between(between(from, over, at), between(over, to, at), at)
}

// p5 asks its screen reader part whether to describe each canvas and shape. That part isn't loaded, since the page's own text
// says it all, so the question gets its answer here, before the first canvas is made
export async function prepare() {
    const { default: Core } = await import("p5/core")
    const answers = Core.prototype as { _addAccsOutput?: () => boolean }
    answers._addAccsOutput ??= () => false
}

export function mount(section: HTMLElement): () => void {
    const plane = section.querySelector<HTMLElement>("[data-plane]")!
    const air = section.querySelector<HTMLElement>("[data-air]")!
    const home = section.querySelector<HTMLAnchorElement>("[data-home]")!
    const said = section.querySelector<HTMLElement>("[data-plane-said]")!
    const stations = [...section.querySelectorAll<HTMLElement>("[data-stop]")]
    const ended = new AbortController()
    const { signal } = ended

    // Places are in the section's own pixels, whatever the page's zoom
    const zoom = section.getBoundingClientRect().width / section.offsetWidth || 1
    const placeOf = (element: Element): Spot => {
        const box = element.getBoundingClientRect()
        const around = section.getBoundingClientRect()
        return { x: (box.left + box.width / 2 - around.left) / zoom, y: (box.top + box.height / 2 - around.top) / zoom }
    }
    const start = placeOf(plane)
    let stops = stations.map(placeOf)
    let end = placeOf(home)

    const at = { ...start }
    const speed = { x: 60, y: -40 }
    let target: Spot | undefined
    let heading = -noseUp
    let roll = 1
    let reached = 0
    let lit = 0
    let home01 = 0
    const held = new Set<string>()
    const wake: (Spot & { life: number })[] = []
    const sparks: (Spot & { vx: number; vy: number; life: number })[] = []

    const follow = (event: PointerEvent) => {
        const around = section.getBoundingClientRect()
        target = { x: (event.clientX - around.left) / zoom, y: (event.clientY - around.top) / zoom }
    }
    section.addEventListener("pointermove", follow, { passive: true, signal })
    section.addEventListener("pointerdown", follow, { passive: true, signal })
    // A finger steers instead of scrolling once it has hold of the plane
    section.addEventListener("touchmove", (event) => !(event.target as Element).closest("a, button") && event.preventDefault(), { passive: false, signal })
    const arrows: Record<string, Spot> = {
        ArrowLeft: { x: -1, y: 0 },
        ArrowRight: { x: 1, y: 0 },
        ArrowUp: { x: 0, y: -1 },
        ArrowDown: { x: 0, y: 1 },
    }
    document.addEventListener(
        "keydown",
        (event) => {
            if (!(event.key in arrows) || event.metaKey || event.ctrlKey || event.altKey) return
            event.preventDefault()
            held.add(event.key)
        },
        { signal },
    )
    document.addEventListener("keyup", (event) => held.delete(event.key), { signal })

    const arrive = (index: number) => {
        reached = index + 1
        stations[index]!.dataset.lit = ""
        for (let i = 0; i < 16; i++) {
            const way = (i / 16) * Math.PI * 2
            sparks.push({ ...stops[index]!, vx: Math.cos(way) * 150, vy: Math.sin(way) * 150, life: 1 })
        }
        said.textContent = reached < stops.length ? `Station ${reached} of ${stops.length} reached` : "All stations reached. The plane is on its way to the home page"
    }

    section.dataset.playing = ""
    said.textContent = "The plane follows the pointer, a finger or the arrow keys through three stations"

    const stopSketch = mountSketch(air, () => ({
        layout: () => {
            stops = stations.map(placeOf)
            end = placeOf(home)
        },
        draw: (p, { width, height, seconds, time }) => {
            p.clear()
            const flyingHome = reached === stops.length
            const before = { ...at }

            if (flyingHome) {
                home01 = Math.min(1, home01 + seconds / landing)
                const eased = home01 * home01 * (3 - 2 * home01)
                const next = bend(stops.at(-1)!, end, eased)
                at.x += (next.x - at.x) * Math.min(1, seconds * 14)
                at.y += (next.y - at.y) * Math.min(1, seconds * 14)
                speed.x = (at.x - before.x) / Math.max(seconds, 0.001)
                speed.y = (at.y - before.y) / Math.max(seconds, 0.001)
            } else {
                for (const key of held) {
                    const push = arrows[key]!
                    speed.x += push.x * 1500 * seconds
                    speed.y += push.y * 1500 * seconds
                }
                if (held.size > 0) target = undefined
                // Nobody steering, it glides in a slow circle where it is. A light wind never lets it stand still
                const aim = target ?? (held.size > 0 ? at : { x: at.x + Math.cos(time * 0.9) * 60, y: at.y + Math.sin(time * 0.9) * 44 })
                speed.x += ((aim.x - at.x) * steer - speed.x * drag + Math.sin(time * 1.7) * 70) * seconds
                speed.y += ((aim.y - at.y) * steer - speed.y * drag + Math.cos(time * 1.3) * 60) * seconds
                at.x = Math.min(width - 10, Math.max(10, at.x + speed.x * seconds))
                at.y = Math.min(height - 10, Math.max(10, at.y + speed.y * seconds))
                const next = stops[reached]!
                if (Math.hypot(at.x - next.x, at.y - next.y) < 52) arrive(reached)
            }

            // The nose follows the flight, and the plane rolls over where it turns back
            const fast = Math.hypot(speed.x, speed.y)
            if (fast > 24) {
                let turn = Math.atan2(speed.y, speed.x) - heading
                turn = Math.atan2(Math.sin(turn), Math.cos(turn))
                heading += turn * Math.min(1, seconds * 8)
            }
            roll += ((Math.cos(heading) < 0 ? -1 : 1) - roll) * Math.min(1, seconds * 7)
            const size = flyingHome ? 0.42 * (1 - home01 * 0.86) : 0.42 + 0.58 * Math.max(0, 1 - time / 0.5)
            plane.style.transform = `translate(${at.x - start.x}px, ${at.y - start.y}px) rotate(${heading}rad) scale(${size}, ${size * roll}) rotate(${noseUp}rad)`

            // The line lights up from the first station to the last one reached, and at the end on to the home page
            lit += (reached - 1 + (flyingHome ? home01 : 0) - lit) * Math.min(1, seconds * 5)
            const all = [...stops, end]
            p.noStroke()
            p.fill(160, 190, 255, 110)
            // The way still to go, in dots
            for (let leg = 0; leg < stops.length - 1; leg++) {
                const length = Math.hypot(all[leg + 1]!.x - all[leg]!.x, all[leg + 1]!.y - all[leg]!.y)
                for (let dot = 1; dot < length / 12; dot++) {
                    const share = (dot * 12) / length
                    if (leg + share <= lit) continue
                    const point = bend(all[leg]!, all[leg + 1]!, share)
                    p.circle(point.x, point.y, 2.4)
                }
            }
            p.noFill()
            for (const [weight, alpha] of [
                [12, 34],
                [3, 255],
            ] as const) {
                p.strokeWeight(weight)
                for (let leg = 0; leg < all.length - 1; leg++) {
                    const share = Math.min(1, lit - leg)
                    if (share <= 0) break
                    let last = all[leg]!
                    for (let step = 1; step <= 22; step++) {
                        const point = bend(all[leg]!, all[leg + 1]!, (step / 22) * share)
                        const along = (leg + step / 22) / (all.length - 1)
                        p.stroke(70 + 95 * along, 227 - 103 * along, 239 + 16 * along, alpha)
                        p.line(last.x, last.y, point.x, point.y)
                        last = point
                    }
                }
            }

            wake.push({ ...at, life: 1 })
            for (const [index, point] of wake.entries()) {
                point.life -= seconds * 1.25
                const last = wake[index - 1]
                if (!last || point.life <= 0) continue
                p.stroke(142, 241, 247, 150 * point.life)
                p.strokeWeight(5 * point.life)
                p.line(last.x, last.y, point.x, point.y)
            }
            while (wake[0] && wake[0].life <= 0) wake.shift()

            p.noStroke()
            for (const spark of sparks) {
                spark.life -= seconds * 1.5
                spark.x += spark.vx * seconds * spark.life
                spark.y += spark.vy * seconds * spark.life
                if (spark.life > 0) {
                    p.fill(236, 196, 110, 255 * spark.life)
                    p.circle(spark.x, spark.y, 6 * spark.life + 1)
                }
            }
            while (sparks[0] && sparks[0].life <= 0) sparks.shift()

            if (home01 >= 1 && !signal.aborted) {
                ended.abort()
                home.dataset.landed = ""
                setTimeout(() => home.click(), 420)
            }
        },
    }))

    return () => {
        ended.abort()
        stopSketch()
        delete section.dataset.playing
        delete home.dataset.landed
        for (const station of stations) delete station.dataset.lit
        plane.style.transform = ""
        said.textContent = ""
    }
}
