import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { test } from "node:test"
import { starterSettings, starterTemplates } from "../../sdk/src/internal/starter-data.ts"
import {
    completeBotId,
    completeBotPresets,
    loadCompleteBotPreset,
    loadCompleteBotTest,
} from "../src/islands/playground-presets.ts"
import { createStarterProject } from "../src/lib/playground-export.ts"
import { createNodeTestRunner } from "../src/playground-runtime/shims/node-test-assert.ts"
import { runDownloads } from "./support/playground-downloads.ts"

const readExample = (path: string) => readFile(new URL(`../../sdk/examples/${path}`, import.meta.url), "utf8")

test("the Playground waits for shutdown and keeps the original test failure when cleanup also fails", async () => {
    for (const failure of [undefined, new Error("assertion failed")]) {
        const order: string[] = []
        const cleanupError = new Error("shutdown failed")
        const runner = createNodeTestRunner((level) => order.push(level))
        await runner.module.test("example", (t) => {
            t.after(async () => {
                await Promise.resolve()
                order.push("cleanup")
                throw cleanupError
            })
            if (failure) throw failure
        })
        await assert.rejects(runner.runAll(), (error) => error === (failure ?? cleanupError))
        assert.deepEqual(order, ["cleanup", "error"])
    }
})

test("downloaded replay tests shut the bot down even when a reply is missing", () => {
    const { files, scope } = createStarterProject({
        mode: "default",
        filename: "bot.js",
        code: "export let closed = 0\nexport const bot = { teardown() { closed += 1 } }",
        scenario: [{ persona: "member", content: "!ping", replies: [{ content: "Pong!" }] }],
    })
    assert.equal(scope, "behavior")
    files["bot.test.js"] += `
import { closed } from "./bot.js"
test("shutdown completed", () => assert.equal(closed, 1))
`
    runDownloads(new Map([["replay", files]]), 1)
})

test("complete bot downloads run their shipped tests offline and keep edits that break ticket privacy", async () => {
    const downloads = new Map<string, Record<string, string>>()
    const edited = new Map<string, Record<string, string>>()
    for (const { id: example } of completeBotPresets) {
        for (const template of starterTemplates) {
            const id = completeBotId(example, template)
            const preset = await loadCompleteBotPreset(id, readExample)
            const options = {
                ...preset,
                sdkVersion: "1011.0.0-nightly.20261201.1",
                exampleTest: await loadCompleteBotTest(id, readExample),
            }
            const { files, scope } = createStarterProject(options)
            assert.equal(scope, "behavior", id)
            assert.equal(files[preset.filename]!.trim(), preset.code.trim(), id)
            assert.equal(files[".env"], undefined)
            const required = files[".env.example"]!.split("\n").filter((line) => line && !line.startsWith("#"))
            assert.deepEqual(required, starterSettings[example].required.map((name) => `${name}=`))
            const { dependencies, scripts } = JSON.parse(files["package.json"]!)
            assert.equal(dependencies["@neontechspace/fluxerly"], options.sdkVersion)
            assert.equal(Boolean(dependencies.effect), template === "effect")
            assert.equal(Boolean(scripts.check), template !== "js")
            assert.ok(scripts.test && scripts.simulate && scripts.playground)
            downloads.set(id, files)
            if (example !== "tickets") continue

            // A recorded step needs its own seeded world and must not replace the authored privacy checks
            const scenario = [{ persona: "member", content: "hello", replies: [] }]
            const code = preset.code.replace(/\bdeny\s*:/, "allow:")
            assert.notEqual(code, preset.code)
            const broken = createStarterProject({ ...options, code, scenario })
            assert.equal(broken.files[preset.filename]!.trim(), code.trim())
            assert.ok(broken.files[template === "js" ? "replay.test.js" : "replay.test.ts"])
            edited.set(id, broken.files)
            downloads.set(id, createStarterProject({ ...options, scenario }).files)
        }
    }
    runDownloads(downloads)
    runDownloads(edited, edited.size)
})

test("unsupported scripts and startup checks stay distinct from tested behavior", () => {
    const mode = "default"
    const script = createStarterProject({ mode, code: 'console.log("hello")' })
    assert.equal(script.scope, "none")
    assert.equal(JSON.parse(script.files["package.json"]!).scripts.test, undefined)
    const launcher = createStarterProject({
        mode,
        code: `import { runBot, defineBot } from "@neontechspace/fluxerly"
export const bot = defineBot({})
await runBot({ ...bot, token: process.env.FLUXER_BOT_TOKEN })`,
    })
    assert.equal(launcher.scope, "none")
    assert.equal(launcher.files["bot.test.ts"], undefined)
    const startup = createStarterProject({ mode, code: "export default { commands: {} }" })
    assert.equal(startup.scope, "startup")
    const provided = createStarterProject({ mode, code: 'import { test } from "node:test"\ntest("ok", () => {})' })
    assert.equal(provided.scope, "provided")
    assert.equal(JSON.parse(provided.files["package.json"]!).scripts.start, undefined)
    const secret = 'const token = "example-test-value"'
    assert.throws(() => createStarterProject({ mode, code: secret }))
    assert.throws(() => createStarterProject({ mode, code: "export default {}", scenario: [
        { persona: "member", content: secret, replies: [] },
    ] }))
})
