// What the acts of a model share: The two choices a visitor made, and when their picture is really on screen

/** The chosen pair as the stage's data-when names it, such as "0/1" */
export const chosen = (section: ParentNode) => ["first", "second"].map((name) => section.querySelector<HTMLInputElement>(`[name="${name}"]:checked`)?.value ?? "0").join("/")

/** The elements that belong to the chosen pair */
export const current = (section: ParentNode, selector: string) =>
    [...section.querySelectorAll<HTMLElement>(selector)].filter((element) => element.dataset.when === undefined || element.dataset.when.split(" ").includes(chosen(section)))

/** Calls once when most of an element is on the screen */
export function whenSeen(element: Element, seen: () => void, signal: AbortSignal) {
    const watcher = new IntersectionObserver(
        (entries) => {
            if (!entries.some((entry) => entry.isIntersecting)) return
            watcher.disconnect()
            seen()
        },
        { threshold: 0.45 },
    )
    watcher.observe(element)
    signal.addEventListener("abort", () => watcher.disconnect(), { once: true })
}

/**
 * Changes the words of an element inside its text node. textContent would put a new node there, and every rule of the site that
 * asks :root, body or main with :has() is asked again after that, which restyles the whole page. A sketch says something new
 * every second
 */
export function say(element: Element, words: string) {
    const node = element.firstChild
    if (node instanceof Text && element.childNodes.length === 1) {
        if (node.data !== words) node.data = words
    } else element.textContent = words
}
