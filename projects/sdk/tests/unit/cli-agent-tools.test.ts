import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { fileURLToPath } from "node:url"
import { afterEach, expect, test } from "vitest"
import { checkAgentsSection, runAgentsCommand } from "../../src/internal/agents-section.js"
import { stripAnsi } from "../../src/internal/cli-theme.js"
import { inspectProject, runDoctor } from "../../src/internal/doctor-command.js"
import { parseInitArguments, runInit } from "../../src/internal/init-command.js"
import { runInvite } from "../../src/internal/invite-command.js"
import { writeStarterProject } from "../../src/internal/starter-project.js"

const sdk = fileURLToPath(new URL("../../", import.meta.url))
const directories: string[] = []

afterEach(() => {
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function temporary() {
    const directory = mkdtempSync(join(tmpdir(), "fluxerly-cli-tools-"))
    directories.push(directory)
    return directory
}

function capture() {
    const out = new PassThrough()
    const err = new PassThrough()
    let stdout = ""
    let stderr = ""
    out.on("data", (chunk: Buffer) => (stdout += chunk.toString()))
    err.on("data", (chunk: Buffer) => (stderr += chunk.toString()))
    return { output: out, errorOutput: err, stdout: () => stdout, stderr: () => stderr }
}

test("fluxerly init supports --dir, --pm and merging into an existing AGENTS.md", async () => {
    expect(parseInitArguments(["--template", "ts", "--dir", "my-bot", "--pm", "pnpm", "--no-install"])).toEqual({
        template: "ts",
        install: false,
        dir: "my-bot",
        manager: "pnpm",
    })
    expect(parseInitArguments(["--dir"])).toBe("invalid")
    expect(parseInitArguments(["--pm", "yarn"])).toBe("invalid")

    const root = temporary()
    const existingDir = join(root, "existing-bot")
    mkdirSync(existingDir)
    writeFileSync(join(existingDir, "AGENTS.md"), "# Team rules\n\nKeep code small\n")

    const streams = capture()
    const outcome = await runInit(["--template", "ts", "--dir", "existing-bot", "--pm", "pnpm", "--no-install"], {
        input: Object.assign(new PassThrough(), { isTTY: false }),
        output: streams.output,
        errorOutput: streams.errorOutput,
        project: root,
        packageRoot: sdk,
        userAgent: undefined,
    })
    expect(outcome).toBe(0)
    expect(existsSync(join(existingDir, "bot.ts"))).toBe(true)
    const agents = readFileSync(join(existingDir, "AGENTS.md"), "utf8")
    expect(agents).toContain("# Team rules")
    expect(agents).toContain("<!-- fluxerly:start -->")
    expect(agents).toContain("pnpm exec fluxerly agents")
})

test("fluxerly agents supports --check, --print, --target all (all 5 files) and individual tool targets", () => {
    const project = temporary()
    expect(checkAgentsSection(project, sdk)).toBe("missing")

    const missingCheck = capture()
    expect(runAgentsCommand(["--check"], { project, packageRoot: sdk, ...missingCheck })).toBe(1)

    const printed = capture()
    expect(runAgentsCommand(["--print"], { project, packageRoot: sdk, ...printed })).toBe(0)
    expect(printed.stdout()).toContain("<!-- fluxerly:start -->")
    expect(existsSync(join(project, "AGENTS.md"))).toBe(false)

    const all = capture()
    expect(runAgentsCommand(["--target", "all"], { project, packageRoot: sdk, ...all })).toBe(0)
    expect(existsSync(join(project, "AGENTS.md"))).toBe(true)
    expect(existsSync(join(project, ".agents/skills/fluxerly/SKILL.md"))).toBe(true)
    expect(readFileSync(join(project, ".cursor/rules/fluxerly.mdc"), "utf8")).toContain("alwaysApply: true")
    expect(readFileSync(join(project, "CLAUDE.md"), "utf8")).toContain("@AGENTS.md")
    expect(readFileSync(join(project, "GEMINI.md"), "utf8")).toContain("AGENTS.md")
    expect(checkAgentsSection(project, sdk)).toBe("current")

    const passCheck = capture()
    expect(runAgentsCommand(["--check"], { project, packageRoot: sdk, ...passCheck })).toBe(0)

    const single = temporary()
    const cursor = capture()
    expect(runAgentsCommand(["--target=cursor"], { project: single, packageRoot: sdk, ...cursor })).toBe(0)
    expect(readFileSync(join(single, ".cursor/rules/fluxerly.mdc"), "utf8")).toContain("alwaysApply: true")
    expect(existsSync(join(single, "CLAUDE.md"))).toBe(false)

    const claude = capture()
    expect(runAgentsCommand(["--target=claude"], { project: single, packageRoot: sdk, ...claude })).toBe(0)
    expect(readFileSync(join(single, "CLAUDE.md"), "utf8")).toContain("@AGENTS.md")

    const gemini = capture()
    expect(runAgentsCommand(["--target=gemini"], { project: single, packageRoot: sdk, ...gemini })).toBe(0)
    expect(readFileSync(join(single, "GEMINI.md"), "utf8")).toContain("AGENTS.md")
})

test("fluxerly doctor validates a healthy starter project and flags broken settings without leaking secrets", () => {
    const project = temporary()
    writeStarterProject(project, sdk, "ts", "pnpm")
    writeFileSync(
        join(project, "package.json"),
        JSON.stringify({
            type: "module",
            dependencies: { "@neontechspace/fluxerly": "1002.0.0" },
            devDependencies: { typescript: "7.0.2", "@types/node": "26.6.7" },
        }),
    )
    const secret = "fluxer-secret-never-print-me"
    writeFileSync(join(project, ".env"), `FLUXER_BOT_TOKEN=${secret}\n`)

    const healthy = capture()
    expect(runDoctor(["--json"], { project, packageRoot: sdk, nodeVersion: "26.13.1", ...healthy })).toBe(0)
    expect(healthy.stdout()).not.toContain(secret)
    const parsed = JSON.parse(healthy.stdout()) as {
        ok: boolean
        checks: { id: string; status: string; message: string }[]
    }
    expect(parsed.ok).toBe(true)
    expect(parsed.checks.find((check) => check.id === "agents")?.status).toBe("pass")
    expect(parsed.checks.find((check) => check.id === "env-token")?.status).toBe("pass")
    for (const check of parsed.checks) expect(check.message, check.id).toMatch(/^[A-Z]/)

    const broken = inspectProject(project, sdk, "22.12.0")
    expect(broken.ok).toBe(false)
    expect(broken.checks.find((check) => check.id === "node")?.status).toBe("fail")
})

test("fluxerly doctor recognizes common .gitignore patterns and string-safe JSONC in tsconfig.json", () => {
    for (const content of [
        "node_modules/\n.env*\n",
        "/node_modules\n.env\n",
        "/node_modules/\n*.env\n",
        "**/node_modules/\n/.env\n!.env.example\n",
    ]) {
        const project = temporary()
        writeFileSync(join(project, "package.json"), JSON.stringify({ type: "module" }))
        writeFileSync(join(project, ".gitignore"), content)
        const report = inspectProject(project, sdk, "26.13.1")
        expect(report.checks.find((check) => check.id === "gitignore")?.status, content).toBe("pass")
    }

    for (const content of [
        "# node_modules\n!.env\n.env.example\n",
        "/node_modules/\n.env.local\n",
        "/node_modules\n.env.*\n",
        "node_modules\n.env\n!.env\n",
    ]) {
        const uncovered = temporary()
        writeFileSync(join(uncovered, "package.json"), JSON.stringify({ type: "module" }))
        writeFileSync(join(uncovered, ".gitignore"), content)
        expect(
            inspectProject(uncovered, sdk, "26.13.1").checks.find((check) => check.id === "gitignore")?.status,
            content,
        ).toBe("warn")
    }

    // String literals containing //, /* */, ,} and ,] must not be corrupted when stripping JSONC comments and trailing commas
    const jsoncProject = temporary()
    writeFileSync(
        join(jsoncProject, "package.json"),
        JSON.stringify({
            type: "module",
            dependencies: { "@neontechspace/fluxerly": "^1003.0.0" },
            devDependencies: { typescript: "7.0.2", "@types/node": "26.6.7" },
        }),
    )
    writeFileSync(
        join(jsoncProject, "tsconfig.json"),
        `{
            // Leading comment with ,} and ,]
            "compilerOptions": {
                "module": "NodeNext",
                "strict": true,
                "paths": {
                    "@/*": ["src/*"],
                    "url-like": ["https://example.com//keep/*not-a-comment*/"],
                    "comma-brace": ["keep ,} and ,] and \\",} inside string",],
                }, /* inline block comment */
            },
        }`,
    )
    const jsoncReport = inspectProject(jsoncProject, sdk, "26.13.1")
    expect(jsoncReport.checks.find((check) => check.id === "tsconfig")?.status).toBe("pass")

    // Unterminated block comments are still rejected as invalid JSONC
    writeFileSync(join(jsoncProject, "tsconfig.json"), '{"compilerOptions": {"strict": true}} /* unterminated')
    const badJsoncReport = inspectProject(jsoncProject, sdk, "26.13.1")
    expect(badJsoncReport.checks.find((check) => check.id === "tsconfig")?.status).toBe("fail")
    for (const check of badJsoncReport.checks) expect(check.message, check.id).toMatch(/^[A-Z]/)
})

test("fluxerly invite builds installation URLs from permission names, decimal bits and --instance origins", () => {
    const plain = capture()
    expect(runInvite(["123456789012345678"], plain)).toBe(0)
    expect(plain.stdout().trim()).toBe("https://fluxer.com/oauth2/authorize?client_id=123456789012345678&scope=bot")

    const named = capture()
    expect(runInvite(["123456789012345678", "--permissions", "ViewChannel,SendMessages"], named)).toBe(0)
    expect(named.stdout().trim()).toBe(
        "https://fluxer.com/oauth2/authorize?client_id=123456789012345678&scope=bot&permissions=3072",
    )

    const instance = capture()
    expect(
        runInvite(
            ["123456789012345678", "--instance", "https://chat.example.com/", "--permissions=ViewChannel,SendMessages"],
            instance,
        ),
    ).toBe(0)
    expect(instance.stdout().trim()).toBe(
        "https://chat.example.com/oauth2/authorize?client_id=123456789012345678&scope=bot&permissions=3072",
    )

    for (const badInstance of [
        "not-a-url",
        "ftp://chat.example.com",
        "https://chat.example.com/oauth2/authorize",
        "https://user:pass@chat.example.com",
        "https://chat.example.com?extra=1",
    ]) {
        const res = capture()
        expect(runInvite(["123456789012345678", "--instance", badInstance], res), badInstance).toBe(1)
        expect(res.stdout(), badInstance).toBe("")
        expect(res.stderr(), badInstance).toContain("--instance")
    }

    const bad = capture()
    expect(runInvite(["123456789012345678", "--permissions", "NotARealPermission"], bad)).toBe(1)
    expect(bad.stderr()).toContain("NotARealPermission")
    expect(bad.stderr()).toContain("--permissions")

    const typo = capture()
    expect(runInvite(["123456789012345678", "--permissions", "SendMesages"], typo)).toBe(1)
    expect(typo.stderr()).toContain("SendMesages")
    expect(typo.stderr()).toContain("SendMessages")

    const emptyPerms = capture()
    expect(runInvite(["123456789012345678", "--permissions", "   "], emptyPerms)).toBe(1)
    expect(emptyPerms.stderr()).toContain("--permissions")

    const missingId = capture()
    expect(runInvite([], missingId)).toBe("usage")
    expect(missingId.stderr()).toContain("<applicationId>")

    const badId = capture()
    expect(runInvite(["not-a-snowflake"], badId)).toBe(1)
    expect(badId.stderr()).toContain("links.installation")
})

test("fluxerly agents reports specific usage errors, marker repair steps and lockfile-scoped refresh commands", () => {
    const project = temporary()
    writeFileSync(join(project, "pnpm-lock.yaml"), "")

    const conflict = capture()
    expect(runAgentsCommand(["--check", "--print"], { project, packageRoot: sdk, ...conflict })).toBe("usage")
    expect(conflict.stderr()).toContain("--check")
    expect(conflict.stderr()).toContain("--print")

    const badTarget = capture()
    expect(runAgentsCommand(["--target", "bad"], { project, packageRoot: sdk, ...badTarget })).toBe("usage")
    expect(badTarget.stderr()).toContain("--target")
    expect(badTarget.stderr()).toContain("bad")

    const missingCheck = capture()
    expect(runAgentsCommand(["--check"], { project, packageRoot: sdk, ...missingCheck })).toBe(1)
    expect(missingCheck.stderr()).toContain("pnpm exec fluxerly agents")

    const brokenContent = "# Team\n<!-- fluxerly:start -->\nbroken\n"
    writeFileSync(join(project, "AGENTS.md"), brokenContent)
    const brokenCheck = capture()
    expect(runAgentsCommand(["--check"], { project, packageRoot: sdk, ...brokenCheck })).toBe(1)
    expect(brokenCheck.stderr()).toContain("<!-- fluxerly:start -->")
    expect(brokenCheck.stderr()).toContain("<!-- fluxerly:end -->")
    expect(brokenCheck.stderr()).toContain("pnpm exec fluxerly agents")

    const brokenWrite = capture()
    expect(runAgentsCommand([], { project, packageRoot: sdk, ...brokenWrite })).toBe(1)
    expect(readFileSync(join(project, "AGENTS.md"), "utf8")).toBe(brokenContent)
    expect(brokenWrite.stderr()).toContain("pnpm exec fluxerly agents")

    // --print stays pure markdown with zero ANSI even on a truecolor TTY
    const ttyPrint = capture()
    Object.assign(ttyPrint.output, { isTTY: true, columns: 80, rows: 24, getColorDepth: () => 24 })
    expect(runAgentsCommand(["--print"], { project, packageRoot: sdk, env: {}, platform: "linux", ...ttyPrint })).toBe(
        0,
    )
    expect(ttyPrint.stdout()).not.toContain("\x1b[")
})

test("fluxerly doctor reports specific usage errors, actionable fixes, pure --json on TTY and branded TTY output", () => {
    const project = temporary()
    writeFileSync(join(project, "pnpm-lock.yaml"), "")

    const badFlag = capture()
    expect(runDoctor(["--fix"], { project, packageRoot: sdk, ...badFlag })).toBe("usage")
    expect(badFlag.stderr()).toContain("--fix")

    const report = inspectProject(project, sdk, "not-a-version")
    expect(report.checks.find((check) => check.id === "node")?.fix).toContain("26.13.0")
    expect(report.checks.find((check) => check.id === "agents")?.fix).toContain("pnpm exec fluxerly agents")
    expect(report.checks.find((check) => check.id === "env-token")?.fix).toContain("FLUXER_BOT_TOKEN")
    for (const check of report.checks) expect(check.message, check.id).toMatch(/^[A-Z]/)

    writeFileSync(join(project, ".env"), "FLUXER_BOT_TOKEN=\n")
    const emptyEnv = inspectProject(project, sdk, "26.13.0")
    expect(emptyEnv.checks.find((check) => check.id === "env-token")?.fix).toContain("FLUXER_BOT_TOKEN")
    expect(emptyEnv.checks.find((check) => check.id === "env-token")?.fix).toContain(".env")

    // --json stays pure JSON with zero ANSI even on a truecolor TTY
    const ttyJson = capture()
    Object.assign(ttyJson.output, { isTTY: true, columns: 80, rows: 24, getColorDepth: () => 24 })
    expect(
        runDoctor(["--json"], {
            project,
            packageRoot: sdk,
            nodeVersion: "26.13.0",
            env: {},
            platform: "linux",
            ...ttyJson,
        }),
    ).toBe(1)
    expect(ttyJson.stdout()).not.toContain("\x1b[")
    expect(() => JSON.parse(ttyJson.stdout())).not.toThrow()

    // Human TTY output includes ANSI styling and the Fluxerly header
    const ttyHuman = capture()
    Object.assign(ttyHuman.output, { isTTY: true, columns: 80, rows: 24, getColorDepth: () => 24 })
    expect(
        runDoctor([], { project, packageRoot: sdk, nodeVersion: "26.13.0", env: {}, platform: "linux", ...ttyHuman }),
    ).toBe(1)
    expect(ttyHuman.stdout()).toContain("\x1b[38;2;70;227;239m")
    expect(stripAnsi(ttyHuman.stdout())).toContain("Fluxerly")
})

test("fluxerly doctor catches tsconfig hazards, installed node_modules drift, .env scheme prefixes and forbidden imports", () => {
    const project = temporary()
    writeFileSync(
        join(project, "package.json"),
        JSON.stringify({
            private: true,
            type: "module",
            dependencies: { "@neontechspace/fluxerly": "^1003.0.0", effect: "^4.1.5" },
            devDependencies: { typescript: "7.0.2", "@types/node": "26.6.7" },
        }),
    )
    writeFileSync(
        join(project, "tsconfig.json"),
        `{
            // JSONC comment
            "compilerOptions": {
                "module": "CommonJS",
                "types": [],
                "strict": false,
                "noEmit": true,
            }
        }`,
    )
    mkdirSync(join(project, "node_modules/effect"), { recursive: true })
    writeFileSync(
        join(project, "node_modules/effect/package.json"),
        JSON.stringify({ name: "effect", version: "3.14.0" }),
    )
    writeFileSync(join(project, ".env"), "FLUXER_BOT_TOKEN=Bot accidental-prefix-secret\n")
    writeFileSync(
        join(project, "bot.js"),
        'const sdk = require("@neontechspace/fluxerly")\nimport "@neontechspace/fluxerly/dist/internal/client.js"\n',
    )

    const report = inspectProject(project, sdk, "26.13.1")
    expect(report.ok).toBe(false)
    expect(report.checks.find((check) => check.id === "tsconfig-module")?.status).toBe("fail")
    expect(report.checks.find((check) => check.id === "tsconfig-types")?.status).toBe("fail")
    expect(report.checks.find((check) => check.id === "tsconfig-strict")?.status).toBe("warn")
    expect(report.checks.find((check) => check.id === "tsconfig-erasable")?.status).toBe("warn")
    expect(report.checks.find((check) => check.id === "installed-sdk")?.status).toBe("fail")
    expect(report.checks.find((check) => check.id === "installed-effect")?.status).toBe("fail")
    expect(report.checks.find((check) => check.id === "env-token")?.status).toBe("fail")
    expect(report.checks.find((check) => check.id === "source-require")?.status).toBe("fail")
    expect(report.checks.find((check) => check.id === "source-deep-import")?.status).toBe("fail")
    expect(JSON.stringify(report)).not.toContain("accidental-prefix-secret")
})
