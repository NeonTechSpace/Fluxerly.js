/**
 * Writes the SDK's essential rules into an application's AGENTS.md, which many coding agent tools load automatically.
 * Invariant: Only the text between the Fluxerly markers is replaced, so the rest of the file stays byte for byte
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { isHelpFlag, readOptionValue, splitOption } from "./cli-args.js"
import { createCliErrorWriter, createCliTheme, type CliStreamLike } from "./cli-theme.js"

const start = "<!-- fluxerly:start -->"
const end = "<!-- fluxerly:end -->"
const rulesStart = "<!-- fluxerly-rules:start -->"
const rulesEnd = "<!-- fluxerly-rules:end -->"

/** Outcome of one run, with the notes to print for the user */
export interface AgentsSectionResult {
    readonly status: "created" | "added" | "updated" | "current"
    readonly file: string
    readonly notes: readonly string[]
}

/** Thrown when AGENTS.md or the packaged guide cannot be updated safely, so no file was changed */
export class AgentsSectionError extends Error {
    override readonly name = "AgentsSectionError"
}

/** A package manager that can install and run the SDK */
export type AgentsPackageManager = "npm" | "pnpm" | "bun"

// The recorded command must run the installed copy and never download one, since the unscoped fluxerly package on npm is
// not this SDK. A lockfile names the project's manager. Without one, as in a new starter, the manager that ran the
// command is used
function localAgentsCommand(project: string, manager: AgentsPackageManager = "npm"): string {
    if (existsSync(join(project, "pnpm-lock.yaml"))) return "pnpm exec fluxerly agents"
    if (existsSync(join(project, "bun.lock")) || existsSync(join(project, "bun.lockb")))
        return "bunx --no-install fluxerly agents"
    return {
        npm: "npx --no fluxerly agents",
        pnpm: "pnpm exec fluxerly agents",
        bun: "bunx --no-install fluxerly agents",
    }[manager]
}

function between(text: string, open: string, close: string, where: string) {
    const first = text.indexOf(open)
    const last = text.indexOf(close)
    if (first < 0 && last < 0) return undefined
    if (first < 0 || last < first || text.indexOf(open, first + 1) >= 0 || text.indexOf(close, last + 1) >= 0)
        throw new AgentsSectionError(`${where} must contain exactly one ${open} followed by one ${close}`)
    return { first, last: last + close.length, inner: text.slice(first + open.length, last) }
}

/** Build the section for one SDK version from the rules in the packaged agent guide */
function agentsSection(guide: string, version: string, command: string) {
    const rules = between(guide, rulesStart, rulesEnd, "The packaged agent guide")
    if (!rules) throw new AgentsSectionError("The packaged agent guide has no rules section")
    return [
        start,
        "## Fluxerly",
        "",
        `These rules come from @neontechspace/fluxerly ${version}. When \`node_modules/@neontechspace/fluxerly/package.json\` shows another version, run \`${command}\` to refresh this section`,
        "",
        "Read `node_modules/@neontechspace/fluxerly/agents/AGENTS.md` for the complete guide before writing code with the SDK. Its task map names the declaration file for each common task",
        "",
        rules.inner.trim(),
        end,
    ].join("\n")
}

/** The section for `project` built from the installed package at `packageRoot` */
function packagedSection(project: string, packageRoot: string, manager?: AgentsPackageManager) {
    const guide = readFileSync(join(packageRoot, "agents/AGENTS.md"), "utf8").replaceAll("\r\n", "\n")
    const { version } = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as { version: string }
    return agentsSection(guide, version, localAgentsCommand(project, manager))
}

/**
 * The AGENTS.md text that writeAgentsSection creates when `project` has none. The `manager` parameter picks the
 * refresh command when the project has no lockfile yet
 */
export function newAgentsFile(project: string, packageRoot: string, manager?: AgentsPackageManager): string {
    return `# Agent instructions\n\n${packagedSection(project, packageRoot, manager)}\n`
}

/**
 * Add or refresh the Fluxerly section in `project`/AGENTS.md, creating the file when it is missing.
 * Line endings follow the existing file. Nothing is written when the section is already current or a marker is broken
 */
