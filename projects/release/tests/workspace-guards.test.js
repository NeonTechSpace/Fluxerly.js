import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import vm from "node:vm"
import { changedFiles, changedGroups, commandOf, selectedSteps, stepResources } from "../../scripts/check.mjs"
import { goMaxProcsFor, parallelLanes, parsePositiveInt } from "../../scripts/concurrency.mjs"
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

test("stepResources caps GOMAXPROCS for sdk build and compiler steps while honoring caller overrides", () => {
    const sdkSteps = selectedSteps(["sdk"])
    for (const name of ["sdk build", "sdk types", "sdk lint effect", "sdk lint code"]) {
        const step = sdkSteps.find((candidate) => candidate.name === name)
        assert.ok(step, `Expected ${name} in sdk steps`)
        for (const total of [4, 6, 8, 12, 16]) {
            const res = stepResources(step, total, {})
            const expected = Math.max(2, Math.min(total, res.need * 2))
            assert.equal(res.env.GOMAXPROCS, String(expected), `${name} total=${total}`)
            assert.ok(expected <= total, `${name} GOMAXPROCS (${expected}) must not exceed total (${total})`)
        }
        assert.equal(stepResources(step, 12, { GOMAXPROCS: "3" }).env.GOMAXPROCS, undefined, `${name} override`)
        assert.equal(stepResources(step, 2, {}).env.GOMAXPROCS, undefined, `${name} low-core`)
    }
})

/** Strip single-line and block comments while keeping string and template literals intact */
function stripJsComments(source) {
    let out = ""
    let index = 0
    while (index < source.length) {
        const ch = source[index]
        const next = source[index + 1]
        if (ch === "'" || ch === '"' || ch === "`") {
            const quote = ch
            out += ch
            index += 1
            while (index < source.length) {
                const cur = source[index]
                out += cur
                index += 1
                if (cur === "\\" && index < source.length) {
                    out += source[index]
                    index += 1
                } else if (cur === quote) break
            }
            continue
        }
        if (ch === "/" && next === "/") {
            index += 2
            while (index < source.length && source[index] !== "\n") index += 1
            continue
        }
        if (ch === "/" && next === "*") {
            index += 2
            while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) index += 1
            index += 2
            continue
        }
        out += ch
        index += 1
    }
    return out
}

/** Extract a brace-delimited block starting at the first "{" on or after startIndex */
function extractBraceBlock(source, startIndex) {
    const open = source.indexOf("{", startIndex)
    assert.ok(open >= 0, "Expected opening brace")
    let depth = 0
    for (let index = open; index < source.length; index++) {
        const ch = source[index]
        if (ch === "'" || ch === '"' || ch === "`") {
            const quote = ch
            index += 1
            while (index < source.length) {
                if (source[index] === "\\") index += 2
                else if (source[index] === quote) break
                else index += 1
            }
            continue
        }
        if (ch === "{") depth += 1
        else if (ch === "}") {
            depth -= 1
            if (depth === 0) return source.slice(open, index + 1)
        }
    }
    throw new Error("Unterminated brace block")
}

