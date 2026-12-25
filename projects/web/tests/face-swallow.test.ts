import assert from "node:assert/strict"
import { test } from "node:test"
import { faceDustCount, fillFaceDust, fillSwallow, swallowCalm } from "../src/scene/face-shader.ts"

// A message reaching the conductor is swallowed by its black hole. The shader reads what falls in from a list it leaves at the first
// hidden entry, and between two messages nothing of the moment may be left over
const at = (age: number, time = 20) => {
    const path = new Float32Array(faceDustCount * 4)
    const meta = new Float32Array(faceDustCount * 4)
    const answer = new Float32Array(4)
    fillFaceDust(time, age, path, meta)
    fillSwallow(age, answer)
    const sizes = Array.from({ length: faceDustCount }, (_, i) => meta[i * 4 + 3]!)
    return { shown: sizes.filter((size) => size > 0).length, sizes, path, meta, flare: answer[0]!, light: answer[2]!, swell: answer[3]! }
}
const ages = Array.from({ length: 200 }, (_, i) => i * 0.02)

test("the black hole is quiet before a message and calm again after it", () => {
    const quiet = at(-1).shown
    for (const age of [-1e9, -1, 0, swallowCalm, swallowCalm + 1, 1e9]) {
        const { shown, flare, light, swell } = at(age)
        assert.deepEqual([shown, flare, light, swell], [quiet, 0, 0, 0], `at ${age} s`)
    }
})

test("everything shown comes before the first hidden entry", () => {
    for (const age of ages) {
        const { sizes, shown } = at(age)
        assert.ok(sizes.slice(0, shown).every((size) => size > 0), `at ${age.toFixed(2)} s`)
    }
})

test("the disk flares only once the message has all but reached the void, and nothing jumps", () => {
    const quiet = at(-1).shown
    const flares = ages.map((age) => at(age).flare)
    const brightest = flares.indexOf(Math.max(...flares))
    assert.ok(flares[brightest]! > 0.8)
    const lit = flares.findIndex((flare) => flare > 0)
    const { path } = at(ages[lit]!)
    // The head of the message, inside or beside the void's edge, 82 from its center
    const apart = Math.hypot(path[quiet * 4]! - 1050, path[quiet * 4 + 1]! - 1466.5)
    assert.ok(apart < 82 * 1.5, `the message is still ${apart.toFixed(0)} away as the disk flares`)
    // Falling away, a fiftieth of a second never takes more than a tenth of the light
    for (let i = brightest + 1; i < flares.length; i++) assert.ok(flares[i - 1]! - flares[i]! < 0.1 && flares[i]! <= flares[i - 1]!)
})
