// Acts: The scripted scenes of a page. An element with data-act="<name>" is complete, readable HTML on its own, and
// src/acts/<name>.ts brings it to life once it comes near the screen. So a page's words never wait for script, a crawler
// reads the finished page, and what is never scrolled to is never downloaded
//
// An act ends whenever the visitor turns motion off or the window leaves the size its data-act-media names, and its
// cleanup returns the element to its plain state. It starts again when both allow it

import { getExperience, subscribeExperience } from "../experience"

/** Brings one element to life and returns what undoes it */
export type Mount = (element: HTMLElement) => void | (() => void)

const loaders = import.meta.glob<{ mount: Mount }>("../../acts/*.ts")

interface Act {
    readonly element: HTMLElement
    readonly name: string
    readonly media: MediaQueryList | undefined
    near: boolean
    // Counts starts and stops, so a module that arrives after the act ended is not mounted
    turn: number
    running: boolean
    stop: (() => void) | undefined
}

const allowed = (act: Act) => act.near && getExperience() !== "still" && act.media?.matches !== false

function end(act: Act) {
    act.turn++
    act.running = false
    const { stop } = act
    act.stop = undefined
    stop?.()
    delete act.element.dataset.actLive
}

async function start(act: Act) {
    const load = loaders[`../../acts/${act.name}.ts`]
    if (!load) throw new Error(`No act named ${act.name}`)
    act.running = true
    const turn = ++act.turn
    try {
        const { mount } = await load()
        if (turn !== act.turn) return
        act.element.dataset.actLive = ""
        act.stop = mount(act.element) ?? undefined
    } catch (error) {
        // The plain page stays, which holds everything the act shows
        console.warn(`The ${act.name} act didn't start:`, error)
        if (turn === act.turn) end(act)
    }
}

function update(act: Act) {
    if (allowed(act) === act.running) return
    if (act.running) end(act)
    else void start(act)
}

export function startActs(root: ParentNode = document) {
    const acts = [...root.querySelectorAll<HTMLElement>("[data-act]")].map(
        (element): Act => ({
            element,
            name: element.dataset.act!,
            media: element.dataset.actMedia ? window.matchMedia(element.dataset.actMedia) : undefined,
            near: false,
            turn: 0,
            running: false,
            stop: undefined,
        }),
    )
    if (acts.length === 0) return
    const byElement = new Map(acts.map((act) => [act.element, act]))
    // One screen ahead, so an act is ready before it is seen. Near stays true: ending an act each time it leaves would
    // change the page's height or replay it on the way back
    const watcher = new IntersectionObserver(
        (entries) => {
            for (const entry of entries) {
                const act = byElement.get(entry.target as HTMLElement)
                if (!act || !entry.isIntersecting) continue
                act.near = true
                watcher.unobserve(entry.target)
                update(act)
            }
        },
        { rootMargin: "100% 0px" },
    )
    for (const act of acts) {
        watcher.observe(act.element)
        act.media?.addEventListener("change", () => update(act))
    }
    subscribeExperience(() => acts.forEach(update))
}

/** Runs once the page's own loading is over and its first picture is on the screen, so no act competes with it */
export function whenSettled(run: () => void) {
    const rest = () => ("requestIdleCallback" in window ? requestIdleCallback(run, { timeout: 1200 }) : setTimeout(run, 200))
    // A page that loads at once may be done before it is painted, so two frames go first
    const idle = () => requestAnimationFrame(() => requestAnimationFrame(rest))
    if (document.readyState === "complete") idle()
    else window.addEventListener("load", idle, { once: true })
}