export function writeAgentsSection(
    project: string,
    packageRoot: string,
    manager?: AgentsPackageManager,
): AgentsSectionResult {
    const file = join(project, "AGENTS.md")
    const notes = [...linkNotes(project)]
    if (!existsSync(file)) {
        writeFileSync(file, newAgentsFile(project, packageRoot, manager))
        return { status: "created", file, notes }
    }
    const section = packagedSection(project, packageRoot, manager)
    const current = readFileSync(file, "utf8")
    const newline = current.includes("\r\n") ? "\r\n" : "\n"
    const written = section.replaceAll("\n", newline)
    const existing = between(current, start, end, "AGENTS.md")
    if (!existing) {
        const separator =
            current.length === 0 || current.endsWith(newline + newline)
                ? ""
                : current.endsWith(newline)
                  ? newline
                  : newline + newline
        writeFileSync(file, `${current}${separator}${written}${newline}`)
        return { status: "added", file, notes }
    }
    const next = current.slice(0, existing.first) + written + current.slice(existing.last)
    if (next === current) return { status: "current", file, notes }
    writeFileSync(file, next)
    return { status: "updated", file, notes }
}

// Some tools read their own instruction file instead of AGENTS.md. Their files are reported, never changed
function* linkNotes(project: string) {
    for (const [name, fix] of [
        ["CLAUDE.md", "add a line containing @AGENTS.md to it"],
        ["GEMINI.md", "reference AGENTS.md from it"],
    ] as const) {
        const path = join(project, name)
        if (existsSync(path) && !readFileSync(path, "utf8").includes("AGENTS.md"))
            yield `${name} does not mention AGENTS.md, so tools that read ${name} can miss these rules. To connect them, ${fix}`
    }
    const copilotPath = join(project, copilotRelativePath)
    if (existsSync(copilotPath)) {
        const text = readFileSync(copilotPath, "utf8")
        if (!text.includes("AGENTS.md") && !text.includes(start))
            yield `${copilotRelativePath} does not include the Fluxerly section, so GitHub Copilot can miss these rules. Run fluxerly agents --target copilot to add it`
    }
}

export type AgentsTarget = "agents" | "skill" | "cursor" | "claude" | "gemini" | "copilot" | "all"
export type AgentsCheckStatus = "current" | "missing" | "stale" | "broken"

const copilotRelativePath = ".github/copilot-instructions.md"

function candidateManagers(project: string): readonly (AgentsPackageManager | undefined)[] {
    const hasLockfile =
        existsSync(join(project, "pnpm-lock.yaml")) ||
        existsSync(join(project, "bun.lock")) ||
        existsSync(join(project, "bun.lockb"))
    return hasLockfile ? [undefined] : ["npm", "pnpm", "bun"]
}

/** Read-only freshness check for AGENTS.md against the installed SDK version */
export function checkAgentsSection(project: string, packageRoot: string): AgentsCheckStatus {
    const file = join(project, "AGENTS.md")
    if (!existsSync(file)) return "missing"
    const current = readFileSync(file, "utf8")
    let existing
    try {
        existing = between(current, start, end, "AGENTS.md")
    } catch (error) {
        if (error instanceof AgentsSectionError) return "broken"
        throw error
    }
    if (!existing) return "missing"
    const newline = current.includes("\r\n") ? "\r\n" : "\n"
    const actual = current.slice(existing.first, existing.last)
    return candidateManagers(project).some(
        (manager) => packagedSection(project, packageRoot, manager).replaceAll("\n", newline) === actual,
    )
        ? "current"
        : "stale"
}

/** Render the compact Fluxerly section for stdout (--print) */
function formatAgentsSection(project: string, packageRoot: string): string {
    return packagedSection(project, packageRoot)
}

function writeIfChanged(file: string, content: string): "created" | "updated" | "current" {
    if (!existsSync(file)) {
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(file, content)
        return "created"
    }
    if (readFileSync(file, "utf8") === content) return "current"
    writeFileSync(file, content)
    return "updated"
}

function skillFileContent(packageRoot: string): string {
    const packagedSkill = join(packageRoot, "agents/SKILL.md")
    if (existsSync(packagedSkill)) {
        const canonical = readFileSync(packagedSkill, "utf8").replaceAll("\r\n", "\n")
        return canonical.endsWith("\n") ? canonical : `${canonical}\n`
    }
    const guide = readFileSync(join(packageRoot, "agents/AGENTS.md"), "utf8").replaceAll("\r\n", "\n")
    return [
        "---",
        "name: fluxerly",
        "description: Build, configure and test Fluxer bots with @neontechspace/fluxerly in JavaScript, TypeScript or Effect",
        "---",
        "",
        guide.trim(),
        "",
    ].join("\n")
}

