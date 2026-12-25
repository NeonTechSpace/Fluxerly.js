import assert from "node:assert/strict"
import { mock, test } from "node:test"
import { restWithoutReader } from "../src/lib/page-rest.ts"

const watched = (after: number) => {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 })
    const target = new EventTarget()
    const seen: string[] = []
    const end = restWithoutReader(target, { after, pause: () => seen.push("pause"), resume: (restedFor) => seen.push(`resume ${restedFor}`), now: () => Date.now() })
    return { target, seen, end }
}

test("a page rests only once its reader has been away for the whole time", () => {
    const { target, seen, end } = watched(1000)
    try {
        mock.timers.tick(900)
        target.dispatchEvent(new Event("pointermove"))
        mock.timers.tick(900)
        assert.deepEqual(seen, [])
        mock.timers.tick(100)
        assert.deepEqual(seen, ["pause"])
        mock.timers.tick(5000)
        assert.deepEqual(seen, ["pause"])
        end()
    } finally {
        mock.timers.reset()
    }
})

test("a sign of the reader sets a resting page going again, and it can rest once more", () => {
    const { target, seen, end } = watched(1000)
    try {
        mock.timers.tick(1000)
        mock.timers.tick(4000)
        target.dispatchEvent(new Event("scroll"))
        assert.deepEqual(seen, ["pause", "resume 4000"])
        mock.timers.tick(1000)
        assert.deepEqual(seen, ["pause", "resume 4000", "pause"])
        end()
        assert.equal(seen.at(-1), "resume 0")
        mock.timers.tick(9000)
        assert.equal(seen.length, 4)
    } finally {
        mock.timers.reset()
    }
})
