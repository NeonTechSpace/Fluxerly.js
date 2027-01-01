import assert from "node:assert/strict"
import { existsSync, readdirSync } from "node:fs"
import { test } from "node:test"
import { lampOf, lightSrc, type IconName } from "../src/lib/art.ts"

// A page lays a light over every object in lampOf without asking whether its picture exists
test("every object with a lamp has its light, and no light lies there unused", () => {
    const folder = new URL("../public/art/lights/", import.meta.url)
    const files = existsSync(folder) ? readdirSync(folder).map((file) => `/art/lights/${file}`) : []
    const named = Object.keys(lampOf) as IconName[]
    assert.deepEqual(files.sort(), named.map(lightSrc).sort())
})
