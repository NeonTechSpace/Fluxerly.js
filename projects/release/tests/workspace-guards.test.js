import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
    changedFiles,
    changedGroups,
    commandOf,
    docsGateChangesetNotice,
    parseCheckArgs,
    planCheckDag,
    planPresetDag,
    runDag,
    sdkBuildNeeded,
    selectedSteps,
    stepResources,
} from "../../scripts/check.mjs"
import { goMaxProcsFor } from "../../scripts/concurrency.mjs"
import { checkDocument } from "../../scripts/docs-links.mjs"
import { scanEmDashes } from "../../scripts/em-dashes.mjs"
import {
    checkNetworkIsolation,
    scanSource,
    selfTest as networkIsolationSelfTest,
} from "../../scripts/network-isolation.mjs"
import {
    hasInstalledTypescriptPlatformBinary,
    packageTscEnv,
    planExampleTsconfigs,
    planInitInstallArgs,
    planPackageConcurrency,
    shouldRetryPreferOffline,
} from "../../sdk/tests/packaging/package-check.js"

const guardPath = fileURLToPath(new URL("../../scripts/no-fluxer-network.mjs", import.meta.url))
const guardUrl = pathToFileURL(guardPath).href

test("no-fluxer-network blocks global WebSocket to Fluxer hosts synchronously while preserving WebSocket semantics", () => {
    const blocked = spawnSync(
        process.execPath,
        [
            "--import",
            guardUrl,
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
    assert.deepEqual(changedGroups(["projects/sdk/src/index.ts"]).sort(), ["sdk", "web"])
    assert.deepEqual(changedGroups(["projects/sdk/examples/bot.ts"]).sort(), ["sdk", "web"])
    assert.deepEqual(changedGroups(["projects/sdk/package.json"]).sort(), ["sdk", "web"])
    assert.deepEqual(changedGroups(["projects/sdk/CHANGELOG.md"]).sort(), ["sdk", "web"])
    assert.deepEqual(changedGroups(["projects/sdk/tests/unit/example.test.ts"]), ["sdk"])
    for (const input of ["manifest.json", "openapi.js"])
        assert.deepEqual(changedGroups([`projects/release/upstream/${input}`]).sort(), ["release", "sdk", "web"])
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
    writeFileSync(
        join(root, "internal/transport/coordinator-server.ts"),
        'import { createServer } from "node:http"\nexport const make = () => createServer()\n',
    )
    writeFileSync(join(root, "internal/rogue.ts"), 'export const leak = () => fetch("https://example.invalid")\n')

    const failed = checkNetworkIsolation(root)
    assert.equal(failed.filesCount, 4)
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
        const result = spawnSync(process.execPath, ["--import", pathToFileURL(spyPath).href, scriptPath], {
            encoding: "utf8",
            timeout: 15_000,
            windowsHide: true,
            env: {
                ...process.env,
                FLUXERLY_CLEAN_BUILD: "0",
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
        const expected = Math.min(4, Math.max(res.need, Math.floor(total / 2)))
        assert.equal(concurrency, expected, `total=${total}`)
        assert.ok(concurrency <= 4 && concurrency <= total, `total=${total} concurrency=${concurrency}`)
    }
    assert.equal(
        stepResources(packageStep, 12, { FLUXERLY_PACKAGE_CONCURRENCY: "2" }).env.FLUXERLY_PACKAGE_CONCURRENCY,
        undefined,
    )
})

test("web types skips redundant astro sync after web build while public types syncs its own root", () => {
    const webTypes = selectedSteps(["web"]).find((candidate) => candidate.name === "web types")
    assert.ok(webTypes, "Expected web types in web steps")
    assert.deepEqual(webTypes.after, ["web build"], "web types must wait for web build")
    assert.equal(webTypes.script, "check:types:nosync", "web types must use check:types:nosync after web build")
    assert.equal(commandOf(webTypes), "pnpm --dir web run check:types:nosync")

    // Public builds run inside isolated temporary roots and never populate projects/web/.astro/types.d.ts
    const publicTypes = selectedSteps(["public"]).find((candidate) => candidate.name === "public types")
    assert.ok(publicTypes, "Expected public types in public steps")
    assert.deepEqual(publicTypes.after, ["public generate"], "public types must wait for public generate")
    assert.equal(publicTypes.script, "check:types", "public types must run astro sync via check:types")
    assert.equal(commandOf(publicTypes), "pnpm --dir web run check:types")
})

test("packageTscEnv divides incoming GOMAXPROCS across parallel lanes and stays bounded without one", () => {
    const base = { FLUXERLY_PACKAGE_CONCURRENCY: "4", GOMAXPROCS: "12", KEEP_ME: "1" }
    const divided4 = packageTscEnv({ baseEnv: base })
    assert.equal(divided4.GOMAXPROCS, "3")
    assert.equal(divided4.KEEP_ME, "1")
    assert.equal(base.GOMAXPROCS, "12", "packageTscEnv must not mutate baseEnv")

    assert.equal(packageTscEnv({ baseEnv: { GOMAXPROCS: "12" }, heavyLimit: 4 }).GOMAXPROCS, "3")
    assert.equal(packageTscEnv({ baseEnv: { FLUXERLY_PACKAGE_CONCURRENCY: "3", GOMAXPROCS: "7" } }).GOMAXPROCS, "2")
    assert.equal(packageTscEnv({ baseEnv: { FLUXERLY_PACKAGE_CONCURRENCY: "4", GOMAXPROCS: "1" } }).GOMAXPROCS, "1")
    assert.equal(packageTscEnv({ baseEnv: { FLUXERLY_PACKAGE_CONCURRENCY: "1", GOMAXPROCS: "6" } }).GOMAXPROCS, "6")
    assert.equal(packageTscEnv({ baseEnv: { GOMAXPROCS: "6" }, heavyLimit: 1 }).GOMAXPROCS, "6")
    assert.equal(packageTscEnv({ baseEnv: {}, cpus: 4 }).GOMAXPROCS, undefined)

    const computed3 = packageTscEnv({ baseEnv: { FLUXERLY_PACKAGE_CONCURRENCY: "3" }, cpus: 16 })
    assert.equal(computed3.GOMAXPROCS, String(goMaxProcsFor(3, { cores: 16, env: {} })))

    const auto16 = packageTscEnv({ baseEnv: {}, cpus: 16 })
    assert.equal(auto16.GOMAXPROCS, String(goMaxProcsFor(3, { cores: 16, env: {} })))
})

test("planExampleTsconfigs deduplicates identical compilerOptions and plans starter settings cleanly", () => {
    const defaultPlans = planExampleTsconfigs({
        consumer: "/consumer",
        guideTypescriptFiles: ["guide-a.ts"],
        guideJavascriptFiles: ["guide-b.js"],
        repositoryExamples: {
            typescript: ["repo-a.ts"],
            javascript: ["repo-b.js"],
            javascriptTests: ["repo-b.test.js"],
        },
        additionalExamples: ["extra-doc.ts"],
        hasJavascriptTooling: true,
    })
    assert.equal(defaultPlans.length, 3, "Default examples must compile in 3 deduplicated tsconfigs")

    const optionKeys = defaultPlans.map(({ tsconfig }) =>
        JSON.stringify(Object.fromEntries(Object.entries(tsconfig.compilerOptions).sort())),
    )
    assert.equal(
        new Set(optionKeys).size,
        defaultPlans.length,
        "Example tsconfigs must not duplicate identical compilerOptions across separate tsc invocations",
    )

    const defaultStrict = defaultPlans.find(({ config }) => config === "guide-and-example-typescript-tsconfig.json")
    assert.ok(defaultStrict, "Expected guide-and-example-typescript-tsconfig.json for default consumer")
    assert.equal(defaultStrict.path, join("/consumer", "guide-and-example-typescript-tsconfig.json"))
    assert.deepEqual(defaultStrict.tsconfig.files, ["guide-a.ts", "repo-a.ts", "extra-doc.ts", "javascript-tooling.js"])
    assert.equal(defaultStrict.tsconfig.compilerOptions.strict, true)
    assert.equal(defaultStrict.tsconfig.compilerOptions.checkJs, true)
    assert.equal(defaultStrict.tsconfig.compilerOptions.erasableSyntaxOnly, true)

    const withRunBot = planExampleTsconfigs({
        consumer: "/consumer",
        guideTypescriptFiles: ["guide-a.ts"],
        runBotFiles: ["run-bot-example.ts", "logging-example.ts", "bot.ts", "readme-example-0.ts"],
        additionalExamples: ["extra-doc.ts"],
    })
    assert.equal(withRunBot.length, 1, "runBotFiles fold into guide-and-example-typescript-tsconfig.json")
    assert.deepEqual(withRunBot[0].tsconfig.files, [
        "guide-a.ts",
        "run-bot-example.ts",
        "logging-example.ts",
        "bot.ts",
        "readme-example-0.ts",
        "extra-doc.ts",
    ])
    assert.equal(withRunBot[0].tsconfig.compilerOptions.erasableSyntaxOnly, true)

    const repoJs = defaultPlans.find(({ config }) => config === "repository-example-javascript-tsconfig.json")
    assert.ok(repoJs, "Expected repository-example-javascript-tsconfig.json for default consumer")
    assert.deepEqual(repoJs.tsconfig.files, ["repo-b.js"])
    assert.equal(repoJs.tsconfig.compilerOptions.noImplicitAny, false)
    assert.equal(repoJs.tsconfig.compilerOptions.checkJs, true)

    const uncheckedJs = defaultPlans.find(
        ({ config }) => config === "guide-and-example-javascript-unchecked-tsconfig.json",
    )
    assert.ok(uncheckedJs, "Expected guide-and-example-javascript-unchecked-tsconfig.json for default consumer")
    assert.deepEqual(uncheckedJs.tsconfig.files, ["guide-b.js", "repo-b.test.js"])
    assert.equal(uncheckedJs.tsconfig.compilerOptions.checkJs, false)

    const effectPlans = planExampleTsconfigs({
        consumer: "/consumer-effect",
        guideTypescriptFiles: ["effect-guide.ts"],
        guideJavascriptFiles: [],
        repositoryExamples: { typescript: ["effect-repo.ts"], javascript: [], javascriptTests: [] },
        additionalExamples: ["effect-doc.ts"],
        hasJavascriptTooling: false,
    })
    assert.equal(effectPlans.length, 1, "Effect examples must compile in 1 deduplicated tsconfig")
    assert.equal(effectPlans[0].config, "guide-and-example-typescript-tsconfig.json")
    assert.deepEqual(effectPlans[0].tsconfig.files, ["effect-guide.ts", "effect-repo.ts", "effect-doc.ts"])

    const starterOptions = { target: "ES2024", module: "NodeNext", strict: true, noEmit: true }
    const starterPlans = planExampleTsconfigs({
        consumer: "/consumer",
        guideTypescriptFiles: ["guide-a.ts"],
        repositoryExamples: { typescript: ["repo-a.ts"] },
        additionalExamples: ["extra-doc.ts"],
        hasJavascriptTooling: true,
        starterOptions,
    })
    const starterPlan = starterPlans.find(({ config }) => config === "starter-settings-tsconfig.json")
    assert.ok(starterPlan, "Expected starter-settings-tsconfig.json when starterOptions is provided")
    assert.equal(starterPlan.path, join("/consumer", "starter-settings-tsconfig.json"))
    assert.deepEqual(starterPlan.tsconfig, {
        compilerOptions: starterOptions,
        files: ["guide-a.ts", "repo-a.ts"],
    })
})

test("planInitInstallArgs builds a single combined pnpm add command per starter template", () => {
    const fixtureManifest = {
        peerDependencies: { effect: "^4.1.2" },
        devDependencies: { "@types/node": "26.6.7", typescript: "7.0.2" },
    }
    const tarball = "C:\\tmp\\artifacts\\sdk.tgz"

    assert.deepEqual(planInitInstallArgs("js", tarball, fixtureManifest), [
        "add",
        "file:C:/tmp/artifacts/sdk.tgz",
        "--prefer-offline",
        "--ignore-scripts",
    ])
    assert.deepEqual(planInitInstallArgs("ts", tarball, fixtureManifest), [
        "add",
        "file:C:/tmp/artifacts/sdk.tgz",
        "@types/node@26.6.7",
        "typescript@7.0.2",
        "--prefer-offline",
        "--ignore-scripts",
    ])
    assert.deepEqual(planInitInstallArgs("effect", tarball, fixtureManifest), [
        "add",
        "file:C:/tmp/artifacts/sdk.tgz",
        "effect@4.1.2",
        "@types/node@26.6.7",
        "typescript@7.0.2",
        "--prefer-offline",
        "--ignore-scripts",
    ])

    const defaultEffectArgs = planInitInstallArgs("effect", "/tmp/sdk.tgz")
    assert.equal(defaultEffectArgs[0], "add")
    assert.ok(defaultEffectArgs.includes("file:/tmp/sdk.tgz"))
    assert.ok(defaultEffectArgs.some((arg) => /^effect@\d/.test(arg)))
    assert.ok(defaultEffectArgs.some((arg) => arg.startsWith("@types/node@")))
    assert.ok(defaultEffectArgs.some((arg) => arg.startsWith("typescript@")))
    assert.deepEqual(defaultEffectArgs.slice(-2), ["--prefer-offline", "--ignore-scripts"])
})

test("shouldRetryPreferOffline retries only on pnpm offline cache and metadata misses", () => {
    const retryCases = [
        "Error: ERR_PNPM_NO_OFFLINE_META Failed to resolve left-pad@1.3.0 in package mirror",
        "\u001b[31mERR_PNPM_NO_OFFLINE_TARBALL\u001b[0m Tarball not cached",
        "ERR_PNPM_FETCH_404 GET https://registry.npmjs.org/example - 404",
        "Error: ERR_PNPM_TARBALL_SIBLING_FETCH_FAILED\nFailed to fetch tarball for ws@8.17.1 in offline mode: snapshot not present in local store",
        "Package ws@8.23.0 not found in offline store",
    ]
    for (const output of retryCases) {
        assert.equal(shouldRetryPreferOffline(output), true, `Expected retry for: ${output}`)
    }

    const noRetryCases = [
        "",
        undefined,
        null,
        "[ERR_PNPM_PEER_DEP_ISSUES] Unmet peer dependencies\nunmet peer effect@^4.1.2",
        "ERR_PNPM_NO_MATCHING_VERSION No matching version found for effect@99.0.0",
        "ERR_PNPM_TARBALL_INTEGRITY Got unexpected checksum for tarball",
        "npm error ERESOLVE unable to resolve dependency tree",
        "Error: ERR_PNPM_TARBALL_SIBLING_FETCH_FAILED\nFailed to fetch tarball: socket hang up",
        "ERR_PNPM_PEER_DEP_ISSUES and ERR_PNPM_NO_OFFLINE_META together",
        "Generic command exit code 1",
    ]
    for (const output of noRetryCases) {
        assert.equal(shouldRetryPreferOffline(output), false, `Expected no retry for: ${String(output)}`)
    }
})

test("hasInstalledTypescriptPlatformBinary detects whether TypeScript 7 resolved its optional platform binary", () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "fluxerly-ts-platform-"))
    try {
        assert.equal(hasInstalledTypescriptPlatformBinary(root, "linux", "x64"), false)
        const tsDir = join(root, "node_modules/typescript")
        mkdirSync(tsDir, { recursive: true })
        writeFileSync(join(tsDir, "package.json"), JSON.stringify({ name: "typescript", version: "7.0.2" }))
        assert.equal(hasInstalledTypescriptPlatformBinary(root, "linux", "x64"), false)

        const platformDir = join(root, "node_modules/@typescript/typescript-linux-x64")
        mkdirSync(platformDir, { recursive: true })
        writeFileSync(
            join(platformDir, "package.json"),
            JSON.stringify({ name: "@typescript/typescript-linux-x64", version: "7.0.2" }),
        )
        assert.equal(hasInstalledTypescriptPlatformBinary(root, "linux", "x64"), true)
        assert.equal(hasInstalledTypescriptPlatformBinary(root, "darwin", "arm64"), false)
    } finally {
        rmSync(root, { recursive: true, force: true })
    }
})

test("planPackageConcurrency keeps GOMAXPROCS >= 3 on high-core hosts and separates install and tsc limits", () => {
    for (const cpus of [2, 4]) {
        const plan = planPackageConcurrency({ baseEnv: {}, cpus })
        assert.equal(plan.tscLimit, 1, `cpus=${cpus} tscLimit`)
        assert.equal(plan.installLimit, 1, `cpus=${cpus} installLimit`)
        assert.equal(plan.lightLimit, 1, `cpus=${cpus} lightLimit`)
        assert.equal(plan.tscEnv.GOMAXPROCS, undefined, `cpus=${cpus} GOMAXPROCS`)
    }

    for (const cpus of [10, 12, 16, 20, 24, 32]) {
        const plan = planPackageConcurrency({ baseEnv: {}, cpus })
        assert.ok(plan.tscLimit >= 2 && plan.tscLimit <= 4, `cpus=${cpus} tscLimit=${plan.tscLimit}`)
        assert.ok(plan.installLimit >= 2 && plan.installLimit <= 3, `cpus=${cpus} installLimit=${plan.installLimit}`)
        assert.ok(
            Number(plan.tscEnv.GOMAXPROCS) >= 3,
            `cpus=${cpus} expected GOMAXPROCS >= 3, got ${plan.tscEnv.GOMAXPROCS}`,
        )
    }

    // Explicit concurrency override expands tsc lanes while keeping pnpm installs capped at 3
    const forcedHigh = planPackageConcurrency({ baseEnv: { FLUXERLY_PACKAGE_CONCURRENCY: "6" }, cpus: 20 })
    assert.equal(forcedHigh.tscLimit, 6)
    assert.equal(forcedHigh.installLimit, 3)

    const forcedSingle = planPackageConcurrency({ baseEnv: { FLUXERLY_PACKAGE_CONCURRENCY: "1" }, cpus: 20 })
    assert.equal(forcedSingle.tscLimit, 1)
    assert.equal(forcedSingle.installLimit, 1)
    assert.equal(forcedSingle.lightLimit, 1)

    // check.mjs stepResources paired with planPackageConcurrency keeps GOMAXPROCS >= 3 on 20-core hosts (total=13)
    const packageStep = selectedSteps(["sdk"]).find((step) => step.name === "sdk package")
    assert.ok(packageStep)
    const runnerResources = stepResources(packageStep, 13, {})
    assert.equal(runnerResources.env.FLUXERLY_PACKAGE_CONCURRENCY, "4")
    const pairedPlan = planPackageConcurrency({ baseEnv: runnerResources.env, cpus: 20 })
    assert.equal(pairedPlan.tscLimit, 4)
    assert.equal(pairedPlan.installLimit, 3)
    assert.equal(pairedPlan.tscEnv.GOMAXPROCS, "3")
})

test("check:all builds one deduplicated offline DAG while default check keeps the exact 35 checks unchanged", () => {
    const workspaceManifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))
    assert.equal(workspaceManifest.scripts.check, "node scripts/check.mjs")
    assert.equal(workspaceManifest.scripts["check:all"], "node scripts/check.mjs --all")
    assert.equal(workspaceManifest.scripts["parity:check"], "node sdk/scripts/fluxer-parity.mjs")
    assert.equal(workspaceManifest.scripts["parity:report"], "node sdk/scripts/fluxer-parity.mjs --report")

    const defaultDag = planCheckDag([])
    assert.equal(defaultDag.steps.length, 35, "Default check must keep the exact 35 checks")
    assert.equal(defaultDag.names.size, 35)
    assert.equal(defaultDag.names.has("sdk parity"), true, "Default check must include sdk parity")
    const sdkParity = defaultDag.steps.find((step) => step.name === "sdk parity")
    assert.ok(sdkParity)
    assert.equal(commandOf(sdkParity), "node sdk/scripts/fluxer-parity.mjs --summary")
    for (const excluded of ["sdk npm", "web screens", "web versions"]) {
        assert.equal(defaultDag.names.has(excluded), false, `Default check must not include ${excluded}`)
    }
    assert.equal(
        defaultDag.steps.some((step) => step.group === "public"),
        false,
        "Default check must exclude the public group",
    )

    const allDag = planCheckDag([], { all: true })
    assert.equal(allDag.steps.length, 38, "check:all must add exactly the 3 additional offline steps")
    assert.equal(allDag.names.size, allDag.steps.length, "Every check:all step name must be unique")
    assert.equal(
        allDag.steps.some((step) => step.group === "public"),
        false,
        "check:all must remain offline and exclude the public group",
    )

    for (const name of ["sdk build", "web build", "web types", "web tests"]) {
        const occurrences = allDag.steps.filter((step) => step.name === name).length
        assert.equal(occurrences, 1, `check:all must run ${name} exactly once`)
    }

    const nodeByName = new Map(allDag.nodes.map((node) => [node.step.name, node]))

    const sdkNpm = nodeByName.get("sdk npm")
    assert.ok(sdkNpm, "check:all must include sdk npm")
    assert.equal(sdkNpm.step.folder, "sdk")
    assert.equal(sdkNpm.step.script, "test:npm")
    assert.ok(sdkNpm.after.includes("sdk build"), "sdk npm must wait for sdk build")

    const webScreens = nodeByName.get("web screens")
    assert.ok(webScreens, "check:all must include web screens")
    assert.equal(webScreens.step.folder, "web")
    assert.equal(webScreens.step.script, "test:browser")
    assert.equal(webScreens.step.alone, true)
    for (const dep of ["web build", "sdk unit tests", "sdk process tests"]) {
        assert.ok(webScreens.after.includes(dep), `web screens must wait for ${dep}`)
    }
    for (const total of [4, 8, 12, 20]) {
        assert.deepEqual(
            stepResources(webScreens.step, total, {}),
            { need: total, exclusive: true, env: {} },
            `web screens must stay exclusive at total=${total}`,
        )
    }

    const webVersions = nodeByName.get("web versions")
    assert.ok(webVersions, "check:all must include web versions")
    assert.equal(webVersions.step.folder, "web")
    assert.equal(webVersions.step.script, "test:versions")
    for (const dep of ["web build", "sdk unit tests", "sdk process tests"]) {
        assert.ok(webVersions.after.includes(dep), `web versions must wait for ${dep}`)
    }
    assert.ok(
        (webVersions.step.priority ?? 0) > (webScreens.step.priority ?? 0),
        "web versions must prioritize ahead of exclusive web screens so it overlaps the lint tail instead of running serially after sweep",
    )
})