test("typecheck.js and lint-effect.js divide an incoming GOMAXPROCS across parallel lanes", (t) => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), "fluxerly-gomaxprocs-spy-"))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    const spyPath = join(dir, "spawn-spy.mjs")
    writeFileSync(
        spyPath,
        `
        import { EventEmitter } from "node:events"
        import { appendFileSync } from "node:fs"
        import { createRequire, syncBuiltinESMExports } from "node:module"
        const logPath = process.env.FLUXERLY_SPAWN_SPY_LOG
        const cp = createRequire(import.meta.url)("node:child_process")
        cp.spawn = (command, args = [], options = {}) => {
            appendFileSync(
                logPath,
                JSON.stringify({ command, args, gomaxprocs: options?.env?.GOMAXPROCS ?? null }) + "\\n",
            )
            const child = new EventEmitter()
            child.stdout = new EventEmitter()
            child.stderr = new EventEmitter()
            queueMicrotask(() => child.emit("close", 0))
            return child
        }
        syncBuiltinESMExports()
        `,
    )

    const runScript = (scriptRelativePath, extraEnv) => {
        const logPath = join(dir, `log-${Math.random().toString(36).slice(2)}.jsonl`)
        const scriptPath = fileURLToPath(new URL(scriptRelativePath, import.meta.url))
        const result = spawnSync(process.execPath, ["--import", spyPath, scriptPath], {
            encoding: "utf8",
            timeout: 15_000,
            windowsHide: true,
            env: {
                ...process.env,
                FLUXERLY_SPAWN_SPY_LOG: logPath,
                ...extraEnv,
            },
        })
        assert.ifError(result.error)
        assert.equal(result.status, 0, `${scriptRelativePath} failed: ${result.stderr}`)
        return readFileSync(logPath, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line))
    }

    for (const { script, envVar } of [
        { script: "../../sdk/scripts/typecheck.js", envVar: "FLUXERLY_TYPECHECK_CONCURRENCY" },
        { script: "../../sdk/scripts/lint-effect.js", envVar: "FLUXERLY_EFFECT_LINT_CONCURRENCY" },
    ]) {
        const divided = runScript(script, { [envVar]: "2", GOMAXPROCS: "6" })
        assert.equal(divided.length, 2, `${script} should spawn both compiler projects`)
        assert.deepEqual(
            divided.map((entry) => entry.gomaxprocs),
            ["3", "3"],
            `${script} must divide incoming GOMAXPROCS=6 across 2 lanes instead of multiplying threads`,
        )

        const floored = runScript(script, { [envVar]: "2", GOMAXPROCS: "1" })
        assert.deepEqual(
            floored.map((entry) => entry.gomaxprocs),
            ["1", "1"],
            `${script} must clamp divided GOMAXPROCS at 1`,
        )

        const singleLane = runScript(script, { [envVar]: "1", GOMAXPROCS: "6" })
        assert.deepEqual(
            singleLane.map((entry) => entry.gomaxprocs),
            ["6", "6"],
            `${script} should preserve incoming GOMAXPROCS on a single lane`,
        )
    }
})

test("stepResources scales FLUXERLY_PACKAGE_CONCURRENCY politely within the host budget while honoring overrides", () => {
    const packageStep = selectedSteps(["sdk"]).find((step) => step.name === "sdk package")
    assert.ok(packageStep, "Expected sdk package in sdk steps")
    for (const total of [1, 2, 3]) {
        assert.equal(
            stepResources(packageStep, total, {}).env.FLUXERLY_PACKAGE_CONCURRENCY,
            undefined,
            `total=${total}`,
        )
    }
    for (const total of [4, 6, 8, 10, 12, 16, 20]) {
        const res = stepResources(packageStep, total, {})
        const concurrency = Number(res.env.FLUXERLY_PACKAGE_CONCURRENCY)
        const expected = Math.min(6, Math.max(res.need, Math.floor(total / 2)))
        assert.equal(concurrency, expected, `total=${total}`)
        assert.ok(concurrency <= 6 && concurrency <= total, `total=${total} concurrency=${concurrency}`)
    }
    assert.equal(
        stepResources(packageStep, 12, { FLUXERLY_PACKAGE_CONCURRENCY: "2" }).env.FLUXERLY_PACKAGE_CONCURRENCY,
        undefined,
    )
})

test("web types and public types skip redundant astro sync after their preceding builds", () => {
    for (const [group, name, buildStep] of [
        ["web", "web types", "web build"],
        ["public", "public types", "public build"],
    ]) {
        const step = selectedSteps([group]).find((candidate) => candidate.name === name)
        assert.ok(step, `Expected ${name} in ${group} steps`)
        assert.deepEqual(step.after, [buildStep], `${name} must wait for ${buildStep}`)
        assert.equal(step.script, "check:types:nosync", `${name} must use check:types:nosync after ${buildStep}`)
        assert.equal(commandOf(step), "pnpm --dir web run check:types:nosync")
    }
})

