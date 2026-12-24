// The conductor's train on the homepage's signal line. The engine keeps to the end of the line the reader has drawn, a wagon
// joins as the train's end passes each station, and at the last one the whole load goes into the parcel. Everything follows
// from where the engine is, so going back up the page plays it backwards
import { firstGap, follow, followLine, noseLength, placeCar, wagonGap, type Line } from "../lib/motion/line"
import { play } from "../lib/motion/toys"

// The drawn tip of the line, as in Night.astro
const readingLine = 0.72
// Half a wagon with its load, and the air it leaves beside the words. A narrow margin gets a smaller train
const halfWide = 22
const air = 7

// From 0 to 1, slow at both ends
const glide = (share: number) => {
    const t = Math.min(1, Math.max(0, share))
    return t * t * (3 - 2 * t)
}

export function mount(driver: HTMLElement) {
    const train = driver.closest<HTMLElement>("[data-train]")!
    const ended = new AbortController()
    const { signal } = ended
    const engine = train.querySelector<HTMLElement>("[data-engine]")!
    const cars = [...train.querySelectorAll<HTMLElement>("[data-car]")]
    const night = train.closest<HTMLElement>("[data-night]")!
    const parcel = document.querySelector<HTMLElement>("#install .companion")
    const pictures = [...train.querySelectorAll<HTMLImageElement>("img[data-src]")]

    let line: Line | undefined
    let nightTop = 0
    let scale = 1
    // Where the engine's middle is along the line, in screen pixels, and how fast it moves. A swing across the page takes it a
    // good half second
    const ride = { at: -1, speed: 0 }
    let last = 0
    let frame = 0
    let unloaded = false
    let unloadTimer = 0

    const aim = () => {
        const { total, zoom } = line!
        const depth = window.scrollY + window.innerHeight * readingLine - nightTop
        return Math.min(total, depth > 0 ? line!.lengthTo(depth) : 0) - noseLength * scale * zoom
    }

    // The load hops into the parcel one after another. Each lands, and the parcel takes the bump
    const unload = () => {
        if (unloaded || !parcel || !line) return
        unloaded = true
        const { zoom } = line
        const box = parcel.getBoundingClientRect()
        const home = train.getBoundingClientRect()
        const goal = { x: (box.left + box.width / 2 - home.left) / zoom, y: (box.top + box.height * 0.4 - home.top) / zoom }
        // Halfway between the title and what is above its section
        const title = document.querySelector("#install .section-title")!.getBoundingClientRect()
        const sky = (title.top - home.top) / zoom - 64
        const full = cars.filter((car) => car.dataset.joined !== undefined)
        full.forEach((car, index) => {
            const load = car.querySelector<HTMLElement>("[data-load]")!
            const from = load.getBoundingClientRect()
            // The hop is told in the car's own pixels, which are as much smaller as the train
            const x = (goal.x - (from.left - home.left) / zoom) / scale
            const y = (goal.y - (from.top - home.top) / zoom) / scale
            // Up beside the words, across above the section's title, and down onto the parcel, so it lies over no word on the way
            const above = (sky - (from.top - home.top) / zoom) / scale
            const frames = Array.from({ length: 21 }, (_, step): Keyframe => {
                const t = step / 20
                const across = glide((t - 0.24) / 0.56)
                const height = t < 0.6 ? above * glide(t / 0.32) : above + (y - above) * ((t - 0.6) / 0.4) ** 2
                return { transform: `translate(${(x * across).toFixed(1)}px, ${height.toFixed(1)}px) scale(${(1 + 0.6 * Math.sin(Math.PI * Math.min(1, t * 1.25)) - 0.4 * across).toFixed(3)}) rotate(${((index % 2 ? 1 : -1) * 30 * Math.sin(Math.PI * t)).toFixed(1)}deg)` }
            })
            const hop = load.animate(frames, { duration: 1000, delay: index * 130, fill: "none" })
            hop.finished.then(
                () => {
                    if (!unloaded || signal.aborted) return
                    car.dataset.empty = ""
                    play(parcel, index === full.length - 1 ? "full" : "bump")
                },
                () => {},
            )
        })
    }
    const reload = () => {
        window.clearTimeout(unloadTimer)
        unloadTimer = 0
        if (!unloaded) return
        unloaded = false
        for (const car of cars) {
            for (const hop of car.querySelector("[data-load]")!.getAnimations()) hop.cancel()
            delete car.dataset.empty
        }
    }

    const passed = new Set<HTMLElement>()
    const draw = () => {
        const { zoom, total, stations, halts } = line!
        const { at, speed } = ride
        placeCar(engine, line!, at, scale)
        engine.toggleAttribute("data-joined", at > 60 * zoom)
        cars.forEach((car, index) => {
            const along = at - (firstGap + wagonGap * index) * scale * zoom
            const joined = along >= (stations[index]?.along ?? Infinity)
            car.toggleAttribute("data-joined", joined)
            if (joined) placeCar(car, line!, along, scale)
            else if (stations[index]) placeCar(car, line!, stations[index].along, scale)
        })
        // What the engine reaches wakes up, once each way down
        for (const { element, along } of halts) {
            const on = at >= along
            if (on === passed.has(element)) continue
            if (on) {
                passed.add(element)
                if (Math.abs(speed) < 6000) play(element)
            } else passed.delete(element)
        }
        const arrived = at > total - (noseLength * scale + 4) * zoom
        if (arrived && !unloadTimer) unloadTimer = window.setTimeout(unload, 260)
        else if (!arrived && at < total - 160 * zoom) reload()
    }

    const step = (now: number) => {
        frame = 0
        if (!line) return
        // The load is fetched once the train moves, which it doesn't on the first screen
        for (const picture of pictures) picture.src ||= picture.dataset.src!
        pictures.length = 0
        const rests = follow(ride, aim(), last ? (now - last) / 1000 : 0.016)
        last = rests ? 0 : now
        if (!rests) frame = requestAnimationFrame(step)
        draw()
    }
    const wake = () => {
        if (!frame && line && !document.documentElement.dataset.heroGliding) frame = requestAnimationFrame(step)
    }

    const unfollow = followLine((next) => {
        // The page changed under the train. It keeps its place by share of the way, and settles from there
        const share = line && line.total > 0 ? ride.at / line.total : undefined
        line = next
        nightTop = night.getBoundingClientRect().top + window.scrollY
        scale = Math.min(1, Math.max(0.6, (next.reach - air) / halfWide))
        if (share === undefined) ride.at = aim()
        else if (Math.abs(aim() - ride.at) > 1) ride.at = Math.min(next.total, share * next.total)
        train.dataset.running = ""
        for (const { element, along } of next.halts) if (ride.at >= along) passed.add(element)
        draw()
        wake()
    })
    window.addEventListener("scroll", wake, { passive: true, signal })
    window.addEventListener("fluxerly:hero-glide", wake, { signal })
    window.addEventListener("resize", wake, { passive: true, signal })

    return () => {
        ended.abort()
        unfollow()
        cancelAnimationFrame(frame)
        reload()
        delete train.dataset.running
        for (const car of [engine, ...cars]) {
            delete car.dataset.joined
            car.style.transform = ""
        }
    }
}
