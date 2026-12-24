// The docs' map answers a pointer: the object of the directory and of each place turns into the object of the page pointed at or
// reached with the keyboard, and back once the reader leaves the list. The next picture is asked for when a row is first pointed at
import { animate } from "motion/mini"

const settle = [0.22, 1.28, 0.36, 1] as const

export function mount(map: HTMLElement) {
    const ended = new AbortController()
    const { signal } = ended
    const undo: (() => void)[] = []

    for (const place of map.querySelectorAll<HTMLElement>("[data-turns]")) {
        const object = place.querySelector<HTMLElement>("[data-turned]")
        const own = object?.querySelector("picture")
        const rows = [...place.querySelectorAll<HTMLElement>("[data-shows]")]
        if (!object || !own || !rows.length) continue
        const home = object.dataset.painted!
        let showing = home
        let front: HTMLElement = own
        let turn = 0

        const pictureOf = (name: string) => {
            const picture = own.cloneNode(true) as HTMLElement
            picture.querySelector("source")!.removeAttribute("sizes")
            picture.querySelector("source")!.srcset = `/art/icons/${name}-640.avif`
            const image = picture.querySelector("img")!
            image.src = `/art/icons/${name}-640.webp`
            image.loading = "eager"
            return { picture, image }
        }

        const show = async (name: string) => {
            if (name === showing) return
            showing = name
            const mine = ++turn
            let next: HTMLElement = own
            if (name !== home) {
                const made = pictureOf(name)
                next = made.picture
                // A picture still on its way is waited for, so the place is never empty
                await made.image.decode().catch(() => {})
                if (mine !== turn || signal.aborted) return
                object.append(next)
            }
            const last = front
            front = next
            for (const picture of [last, next]) for (const running of picture.getAnimations()) running.cancel()
            void animate(last, { opacity: [1, 0], transform: ["none", "translateX(-26px) rotate(-7deg) scale(0.9)"] }, { duration: 0.16, ease: "easeIn" }).then(() => {
                if (last !== own && last !== front) last.remove()
            })
            animate(next, { opacity: [0, 1], transform: ["translateX(34px) rotate(9deg) scale(0.88)", "none"] }, { duration: 0.28, ease: settle })
        }

        for (const row of rows) {
            row.addEventListener("pointerenter", () => void show(row.dataset.shows!), { signal })
            row.addEventListener("focusin", () => void show(row.dataset.shows!), { signal })
        }
        place.addEventListener("pointerleave", () => void show(home), { signal })
        place.addEventListener(
            "focusout",
            (event) => {
                if (!place.contains(event.relatedTarget as Node | null)) void show(home)
            },
            { signal },
        )
        undo.push(() => {
            turn++
            for (const picture of object.querySelectorAll("picture")) {
                for (const running of picture.getAnimations()) running.cancel()
                if (picture !== own) picture.remove()
                else picture.removeAttribute("style")
            }
        })
    }

    return () => {
        ended.abort()
        for (const end of undo) end()
    }
}