test("parseCheckArgs and workspace scripts wire fast agent presets and fail-fast cleanly", () => {
    const workspaceManifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))
    assert.equal(workspaceManifest.scripts["check:parity"], "node scripts/check.mjs --preset parity")
    assert.equal(workspaceManifest.scripts["check:sdk:fast"], "node scripts/check.mjs --preset sdk-fast")
    assert.equal(workspaceManifest.scripts["check:web:fast"], "node scripts/check.mjs --preset web-fast")
    assert.equal(workspaceManifest.scripts["check:docs-gate"], "node scripts/check.mjs --preset docs-gate")

    assert.deepEqual(parseCheckArgs(["--preset", "parity", "--fail-fast"]), {
        changed: false,
        all: false,
        failFast: true,
        preset: "parity",
        requested: [],
    })
    assert.deepEqual(parseCheckArgs(["--preset=web-fast"]), {
        changed: false,
        all: false,
        failFast: false,
        preset: "web-fast",
        requested: [],
    })
    assert.throws(() => parseCheckArgs(["--preset", "parity", "sdk"]), /Use --preset without/)
    assert.throws(() => parseCheckArgs(["--changed", "--preset", "parity"]), /Use --changed without/)
    assert.throws(() => parseCheckArgs(["--bogus"]), /Unknown check option/)
    assert.throws(() => planPresetDag("unknown"), /Unknown check preset/)
})

