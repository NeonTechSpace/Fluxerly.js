import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { changedFiles, changedGroups, commandOf, selectedSteps, stepResources } from "../../scripts/check.mjs"
import { checkDocument } from "../../scripts/docs-links.mjs"
import { scanEmDashes } from "../../scripts/em-dashes.mjs"
import {
    checkNetworkIsolation,
    scanSource,
    selfTest as networkIsolationSelfTest,
} from "../../scripts/network-isolation.mjs"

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
    const processStep = {
        name: "sdk process tests",
        group: "sdk",
        folder: "sdk",
        script: "test:processes",
        alone: true,
    }

    for (const total of [1, 2, 4, 8, 9]) {
        const res = stepResources(unitStep, total, {})
        assert.deepEqual(res, { need: total, exclusive: true, env: {} }, `total=${total}`)
    }

    for (const total of [10, 11, 12, 13, 14, 16, 20, 32]) {
        const unit = stepResources(unitStep, total, {})
        const proc = stepResources(processStep, total, {})
        assert.equal(unit.exclusive, false, `total=${total}`)
        assert.equal(proc.exclusive, false, `total=${total}`)
        assert.ok(
            unit.need + proc.need > total,
            `unit (${unit.need}) + proc (${proc.need}) must exceed total (${total})`,
        )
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
        "projects/knip.jsonc",
    ]) {
        assert.deepEqual(changedGroups([file]).sort(), allGroups, file)
    }
    assert.deepEqual(changedGroups(["projects/sdk/src/index.ts"]), ["sdk"])
    assert.deepEqual(changedGroups(["projects/web/src/pages/index.astro"]), ["web"])
    assert.deepEqual(changedGroups(["projects/release/upstream.js"]), ["release"])
    assert.deepEqual(changedGroups(["docs/REPOSITORY.md"]), ["contributions"])
    assert.deepEqual(changedGroups(["skills/fluxerly/SKILL.md"]), ["contributions"])
    assert.deepEqual(changedGroups(["projects/scripts/sync-agent-docs.mjs"]).sort(), ["contributions", "sdk", "web"])
    assert.deepEqual(changedGroups(["projects/scripts/sync-agent-docs.d.mts"]).sort(), ["contributions", "sdk", "web"])
    assert.deepEqual(changedGroups(["projects/sdk/agents/SKILL.md"]).sort(), ["contributions", "sdk", "web"])
    assert.deepEqual(changedGroups(["projects/.changeset/note.md"]).sort(), ["contributions", "release"])
    assert.deepEqual(changedGroups([]), [])

    // Skills and agent-doc sync script edits must run the sync drift check via the contributions group
    for (const file of [
        "skills/fluxerly/SKILL.md",
        "projects/scripts/sync-agent-docs.mjs",
        "projects/sdk/agents/SKILL.md",
    ]) {
        const selected = selectedSteps(changedGroups([file]))
        const syncStep = selected.find((step) => step.name === "agent docs sync")
        assert.ok(syncStep, `${file} must schedule the agent docs sync drift check`)
        assert.equal(commandOf(syncStep), "node scripts/sync-agent-docs.mjs --check")
    }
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

    assert.deepEqual(changedFiles(repo).sort(), ["docs-untracked.md", "projects/sdk/src/a.ts", "projects/web/src/b.ts"])
})

