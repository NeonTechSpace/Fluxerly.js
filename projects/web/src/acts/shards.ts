// The sky of communities. Every star stands for some communities and goes to the shard its ID picks. Events run down each
// shard's connection to the bot. A stopped shard keeps its events waiting, and how long it was away decides whether it gets them
import { brushOf, ease, glow, halo, ink, mix, words, type Ink } from "../components/features/models/paint"
import { communitiesPerStar, communityIds, places, resumes, seat, shardCount, shardOf, type Place } from "../components/features/models/shards"
import { say } from "../components/features/models/stage"
import { mountSketch } from "../lib/motion/sketch"
import type { SketchSize } from "../lib/motion/sketch"

interface Star {
    readonly id: bigint
    shard: number
    x: number
    y: number
    toX: number
    toY: number
}

interface Shard {
    place: Place
    /** Seconds of the model's clock it has been away, or undefined while it is connected */
    away: number | undefined
    waiting: number
    /** Light that fades after it came back */
    back: number
    color: Ink
}

interface Spark {
    readonly shard: number
    at: number
    readonly speed: number
    readonly color: Ink
}

const mostStars = 24_000 / communitiesPerStar

export function mount(section: HTMLElement) {
    const host = section.querySelector<HTMLElement>("[data-host]")!
    const range = section.querySelector<HTMLInputElement>("[data-communities]")!
    const total = section.querySelector<HTMLElement>("[data-total]")!
    const told = section.querySelector<HTMLElement>("[data-told]")!
    const stop = section.querySelector<HTMLButtonElement>("[data-stop]")!
    const ended = new AbortController()
    const { signal } = ended
    const before = { total: total.textContent, told: told.textContent }

    const ids = communityIds(mostStars)
    let size: SketchSize = { width: 1, height: 1 }
    let stars: Star[] = []
    let shards: Shard[] = []
    let sparks: Spark[] = []
    let flashes: { at: number; color: Ink }[] = []
    let turn = 0

    const chosenAge = () => (section.querySelector<HTMLInputElement>('[name="first"]:checked')?.value === "1" ? 60 : 15)
    const workerRuns = () => section.querySelector<HTMLInputElement>('[name="second"]:checked')?.value !== "1"
    const bot = () => ({ x: size.width / 2, y: size.height - 62 })

    const arrange = () => {
        const communities = Number(range.value)
        const count = shardCount(communities)
        const seats = places(count, size.width, size.height)
        shards = seats.map((place, index) => ({ place, away: shards.length === count ? shards[index]?.away : undefined, waiting: 0, back: 0, color: index % 2 ? "violet" : "cyan" }))
        sparks = sparks.filter((spark) => spark.shard < count)
        const wanted = Math.round(communities / communitiesPerStar)
        stars.length = Math.min(stars.length, wanted)
        while (stars.length < wanted) {
            // New communities come in from above
            const id = ids[stars.length]!
            stars.push({ id, shard: 0, x: size.width * (0.1 + (0.8 * ((stars.length * 37) % 100)) / 100), y: -20, toX: 0, toY: 0 })
        }
        const members = seats.map(() => 0)
        for (const star of stars) members[(star.shard = shardOf(star.id, count))]!++
        const next = seats.map(() => 0)
        for (const star of stars) {
            const { x, y, radius } = seats[star.shard]!
            const at = seat(next[star.shard]!++, members[star.shard]!, radius * 0.86)
            star.toX = x + at.x
            star.toY = y + at.y
        }
        say(total, `${communities.toLocaleString("en-US")} communities at startup, ${count === 1 ? "1 shard" : `${count} shards`}`)
    }

    const halt = (index: number) => {
        const shard = shards[index]
        if (!shard || shard.away !== undefined) return
        shard.away = 0
        shard.waiting = 0
        section.toggleAttribute("data-running", true)
        say(told, `Shard ${index} is stopped. The other shards keep receiving events`)
    }
    const come = (index: number) => {
        const shard = shards[index]!
        const age = chosenAge()
        const resumed = resumes(age)
        shard.away = undefined
        shard.back = 1
        section.toggleAttribute("data-running", shards.some(({ away }) => away !== undefined))
        shard.color = resumed ? (index % 2 ? "violet" : "cyan") : "gold"
        if (resumed) for (let count = 0; count < shard.waiting; count++) sparks.push({ shard: index, at: -count * 0.07, speed: 1.1, color: "ink" })
        shard.waiting = 0
        say(told, resumed
            ? `Shard ${index} resumed its session after ${age} seconds and received the events Fluxer kept`
            : `Shard ${index} was away for ${age} seconds and started a new session. It skips the events it missed`)
    }

    const nearest = (x: number, y: number) => shards.findIndex(({ place }) => Math.hypot(place.x - x, place.y - y) < place.radius * 1.15)

    range.addEventListener("input", arrange, { signal })
    stop.addEventListener(
        "click",
        () => {
            for (let tries = 0; tries < shards.length; tries++) {
                const index = turn++ % shards.length
                if (shards[index]!.away === undefined) return halt(index)
            }
        },
        { signal },
    )
    // A click and not a press, so a finger that scrolls past stops nothing
    host.addEventListener(
        "click",
        (event) => {
            const box = host.getBoundingClientRect()
            halt(nearest(((event.clientX - box.left) / box.width) * size.width, ((event.clientY - box.top) / box.height) * size.height))
        },
        { signal },
    )

    const along = (place: Place, at: number) => {
        const from = { x: place.x, y: place.y + place.radius }
        const to = bot()
        const back = 1 - at
        // The same curve the line is drawn with
        return { x: back * back * from.x + 2 * back * at * from.x + at * at * to.x, y: back * back * from.y + 2 * back * at * to.y + at * at * to.y }
    }

    const end = mountSketch(host, (p) => {
        const brush = brushOf(p)
        let due = 0
        return {
            layout: (_, next) => {
                size = next
                arrange()
                if (stars.every((star) => star.y === -20)) for (const star of stars) [star.x, star.y] = [star.toX, star.toY]
            },
            draw: (_, { seconds, time, pointer }) => {
                p.clear()
                const works = workerRuns()
                const hub = bot()
                const hovered = pointer.over ? nearest(pointer.x, pointer.y) : -1

                due -= seconds
                if (due <= 0) {
                    due = Math.max(0.05, 0.42 / shards.length)
                    const index = Math.floor(Math.random() * shards.length)
                    const shard = shards[index]!
                    if (shard.away === undefined) sparks.push({ shard: index, at: 0, speed: 0.62 + Math.random() * 0.25, color: index % 2 ? "violet" : "cyan" })
                    else shard.waiting = Math.min(shard.waiting + 1, 14)
                }

                shards.forEach((shard, index) => {
                    const { place } = shard
                    if (shard.away !== undefined) {
                        // The model's minute passes in a few seconds
                        shard.away += seconds * (chosenAge() === 60 ? 15 : 6)
                        if (shard.away >= chosenAge()) come(index)
                    }
                    shard.back = Math.max(0, shard.back - seconds * 0.55)
                    const on = shard.away === undefined
                    const tone: Ink = on ? shard.color : "faint"
                    halo(brush, tone, place.x, place.y, place.radius * 2.6, (on ? 0.3 : 0.07) + shard.back * 0.5)
                    brush.lineWidth = index === hovered ? 3.5 : 2
                    brush.strokeStyle = `rgba(${ink[tone]}, ${on ? 0.55 + shard.back * 0.4 : 0.35})`
                    brush.setLineDash(on ? [] : [5, 9])
                    brush.beginPath()
                    brush.arc(place.x, place.y, place.radius, 0, Math.PI * 2)
                    brush.stroke()
                    brush.strokeStyle = `rgba(${ink[tone]}, ${on ? 0.34 : 0.16})`
                    brush.lineWidth = 2
                    brush.beginPath()
                    brush.moveTo(place.x, place.y + place.radius)
                    brush.quadraticCurveTo(place.x, hub.y, hub.x, hub.y)
                    brush.stroke()
                    brush.setLineDash([])
                    // Events that wait for the shard, as a ring that fills
                    for (let count = 0; count < shard.waiting; count++) {
                        const angle = -Math.PI / 2 + (count / 14) * Math.PI * 2
                        glow(brush, "gold", place.x + Math.cos(angle) * (place.radius + 9), place.y + Math.sin(angle) * (place.radius + 9), 15)
                    }
                    const label = place.radius > 34 ? `Shard ${index}` : String(index)
                    words(brush, label, place.x, place.y - place.radius - 20, place.radius > 34 ? 17 : 15, on ? "ink" : "faint", { strength: on ? 0.86 : 0.9 })
                })

                const settle = 1 - Math.exp(-seconds * 5.5)
                stars.forEach((star, index) => {
                    star.x = mix(star.x, star.toX, settle)
                    star.y = mix(star.y, star.toY, settle)
                    const on = shards[star.shard]!.away === undefined
                    const wave = Math.sin(time * 1.4 + index * 1.7)
                    glow(brush, on ? (star.shard % 2 ? "violet" : "cyan") : "faint", star.x, star.y + wave * 1.2, on ? 21 + wave * 4 : 13, on ? 1 : 0.45)
                })

                for (const shard of shards) {
                    if (shard.away === undefined || shard.place.radius < 26) continue
                    halo(brush, "faint", shard.place.x, shard.place.y, shard.place.radius * 1.3, 0.2)
                    words(brush, `${Math.floor(shard.away)} s`, shard.place.x, shard.place.y, Math.min(38, shard.place.radius * 0.5), "ink")
                }

                sparks = sparks.filter((spark) => {
                    spark.at += seconds * spark.speed
                    if (spark.at < 0) return true
                    const place = shards[spark.shard]!.place
                    if (spark.at >= 1) {
                        flashes.push({ at: 0, color: works ? spark.color : "faint" })
                        return false
                    }
                    const { x, y } = along(place, spark.at)
                    glow(brush, spark.color, x, y, 34)
                    return true
                })

                // The bot. With its worker stopped, events still arrive and nothing answers them
                flashes = flashes.filter((flash) => {
                    flash.at += seconds * 2.2
                    if (flash.at >= 1) return false
                    brush.strokeStyle = `rgba(${ink[flash.color]}, ${(1 - flash.at) * (works ? 0.8 : 0.4)})`
                    brush.lineWidth = 2.5
                    brush.beginPath()
                    brush.arc(hub.x, hub.y, 16 + ease(flash.at) * 34, 0, Math.PI * 2)
                    brush.stroke()
                    return true
                })
                halo(brush, works ? "cyan" : "gold", hub.x, hub.y, 124, 0.6)
                glow(brush, works ? "cyan" : "gold", hub.x, hub.y, 84, works ? 1 : 0.55)
                words(brush, works ? "Bot" : "Worker Stopped", hub.x, hub.y + 46, 17, works ? "ink" : "gold")
            },
        }
    })

    return () => {
        ended.abort()
        end()
        section.removeAttribute("data-running")
        say(total, before.total ?? "")
        say(told, before.told ?? "")
    }
}
