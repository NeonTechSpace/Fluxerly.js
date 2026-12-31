// The painted objects are toys: Each has one small thing it does, made from its own painted parts. A press plays it, and so
// does the train as it passes. Every motion begins and ends on the painted place. It moves the separate translate, rotate and
// scale properties, so the slow sway an icon always has goes on under it

type Frames = Keyframe[]
const easeOut = "cubic-bezier(0.22, 1, 0.36, 1)"
const spring = "linear(0, 0.35 8%, 0.9 18%, 1.14 27%, 1.09 36%, 0.97 48%, 0.985 60%, 1.005 74%, 1)"
const soft = "cubic-bezier(0.45, 0, 0.55, 1)"

interface Toy {
    readonly figure: HTMLElement
    /** One painted part by its name in scripts/icon-parts/parts.json. Before the parts have loaded there are none */
    part(name: string): HTMLElement | undefined
    /** The whole object */
    readonly whole: HTMLElement
    /** Does something a little later, unless the object starts over before */
    later(act: () => void, delay: number): void
    /** The drops of light still on their way */
    readonly flights: Animation[]
}

const move = (element: HTMLElement | undefined, frames: Frames, duration: number, delay = 0, easing = "linear") =>
    element?.animate(frames, { duration, delay, easing, fill: "none" })

const hop = ({ whole }: Toy, height = 10) =>
    move(
        whole,
        [
            { translate: "0 0", scale: "1 1", easing: easeOut },
            { translate: "0 0", scale: "1.06 0.93", offset: 0.14, easing: easeOut },
            { translate: `0 -${height}%`, scale: "0.97 1.04", offset: 0.42, easing: "cubic-bezier(0.55, 0, 0.8, 0.5)" },
            { translate: "0 0", scale: "1.05 0.95", offset: 0.68, easing: easeOut },
            { translate: "0 0", scale: "1 1" },
        ],
        620,
    )
const swing = (element: HTMLElement | undefined, degrees: number, duration = 1100, delay = 0) =>
    move(
        element,
        [0, 1, -0.72, 0.46, -0.26, 0.12, 0].map((share) => ({ rotate: `${(share * degrees).toFixed(1)}deg`, easing: soft })),
        duration,
        delay,
    )
const pop = (element: HTMLElement | undefined, x: number, y: number, delay = 0, duration = 620) =>
    move(element, [{ translate: "0 0", easing: easeOut }, { translate: `${x}% ${y}%`, offset: 0.35, easing: spring }, { translate: "0 0" }], duration, delay)
const blink = (element: HTMLElement | undefined, delay = 0) =>
    move(element, [{ opacity: 1 }, { opacity: 0.1 }, { opacity: 1 }, { opacity: 0.1 }, { opacity: 1 }], 640, delay)

// Drops of light that leave the object, such as the flask's bubbles
const drops = ({ figure, flights }: Toy, count: number, from: { x: number; y: number }, reach: { x: number; y: number }, tone: string) => {
    for (let index = 0; index < count; index++) {
        const drop = document.createElement("i")
        const size = 4 + ((index * 5) % 7)
        drop.style.cssText = `position:absolute;z-index:2;left:${from.x}%;top:${from.y}%;width:${size}px;height:${size}px;margin:${-size / 2}px;border-radius:50%;pointer-events:none;background:radial-gradient(circle at 35% 30%, #fff, ${tone} 60%, transparent)`
        figure.append(drop)
        const side = count > 1 ? (index / (count - 1)) * 2 - 1 : 0
        const flight = drop.animate(
            [
                { translate: "0 0", scale: "0.4", opacity: 0 },
                { opacity: 1, offset: 0.15 },
                { translate: `${side * reach.x}px ${-reach.y * (0.6 + ((index * 3) % 5) / 10)}px`, scale: "1.2", opacity: 0 },
            ],
            { duration: 900 + ((index * 130) % 500), delay: index * 45, easing: "cubic-bezier(0.2, 0.6, 0.4, 1)", fill: "both" },
        )
        flights.push(flight)
        const gone = () => drop.remove()
        flight.finished.then(gone, gone)
    }
}

