import { execFileSync } from "node:child_process"
import {
    chmodSync,
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs"
import { join, resolve } from "node:path"
import { PassThrough } from "node:stream"
import { fileURLToPath } from "node:url"
import { describe, expect, test } from "vitest"
import { pinnedFluxerCommit, pinnedFluxerRepository } from "../../src/internal/fluxer-pin.js"
import {
    buildTriageLaunchPrompt,
    buildWindowsCmdSpawnRequest,
    detectSdkCodes,
    findCommandOnPath,
    matchTriageAgentAnswer,
    matchTriagePickerAnswer,
    parseTriageArguments,
    parseTriageTimeout,
    quoteWindowsCmdArg,
    quoteWindowsCmdCommand,
    redactHomePath,
    redactInlineText,
    resolveClipboardCandidates,
    runTriage,
    triageAgents,
    type TriageEnvironment,
    type TriageJsonEnvelope,
    type TriageOptions,
    type TriageSpawnRequest,
} from "../../src/internal/triage-command.js"
import {
    captureCliStreams,
    createFakeInstalledSdk,
    sdkRoot,
    useTempDirs,
    type CliStreamOverrides,
} from "../support/cli-harness.js"

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url))
const makeTempDir = useTempDirs("fluxerly-triage-")

function makeBotProject(options: { envSecret?: string } = {}): string {
    const project = makeTempDir("fluxerly-triage-project-")
    writeFileSync(
        join(project, "package.json"),
        JSON.stringify({
            private: true,
            type: "module",
            dependencies: { "@neontechspace/fluxerly": "^1003.0.0", effect: "^4.1.5" },
            devDependencies: { typescript: "7.0.2", "@types/node": "26.6.7" },
        }),
    )
    writeFileSync(join(project, ".gitignore"), "node_modules\n.env\n")
    if (options.envSecret !== undefined) writeFileSync(join(project, ".env"), `FLUXER_BOT_TOKEN=${options.envSecret}\n`)
    createFakeInstalledSdk(project, "1003.0.0", { guide: "# Fluxerly\n" })
    mkdirSync(join(project, "node_modules/effect"), { recursive: true })
    writeFileSync(
        join(project, "node_modules/effect/package.json"),
        JSON.stringify({ name: "effect", version: "4.1.5" }),
    )
    return project
}

function expectedTriageOptions(overrides: Partial<TriageOptions> = {}): TriageOptions {
    return {
        agent: undefined,
        model: undefined,
        dir: undefined,
        log: undefined,
        run: undefined,
        timeoutMs: undefined,
        debug: undefined,
        out: undefined,
        json: false,
        problem: undefined,
        print: false,
        ...overrides,
    }
}

async function invokeTriage(
    args: readonly string[],
    envOverrides: Omit<Partial<TriageEnvironment>, "output" | "errorOutput"> & { readonly project: string },
    streamOverrides: CliStreamOverrides = {},
) {
    const streams = captureCliStreams(streamOverrides)
    const code = await runTriage(args, {
        packageRoot: sdkRoot,
        env: {},
        platform: "linux",
        ...streams,
        ...envOverrides,
    })
    return { code, stdout: streams.stdout(), stderr: streams.stderr(), streams }
}

async function waitForProcessExit(pid: number): Promise<boolean> {
    for (let attempt = 0; attempt < 20; attempt += 1) {
        try {
            process.kill(pid, 0)
            await new Promise((resolveDelay) => setTimeout(resolveDelay, 25))
        } catch {
            return true
        }
    }
    return false
}

describe("fluxerly triage playbook, argument parsing and helpers", () => {
    test("bundled agents/TRIAGE.md stays byte-for-byte identical to .github/triage/PLAYBOOK.md and fluxer-pin matches manifest", () => {
        const bundled = readFileSync(join(sdkRoot, "agents/TRIAGE.md"), "utf8")
        const repoCopy = readFileSync(join(repoRoot, ".github/triage/PLAYBOOK.md"), "utf8")
        expect(bundled).toBe(repoCopy)
        const manifest = JSON.parse(
            readFileSync(join(repoRoot, "projects/release/upstream/manifest.json"), "utf8"),
        ) as { repository: string; commit: string }
        expect(pinnedFluxerRepository).toBe(manifest.repository)
        expect(pinnedFluxerCommit).toBe(manifest.commit)
    })

    test("parses triage options, redacts home paths, resolves agent answers and handles PATH lookup safely", () => {
        const validCases: readonly (readonly [args: readonly string[], expected: Partial<TriageOptions>])[] = [
            [
                [
                    "--agent",
                    "antigravity",
                    "--model",
                    "gemini-4",
                    "--dir",
                    "bot",
                    "--log",
                    "bot.log",
                    "--run",
                    "node bot.js",
                    "--timeout",
                    "45s",
                    "--debug",
                    "rest, gateway",
                    "bot hangs on shutdown",
                ],
                {
                    agent: "antigravity",
                    model: "gemini-4",
                    dir: "bot",
                    log: "bot.log",
                    run: "node bot.js",
                    timeoutMs: 45_000,
                    debug: "rest,gateway",
                    problem: "bot hangs on shutdown",
                },
            ],
            [["--print", "--dir", "bot"], { dir: "bot", print: true }],
            [["--agent", "opencode", "--model", "openai/gpt-5"], { agent: "opencode", model: "openai/gpt-5" }],
            [["--agent", "t3"], { agent: "t3code" }],
            [["--agent", "other"], { agent: "other" }],
            [
                [
                    "--agent=codex",
                    "--model=o4-mini",
                    "--dir=bot",
                    "--log=-",
                    "--run=NODE_ENV=test node bot.js",
                    "--timeout=1m",
                    "--debug=*",
                ],
                {
                    agent: "codex",
                    model: "o4-mini",
                    dir: "bot",
                    log: "-",
                    run: "NODE_ENV=test node bot.js",
                    timeoutMs: 60_000,
                    debug: "*",
                },
            ],
            [["--out", "brief.md", "--log", "-"], { log: "-", out: "brief.md" }],
            [["--json"], { json: true }],
            [["--", "--help"], { problem: "--help" }],
        ]
        for (const [args, expected] of validCases) {
            expect(parseTriageArguments(args), JSON.stringify(args)).toEqual({
                ok: true,
                options: expectedTriageOptions(expected),
            })
        }
        expect(parseTriageArguments(["--help"])).toEqual({ ok: "help" })
        expect(parseTriageArguments(["-h"])).toEqual({ ok: "help" })

        expect(parseTriageTimeout("500")).toBe(500)
        expect(parseTriageTimeout("500ms")).toBe(500)
        expect(parseTriageTimeout("45s")).toBe(45_000)
        expect(parseTriageTimeout("1.5s")).toBe(1_500)
        expect(parseTriageTimeout("2m")).toBe(120_000)
        for (const badTimeout of ["0", "10ms", "11m", "bogus"]) {
            expect(parseTriageTimeout(badTimeout), badTimeout).toBeUndefined()
        }
        for (const bad of [
            ["--agent", "unknown"],
            ["--agent="],
            ["--print", "--agent", "codex"],
            ["--print=true"],
            ["--json=true"],
            ["--json", "--print"],
            ["--json", "--agent", "codex"],
            ["--out", "brief.md", "--print"],
            ["--out", "brief.md", "--json"],
            ["--out", "brief.md", "--agent", "codex"],
            ["--out"],
            ["--out="],
            ["--timeout", "30s"],
            ["--run", "node bot.js", "--timeout", "bogus"],
            ["--run", "node bot.js", "--timeout", "0"],
            ["--debug", "rest"],
            ["--run", "node bot.js", "--debug", "nonexistent"],
            ["--run", "node bot.js", "--debug="],
            ["--agent", "other", "--model", "x"],
            ["--model"],
            ["--model="],
            ["--dir="],
            ["--log"],
            ["--log="],
            ["--run"],
            ["--run="],
            ["--run", "   "],
            ["--run", "--print"],
            ["--run", "a", "--run", "b"],
            ["--bogus"],
        ]) {
            expect(parseTriageArguments(bad).ok, JSON.stringify(bad)).toBe(false)
        }
        expect(redactHomePath("/home/alice/bots/my-bot", "/home/alice")).toBe("~/bots/my-bot")
        expect(redactHomePath("/home/alice2/bots", "/home/alice")).toBe("/home/alice2/bots")
        expect(redactHomePath("C:\\Users\\Alice\\bot", "C:\\Users\\Alice")).toBe("~\\bot")
        expect(triageAgents.map((agent) => agent.label)).toEqual([
            "Antigravity",
            "Claude Code",
            "Codex",
            "OpenCode",
            "T3 Code",
        ])
        expect(matchTriageAgentAnswer(triageAgents, "1")?.id).toBe("antigravity")
        expect(matchTriageAgentAnswer(triageAgents, "codex")?.id).toBe("codex")
        expect(matchTriageAgentAnswer(triageAgents, "agy")?.id).toBe("antigravity")
        expect(matchTriageAgentAnswer(triageAgents, "opencode")?.id).toBe("opencode")
        expect(matchTriageAgentAnswer(triageAgents, "t3")?.id).toBe("t3code")
        expect(matchTriageAgentAnswer(triageAgents, "9")).toBeUndefined()
        expect(matchTriagePickerAnswer(triageAgents, String(triageAgents.length + 1))).toBe("other")
        expect(matchTriagePickerAnswer(triageAgents, "other")).toBe("other")
        expect(matchTriagePickerAnswer(triageAgents, "0")).toBe("other")
        expect(findCommandOnPath("codex", { PATH: "" }, "linux")).toBeUndefined()

        // findCommandOnPath skips directories on PATH, uses platform-specific delimiter and unquotes Windows PATH entries
        const binOne = makeTempDir("fluxerly-path-dir-1-")
        const binTwo = makeTempDir("fluxerly-path-dir-2-")
        mkdirSync(join(binOne, "codex"))
        mkdirSync(join(binOne, "codex.CMD"))
        const posixFile = join(binTwo, "codex")
        writeFileSync(posixFile, "#!/bin/sh\nexit 0\n")
        // A Windows path holds the colon that separates PATH entries elsewhere
        if (process.platform !== "win32") {
            chmodSync(posixFile, 0o755)
            expect(findCommandOnPath("codex", { PATH: `${binOne}:${binTwo}` }, "linux")).toBe(posixFile)
        }

        const winFile = join(binTwo, "codex.CMD")
        writeFileSync(winFile, "@echo off\r\n")
        expect(findCommandOnPath("codex", { PATH: `"${binOne}";"${binTwo}"`, PATHEXT: ".CMD;.EXE" }, "win32")).toBe(
            winFile,
        )
    })
})

