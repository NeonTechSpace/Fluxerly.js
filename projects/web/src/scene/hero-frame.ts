// Still mode: renders the hero world once at rest, keeps that frame as a 2D image and releases
// WebGL right away. Nothing keeps running: no ticker, no WebGL context. A resize paints a new frame.

import { createWorld, restPose } from "./world"
import { currentFrameKey, hideFrame, showFrame, stillFrame } from "./still-frame"

export interface HeroFrame {
    dispose(): void
}

// Wait for a resize to settle before painting again
const settleDelay = 250

export function freezeHeroScene(hero: HTMLElement): HeroFrame | null {
    const frame = stillFrame(hero)
    if (!frame) return null

    let disposed = false
    let painting = false
    let again = false
    let deferredPaint = false
    let timer = 0
    let inView = hero.getBoundingClientRect().bottom > -64
    let lastKey = currentFrameKey(hero)

    const reveal = () => {
        showFrame(frame, false)
        hero.dataset.scene = "frame"
    }

    const paint = async () => {
        if (disposed) return
        if (!inView) {
            deferredPaint = true
            return
        }
        deferredPaint = false
        if (painting) {
            again = true
            return
        }
        if (frame.dataset.key === currentFrameKey(hero)) {
            reveal()
            return
        }
        const world = createWorld(hero, { still: true })
        if (!world) {
            // No WebGL: the CSS sky is the frame
            return
        }
        painting = true
        try {
            await world.load()
            if (!disposed && world.relayout()) {
                world.render(restPose)
                world.capture(frame)
                reveal()
            }
        } catch {
            // The CSS sky stays
        } finally {
            world.release()
            painting = false
        }
        if (again) {
            again = false
            void paint()
        }
    }

    const viewObserver =
        typeof IntersectionObserver !== "undefined"
            ? new IntersectionObserver(
                  (entries) => {
                      inView = entries[entries.length - 1]!.isIntersecting
                      if (inView && deferredPaint && !disposed) {
                          deferredPaint = false
                          window.clearTimeout(timer)
                          void paint()
                      }
                  },
                  { rootMargin: "64px 0px" },
              )
            : null
    viewObserver?.observe(hero)

    const observer = new ResizeObserver(() => {
        const key = currentFrameKey(hero)
        if (key === lastKey) return
        lastKey = key
        // A stretched frame would misplace the reflection, so the CSS sky covers until the new one is ready
        if (frame.dataset.key !== key) {
            hideFrame(frame)
            if (hero.dataset.scene === "frame") delete hero.dataset.scene
        }
        window.clearTimeout(timer)
        // Defer spinning up a temporary WebGL2 context while the hero is scrolled off screen
        if (!inView) {
            deferredPaint = true
            return
        }
        timer = window.setTimeout(() => {
            void paint()
        }, settleDelay)
    })
    const stage = hero.querySelector<HTMLElement>("[data-stage-pin]") ?? hero
    observer.observe(stage)
    void paint()

    return {
        dispose() {
            disposed = true
            window.clearTimeout(timer)
            observer.disconnect()
            viewObserver?.disconnect()
        },
    }
}