const tricks: Record<string, (toy: Toy) => void> = {
    // Both signs swing once around their post
    "results-signpost": (toy) => {
        const around = (name: string, way: 1 | -1, delay: number) =>
            move(toy.part(name), [{ rotate: "y 0deg" }, { rotate: `y ${way * 385}deg`, offset: 0.75 }, { rotate: `y ${way * 360}deg` }], 1100, delay, easeOut)
        around("yes", 1, 0)
        around("no", -1, 90)
    },
    // A key gets pressed twice
    "commands-key": (toy) => {
        const press = [0, 9, 0, 9, 0].map((down) => ({ translate: `0 ${down}%`, easing: soft }))
        move(toy.part("top"), press, 460)
        move(toy.whole, [{ scale: "1 1" }, { scale: "1.02 0.97" }, { scale: "1 1" }, { scale: "1.02 0.97" }, { scale: "1 1" }], 460)
    },
    "testing-flask": (toy) => {
        swing(toy.whole, 9, 900)
        swing(toy.part("water"), -8, 1100)
        pop(toy.part("stopper"), 0, -120, 0, 1000)
        drops(toy, 9, { x: 50, y: 12 }, { x: 46, y: 90 }, "#46e3ef")
    },
    // Turned over, a breath, and back
    "cooldown-hourglass": (toy) => {
        move(
            toy.whole,
            [
                { rotate: "0deg", easing: "cubic-bezier(0.6, 0, 0.2, 1)" },
                { rotate: "180deg", offset: 0.38 },
                { rotate: "180deg", offset: 0.6, easing: "cubic-bezier(0.6, 0, 0.2, 1)" },
                { rotate: "360deg" },
            ],
            1900,
        )
    },
    // The lever goes down into its fork and springs back
    "shutdown-switch": (toy) => {
        move(
            toy.part("lever"),
            [{ rotate: "0deg", easing: "cubic-bezier(0.6, 0, 0.9, 0.5)" }, { rotate: "26deg", offset: 0.22, easing: "linear" }, { rotate: "26deg", offset: 0.55, easing: spring }, { rotate: "0deg" }],
            1300,
        )
        move(toy.whole, [{ translate: "0 0" }, { translate: "0 0", offset: 0.5 }, { translate: "-1.2% 0.6%" }, { translate: "0.8% 0" }, { translate: "0 0" }], 460)
        toy.later(() => drops(toy, 6, { x: 74, y: 52 }, { x: 40, y: 46 }, "#f0c36a"), 260)
    },
    "production-server": (toy) => {
        for (const [index, name] of ["drawer-1", "drawer-2", "drawer-3"].entries()) pop(toy.part(name), -7, 1.5, index * 110)
    },
    toolbox: (toy) => {
        move(toy.part("lid"), [{ rotate: "0deg", easing: soft }, { rotate: "-13deg", offset: 0.3, easing: spring }, { rotate: "0deg" }], 1000)
        pop(toy.part("wrench"), 0, -26, 80, 900)
        pop(toy.part("screwdriver"), 0, -22, 200, 900)
    },
    // Someone types: the keyboard goes down a few times, the cursor runs along the line, and the answer comes
    "cli-terminal": (toy) => {
        const typed = [0, 1.6, 0, 1.6, 0, 1.6, 0].map((down) => ({ translate: `0 ${down}%`, easing: soft }))
        move(toy.part("keyboard"), typed, 660)
        move(toy.part("cursor"), [0, 32, 64, 96, 96, 0].map((along) => ({ translate: `${along}% ${along * -0.12}%`, easing: "steps(1)" })), 1300)
        blink(toy.part("output"), 700)
    },
    // The fire flares up and throws sparks
    "community-campfire": (toy) => {
        for (const [name, tall, delay] of [["flame-outer", 1.1, 0], ["flame-middle", 1.16, 70], ["flame-inner", 1.24, 130]] as const)
            move(toy.part(name), [{ scale: "1 1", easing: easeOut }, { scale: `1.03 ${tall}`, offset: 0.3, easing: spring }, { scale: "1 1" }], 1000, delay)
        swing(toy.part("marshmallows"), 5, 1100, 120)
        drops(toy, 10, { x: 48, y: 34 }, { x: 58, y: 92 }, "#f0a35a")
    },
    // Wound up: the key turns, then it jumps with its arms up
    "neonflux-bot": (toy) => {
        move(toy.part("key"), [{ rotate: "x 0deg" }, { rotate: "x 1080deg" }], 900, 0, "cubic-bezier(0.4, 0, 0.5, 1)")
        const lift = (name: string, turn: number) =>
            move(toy.part(name), [{ rotate: "0deg", easing: easeOut }, { rotate: `${turn}deg`, offset: 0.3 }, { rotate: `${turn * 0.8}deg`, offset: 0.6, easing: spring }, { rotate: "0deg" }], 1100, 620)
        lift("left-arm", 34)
        lift("right-arm", -34)
        toy.later(() => hop(toy, 9), 700)
    },
    "deploy-balloon": (toy) => {
        move(toy.whole, [{ translate: "0 0", easing: soft }, { translate: "3% -17%", rotate: "4deg", offset: 0.45, easing: soft }, { translate: "0 0", rotate: "0deg" }], 2200)
        swing(toy.part("parcel"), 12, 2200)
    },
    "support-lifebuoy": (toy) => {
        move(toy.whole, [{ rotate: "0deg" }, { rotate: "360deg" }], 1200, 0, spring)
    },
    "star-drop": (toy) => {
        pop(toy.part("back-wave"), -9, 0)
        pop(toy.part("front-wave"), 9, 0, 60)
        move(toy.part("star"), [{ rotate: "0deg", scale: "1" }, { rotate: "144deg", scale: "1.35", offset: 0.5 }, { rotate: "288deg", scale: "1" }], 1100, 0, easeOut)
        hop(toy, 6)
    },
    "guard-shield": (toy) => {
        move(toy.whole, [{ scale: "1", easing: easeOut }, { scale: "1.09", offset: 0.3, easing: spring }, { scale: "1" }], 800)
        swing(toy.whole, 4, 800)
    },
    "events-bell": (toy) => {
        swing(toy.whole, 17, 1300)
        swing(toy.part("clapper"), -22, 1300, 60)
    },
    "announce-megaphone": (toy) => {
        swing(toy.whole, -8, 700)
        blink(toy.part("waves"))
    },
    "first-reply-radio": (toy) => {
        swing(toy.part("antenna"), 16)
        blink(toy.part("arcs"))
        // The wheel turns a little and back: Only the lines on it move
        const wheel = [0, 17, -17, 9, 0].map((share) => ({ translate: `${share}% ${(share * 0.19).toFixed(1)}%`, easing: soft }))
        move(toy.part("knob-lines"), wheel, 1100)
    },
    // Out of its box and back
    "emoji-jack": (toy) => {
        move(
            toy.whole,
            [
                { scale: "1 1", easing: easeOut },
                { scale: "1.12 0.78", offset: 0.18, easing: "cubic-bezier(0.2, 0.7, 0.3, 1)" },
                { scale: "0.88 1.22", offset: 0.4, easing: soft },
                { scale: "1.06 0.93", offset: 0.6, easing: soft },
                { scale: "0.98 1.03", offset: 0.8, easing: soft },
                { scale: "1 1" },
            ],
            900,
        )
    },
    "config-sliders": (toy) => {
        swing(toy.whole, 7, 800)
    },
    "errors-beacon": (toy) => {
        blink(toy.part("rays"))
        blink(toy.part("mark"), 80)
        hop(toy, 7)
    },
    "retry-loop": (toy) => {
        move(toy.part("rod"), [{ rotate: "0deg" }, { rotate: "360deg" }], 1100, 0, spring)
        move(toy.part("loop"), [{ rotate: "0deg" }, { rotate: "360deg" }], 1100, 0, spring)
    },
    "api-book": (toy) => {
        move(toy.whole, [{ rotate: "y 0deg" }, { rotate: "y 360deg" }], 1000, 0, spring)
    },
    // Pulled out and plugged back in
    "effect-plug": (toy) => {
        move(toy.part("plug"), [{ translate: "0 0", easing: soft }, { translate: "-9% 3%", offset: 0.35, easing: "cubic-bezier(0.6, 0, 0.9, 0.4)" }, { translate: "1.5% 0", offset: 0.62, easing: spring }, { translate: "0 0" }], 1100)
        toy.later(() => drops(toy, 6, { x: 60, y: 48 }, { x: 34, y: 44 }, "#46e3ef"), 640)
    },
    // The lightning strikes and the two halves jump apart
    "cache-disc": (toy) => {
        pop(toy.part("top"), 0, -16)
        pop(toy.part("bottom"), 0, 14)
        blink(toy.part("bolt"))
    },
    "permission-lock": (toy) => {
        hop(toy, 8)
        swing(toy.whole, 6, 900, 120)
    },
    // The scroll runs out a little and rolls up again
    "logs-scroll": (toy) => {
        move(toy.part("top-roll"), [{ scale: "1 1" }, { scale: "1 0.9", offset: 0.3, easing: spring }, { scale: "1 1" }], 900)
        pop(toy.part("paper"), 0, 5, 0, 900)
        swing(toy.whole, 5, 1100)
    },
    // The discs jump one after another, from the top down
    "data-database": (toy) => {
        for (const [index, name] of ["stars", "top", "second", "third", "bottom"].entries()) pop(toy.part(name), 0, -7 + index, index * 70, 760)
    },
    // A loop, and back to where it hung
    "messages-plane": (toy) => {
        move(
            toy.whole,
            [
                { translate: "0 0", rotate: "0deg", easing: soft },
                { translate: "14% -16%", rotate: "-90deg", offset: 0.25 },
                { translate: "0 -28%", rotate: "-180deg", offset: 0.5 },
                { translate: "-14% -14%", rotate: "-270deg", offset: 0.75, easing: easeOut },
                { translate: "0 0", rotate: "-360deg" },
            ],
            1300,
        )
    },
    "sdk-package": (toy) => {
        hop(toy, 7)
    },
}

