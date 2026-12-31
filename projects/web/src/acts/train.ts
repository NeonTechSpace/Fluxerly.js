// The conductor's train on the homepage's signal line. The engine follows the reader and draws the line up to its nose, a wagon
// joins as the train's end passes each station, and at the last one the whole load goes into the parcel. Everything follows
// from where the engine is, so going back up the page plays it backwards
import { lightest } from "../lib/art"
import { firstGap, follow, followLine, noseLength, placeCar, wagonGap, type Line } from "../lib/motion/line"
import { play } from "../lib/motion/toys"

// The drawn tip of the line, as in Night.astro
const readingLine = 0.72
// Half a wagon with its load, and the air it leaves beside the words. A narrow margin gets a smaller train
const halfWide = 22
const air = 11
// A smaller train is also a shorter one, or it would stand beside the words like a wall
const shortTrain = 4
// Its fastest, in widths of the screen a second. The line crosses about three quarters of one between two sections
const calm = 0.95
// The line's end may trail the reading line by this share of the screen's height, which keeps it in sight however fast the reader goes
// down. On the way up the page carries it down with it, and it may leave the screen there and no further
const trails = 0.5
const leads = 0.5
// The engine stops this far before the install command
const buffer = 12
// A page that moves by this share of the screen at once was sent there by a key, the scrollbar or a link, and nobody read on the way
const leap = 0.8
// The browser says when it has arrived. One that doesn't has, so many milliseconds after its last move. The other two are for a link to where the
// reader already is, and for a browser that forgets to say it
const says = "onscrollend" in window
const arrival = says ? 2000 : 200
const setsOff = says ? 1000 : 400

// From 0 to 1, slow at both ends
const glide = (share: number) => {
    const t = Math.min(1, Math.max(0, share))
    return t * t * (3 - 2 * t)
}

