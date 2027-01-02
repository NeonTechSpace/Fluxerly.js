// What others wrote reaches browsers together with its license, and nothing on a page speaks of it
import assert from "node:assert/strict"
import { globSync, readFileSync } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { licensesComment, licensesPath, readLicense } from "../scripts/third-party-licenses.mjs"

const built = globSync("dist/_astro/*.js").map((file) => readFileSync(file, "utf8"))

// Catches: A list that misses a bundled library, the Playground's own scripts, or what is delivered beside them
test("the license file holds the texts of bundled, Playground and standalone libraries", () => {
    const file = readFileSync(join("dist", licensesPath), "utf8")
    for (const name of ["react-dom", "gsap", "@codemirror/view", "@phosphor-icons/react", "motion-dom", "astro", "effect", "neverthrow", "sucrase", "ts-interface-checker", "typescript", "pagefind"])
        assert.match(file, new RegExp(`^${name.replaceAll("/", "\\/")} \\d+\\.`, "m"), name)
    assert.match(file, /Permission is hereby granted, free of charge/)
    assert.match(file, /Apache License\s+Version 2\.0/)
})

// Catches: A minifier or a later step that drops the comments, which GSAP's license forbids
test("scripts with code by others name the license file and keep the authors' own comments", () => {
    assert.ok(built.length > 0, "Build the site first")
    const gsap = built.filter((code) => code.includes("_gsap"))
    assert.ok(gsap.length > 0)
    for (const code of gsap) assert.match(code, /GreenSock\. All rights reserved/)
    for (const file of globSync("dist/playground/{runtime,ts}-*.js")) assert.ok(readFileSync(file, "utf8").startsWith(licensesComment), file)
    assert.ok(built.some((code) => code.startsWith(licensesComment) && code.includes("@license React")))
})

// Catches: A link or mention that brings the file back in front of visitors or into search results
test("no page links to the license file, and search engines skip it", () => {
    const pages = globSync("dist/**/*.html")
    assert.ok(pages.length > 0, "Build the site first")
    assert.deepEqual(pages.filter((file) => /href="[^"]*third-party-licenses/.test(readFileSync(file, "utf8"))), [])
    assert.ok(readFileSync("dist/_headers", "utf8").includes(`${licensesPath}\n  X-Robots-Tag: noindex, nofollow`))
})

// Catches: A new library without a license text that ships unnoticed
test("a library without a license text stops the build", async () => {
    const folder = await mkdtemp(join(tmpdir(), "fluxerly-license-"))
    try {
        await mkdir(join(folder, "bare"))
        await writeFile(join(folder, "bare", "package.json"), JSON.stringify({ name: "bare", version: "1.0.0" }))
        await writeFile(join(folder, "bare", "index.js"), "export {}")
        await assert.rejects(readLicense(join(folder, "bare")), /bare 1\.0\.0 reaches browsers without a license text/)
    } finally {
        await rm(folder, { recursive: true, force: true })
    }
})