function cursorRuleContent(project: string, packageRoot: string, manager?: AgentsPackageManager): string {
    const section = packagedSection(project, packageRoot, manager)
    return [
        "---",
        "description: Rules for building and testing Fluxer bots with @neontechspace/fluxerly",
        "alwaysApply: true",
        "---",
        "",
        section,
        "",
    ].join("\n")
}

/** Read-only freshness check for `.github/copilot-instructions.md` against the installed SDK version */
export function checkCopilotInstructions(project: string, packageRoot: string): AgentsCheckStatus {
    const file = join(project, copilotRelativePath)
    if (!existsSync(file)) return "missing"
    const current = readFileSync(file, "utf8")
    let existing
    try {
        existing = between(current, start, end, copilotRelativePath)
    } catch (error) {
        if (error instanceof AgentsSectionError) return "broken"
        throw error
    }
    if (!existing) return "missing"
    const newline = current.includes("\r\n") ? "\r\n" : "\n"
    const actual = current.slice(existing.first, existing.last)
    return candidateManagers(project).some(
        (manager) => packagedSection(project, packageRoot, manager).replaceAll("\n", newline) === actual,
    )
        ? "current"
        : "stale"
}

function writeCopilotInstructions(
    project: string,
    packageRoot: string,
    manager?: AgentsPackageManager,
): { status: "created" | "added" | "updated" | "current"; file: string } {
    const file = join(project, copilotRelativePath)
    const section = packagedSection(project, packageRoot, manager)
    if (!existsSync(file)) {
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(file, `# Copilot instructions\n\n${section}\n`)
        return { status: "created", file }
    }
    const current = readFileSync(file, "utf8")
    const newline = current.includes("\r\n") ? "\r\n" : "\n"
    const written = section.replaceAll("\n", newline)
    const existing = between(current, start, end, copilotRelativePath)
    if (!existing) {
        const separator =
            current.length === 0 || current.endsWith(newline + newline)
                ? ""
                : current.endsWith(newline)
                  ? newline
                  : newline + newline
        writeFileSync(file, `${current}${separator}${written}${newline}`)
        return { status: "added", file }
    }
    const next = current.slice(0, existing.first) + written + current.slice(existing.last)
    if (next === current) return { status: "current", file }
    writeFileSync(file, next)
    return { status: "updated", file }
}

/** Read-only freshness check for `.agents/skills/fluxerly/SKILL.md` against the installed SDK guide */
export function checkSkillFile(project: string, packageRoot: string): "current" | "missing" | "stale" {
    const file = join(project, ".agents/skills/fluxerly/SKILL.md")
    if (!existsSync(file)) return "missing"
    const actual = readFileSync(file, "utf8").replaceAll("\r\n", "\n")
    return actual === skillFileContent(packageRoot) ? "current" : "stale"
}

/** Read-only freshness check for `.cursor/rules/fluxerly.mdc` against the installed SDK rules */
export function checkCursorRule(project: string, packageRoot: string): "current" | "missing" | "stale" {
    const file = join(project, ".cursor/rules/fluxerly.mdc")
    if (!existsSync(file)) return "missing"
    const actual = readFileSync(file, "utf8").replaceAll("\r\n", "\n")
    return candidateManagers(project).some((manager) => cursorRuleContent(project, packageRoot, manager) === actual)
        ? "current"
        : "stale"
}

function writeSkillFile(
    project: string,
    packageRoot: string,
): { status: "created" | "updated" | "current"; file: string } {
    const file = join(project, ".agents/skills/fluxerly/SKILL.md")
    return { status: writeIfChanged(file, skillFileContent(packageRoot)), file }
}

function writeCursorRule(
    project: string,
    packageRoot: string,
): { status: "created" | "updated" | "current"; file: string } {
    const file = join(project, ".cursor/rules/fluxerly.mdc")
    return { status: writeIfChanged(file, cursorRuleContent(project, packageRoot)), file }
}

/** Read-only check that CLAUDE.md or GEMINI.md exists and references AGENTS.md */
export function checkInstructionLink(
    project: string,
    name: "CLAUDE.md" | "GEMINI.md",
): "current" | "missing" | "unlinked" {
    const file = join(project, name)
    if (!existsSync(file)) return "missing"
    return readFileSync(file, "utf8").includes("AGENTS.md") ? "current" : "unlinked"
}