test("package-check.js divides incoming GOMAXPROCS, merges identical tsconfigs, and pipelines init alongside consumers", () => {
    const packageCheckPath = fileURLToPath(new URL("../../sdk/tests/packaging/package-check.js", import.meta.url))
    const rawSource = readFileSync(packageCheckPath, "utf8")
    const source = stripJsComments(rawSource)

    // 1. Evaluate the real heavyLimit / goMaxProcs / tscEnv computation against concurrency.mjs helpers
    const heavyStart = source.indexOf("const heavyLimit =")
    const tscEnvEnd = source.indexOf("\n", source.indexOf("const tscEnv =", heavyStart))
    assert.ok(heavyStart >= 0 && tscEnvEnd > heavyStart, "Expected heavyLimit and tscEnv setup in package-check.js")
    const envBlock = source.slice(heavyStart, tscEnvEnd)
    const evalTscEnv = (env) =>
        vm.runInNewContext(`${envBlock}; ({ heavyLimit, goMaxProcs, tscEnv })`, {
            process: { env },
            parallelLanes: (options) => parallelLanes({ ...options, env }),
            parsePositiveInt,
            goMaxProcsFor: (lanes, options) => goMaxProcsFor(lanes, { ...options, env }),
        })

    const divided4 = evalTscEnv({ FLUXERLY_PACKAGE_CONCURRENCY: "4", GOMAXPROCS: "12" })
    assert.equal(divided4.heavyLimit, 4)
    assert.equal(divided4.tscEnv.GOMAXPROCS, "3")
    assert.ok(divided4.heavyLimit * Number(divided4.tscEnv.GOMAXPROCS) <= 12)

    const divided3 = evalTscEnv({ FLUXERLY_PACKAGE_CONCURRENCY: "3", GOMAXPROCS: "7" })
    assert.equal(divided3.tscEnv.GOMAXPROCS, "2")

    const floored = evalTscEnv({ FLUXERLY_PACKAGE_CONCURRENCY: "4", GOMAXPROCS: "1" })
    assert.equal(floored.tscEnv.GOMAXPROCS, "1")

    const singleLane = evalTscEnv({ FLUXERLY_PACKAGE_CONCURRENCY: "1", GOMAXPROCS: "6" })
    assert.equal(singleLane.tscEnv.GOMAXPROCS, "6")

    const computedBudget = evalTscEnv({ FLUXERLY_PACKAGE_CONCURRENCY: "3" })
    assert.equal(
        computedBudget.tscEnv.GOMAXPROCS,
        String(goMaxProcsFor(3, { env: { FLUXERLY_PACKAGE_CONCURRENCY: "3" } })),
    )

    assert.match(
        source,
        /const runCompiler\s*=[\s\S]*?\btscEnv\b/,
        "runCompiler must pass tscEnv to tsc child processes",
    )

    // 2. checkTemplate resolves starterOptionsDeferred before pnpm add and combines deps into one pnpm add
    const checkTemplateStart = source.indexOf("const checkTemplate = async (template) =>")
    assert.ok(checkTemplateStart >= 0, "Expected checkTemplate in package-check.js")
    const checkTemplateBody = extractBraceBlock(source, checkTemplateStart)

    const initCallIndex = checkTemplateBody.indexOf("initArguments")
    const resolveDeferredIndex = checkTemplateBody.indexOf("starterOptionsDeferred.resolve(")
    const addMatches = [...checkTemplateBody.matchAll(/packageManager\(\s*\[\s*["']add["']/g)]
    assert.equal(
        addMatches.length,
        1,
        "checkTemplate must run a single combined pnpm add instead of separate production and dev installs",
    )
    const addCallIndex = addMatches[0].index
    assert.ok(
        initCallIndex >= 0 && resolveDeferredIndex > initCallIndex,
        "starterOptionsDeferred must resolve after init",
    )
    assert.ok(
        resolveDeferredIndex < addCallIndex,
        "starterOptionsDeferred must resolve before pnpm add so consumer starter-settings compiles overlap installs",
    )
    assert.match(
        checkTemplateBody.slice(0, addCallIndex),
        /dependencies\.push\([\s\S]*@types\/node[\s\S]*typescript[\s\S]*\)/,
        "TypeScript starters must append @types/node and typescript into the single combined pnpm add dependencies list",
    )

    // 3. Execute the example tsconfig builder in checkConsumer for both APIs to prove identical compilerOptions stay merged
    const exampleOptsStart = source.indexOf("const exampleCompilerOptions =")
    const examplePromiseAll = source.indexOf("Promise.all(exampleCompileTasks)", exampleOptsStart)
    const exampleLoopEnd = source.lastIndexOf("tasks.push(", examplePromiseAll)
    assert.ok(
        exampleOptsStart >= 0 && exampleLoopEnd > exampleOptsStart,
        "Expected exampleCompilerOptions and exampleCompileTasks in checkConsumer",
    )
    const exampleSection = source.slice(exampleOptsStart, exampleLoopEnd)
    const runExampleBuilder = ({ kind, authoredGuideFixtures, repositoryExampleFixtures, additionalExamples }) => {
        const writtenConfigs = []
        const compiledConfigs = []
        vm.runInNewContext(exampleSection, {
            kind,
            authoredGuideFixtures,
            repositoryExampleFixtures,
            additionalExamples,
            consumer: "/consumer",
            join: (...parts) => parts.join("/"),
            writeFileSync: (file, content) => writtenConfigs.push({ file, parsed: JSON.parse(content) }),
            runCompiler: (args) => compiledConfigs.push(args[1]),
            tasks: { push: () => {} },
        })
        return { writtenConfigs, compiledConfigs }
    }

    const defaultExamples = runExampleBuilder({
        kind: "default",
        authoredGuideFixtures: { typescript: ["guide-a.ts"], javascript: ["guide-b.js"] },
        repositoryExampleFixtures: {
            typescript: ["repo-a.ts"],
            javascript: ["repo-b.js"],
            javascriptTests: ["repo-b.test.js"],
        },
        additionalExamples: ["extra-doc.ts"],
    })
    assert.equal(defaultExamples.writtenConfigs.length, 3, "Default examples must compile in 3 deduplicated tsconfigs")
    assert.equal(defaultExamples.compiledConfigs.length, 3)

    // No two example tsconfigs may share identical compilerOptions
    const optionKeys = defaultExamples.writtenConfigs.map(({ parsed }) =>
        JSON.stringify(Object.fromEntries(Object.entries(parsed.compilerOptions).sort())),
    )
    assert.equal(
        new Set(optionKeys).size,
        defaultExamples.writtenConfigs.length,
        "Example tsconfigs must not duplicate identical compilerOptions across separate tsc invocations",
    )

    // Strict TypeScript, authored docs and checked-JS tooling share guide-and-example-typescript-tsconfig.json
    const defaultStrict = defaultExamples.writtenConfigs.find(({ file }) =>
        file.endsWith("/guide-and-example-typescript-tsconfig.json"),
    )
    assert.ok(defaultStrict, "Expected guide-and-example-typescript-tsconfig.json for default consumer")
    for (const file of ["guide-a.ts", "repo-a.ts", "extra-doc.ts", "javascript-tooling.js"]) {
        assert.ok(
            defaultStrict.parsed.files.includes(file),
            `Default guide-and-example-typescript-tsconfig.json must include ${file}`,
        )
    }
    const defaultFileGroups = defaultExamples.writtenConfigs.map(({ parsed }) => parsed.files)
    assert.ok(
        defaultFileGroups.some((files) => files.includes("guide-b.js") && files.includes("repo-b.test.js")),
        "Authored guide JavaScript and repository JavaScript test examples must share one tsconfig",
    )
    assert.ok(
        defaultFileGroups.some((files) => files.includes("repo-b.js")),
        "Repository JavaScript program examples must keep their checked-JS tsconfig",
    )

    const effectExamples = runExampleBuilder({
        kind: "effect",
        authoredGuideFixtures: { typescript: ["effect-guide.ts"], javascript: [] },
        repositoryExampleFixtures: { typescript: ["effect-repo.ts"], javascript: [], javascriptTests: [] },
        additionalExamples: ["effect-doc.ts"],
    })
    assert.equal(effectExamples.writtenConfigs.length, 1, "Effect examples must compile in 1 deduplicated tsconfig")
    assert.equal(effectExamples.compiledConfigs.length, 1)
    assert.deepEqual(effectExamples.writtenConfigs[0].parsed.files, [
        "effect-guide.ts",
        "effect-repo.ts",
        "effect-doc.ts",
    ])

    for (const removedConfig of [
        "authored-guide-typescript-tsconfig.json",
        "authored-guide-javascript-tsconfig.json",
        "documentation-tsconfig.json",
        "javascript-tooling-tsconfig.json",
    ]) {
        assert.equal(
            source.includes(removedConfig),
            false,
            `Separate ${removedConfig} must stay merged into the shared example tsconfigs`,
        )
    }

    // Total consumer tsc cold starts stay bounded at 10 (3 fixed per consumer + 3 default example + 1 effect example)
    const checkConsumerStart = source.indexOf("async function checkConsumer(")
    assert.ok(checkConsumerStart >= 0, "Expected checkConsumer in package-check.js")
    const checkConsumerBody = extractBraceBlock(source, checkConsumerStart)
    const fixedCompilerConfigs = [
        ...checkConsumerBody.matchAll(/runCompiler\(\s*\[\s*["']-p["']\s*,\s*["']([^"']+)["']\s*\]/g),
    ].map((match) => match[1])
    assert.deepEqual(
        fixedCompilerConfigs,
        ["tsconfig.json", "run-bot-tsconfig.json", "starter-settings-tsconfig.json"],
        "checkConsumer must only invoke fixed compiler passes for tsconfig, run-bot and starter-settings",
    )
    const totalConsumerTscRuns =
        fixedCompilerConfigs.length * 2 + defaultExamples.compiledConfigs.length + effectExamples.compiledConfigs.length
    assert.equal(totalConsumerTscRuns, 10, "Packed consumer check must stay at 10 total tsc cold starts")

    // 4. checkInitSuite runs at top level alongside consumers, and fluxerly agents queues into tasks without blocking tsc
    assert.equal(
        checkConsumerBody.includes("checkInitSuite("),
        false,
        "checkConsumer must not gate checkInitSuite behind the default consumer install",
    )
    assert.doesNotMatch(
        checkConsumerBody,
        /await\s+packageManager\(\s*\[\s*["']exec["']\s*,\s*["']fluxerly["']\s*,\s*["']agents["']/,
        "checkConsumer must push fluxerly agents into tasks rather than awaiting it before queueing tsc",
    )
    assert.match(
        checkConsumerBody,
        /tasks\.push\(\s*packageManager\(\s*\[\s*["']exec["']\s*,\s*["']fluxerly["']\s*,\s*["']agents["']/,
        "checkConsumer must still run fluxerly agents inside tasks",
    )

    const topLevelTryStart = source.lastIndexOf("try {")
    assert.ok(topLevelTryStart >= 0, "Expected top-level try block in package-check.js")
    const topLevelTryBody = extractBraceBlock(source, topLevelTryStart)
    assert.match(
        topLevelTryBody,
        /Promise\.all\(\s*\[[\s\S]*checkConsumer\(\s*["']default["'][\s\S]*checkConsumer\(\s*["']effect["'][\s\S]*checkInitSuite\(\s*staged\.npm\.directory\s*,\s*tarball\s*\)[\s\S]*checkIncompatibleEffect\(\s*tarball\s*\)/,
        "Top-level Promise.all must start checkInitSuite(staged.npm.directory, tarball) in parallel with both consumers",
    )
})
