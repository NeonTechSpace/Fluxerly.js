import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, test, vi } from "vitest"
import { runCli } from "../../src/cli.js"
import { visibleLength, stripAnsi } from "../../src/internal/cli-theme.js"
import { nodeEngineRange } from "../../src/internal/node-support.js"
import { captureCliStreams, sdkRoot, sdkVersion, useTempDirs } from "../support/cli-harness.js"

const originalProcessVersions = Object.getOwnPropertyDescriptor(process, "versions")!
const temporaryDir = useTempDirs("fluxerly-cli-test-")

afterEach(() => {
    Object.defineProperty(process, "versions", originalProcessVersions)
})

const captureStreams = () => captureCliStreams()

describe("fluxerly CLI dispatch, help, version and option syntax", () => {
    test.each(["--help", "-h"])("global %s prints usage to stdout and exits 0", async (flag) => {
        const streams = captureStreams()
        const code = await runCli([flag], {
            ...streams,
            project: temporaryDir(),
            packageRoot: sdkRoot,
            env: {},
            platform: "linux",
        })
        expect(code).toBe(0)
        expect(streams.stderr()).toBe("")
        const out = streams.stdout()
        for (const command of [
            "init",
            "agents",
            "doctor",
            "audit",
            "verify",
            "simulate",
            "dev",
            "codes",
            "triage",
            "invite",
        ])
            expect(out).toContain(command)
        // The per-command help cases below cover the option lists
        expect(out).toContain("fluxerly <command> --help")
        expect(out).not.toContain("--instance")
        expect(out).not.toMatch(/\byour\b/i)
    })

    test.each(["--version", "-v"])("global %s prints the package version to stdout and exits 0", async (flag) => {
        const streams = captureStreams()
        const code = await runCli([flag], {
            ...streams,
            project: temporaryDir(),
            packageRoot: sdkRoot,
            env: {},
            platform: "linux",
        })
        expect(code).toBe(0)
        expect(streams.stderr()).toBe("")
        expect(streams.stdout().trim()).toBe(sdkVersion)
    })

    test.each([
        ["missing command", []],
        ["unknown command", ["nonexistent"]],
    ])("%s exits 1 and writes error and usage to stderr", async (_, argv) => {
        const streams = captureStreams()
        const code = await runCli(argv, {
            ...streams,
            project: temporaryDir(),
            packageRoot: sdkRoot,
            env: {},
            platform: "linux",
        })
        expect(code).toBe(1)
        expect(streams.stdout()).toBe("")
        expect(streams.stderr()).toContain("fluxerly <command>")
    })

    test.each([
        ["init", "--example"],
        ["agents", "--dir"],
        ["doctor", "--dir"],
        ["audit", "--script"],
        ["verify", "--instance"],
        ["simulate", "--persona"],
        ["dev", "--port"],
        ["codes", "--json"],
        ["triage", "--print"],
        ["invite", "--from"],
    ] as const)("subcommand %s supports --help and -h on stdout with exit 0 without side effects", async (cmd, opt) => {
        for (const flag of ["--help", "-h"]) {
            const project = temporaryDir()
            const streams = captureStreams()
            const code = await runCli([cmd, flag], {
                ...streams,
                project,
                packageRoot: sdkRoot,
                env: {},
                platform: "linux",
            })
            expect(code, `${cmd} ${flag}`).toBe(0)
            expect(streams.stderr(), `${cmd} ${flag}`).toBe("")
            expect(streams.stdout(), `${cmd} ${flag}`).toContain(`fluxerly ${cmd}`)
            expect(streams.stdout(), `${cmd} ${flag}`).toContain(opt)
            expect(readdirSync(project)).toEqual([])
        }
    })

    test("supports --flag=value across all five subcommands", async () => {
        const root = temporaryDir()

        // init --template=ts --dir=bot-eq --pm=pnpm --no-install
        const initStreams = captureStreams()
        expect(
            await runCli(["init", "--template=ts", "--dir=bot-eq", "--pm=pnpm", "--no-install"], {
                ...initStreams,
                project: root,
                packageRoot: sdkRoot,
                nodeVersion: "22.22.2",
                env: {},
                platform: "linux",
            }),
        ).toBe(0)
        expect(initStreams.stderr()).toBe("")
        expect(initStreams.stdout()).not.toContain("Warning: Node.js")
        const botDir = join(root, "bot-eq")
        expect(existsSync(join(botDir, "bot.ts"))).toBe(true)
        expect(readFileSync(join(botDir, "AGENTS.md"), "utf8")).toContain("pnpm exec fluxerly agents")

        // agents --target=all creates all 5 targets
        const agentsDir = temporaryDir()
        const agentsStreams = captureStreams()
        expect(
            await runCli(["agents", "--target=all"], {
                ...agentsStreams,
                project: agentsDir,
                packageRoot: sdkRoot,
                env: {},
                platform: "linux",
            }),
        ).toBe(0)
        expect(agentsStreams.stderr()).toBe("")
        expect(existsSync(join(agentsDir, "AGENTS.md"))).toBe(true)
        expect(existsSync(join(agentsDir, ".agents/skills/fluxerly/SKILL.md"))).toBe(true)
        expect(existsSync(join(agentsDir, ".cursor/rules/fluxerly.mdc"))).toBe(true)
        expect(existsSync(join(agentsDir, "CLAUDE.md"))).toBe(true)
        expect(existsSync(join(agentsDir, "GEMINI.md"))).toBe(true)
        expect(existsSync(join(agentsDir, ".github/copilot-instructions.md"))).toBe(true)

        // doctor --dir=bot-eq --json checks the targeted folder, not root
        writeFileSync(
            join(botDir, "package.json"),
            JSON.stringify({
                type: "module",
                dependencies: { "@neontechspace/fluxerly": "1003.0.0" },
                devDependencies: { typescript: "7.0.2", "@types/node": "26.6.7" },
            }),
        )
        const doctorStreams = captureStreams()
        expect(
            await runCli(["doctor", "--dir=bot-eq", "--json"], {
                ...doctorStreams,
                project: root,
                packageRoot: sdkRoot,
                nodeVersion: "26.13.1",
                env: {},
                platform: "linux",
            }),
        ).toBe(0)
        expect(doctorStreams.stderr()).toBe("")
        const report = JSON.parse(doctorStreams.stdout()) as { ok: boolean; checks: { id: string; status: string }[] }
        expect(report.ok).toBe(true)
        expect(report.checks.find((check) => check.id === "esm")?.status).toBe("pass")

        // invite --permissions=... --instance=...
        const inviteStreams = captureStreams()
        expect(
            await runCli(
                [
                    "invite",
                    "123456789012345678",
                    "--permissions=ViewChannel,SendMessages",
                    "--instance=https://chat.example.com/",
                ],
                {
                    ...inviteStreams,
                    project: root,
                    packageRoot: sdkRoot,
                    env: {},
                    platform: "linux",
                },
            ),
        ).toBe(0)
        expect(inviteStreams.stderr()).toBe("")
        expect(inviteStreams.stdout().trim()).toBe(
            "https://chat.example.com/oauth2/authorize?client_id=123456789012345678&scope=bot&permissions=3072",
        )

        // triage --print --dir=bot-eq --log=run.log (plus -- --help as literal problem text)
        writeFileSync(join(botDir, "run.log"), "Authorization: Bot secret-inline-log-token\nline ok\n")
        const triageStreams = captureStreams()
        expect(
            await runCli(["triage", "--print", "--dir=bot-eq", "--log=run.log", "--", "--help"], {
                ...triageStreams,
                project: root,
                packageRoot: sdkRoot,
                nodeVersion: "26.13.1",
                env: {},
                platform: "linux",
            }),
        ).toBe(0)
        expect(triageStreams.stderr()).toBe("")
        expect(triageStreams.stdout()).toContain("line ok")
        expect(triageStreams.stdout()).toContain("--help")
        expect(triageStreams.stdout()).not.toContain("secret-inline-log-token")
    })

    test.each([
        ["init", "--template="],
        ["init", "--example="],
        ["init", "--dir="],
        ["init", "--pm="],
        ["init", "--no-install=true"],
        ["agents", "--target="],
        ["agents", "--dir="],
        ["agents", "--check=true"],
        ["agents", "--print=1"],
        ["doctor", "--dir="],
        ["doctor", "--json=true"],
        ["doctor", "--strict=true"],
        ["verify", "--dir="],
        ["verify", "--instance="],
        ["verify", "--timeout="],
        ["verify", "--json=true"],
        ["simulate", "--dir="],
        ["simulate", "--mode="],
        ["simulate", "--persona="],
        ["simulate", "--script="],
        ["simulate", "--export="],
        ["simulate", "--debug=true"],
        ["dev", "--dir="],
        ["dev", "--port="],
        ["dev", "--mode="],
        ["dev", "--persona="],
        ["dev", "--debug=true"],
        ["dev", "--no-open=true"],
        ["codes", "--kind="],
        ["codes", "--json=true"],
        ["triage", "--agent="],
        ["triage", "--model="],
        ["triage", "--dir="],
        ["triage", "--log="],
        ["triage", "--run="],
        ["triage", "--print=true"],
        ["invite", "123456789012345678", "--permissions="],
        ["invite", "123456789012345678", "--from="],
        ["invite", "123456789012345678", "--instance="],
    ])("rejects empty or invalid inline option %s %s with exit 1", async (...argv) => {
        const project = temporaryDir()
        const streams = captureStreams()
        const code = await runCli(argv, {
            ...streams,
            project,
            packageRoot: sdkRoot,
            env: {},
            platform: "linux",
        })
        expect(code).toBe(1)
        expect(streams.stdout()).toBe("")
        expect(streams.stderr()).toContain(`fluxerly ${argv[0]}`)
    })

    test("doctor --dir fails cleanly when the target folder does not exist or is a file", async () => {
        const root = temporaryDir()
        mkdirSync(join(root, "existing"))
        writeFileSync(join(root, "not-a-dir.json"), "{}\n")
        const streams = captureStreams()
        const code = await runCli(["doctor", "--dir", "does-not-exist"], {
            ...streams,
            project: root,
            packageRoot: sdkRoot,
            env: {},
            platform: "linux",
        })
        expect(code).toBe(1)
        expect(streams.stdout()).toBe("")
        expect(streams.stderr()).toContain("does-not-exist")

        const fileStreams = captureStreams()
        const fileCode = await runCli(["doctor", "--dir", "not-a-dir.json"], {
            ...fileStreams,
            project: root,
            packageRoot: sdkRoot,
            env: {},
            platform: "linux",
        })
        expect(fileCode).toBe(1)
        expect(fileStreams.stdout()).toBe("")
        expect(fileStreams.stderr()).toContain("not a directory")
    })

    test.each(["audit", "simulate", "dev"])("%s rejects unsupported Node.js before loading a bot", async (command) => {
        const streams = captureStreams()
        const code = await runCli([command], {
            ...streams,
            project: temporaryDir(),
            packageRoot: sdkRoot,
            nodeVersion: "22.22.1",
            env: {},
        })
        expect(code).toBe(1)
        expect(streams.stderr()).toContain("22.22.1")
        expect(streams.stderr()).toContain(nodeEngineRange)
    })

    test("doctor --help documents --strict and CLI diagnostics run on unsupported Node.js versions", async () => {
        const root = temporaryDir()
        writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module" }))

        const doctorHelp = captureStreams()
        expect(
            await runCli(["doctor", "--help"], {
                ...doctorHelp,
                project: root,
                packageRoot: sdkRoot,
                env: {},
                platform: "linux",
            }),
        ).toBe(0)
        expect(doctorHelp.stdout()).toContain("--strict")

        // Simulate a live older Node.js runtime and freshly import cli.js to confirm no eager top-level throw occurs
        Object.defineProperty(process, "versions", {
            ...originalProcessVersions,
            value: { ...process.versions, node: "22.12.0" },
        })
        vi.resetModules()
        const { runCli: runCliOnOldNode } = await import("../../src/cli.js")

        const helpStreams = captureStreams()
        expect(
            await runCliOnOldNode(["--help"], {
                ...helpStreams,
                project: root,
                packageRoot: sdkRoot,
                env: {},
                platform: "linux",
            }),
        ).toBe(0)
        expect(helpStreams.stdout()).toContain("fluxerly <command>")

        const versionStreams = captureStreams()
        expect(
            await runCliOnOldNode(["--version"], {
                ...versionStreams,
                project: root,
                packageRoot: sdkRoot,
                env: {},
                platform: "linux",
            }),
        ).toBe(0)
        expect(versionStreams.stdout().trim()).toBe(sdkVersion)

        const inviteStreams = captureStreams()
        expect(
            await runCliOnOldNode(["invite", "123456789012345678"], {
                ...inviteStreams,
                project: root,
                packageRoot: sdkRoot,
                env: {},
                platform: "linux",
            }),
        ).toBe(0)
        expect(inviteStreams.stdout().trim()).toBe(
            "https://fluxer.com/oauth2/authorize?client_id=123456789012345678&scope=bot",
        )

        const doctorStreams = captureStreams()
        expect(
            await runCliOnOldNode(["doctor"], {
                ...doctorStreams,
                project: root,
                packageRoot: sdkRoot,
                env: {},
                platform: "linux",
            }),
        ).toBe(1)
        expect(doctorStreams.stderr()).toBe("")
        expect(doctorStreams.stdout()).toMatch(/^FAIL .*Node\.js/m)
        expect(doctorStreams.stdout()).toContain("22.12.0")
        expect(doctorStreams.stdout()).toContain(nodeEngineRange)

        const triageStreams = captureStreams()
        expect(
            await runCliOnOldNode(["triage", "--print"], {
                ...triageStreams,
                project: root,
                packageRoot: sdkRoot,
                env: {},
                platform: "linux",
            }),
        ).toBe(0)
        expect(triageStreams.stdout()).toContain("[FAIL] (node)")

        const initHelpStreams = captureStreams()
        expect(
            await runCliOnOldNode(["init", "--help"], {
                ...initHelpStreams,
                project: root,
                packageRoot: sdkRoot,
                env: {},
                platform: "linux",
            }),
        ).toBe(0)
        expect(initHelpStreams.stdout()).toContain("fluxerly init")

        const codesStreams = captureStreams()
        expect(
            await runCliOnOldNode(["codes", "guild.rejected", "--json"], {
                ...codesStreams,
                project: root,
                packageRoot: sdkRoot,
                env: {},
                platform: "linux",
            }),
        ).toBe(0)
        expect(codesStreams.stderr()).toBe("")
        expect(JSON.parse(codesStreams.stdout())).toMatchObject({
            errors: [expect.objectContaining({ code: "guild.<reason>" })],
            reasons: [expect.objectContaining({ reason: "rejected" })],
        })

        const initStreams = captureStreams()
        expect(
            await runCliOnOldNode(["init", "--template=js", "--dir=old-node-bot", "--no-install"], {
                ...initStreams,
                project: root,
                packageRoot: sdkRoot,
                env: {},
                platform: "linux",
            }),
        ).toBe(0)
        expect(initStreams.stderr()).toBe("")
        expect(existsSync(join(root, "old-node-bot/bot.js"))).toBe(true)
        expect(initStreams.stdout()).toContain(nodeEngineRange)
        expect(initStreams.stdout()).toContain("22.12.0")
    })

    test("invite --instance rejects URLs with credentials without echoing the raw URL or password", async () => {
        for (const badInstance of [
            "https://bot-user:super-secret-pass-123@chat.example.com",
            "http://bot-user:super-secret-pass-456@chat.example.com:badport",
        ]) {
            const streams = captureStreams()
            const code = await runCli(["invite", "123456789012345678", "--instance", badInstance], {
                ...streams,
                project: temporaryDir(),
                packageRoot: sdkRoot,
                env: {},
                platform: "linux",
            })
            expect(code, badInstance).toBe(1)
            expect(streams.stdout(), badInstance).toBe("")
            expect(streams.stderr(), badInstance).toContain("Invalid --instance URL")
            expect(streams.stderr(), badInstance).not.toContain("super-secret-pass")
            expect(streams.stderr(), badInstance).not.toContain("bot-user")
        }
    })

    test("verify --help documents https://fluxer.com and --timeout <duration>", async () => {
        const streams = captureStreams()
        const code = await runCli(["verify", "--help"], {
            ...streams,
            project: temporaryDir(),
            packageRoot: sdkRoot,
            env: {},
            platform: "linux",
        })
        expect(code).toBe(0)
        expect(streams.stderr()).toBe("")
        expect(streams.stdout()).toContain("https://fluxer.com")
        expect(streams.stdout()).not.toContain("https://api.fluxer.app")
        expect(streams.stdout()).toContain("--timeout <duration>")
        expect(streams.stdout()).toContain("Sets the request timeout (for example 10s or 5000, default 10s)")
    })

    test("simulate --help documents --debug as lowering the log level for :logs", async () => {
        const streams = captureStreams()
        const code = await runCli(["simulate", "--help"], {
            ...streams,
            project: temporaryDir(),
            packageRoot: sdkRoot,
            env: {},
            platform: "linux",
        })
        expect(code).toBe(0)
        expect(streams.stderr()).toBe("")
        expect(streams.stdout()).toContain(
            "Lowers the simulated client's log level to debug so :logs captures Debug records",
        )
    })
})