function linkInstructionFile(
    project: string,
    name: "CLAUDE.md" | "GEMINI.md",
    line: string,
): "created" | "updated" | "current" {
    const file = join(project, name)
    if (!existsSync(file)) {
        writeFileSync(file, `${line}\n`)
        return "created"
    }
    const current = readFileSync(file, "utf8")
    if (current.includes("AGENTS.md")) return "current"
    const newline = current.includes("\r\n") ? "\r\n" : "\n"
    const prefix = current === "" || current.endsWith("\n") ? current : `${current}${newline}`
    writeFileSync(file, `${prefix}${line}${newline}`)
    return "updated"
}

const validTargets = new Set<AgentsTarget>(["agents", "skill", "cursor", "claude", "gemini", "copilot", "all"])
const agentsMessages = {
    created: "Created AGENTS.md with the Fluxerly section",
    added: "Added the Fluxerly section to AGENTS.md",
    updated: "Updated the Fluxerly section in AGENTS.md",
    current: "The Fluxerly section in AGENTS.md is already current",
}
const copilotMessages = {
    created: `Created ${copilotRelativePath} with the Fluxerly section`,
    added: `Added the Fluxerly section to ${copilotRelativePath}`,
    updated: `Updated the Fluxerly section in ${copilotRelativePath}`,
    current: `The Fluxerly section in ${copilotRelativePath} is already current`,
}
const statusVerb = { created: "Created", updated: "Updated", current: "Already current" }

type ParsedAgentsArgs =
    | { readonly mode: "write"; readonly target: AgentsTarget; readonly dir?: string }
    | { readonly mode: "check"; readonly target: AgentsTarget; readonly dir?: string }
    | { readonly mode: "print"; readonly dir?: string }
    | { readonly mode: "help" }
    | { readonly error: string }

function parseAgentsArgs(args: readonly string[]): ParsedAgentsArgs {
    let target: AgentsTarget | undefined
    let dir: string | undefined
    let checkOnly = false
    let printOnly = false
    for (let index = 0; index < args.length; index++) {
        const arg = args[index] ?? ""
        if (isHelpFlag(arg)) return { mode: "help" }
        const { flag, inlineValue } = splitOption(arg)
        if (flag === "--check") {
            if (inlineValue !== undefined) return { error: "The --check option does not take a value" }
            if (checkOnly) return { error: "The --check option was passed more than once" }
            checkOnly = true
        } else if (flag === "--print") {
            if (inlineValue !== undefined) return { error: "The --print option does not take a value" }
            if (printOnly) return { error: "The --print option was passed more than once" }
            printOnly = true
        } else if (flag === "--dir") {
            if (dir !== undefined) return { error: "The --dir option was passed more than once" }
            const { value: next, nextIndex } = readOptionValue(args, index, inlineValue)
            if (next === undefined || next.trim() === "" || next.startsWith("-"))
                return { error: "The --dir option requires a folder path" }
            dir = next
            index = nextIndex
        } else if (flag === "--target") {
            if (target !== undefined) return { error: "The --target option was passed more than once" }
            const { value: next, nextIndex } = readOptionValue(args, index, inlineValue)
            if (next === undefined || next === "")
                return {
                    error: "Missing value for --target. Supported targets are agents, skill, cursor, claude, gemini, copilot and all",
                }
            if (!validTargets.has(next as AgentsTarget))
                return {
                    error: `Unsupported --target value "${next}". Supported targets are agents, skill, cursor, claude, gemini, copilot and all`,
                }
            target = next as AgentsTarget
            index = nextIndex
        } else return { error: `Unknown argument "${arg}" for agents` }
    }
    if (checkOnly && printOnly) return { error: "The --check and --print options cannot be combined" }
    if (printOnly && target !== undefined) return { error: "The --print option cannot be combined with --target" }
    const withDir = dir === undefined ? {} : { dir }
    if (printOnly) return { mode: "print", ...withDir }
    if (checkOnly) return { mode: "check", target: target ?? "agents", ...withDir }
    return { mode: "write", target: target ?? "agents", ...withDir }
}

function validateAgentsDirectory(targetProject: string): string | undefined {
    let stats
    try {
        stats = statSync(targetProject)
    } catch {
        // allow-silent: Missing or inaccessible --dir target is returned as an error message
        return `Project folder "${targetProject}" was not found`
    }
    if (!stats.isDirectory()) return `Project path "${targetProject}" is not a directory`
    return undefined
}

