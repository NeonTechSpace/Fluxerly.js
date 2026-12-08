import assert from "node:assert/strict"
import { test } from "node:test"
import { playgroundPresets } from "../src/islands/playground-presets.ts"
import type { TsCompletionDetails, TsCompletionItem, TsDiagnostic, TsQuickInfo } from "../src/playground-ts/protocol.ts"
import { startTsWorkerVm } from "./support/playground-ts-harness.ts"

test("static TypeScript 6.0 Web Worker provides member autocomplete, hover docs, import completions and red squiggles", async () => {
    const first = playgroundPresets[0]!
    const harness = await startTsWorkerVm(first.filename, first.code)

    let seq = 1
    let version = 2

    // 1. Real type-aware member completions: builders.embed(). -> title, description, color, field, build
    const embedCode = `import { builders, defineBot } from "@neontechspace/fluxerly"
export default defineBot({
    commands: {
        prefix: "!",
        commands: {
            ping: {
                execute: ({ client, reply }) => {
                    builders.embed().
                    return reply("ok")
                }
            }
        }
    }
})`
    harness.send({ type: "update", fileName: "bot.ts", code: embedCode, version: version++ })
    const embedDotOffset = embedCode.indexOf("builders.embed().") + "builders.embed().".length
    const embedCompleteId = seq++
    const tCompleteStart = performance.now()
    harness.send({
        type: "complete",
        id: embedCompleteId,
        fileName: "bot.ts",
        offset: embedDotOffset,
        triggerCharacter: ".",
        explicit: false,
    })
    const embedRes = await harness.next<{ type: "completeResult"; id: number; items: TsCompletionItem[] }>(
        (msg) => msg.type === "completeResult" && msg.id === embedCompleteId,
    )
    const hotCompleteMs = Math.round(performance.now() - tCompleteStart)
    const embedLabels = new Set(embedRes.items.map((item) => item.label))
    for (const expected of ["title", "description", "color", "field", "footer", "build"]) {
        assert.ok(embedLabels.has(expected), `Expected builders.embed(). to suggest "${expected}"`)
    }
    assert.ok(hotCompleteMs < 500, `Expected hot member completion < 500ms, got ${hotCompleteMs}ms`)

    // 2. Real type-aware client.* member completions and lazy JSDoc completion details
    const clientCode = embedCode.replace("builders.embed().", "client.")
    harness.send({ type: "update", fileName: "bot.ts", code: clientCode, version: version++ })
    const clientDotOffset = clientCode.indexOf("client.") + "client.".length
    const clientCompleteId = seq++
    harness.send({
        type: "complete",
        id: clientCompleteId,
        fileName: "bot.ts",
        offset: clientDotOffset,
        triggerCharacter: ".",
        explicit: false,
    })
    const clientRes = await harness.next<{ type: "completeResult"; id: number; items: TsCompletionItem[] }>(
        (msg) => msg.type === "completeResult" && msg.id === clientCompleteId,
    )
    const clientLabels = new Set(clientRes.items.map((item) => item.label))
    for (const expected of ["messages", "channels", "guilds", "diagnostics", "rest"]) {
        assert.ok(clientLabels.has(expected), `Expected client. to suggest "${expected}"`)
    }

    const detailsId = seq++
    harness.send({
        type: "completionDetails",
        id: detailsId,
        fileName: "bot.ts",
        offset: clientDotOffset,
        name: "diagnostics",
    })
    const detailsRes = await harness.next<{ type: "completionDetailsResult"; id: number; details: TsCompletionDetails | null }>(
        (msg) => msg.type === "completionDetailsResult" && msg.id === detailsId,
    )
    assert.ok(detailsRes.details && detailsRes.details.display.includes("diagnostics"), "Expected completionDetails signature")

    // 3. Real hover quickInfo returns Fluxerly signature and JSDoc
    const hoverOffset = first.code.indexOf("defineBot(") + 2
    harness.send({ type: "update", fileName: first.filename, code: first.code, version: version++ })
    const hoverId = seq++
    harness.send({ type: "hover", id: hoverId, fileName: first.filename, offset: hoverOffset })
    const hoverRes = await harness.next<{ type: "hoverResult"; id: number; info: TsQuickInfo | null }>(
        (msg) => msg.type === "hoverResult" && msg.id === hoverId,
    )
    assert.ok(hoverRes.info && hoverRes.info.display.includes("defineBot"), "Expected hover quickInfo for defineBot")

    // 4. Real import specifier completions list only sandbox-supported modules
    const importCode = `import { } from "@neontechspace/fluxerly"`
    harness.send({ type: "update", fileName: "bot.ts", code: importCode, version: version++ })
    const importId = seq++
    harness.send({
        type: "complete",
        id: importId,
        fileName: "bot.ts",
        offset: importCode.indexOf('"') + 1,
        triggerCharacter: '"',
        explicit: false,
    })
    const importRes = await harness.next<{ type: "completeResult"; id: number; items: TsCompletionItem[] }>(
        (msg) => msg.type === "completeResult" && msg.id === importId,
    )
    assert.ok(importRes.items.some((item) => item.label === "@neontechspace/fluxerly"))
    assert.ok(importRes.items.some((item) => item.label === "@neontechspace/fluxerly/effect"))
    assert.ok(importRes.items.some((item) => item.label === "effect"))
    for (const mod of ["Console", "Data", "DateTime", "Fiber", "Match", "Option", "Queue", "Ref", "Stream"]) {
        assert.ok(
            importRes.items.some((item) => item.label === `effect/${mod}`),
            `Expected import completion for effect/${mod}`,
        )
    }

    // 5. Real red squiggles catch type errors on invalid SDK calls and EOF syntax errors, and non-Effect strings like "effective" stay Tier 1
    const badCode = `import { builders, colors, defineBot } from "@neontechspace/fluxerly"
const note = 'from "effective"'
const badColor = colors.parse({ invalid: true })
const badCard = builders.embed().notARealMethod()
export default defineBot({ commands: { prefix: "!", commands: {} } })
export { note, badColor, badCard }
`
    harness.send({ type: "update", fileName: "bot.ts", code: badCode, version: version++ })
    const badDiagId = seq++
    harness.send({ type: "diagnostics", id: badDiagId, fileName: "bot.ts", version: version - 1 })
    const badRes = await harness.next<{ type: "diagnosticsResult"; id: number; diagnostics: TsDiagnostic[] }>(
        (msg) => msg.type === "diagnosticsResult" && msg.id === badDiagId,
    )
    assert.ok(badRes.diagnostics.length >= 2, `Expected >=2 type errors, got: ${JSON.stringify(badRes.diagnostics)}`)
    assert.ok(badRes.diagnostics.some((d) => d.message.includes("notARealMethod")))
    assert.equal(harness.fetchedUrls.length, 0, 'String containing "effective" must not fetch Effect types')

    // Optional-chain completions preserve TypeScript's replacementSpan so accepting ?.hello replaces the preceding dot
    const optCode = `declare const maybe: { hello(): string } | undefined\nmaybe.`
    harness.send({ type: "update", fileName: "bot.ts", code: optCode, version: version++ })
    const optCompleteId = seq++
    harness.send({
        type: "complete",
        id: optCompleteId,
        fileName: "bot.ts",
        offset: optCode.length,
        triggerCharacter: ".",
        explicit: false,
    })
    const optRes = await harness.next<{ type: "completeResult"; id: number; items: TsCompletionItem[] }>(
        (msg) => msg.type === "completeResult" && msg.id === optCompleteId,
    )
    const helloOpt = optRes.items.find((item) => item.label === "hello")
    assert.ok(helloOpt, "Expected optional-chain completion for hello")
    assert.equal(helloOpt.insertText, "?.hello")
    assert.equal(helloOpt.replaceFrom, optCode.length - 1)
    assert.equal(helloOpt.replaceTo, optCode.length)

    // EOF syntax error produces a valid clamped diagnostic without throwing
    const eofCode = `const x =`
    harness.send({ type: "update", fileName: "bot.ts", code: eofCode, version: version++ })
    const eofDiagId = seq++
    harness.send({ type: "diagnostics", id: eofDiagId, fileName: "bot.ts", version: version - 1 })
    const eofRes = await harness.next<{ type: "diagnosticsResult"; id: number; diagnostics: TsDiagnostic[] }>(
        (msg) => msg.type === "diagnosticsResult" && msg.id === eofDiagId,
    )
    assert.ok(eofRes.diagnostics.length >= 1, "Expected EOF syntax diagnostic for `const x =`")
})
