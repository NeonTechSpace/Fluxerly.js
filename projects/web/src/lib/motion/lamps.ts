// The lamps of the painted objects. Each is dark until its object and its light are both here, comes on by itself now and then in its own way,
// see global.css, and stays on while it is pointed at. Nothing of it runs here in between. An object in parts has a light on each part that
// changes, and they all keep the same time
const comesOn = "cubic-bezier(0.2, 0.7, 0.2, 1)"

/** One lamp's life, with its object's picture to wait for */
export function lightLamp(lamp: HTMLImageElement, object?: HTMLImageElement | null, order = 0) {
    // Where many objects stand side by side, such as in the menu, a lamp only comes on by the stylesheet, while its object is pointed at
    if (lamp.closest("[data-lit-when-pointed-at]")) return
    const pictures = object ? [object, lamp] : [lamp]
    const light = () => {
        if (pictures.every((picture) => picture.complete && picture.naturalWidth > 0)) lamp.dataset.lit = ""
    }
    for (const picture of pictures) picture.addEventListener("load", light)
    // So the lamps of one screen never come on together
    lamp.style.animationDelay = `${(order % 5) * 1.1}s`
    light()

    const place = lamp.closest<HTMLElement>("a, [data-toy], .pg-object")
    if (!place) return
    // A fire never goes out, so it only settles down again
    const rest = lamp.dataset.burns === "flickers" ? 0.9 : 0
    let leaving: Animation | undefined
    place.addEventListener("pointerenter", () => {
        if (lamp.dataset.lit === undefined) return
        const now = getComputedStyle(lamp).opacity
        leaving?.cancel()
        lamp.dataset.held = ""
        lamp.animate([{ opacity: now }, { opacity: 1 }], { duration: 260, easing: comesOn })
    })
    place.addEventListener("pointerleave", () => {
        if (lamp.dataset.held === undefined) return
        leaving = lamp.animate([{ opacity: getComputedStyle(lamp).opacity }, { opacity: rest }], { duration: 800, easing: "ease-in-out" })
        // From there, it goes on in its own rhythm. One that went dark stays so for a while first
        leaving.finished.then(
            () => {
                lamp.style.animationDelay = rest ? "0s" : "4s"
                delete lamp.dataset.held
            },
            () => {},
        )
    })
}