describe("fluxerly triage execution modes", () => {
    test("--print emits pure ANSI-free brief with symptom and redacted --log while refusing secret files", async () => {
        const secret = "SUPER_SECRET_BOT_TOKEN_987654321"
        const project = makeBotProject({ envSecret: secret })
        writeFileSync(
            join(project, "bot.log"),
            `Authorization: Bot log-secret-value-12345\nPath: /home/alice/my-bot/bot.ts\n[lifecycle.connectionEnded] close 4004\n`,
        )
        const res = await invokeTriage(
            ["--print", "--log", "bot.log", "gateway closes with 4004"],
            { project, env: { COLORTERM: "truecolor" }, nodeVersion: "26.13.1", homedir: "/home/alice" },
            { isTTY: true, columns: 80, rows: 24, depth: 24 },
        )
        expect(res.code).toBe(0)
        expect(res.stderr).toBe("")
        // oxlint-disable-next-line no-control-regex -- Verifies --print contains zero ANSI escapes
        expect(res.stdout).not.toMatch(/\x1b\[/)
        expect(res.stdout).toContain("Installed @neontechspace/fluxerly version: 1003.0.0")
        expect(res.stdout).toContain(`Target Fluxer server commit (installed SDK): ${pinnedFluxerCommit}`)
        expect(res.stdout).toContain("gateway closes with 4004")
        expect(res.stdout).toContain("~/my-bot/bot.ts")
        expect(res.stdout).not.toContain(secret)
        expect(res.stdout).not.toContain("log-secret-value-12345")

        // Refuses .env passed to --log
        const refused = await invokeTriage(["--print", "--log", ".env"], { project })
        expect(refused.code).toBe(1)
        expect(refused.stderr).toContain(".env")
        expect(refused.stdout).not.toContain(secret)
    })

    test("redacts package.json credentials and home paths inside doctor.checks in both Markdown and --json", async () => {
        const project = makeTempDir("fluxerly-triage-pkg-leak-")
        const customSecret = "CUSTOM_PKG_SECRET_TOKEN_98765"
        writeFileSync(
            join(project, "package.json"),
            JSON.stringify({
                private: true,
                type: "module",
                dependencies: {
                    "@neontechspace/fluxerly": "git+https://bot-user:pkg-secret-pass-42@git.example.com/org/sdk.git",
                    effect: "file:/home/alice/local-effect",
                },
                devDependencies: {
                    typescript: "file:/home/alice/local-ts",
                    "@types/node": `file:/home/alice/${customSecret}`,
                },
            }),
        )
        writeFileSync(join(project, "bot.ts"), "export const ready = true\n")

        const env = { CUSTOM_API_TOKEN: customSecret }
        const md = await invokeTriage(["--print"], { project, env, homedir: "/home/alice", nodeVersion: "26.13.1" })
        expect(md.code).toBe(0)
        expect(md.stdout).not.toContain("pkg-secret-pass-42")
        expect(md.stdout).not.toContain("bot-user:")
        expect(md.stdout).not.toContain(customSecret)
        expect(md.stdout).not.toContain("/home/alice")
        expect(md.stdout).toContain("~/local-ts")
        expect(md.stdout).toContain("~/local-effect")

        const json = await invokeTriage(["--json"], { project, env, homedir: "/home/alice", nodeVersion: "26.13.1" })
        expect(json.code).toBe(0)
        expect(json.stdout).not.toContain("pkg-secret-pass-42")
        expect(json.stdout).not.toContain("bot-user:")
        expect(json.stdout).not.toContain(customSecret)
        expect(json.stdout).not.toContain("/home/alice")
        const envelope = JSON.parse(json.stdout) as TriageJsonEnvelope
        const serializedChecks = JSON.stringify(envelope.doctor.checks)
        expect(serializedChecks).not.toContain("pkg-secret-pass-42")
        expect(serializedChecks).not.toContain("/home/alice")
        expect(serializedChecks).not.toContain(customSecret)
        expect(serializedChecks).toContain("~/local-ts")
    })

    test("starts the explicitly chosen agent with a single-line prompt and antigravity interactive flag", async () => {
        const project = makeBotProject()
        const sessions = makeTempDir("fluxerly-triage-sessions-")
        const calls: TriageSpawnRequest[] = []
        const res = await invokeTriage(["--agent", "antigravity", "--model", "gemini-4"], {
            project,
            nodeVersion: "26.13.1",
            sessionRoot: sessions,
            detectCommand: (command) => (command === "agy" ? "/usr/local/bin/agy" : undefined),
            spawnSession: async (request) => {
                calls.push(request)
                return 0
            },
        })
        expect(res.code).toBe(0)
        expect(calls).toHaveLength(1)
        const [call] = calls
        expect(call!.command).toBe(resolve("/usr/local/bin/agy"))
        expect(call!.cwd).toBe(project)
        expect(call!.shell).toBe(false)
        expect(call!.args.slice(0, 3)).toEqual(["--model", "gemini-4", "--prompt-interactive"])
        expect(call!.args[3]).not.toContain("\n")
        const promptPath = call!.args[3]!.match(/`([^`]+triage-prompt\.md)`/)?.[1]
        expect(promptPath && existsSync(promptPath)).toBe(true)
        expect(readFileSync(promptPath!, "utf8")).toContain("triage-context.md")
        expect(buildTriageLaunchPrompt(promptPath!)).toBe(call!.args[3])
    })

    test("handles Windows .cmd shims, multi-agent TTY picker, non-TTY error, zero-agent fallback and non-zero exit recovery", async () => {
        const project = makeBotProject()
        const sessions = makeTempDir("fluxerly-triage-sessions-")

        // Multiple agents without TTY fails cleanly without creating session files
        const nonTty = await invokeTriage([], {
            project,
            sessionRoot: sessions,
            detectCommand: (cmd) => (cmd === "claude" || cmd === "codex" ? `/bin/${cmd}` : undefined),
        })
        expect(nonTty.code).toBe(1)
        expect(nonTty.stderr).toContain("--agent")
        expect(readdirSync(sessions)).toEqual([])

        // Multiple agents with TTY picker chooses selected agent and wraps Windows .cmd shim in cmd.exe /d /s /v:off /c
        const ttyInput = Object.assign(new PassThrough(), { isTTY: true })
        ttyInput.end("2\n")
        const spawned: TriageSpawnRequest[] = []
        const picked = await invokeTriage(
            [],
            {
                project,
                input: ttyInput,
                platform: "win32",
                sessionRoot: sessions,
                detectCommand: (cmd) => (cmd === "claude" || cmd === "codex" ? `C:\\tools\\${cmd}.cmd` : undefined),
                spawnSession: async (request) => {
                    spawned.push(request)
                    return 0
                },
            },
            { isTTY: true, columns: 80, rows: 24, depth: 4 },
        )
        expect(picked.code).toBe(0)
        expect(spawned).toHaveLength(1)
        expect(spawned[0]).toMatchObject({
            command: "cmd.exe",
            shell: false,
            windowsVerbatimArguments: true,
        })
        expect(spawned[0]!.args.slice(0, 4)).toEqual(["/d", "/s", "/v:off", "/c"])
        expect(spawned[0]!.args[4]).toContain('"C:\\tools\\codex.cmd"')

        // Zero agents installed prints session paths and exits 0
        const zero = await invokeTriage([], { project, sessionRoot: sessions, detectCommand: () => undefined })
        expect(zero.code).toBe(0)
        expect(zero.stdout).toContain("triage-prompt.md")

        // Non-zero agent exit reports redacted state dir and recovery instructions
        const fail = await invokeTriage(["--agent", "codex"], {
            project,
            env: { CODEX_HOME: "/home/alice/.custom-codex" },
            homedir: "/home/alice",
            sessionRoot: sessions,
            detectCommand: (cmd) => (cmd === "codex" ? "/usr/bin/codex" : undefined),
            spawnSession: async () => 2,
        })
        expect(fail.code).toBe(1)
        expect(fail.stdout).toContain("~/.custom-codex")
        expect(fail.stdout).toContain("CODEX_HOME")
    })

    test("supports OpenCode, T3 Code, --agent other and choosing Other in an interactive TTY picker", async () => {
        const project = makeBotProject()
        const sessions = makeTempDir("fluxerly-triage-harnesses-")

        // OpenCode launches interactive TUI with --prompt and optional --model
        const opencodeCalls: TriageSpawnRequest[] = []
        expect(
            (
                await invokeTriage(["--agent", "opencode", "--model", "anthropic/claude-sonnet"], {
                    project,
                    sessionRoot: sessions,
                    detectCommand: (cmd) => (cmd === "opencode" ? "/usr/local/bin/opencode" : undefined),
                    spawnSession: async (request) => {
                        opencodeCalls.push(request)
                        return 0
                    },
                })
            ).code,
        ).toBe(0)
        expect(opencodeCalls).toHaveLength(1)
        expect(opencodeCalls[0]!.command).toBe(resolve("/usr/local/bin/opencode"))
        expect(opencodeCalls[0]!.args.slice(0, 3)).toEqual(["--model", "anthropic/claude-sonnet", "--prompt"])

        // T3 Code launches `t3 thread start --title "Fluxerly triage" [--model ...] <project> <prompt>`
        const t3Calls: TriageSpawnRequest[] = []
        expect(
            (
                await invokeTriage(["--agent", "t3", "--model", "gpt-6.2-sol", "403 on reply"], {
                    project,
                    sessionRoot: sessions,
                    detectCommand: (cmd) => (cmd === "t3" ? "/usr/local/bin/t3" : undefined),
                    spawnSession: async (request) => {
                        t3Calls.push(request)
                        return 0
                    },
                })
            ).code,
        ).toBe(0)
        expect(t3Calls).toHaveLength(1)
        expect(t3Calls[0]!.command).toBe(resolve("/usr/local/bin/t3"))
        expect(t3Calls[0]!.args.slice(0, 7)).toEqual([
            "thread",
            "start",
            "--title",
            "Fluxerly triage",
            "--model",
            "gpt-6.2-sol",
            project,
        ])
        expect(t3Calls[0]!.args[7]).toContain("triage-prompt.md")

        // --agent other skips spawning detected CLIs and prints harness-agnostic prompt and session files
        const skippedCalls: TriageSpawnRequest[] = []
        const other = await invokeTriage(["--agent", "other"], {
            project,
            sessionRoot: sessions,
            detectCommand: (cmd) => (cmd === "claude" ? "/bin/claude" : undefined),
            spawnSession: async (request) => {
                skippedCalls.push(request)
                return 0
            },
        })
        expect(other.code).toBe(0)
        expect(skippedCalls).toHaveLength(0)
        expect(other.stdout).toContain("triage-prompt.md")
        expect(other.stdout).toContain("triage-context.md")

        // Interactive TTY picker sorts detected agents alphabetically with Other always last
        const allTtyIn = Object.assign(new PassThrough(), { isTTY: true })
        allTtyIn.end("6\n")
        const allTty = await invokeTriage(
            [],
            {
                project,
                input: allTtyIn,
                sessionRoot: sessions,
                detectCommand: (cmd) => `/bin/${cmd}`,
                copyToClipboard: async () => false,
            },
            { isTTY: true, columns: 80, rows: 24, depth: 0 },
        )
        expect(allTty.code).toBe(0)
        expect(allTty.stdout).toContain("[1] Antigravity")
        expect(allTty.stdout).toContain("[2] Claude Code")
        expect(allTty.stdout).toContain("[3] Codex")
        expect(allTty.stdout).toContain("[4] OpenCode")
        expect(allTty.stdout).toContain("[5] T3 Code")
        expect(allTty.stdout).toContain("[6] Other coding agent")
        expect(allTty.stdout.indexOf("[1] Antigravity")).toBeLessThan(allTty.stdout.indexOf("[2] Claude Code"))
        expect(allTty.stdout.indexOf("[5] T3 Code")).toBeLessThan(allTty.stdout.indexOf("[6] Other coding agent"))

        // Interactive TTY picker offers Other even when only one CLI is installed
        const singleTtyIn = Object.assign(new PassThrough(), { isTTY: true })
        singleTtyIn.end("2\n")
        const singleTty = await invokeTriage(
            [],
            {
                project,
                input: singleTtyIn,
                sessionRoot: sessions,
                detectCommand: (cmd) => (cmd === "codex" ? "/bin/codex" : undefined),
                spawnSession: async (request) => {
                    skippedCalls.push(request)
                    return 0
                },
            },
            { isTTY: true, columns: 80, rows: 24, depth: 4 },
        )
        expect(singleTty.code).toBe(0)
        expect(skippedCalls).toHaveLength(0)
        expect(singleTty.stdout).toContain("Other coding agent")
        expect(singleTty.stdout).toContain("triage-prompt.md")
    })

    test("--run executes the command with FLUXERLY_DEBUG, masks secrets, writes triage-trace.log and survives non-zero exit", async () => {
        const project = makeBotProject()
        const sessions = makeTempDir("fluxerly-triage-run-")

        // --print --run with real node child process verifying FLUXERLY_DEBUG, non-zero exit and secret redaction in both output and command string
        const envToken = "UNLABELED_ENV_SECRET_TOKEN_777"
        const scriptCmd = `${JSON.stringify(process.execPath)} -e "console.log('DEBUG=' + process.env.FLUXERLY_DEBUG); console.log('RAW=' + process.env.FLUXER_BOT_TOKEN); console.error('Authorization: Bot trace-secret-99999'); console.error('Path: /home/alice/bot/index.js'); process.exit(2)" -- ${envToken}`
        const runRes = await invokeTriage(["--print", "--run", scriptCmd], {
            project,
            env: { FLUXER_BOT_TOKEN: envToken },
            homedir: "/home/alice",
            traceTimeoutMs: 10_000,
        })
        expect(runRes.code).toBe(0)
        expect(runRes.stderr).toBe("")
        expect(runRes.stdout).toContain("## Captured debug trace (--run)")
        expect(runRes.stdout).toContain("Outcome: exit 2")
        expect(runRes.stdout).toContain("DEBUG=rest,gateway")
        expect(runRes.stdout).toContain("~/bot/index.js")
        expect(runRes.stdout).not.toContain("trace-secret-99999")
        expect(runRes.stdout).not.toContain(envToken)

        // --run timeout terminates the spawned process tree promptly without hanging on shell grandchildren
        const hangCmd = `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 30000)"`
        const timeoutStart = Date.now()
        const timeoutRes = await invokeTriage(["--print", "--run", hangCmd], {
            project,
            platform: process.platform,
            traceTimeoutMs: 120,
        })
        expect(timeoutRes.code).toBe(0)
        expect(Date.now() - timeoutStart).toBeLessThan(3_000)
        expect(timeoutRes.stdout).toContain("Outcome: timed out")

        // Interactive session writes scrubbed triage-trace.log alongside triage-context.md
        const calls: TriageSpawnRequest[] = []
        const traceSession = await invokeTriage(["--agent", "codex", "--run", "node bot.js"], {
            project,
            homedir: "/home/alice",
            sessionRoot: sessions,
            detectCommand: (cmd) => (cmd === "codex" ? "/usr/bin/codex" : undefined),
            spawnSession: async (request) => {
                calls.push(request)
                return 0
            },
            runTraceCommand: async (command) => ({
                command,
                exitCode: 1,
                signal: null,
                timedOut: false,
                output: "Authorization: Bearer secret-oauth-xyz\n/home/alice/project/bot.ts:12\n",
                truncated: false,
            }),
        })
        expect(traceSession.code).toBe(0)
        expect(calls).toHaveLength(1)
        const promptPath = calls[0]!.args[0]!.match(/`([^`]+triage-prompt\.md)`/)?.[1] ?? ""
        expect(promptPath).not.toBe("")
        const contextPath = promptPath.replace("triage-prompt.md", "triage-context.md")
        const tracePath = promptPath.replace("triage-prompt.md", "triage-trace.log")
        expect(existsSync(tracePath)).toBe(true)
        const traceFile = readFileSync(tracePath, "utf8")
        expect(traceFile).not.toContain("secret-oauth-xyz")
        expect(traceFile).toContain("~/project/bot.ts:12")
        const contextFile = readFileSync(contextPath, "utf8")
        expect(contextFile).toContain("triage-trace.log")
        expect(contextFile).toContain("Outcome: exit 1")
        expect(contextFile).not.toContain("secret-oauth-xyz")
    })

    test("triage never reads .env, redacts credentials before truncating logs/trace and kills non-timeout background descendants", async () => {
        const project = makeBotProject()
        // Write a .env with a Bot-prefixed token that doctor would flag if read, proving triage does not read .env
        writeFileSync(join(project, ".env"), "FLUXER_BOT_TOKEN=Bot DO_NOT_READ_ENV_SECRET_42\n")
        const boundarySecret = "BOUNDARY_TOKEN_SECRET_XYZ_987654321"
        const logPath = join(project, "boundary.log")
        // Place the secret right across the 16,000-character tail cut boundary plus embedded triple backticks
        const suffix = "\n```\ntail-line\n"
        writeFileSync(
            logPath,
            `${boundarySecret}${"x".repeat(16_000 - boundarySecret.length + 1 - suffix.length)}${suffix}`,
        )

        const logRes = await invokeTriage(["--print", "--log", logPath], {
            project,
            env: { FLUXER_BOT_TOKEN: boundarySecret },
            homedir: "/home/alice",
        })
        expect(logRes.code).toBe(0)
        expect(logRes.stderr).toBe("")
        expect(logRes.stdout).toContain("[OK] (env-file)")
        expect(logRes.stdout).not.toContain("[FAIL] (env-token)")
        expect(logRes.stdout).not.toContain("DO_NOT_READ_ENV_SECRET_42")
        expect(logRes.stdout).not.toContain(boundarySecret)
        expect(logRes.stdout).not.toContain(boundarySecret.slice(1))
        expect(logRes.stdout).toContain("````text")

        // Trace buffer truncation redacts secrets spanning both 24,000-char buffer and 16,000-char excerpt boundaries
        const traceSecret = "TRACE_BOUNDARY_SECRET_TOKEN_55555"
        const bigCmd = `${JSON.stringify(process.execPath)} -e "process.stdout.write('a'.repeat(5000) + process.env.FLUXER_BOT_TOKEN + 'b'.repeat(7990) + process.env.FLUXER_BOT_TOKEN + 'c'.repeat(15990))"`
        const traceRes = await invokeTriage(["--print", "--run", bigCmd], {
            project,
            env: { FLUXER_BOT_TOKEN: traceSecret },
            platform: process.platform,
            traceTimeoutMs: 10_000,
        })
        expect(traceRes.code).toBe(0)
        expect(traceRes.stdout).not.toContain(traceSecret)
        expect(traceRes.stdout).not.toContain(traceSecret.slice(4))

        // Oversized single lines (>256 KiB) are omitted completely rather than sliced mid-line
        const hugeCmd = `${JSON.stringify(process.execPath)} -e "process.stdout.write('x'.repeat(262140) + 'OVERSIZED_LINE_SECRET_9999' + '\\nafter-huge\\n')"`
        const hugeRes = await invokeTriage(["--print", "--run", hugeCmd], {
            project,
            env: { FLUXER_BOT_TOKEN: "OVERSIZED_LINE_SECRET_9999" },
            platform: process.platform,
            traceTimeoutMs: 10_000,
        })
        expect(hugeRes.code).toBe(0)
        expect(hugeRes.stdout).toContain("[omitted oversized line]")
        expect(hugeRes.stdout).toContain("after-huge")
        expect(hugeRes.stdout).not.toContain("OVERSIZED_LINE_SECRET_9999")
        expect(hugeRes.stdout).not.toContain("OVERSIZED")

        // Full-file redaction prevents severed credentials when later redactions shrink the log, and [redacted] is never sliced mid-marker
        const shrinkLog = join(project, "shrink.log")
        writeFileSync(
            shrinkLog,
            `${"p".repeat(100)}Authorization: shortsecret999\npassword=${"s".repeat(6000)}\n${"q".repeat(15_995)}\n`,
        )
        const shrinkRes = await invokeTriage(["--print", "--log", shrinkLog], { project, homedir: "/home/alice" })
        expect(shrinkRes.code).toBe(0)
        expect(shrinkRes.stdout).not.toContain("shortsecret999")
        expect(shrinkRes.stdout).not.toContain("ssssss")

        // Tail slice landing inside lowercase [redacted] steps cleanly past the marker instead of emitting "cted]"
        const markerLog = join(project, "marker.log")
        writeFileSync(markerLog, `Authorization: splitmarker12345${"B".repeat(15_995)}`)
        const markerRes = await invokeTriage(["--print", "--log", markerLog], { project, homedir: "/home/alice" })
        expect(markerRes.code).toBe(0)
        expect(markerRes.stdout).not.toContain("splitmarker12345")
        expect(markerRes.stdout).not.toContain("cted]BBBBB")

        // On POSIX, background children (both redirected AND inheriting stdout/stderr) are cleaned up cleanly without false timeout
        if (process.platform !== "win32") {
            const bgRes = await invokeTriage(["--print", "--run", "sleep 30 >/dev/null 2>&1 & echo BG_PID=$!"], {
                project,
                platform: process.platform,
                traceTimeoutMs: 10_000,
            })
            expect(bgRes.code).toBe(0)
            const bgMatch = /BG_PID=(\d+)/.exec(bgRes.stdout)
            expect(bgMatch).not.toBeNull()
            expect(await waitForProcessExit(Number(bgMatch![1]))).toBe(true)

            // Inherited stdout/stderr background child finishes with exit 0 (NOT timed out) and is cleaned up
            const inheritedStart = Date.now()
            const inheritedRes = await invokeTriage(["--print", "--run", "sleep 30 & echo INHERITED_OK=$!"], {
                project,
                platform: process.platform,
                traceTimeoutMs: 500,
            })
            expect(inheritedRes.code).toBe(0)
            expect(Date.now() - inheritedStart).toBeLessThan(1_000)
            expect(inheritedRes.stdout).toContain("Outcome: exit 0")
            expect(inheritedRes.stdout).not.toContain("timed out")
            const inheritedMatch = /INHERITED_OK=(\d+)/.exec(inheritedRes.stdout)
            expect(inheritedMatch).not.toBeNull()
            expect(await waitForProcessExit(Number(inheritedMatch![1]))).toBe(true)
        }
    })

    test("auto-copies the launch prompt on agnostic handoff and falls back silently when clipboard is unavailable", async () => {
        expect(resolveClipboardCandidates("darwin", {}, "Read prompt")).toEqual([{ command: "pbcopy", args: [] }])
        const winAscii = resolveClipboardCandidates("win32", {}, "Read prompt")
        expect(winAscii.map((candidate) => candidate.command)).toEqual(["clip", "powershell.exe"])
        expect(winAscii[1]!.args.join(" ")).toContain("Set-Clipboard")
        const winNonAscii = resolveClipboardCandidates("win32", {}, "Read C:\\café\\prompt.md")
        expect(winNonAscii.map((candidate) => candidate.command)).toEqual(["powershell.exe"])
        expect(winNonAscii[0]!.args.join(" ")).toContain("Set-Clipboard")
        expect(resolveClipboardCandidates("linux", {}, "Read prompt")).toEqual([])
        expect(
            resolveClipboardCandidates("linux", { WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" }, "Read prompt"),
        ).toEqual([
            { command: "wl-copy", args: [] },
            { command: "xclip", args: ["-selection", "clipboard"] },
            { command: "xsel", args: ["--clipboard", "--input"] },
        ])
        expect(
            resolveClipboardCandidates("linux", { WSL_DISTRO_NAME: "Ubuntu" }, "Read prompt").map((c) => c.command),
        ).toEqual(["clip.exe", "powershell.exe"])
        expect(
            resolveClipboardCandidates("linux", { WSL_DISTRO_NAME: "Ubuntu" }, "Read C:\\café\\prompt.md").map(
                (c) => c.command,
            ),
        ).toEqual(["powershell.exe"])

        const project = makeTempDir("fluxerly-triage-clipboard-")
        writeFileSync(join(project, "package.json"), JSON.stringify({ name: "bot", type: "module" }), "utf8")

        const copiedTexts: string[] = []
        const copied = await invokeTriage(["--agent", "other", "gateway drops"], {
            project,
            detectCommand: () => "/usr/bin/claude",
            copyToClipboard: async (text) => {
                copiedTexts.push(text)
                return true
            },
        })
        expect(copied.code).toBe(0)
        expect(copiedTexts).toHaveLength(1)
        expect(copiedTexts[0]).toContain("triage-prompt.md")
        expect(copied.stdout).toContain(copiedTexts[0]!)

        const failed = await invokeTriage(["--agent", "other"], {
            project,
            detectCommand: () => "/usr/bin/claude",
            copyToClipboard: async () => {
                throw new Error("clipboard unavailable")
            },
        })
        expect(failed.code).toBe(0)
        expect(failed.stdout).toContain("triage-prompt.md")
        expect(failed.stdout).not.toBe(copied.stdout)

        let printCopied = false
        expect(
            (
                await invokeTriage(["--print"], {
                    project,
                    copyToClipboard: async () => {
                        printCopied = true
                        return true
                    },
                })
            ).code,
        ).toBe(0)
        expect(printCopied).toBe(false)
    })

    test("quotes Windows .cmd and .bat agent launches safely without shell: true or cmd.exe metacharacter expansion", async () => {
        /**
         * Simulate Windows cmd.exe /d /s /v:off /c -> .cmd %* -> MSVC CommandLineToArgvW parsing,
         * throwing if any unescaped cmd operator (&, |, <, >, (, )) appears outside quotes or any %VAR% expands
         */
        function expandCmdPercentVars(input: string, envVars: Readonly<Record<string, string>>): string {
            let result = ""
            let index = 0
            while (index < input.length) {
                if (input[index] === "%") {
                    const end = input.indexOf("%", index + 1)
                    if (end !== -1) {
                        const name = input.slice(index + 1, end)
                        if (Object.prototype.hasOwnProperty.call(envVars, name)) {
                            result += envVars[name]!
                            index = end + 1
                            continue
                        }
                    }
                }
                result += input[index]!
                index += 1
            }
            return result
        }

        function parseCmdPass(input: string): string {
            let inQuotes = false
            let out = ""
            for (let index = 0; index < input.length; index += 1) {
                const ch = input[index]!
                if (ch === '"') {
                    inQuotes = !inQuotes
                    out += ch
                } else if (!inQuotes && ch === "^") {
                    if (index + 1 < input.length) {
                        out += input[index + 1]!
                        index += 1
                    }
                } else if (!inQuotes && "&|<>()".includes(ch)) {
                    throw new Error(`Unquoted cmd.exe metacharacter ${JSON.stringify(ch)} in ${input}`)
                } else {
                    out += ch
                }
            }
            if (inQuotes) throw new Error(`Unbalanced quotes in ${input}`)
            return out
        }

        function parseMsvcCommandLine(commandLine: string): string[] {
            const args: string[] = []
            let index = 0
            while (index < commandLine.length) {
                while (index < commandLine.length && (commandLine[index] === " " || commandLine[index] === "\t"))
                    index += 1
                if (index >= commandLine.length) break
                let current = ""
                let inQuotes = false
                while (index < commandLine.length) {
                    const ch = commandLine[index]!
                    if (!inQuotes && (ch === " " || ch === "\t")) break
                    if (ch === "\\") {
                        let slashes = 0
                        while (index < commandLine.length && commandLine[index] === "\\") {
                            slashes += 1
                            index += 1
                        }
                        if (index < commandLine.length && commandLine[index] === '"') {
                            current += "\\".repeat(Math.floor(slashes / 2))
                            if (slashes % 2 === 1) {
                                current += '"'
                                index += 1
                            } else {
                                inQuotes = !inQuotes
                                index += 1
                            }
                        } else {
                            current += "\\".repeat(slashes)
                        }
                    } else if (ch === '"') {
                        inQuotes = !inQuotes
                        index += 1
                    } else {
                        current += ch
                        index += 1
                    }
                }
                args.push(current)
            }
            return args
        }

        const simulatedEnv = { TEMP: "C:\\EXPANDED_TEMP", VAR: "EXPANDED_VAR", USERNAME: "alice" }
        const roundTripCmd = (resolved: string, rawArgs: readonly string[]) => {
            const request = buildWindowsCmdSpawnRequest({
                resolved,
                args: rawArgs,
                cwd: "C:\\Users\\Alice Smith\\My Bot",
                env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
            })
            expect(request.command).toBe("C:\\Windows\\System32\\cmd.exe")
            expect(request.shell).toBe(false)
            expect(request.windowsVerbatimArguments).toBe(true)
            expect(request.args.slice(0, 4)).toEqual(["/d", "/s", "/v:off", "/c"])
            const wrapped = request.args[4]!
            expect(wrapped.startsWith('"') && wrapped.endsWith('"')).toBe(true)
            // /s strips outer quotes
            const inner = wrapped.slice(1, -1)
            // Pass 1: cmd.exe /d /s /v:off /c (percent expansion then quote/caret parse)
            const pass1 = parseCmdPass(expandCmdPercentVars(inner, simulatedEnv))
            // Split off the executable path (first quoted/unquoted token) and tail (%*)
            let splitAt = 0
            let inQuotes = false
            while (splitAt < pass1.length) {
                if (pass1[splitAt] === '"') inQuotes = !inQuotes
                else if (!inQuotes && pass1[splitAt] === " ") break
                splitAt += 1
            }
            // cmd.exe resolves its own command token by stripping quotes directly (backslash is not an escape in cmd.exe)
            const resolvedExecutable = pass1.slice(0, splitAt).replaceAll('"', "")
            const rawTail = pass1.slice(splitAt + 1)
            // Pass 2: inside .cmd shim (e.g., IF EXIST (...) ( node cli.js %* ))
            const pass2 = parseCmdPass(rawTail)
            // Pass 3: target process MSVC CommandLineToArgvW
            return { executable: resolvedExecutable, args: parseMsvcCommandLine(pass2) }
        }

        const trickyArgs = [
            "Read and follow C:\\Users\\Alice Smith\\AppData\\Local\\Temp\\fluxerly-triage-1\\triage-prompt.md, then read the sibling triage-context.md file (including the reported symptom) and begin investigating",
            "C:\\Users\\A & B\\My Bot\\",
            "model&calc|dir^whoami<in>out(1)",
            "%TEMP%",
            "C:\\Users\\%USERNAME%\\bot",
            "!VAR!",
            'say "hello" & %TEMP% | (ok)^test',
            'a\\"b',
            "",
        ]
        const directResult = roundTripCmd("C:\\Program Files\\A & B\\%TEMP%\\t3.cmd", trickyArgs)
        expect(directResult.executable).toBe("C:\\Program Files\\A & B\\%TEMP%\\t3.cmd")
        expect(directResult.args).toEqual(trickyArgs)

        // Rejects CR, LF, NUL and quotes in command paths
        expect(() => quoteWindowsCmdCommand('C:\\tools\\"bad.cmd')).toThrow()
        expect(() => quoteWindowsCmdCommand("C:\\tools\\bad\ncmd.cmd")).toThrow()
        expect(() => quoteWindowsCmdArg("line1\nline2")).toThrow()
        expect(() => quoteWindowsCmdArg("line1\rline2")).toThrow()
        expect(() => quoteWindowsCmdArg("null\0byte")).toThrow()

        // End-to-end runTriage on win32 with spaces, parentheses, &, |, ^ and %TEMP% in --model and .bat shim
        const project = makeBotProject()
        const sessions = makeTempDir("fluxerly triage (win) ")
        const spawned: TriageSpawnRequest[] = []
        const trickyModel = "gpt&calc|dir^%TEMP%!VAR!"
        expect(
            (
                await invokeTriage(["--agent", "t3", "--model", trickyModel, "timeout on reply"], {
                    project,
                    env: { COMSPEC: "C:\\Windows\\System32\\cmd.exe" },
                    platform: "win32",
                    sessionRoot: sessions,
                    detectCommand: (cmd) => (cmd === "t3" ? "C:\\Program Files\\T3 Tools\\t3.bat" : undefined),
                    spawnSession: async (request) => {
                        spawned.push(request)
                        return 0
                    },
                })
            ).code,
        ).toBe(0)
        expect(spawned).toHaveLength(1)
        const batCall = spawned[0]!
        expect(batCall.command).toBe("C:\\Windows\\System32\\cmd.exe")
        expect(batCall.shell).toBe(false)
        expect(batCall.windowsVerbatimArguments).toBe(true)
        expect(batCall.args.slice(0, 4)).toEqual(["/d", "/s", "/v:off", "/c"])
        const batInner = batCall.args[4]!.slice(1, -1)
        const batPass1 = parseCmdPass(expandCmdPercentVars(batInner, simulatedEnv))
        const firstEnd = batPass1.indexOf('" ') + 1
        const batParsedArgs = parseMsvcCommandLine(parseCmdPass(batPass1.slice(firstEnd + 1)))
        expect(batParsedArgs.slice(0, 7)).toEqual([
            "thread",
            "start",
            "--title",
            "Fluxerly triage",
            "--model",
            trickyModel,
            project,
        ])
        expect(batParsedArgs[7]).toContain("(including the reported symptom)")
        expect(batParsedArgs[7]).toContain("triage-prompt.md")

        // Non-.cmd/.bat Windows executables spawn directly without cmd.exe or shell: true
        const exeCalls: TriageSpawnRequest[] = []
        expect(
            (
                await invokeTriage(["--agent", "codex", "--model", trickyModel], {
                    project,
                    platform: "win32",
                    sessionRoot: sessions,
                    detectCommand: (cmd) => (cmd === "codex" ? "C:\\Program Files\\Codex\\codex.exe" : undefined),
                    spawnSession: async (request) => {
                        exeCalls.push(request)
                        return 0
                    },
                })
            ).code,
        ).toBe(0)
        expect(exeCalls).toHaveLength(1)
        expect(exeCalls[0]).toMatchObject({
            command: "C:\\Program Files\\Codex\\codex.exe",
            shell: false,
        })
        expect(exeCalls[0]!.windowsVerbatimArguments).toBeUndefined()
        expect(exeCalls[0]!.args.slice(0, 2)).toEqual(["--model", trickyModel])
    })

    test("--log handles piped stdin (-), destroyed stdin, exact 256 KiB single chunk, large files, ANSI stripping and secret-file blocks", async () => {
        const secret = "PIPED_STDIN_BOT_SECRET_12345"
        const project = makeBotProject({ envSecret: secret })

        // --log - reads bounded tail from stdin, strips ANSI escapes BEFORE redacting secrets and detects SDK codes
        const stdinStream = new PassThrough()
        const earlyNoise = `${"early-line-before-window\n".repeat(12_000)}`
        const ansiLine = `\x1b[31mAuthorization:\x1b[0m \x1b[32mBot ansi-split-secret-98765\x1b[0m\n`
        const codeLine = `\x1b[1;31m[lifecycle.connectionEnded]\x1b[0m Shard 0 closed with 4004 at /home/alice/bot.ts\n`
        stdinStream.end(earlyNoise + ansiLine + codeLine)

        const stdinRes = await invokeTriage(["--print", "--log", "-"], {
            project,
            input: stdinStream,
            homedir: "/home/alice",
        })
        expect(stdinRes.code).toBe(0)
        expect(stdinRes.stderr).toBe("")
        // oxlint-disable-next-line no-control-regex -- Verifies ANSI escapes are stripped from --log -
        expect(stdinRes.stdout).not.toMatch(/\x1b\[/)
        expect(stdinRes.stdout).toContain("Redacted tail of stdin")
        expect(stdinRes.stdout).toContain("Shard 0 closed with 4004 at ~/bot.ts")
        expect(stdinRes.stdout).toContain("## Detected SDK codes")
        expect(stdinRes.stdout).toContain("`lifecycle.connectionEnded`")
        expect(stdinRes.stdout).not.toContain("ansi-split-secret-98765")

        // Destroyed stdin (both before call and mid-stream) settles cleanly without hanging
        const preDestroyed = new PassThrough()
        preDestroyed.destroy()
        const preDestroyedRes = await invokeTriage(["--json", "--log", "-"], { project, input: preDestroyed })
        expect(preDestroyedRes.code).toBe(0)
        expect((JSON.parse(preDestroyedRes.stdout) as TriageJsonEnvelope).log?.excerpt).toBe("")

        const midDestroyed = new PassThrough()
        setImmediate(() => {
            midDestroyed.write("partial-before-close\n")
            midDestroyed.destroy()
        })
        const midDestroyedRes = await invokeTriage(["--json", "--log", "-"], { project, input: midDestroyed })
        expect(midDestroyedRes.code).toBe(0)
        expect((JSON.parse(midDestroyedRes.stdout) as TriageJsonEnvelope).log?.excerpt).toContain(
            "partial-before-close",
        )

        // Exact 256 KiB single chunk does NOT drop its leading line as falsely byte-truncated
        const exactChunk = new PassThrough()
        const exactHeader = "EXACT_256K_FIRST_LINE\n"
        const exactFooter = "EXACT_256K_LAST_LINE"
        const padBytes = 262_144 - exactHeader.length - exactFooter.length
        const ansiPad = "\x1b[0m".repeat(Math.floor(padBytes / 4)) + " ".repeat(padBytes % 4)
        const exactPayload = Buffer.from(exactHeader + ansiPad + exactFooter, "utf8")
        expect(exactPayload.length).toBe(262_144)
        exactChunk.end(exactPayload)
        const exactRes = await invokeTriage(["--json", "--log", "-"], { project, input: exactChunk })
        expect(exactRes.code).toBe(0)
        const exactEnvelope = JSON.parse(exactRes.stdout) as TriageJsonEnvelope
        expect(exactEnvelope.log?.excerpt).toContain("EXACT_256K_FIRST_LINE")
        expect(exactEnvelope.log?.excerpt).toContain("EXACT_256K_LAST_LINE")

        // Exceeding 256 KiB by 1 byte DOES drop the leading partial line
        const overChunk = new PassThrough()
        overChunk.end(Buffer.concat([Buffer.from("X"), exactPayload]))
        const overRes = await invokeTriage(["--json", "--log", "-"], { project, input: overChunk })
        expect(overRes.code).toBe(0)
        const overEnvelope = JSON.parse(overRes.stdout) as TriageJsonEnvelope
        expect(overEnvelope.log?.excerpt).not.toContain("EXACT_256K_FIRST_LINE")
        expect(overEnvelope.log?.excerpt).toContain("EXACT_256K_LAST_LINE")

        // Large file (>256 KiB) reads only the bounded tail window and drops the leading partial line cleanly
        const hugeLog = join(project, "large.log")
        const prefixLines = `EARLY_SECRET_BEFORE_WINDOW_999999\n${"normal-log-padding-line-0123456789\n".repeat(9_000)}`
        const tailMarker =
            '{"time":"2026-12-01T00:00:00.000Z","level":"error","category":"lifecycle","code":"lifecycle.connectionEnded","message":"Stopped","error":{"origin":"provider","name":"AuthenticationError","message":"Rejected","code":"auth.rejected"}}\n'
        writeFileSync(hugeLog, `${prefixLines}Authorization: Bot tail-secret-55555\n${tailMarker}`)
        const largeRes = await invokeTriage(["--print", "--log", hugeLog], { project, homedir: "/home/alice" })
        expect(largeRes.code).toBe(0)
        expect(largeRes.stdout).toContain("Redacted tail of")
        expect(largeRes.stdout).toContain("`auth.rejected`")
        expect(largeRes.stdout).not.toContain("EARLY_SECRET_BEFORE_WINDOW_999999")
        expect(largeRes.stdout).not.toContain("tail-secret-55555")

        // Rejects directories passed to --log
        const dirRes = await invokeTriage(["--print", "--log", project], { project })
        expect(dirRes.code).toBe(1)
        expect(dirRes.stderr).toContain("not a regular file")

        // Symlink pointing to .env cannot bypass the secret-file block
        const linkPath = join(project, "app.log")
        symlinkSync(join(project, ".env"), linkPath)
        const symlinkRes = await invokeTriage(["--print", "--log", linkPath], { project })
        expect(symlinkRes.code).toBe(1)
        expect(symlinkRes.stderr).toContain("credential or secret file")
        expect(symlinkRes.stdout).not.toContain(secret)

        // Expanded sensitive filenames and secret directories are refused
        mkdirSync(join(project, ".ssh"), { recursive: true })
        mkdirSync(join(project, ".aws"), { recursive: true })
        mkdirSync(join(project, ".gnupg"), { recursive: true })
        for (const rel of [
            ".npmrc",
            ".netrc",
            "prod.env",
            "auth.json",
            "service-account-prod.json",
            ".ssh/config",
            ".aws/config",
            ".gnupg/trustdb.gpg",
        ]) {
            writeFileSync(join(project, rel), "TOP_SECRET_FILE_VALUE\n")
            const res = await invokeTriage(["--print", "--log", rel], { project })
            expect(res.code, rel).toBe(1)
            expect(res.stderr, rel).toContain("credential or secret file")
            expect(res.stdout, rel).not.toContain("TOP_SECRET_FILE_VALUE")
        }

        // --run passes NO_COLOR=1 by default, respects explicit FLUXERLY_LOG_COLOR / NO_COLOR, and strips ANSI from trace output
        const noColorCmd = `${JSON.stringify(process.execPath)} -e "const s='run-ansi-'+'secret-42'; console.log('NO_COLOR=' + process.env.NO_COLOR); console.log('\\x1b[31mAuthorization:\\x1b[0m \\x1b[32mBot ' + s + '\\x1b[0m')"`
        const noColorRes = await invokeTriage(["--print", "--run", noColorCmd], {
            project,
            platform: process.platform,
            traceTimeoutMs: 10_000,
        })
        expect(noColorRes.code).toBe(0)
        // oxlint-disable-next-line no-control-regex -- Verifies ANSI escapes are stripped from --run trace
        expect(noColorRes.stdout).not.toMatch(/\x1b\[/)
        expect(noColorRes.stdout).toContain("NO_COLOR=1")
        expect(noColorRes.stdout).not.toContain("run-ansi-secret-42")

        const explicitColorCmd = `${JSON.stringify(process.execPath)} -e "console.log('NO_COLOR=' + String(process.env.NO_COLOR))"`
        const explicitColorRes = await invokeTriage(["--print", "--run", explicitColorCmd], {
            project,
            env: { FLUXERLY_LOG_COLOR: "1" },
            platform: process.platform,
            traceTimeoutMs: 10_000,
        })
        expect(explicitColorRes.code).toBe(0)
        expect(explicitColorRes.stdout).toContain("NO_COLOR=undefined")
    })

    test("redacts home paths with strict boundaries across POSIX, Windows, JSON, ESM URLs and OSC escapes, and harvests secret env vars", async () => {
        // Path boundary preservation on POSIX and OSC escape stripping before redaction
        expect(
            redactInlineText(
                "Self: /home/alice/bot.ts Sibling: /home/alice2/bot.ts Hyphen: /home/alice-dev/bot.ts Nested: /var/home/alice/bot.ts URL: file:///home/alice/bot.ts:10:2",
                "/home/alice",
            ),
        ).toBe(
            "Self: ~/bot.ts Sibling: /home/alice2/bot.ts Hyphen: /home/alice-dev/bot.ts Nested: /var/home/alice/bot.ts URL: file://~/bot.ts:10:2",
        )
        const oscText =
            "\x1b]0;/home/alice\x07\x1b]8;;file:///home/alice/bot.ts\x1b\\/home/alice/bot.ts\x1b]8;;\x1b\\ Authorization: \x1b]0;title\x1b\\Bot osc-secret-token-77"
        const redactedOsc = redactInlineText(oscText, "/home/alice")
        expect(redactedOsc).not.toContain("/home/alice")
        expect(redactedOsc).not.toContain("osc-secret-token-77")
        expect(redactedOsc).toContain("~/bot.ts")

        // Windows native, forward-slash, lowercase drive, JSON-escaped and ESM percent-encoded URLs
        const winText = [
            "Native: C:\\Users\\Alice Smith\\bot\\index.ts",
            "Sibling: C:\\Users\\Alice Smith2\\bot\\index.ts",
            "Forward: C:/Users/Alice Smith/bot/index.ts",
            "Lowercase: c:/Users/Alice Smith/bot/index.ts",
            "ESM: file:///C:/Users/Alice%20Smith/bot/index.ts:12:4",
            "ESM sibling: file:///C:/Users/Alice%20Smith%20Jr/bot/index.ts:12:4",
            'JSON: {"cwd":"C:\\\\Users\\\\Alice Smith\\\\bot","home":"C:\\\\Users\\\\Alice Smith"}',
        ].join("\n")
        const redactedWin = redactInlineText(winText, "C:\\Users\\Alice Smith")
        expect(redactedWin).toContain("Native: ~\\bot\\index.ts")
        expect(redactedWin).toContain("Sibling: C:\\Users\\Alice Smith2\\bot\\index.ts")
        expect(redactedWin).toContain("Forward: ~/bot/index.ts")
        expect(redactedWin).toContain("Lowercase: ~/bot/index.ts")
        expect(redactedWin).toContain("ESM: file:///~/bot/index.ts:12:4")
        expect(redactedWin).toContain("ESM sibling: file:///C:/Users/Alice%20Smith%20Jr/bot/index.ts:12:4")
        expect(redactedWin).toContain('JSON: {"cwd":"~\\\\bot","home":"~"}')
        expect(() => JSON.parse(redactedWin.split("JSON: ")[1]!)).not.toThrow()

        // Broad envSecrets harvests matching env vars with length >= 8 while skipping short values
        const project = makeBotProject()
        writeFileSync(
            join(project, "env-leak.log"),
            [
                "gh=ghp_super_secret_github_token_999",
                "db=my_super_secret_db_password_42",
                "api=sk_live_openai_key_value_7777",
                "priv=private_key_material_value_888",
                "short=abc1234",
            ].join("\n"),
        )
        const res = await invokeTriage(["--print", "--log", "env-leak.log"], {
            project,
            env: {
                GITHUB_TOKEN: "ghp_super_secret_github_token_999",
                DATABASE_PASSWORD: "my_super_secret_db_password_42",
                OPENAI_API_KEY: "sk_live_openai_key_value_7777",
                SIGNING_PRIVATE_KEY: "private_key_material_value_888",
                SHORT_SECRET: "abc1234",
            },
            homedir: "/home/alice",
        })
        expect(res.code).toBe(0)
        expect(res.stdout).not.toContain("ghp_super_secret_github_token_999")
        expect(res.stdout).not.toContain("my_super_secret_db_password_42")
        expect(res.stdout).not.toContain("sk_live_openai_key_value_7777")
        expect(res.stdout).not.toContain("private_key_material_value_888")
        expect(res.stdout).toContain("short=abc1234")
    })

    test("avoids orphaned temp dirs on errors/cancel, validates --dir directory, shows the trace deadline and styles TTY blocks", async () => {
        const project = makeBotProject()
        const sessions = makeTempDir("fluxerly-triage-no-orphan-")

        // --dir pointing to a regular file fails cleanly
        const regularFile = join(project, "not-a-dir.txt")
        writeFileSync(regularFile, "hello\n")
        const fileDir = await invokeTriage(["--print", "--dir", regularFile], { project, sessionRoot: sessions })
        expect(fileDir.code).toBe(1)
        expect(fileDir.stderr).toContain("not a directory")
        expect(readdirSync(sessions)).toEqual([])

        // Missing explicit --agent leaves zero orphaned temp dirs
        const missingAgent = await invokeTriage(["--agent", "codex"], {
            project,
            sessionRoot: sessions,
            detectCommand: () => undefined,
        })
        expect(missingAgent.code).toBe(1)
        expect(missingAgent.stderr).toContain("codex")
        expect(readdirSync(sessions)).toEqual([])

        // Cancelled interactive TTY picker (EOF) exits 0 and leaves zero orphaned temp dirs
        const cancelIn = Object.assign(new PassThrough(), { isTTY: true })
        cancelIn.end()
        const cancelled = await invokeTriage(
            [],
            {
                project,
                input: cancelIn,
                sessionRoot: sessions,
                detectCommand: (cmd) => (cmd === "codex" ? "/bin/codex" : undefined),
            },
            { isTTY: true, columns: 80, rows: 24, depth: 4 },
        )
        expect(cancelled.code).toBe(0)
        expect(cancelled.stdout).toContain("No agent started")
        expect(readdirSync(sessions)).toEqual([])

        // A trace tells the operator when it stops and how to interrupt it
        const ttyRun = await invokeTriage(
            ["--agent", "other", "--run", "node bot.js"],
            {
                project,
                env: { COLORTERM: "truecolor" },
                sessionRoot: sessions,
                copyToClipboard: async () => true,
                runTraceCommand: async (command) => ({
                    command,
                    exitCode: 0,
                    signal: null,
                    timedOut: false,
                    durationMs: 12,
                    output: "ok\n",
                    truncated: false,
                }),
            },
            { isTTY: true, columns: 80, rows: 24, depth: 24 },
        )
        expect(ttyRun.code).toBe(0)
        expect(ttyRun.stdout).toContain("\x1b[")
        expect(ttyRun.stdout).toMatch(/30 s.*Ctrl\+C/)
        expect(ttyRun.stdout).toContain("Prompt copied to the clipboard")

        // TTY non-zero exit recovery block uses cli-theme ANSI styling
        const ttyFail = await invokeTriage(
            ["--agent", "codex"],
            {
                project,
                env: { COLORTERM: "truecolor", CODEX_HOME: "/home/alice/.codex" },
                homedir: "/home/alice",
                sessionRoot: sessions,
                detectCommand: (cmd) => (cmd === "codex" ? "/usr/bin/codex" : undefined),
                spawnSession: async () => 3,
            },
            { isTTY: true, columns: 80, rows: 24, depth: 24 },
        )
        expect(ttyFail.code).toBe(1)
        expect(ttyFail.stdout).toContain("\x1b[")
        expect(ttyFail.stdout).toContain("Codex exited with code 3")
        expect(ttyFail.stdout).toContain("~/.codex")

        // Backtick-quoted path in buildTriageLaunchPrompt keeps Windows spaces unambiguous
        const spacePrompt = buildTriageLaunchPrompt(
            "C:\\Users\\Alice Smith\\AppData\\Local\\Temp\\fluxerly-triage-1\\triage-prompt.md",
            true,
        )
        expect(spacePrompt).toContain(
            "`C:\\Users\\Alice Smith\\AppData\\Local\\Temp\\fluxerly-triage-1\\triage-prompt.md`",
        )
    })

    test("detects catalogued SDK codes, enriches context facts, hardens --out targets and supports --timeout, --debug, --out and --json", async () => {
        // Direct detectSdkCodes coverage across NDJSON, pretty logs, errors, families and priority sorting
        const detected = detectSdkCodes([
            [
                '{"time":"2026-12-01T00:00:00.000Z","level":"debug","category":"rest","code":"rest.request","message":"GET /guilds"}',
                '{"time":"2026-12-01T00:00:01.000Z","level":"error","category":"lifecycle","code":"lifecycle.connectionEnded","message":"Stopped","error":{"origin":"provider","name":"AuthenticationError","message":"Bad token","code":"auth.rejected"}}',
                "2026-12-01 00:00:02.000 WARN  events     [events.overflow] Queue full",
                "    EventOverflowError [events.overflow]: Queue full",
                "    GuildOperationError [guild.rejected]: Missing permission",
                "    ConnectionError [connection.gateway.closed]: Closed 4004",
                "    [not.a.real.sdk.code] Ignored noise",
            ].join("\n"),
        ])
        expect(detected.some((item) => item.code === "not.a.real.sdk.code")).toBe(false)
        expect(detected.find((item) => item.code === "auth.rejected")?.kind).toBe("error")
        expect(detected.find((item) => item.code === "guild.rejected")?.summary).toContain("Fluxer refused the request")
        expect(detected.find((item) => item.code === "connection.gateway.closed")?.errorClass).toBe("ConnectionError")
        expect(detected.find((item) => item.code === "events.overflow" && item.kind === "log")?.count).toBe(1)
        expect(detected.find((item) => item.code === "events.overflow" && item.kind === "error")?.count).toBe(1)
        // Errors and error logs sort ahead of debug logs such as rest.request
        expect(detected.findIndex((item) => item.code === "auth.rejected")).toBeLessThan(
            detected.findIndex((item) => item.code === "rest.request"),
        )

        // Enriched project with tsconfig.json (including private paths that MUST NOT leak), proxy with credentials, NODE_OPTIONS and CLI/SDK version mismatch
        const project = makeBotProject()
        writeFileSync(
            join(project, "tsconfig.json"),
            `{
                // JSONC comment
                "extends": "/home/alice/configs/tsconfig.base.json",
                "compilerOptions": {
                    "module": "NodeNext",
                    "moduleResolution": "NodeNext",
                    "target": "ES2024",
                    "strict": true,
                    "noEmit": true,
                    "erasableSyntaxOnly": true,
                    "verbatimModuleSyntax": true,
                    "types": ["node"],
                    "rootDir": "/home/alice/private-root-dir",
                    "paths": { "@private/*": ["/home/alice/secret-workspace/*"] },
                }
            }`,
        )
        const traceCalls: { readonly timeoutMs: number; readonly debug?: string | undefined }[] = []
        const briefPath = join(project, "reports", "triage-brief.md")
        const sessions = makeTempDir("fluxerly-triage-out-sessions-")

        const outRes = await invokeTriage(
            [
                "--out",
                briefPath,
                "--run",
                "node bot.js",
                "--timeout",
                "45s",
                "--debug",
                "rest,gateway,ratelimit",
                "403 when editing role",
            ],
            {
                project,
                env: {
                    HTTPS_PROXY: "http://proxy-user:proxy-secret-pass@proxy.example.com:8080/internal?key=abc",
                    NO_PROXY: "localhost,internal.corp",
                    NODE_OPTIONS: "--max-old-space-size=4096 --import /home/alice/preload.js",
                },
                platform: process.platform,
                nodeVersion: "26.13.1",
                homedir: "/home/alice",
                sessionRoot: sessions,
                runTraceCommand: async (command, opts) => {
                    traceCalls.push({ timeoutMs: opts.timeoutMs, debug: opts.env.FLUXERLY_DEBUG })
                    return {
                        command,
                        exitCode: 1,
                        signal: null,
                        timedOut: false,
                        durationMs: 142,
                        output: "[rest.rejected] HTTP 403\n    GuildOperationError [guild.rejected]: Missing permission\n",
                        truncated: false,
                    }
                },
            },
        )
        expect(outRes.code).toBe(0)
        expect(traceCalls).toEqual([{ timeoutMs: 45_000, debug: "rest,gateway,ratelimit" }])
        expect(readdirSync(sessions)).toEqual([])
        expect(outRes.stdout).toContain("Wrote redacted triage brief")
        expect(existsSync(briefPath)).toBe(true)
        if (process.platform !== "win32") {
            expect(statSync(briefPath).mode & 0o777).toBe(0o600)
        }
        const brief = readFileSync(briefPath, "utf8")
        // oxlint-disable-next-line no-control-regex -- Verifies --out brief has zero ANSI escapes
        expect(brief).not.toMatch(/\x1b\[/)
        expect(brief).toContain("# Fluxerly triage playbook")
        expect(brief).toContain("Version mismatch warning:")
        expect(brief).toContain("Installed @neontechspace/fluxerly version: 1003.0.0 (declared ^1003.0.0)")
        expect(brief).toContain("Installed effect version: 4.1.5 (declared ^4.1.5)")
        expect(brief).toContain("tsconfig.json extends: ~/configs/tsconfig.base.json")
        expect(brief).toContain("module=NodeNext")
        expect(brief).toContain("erasableSyntaxOnly=true")
        expect(brief).not.toContain("private-root-dir")
        expect(brief).not.toContain("secret-workspace")
        expect(brief).toContain("Proxy environment: HTTPS_PROXY=http://proxy.example.com:8080, NO_PROXY=set")
        expect(brief).not.toContain("proxy-user")
        expect(brief).not.toContain("proxy-secret-pass")
        expect(brief).toContain("NODE_OPTIONS: set (--max-old-space-size=4096 --import ~/preload.js)")
        expect(brief).toContain("## Detected SDK codes")
        expect(brief).toContain("`guild.rejected`")
        expect(brief).toContain("`rest.rejected`")
        expect(brief).toContain("FLUXERLY_DEBUG: rest,gateway,ratelimit")
        expect(brief).toContain("Duration: 142 ms")

        // --out refuses sensitive filenames
        for (const sensitiveTarget of [".env", ".npmrc", "auth.json", ".ssh/brief.md"]) {
            const badOut = await invokeTriage(["--out", sensitiveTarget], { project })
            expect(badOut.code, sensitiveTarget).toBe(1)
            expect(badOut.stderr, sensitiveTarget).toContain("credential or secret file")
        }

        // --out rejects dangling symlinks, existing symlinks, symlinked sensitive ancestors, directories and FIFOs
        const danglingTarget = join(project, "never-create.env")
        const danglingLink = join(project, "dangling-brief.md")
        symlinkSync(danglingTarget, danglingLink)
        const danglingRes = await invokeTriage(["--out", danglingLink], { project })
        expect(danglingRes.code).toBe(1)
        expect(danglingRes.stderr).toContain("symbolic link")
        expect(existsSync(danglingTarget)).toBe(false)

        const existingRegular = join(project, "existing.md")
        writeFileSync(existingRegular, "keep-me\n")
        if (process.platform !== "win32") chmodSync(existingRegular, 0o644)
        const existingLink = join(project, "existing-link.md")
        symlinkSync(existingRegular, existingLink)
        const existingLinkRes = await invokeTriage(["--out", existingLink], { project })
        expect(existingLinkRes.code).toBe(1)
        expect(existingLinkRes.stderr).toContain("symbolic link")
        expect(readFileSync(existingRegular, "utf8")).toBe("keep-me\n")
        if (process.platform !== "win32") expect(statSync(existingRegular).mode & 0o777).toBe(0o644)

        // --out keeps an existing file and refuses it before --run starts anything, and also keeps one created meanwhile
        const lateFile = join(project, "late.md")
        const traced: string[] = []
        const runTraceCommand = async (command: string) => {
            traced.push(command)
            writeFileSync(lateFile, "keep-me\n")
            return { command, exitCode: 0, signal: null, timedOut: false, output: "", truncated: false }
        }
        for (const target of [existingRegular, lateFile]) {
            const res = await invokeTriage(["--out", target, "--run", "node bot.js"], { project, runTraceCommand })
            expect(res.code, target).toBe(1)
            expect(res.stderr, target).toContain("already exists")
            expect(readFileSync(target, "utf8"), target).toBe("keep-me\n")
        }
        expect(traced).toHaveLength(1)

        const sshDir = join(project, ".ssh")
        mkdirSync(sshDir, { recursive: true })
        const sshAlias = join(project, "safe-alias")
        symlinkSync(sshDir, sshAlias)
        const nestedViaSymlink = join(sshAlias, "new-sub", "brief.md")
        const ancestorRes = await invokeTriage(["--out", nestedViaSymlink], { project })
        expect(ancestorRes.code).toBe(1)
        expect(ancestorRes.stderr).toContain("credential or secret file")
        expect(existsSync(join(sshDir, "new-sub"))).toBe(false)

        const dirOutRes = await invokeTriage(["--out", join(project, "reports")], { project })
        expect(dirOutRes.code).toBe(1)
        expect(dirOutRes.stderr).toContain("directory")

        if (process.platform !== "win32") {
            const fifoPath = join(project, "out.fifo")
            execFileSync("mkfifo", [fifoPath])
            const fifoRes = await invokeTriage(["--out", fifoPath], { project })
            expect(fifoRes.code).toBe(1)
            expect(fifoRes.stderr).toContain("not a regular file")
        }

        // --json emits pure ANSI-free schemaVersion: 1 JSON envelope even on a truecolor TTY
        const jsonRes = await invokeTriage(
            ["--json", "--run", "node bot.js", "--debug", "gateway", "gateway drops"],
            {
                project,
                env: {
                    COLORTERM: "truecolor",
                    HTTPS_PROXY: "http://alice:pass@proxy.example.com:8080",
                },
                nodeVersion: "26.13.1",
                homedir: "/home/alice",
                sessionRoot: sessions,
                runTraceCommand: async (command) => ({
                    command,
                    exitCode: 0,
                    signal: null,
                    timedOut: false,
                    durationMs: 37,
                    output: "[gateway.dispatchRejected] invalid field\n",
                    truncated: false,
                }),
            },
            { isTTY: true, columns: 80, rows: 24, depth: 24 },
        )
        expect(jsonRes.code).toBe(0)
        expect(jsonRes.stderr).toBe("")
        expect(readdirSync(sessions)).toEqual([])
        // oxlint-disable-next-line no-control-regex -- Verifies --json output has zero ANSI escapes
        expect(jsonRes.stdout).not.toMatch(/\x1b\[/)
        const envelope = JSON.parse(jsonRes.stdout) as TriageJsonEnvelope
        expect(envelope.schemaVersion).toBe(1)
        expect(envelope.facts.sdkVersionMismatch).toBe(true)
        expect(envelope.facts.declaredDependencies.fluxerly).toBe("^1003.0.0")
        expect(envelope.facts.tsConfig?.compilerOptions?.module).toBe("NodeNext")
        expect(envelope.facts.runtimeHints.proxies).toEqual([
            { variable: "HTTPS_PROXY", value: "http://proxy.example.com:8080" },
        ])
        expect(envelope.doctor.ok).toBe(true)
        expect(envelope.detectedCodes.map((entry) => entry.code)).toEqual(["gateway.dispatchRejected"])
        expect(envelope.reportedProblem).toBe("gateway drops")
        expect(envelope.trace).toMatchObject({
            command: "node bot.js",
            debug: "gateway",
            exitCode: 0,
            durationMs: 37,
        })
        expect(envelope.log).toBeNull()
    })
})

test("triage reports optional file presence without claiming the credentials passed", async () => {
    for (const present of [true, false]) {
        const project = makeBotProject(present ? { envSecret: "" } : {})
        const result = await invokeTriage(["--json"], {
            project,
            env: present ? {} : { FLUXER_BOT_TOKEN: "synthetic-marker" },
        })
        const { doctor } = JSON.parse(result.stdout) as TriageJsonEnvelope
        expect(doctor.checks.some((c) => c.id === "env-token")).toBe(false)
        const file = doctor.checks.find((c) => c.id === "env-file")
        expect(file?.status).toBe("pass")
        expect(file?.message).toContain(present ? "present" : "absent")
        expect(file?.message).toMatch(/not checked/i)
        expect(result.stdout).not.toContain("synthetic-marker")
    }
})

test("simulator log prefixes and parenthesized codes lead the portable evidence", async () => {
    const project = makeBotProject()
    const runTraceCommand = async (command: string) => ({
        command,
        exitCode: 1,
        signal: null,
        timedOut: false,
        truncated: false,
        output: "[failure] commands.failed: ping broke\n  Error: GuildOperationError (guild.rejected): permission denied\n[warn] rest.rejected: failed\n",
    })
    const args = ["--run", "fluxerly simulate --script ping.txt --strict", "no ping reply"]
    const json = await invokeTriage(["--json", ...args], { project, runTraceCommand })
    const data = JSON.parse(json.stdout) as TriageJsonEnvelope
    expect(data.detectedCodes.map((c) => c.code)).toEqual(
        expect.arrayContaining(["commands.failed", "guild.rejected", "rest.rejected"]),
    )
    expect(data.evidence.failure).toContain("ping broke")
    expect(data.evidence.next.length).toBeGreaterThan(0)
    const printed = await invokeTriage(["--print", ...args], { project, runTraceCommand })
    expect((await invokeTriage(["--out", "bundle.md", ...args], { project, runTraceCommand })).code).toBe(0)
    for (const brief of [printed.stdout, readFileSync(join(project, "bundle.md"), "utf8")]) {
        const context = brief.indexOf("## Environment")
        const evidence = brief.slice(0, context)
        for (const fact of ["no ping reply", "ping broke", "commands.failed", data.evidence.next[0]!])
            expect(evidence).toContain(fact)
        expect(brief.indexOf("# Fluxerly triage playbook")).toBeGreaterThan(context)
        expect(brief).not.toContain("triage-context.md")
    }
})

test("a pipe, a model name and unattended input never select an agent", async () => {
    const project = makeBotProject()
    const sessions = makeTempDir()
    let calls = 0
    for (const args of [[], ["--model", "example"], ["--log", "-"]]) {
        const input = new PassThrough()
        input.end("test output\n")
        const result = await invokeTriage(args, {
            project,
            input,
            sessionRoot: sessions,
            detectCommand: (cmd) => (cmd === "agy" ? "/fixture/agy" : undefined),
            spawnSession: async () => {
                calls++
                return 0
            },
        })
        expect(result.code).toBe(1)
        expect(result.stderr).toContain("--agent")
    }
    expect(calls).toBe(0)
    expect(readdirSync(sessions)).toEqual([])
})

test("local log reading retains a crash before 300 KB of noise and distinguishes children and repeats", async () => {
    const project = makeTempDir()
    const row = (code: string, child: string, fields: object) =>
        JSON.stringify({
            time: "2026-10-15T08:08:50.600Z",
            category: "supervisor",
            code: `supervisor.${code}`,
            fields: { child, shards: "0", ...fields },
        })
    const log = [
        row("exit", "one", { exitCode: 7 }),
        row("restart", "two", { restarts: 1, delayMs: 25 }),
        row("crash", "one", { restarts: 1 }),
        row("exit", "one", { exitCode: 7, repeated: 1 }),
        "x".repeat(300000),
    ].join("\n")
    writeFileSync(join(project, "night.log"), log)
    const args = ["--log", "night.log", "--log-only"]
    const result = await invokeTriage([...args, "--json"], {
        project,
        detectCommand: () => {
            throw new Error("Agent detection attempted")
        },
    })
    const data = JSON.parse(result.stdout)
    expect(data).toMatchObject({
        startByte: 0,
        events: 3,
        crashes: 1,
        summaries: 1,
        timeline: [{ child: "one" }, { child: "two" }, { child: "one" }, { child: "one", summary: true }],
    })
    expect(data.detectedCodes).toContainEqual(expect.objectContaining({ code: "supervisor.exit", count: 1 }))
    expect(data.doctor).toBeUndefined()
    const input = new PassThrough()
    input.end("x".repeat(1100000) + "\n" + log)
    const piped = await invokeTriage(["--log", "-", "--log-only", "--json"], { project, input })
    expect(JSON.parse(piped.stdout)).toMatchObject({ startByte: 1100001, crashes: 1 })
    for (const flags of [
        ["--agent", "other"],
        ["--run", "node bot.js"],
    ])
        expect((await invokeTriage([...args, ...flags], { project })).code).toBe("usage")
})

test("the timeline reads the readable log too and points at the child that was given up on, not at the last one to exit", async () => {
    const project = makeTempDir()
    const { prettyLine } = await import("../../src/internal/logging.js")
    const row = (time: string, level: "info" | "warn" | "error", code: string, child: string, fields: object) => ({
        time: `2026-12-30T${time}Z`,
        level,
        category: "supervisor" as const,
        code,
        message: `Child ${child} changed`,
        fields: { child, shards: "0,1", ...fields },
    })
    const records = [
        row("02:11:03.120", "warn", "supervisor.exit", "tickets", { exitCode: 7, signal: null }),
        row("02:11:03.124", "warn", "supervisor.restart", "tickets", {
            restarts: 1,
            delayMs: 1500,
            budgetReset: false,
        }),
        row("02:12:02.906", "warn", "supervisor.exit", "tickets", { exitCode: 7, signal: null }),
        row("02:12:02.909", "error", "supervisor.crash", "tickets", { exitCode: 7, signal: null, restarts: 1 }),
        row("02:12:04.000", "info", "supervisor.exit", "welcome", { exitCode: 0, signal: null }),
    ]
    const told = async (lines: readonly string[]) => {
        writeFileSync(join(project, "night.log"), lines.join("\n"))
        const { stdout } = await invokeTriage(["--log", "night.log", "--log-only"], { project })
        return stdout
    }
    const structured = await told(records.map((entry) => JSON.stringify(entry)))
    expect(structured).toContain("The supervisor gave up on tickets\n")
    expect(structured).toContain("times in UTC")
    expect(structured).toContain("02:11:03.124   Restart 1 in 1.5 s\n")
    expect(structured).toContain("Look at what tickets wrote just before 02:12:02.906\n")
    const clocks = (text: string) =>
        text.replaceAll(/\d\d(?=:\d\d:\d\d\.\d{3})/g, "hh").replaceAll(/\d{4}-\d\d-\d\d/g, "day")
    for (const color of [false, true]) {
        const plain = await told(records.map((entry) => prettyLine(entry as never, color)))
        expect(clocks(plain)).toBe(clocks(structured).replaceAll("times in UTC", "times as logged"))
    }
})

test("a long night is told from its end, and its last exit is the one to look at", async () => {
    const project = makeTempDir()
    const row = (minute: number, code: string, fields: object) =>
        JSON.stringify({
            time: new Date(Date.UTC(2026, 11, 30, 18, minute)).toISOString(),
            level: "warn",
            category: "supervisor",
            code: `supervisor.${code}`,
            fields: { child: "tickets", shards: "0", ...fields },
        })
    const lines = Array.from({ length: 60 }, (_, index) => [
        row(index, "exit", { exitCode: 7 }),
        row(index, "restart", { restarts: index + 1, delayMs: 1000 }),
    ]).flat()
    writeFileSync(
        join(project, "night.log"),
        [...lines, row(82, "exit", { exitCode: 7 }), row(82, "crash", { restarts: 60 })].join("\n"),
    )
    const { stdout } = await invokeTriage(["--log", "night.log", "--log-only"], { project })
    expect(stdout).toContain("98 earlier records left out")
    expect(stdout).toContain("Out of restarts after 60")
    expect(stdout).toContain("Look at what tickets wrote just before 19:22:00.000\n")
    const report = JSON.parse((await invokeTriage(["--log", "night.log", "--log-only", "--json"], { project })).stdout)
    expect(report).toMatchObject({ events: 122, crashes: 1, lost: "tickets" })
    expect(report.timeline).toHaveLength(80)
    expect(report.timeline.at(-1).code).toBe("supervisor.crash")
})

test("a code named in a bot's own words counts, a path or a method call does not", () => {
    const codes = (text: string) => detectSdkCodes([text]).map((item) => item.code)
    expect(codes("23:10 login failed: auth.rejected")).toEqual(["auth.rejected"])
    expect(codes("The bot stopped with auth.rejected.")).toEqual(["auth.rejected"])
    expect(codes("open /srv/auth.rejected and client.auth.rejected and auth.rejected()")).toEqual([])
    expect(detectSdkCodes(["[auth.rejected] auth.rejected"])[0]!.count).toBe(1)
})

test("saved permission findings use the preflight formatter without live or project checks", async () => {
    const project = makeTempDir()
    const problem = {
        kind: "missingChannelPermissions",
        channelId: "500",
        feature: "ping",
        missingPermissions: ["SendMessages"],
    } as const
    const file = join(project, "access.json")
    writeFileSync(
        file,
        JSON.stringify({
            ok: false,
            guildId: "100",
            missingPermissions: ["SendMessages"],
            unmanageableRoleIds: [],
            problems: [problem],
        }),
    )
    const result = await invokeTriage(["--preflight", "access.json", "--json"], { project })
    const { formatPreflightFix } = await import("../../src/preflight.js")
    expect(JSON.parse(result.stdout)).toMatchObject({
        guildId: "100",
        currentPermissionsChecked: false,
        findings: [
            { channelId: "500", missing: ["SendMessages"], fix: formatPreflightFix(problem, { useMentions: false }) },
        ],
    })
    writeFileSync(file, JSON.stringify({ ok: true, guildId: "100", problems: [problem] }))
    expect((await invokeTriage(["--preflight", "access.json"], { project })).code).toBe(1)
    writeFileSync(join(project, ".env"), "SYNTHETIC_MARKER")
    expect((await invokeTriage(["--preflight", ".env"], { project })).stderr).not.toContain("SYNTHETIC_MARKER")
})
