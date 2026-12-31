// Opening or closing a foldable, or turning a phone, lays the page out again at another width. The browser's own scroll anchoring
// holds the place in a page that only wraps differently, but gives up where a column becomes two, as most sections do here. So the
// words the reader was on are noted whenever the page comes to rest, and put back at the same height of the screen when the width has
// changed. Nothing is measured while the page scrolls

const words = "h1, h2, h3, h4, p, li, dt, dd, pre, summary, figure, tr"

// Where to look, as shares of the screen's height
const lines = [0.24, 0.34, 0.44, 0.56, 0.7]

interface Place {
    element: Element
    // Where on the screen the element starts, as a share of the screen's height
    at: number
}

// A heading that follows the reader says nothing about where they are
const staysOnScreen = (element: Element) => {
    for (let parent: Element | null = element; parent && parent !== document.body; parent = parent.parentElement) {
        if (/sticky|fixed/.test(getComputedStyle(parent).position)) return true
    }
    return false
}

// The words from the upper part of the screen down, in the middle or near an edge, where a page of two columns has them. More than one,
// since a heading of a phone's page can be the one that follows the reader in the next layout. Asking the browser what lies under a
// point walks through everything the page paints, which held up a phone after every swipe. The boxes of the words cost next to nothing
const findPlaces = (): Place[] => {
    const { innerWidth: width, innerHeight: height } = window
    const boxes: { element: Element; box: DOMRect }[] = []
    for (const element of document.querySelectorAll(`main :is(${words})`)) {
        const box = element.getBoundingClientRect()
        if (box.width > 0 && box.bottom > height * lines[0]! && box.top < height * lines.at(-1)!) boxes.push({ element, box })
    }
    const found = new Map<Element, Place>()
    for (const down of lines) {
        for (const across of [0.5, 0.28, 0.72]) {
            const x = width * across
            const y = height * down
            // The innermost one comes last in the page's order
            const hit = boxes.findLast(({ box }) => box.left <= x && box.right > x && box.top <= y && box.bottom > y)
            if (hit && !found.has(hit.element) && !hit.element.closest("[aria-hidden=true]")) found.set(hit.element, { element: hit.element, at: hit.box.top / height })
        }
    }
    return [...found.values()]
}

export function keepPlace() {
    let width = window.innerWidth
    let places: Place[] = []
    let opening = true
    const hero = document.querySelector("[data-hero]")
    let resting = 0
    let settling = 0
    let refolding = 0

    const note = () => {
        window.clearTimeout(resting)
        resting = window.setTimeout(() => {
            if (window.innerWidth !== width || settling) return
            // The homepage's first screen is one picture, so whoever is still in it gets the whole of it
            opening = window.scrollY < 8 || (hero?.getBoundingClientRect().bottom ?? 0) > window.innerHeight * 0.5
            places = opening ? [] : findPlaces()
        }, 160)
    }

    const putBack = () => {
        if (opening) {
            if (window.scrollY > 0) window.scrollTo({ top: 0, behavior: "instant" })
            return
        }
        const height = window.innerHeight
        const now = places
            .filter(({ element }) => element.isConnected)
            .map(({ element, at }) => {
                const { top, bottom } = element.getBoundingClientRect()
                return { top, bottom, off: top - at * height, stays: staysOnScreen(element) }
            })
            .sort((a, b) => Number(a.stays) - Number(b.stays))
        // The first of the words, unless others would leave the screen because what stands between them has grown. Those that follow
        // the reader come last, since they only lie where the page has them until they start to follow
        const { off } = now.find(({ off }) => now.every(({ top, bottom }) => top - off < height * 0.94 && bottom - off > 0)) ?? now[0] ?? { off: 0 }
        if (Math.abs(off) > 2) window.scrollBy({ top: off, behavior: "instant" })
    }

    window.addEventListener("scroll", note, { passive: true })
    window.addEventListener(
        "resize",
        () => {
            // A phone's browser bars change the height alone as they come and go
            if (window.innerWidth === width) return
            width = window.innerWidth
            // What is a sheet on one width and a column on the other changes at once instead of sliding across, see docs.css
            document.documentElement.dataset.refold = ""
            window.clearTimeout(resting)
            window.clearTimeout(settling)
            // At once, before the new layout is drawn, and again when what follows the size, such as a pinned column, has settled
            putBack()
            requestAnimationFrame(putBack)
            window.clearTimeout(refolding)
            refolding = window.setTimeout(() => delete document.documentElement.dataset.refold, 260)
            settling = window.setTimeout(() => {
                putBack()
                settling = 0
            }, 260)
        },
        { passive: true },
    )
    // Whoever moves on in the meantime is not pulled back
    for (const event of ["pointerdown", "wheel", "keydown"] as const) {
        window.addEventListener(
            event,
            () => {
                window.clearTimeout(settling)
                settling = 0
                note()
            },
            { passive: true },
        )
    }
    // An answer that opens over the reader moves the words without a scroll
    new ResizeObserver(() => {
        if (window.innerWidth === width && !settling) note()
    }).observe(document.body)
    note()
}
