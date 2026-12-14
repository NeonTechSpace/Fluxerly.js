import assert from "node:assert/strict"
import { test } from "node:test"
import { createCompanions, type CompanionLoader } from "../src/scene/companions.ts"
import type { HeroLayout } from "../src/scene/layout.ts"

test("companions defer GPU texture uploads while the hero is gliding and clean up listeners on dispose", async () => {
    const query = { matches: false, addEventListener: () => {}, removeEventListener: () => {} }
    const listeners = new Map<string, Set<() => void>>()
    const rafQueue: Array<() => void> = []
    let nextRafId = 1
    const globals = globalThis as {
        window?: unknown
        document?: unknown
        requestAnimationFrame?: (cb: () => void) => number
        cancelAnimationFrame?: (id: number) => void
    }
    const previousWindow = globals.window
    const previousDocument = globals.document
    const previousRaf = globals.requestAnimationFrame
    const previousCancelRaf = globals.cancelAnimationFrame
    const dataset: Record<string, string> = { heroGliding: "down" }
    globals.document = { documentElement: { dataset } }
    globals.requestAnimationFrame = (cb: () => void) => {
        rafQueue.push(cb)
        return nextRafId++
    }
    globals.cancelAnimationFrame = () => {}
    globals.window = {
        matchMedia: () => query,
        addEventListener: (type: string, fn: () => void) => {
            let bucket = listeners.get(type)
            if (!bucket) {
                bucket = new Set()
                listeners.set(type, bucket)
            }
            bucket.add(fn)
        },
        removeEventListener: (type: string, fn: () => void) => {
            listeners.get(type)?.delete(fn)
        },
    }
    try {
        let initialized = 0
        const loader: CompanionLoader = {
            load: async () => ({ width: 320, height: 320, dispose() {} }),
        }
        const companions = createCompanions({ far: 1, mid: 1, near: 1 })
        await companions.load(loader, 1440, 1)
        const partsPromise = companions.loadParts(loader, () => {
            initialized++
        })
        await new Promise<void>((resolve) => setImmediate(resolve))
        assert.equal(rafQueue.length, 0, "queued uploads must not spin animation frames during a glide")
        assert.equal(initialized, 0, "uploads must wait while heroGliding is active")

        delete dataset.heroGliding
        for (const fn of listeners.get("fluxerly:hero-glide") ?? []) fn()
        for (let step = 0; step < 64 && rafQueue.length > 0; step++) {
            rafQueue.shift()!()
            await Promise.resolve()
        }
        await partsPromise
        assert.ok(initialized > 0, "uploads must flush once the hero glide ends")

        companions.dispose()
        assert.equal(listeners.get("fluxerly:hero-glide")?.size ?? 0, 0, "dispose must remove glide listener")
    } finally {
        globals.window = previousWindow
        globals.document = previousDocument
        globals.requestAnimationFrame = previousRaf
        globals.cancelAnimationFrame = previousCancelRaf
    }
})

test("companions skip downloading icons that do not fit the initial layout and load them lazily when resize opens room", async () => {
    const query = { matches: false, addEventListener: () => {}, removeEventListener: () => {} }
    const globals = globalThis as {
        window?: unknown
        requestAnimationFrame?: (cb: () => void) => number
        cancelAnimationFrame?: (id: number) => void
    }
    const previousWindow = globals.window
    const previousRaf = globals.requestAnimationFrame
    const previousCancelRaf = globals.cancelAnimationFrame
    globals.window = { matchMedia: () => query }
    globals.requestAnimationFrame = (cb: () => void) => {
        queueMicrotask(cb)
        return 1
    }
    globals.cancelAnimationFrame = () => {}

    try {
        const loadedUrls: string[] = []
        let uploads = 0
        const loader: CompanionLoader = {
            load: async (url) => {
                loadedUrls.push(url)
                return {
                    width: 320,
                    height: 320,
                    upload() {
                        uploads++
                    },
                    dispose() {},
                }
            },
        }
        // Tight wide layout where messages-plane (gap > 0.27h) and commands-key (title.top > 0.19h + 12) do not fit
        const tightLayout: HeroLayout = {
            width: 1000,
            height: 800,
            horizon: 500,
            conductor: { left: 660, top: 120, width: 220, height: 315 },
            waterLine: 520,
            text: { left: 40, top: 100, right: 560, bottom: 420 },
            title: { left: 40, top: 100, right: 540, bottom: 170 },
            stacked: false,
            centeredConductor: false,
        }
        const companions = createCompanions({ far: 1, mid: 1, near: 1 })
        const initial = await companions.load(loader, tightLayout.height, 1, undefined, tightLayout)
        assert.ok(initial.length < companions.count, "unfit companions should be skipped during initial load")
        assert.equal(
            loadedUrls.some((url) => url.includes("messages-plane")),
            false,
            "messages-plane should not be fetched when gap is too narrow",
        )
        assert.equal(
            loadedUrls.some((url) => url.includes("commands-key")),
            false,
            "commands-key should not be fetched when title sits too high",
        )

        // Widening opens room for all 7 companions, triggering lazy fetch + GPU upload for the skipped icons
        const roomyLayout: HeroLayout = {
            width: 1920,
            height: 1080,
            horizon: 734,
            conductor: { left: 1250, top: 160, width: 320, height: 460 },
            waterLine: 750,
            text: { left: 60, top: 360, right: 700, bottom: 680 },
            title: { left: 60, top: 360, right: 560, bottom: 440 },
            stacked: false,
            centeredConductor: false,
        }
        companions.place(roomyLayout, 1350, 16, 1)
        await new Promise<void>((resolve) => setTimeout(resolve, 10))
        assert.equal(
            loadedUrls.some((url) => url.includes("messages-plane")),
            true,
            "messages-plane should load lazily once resize opens room",
        )
        assert.equal(
            loadedUrls.some((url) => url.includes("commands-key")),
            true,
            "commands-key should load lazily once resize opens room",
        )
        assert.ok(uploads > 0, "lazy-loaded companions should upload to GPU")
        companions.dispose()
    } finally {
        globals.window = previousWindow
        globals.requestAnimationFrame = previousRaf
        globals.cancelAnimationFrame = previousCancelRaf
    }
})
