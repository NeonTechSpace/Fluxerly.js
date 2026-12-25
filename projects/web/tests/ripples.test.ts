import assert from "node:assert/strict"
import test from "node:test"
import { lasts, rippleRows, rippleSpan, rippleTexels, writeRipple } from "../src/scene/ripples.ts"

const rows = new Float32Array(rippleRows * rippleTexels * 2)
const size = new Float32Array(3)
const push = { builds: 0.5, speed: 3 }
const at = (row: number, distance: number) => rows[(row * rippleTexels + Math.round((distance / rippleSpan) * (rippleTexels - 1))) * 2]!

test("the water builds up in the middle, then runs out as one round wave", () => {
    writeRipple(rows, 0, 0.4, push, size)
    assert.ok(at(0, 0) > 0.3, `The middle should build up, it stands at ${at(0, 0)}`)
    let last = 0
    for (const age of [0.9, 1.5, 2.2]) {
        writeRipple(rows, 0, age, push, size)
        const heights = Array.from({ length: rippleTexels }, (_, texel) => rows[texel * 2]!)
        // The first ring is the one furthest out that still stands high
        const crest = heights.findLastIndex((height) => height > 0.12)
        assert.ok(crest > last, `The first ring should have run further out by ${age} s, it is at ${crest} after ${last}`)
        last = crest
    }
})

test("a wave stays strong until it has run out, and leaves calm water behind", () => {
    const strongest = (age: number) => {
        writeRipple(rows, 0, age, push, size)
        return Math.max(size[1]!, size[2]!)
    }
    const early = strongest(1.2)
    for (const age of [2, 3, 4]) assert.ok(strongest(age) > early * 0.7, `The wave should not fade on its way, at ${age} s it is ${strongest(age)} high`)
    writeRipple(rows, 0, 0, push, size)
    assert.equal(size[1], 0)
    writeRipple(rows, 0, lasts(push), push, size)
    assert.ok(rows.every(Number.isFinite), "A row holds a broken number")
    assert.ok(Math.max(size[1]!, size[2]!) < early * 0.3, `The last ring should be on its way out, it is ${Math.max(size[1]!, size[2]!)} high`)
})
