import assert from "node:assert/strict"
import { readdir } from "node:fs/promises"
import { test } from "node:test"
import { lampOf, lightSrc, type IconName } from "../src/lib/art.ts"
import { lamps } from "../scripts/icon-lights.mjs"

// A page lays a light over every object in lampOf without asking whether its picture exists
test("every object with a lamp has its light, and no light lies there unused", async () => {
    const files = (await readdir(new URL("../public/art/lights/", import.meta.url))).map((file) => `/art/lights/${file}`)
    const named = Object.keys(lampOf) as IconName[]
    assert.deepEqual(files.sort(), named.map(lightSrc).sort())
    assert.deepEqual(Object.keys(lamps).sort(), [...named].sort())
})