test("network-isolation catches unauthorized fetch, WebSocket and Node network imports outside the transport seam", (t) => {
    assert.deepEqual(networkIsolationSelfTest(), [])

    // Direct violations outside internal/transport/
    for (const [label, code, pattern] of [
        ["bare fetch()", 'export function call() { return fetch("https://example.invalid") }', /global fetch\(\)/],
        [
            "globalThis.fetch()",
            'export function call() { return globalThis.fetch("https://example.invalid") }',
            /globalThis\.fetch/,
        ],
        [
            "new WebSocket()",
            'export function open() { return new WebSocket("wss://example.invalid") }',
            /new WebSocket\(\)/,
        ],
        ['import "node:http"', 'import { request } from "node:http"\nexport const r = request', /"node:http"/],
        ['import "node:https"', 'import https from "node:https"\nexport const h = https', /"node:https"/],
        ['import "node:net"', 'import net from "node:net"\nexport const n = net', /"node:net"/],
        ['import "node:tls"', 'import tls from "node:tls"\nexport const t = tls', /"node:tls"/],
        ['import "ws"', 'import WebSocket from "ws"\nexport const s = new WebSocket("wss://x")', /"ws"/],
        ['dynamic import("node:http")', 'export const load = () => import("node:http")', /"node:http"/],
        ['require("node:tls")', 'export const tls = require("node:tls")', /"node:tls"/],
    ]) {
        const result = scanSource(code, "internal/feature.ts")
        assert.ok(result.violations.length >= 1, `${label} must be flagged`)
        assert.match(result.violations[0], pattern, label)
    }

    // Shadowed local bindings and method names stay allowed
    assert.deepEqual(
        scanSource(
            "export function validate(options: { fetch?: () => void }) { const { fetch } = options; return fetch?.() }",
            "internal/rest/options.ts",
        ).violations,
        [],
    )
    assert.deepEqual(
        scanSource("export const run = (api: { fetch: () => void }) => api.fetch()", "internal/client.ts").violations,
        [],
    )

    // Full directory scan catches unauthorized files and stale transport-seam exemptions
    const root = mkdtempSync(join(realpathSync(tmpdir()), "fluxerly-network-iso-"))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    mkdirSync(join(root, "internal/transport"), { recursive: true })
    writeFileSync(join(root, "internal/transport/http.ts"), "export const http = (u: string) => globalThis.fetch(u)\n")
    writeFileSync(
        join(root, "internal/transport/socket.ts"),
        'import WebSocket from "ws"\nexport const open = (u: string) => new WebSocket(u)\n',
    )
    writeFileSync(join(root, "internal/rogue.ts"), 'export const leak = () => fetch("https://example.invalid")\n')

    const failed = checkNetworkIsolation(root)
    assert.equal(failed.filesCount, 3)
    assert.equal(failed.problems.length, 1)
    assert.match(failed.problems[0], /internal\/rogue\.ts:1.*global fetch\(\)/)

    // Removing the rogue file passes cleanly
    rmSync(join(root, "internal/rogue.ts"))
    assert.deepEqual(checkNetworkIsolation(root).problems, [])

    // Stale exemption fails closed if the transport seam stops using its capability
    writeFileSync(join(root, "internal/transport/http.ts"), "export const http = () => undefined\n")
    const stale = checkNetworkIsolation(root)
    assert.equal(stale.problems.length, 1)
    assert.match(stale.problems[0], /no longer uses global:fetch/)
})

test("docs-links rejects relative links and bare fragments while allowing external URLs", () => {
    const docs = new Map([["docs/GUIDE.md", "# Guide\n\n## Setup\n"]])
    const hasPath = (p) => docs.has(p)
    const readDoc = (p) => docs.get(p)

    assert.deepEqual(
        checkDocument(
            "projects/sdk/agents/SKILL.md",
            [
                "[Task index](https://fluxerly.neontechspace.com/docs/where-do-i.md)",
                "[Mail](mailto:security@example.com)",
                "[Guide](/docs/GUIDE.md#setup)",
            ].join("\n"),
            hasPath,
            readDoc,
        ),
        [],
    )

    const problems = checkDocument(
        "projects/sdk/agents/SKILL.md",
        [
            "[Rel dot](./GUIDE.md)",
            "[Rel parent](../docs/GUIDE.md)",
            "[Bare fragment](#setup)",
            "[Broken](/docs/MISSING.md)",
        ].join("\n"),
        hasPath,
        readDoc,
    )
    assert.equal(problems.length, 4)
    assert.match(problems[0], /relative link \.\/GUIDE\.md/)
    assert.match(problems[1], /relative link \.\.\/docs\/GUIDE\.md/)
    assert.match(problems[2], /relative fragment #setup/)
    assert.match(problems[3], /missing target \/docs\/MISSING\.md/)
})

test("em-dashes scans explicit files and reports exact line and column positions", (t) => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), "fluxerly-emdash-"))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const clean = join(dir, "clean.md")
    const dirty = join(dir, "dirty.md")
    writeFileSync(clean, "No em dashes here\n")
    writeFileSync(dirty, `Line one\nBad ${String.fromCharCode(0x2014)} dash\n`)

    assert.deepEqual(scanEmDashes([clean], dir), { checked: 1, found: [] })
    const result = scanEmDashes([clean, dirty], dir)
    assert.equal(result.checked, 2)
    assert.deepEqual(result.found, ["dirty.md:2:5"])
})
