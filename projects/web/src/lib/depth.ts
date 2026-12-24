// Anchors the layers of space that keep their own pace. The page's scroll timeline draws each one away from
// its place by its share of the scroll since its anchor, so the anchor must be the scroll position at which
// the layer's layout box is centered on the screen: there it sits exactly where it was placed. Measured
// from layout offsets, which the animation's transform never changes, and written once per layout change,
// so no scroll ever reads layout for it

export function anchorDepth(space: HTMLElement) {
    const box = space.getBoundingClientRect()
    // The page zoom on wide screens: the box as drawn against the box as laid out
    const zoom = space.offsetWidth > 0 ? box.width / space.offsetWidth : 1
    const spaceTop = box.top + window.scrollY
    const viewport = window.innerHeight
    for (const element of space.querySelectorAll<HTMLElement>(".depth, [data-depth]")) {
        let top = 0
        let node: Element | null = element
        while (node instanceof HTMLElement && node !== space) {
            top += node.offsetTop
            node = node.offsetParent
        }
        const anchor = spaceTop + (top + element.offsetHeight / 2) * zoom - viewport / 2
        element.style.setProperty("--anchor", `${anchor.toFixed(1)}px`)
    }
}

// Where a space starts on the page, which its star fields slide against
export function markSpaceTop(space: HTMLElement) {
    space.style.setProperty("--night-top", `${(space.getBoundingClientRect().top + window.scrollY).toFixed(1)}px`)
}
