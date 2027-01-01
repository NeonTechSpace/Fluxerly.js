import assert from "node:assert/strict"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { test } from "node:test"
import { lampOf, lightSrc, lightWidths, litPart, type IconName, type IconPartSet } from "../src/lib/art.ts"

const written = JSON.parse(readFileSync("src/lib/icon-parts.json", "utf8")) as Partial<Record<IconName, IconPartSet>>
const named = Object.keys(lampOf) as IconName[]

// A page lays a light over every object in lampOf without asking whether its picture exists
test("every object with a lamp has its light in every size, and no light lies there unused", () => {
    const files = readdirSync("public/art/icons/lit").map((file) => `/art/icons/lit/${file}`)
    assert.deepEqual(files.sort(), named.flatMap((name) => lightWidths.map((width) => lightSrc(name, width))).sort())
})

// An object that stands in parts only lights up through them, so one without a lit part would stay dark for good
test("an object in parts has its light on at least one of them, in every size its parts have", () => {
    for (const [name, set] of Object.entries(written) as [IconName, IconPartSet][]) {
        const lit = set.pieces.filter((piece) => piece.lit).map((piece) => litPart(piece.src))
        assert.equal(lit.length > 0, name in lampOf, name)
        for (const src of lit)
            for (const file of [src, src.replace(".webp", ".avif"), ...Array.from({ length: set.finest - 1 }, (_, at) => src.replace(".webp", `-${at + 2}x.avif`))]) assert.ok(existsSync(`public${file}`), file)
    }
})