const reactions: Record<string, (toy: Toy) => void> = {
    // Something fell in
    bump: (toy) => move(toy.whole, [{ scale: "1 1", easing: easeOut }, { scale: "1.07 0.9", offset: 0.3, easing: spring }, { scale: "1 1" }], 420),
    // Everything is in
    full: (toy) => {
        hop(toy, 14)
        drops(toy, 16, { x: 50, y: 30 }, { x: 190, y: 190 }, "#46e3ef")
    },
}

// What an object still has to do, while it plays
const plans = new WeakMap<HTMLElement, Set<number>>()

/** Plays what a painted object does, to its end. Presses meanwhile change nothing, so nobody can shake it to pieces. Only what falls into it does */
export function play(figure: HTMLElement, reaction?: "bump" | "full") {
    const name = figure.dataset.toy
    const whole = figure.querySelector<HTMLElement>("[data-whole]")
    if (!name || !whole || (plans.has(figure) && !reaction)) return
    for (const plan of plans.get(figure) ?? []) window.clearTimeout(plan)
    const plan = new Set<number>()
    plans.set(figure, plan)
    const parts = figure.dataset.live === undefined ? [] : [...figure.querySelectorAll<HTMLElement>("[data-part]")]
    // Only what play() started ends here. The slow sway is a CSS animation and goes on
    for (const element of [whole, ...parts]) for (const animation of element.getAnimations()) if (!(animation instanceof CSSAnimation)) animation.cancel()
    // It leaves its place for a moment, so nothing measures it meanwhile
    figure.dataset.passing = ""
    const toy: Toy = {
        figure,
        whole,
        part: (wanted) => parts.find((part) => part.dataset.part === wanted),
        later(act, delay) {
            const timer = window.setTimeout(() => {
                plan.delete(timer)
                act()
                rest()
            }, delay)
            plan.add(timer)
        },
        flights: [],
    }
    /** It is back in its place once nothing of it moves and nothing is left to come */
    const rest = () => {
        const running = [whole, ...parts].flatMap((element) => element.getAnimations()).filter((animation) => !(animation instanceof CSSAnimation))
        void Promise.allSettled([...running, ...toy.flights].map((animation) => animation.finished)).then(() => {
            if (plan.size > 0 || plans.get(figure) !== plan) return
            plans.delete(figure)
            delete figure.dataset.passing
        })
    }
    if (reaction) reactions[reaction]!(toy)
    else (tricks[name] ?? hop)(toy)
    rest()
}