test("a nearby command name replaces the help dump after a transposition", async () => {
    const streams = captureStreams()
    expect(await runCli(["doctro"], streams)).toBe(1)
    expect(streams.stderr()).toContain("fluxerly doctor")
    expect(streams.stderr()).not.toContain("--template")
})

test("a misspelled option names the one it meant instead of the whole help", async () => {
    for (const [args, meant] of [
        [["doctor", "--launc"], "--launch"],
        [["simulate", "--scirpt", "a.sim"], "--script"],
        [["triage", "--log-onyl", "--log", "night.log"], "--log-only"],
    ] as const) {
        const streams = captureStreams()
        expect(await runCli(args, streams)).toBe(1)
        expect(streams.stderr()).toMatch(new RegExp(`Did you mean ${meant}\\?\\n$`))
        expect(streams.stderr()).not.toContain("Usage:")
    }
    const unrelated = captureStreams()
    expect(await runCli(["doctor", "--nonsense"], unrelated)).toBe(1)
    expect(unrelated.stderr()).not.toContain("Did you mean")
    expect(unrelated.stderr()).toContain("Usage: fluxerly doctor")
    const report = captureStreams()
    expect(await runCli(["doctor", "--launc", "--json"], report)).toBe(1)
    expect(JSON.parse(report.stdout())).toMatchObject({
        ok: false,
        error: expect.stringContaining("Did you mean --launch?"),
    })
})

