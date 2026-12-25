// The homepage's signal line as Night.astro last drew it. The line belongs to the page and is there in every mode. What rides
// on it is an act, which loads later, so the two meet here

export interface Line {
    /** Its length, in screen pixels from the night's top left like every place on it */
    readonly total: number
    /** How far the page is zoomed. The night's own pixels are these divided by it */
    readonly zoom: number
    /** How far beside the words it runs, in the night's own pixels */
    readonly reach: number
    pointAt(along: number): [x: number, y: number]
    /** How far along the line first reaches a depth in the night */
    lengthTo(y: number): number
    /** The numbered stations in order, and the painted halts between them */
    readonly stations: readonly { readonly section: HTMLElement; readonly along: number }[]
    readonly halts: readonly { readonly element: HTMLElement; readonly along: number }[]
    /**
     * Draws the line down to a depth in the night, with everything that waits for it, or hands it back to the scroll. What rides at its
     * end decides where that end is. Two things that each follow the scroll in their own way drift apart
     */
    drawTo(depth: number | undefined): void
}

let current: Line | undefined
const listeners = new Set<(line: Line) => void>()

export function publishLine(line: Line) {
    current = line
    for (const listener of listeners) listener(line)
}

/** Calls back with the line now, if it is drawn, and each time it is drawn again. Returns what ends that */
export function followLine(listener: (line: Line) => void) {
    listeners.add(listener)
    if (current) listener(current)
    return () => void listeners.delete(listener)
}

/**
 * Put one of the train's cars on a line, turned the way the line runs there. The turn is taken between the car's two ends, so
 * it sits in a bend like a car would, while its load stays upright
 */
export function placeCar(car: HTMLElement, { total, zoom, pointAt }: Pick<Line, "total" | "zoom" | "pointAt">, along: number, scale = 1) {
    const middle = Math.min(total, Math.max(0, along))
    const half = 18 * zoom * scale
    const [x, y] = pointAt(middle)
    const [x1, y1] = pointAt(Math.max(0, middle - half))
    const [x2, y2] = pointAt(Math.min(total, middle + half))
    car.style.transform = `translate(${(x / zoom).toFixed(2)}px, ${(y / zoom).toFixed(2)}px) scale(${scale})`
    ;(car.firstElementChild as HTMLElement).style.transform = `rotate(${((Math.atan2(y2 - y1, x2 - x1) * 180) / Math.PI - 90).toFixed(2)}deg)`
}

/**
 * A critically damped spring in small fixed steps, which stays calm after a slow frame, and never goes faster than `fastest` pixels a
 * second. Changes the state and says whether it rests
 */
export function follow(state: { at: number; speed: number }, goal: number, seconds: number, stiffness = 46, fastest = Infinity) {
    const damping = 2 * Math.sqrt(stiffness)
    for (let left = Math.min(0.064, seconds); left > 0; left -= 0.008) {
        const dt = Math.min(0.008, left)
        const speed = state.speed + (stiffness * (goal - state.at) - damping * state.speed) * dt
        state.speed = Math.max(-fastest, Math.min(fastest, speed))
        state.at += state.speed * dt
    }
    if (Math.abs(goal - state.at) > 0.3 || Math.abs(state.speed) > 4) return false
    state.at = goal
    state.speed = 0
    return true
}

// In the night's own pixels: from the engine's middle to the first wagon's, from one wagon to the next, and to the engine's nose
export const firstGap = 63
export const wagonGap = 56
export const noseLength = 34
