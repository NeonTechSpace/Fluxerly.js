// Checks the runtimes and commands the guides recommend. Test helpers wait without a deadline by default, so a copied
// test command must bound each test and end the process, or a bot that never settles hangs the run or a CI job
import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { test } from "node:test"

const folder = new URL("../content/guides/", import.meta.url)
const guides = readdirSync(folder)
    .filter((file) => file.endsWith(".md"))
    .map((file) => ({ file, source: readFileSync(new URL(file, folder), "utf8") }))

test("the support table lists the SDK's minimum Node.js version for every LTS line", () => {
    const sdk = JSON.parse(readFileSync(new URL("../../sdk/package.json", import.meta.url), "utf8")) as { engines: { node: string } }
    const minimums = sdk.engines.node.match(/\d+\.\d+\.\d+/g)
    assert.ok(minimums)
    const table = guides.find(({ file }) => file === "support-and-compatibility.md")!.source
    const rows = [...table.matchAll(/^\|\s*(\d+)\b[^|]*\|\s*(\d+\.\d+\.\d+)\s*\|/gm)]
    for (const [, major, minimum] of rows) assert.equal(minimum!.split(".")[0], major)
    assert.deepEqual(rows.map((row) => row[2]).sort(), minimums.sort())
})

/** Each `node --test` command in a guide's fenced blocks and inline code */
function testCommands(source: string): string[] {
    const fences = [...source.matchAll(/^```[^\n]*\n([\s\S]*?)^```$/gm)].map((fence) => fence[1]!)
    const prose = source.replace(/^```[^\n]*\n[\s\S]*?^```$/gm, "")
    const inline = [...prose.matchAll(/`([^`\n]+)`/g)].map((span) => span[1]!)
    return [...fences.flatMap((code) => code.split("\n")), ...inline].flatMap((line) => line.match(/\bnode --test\b.*/g) ?? [])
}

test("every node --test command in the guides has a test timeout and forces the exit", () => {
    const commands = guides.flatMap(({ file, source }) => testCommands(source).map((command) => ({ file, command })))
    assert.ok(commands.length > 0, "No guide shows a node --test command")
    for (const { file, command } of commands) {
        assert.match(command, /--test-timeout=\d+/, `${file}: ${command}`)
        assert.match(command, /--test-force-exit\b/, `${file}: ${command}`)
    }
})