test("help and doctor fit narrow TTYs with and without ANSI color", async () => {
    for (const depth of [1, 24]) {
        for (const args of [["--help"], ["agents", "--help"], ["doctor", "--offline"]]) {
            const streams = captureCliStreams({ isTTY: true, columns: 60, depth })
            await runCli(args, { ...streams, project: temporaryDir(), env: {} })
            const lines = streams.stdout().split("\n")
            expect(lines.filter((line) => visibleLength(line) > 60)).toEqual([])
            const text = stripAnsi(streams.stdout())
            if (args.length === 1) expect(text.split("\n").filter((line) => /^  \w+\s+\S/.test(line))).toHaveLength(10)
            if (args[0] === "agents") expect(text).toContain("copilot|all")
            if (args[0] === "doctor") expect(text).toMatch(/^FAIL .*package\.json/m)
        }
    }
})

test.each([
    ["doctor", "--dir", "absent"],
    ["triage", "--log", "absent"],
    ["verify", "--dir", "absent"],
    ["simulate", "--script", "absent"],
    ["audit", "--dir", "absent"],
    ["codes", "--kind", "unknown"],
    ["invite", "--from", "absent"],
    ["agents", "--bad"],
    ["dev", "--bad"],
    ["init", "--bad"],
    ["doctro"],
])("JSON diagnostics for %s use stdout alone", async (...args) => {
    const streams = captureCliStreams({ isTTY: true, errorTTY: true, depth: 24 })
    const project = temporaryDir()
    expect(await runCli([...args, "--json"], { ...streams, project, env: {} })).toBe(1)
    expect(streams.stderr()).toBe("")
    expect(JSON.parse(streams.stdout())).toMatchObject({
        schemaVersion: 1,
        ok: false,
        error: expect.stringMatching(/\S/),
    })
    expect(readdirSync(project)).toEqual([])
})

