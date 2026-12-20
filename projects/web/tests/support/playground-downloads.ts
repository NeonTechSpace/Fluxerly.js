import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const webRoot = resolve(import.meta.dirname, "../..")

// Share the installed SDK across isolated project folders. One Node process keeps imports cheap across both languages
export function runDownloads(projects: Map<string, Record<string, string>>, expectedFailures = 0) {
    const root = mkdtempSync(join(tmpdir(), "fluxerly-guide-downloads-"))
    try {
        mkdirSync(join(root, "node_modules/@neontechspace"), { recursive: true })
        symlinkSync(resolve(webRoot, "../sdk"), join(root, "node_modules/@neontechspace/fluxerly"), "junction")
        symlinkSync(resolve(webRoot, "../sdk/node_modules/effect"), join(root, "node_modules/effect"), "junction")
        for (const [name, files] of projects) {
            const folder = join(root, name)
            mkdirSync(folder)
            for (const [file, contents] of Object.entries(files)) writeFileSync(join(folder, file), contents)
        }
        const { NODE_TEST_CONTEXT: _context, FLUXER_BOT_TOKEN: _token, ...env } = process.env
        const result = spawnSync(process.execPath, [
            "--import", new URL("../../../scripts/no-fluxer-network.mjs", import.meta.url).href,
            "--test", "--test-isolation=none", "--test-timeout=30000", "--test-force-exit", "--test-reporter=tap",
        ], { cwd: root, env, encoding: "utf8", timeout: 60_000 })
        if (result.error) throw result.error
        const output = result.stdout + result.stderr
        assert.equal(result.status, expectedFailures ? 1 : 0, output)
        assert.ok(Number(/^# tests (\d+)/m.exec(output)?.[1]) >= projects.size, output)
        assert.equal(Number(/^# fail (\d+)/m.exec(output)?.[1]), expectedFailures, output)
    } finally {
        rmSync(root, { force: true, recursive: true })
    }
}
