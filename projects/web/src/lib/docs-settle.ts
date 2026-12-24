// Results that move into place. A filter changes which rows show, and each row that stays glides from where it was to where it is
// now, while a row that joins fades in. Only rows on screen move, and only by transform, so a list of hundreds costs as much as one of ten
import { getExperience } from "./experience"

const duration = 240
const easing = "cubic-bezier(0.22, 1, 0.36, 1)"

/** Makes the change and lets the rows on screen answer it */
export function settle(rows: readonly HTMLElement[], change: () => void) {
    if (getExperience() === "still") {
        change()
        return
    }
    // A row still on its way counts from where it is drawn now
    const height = window.innerHeight
    const before = new Map<HTMLElement, number>()
    for (const row of rows) {
        if (row.hidden) continue
        const box = row.getBoundingClientRect()
        if (box.bottom > 0 && box.top < height) before.set(row, box.top)
    }
    for (const row of rows) for (const running of row.getAnimations()) if (running.id === "settle") running.cancel()
    change()
    const moves: { row: HTMLElement; from: number | undefined }[] = []
    let seen = false
    for (const row of rows) {
        if (row.hidden) continue
        const box = row.getBoundingClientRect()
        const onScreen = box.bottom > 0 && box.top < height
        if (onScreen) {
            seen = true
            const was = before.get(row)
            if (was !== box.top) moves.push({ row, from: was === undefined ? undefined : was - box.top })
        } else if (seen && box.top >= height) break
    }
    for (const { row, from } of moves) {
        const frames = from === undefined ? [{ opacity: 0, transform: "translateY(14px)" }, { opacity: 1, transform: "none" }] : [{ transform: `translateY(${from}px)` }, { transform: "none" }]
        row.animate(frames, { duration, easing, id: "settle" })
    }
}