test("planPresetDag builds focused offline graphs for parity, sdk-fast, web-fast and docs-gate", () => {
    const parityWithoutBuild = planPresetDag("parity", { buildSdk: false, hasFluxerParity: true })
    assert.deepEqual(
        parityWithoutBuild.steps.map((step) => step.name),
        ["sdk parity tests", "sdk pin test", "web parity tests"],
    )
    const sdkParityCmd = commandOf(parityWithoutBuild.steps[0])
    assert.match(sdkParityCmd, /tests\/contract\/rest-routes\.test\.ts/)
    assert.match(sdkParityCmd, /tests\/contract\/fluxer-parity\.test\.ts/)
    assert.match(commandOf(parityWithoutBuild.steps[1]), /triage-command\.test\.ts -t "fluxer-pin matches manifest"/)
    assert.match(commandOf(parityWithoutBuild.steps[2]), /tests\/fluxer-pin\.test\.ts tests\/endpoints\.test\.ts/)

    const parityWithBuild = planPresetDag("parity", { buildSdk: true, hasFluxerParity: false })
    assert.equal(parityWithBuild.steps[0].name, "sdk build")
    assert.doesNotMatch(commandOf(parityWithBuild.steps[1]), /fluxer-parity\.test\.ts/)

    const sdkFastChanged = planPresetDag("sdk-fast", {
        files: ["projects/sdk/src/index.ts"],
        baseRef: "abc1234",
        hasFluxerParity: true,
    })
    assert.deepEqual(
        sdkFastChanged.steps.map((step) => step.name),
        ["sdk build", "sdk types", "sdk public contract", "sdk fast tests"],
    )
    assert.match(
        commandOf(sdkFastChanged.steps[3]),
        /--project sdk --project sdk-shared-reset --project sdk-isolated --changed abc1234 --passWithNoTests/,
    )

    const sdkFastFallback = planPresetDag("sdk-fast", {
        files: ["docs/REPOSITORY.md"],
        hasFluxerParity: true,
    })
    assert.doesNotMatch(commandOf(sdkFastFallback.steps[3]), /--changed/)
    assert.match(commandOf(sdkFastFallback.steps[3]), /tests\/contract\/fluxer-parity\.test\.ts/)

    const webFastDefault = planPresetDag("web-fast", {
        files: ["projects/web/src/styles/docs.css"],
        buildSdk: false,
        webDistExists: true,
    })
    assert.deepEqual(
        webFastDefault.steps.map((step) => step.name),
        ["web generate", "web types", "web fast tests"],
    )
    assert.doesNotMatch(commandOf(webFastDefault.steps[2]), /playground-ts/)

    const webFastWithSdkSrc = planPresetDag("web-fast", {
        files: ["projects/sdk/src/index.ts"],
        buildSdk: false,
        webDistExists: true,
    })
    assert.match(commandOf(webFastWithSdkSrc.steps[2]), /tests\/playground-ts-presets\.test\.ts/)

    const webFastNoDist = planPresetDag("web-fast", {
        files: ["projects/web/src/styles/docs.css"],
        buildSdk: false,
        webDistExists: false,
    })
    assert.deepEqual(
        webFastNoDist.steps.map((step) => step.name),
        ["web build", "web types", "web fast tests"],
    )

    const docsGate = planPresetDag("docs-gate")
    assert.deepEqual(
        docsGate.steps.map((step) => step.name),
        [
            "sdk build",
            "sdk public contract",
            "web generate",
            "docs links",
            "agent docs sync",
            "repo dashes",
            "sdk lint dashes",
            "web dashes",
        ],
    )
    assert.match(
        docsGateChangesetNotice(["projects/sdk/tests/contract/conformance-fields-shapes.snapshot.txt"]) ?? "",
        /Notice: Public shape snapshot .* changed without a projects\/\.changeset\/\*\.md file/,
    )
    assert.match(
        docsGateChangesetNotice([
            "projects/sdk/tests/contract/conformance-fields-shapes.snapshot.txt",
            "projects/.changeset/README.md",
        ]) ?? "",
        /Notice: Public shape snapshot/,
    )
    assert.equal(
        docsGateChangesetNotice([
            "projects/sdk/tests/contract/conformance-fields-shapes.snapshot.txt",
            "projects/.changeset/shape-change.md",
        ]),
        null,
    )
    assert.equal(docsGateChangesetNotice(["projects/sdk/src/index.ts"]), null)
    assert.equal(typeof sdkBuildNeeded(), "boolean")
})