export function mount(driver: HTMLElement) {
    const train = driver.parentElement!.querySelector<HTMLElement>("[data-train]")!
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
    let room = cars.length
    // How many of the first wagons are stowed, on its way there, so the others close up instead of jumping
    let stowed = 0
    // Where the engine's middle is along the line, in screen pixels, and how fast it moves
    const ride = { at: -1, speed: 0 }
    let last = 0
    let frame = 0
    let unloaded = false
    let unloadTimer = 0
    // While the page leaps past whole sections the train is not there. Racing after the page, it would tear through the screen
    let away = false
    let awayTimer = 0
    let lastY = window.scrollY

    // From the engine's middle to the end of the line, which is right before its nose
    const ahead = () => (noseLength * scale + buffer) * line!.zoom
    // Where the engine stands when the line is drawn down to the reading line, or to `off` screens from it
    const aim = (off = 0) => {
        const depth = window.scrollY + window.innerHeight * (readingLine + off) - nightTop
        return Math.min(line!.total, depth > 0 ? line!.lengthTo(depth) : 0) - ahead()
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
        // The open wagons first, then what the engine kept
        const joined = cars.filter((car) => car.dataset.joined !== undefined)
        const full = [...joined.filter((car) => car.dataset.stowed === undefined), ...joined.filter((car) => car.dataset.stowed !== undefined)]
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
                return { transform: `translate(${(x * across).toFixed(1)}px, ${height.toFixed(1)}px) scale(${(1 + (0.6 / scale) * Math.sin(Math.PI * across) - 0.4 * across).toFixed(3)}) rotate(${((index % 2 ? 1 : -1) * 30 * Math.sin(Math.PI * t)).toFixed(1)}deg)` }
            })
            const hop = load.animate(frames, { duration: 1000, delay: index * 130, fill: "none" })
            if (car.dataset.stowed !== undefined) window.setTimeout(() => unloaded && (car.dataset.hopping = ""), index * 130)
            hop.finished.then(
                () => {
                    delete car.dataset.hopping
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
            delete car.dataset.hopping
        }
    }

    const passed = new Set<HTMLElement>()
    const draw = () => {
        const { zoom, total, stations, halts } = line!
        const { at, speed } = ride
        placeCar(engine, line!, at, scale)
        engine.toggleAttribute("data-joined", at > 60 * zoom)
        const slot = (place: number) => (firstGap + wagonGap * place) * scale * zoom
        // A wagon joins as the last place of the train passes its station
        const count = cars.filter((_, index) => stations[index] && at - slot(Math.min(index, room - 1)) >= stations[index].along).length
        cars.forEach((car, index) => {
            const away = index < count - room
            car.toggleAttribute("data-joined", index < count)
            car.toggleAttribute("data-stowed", away)
            if (away) placeCar(car, line!, at, scale)
            else if (index < count) placeCar(car, line!, at - slot(index - stowed), scale)
            else if (stations[index]) placeCar(car, line!, stations[index].along, scale)
        })
        const toStow = Math.max(0, count - room)
        stowed = Math.abs(toStow - stowed) < 0.01 ? toStow : stowed + (toStow - stowed) * 0.14
        const settled = stowed === toStow
        // What the engine reaches wakes up, once each way down
        for (const { element, along } of halts) {
            const on = at >= along
            if (on === passed.has(element)) continue
            if (on) {
                passed.add(element)
                if (!away && Math.abs(speed) < 6000) play(element)
            } else passed.delete(element)
        }
        const arrived = at > total - (noseLength * scale + buffer + 4) * zoom
        engine.toggleAttribute("data-docked", arrived)
        if (arrived && !unloadTimer) unloadTimer = window.setTimeout(unload, 260)
        else if (!arrived && at < total - 160 * zoom) reload()
        return settled
    }

    // The line ends at the engine's nose
    const drawLine = () => line!.drawTo(line!.pointAt(Math.min(line!.total, Math.max(0, ride.at + ahead())))[1])

    // The dive from the hero into the night is one smooth move of its own, which the line keeps up with by itself. The engine comes
    // when it ends, and on the way back up it leaves as it starts, at the line's end like it came
    const dives = () => {
        const gliding = document.documentElement.dataset.heroGliding
        if (!gliding) return false
        line!.drawTo(undefined)
        ride.at = aim()
        ride.speed = 0
        last = 0
        if (gliding === "up") draw()
        engine.removeAttribute("data-joined")
        return true
    }

    // It stands where the reader arrived, as if it had been waiting there
    const arrive = () => {
        window.clearTimeout(awayTimer)
        awayTimer = 0
        if (line && !document.documentElement.dataset.heroGliding) {
            ride.at = aim()
            ride.speed = 0
            last = 0
            drawLine()
            draw()
        }
        away = false
        delete train.dataset.away
        wake()
    }
    const leave = (time: number) => {
        away = true
        train.dataset.away = ""
        window.clearTimeout(awayTimer)
        awayTimer = window.setTimeout(arrive, time)
    }

    const step = (now: number) => {
        frame = 0
        if (!line || dives()) return
        if (away) {
            line.drawTo(undefined)
            ride.at = aim()
            ride.speed = 0
            last = 0
            return
        }
        // The load is fetched once the train moves, which it doesn't on the first screen
        for (const picture of pictures.splice(0)) void lightest(picture.dataset.src!).then((src) => (picture.src = src))
        const goal = aim()
        const rests = follow(ride, goal, last ? (now - last) / 1000 : 0.016, 46, calm * window.innerWidth)
        ride.at = Math.min(aim(leads), Math.max(aim(-trails), ride.at))
        drawLine()
        const closed = draw()
        last = rests ? 0 : now
        if (!rests || !closed) frame = requestAnimationFrame(step)
    }
    const wake = () => {
        // Also while the train still finds its place, or it would go on with that and leave the line behind
        if (!line || dives() || frame) return
        frame = requestAnimationFrame(step)
    }

    const unfollow = followLine((next) => {
        // The page changed under the train. It keeps its place by share of the way, and settles from there
        const share = line && line.total > 0 ? ride.at / line.total : undefined
        line = next
        nightTop = night.getBoundingClientRect().top + window.scrollY
        scale = Math.min(1, Math.max(0.64, (next.reach - air) / halfWide))
        room = scale < 1 ? shortTrain : cars.length
        // What a small wagon carries is drawn larger on it, so it can still be told apart
        train.style.setProperty("--load", String(scale < 1 ? 1.24 : 1))
        if (share === undefined) ride.at = aim()
        else if (Math.abs(aim() - ride.at) > 1) ride.at = Math.min(next.total, share * next.total)
        train.dataset.running = ""
        for (const { element, along } of next.halts) if (ride.at >= along) passed.add(element)
        drawLine()
        draw()
        wake()
    })
    const onScroll = () => {
        const moved = Math.abs(window.scrollY - lastY)
        lastY = window.scrollY
        if (away || moved > window.innerHeight * leap) leave(arrival)
        wake()
    }
    window.addEventListener("scroll", onScroll, { passive: true, signal })
    window.addEventListener("scrollend", () => away && arrive(), { signal })
    window.addEventListener("fluxerly:jump", () => leave(setsOff), { signal })
    window.addEventListener("fluxerly:hero-glide", wake, { signal })
    window.addEventListener("resize", wake, { passive: true, signal })

    return () => {
        ended.abort()
        unfollow()
        cancelAnimationFrame(frame)
        window.clearTimeout(awayTimer)
        delete train.dataset.away
        line?.drawTo(undefined)
        reload()
        delete train.dataset.running
        for (const car of [engine, ...cars]) {
            for (const state of ["joined", "stowed", "docked"]) delete car.dataset[state]
            car.style.transform = ""
        }
    }
}
