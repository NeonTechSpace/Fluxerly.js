// Results that move into place, and the best of them brought to the reader. A filter changes which rows show, and each row that stays
// glides from where it was to where it is
// now, while a row that joins fades in. Only rows on screen move, and only by transform, so a list of hundreds costs as much as one of ten
import { getExperience } from "./experience"

const duration = 240
const easing = "cubic-bezier(0.22, 1, 0.36, 1)"

/** Makes the change and lets the rows on screen answer it */
export function settle(rows: readonly HTMLElement[], change: () => void) {
    // The browser would hold on to a row on screen and carry the page along with it, thousands of pixels when a long list returns
    const root = document.documentElement
    root.style.setProperty("overflow-anchor", "none")
    requestAnimationFrame(() => requestAnimationFrame(() => root.style.removeProperty("overflow-anchor")))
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

/** Brings a result to the reader, right under the console, which holds the focus and is ready for the next question. asked is where the
 * page stood when the reader asked */
function bring(result: HTMLElement | undefined, field: HTMLElement, asked: number) {
    const tool = field.closest<HTMLElement>(".tool")
    if (!result || !tool) return
    const box = tool.getBoundingClientRect()
    const style = getComputedStyle(tool)
    const zoom = tool.offsetWidth ? box.width / tool.offsetWidth : 1
    // A row that is still gliding counts where it will rest
    const glide = new DOMMatrixReadOnly(getComputedStyle(result).transform).m42 * zoom
    const top = result.getBoundingClientRect().top - glide + window.scrollY
    // The console holds on under the site's header, or at the top of the screen while the header is away. The header leaves on a move
    // down of more than 28 px and comes back on such a move up, so a short move keeps it as it is.
    // Fewer results make the page shorter, and when that has moved it up, the header is on its way back
    const room = Number.parseFloat(getComputedStyle(tool.closest(".docs") ?? tool).getPropertyValue("--room-top")) || 0
    const under = (header: number) => Math.max(0, top - 24 - (style.position === "sticky" ? (header + 10) * zoom + box.height : 0))
    const far = under(0) - window.scrollY
    const away = far > 40 || (far > -28 && window.scrollY > asked - 28 && Boolean(document.querySelector(".site-header[data-hidden]")))
    window.scrollTo({ top: under(away ? 0 : room), behavior: getExperience() === "still" ? "instant" : "smooth" })
}

/** After a paste or Enter, the best answer comes to the reader. Shift and Enter still starts a new line where the field has lines.
 * After typing, it comes once the reader rests and can't see it, or right away when fewer results have pulled the field off the screen.
 * Returns the same move for other controls, such as a reset */
export function bringOnAsk(field: HTMLInputElement | HTMLTextAreaElement, best: () => HTMLElement | undefined) {
    let pasted = false
    let asked = 0
    let resting = 0
    const outOfSight = () => {
        const box = field.getBoundingClientRect()
        const header = document.querySelector<HTMLElement>(".site-header:not([data-hidden])")?.getBoundingClientRect().bottom ?? 0
        return box.top < header || box.bottom > window.innerHeight
    }
    // Its start lies under the console or past the lower edge
    const bestOutOfSight = () => {
        const top = best()?.getBoundingClientRect().top
        const console = field.closest(".tool")?.getBoundingClientRect().bottom ?? 0
        return top !== undefined && (top < console || top > window.innerHeight - 96)
    }
    // The page has its new length after two frames
    const answer = () => requestAnimationFrame(() => requestAnimationFrame(() => bring(best(), field, asked)))
    field.addEventListener("paste", () => {
        pasted = true
        asked = window.scrollY
    })
    // The filter listens before this and has shown its results
    field.addEventListener("input", () => {
        window.clearTimeout(resting)
        if (pasted) answer()
        else {
            asked = window.scrollY
            requestAnimationFrame(() => requestAnimationFrame(() => outOfSight() && bring(best(), field, asked)))
            if (field.value.trim()) resting = window.setTimeout(() => bestOutOfSight() && document.activeElement === field && bring(best(), field, window.scrollY), 450)
        }
        pasted = false
    })
    field.addEventListener("keydown", (event) => {
        if ((event as KeyboardEvent).key !== "Enter" || (event as KeyboardEvent).shiftKey || (event as KeyboardEvent).isComposing || !field.value.trim()) return
        event.preventDefault()
        window.clearTimeout(resting)
        asked = window.scrollY
        answer()
    })
    return () => {
        window.clearTimeout(resting)
        asked = window.scrollY
        answer()
    }
}
