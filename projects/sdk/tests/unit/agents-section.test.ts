import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, expect, test } from "vitest"
import {
    AgentsSectionError,
    checkCopilotInstructions,
    checkInstructionLink,
    runAgentsCommand,
    writeAgentsSection,
} from "../../src/internal/agents-section.js"
import { captureCliStreams } from "../support/cli-harness.js"

const sdk = fileURLToPath(new URL("../../", import.meta.url))
const directories: string[] = []

afterEach(() => {
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function temporary() {
    const directory = mkdtempSync(join(tmpdir(), "fluxerly-agents-"))
    directories.push(directory)
    return directory
}

/** An installed package with the shipped agent guide and the given version */
function installedPackage(version: string) {
    const root = temporary()
    mkdirSync(join(root, "agents"))
    copyFileSync(join(sdk, "agents/AGENTS.md"), join(root, "agents/AGENTS.md"))
    writeFileSync(join(root, "package.json"), JSON.stringify({ version }))
    return root
}

const read = (project: string) => readFileSync(join(project, "AGENTS.md"), "utf8")

test("a project without AGENTS.md gets one with the rules, the installed version and the guide path", () => {
    const project = temporary()
    expect(writeAgentsSection(project, installedPackage("1000.0.0-rc.9")).status).toBe("created")
    const text = read(project)
    expect(text).toContain("@neontechspace/fluxerly 1000.0.0-rc.9")
    expect(text).toContain("node_modules/@neontechspace/fluxerly/agents/AGENTS.md")
    // The rules are the guide's own block, copied whole, so rewording the guide changes no assertion here
    const guide = readFileSync(join(sdk, "agents/AGENTS.md"), "utf8")
    const rules = guide.slice(
        guide.indexOf("<!-- fluxerly-rules:start -->") + "<!-- fluxerly-rules:start -->".length,
        guide.indexOf("<!-- fluxerly-rules:end -->"),
    )
    expect(rules.trim().length).toBeGreaterThan(0)
    expect(text).toContain(rules.trim())
    expect(text).toContain("run `npx --no fluxerly agents` to refresh")
})

test("the section is added after existing instructions, which stay unchanged", () => {
    const project = temporary()
    const own = "# Project rules\n\nUse tabs\n"
    writeFileSync(join(project, "AGENTS.md"), own)
    expect(writeAgentsSection(project, installedPackage("1000.0.0-rc.9")).status).toBe("added")
    expect(read(project).startsWith(`${own}\n<!-- fluxerly:start -->`)).toBe(true)
})

test("running again changes nothing until the SDK version changes, then replaces only the section", () => {
    const project = temporary()
    writeFileSync(join(project, "AGENTS.md"), "Before\r\n")
    writeAgentsSection(project, installedPackage("1000.0.0-rc.9"))
    writeFileSync(join(project, "AGENTS.md"), `${read(project)}After\r\n`)
    const first = read(project)
    expect(writeAgentsSection(project, installedPackage("1000.0.0-rc.9")).status).toBe("current")
    expect(read(project)).toBe(first)

    expect(writeAgentsSection(project, installedPackage("1000.0.0-rc.10")).status).toBe("updated")
    const second = read(project)
    expect(second).toBe(first.replace("rc.9", "rc.10"))
    // A Windows file keeps its line endings
    expect(second.replaceAll("\r\n", "")).not.toContain("\n")
})

test("the refresh command matches the project's package manager", () => {
    for (const [lockfile, command] of [
        ["pnpm-lock.yaml", "pnpm exec fluxerly agents"],
        ["bun.lock", "bunx --no-install fluxerly agents"],
        ["package-lock.json", "npx --no fluxerly agents"],
    ]) {
        const project = temporary()
        writeFileSync(join(project, lockfile!), "")
        writeAgentsSection(project, installedPackage("1000.0.0-rc.9"))
        expect(read(project)).toContain(`run \`${command}\` to refresh`)
    }
})

test("a broken marker stops the update without changing AGENTS.md", () => {
    const project = temporary()
    const broken = "Mine\n<!-- fluxerly:start -->\nhalf a section\n"
    writeFileSync(join(project, "AGENTS.md"), broken)
    expect(() => writeAgentsSection(project, installedPackage("1000.0.0-rc.9"))).toThrow(AgentsSectionError)
    expect(read(project)).toBe(broken)
})

test("a CLAUDE.md that does not mention AGENTS.md is reported but not changed", () => {
    const project = temporary()
    writeFileSync(join(project, "CLAUDE.md"), "Be brief\n")
    writeFileSync(join(project, "GEMINI.md"), "See @AGENTS.md\n")
    const { notes } = writeAgentsSection(project, installedPackage("1000.0.0-rc.9"))
    expect(notes).toHaveLength(1)
    expect(notes[0]).toContain("CLAUDE.md does not mention AGENTS.md")
    expect(readFileSync(join(project, "CLAUDE.md"), "utf8")).toBe("Be brief\n")
})

test("agents --dir targets another folder for write, check and print and rejects missing or file paths", () => {
    const root = temporary()
    const nested = join(root, "packages/bot")
    mkdirSync(nested, { recursive: true })
    writeFileSync(join(nested, "pnpm-lock.yaml"), "")
    writeFileSync(join(root, "not-a-dir.txt"), "hello\n")

    const writeStreams = captureCliStreams()
    expect(
        runAgentsCommand(["--dir", "packages/bot", "--target", "all"], {
            project: root,
            packageRoot: sdk,
            ...writeStreams,
        }),
    ).toBe(0)
    expect(existsSync(join(root, "AGENTS.md"))).toBe(false)
    expect(existsSync(join(nested, "AGENTS.md"))).toBe(true)
    expect(readFileSync(join(nested, "AGENTS.md"), "utf8")).toContain("pnpm exec fluxerly agents")

    const checkStreams = captureCliStreams()
    expect(
        runAgentsCommand(["--check", "--dir=packages/bot", "--target=all"], {
            project: root,
            packageRoot: sdk,
            ...checkStreams,
        }),
    ).toBe(0)
    expect(checkStreams.stderr()).toBe("")

    const printStreams = captureCliStreams()
    expect(
        runAgentsCommand(["--print", "--dir=packages/bot"], {
            project: root,
            packageRoot: sdk,
            ...printStreams,
        }),
    ).toBe(0)
    expect(printStreams.stdout()).toContain("pnpm exec fluxerly agents")

    const missingDir = captureCliStreams()
    expect(
        runAgentsCommand(["--dir", "does-not-exist"], {
            project: root,
            packageRoot: sdk,
            ...missingDir,
        }),
    ).toBe(1)
    expect(missingDir.stderr()).toContain("was not found")

    const filePath = captureCliStreams()
    expect(
        runAgentsCommand(["--dir", "not-a-dir.txt"], {
            project: root,
            packageRoot: sdk,
            ...filePath,
        }),
    ).toBe(1)
    expect(filePath.stderr()).toContain("not a directory")

    const emptyDir = captureCliStreams()
    expect(runAgentsCommand(["--dir="], { project: root, packageRoot: sdk, ...emptyDir })).toBe("usage")
    const dupDir = captureCliStreams()
    expect(
        runAgentsCommand(["--dir", "packages/bot", "--dir", "packages/bot"], {
            project: root,
            packageRoot: sdk,
            ...dupDir,
        }),
    ).toBe("usage")
})

test("agents --check works with every --target value and catches missing, stale or unlinked files", () => {
    const pkgV1 = installedPackage("1000.0.0-rc.9")
    const pkgV2 = installedPackage("1000.0.0-rc.10")

    for (const target of ["agents", "skill", "cursor", "claude", "gemini", "copilot", "all"] as const) {
        const project = temporary()
        const before = captureCliStreams()
        expect(
            runAgentsCommand(["--check", "--target", target], { project, packageRoot: pkgV1, ...before }),
            target,
        ).toBe(1)
        expect(before.stderr().length, target).toBeGreaterThan(0)

        const written = captureCliStreams()
        expect(runAgentsCommand(["--target", target], { project, packageRoot: pkgV1, ...written }), target).toBe(0)

        const current = captureCliStreams()
        expect(
            runAgentsCommand(["--check", "--target", target], { project, packageRoot: pkgV1, ...current }),
            target,
        ).toBe(0)
        expect(current.stderr(), target).toBe("")

        if (
            target === "agents" ||
            target === "cursor" ||
            target === "claude" ||
            target === "gemini" ||
            target === "copilot" ||
            target === "all"
        ) {
            const stale = captureCliStreams()
            expect(
                runAgentsCommand(["--check", "--target", target], { project, packageRoot: pkgV2, ...stale }),
                target,
            ).toBe(1)
            expect(stale.stderr(), target).toContain("out of date")
        }
    }

    // Unlinked CLAUDE.md and GEMINI.md fail --check --target claude/gemini/all
    const linkedProject = temporary()
    expect(
        runAgentsCommand(["--target", "all"], { project: linkedProject, packageRoot: pkgV1, ...captureCliStreams() }),
    ).toBe(0)
    expect(checkInstructionLink(linkedProject, "CLAUDE.md")).toBe("current")
    expect(checkInstructionLink(linkedProject, "GEMINI.md")).toBe("current")

    writeFileSync(join(linkedProject, "CLAUDE.md"), "# Local rules only\n")
    expect(checkInstructionLink(linkedProject, "CLAUDE.md")).toBe("unlinked")
    const claudeFail = captureCliStreams()
    expect(
        runAgentsCommand(["--check", "--target", "claude"], {
            project: linkedProject,
            packageRoot: pkgV1,
            ...claudeFail,
        }),
    ).toBe(1)
    expect(claudeFail.stderr()).toContain("CLAUDE.md")

    const allFail = captureCliStreams()
    expect(
        runAgentsCommand(["--check", "--target", "all"], {
            project: linkedProject,
            packageRoot: pkgV1,
            ...allFail,
        }),
    ).toBe(1)
    expect(allFail.stderr()).toContain("CLAUDE.md")

    // Stale skill fails --check --target skill and --check --target all
    const skillProject = temporary()
    expect(
        runAgentsCommand(["--target", "all"], { project: skillProject, packageRoot: pkgV1, ...captureCliStreams() }),
    ).toBe(0)
    writeFileSync(join(skillProject, ".agents/skills/fluxerly/SKILL.md"), "stale skill\n")
    const skillFail = captureCliStreams()
    expect(
        runAgentsCommand(["--check", "--target", "skill"], {
            project: skillProject,
            packageRoot: pkgV1,
            ...skillFail,
        }),
    ).toBe(1)
    expect(skillFail.stderr()).toContain("SKILL.md")

    // --print cannot be combined with --target
    const printTarget = captureCliStreams()
    expect(
        runAgentsCommand(["--print", "--target", "skill"], {
            project: skillProject,
            packageRoot: pkgV1,
            ...printTarget,
        }),
    ).toBe("usage")
    expect(printTarget.stderr()).toContain("--print")
})

test("agents --target skill uses canonical packaged agents/SKILL.md directly and falls back only when absent", () => {
    const projectWithCanonical = temporary()
    const writeCanonical = captureCliStreams()
    expect(
        runAgentsCommand(["--target", "skill"], { project: projectWithCanonical, packageRoot: sdk, ...writeCanonical }),
    ).toBe(0)
    const canonicalSource = readFileSync(join(sdk, "agents/SKILL.md"), "utf8").replaceAll("\r\n", "\n")
    const expectedCanonical = canonicalSource.endsWith("\n") ? canonicalSource : `${canonicalSource}\n`
    expect(readFileSync(join(projectWithCanonical, ".agents/skills/fluxerly/SKILL.md"), "utf8")).toBe(expectedCanonical)

    // Fallback when packaged agents/SKILL.md is absent
    const pkgWithoutSkill = installedPackage("1000.0.0-rc.9")
    const projectFallback = temporary()
    expect(
        runAgentsCommand(["--target", "skill"], {
            project: projectFallback,
            packageRoot: pkgWithoutSkill,
            ...captureCliStreams(),
        }),
    ).toBe(0)
    const fallbackText = readFileSync(join(projectFallback, ".agents/skills/fluxerly/SKILL.md"), "utf8")
    expect(fallbackText).toContain("name: fluxerly")
    expect(fallbackText).toContain("<!-- fluxerly-rules:start -->")
})

test("agents --target copilot preserves existing instructions, updates in place and catches broken markers", () => {
    const pkgV1 = installedPackage("1000.0.0-rc.9")
    const pkgV2 = installedPackage("1000.0.0-rc.10")
    const project = temporary()
    mkdirSync(join(project, ".github"), { recursive: true })
    const copilotFile = join(project, ".github/copilot-instructions.md")
    writeFileSync(copilotFile, "# Team Copilot rules\n\nKeep PRs small\n")

    expect(checkCopilotInstructions(project, pkgV1)).toBe("missing")
    expect(runAgentsCommand(["--target", "copilot"], { project, packageRoot: pkgV1, ...captureCliStreams() })).toBe(0)
    const afterAdd = readFileSync(copilotFile, "utf8")
    expect(afterAdd).toContain("# Team Copilot rules\n\nKeep PRs small")
    expect(afterAdd).toContain("<!-- fluxerly:start -->")
    expect(afterAdd).toContain("1000.0.0-rc.9")
    expect(checkCopilotInstructions(project, pkgV1)).toBe("current")
    expect(checkCopilotInstructions(project, pkgV2)).toBe("stale")

    expect(runAgentsCommand(["--target", "copilot"], { project, packageRoot: pkgV2, ...captureCliStreams() })).toBe(0)
    expect(readFileSync(copilotFile, "utf8")).toContain("1000.0.0-rc.10")

    const broken = "# Broken\n<!-- fluxerly:start -->\nunclosed\n"
    writeFileSync(copilotFile, broken)
    expect(checkCopilotInstructions(project, pkgV2)).toBe("broken")
    const brokenRun = captureCliStreams()
    expect(runAgentsCommand(["--target", "copilot"], { project, packageRoot: pkgV2, ...brokenRun })).toBe(1)
    expect(brokenRun.stderr()).toContain(".github/copilot-instructions.md")
    expect(readFileSync(copilotFile, "utf8")).toBe(broken)
})
