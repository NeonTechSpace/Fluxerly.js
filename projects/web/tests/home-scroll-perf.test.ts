import assert from "node:assert/strict"
import { test } from "node:test"
import { PlaneGeometry, Texture, type TextureLoader } from "three"
import { createCompanions } from "../src/scene/companions.ts"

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
        const loader = {
            loadAsync: async () => new Texture(),
        } as unknown as TextureLoader
        const companions = createCompanions(new PlaneGeometry(), { far: 1, mid: 1, near: 1 }, { far: 1, mid: 2, near: 3 })
        await companions.load(loader, 1440, 1)
        const partsPromise = companions.loadParts(loader, undefined, () => {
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