interface CheckAgentsTargetOptions {
    readonly target: AgentsTarget
    readonly project: string
    readonly packageRoot: string
    readonly command: string
    readonly writeOut: (text: string, kind?: "ok" | "note") => void
    readonly writeError: (message: string, hint?: string) => void
}

function checkAgentsTarget(options: CheckAgentsTargetOptions): 0 | 1 {
    const { target: chosen, project, packageRoot, command, writeOut, writeError } = options
    let allCurrent = true
    const targetFlag = (specific: AgentsTarget): string =>
        chosen === "all" ? " --target all" : specific === "agents" ? "" : ` --target ${specific}`

    if (chosen === "agents" || chosen === "claude" || chosen === "gemini" || chosen === "all") {
        const status = checkAgentsSection(project, packageRoot)
        if (status === "current") {
            writeOut("The Fluxerly section in AGENTS.md is current", "ok")
        } else {
            allCurrent = false
            if (status === "broken") {
                writeError(
                    `AGENTS.md has broken Fluxerly markers. Repair the file so one ${start} precedes one ${end}, then run ${command}`,
                )
            } else {
                const reason =
                    status === "missing"
                        ? "AGENTS.md has no Fluxerly section"
                        : "The Fluxerly section in AGENTS.md is out of date"
                writeError(`${reason}. Run ${command}${targetFlag(chosen)} to refresh it`)
            }
        }
    }
    if (chosen === "skill" || chosen === "all") {
        const status = checkSkillFile(project, packageRoot)
        if (status === "current") {
            writeOut("The Fluxerly skill in .agents/skills/fluxerly/SKILL.md is current", "ok")
        } else {
            allCurrent = false
            const reason =
                status === "missing"
                    ? "The .agents/skills/fluxerly/SKILL.md file is missing"
                    : "The .agents/skills/fluxerly/SKILL.md file is out of date"
            writeError(`${reason}. Run ${command}${targetFlag("skill")} to refresh it`)
        }
    }
    if (chosen === "cursor" || chosen === "all") {
        const status = checkCursorRule(project, packageRoot)
        if (status === "current") {
            writeOut("The Fluxerly Cursor rule in .cursor/rules/fluxerly.mdc is current", "ok")
        } else {
            allCurrent = false
            const reason =
                status === "missing"
                    ? "The .cursor/rules/fluxerly.mdc file is missing"
                    : "The .cursor/rules/fluxerly.mdc file is out of date"
            writeError(`${reason}. Run ${command}${targetFlag("cursor")} to refresh it`)
        }
    }
    if (chosen === "claude" || chosen === "all") {
        const status = checkInstructionLink(project, "CLAUDE.md")
        if (status === "current") {
            writeOut("CLAUDE.md references AGENTS.md", "ok")
        } else {
            allCurrent = false
            const reason = status === "missing" ? "CLAUDE.md is missing" : "CLAUDE.md does not reference AGENTS.md"
            writeError(`${reason}. Run ${command}${targetFlag("claude")} to link it`)
        }
    }
    if (chosen === "gemini" || chosen === "all") {
        const status = checkInstructionLink(project, "GEMINI.md")
        if (status === "current") {
            writeOut("GEMINI.md references AGENTS.md", "ok")
        } else {
            allCurrent = false
            const reason = status === "missing" ? "GEMINI.md is missing" : "GEMINI.md does not reference AGENTS.md"
            writeError(`${reason}. Run ${command}${targetFlag("gemini")} to link it`)
        }
    }
    if (chosen === "copilot" || chosen === "all") {
        const status = checkCopilotInstructions(project, packageRoot)
        if (status === "current") {
            writeOut(`The Fluxerly section in ${copilotRelativePath} is current`, "ok")
        } else {
            allCurrent = false
            if (status === "broken") {
                writeError(
                    `${copilotRelativePath} has broken Fluxerly markers. Repair the file so one ${start} precedes one ${end}, then run ${command}${targetFlag("copilot")}`,
                )
            } else {
                const reason =
                    status === "missing"
                        ? `${copilotRelativePath} has no Fluxerly section`
                        : `The Fluxerly section in ${copilotRelativePath} is out of date`
                writeError(`${reason}. Run ${command}${targetFlag("copilot")} to refresh it`)
            }
        }
    }
    return allCurrent ? 0 : 1
}

