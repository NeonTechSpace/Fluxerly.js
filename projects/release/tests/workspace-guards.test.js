import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { changedFiles, changedGroups, stepResources } from "../../scripts/check.mjs"

const guardPath = fileURLToPath(new URL("../../scripts/no-fluxer-network.mjs", import.meta.url))
const guardUrl = pathToFileURL(guardPath).href

test("no-fluxer-network blocks global WebSocket to Fluxer hosts synchronously while preserving WebSocket semantics", () => {
    const blocked = spawnSync(
        process.execPath,
        [
            "--import",
            guardPath,
            "--input-type=module",
            "-e",
            `
            import assert from "node:assert/strict"
            assert.equal(WebSocket.CONNECTING, 0)
            assert.equal(WebSocket.OPEN, 1)
            assert.equal(WebSocket.CLOSING, 2)
            assert.equal(WebSocket.CLOSED, 3)
            assert.equal(WebSocket.name, "WebSocket")
            for (const url of [
                "wss://gateway.fluxer.app/?v=1",
                "ws://api.fluxer.com/gateway",
                "wss://cdn.fluxerusercontent.com/socket",
            ]) {
                assert.throws(() => new WebSocket(url), /Offline tests must not reach Fluxer/)
            }
            console.log("blocked-ok")
            `,
        ],
        { encoding: "utf8", timeout: 10_000, windowsHide: true },
    )
    assert.ifError(blocked.error)
    assert.equal(blocked.status, 1, "Caught Fluxer WebSocket attempts still fail the process")
    assert.match(blocked.stdout, /blocked-ok/)
    assert.match(blocked.stderr, /wss:\/\/gateway\.fluxer\.app\/\?v=1/)

    // Non-Fluxer local WebSocket preserves instanceof WebSocket and passes through cleanly via NODE_OPTIONS
    const allowed = spawnSync(
        process.execPath,
        [
            "--input-type=module",
            "-e",
            `
            import assert from "node:assert/strict"
            import { createServer } from "node:http"
            const server = createServer((_request, response) => {
                response.statusCode = 404
                response.end()
            })
            await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
            const { port } = server.address()
            try {
                const ws = new WebSocket("ws://127.0.0.1:" + port + "/")
                assert.equal(ws instanceof WebSocket, true)
                await new Promise((resolve) => {
                    ws.addEventListener("close", resolve, { once: true })
                    ws.addEventListener("error", () => {}, { once: true })
                })
                console.log("local-ok")
            } finally {
                server.close()
            }
            `,
        ],
        {
            encoding: "utf8",
            timeout: 10_000,
            windowsHide: true,
            env: { ...process.env, NODE_OPTIONS: `--import=${guardUrl}` },
        },
    )
    assert.ifError(allowed.error)
    assert.equal(allowed.status, 0, allowed.stderr)
    assert.match(allowed.stdout, /local-ok/)
})

test("stepResources prevents Vitest suites from overlapping on any CPU budget while leaving build slots free", () => {
    const unitStep = { name: "sdk unit tests", group: "sdk", folder: "sdk", script: "test:unit", alone: true }
    const processStep = { name: "sdk process tests", group: "sdk", folder: "sdk", script: "test:processes", alone: true }

    for (const total of [1, 2, 4, 8, 9]) {
        const res = stepResources(unitStep, total, {})
        assert.deepEqual(res, { need: total, exclusive: true, env: {} }, `total=${total}`)
    }

    for (const total of [10, 11, 12, 13, 14, 16, 20, 32]) {
        const unit = stepResources(unitStep, total, {})
        const proc = stepResources(processStep, total, {})
        assert.equal(unit.exclusive, false, `total=${total}`)
        assert.equal(proc.exclusive, false, `total=${total}`)
        assert.ok(unit.need + proc.need > total, `unit (${unit.need}) + proc (${proc.need}) must exceed total (${total})`)
        assert.ok(total - unit.need >= 3, `total=${total} must leave at least 3 slots alongside Vitest`)
        assert.equal(unit.env.VITEST_MAX_WORKERS, String(unit.need))
    }
    // Specifically check the total === 12 case that previously evaluated to 6 + 6 <= 12
    assert.equal(stepResources(unitStep, 12, {}).need, 7)
})

test("changedGroups marks shared workspace manifests and lint config as affecting every group", () => {
    const allGroups = ["contributions", "release", "sdk", "web"]
    for (const file of [
        "projects/package.json",
        "projects/pnpm-lock.yaml",
        "projects/pnpm-workspace.yaml",
        "projects/.oxlintrc.json",
    ]) {
        assert.deepEqual(changedGroups([file]).sort(), allGroups, file)
    }
    assert.deepEqual(changedGroups(["projects/sdk/src/index.ts"]), ["sdk"])
    assert.deepEqual(changedGroups(["projects/web/src/pages/index.astro"]), ["web"])
    assert.deepEqual(changedGroups(["projects/release/upstream.js"]), ["release"])
    assert.deepEqual(changedGroups(["docs/REPOSITORY.md"]), ["contributions"])
    assert.deepEqual(changedGroups([]), [])
})

test("changedFiles includes committed branch changes since merge-base with main plus uncommitted and untracked files", (t) => {
    const repo = mkdtempSync(join(realpathSync(tmpdir()), "fluxerly-check-changed-"))
    t.after(() => rmSync(repo, { recursive: true, force: true }))
    const git = (...args) => {
        const result = spawnSync("git", args, {
            cwd: repo,
            encoding: "utf8",
            env: {
                ...process.env,
                GIT_AUTHOR_NAME: "Test",
                GIT_AUTHOR_EMAIL: "test@example.invalid",
                GIT_COMMITTER_NAME: "Test",
                GIT_COMMITTER_EMAIL: "test@example.invalid",
            },
        })
        assert.equal(result.status, 0, result.stderr)
        return result.stdout.trim()
    }
    git("init", "-b", "main")
    mkdirSync(join(repo, "projects/sdk/src"), { recursive: true })
    mkdirSync(join(repo, "projects/web/src"), { recursive: true })
    writeFileSync(join(repo, "projects/sdk/src/a.ts"), "export const a = 1\n")
    writeFileSync(join(repo, "projects/web/src/b.ts"), "export const b = 1\n")
    git("add", ".")
    git("commit", "-m", "initial")

    git("checkout", "-b", "feature")
    writeFileSync(join(repo, "projects/sdk/src/a.ts"), "export const a = 2\n")
    git("add", "projects/sdk/src/a.ts")
    git("commit", "-m", "committed sdk change")

    writeFileSync(join(repo, "projects/web/src/b.ts"), "export const b = 2\n")
    writeFileSync(join(repo, "docs-untracked.md"), "untracked\n")

    assert.deepEqual(changedFiles(repo).sort(), [
        "docs-untracked.md",
        "projects/sdk/src/a.ts",
        "projects/web/src/b.ts",
    ])
})