test("suggestions preserve a quoted project folder for checks and repairs", async () => {
    const project = temporaryDir()
    const dir = "bot's $demo"
    mkdirSync(join(project, dir))
    for (const args of [
        ["doctor", "--offline"],
        ["doctro"],
        ["agents", "--check"],
        ["audit"],
        ["simulate"],
        ["dev"],
        ["verify"],
        ["triage", "--agent", "claude"],
    ]) {
        const streams = captureStreams()
        await runCli([...args, "--dir", dir], { ...streams, project, env: { PATH: "" }, platform: "linux" })
        const output = streams.stdout() + streams.stderr()
        const flag = String.raw`--dir 'bot'\''s $demo'`
        expect(output, args.join(" ")).toContain(flag)
        if (args[0] === "doctor") {
            expect(output).toContain(`fluxerly agents ${flag}`)
            expect(output).not.toContain("fluxerly triage")
            expect(output).toContain(`fluxerly init ${flag}`)
        }
    }
})

test("argument diagnostics mask URLs in plain text and JSON", async () => {
    const secret = "SYNTHETIC_ABC"
    for (const flags of [[], ["--json"]]) {
        const streams = captureStreams()
        expect(
            await runCli(["doctor", `git+https://user:${secret}@example.invalid/path`, ...flags], {
                ...streams,
                project: temporaryDir(),
                env: {},
            }),
        ).toBe(1)
        expect(streams.stderr() + streams.stdout()).not.toContain(secret)
        if (flags.length) expect(JSON.parse(streams.stdout()).error).toContain("example.invalid")
    }
})