test("runDag prints live failure excerpts and cancels running siblings immediately under --fail-fast", async (t) => {
    const directory = mkdtempSync(join(realpathSync(tmpdir()), "fluxerly-check-fail-fast-"))
    t.after(() => rmSync(directory, { recursive: true, force: true }))
    const resultsFile = join(directory, "results.json")
    const logs = []
    const steps = [
        {
            name: "fast fail",
            group: "sdk",
            folder: ".",
            node: [
                "-e",
                'console.error("stderr | noisy banner"); console.error(" FAIL  tests/a.test.ts > fails"); console.error("AssertionError: expected 1 to be 2"); process.exit(1)',
            ],
            weight: 1,
            priority: 100,
        },
        {
            name: "slow sibling",
            group: "sdk",
            folder: ".",
            node: ["-e", "setTimeout(() => {}, 30000)"],
            weight: 1,
            priority: 90,
        },
        {
            name: "after fail",
            group: "sdk",
            folder: ".",
            node: ["-e", "process.exit(0)"],
            after: ["fast fail"],
            weight: 1,
            priority: 50,
        },
    ]
    const dag = {
        steps,
        names: new Set(steps.map((step) => step.name)),
        nodes: steps.map((step) => ({ step, after: step.after ?? [] })),
    }

    const started = Date.now()
    const ok = await runDag(dag, {
        failFast: true,
        cwd: directory,
        log: (line) => logs.push(line),
        resultsFile,
    })
    const elapsed = Date.now() - started

    assert.equal(ok, false)
    assert.ok(elapsed < 5_000, `Expected --fail-fast to cancel the 30s sibling quickly, took ${elapsed}ms`)
    const failedIndex = logs.findIndex((line) => line.startsWith("FAILED  fast fail"))
    assert.ok(failedIndex >= 0, "Expected FAILED line for fast fail")
    assert.ok(
        logs[failedIndex + 1]?.startsWith("  | "),
        `Expected live failure excerpt immediately after FAILED line, got: ${logs[failedIndex + 1]}`,
    )
    assert.ok(logs.some((line) => line.includes("Stopped early after fast fail failed")))

    const written = JSON.parse(readFileSync(resultsFile, "utf8"))
    const byName = new Map(written.checks.map((entry) => [entry.name, entry]))
    assert.equal(byName.get("fast fail")?.result, "failed")
    assert.equal(byName.get("fast fail")?.error, "FAIL  tests/a.test.ts > fails")
    assert.equal(byName.get("slow sibling")?.result, "skipped")
    assert.equal(byName.get("slow sibling")?.blockedBy, "fast fail")
    assert.equal(byName.get("after fail")?.result, "skipped")
    assert.equal(byName.get("after fail")?.blockedBy, "fast fail")
})