function applyAgentsTarget(
    chosen: AgentsTarget,
    project: string,
    packageRoot: string,
    writeLine: (text: string, kind?: "ok" | "note") => void,
): void {
    if (chosen === "agents" || chosen === "claude" || chosen === "gemini" || chosen === "all") {
        const result = writeAgentsSection(project, packageRoot)
        writeLine(agentsMessages[result.status], "ok")
        if (chosen === "agents") for (const note of result.notes) writeLine(note, "note")
    }
    if (chosen === "skill" || chosen === "all") {
        const skill = writeSkillFile(project, packageRoot)
        writeLine(`${statusVerb[skill.status]} .agents/skills/fluxerly/SKILL.md`, "ok")
    }
    if (chosen === "cursor" || chosen === "all") {
        const rule = writeCursorRule(project, packageRoot)
        writeLine(`${statusVerb[rule.status]} .cursor/rules/fluxerly.mdc`, "ok")
    }
    if (chosen === "claude" || chosen === "all") {
        const claude = linkInstructionFile(project, "CLAUDE.md", "@AGENTS.md")
        writeLine(
            claude === "current" ? "CLAUDE.md already references AGENTS.md" : "Linked AGENTS.md from CLAUDE.md",
            "ok",
        )
    }
    if (chosen === "gemini" || chosen === "all") {
        const gemini = linkInstructionFile(project, "GEMINI.md", "Read AGENTS.md for project and Fluxerly SDK rules")
        writeLine(
            gemini === "current" ? "GEMINI.md already references AGENTS.md" : "Linked AGENTS.md from GEMINI.md",
            "ok",
        )
    }
    if (chosen === "copilot" || chosen === "all") {
        const copilot = writeCopilotInstructions(project, packageRoot)
        writeLine(copilotMessages[copilot.status], "ok")
    }
}

/** Run `fluxerly agents [--dir <folder>] [--target agents|skill|cursor|claude|gemini|copilot|all] [--check] [--print]` */
export function runAgentsCommand(
    args: readonly string[],
    environment: {
        readonly project: string
        readonly packageRoot: string
        readonly output: NodeJS.WritableStream & CliStreamLike
        readonly errorOutput: NodeJS.WritableStream & CliStreamLike
        readonly env?: Readonly<Record<string, string | undefined>>
        readonly platform?: NodeJS.Platform
    },
): 0 | 1 | "usage" | "help" {
    const { project, packageRoot, output, errorOutput, env, platform } = environment
    const outTheme = createCliTheme(output, { env, platform })
    const writeError = createCliErrorWriter(errorOutput, { env, platform })
    const writeOut = (text: string, kind: "ok" | "note" = "ok") => {
        if (outTheme.capabilities.color === "none") {
            output.write(`${text}\n`)
            return
        }
        output.write(
            kind === "note"
                ? `${outTheme.gold(outTheme.symbols.warn)} ${outTheme.muted(text)}\n`
                : `${outTheme.success(outTheme.symbols.pass)} ${text}\n`,
        )
    }

    const parsed = parseAgentsArgs(args)
    if ("error" in parsed) {
        writeError(parsed.error)
        return "usage"
    }
    if (parsed.mode === "help") return "help"

    const targetProject =
        parsed.dir !== undefined ? (isAbsolute(parsed.dir) ? parsed.dir : resolve(project, parsed.dir)) : project
    if (parsed.dir !== undefined) {
        const dirError = validateAgentsDirectory(targetProject)
        if (dirError !== undefined) {
            writeError(dirError)
            return 1
        }
    }

    if (parsed.mode === "print") {
        output.write(`${formatAgentsSection(targetProject, packageRoot)}\n`)
        return 0
    }
    const command = localAgentsCommand(targetProject)
    if (parsed.mode === "check") {
        return checkAgentsTarget({
            target: parsed.target,
            project: targetProject,
            packageRoot,
            command,
            writeOut,
            writeError,
        })
    }
    try {
        applyAgentsTarget(parsed.target, targetProject, packageRoot, writeOut)
        return 0
    } catch (error) {
        if (!(error instanceof AgentsSectionError)) throw error
        const targetName = error.message.startsWith(copilotRelativePath) ? copilotRelativePath : "AGENTS.md"
        const detail = `${error.message}. ${targetName} was not changed. Remove duplicate or unmatched markers so one ${start} precedes one ${end}, then run ${command}`
        writeError(detail)
        return 1
    }
}
