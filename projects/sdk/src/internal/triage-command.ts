/**
 * Runs `fluxerly triage [options] [problem]` with optional `--agent`, `--model`, `--dir`, `--log <file|->`,
 * `--run <command>`, `--timeout <duration>`, `--debug <categories>`, `--out <file>`, `--json` and `--print`.
 * Collects redacted project and SDK facts alongside Fluxerly's triage playbook and either emits a shareable
 * Markdown brief or JSON envelope, prints a harness-agnostic prompt and session files for any coding agent,
 * or starts a detected CLI (Antigravity, Claude Code, Codex, OpenCode or T3 Code) inside the bot project
 * to diagnose whether an issue belongs to project code, Fluxer or `@neontechspace/fluxerly`
 */

import { spawn } from "node:child_process"
import {
    constants as fsConstants,
    accessSync,
    closeSync,
    existsSync,
    fstatSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    readFileSync,
    readSync,
    realpathSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs"
import { arch, homedir, platform as osPlatform, release as osRelease, tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { createInterface } from "node:readline/promises"
import { StringDecoder } from "node:string_decoder"
import { directoryFlag, isHelpFlag, parseTimeout, readOptionValue, splitOption } from "./cli-args.js"
import { isSensitiveLogFile, readCliFile } from "./cli-files.js"
import { endWithSignal, onStopSignals, slowStopNoticeMs, stopGraceMs, type StopSignal } from "./cli-exit.js"
import {
    cliJson,
    createCliErrorWriter,
    createCliTheme,
    stripAnsi,
    wrapCliText,
    type CliStreamLike,
    type CliTheme,
    type ReportState,
} from "./cli-theme.js"
import {
    errorCodes,
    logCodes,
    operationReasonMeanings,
    type ErrorCodeEntry,
    type LogCodeEntry,
} from "./code-catalogue.js"
import {
    collectProjectFacts,
    dependencyRange,
    readJsonc,
    redactHomePath,
    type DoctorCheck,
    type DoctorStatus,
    type ProjectFacts,
} from "./doctor-command.js"
import { crashAge, crashFolder, newestCrash, recentCrash } from "./crash-files.js"
import { environmentSecrets } from "./environment-secrets.js"
import { maskText, maskedMessage } from "./masking.js"
import { crashError } from "./triage-local.js"

export { redactHomePath }

export type TriageAgentId = "antigravity" | "claude" | "codex" | "opencode" | "t3code"
export type TriageAgentOption = TriageAgentId | "other"

export interface TriageAgentArgsContext {
    readonly launchPrompt: string
    readonly model?: string | undefined
    readonly targetProject: string
}

export interface TriageAgentSpec {
    readonly id: TriageAgentId
    readonly command: string
    readonly label: string
    readonly stateDirEnv: string
    readonly defaultStateDir: string
    readonly aliases?: readonly string[]
    readonly promptArgs?: readonly string[]
    readonly buildArgs?: (context: TriageAgentArgsContext) => readonly string[]
}

export const triageAgents: readonly TriageAgentSpec[] = Object.freeze([
    {
        id: "antigravity",
        command: "agy",
        label: "Antigravity",
        stateDirEnv: "GEMINI_HOME",
        defaultStateDir: ".gemini",
        promptArgs: ["--prompt-interactive"],
    },
    {
        id: "claude",
        command: "claude",
        label: "Claude Code",
        stateDirEnv: "CLAUDE_CONFIG_DIR",
        defaultStateDir: ".claude",
    },
    {
        id: "codex",
        command: "codex",
        label: "Codex",
        stateDirEnv: "CODEX_HOME",
        defaultStateDir: ".codex",
    },
    {
        id: "opencode",
        command: "opencode",
        label: "OpenCode",
        stateDirEnv: "OPENCODE_CONFIG_DIR",
        defaultStateDir: ".config/opencode",
        promptArgs: ["--prompt"],
    },
    {
        id: "t3code",
        command: "t3",
        label: "T3 Code",
        stateDirEnv: "T3CODE_HOME",
        defaultStateDir: ".t3",
        aliases: ["t3"],
        buildArgs: ({ launchPrompt, model, targetProject }) => [
            "thread",
            "start",
            "--title",
            "Fluxerly triage",
            ...(model === undefined ? [] : ["--model", model]),
            targetProject,
            launchPrompt,
        ],
    },
])

export interface TriageOptions {
    readonly agent?: TriageAgentOption | undefined
    readonly model?: string | undefined
    readonly dir?: string | undefined
    readonly logOnly?: boolean
    readonly preflight?: string
    readonly log?: string | undefined
    readonly run?: string | undefined
    readonly timeoutMs?: number | undefined
    readonly debug?: string | undefined
    readonly out?: string | undefined
    readonly json: boolean
    readonly problem?: string | undefined
    readonly print: boolean
}

export interface TriageTraceResult {
    readonly command: string
    readonly exitCode: number | null
    readonly signal: NodeJS.Signals | null
    readonly timedOut: boolean
    readonly durationMs?: number | undefined
    readonly output: string
    readonly truncated: boolean
    readonly errorMessage?: string | undefined
    /** The signal that asked triage itself to stop while the command ran */
    readonly stoppedBy?: StopSignal | undefined
}

export interface DetectedSdkCode {
    readonly code: string
    readonly kind: "log" | "error"
    readonly count: number
    readonly summary: string
    readonly action?: string | undefined
    readonly errorClass?: string | undefined
    readonly levels?: readonly string[] | undefined
}

export interface RedactedTsConfig {
    readonly valid: boolean
    readonly extends?: readonly string[] | undefined
    readonly compilerOptions?: Readonly<Record<string, string | boolean | readonly string[]>> | undefined
}

export interface RuntimeEnvironmentHints {
    readonly proxies: readonly { readonly variable: string; readonly value: string }[]
    readonly noProxySet: boolean
    readonly nodeOptionsSet: boolean
    readonly nodeOptions: string | null
}

interface DeclaredDependencies {
    readonly fluxerly: string | null
    readonly effect: string | null
    readonly typescript: string | null
    readonly typesNode: string | null
}

interface TriageExtraProjectFacts {
    readonly declaredDependencies: DeclaredDependencies
    readonly tsConfig: RedactedTsConfig | null
    readonly runtimeHints: RuntimeEnvironmentHints
}

interface TriageLogExcerpt {
    readonly path: string
    readonly excerpt: string
    readonly redactedFull: string
    readonly truncated: boolean
    /** How long ago the bot wrote this file, when triage found a crash file by itself */
    readonly crashAge?: string
}

interface TriageTraceContext {
    readonly result: TriageTraceResult
    readonly debug: string
    readonly redactedOutput: string
    readonly traceFilePath?: string | undefined
}

export interface TriageJsonEnvelope {
    readonly evidence: ReturnType<typeof triageEvidence>
    readonly schemaVersion: 1
    readonly generatedAt: string
    readonly facts: {
        readonly operatingSystem: {
            readonly platform: NodeJS.Platform
            readonly release: string
            readonly arch: string
        }
        readonly nodeVersion: string
        readonly packageManager: ProjectFacts["packageManager"]
        readonly projectFolder: string
        readonly cliVersion: string | null
        readonly cliFluxerCommit: string
        readonly installedSdkVersion: string | null
        readonly installedSdkFluxerCommit: string | null
        readonly sdkVersionMismatch: boolean
        readonly declaredDependencies: DeclaredDependencies
        readonly installedDependencies: {
            readonly effect: string | null
            readonly typescript: string | null
            readonly typesNode: string | null
        }
        readonly paths: {
            readonly installedSdk: string | null
            readonly sdkSource: string | null
            readonly agentsGuide: string | null
        }
        readonly hasTsConfig: boolean
        readonly tsConfig: RedactedTsConfig | null
        readonly runtimeHints: RuntimeEnvironmentHints
    }
    readonly doctor: {
        readonly ok: boolean
        readonly checks: readonly DoctorCheck[]
    }
    readonly detectedCodes: readonly DetectedSdkCode[]
    readonly reportedProblem: string | null
    readonly log: {
        readonly source: string
        readonly truncated: boolean
        readonly excerpt: string
    } | null
    readonly trace: {
        readonly command: string
        readonly debug: string
        readonly exitCode: number | null
        readonly signal: NodeJS.Signals | null
        readonly timedOut: boolean
        readonly durationMs: number | null
        readonly truncated: boolean
        readonly errorMessage: string | null
        readonly excerpt: string
    } | null
}

interface TriageSessionFiles {
    readonly sessionDir: string
    readonly promptFilePath: string
    readonly contextFilePath: string
    readonly traceFilePath?: string | undefined
}

export interface TriageSpawnRequest {
    readonly command: string
    readonly args: readonly string[]
    readonly cwd: string
    readonly shell: boolean
    readonly windowsVerbatimArguments?: boolean | undefined
}

export interface TriageEnvironment {
    readonly project: string
    readonly packageRoot: string
    readonly input: NodeJS.ReadableStream & { readonly isTTY?: boolean | undefined }
    readonly output: NodeJS.WritableStream & CliStreamLike
    readonly errorOutput: NodeJS.WritableStream & CliStreamLike
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly platform?: NodeJS.Platform
    readonly nodeVersion?: string
    readonly osRelease?: string
    readonly osArch?: string
    readonly homedir?: string
    readonly sessionRoot?: string
    readonly traceTimeoutMs?: number
    readonly detectCommand?: (command: string) => string | undefined
    readonly spawnSession?: (request: TriageSpawnRequest) => Promise<number>
    readonly copyToClipboard?: (text: string) => Promise<boolean>
    readonly runTraceCommand?: (
        command: string,
        options: {
            readonly cwd: string
            readonly env: Readonly<Record<string, string | undefined>>
            readonly timeoutMs: number
        },
    ) => Promise<TriageTraceResult>
}

const agentAliases = new Map<string, TriageAgentOption>([
    ...triageAgents.flatMap((agent): [string, TriageAgentOption][] => [
        [agent.id, agent.id],
        ...(agent.aliases ?? []).map((alias): [string, TriageAgentOption] => [alias, agent.id]),
    ]),
    ["other", "other"],
    ["any", "other"],
])

const validDebugCategories = new Set([
    "lifecycle",
    "gateway",
    "rest",
    "ratelimit",
    "cache",
    "events",
    "commands",
    "collectors",
    "supervisor",
    "sdk",
])
const minTraceTimeoutMs = 50
const maxTraceTimeoutMs = 600_000
const maxLogReadBytes = 262_144
const maxLogExcerptChars = 16_000
const maxTraceCaptureChars = 256_000
const defaultTraceTimeoutMs = 30_000
// A bot that --run starts may use its whole shutdown drain and then still has to close its connection
const traceStopGraceMs = stopGraceMs + 2_000
// Output can still arrive for a moment after the command ends
const traceOutputDrainMs = 50
const maxTraceRawLineChars = 262_144
const maxTraceRawBufferChars = 1_048_576

/** Parse a `--timeout` duration string (`45s`, `60000`, `500ms`, `2m`) into milliseconds */
export function parseTriageTimeout(raw: string): number | undefined {
    return parseTimeout(raw, { minMs: minTraceTimeoutMs, maxMs: maxTraceTimeoutMs })
}

function parseTriageDebug(
    raw: string,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly message: string } {
    const trimmed = raw.trim()
    if (!trimmed) return { ok: false, message: "The --debug option requires one or more debug categories" }
    const lowered = trimmed.toLowerCase()
    if (lowered === "0" || lowered === "false" || lowered === "1" || lowered === "true" || trimmed === "*")
        return { ok: true, value: lowered }
    const parts = trimmed
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean)
    if (parts.length === 0) return { ok: false, message: "The --debug option requires one or more debug categories" }
    const unknown = parts.filter((part) => !validDebugCategories.has(part))
    if (unknown.length > 0)
        return {
            ok: false,
            message: `Unsupported --debug category "${unknown[0]}". Use 1, true, *, 0, false or a comma-separated list of ${[...validDebugCategories].join(", ")}`,
        }
    return { ok: true, value: [...new Set(parts)].join(",") }
}

interface MutableTriageParseState {
    agent?: TriageAgentOption | undefined
    model?: string | undefined
    dir?: string | undefined
    logOnly?: boolean
    preflight?: string
    log?: string | undefined
    run?: string | undefined
    timeoutMs?: number | undefined
    debug?: string | undefined
    out?: string | undefined
    json: boolean
    print: boolean
}

type OptionValueHandler = (value: string | undefined, state: MutableTriageParseState) => string | undefined

const valueOptionHandlers: Readonly<Record<string, OptionValueHandler>> = {
    "--agent": (value, state) => {
        if (state.agent !== undefined) return "The --agent option was passed more than once"
        if (!value || value.startsWith("-"))
            return "The --agent option requires antigravity, claude, codex, opencode, t3code or other"
        const resolved = agentAliases.get(value.toLowerCase())
        if (resolved === undefined)
            return `Unsupported --agent value "${value}". Supported agents are antigravity, claude, codex, opencode, t3code and other`
        state.agent = resolved
        return undefined
    },
    "--model": (value, state) => {
        if (state.model !== undefined) return "The --model option was passed more than once"
        if (!value || value.trim() === "" || value.startsWith("-"))
            return "The --model option requires a model identifier"
        state.model = value
        return undefined
    },
    "--dir": (value, state) => {
        if (state.dir !== undefined) return "The --dir option was passed more than once"
        if (!value || value.trim() === "" || value.startsWith("-")) return "The --dir option requires a folder path"
        state.dir = value
        return undefined
    },
    "--preflight": (value, state) => {
        if (state.preflight !== undefined || !value?.trim() || value.startsWith("-"))
            return "Pass --preflight once with a report path"
        state.preflight = value
        return undefined
    },
    "--log": (value, state) => {
        if (state.log !== undefined) return "The --log option was passed more than once"
        if (!value || value.trim() === "" || (value.startsWith("-") && value !== "-"))
            return "The --log option requires a log file path or - for standard input"
        state.log = value
        return undefined
    },
    "--run": (value, state) => {
        if (state.run !== undefined) return "The --run option was passed more than once"
        const trimmed = value?.trim() ?? ""
        if (!trimmed || trimmed.startsWith("-")) return "The --run option requires a command string to execute"
        state.run = trimmed
        return undefined
    },
    "--timeout": (value, state) => {
        if (state.timeoutMs !== undefined) return "The --timeout option was passed more than once"
        if (!value || value.trim() === "" || value.startsWith("-"))
            return "The --timeout option requires a duration such as 45s, 60000 or 2m"
        const parsedMs = parseTriageTimeout(value)
        if (parsedMs === undefined)
            return `Invalid --timeout value "${value}". Use a duration between 50ms and 10m such as 45s, 60000 or 2m`
        state.timeoutMs = parsedMs
        return undefined
    },
    "--debug": (value, state) => {
        if (state.debug !== undefined) return "The --debug option was passed more than once"
        if (!value || value.trim() === "" || value.startsWith("-"))
            return "The --debug option requires debug categories such as rest,gateway or *"
        const validated = parseTriageDebug(value)
        if (!validated.ok) return validated.message
        state.debug = validated.value
        return undefined
    },
    "--out": (value, state) => {
        if (state.out !== undefined) return "The --out option was passed more than once"
        if (!value || value.trim() === "" || value.startsWith("-"))
            return "The --out option requires an output file path"
        state.out = value
        return undefined
    },
}

function applyBooleanOption(
    flag: "--print" | "--json",
    inlineValue: string | undefined,
    state: MutableTriageParseState,
): string | undefined {
    if (inlineValue !== undefined) return `The ${flag} option does not take a value`
    if (flag === "--print") {
        if (state.print) return "The --print option was passed more than once"
        state.print = true
        return undefined
    }
    if (state.json) return "The --json option was passed more than once"
    state.json = true
    return undefined
}

function applyTriageOption(
    args: readonly string[],
    index: number,
    state: MutableTriageParseState,
): { readonly ok: true; readonly nextIndex: number } | { readonly ok: false; readonly message: string } {
    const { flag, inlineValue } = splitOption(args[index]!)
    if (flag === "--log-only") {
        if (inlineValue !== undefined || state.logOnly)
            return { ok: false, message: "Pass --log-only once without a value" }
        state.logOnly = true
        return { ok: true, nextIndex: index }
    }
    if (flag === "--print" || flag === "--json") {
        const message = applyBooleanOption(flag, inlineValue, state)
        return message === undefined ? { ok: true, nextIndex: index } : { ok: false, message }
    }
    const handler = valueOptionHandlers[flag]
    if (!handler) return { ok: false, message: `Unknown argument "${args[index]}" for triage` }
    const { value, nextIndex } = readOptionValue(args, index, inlineValue)
    const message = handler(value, state)
    return message === undefined ? { ok: true, nextIndex } : { ok: false, message }
}

function validateTriageOptionCombinations(state: MutableTriageParseState): string | undefined {
    if (state.print && state.json) return "The --print option cannot be combined with --json"
    if (state.out !== undefined && state.print) return "The --out option cannot be combined with --print"
    if (state.out !== undefined && state.json) return "The --out option cannot be combined with --json"
    if (state.print && (state.agent !== undefined || state.model !== undefined))
        return "The --print option cannot be combined with --agent or --model"
    if (state.json && (state.agent !== undefined || state.model !== undefined))
        return "The --json option cannot be combined with --agent or --model"
    if (state.out !== undefined && (state.agent !== undefined || state.model !== undefined))
        return "The --out option cannot be combined with --agent or --model"
    if (state.agent === "other" && state.model !== undefined)
        return "The --model option cannot be combined with --agent other"
    if (state.timeoutMs !== undefined && state.run === undefined) return "The --timeout option requires --run"
    if (state.debug !== undefined && state.run === undefined) return "The --debug option requires --run"
    return undefined
}

/** Parse `fluxerly triage` CLI arguments and return validated options, help, or a specific 1-line error */
export function parseTriageArguments(
    args: readonly string[],
):
    | { readonly ok: true; readonly options: TriageOptions }
    | { readonly ok: "help" }
    | { readonly ok: false; readonly message: string } {
    const state: MutableTriageParseState = { json: false, print: false }
    const problemParts: string[] = []
    let afterSeparator = false

    for (let index = 0; index < args.length; index += 1) {
        const arg = args[index]!
        if (afterSeparator) {
            problemParts.push(arg)
            continue
        }
        if (arg === "--") {
            afterSeparator = true
            continue
        }
        if (isHelpFlag(arg)) return { ok: "help" }
        if (arg.startsWith("-")) {
            const outcome = applyTriageOption(args, index, state)
            if (!outcome.ok) return outcome
            index = outcome.nextIndex
        } else {
            problemParts.push(arg)
        }
    }

    if (state.preflight && state.log) return { ok: false, message: "Choose a saved permission check or a log" }
    if (
        (state.logOnly || state.preflight) &&
        (state.run || state.agent || state.model || state.out || problemParts.length)
    )
        return { ok: false, message: "Local reports accept only a source, --dir and --json or --print" }
    const combinationError = validateTriageOptionCombinations(state)
    if (combinationError !== undefined) return { ok: false, message: combinationError }

    const joinedProblem = problemParts.join(" ").trim()
    const problem = joinedProblem.length > 0 ? joinedProblem : undefined
    return {
        ok: true,
        options: {
            agent: state.agent,
            model: state.model,
            dir: state.dir,
            log: state.log,
            ...(state.logOnly && { logOnly: true }),
            ...(state.preflight && { preflight: state.preflight }),
            run: state.run,
            timeoutMs: state.timeoutMs,
            debug: state.debug,
            out: state.out,
            json: state.json,
            problem,
            print: state.print,
        },
    }
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function isWindowsDrivePath(value: string): boolean {
    return /^[A-Za-z]:[/\\]/.test(value)
}

/**
 * Redact home directory appearances inside arbitrary text, stack traces, JSON strings and ESM `file://` URLs
 * while enforcing path boundaries so sibling usernames such as `/home/alice2` are never corrupted
 */
function redactHomeInText(text: string, home: string): string {
    if (!home) return text
    const normalizedHome = home.replace(/[/\\]+$/, "")
    if (!normalizedHome || normalizedHome === "/" || /^[A-Za-z]:$/.test(normalizedHome)) return text
    const forwardHome = normalizedHome.replaceAll("\\", "/")
    const jsonEscapedHome = normalizedHome.replaceAll("\\", "\\\\")
    const encodedForwardHome = forwardHome
        .split("/")
        .map((segment, index) => (index === 0 && /^[A-Za-z]:$/.test(segment) ? segment : encodeURIComponent(segment)))
        .join("/")

    const variants = [...new Set([normalizedHome, forwardHome, jsonEscapedHome, encodedForwardHome])]
        .filter((variant) => variant.length > 0)
        .sort((left, right) => right.length - left.length)
        .map(escapeRegExp)

    const windowsDrive = isWindowsDrivePath(normalizedHome)
    const leftBoundary = windowsDrive ? "(?<=^|[\\s\"'`(\\[{<=:,;]|file:///)" : "(?<=^|[\\s\"'`(\\[{<=:,;]|file://)"
    const rightBoundary = "(?=$|[/\\\\\\s\"'`\\)\\]},;:?#]|\\.(?:\\s|$))"
    const pattern = new RegExp(`${leftBoundary}(?:${variants.join("|")})${rightBoundary}`, windowsDrive ? "gi" : "g")
    return text.replace(pattern, "~")
}

function readBundledPlaybook(packageRoot: string): string {
    const playbookPath = join(packageRoot, "agents", "TRIAGE.md")
    if (existsSync(playbookPath)) return readFileSync(playbookPath, "utf8").trimEnd()
    return [
        "# Fluxerly triage playbook",
        "",
        "Use the accompanying triage context and the installed SDK source to investigate the reported problem",
        "Separate bot configuration, Fluxer behavior and SDK bugs, prefer createTestBot reproductions, redact all secrets and ask before modifying files or posting issues",
    ].join("\n")
}

/** Strip ANSI escapes, mask credentials and configured secrets, and redact home directory paths in inline text */
export function redactInlineText(text: string, home: string, secrets: readonly string[] = []): string {
    const clean = stripAnsi(text)
    const masked = maskText(clean, secrets)
    return redactHomeInText(masked, home)
}

function sliceRedactedTail(masked: string, maxChars: number): string {
    if (masked.length <= maxChars) return masked
    let start = masked.length - maxChars
    for (const marker of ["[redacted]", "[REDACTED]"]) {
        const markerStart = masked.lastIndexOf(marker, start)
        if (markerStart !== -1 && markerStart < start && markerStart + marker.length > start) {
            start = markerStart + marker.length
        }
    }
    return masked.slice(start)
}

function redactAndTail(
    raw: string,
    maxChars: number,
    home: string,
    secrets: readonly string[] = [],
): { readonly text: string; readonly redactedFull: string; readonly truncated: boolean } {
    const redactedFull = redactInlineText(raw, home, secrets)
    return {
        text: sliceRedactedTail(redactedFull, maxChars),
        redactedFull,
        truncated: raw.length > maxChars || redactedFull.length > maxChars,
    }
}

function markdownCodeFence(body: string): string {
    let longest = 2
    for (const match of body.matchAll(/`+/g)) {
        if (match[0].length > longest) longest = match[0].length
    }
    return "`".repeat(longest + 1)
}

function dropLeadingPartialLine(raw: string): string {
    const firstNewline = raw.indexOf("\n")
    return firstNewline === -1 ? "[omitted oversized line]" : raw.slice(firstNewline + 1)
}

function firstCompleteLine(tail: Buffer, total: number) {
    const firstBreak = tail.indexOf(10)
    return firstBreak < 0 ? total : total - tail.length + firstBreak + 1
}

function readBoundedFileTail(
    realPath: string,
    displayPath: string,
    limit: number,
):
    | { readonly ok: true; readonly raw: string; readonly startByte: number; readonly byteTruncated: boolean }
    | { readonly ok: false; readonly message: string } {
    let fd: number | undefined
    try {
        fd = openSync(realPath, "r")
        const fdStats = fstatSync(fd)
        if (!fdStats.isFile())
            return {
                ok: false,
                message: `Refusing to read "${displayPath}" with --log because it is not a regular file`,
            }
        const fileSize = fdStats.size
        const byteTruncated = fileSize > limit
        const startOffset = byteTruncated ? fileSize - limit : 0
        const toRead = fileSize - startOffset
        const buffer = Buffer.allocUnsafe(toRead)
        let totalRead = 0
        while (totalRead < toRead) {
            const bytesRead = readSync(fd, buffer, totalRead, toRead - totalRead, startOffset + totalRead)
            if (bytesRead <= 0) break
            totalRead += bytesRead
        }
        const decoded = buffer.subarray(0, totalRead).toString("utf8")
        return {
            ok: true,
            raw: byteTruncated ? dropLeadingPartialLine(decoded) : decoded,
            startByte: byteTruncated ? firstCompleteLine(buffer.subarray(0, totalRead), fileSize) : 0,
            byteTruncated,
        }
    } catch (error) {
        const message = maskedMessage(error)
        const detail = message ? ` (${message})` : ""
        return { ok: false, message: `Could not read log file "${displayPath}"${detail}` }
    } finally {
        if (fd !== undefined) {
            try {
                closeSync(fd)
            } catch {
                // allow-silent: Closing an already-failed descriptor cannot change the read result
            }
        }
    }
}

function readRedactedLogTail(
    filePath: string,
    home: string,
    secrets: readonly string[] = [],
    limit = maxLogReadBytes,
):
    | {
          readonly ok: true
          readonly startByte: number
          readonly excerpt: string
          readonly redactedFull: string
          readonly truncated: boolean
      }
    | { readonly ok: false; readonly message: string } {
    if (isSensitiveLogFile(filePath))
        return {
            ok: false,
            message: `Refusing to read "${basename(filePath)}" with --log because it looks like a credential or secret file`,
        }
    let stats
    try {
        stats = statSync(filePath)
    } catch (error) {
        const errCode = (error as NodeJS.ErrnoException).code
        if (errCode === "ENOENT") return { ok: false, message: `Log file "${filePath}" was not found` }
        const message = maskedMessage(error)
        const detail = message ? ` (${message})` : ""
        return { ok: false, message: `Could not read log file "${filePath}"${detail}` }
    }
    if (!stats.isFile())
        return {
            ok: false,
            message: `Refusing to read "${filePath}" with --log because it is not a regular file`,
        }
    let realPath: string
    try {
        realPath = realpathSync(filePath)
    } catch (error) {
        const message = maskedMessage(error)
        const detail = message ? ` (${message})` : ""
        return { ok: false, message: `Could not resolve log file "${filePath}"${detail}` }
    }
    if (isSensitiveLogFile(realPath))
        return {
            ok: false,
            message: `Refusing to read "${basename(filePath)}" with --log because it resolves to a credential or secret file`,
        }
    const loaded = readBoundedFileTail(realPath, filePath, limit)
    if (!loaded.ok) return loaded
    const tailed = redactAndTail(loaded.raw, maxLogExcerptChars, home, secrets)
    return {
        ok: true,
        startByte: loaded.startByte,
        excerpt: tailed.text.trimEnd(),
        redactedFull: tailed.redactedFull,
        truncated: loaded.byteTruncated || tailed.truncated,
    }
}

function readRedactedStreamTail(
    stream: NodeJS.ReadableStream,
    home: string,
    secrets: readonly string[] = [],
    limit = maxLogReadBytes,
): Promise<
    | {
          readonly ok: true
          readonly startByte: number
          readonly excerpt: string
          readonly redactedFull: string
          readonly truncated: boolean
      }
    | { readonly ok: false; readonly message: string }
> {
    const streamState = stream as { readonly readableEnded?: boolean; readonly destroyed?: boolean }
    if (streamState.readableEnded === true || streamState.destroyed === true) {
        return Promise.resolve({ ok: true, startByte: 0, excerpt: "", redactedFull: "", truncated: false })
    }
    return new Promise((resolveStream) => {
        const chunks: Buffer[] = []
        let totalBytes = 0
        let bufferedBytes = 0
        let byteTruncated = false
        let settled = false

        const onData = (rawChunk: Buffer | string) => {
            const chunk = typeof rawChunk === "string" ? Buffer.from(rawChunk, "utf8") : rawChunk
            totalBytes += chunk.length
            if (chunk.length === 0) return
            if (chunk.length >= limit) {
                if (bufferedBytes > 0 || chunk.length > limit) byteTruncated = true
                chunks.length = 0
                chunks.push(chunk.subarray(chunk.length - limit))
                bufferedBytes = limit
                return
            }
            chunks.push(chunk)
            bufferedBytes += chunk.length
            while (bufferedBytes > limit) {
                byteTruncated = true
                const excess = bufferedBytes - limit
                const head = chunks[0]!
                if (head.length <= excess) {
                    chunks.shift()
                    bufferedBytes -= head.length
                } else {
                    chunks[0] = head.subarray(excess)
                    bufferedBytes -= excess
                }
            }
        }

        const cleanup = () => {
            stream.off("data", onData)
            stream.off("end", onEnd)
            stream.off("close", onEnd)
            stream.off("error", onError)
        }

        const onEnd = () => {
            if (settled) return
            settled = true
            cleanup()
            const retained = Buffer.concat(chunks, bufferedBytes)
            const decoded = retained.toString("utf8")
            const raw = byteTruncated ? dropLeadingPartialLine(decoded) : decoded
            const tailed = redactAndTail(raw, maxLogExcerptChars, home, secrets)
            resolveStream({
                ok: true,
                startByte: byteTruncated ? firstCompleteLine(retained, totalBytes) : 0,
                excerpt: tailed.text.trimEnd(),
                redactedFull: tailed.redactedFull,
                truncated: byteTruncated || tailed.truncated,
            })
        }

        const onError = (error: unknown) => {
            if (settled) return
            settled = true
            cleanup()
            const message = maskedMessage(error)
            const detail = message ? ` (${message})` : ""
            resolveStream({ ok: false, message: `Could not read log from standard input${detail}` })
        }

        stream.on("data", onData)
        stream.once("end", onEnd)
        stream.once("close", onEnd)
        stream.once("error", onError)
    })
}

function existingOutputFile(filePath: string) {
    return {
        ok: false,
        message: `Failed to write the triage brief because ${filePath} already exists`,
        hint: "Choose a new filename",
    } as const
}

type OutputCheck =
    { readonly ok: true } | { readonly ok: false; readonly message: string; readonly hint?: string | undefined }

function validateOutputPath(filePath: string): OutputCheck {
    const absPath = resolve(filePath)
    if (isSensitiveLogFile(filePath) || isSensitiveLogFile(absPath))
        return {
            ok: false,
            message: `Refusing to write "${basename(filePath)}" with --out because it looks like a credential or secret file`,
        }
    try {
        const linkStats = lstatSync(absPath)
        if (linkStats.isSymbolicLink())
            return {
                ok: false,
                message: `Refusing to write "${filePath}" with --out because it is a symbolic link`,
            }
        if (linkStats.isDirectory())
            return {
                ok: false,
                message: `Output path "${filePath}" is a directory. Pass a file path to --out`,
            }
        if (!linkStats.isFile())
            return {
                ok: false,
                message: `Refusing to write "${filePath}" with --out because it is not a regular file`,
            }
        return existingOutputFile(filePath)
    } catch (error) {
        const errCode = (error as NodeJS.ErrnoException).code
        if (errCode !== "ENOENT") {
            const detail = maskedMessage(error)
            return {
                ok: false,
                message: `Could not inspect output path "${filePath}"${detail ? ` (${detail})` : ""}`,
            }
        }
    }

    const missingTail: string[] = [basename(absPath)]
    let current = dirname(absPath)
    for (;;) {
        try {
            const ancestorStats = lstatSync(current)
            if (!ancestorStats.isDirectory() && !ancestorStats.isSymbolicLink())
                return {
                    ok: false,
                    message: `Output parent path "${current}" is not a directory`,
                }
            let realAncestor: string
            try {
                realAncestor = realpathSync(current)
            } catch (error) {
                const detail = maskedMessage(error)
                return {
                    ok: false,
                    message: `Could not resolve output directory "${current}"${detail ? ` (${detail})` : ""}`,
                }
            }
            if (!statSync(realAncestor).isDirectory())
                return {
                    ok: false,
                    message: `Output parent path "${current}" is not a directory`,
                }
            const resolvedTarget = join(realAncestor, ...missingTail)
            if (isSensitiveLogFile(resolvedTarget))
                return {
                    ok: false,
                    message: `Refusing to write "${basename(filePath)}" with --out because its resolved path looks like a credential or secret file`,
                }
            break
        } catch (error) {
            const errCode = (error as NodeJS.ErrnoException).code
            if (errCode !== "ENOENT") {
                const detail = maskedMessage(error)
                return {
                    ok: false,
                    message: `Could not inspect output directory "${current}"${detail ? ` (${detail})` : ""}`,
                }
            }
            const parent = dirname(current)
            if (parent === current) break
            missingTail.unshift(basename(current))
            current = parent
        }
    }
    return { ok: true }
}

interface CatalogErrorRecord {
    readonly entry: ErrorCodeEntry
    readonly summary: string
}

const logCodeLookup = new Map<string, LogCodeEntry>(Object.entries(logCodes))
const errorCodeLookup = new Map<string, CatalogErrorRecord>()

function buildErrorSummary(entry: ErrorCodeEntry, reasonKey?: string): string {
    const reasonText =
        reasonKey !== undefined && reasonKey in operationReasonMeanings
            ? operationReasonMeanings[reasonKey as keyof typeof operationReasonMeanings]
            : undefined
    if (reasonText !== undefined && entry.meaning.includes("operation reasons")) {
        const firstPeriod = entry.meaning.indexOf(".")
        const lead = firstPeriod > 0 ? entry.meaning.slice(0, firstPeriod + 1) : entry.meaning
        return `${lead} ${reasonText}`
    }
    return entry.meaning
}

for (const [patternKey, entry] of Object.entries(errorCodes) as [string, ErrorCodeEntry][]) {
    if (!patternKey.includes("<")) {
        errorCodeLookup.set(patternKey, { entry, summary: entry.meaning })
        continue
    }
    if (patternKey === "connection.<phase>.<reason>") {
        for (const phase of ["discovery", "gateway"]) {
            for (const reason of ["network", "protocol", "closed"]) {
                errorCodeLookup.set(`connection.${phase}.${reason}`, { entry, summary: entry.meaning })
            }
        }
        continue
    }
    if (entry.values) {
        for (const value of entry.values) {
            const concrete = patternKey.replace(/<[^>]+>/, value)
            errorCodeLookup.set(concrete, { entry, summary: buildErrorSummary(entry, value) })
        }
    }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

interface DetectedCodeAccumulator {
    readonly code: string
    readonly kind: "log" | "error"
    count: number
    readonly summary: string
    readonly action?: string | undefined
    readonly errorClass?: string | undefined
    readonly levels?: readonly string[] | undefined
}

function recordCatalogCode(
    counts: Map<string, DetectedCodeAccumulator>,
    code: string,
    preferKind: "log" | "error",
): boolean {
    const logEntry = logCodeLookup.get(code)
    const errEntry = errorCodeLookup.get(code)
    const chosenKind: "log" | "error" | undefined =
        preferKind === "error"
            ? errEntry
                ? "error"
                : logEntry
                  ? "log"
                  : undefined
            : logEntry
              ? "log"
              : errEntry
                ? "error"
                : undefined
    if (chosenKind === undefined) return false
    const key = `${chosenKind}:${code}`
    const existing = counts.get(key)
    if (existing) {
        existing.count += 1
        return true
    }
    if (chosenKind === "error" && errEntry) {
        counts.set(key, {
            code,
            kind: "error",
            count: 1,
            summary: errEntry.summary,
            action: errEntry.entry.action,
            errorClass: errEntry.entry.error,
        })
    } else if (logEntry) {
        counts.set(key, {
            code,
            kind: "log",
            count: 1,
            summary: logEntry.meaning,
            action: logEntry.action,
            levels: logEntry.levels,
        })
    }
    return true
}

function collectErrorObjectCodes(value: unknown, counts: Map<string, DetectedCodeAccumulator>, depth = 0): void {
    if (!isPlainRecord(value) || depth > 6) return
    if (typeof value.code === "string") recordCatalogCode(counts, value.code, "error")
    if (value.cause !== undefined) collectErrorObjectCodes(value.cause, counts, depth + 1)
    if (Array.isArray(value.errors)) {
        for (const member of value.errors.slice(0, 16)) collectErrorObjectCodes(member, counts, depth + 1)
    }
}

const bracketCodePattern = /\[([a-z][a-zA-Z0-9]*(?:\.[a-z][a-zA-Z0-9]*)+)\]/g
const errorClassBeforeBracketPattern = /(?:Error|Defect)\s*$/
const propertyCodePattern = /(?:^|[\s{,])"?code"?\s*[:=]\s*["']([a-z][a-zA-Z0-9]*(?:\.[a-z][a-zA-Z0-9]*)+)["']/g

function scanTextLineForCodes(line: string, counts: Map<string, DetectedCodeAccumulator>): void {
    const trimmed = line.trim()
    if (!trimmed) return
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
        try {
            const parsed: unknown = JSON.parse(trimmed)
            if (isPlainRecord(parsed) && (typeof parsed.code === "string" || isPlainRecord(parsed.error))) {
                if (typeof parsed.code === "string") recordCatalogCode(counts, parsed.code, "log")
                if (parsed.error !== undefined) collectErrorObjectCodes(parsed.error, counts, 0)
                if (Array.isArray(parsed.otherErrors)) {
                    for (const other of parsed.otherErrors.slice(0, 16)) collectErrorObjectCodes(other, counts, 0)
                }
                return
            }
        } catch {
            // allow-silent: Non-JSON lines fall through to bracket and property scanning
        }
    }
    const simulator = /^(?:\[expected\] )?\[(?:failure|expected|trace|debug|info|warn|error|fatal)\]\s+([\w.]+):/.exec(
        trimmed,
    )
    let found = simulator ? recordCatalogCode(counts, simulator[1]!, "log") : false
    for (const match of line.matchAll(/\(([a-z][\w]*(?:\.[a-z][\w]*)+)\)/g)) {
        if (recordCatalogCode(counts, match[1]!, "error")) found = true
    }
    bracketCodePattern.lastIndex = 0
    for (let match = bracketCodePattern.exec(line); match !== null; match = bracketCodePattern.exec(line)) {
        const before = line.slice(Math.max(0, match.index - 40), match.index)
        const preferKind = errorClassBeforeBracketPattern.test(before) ? "error" : "log"
        if (recordCatalogCode(counts, match[1]!, preferKind)) found = true
    }
    propertyCodePattern.lastIndex = 0
    for (let match = propertyCodePattern.exec(line); match !== null; match = propertyCodePattern.exec(line)) {
        if (recordCatalogCode(counts, match[1]!, "error")) found = true
    }
    if (found) return
    // A bot's own log line may name the code without brackets. A path or a method call is none
    for (const match of line.matchAll(/(?<![\w./\\-])[a-z]\w*(?:\.[a-z]\w*)+(?![\w(/\\=-])/g))
        recordCatalogCode(counts, match[0], "error")
}

function detectedCodeSeverityRank(item: DetectedSdkCode): number {
    if (item.kind === "error") return 0
    const levels = item.levels ?? []
    if (levels.includes("fatal") || levels.includes("error")) return 1
    if (levels.includes("warn")) return 2
    return 3
}

/** Scan redacted `--log` and `--run` text for catalogued SDK log and error codes */
export function detectSdkCodes(texts: readonly string[]): readonly DetectedSdkCode[] {
    const counts = new Map<string, DetectedCodeAccumulator>()
    for (const text of texts) {
        if (!text) continue
        for (const line of text.split(/\r?\n/)) scanTextLineForCodes(line, counts)
    }
    return [...counts.values()]
        .map((item): DetectedSdkCode => ({
            code: item.code,
            kind: item.kind,
            count: item.count,
            summary: item.summary,
            ...(item.action === undefined ? {} : { action: item.action }),
            ...(item.errorClass === undefined ? {} : { errorClass: item.errorClass }),
            ...(item.levels === undefined ? {} : { levels: item.levels }),
        }))
        .sort((left, right) => {
            const rankDiff = detectedCodeSeverityRank(left) - detectedCodeSeverityRank(right)
            if (rankDiff !== 0) return rankDiff
            if (right.count !== left.count) return right.count - left.count
            return left.code.localeCompare(right.code, "en")
        })
}

function escapeMarkdownCell(value: string): string {
    return value.replaceAll("\r", " ").replaceAll("\n", " ").replaceAll("|", "\\|").trim()
}

function formatDetectedCodesMarkdown(codes: readonly DetectedSdkCode[]): readonly string[] {
    if (codes.length === 0) return []
    const lines = [
        "",
        "## Detected SDK codes",
        "",
        "| Code | Kind | Count | Summary | Recommended action |",
        "| --- | --- | --- | --- | --- |",
    ]
    for (const item of codes.slice(0, 30)) {
        const kindLabel =
            item.kind === "error"
                ? item.errorClass
                    ? `error (\`${item.errorClass}\`)`
                    : "error"
                : item.levels?.length
                  ? `log (${item.levels.join("/")})`
                  : "log"
        const actionCell = item.action ? escapeMarkdownCell(item.action) : "None"
        lines.push(
            `| \`${item.code}\` | ${kindLabel} | ${item.count} | ${escapeMarkdownCell(item.summary)} | ${actionCell} |`,
        )
    }
    if (codes.length > 30) {
        lines.push("", `Showing 30 of ${codes.length} detected SDK codes`)
    }
    return lines
}

function readDeclaredDependencies(
    targetProject: string,
    home: string,
    secrets: readonly string[],
): DeclaredDependencies {
    const empty: DeclaredDependencies = { fluxerly: null, effect: null, typescript: null, typesNode: null }
    const manifestPath = join(targetProject, "package.json")
    if (!existsSync(manifestPath)) return empty
    try {
        const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"))
        if (!isPlainRecord(parsed)) return empty
        const readRange = (name: string): string | null => {
            const raw = dependencyRange(parsed, name)
            return raw === undefined ? null : redactInlineText(raw, home, secrets)
        }
        return {
            fluxerly: readRange("@neontechspace/fluxerly"),
            effect: readRange("effect"),
            typescript: readRange("typescript"),
            typesNode: readRange("@types/node"),
        }
    } catch {
        // allow-silent: Malformed package.json is already reported by static doctor checks
        return empty
    }
}

const safeTsConfigStringOptions = new Set(["module", "moduleResolution", "target", "jsx", "moduleDetection"])
const safeTsConfigBooleanOptions = new Set([
    "strict",
    "noEmit",
    "erasableSyntaxOnly",
    "verbatimModuleSyntax",
    "isolatedModules",
    "skipLibCheck",
    "exactOptionalPropertyTypes",
    "noUncheckedIndexedAccess",
    "allowImportingTsExtensions",
    "resolveJsonModule",
    "esModuleInterop",
    "declaration",
    "checkJs",
    "allowJs",
])
const safeTsConfigArrayOptions = new Set(["types", "lib"])

function readRedactedTsConfig(
    targetProject: string,
    home: string,
    secrets: readonly string[],
): RedactedTsConfig | null {
    const tsConfigPath = join(targetProject, "tsconfig.json")
    if (!existsSync(tsConfigPath)) return null
    const parsed = readJsonc(tsConfigPath)
    if (!parsed) return { valid: false }

    const rawExtends = parsed.extends
    let extendsList: string[] | undefined
    if (typeof rawExtends === "string" && rawExtends.trim()) {
        extendsList = [redactInlineText(rawExtends.trim(), home, secrets)]
    } else if (Array.isArray(rawExtends)) {
        const cleaned = rawExtends
            .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
            .slice(0, 10)
            .map((item) => redactInlineText(item.trim(), home, secrets))
        if (cleaned.length > 0) extendsList = cleaned
    }

    const safeCompilerOptions: Record<string, string | boolean | readonly string[]> = {}
    if (isPlainRecord(parsed.compilerOptions)) {
        for (const [key, value] of Object.entries(parsed.compilerOptions)) {
            if (safeTsConfigStringOptions.has(key) && typeof value === "string") {
                safeCompilerOptions[key] = redactInlineText(value, home, secrets)
            } else if (safeTsConfigBooleanOptions.has(key) && typeof value === "boolean") {
                safeCompilerOptions[key] = value
            } else if (safeTsConfigArrayOptions.has(key) && Array.isArray(value)) {
                safeCompilerOptions[key] = value
                    .filter((item): item is string => typeof item === "string")
                    .slice(0, 20)
                    .map((item) => redactInlineText(item, home, secrets))
            }
        }
    }

    return {
        valid: true,
        ...(extendsList === undefined ? {} : { extends: extendsList }),
        ...(Object.keys(safeCompilerOptions).length > 0 ? { compilerOptions: safeCompilerOptions } : {}),
    }
}

function redactProxyUrl(raw: string): string {
    const trimmed = raw.trim()
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`
    try {
        const parsed = new URL(withScheme)
        if (!parsed.host) return "set (unparseable URL)"
        return `${parsed.protocol}//${parsed.host}`
    } catch {
        // allow-silent: Malformed proxy URLs are never echoed verbatim because they can carry credentials
        return "set (unparseable URL)"
    }
}

function collectRuntimeHints(
    env: Readonly<Record<string, string | undefined>>,
    home: string,
    secrets: readonly string[],
): RuntimeEnvironmentHints {
    const proxyPairs: readonly (readonly [string, string])[] = [
        ["HTTPS_PROXY", "https_proxy"],
        ["HTTP_PROXY", "http_proxy"],
        ["ALL_PROXY", "all_proxy"],
    ]
    const proxies: { readonly variable: string; readonly value: string }[] = []
    for (const [upper, lower] of proxyPairs) {
        const value = env[upper]?.trim() || env[lower]?.trim()
        if (value) proxies.push({ variable: upper, value: redactProxyUrl(value) })
    }
    const noProxySet = Boolean(env.NO_PROXY?.trim() || env.no_proxy?.trim())
    const rawNodeOptions = env.NODE_OPTIONS?.trim()
    let nodeOptions: string | null = null
    if (rawNodeOptions) {
        const redacted = redactInlineText(rawNodeOptions, home, secrets)
        nodeOptions = redacted.length > 256 ? `${redacted.slice(0, 253)}...` : redacted
    }
    return {
        proxies,
        noProxySet,
        nodeOptionsSet: Boolean(rawNodeOptions),
        nodeOptions,
    }
}

function collectExtraProjectFacts(
    targetProject: string,
    home: string,
    env: Readonly<Record<string, string | undefined>>,
    secrets: readonly string[],
): TriageExtraProjectFacts {
    return {
        declaredDependencies: readDeclaredDependencies(targetProject, home, secrets),
        tsConfig: readRedactedTsConfig(targetProject, home, secrets),
        runtimeHints: collectRuntimeHints(env, home, secrets),
    }
}

function terminateTraceProcessTree(child: ReturnType<typeof spawn>, signal: "SIGTERM" | "SIGKILL"): void {
    const pid = child.pid
    if (process.platform === "win32") {
        // The tree can't be found from a process that ended, whose ID another process may have by now
        if (pid !== undefined && child.exitCode === null && child.signalCode === null) {
            try {
                const killer = spawn("taskkill", ["/pid", String(pid), "/t", "/f"], {
                    stdio: "ignore",
                    windowsHide: true,
                })
                killer.once("error", () => {
                    // allow-silent: Ignore missing Windows kill helper when falling back
                })
                killer.unref()
                return
            } catch {
                // allow-silent: Fall back to direct child.kill when process tree termination is unavailable
            }
        }
        try {
            child.kill(signal)
        } catch {
            // allow-silent: Process already exited
        }
        return
    }
    if (pid !== undefined) {
        try {
            process.kill(-pid, signal)
            return
        } catch {
            // allow-silent: Process group may already have exited; fall back to direct child.kill
        }
    }
    try {
        child.kill(signal)
    } catch {
        // allow-silent: Process already exited
    }
}

function processGroupAlive(pid: number): boolean {
    try {
        process.kill(-pid, 0)
        return true
    } catch {
        // allow-silent: Missing process group means no descendant remains
        return false
    }
}

function defaultRunTraceCommand(
    command: string,
    options: {
        readonly cwd: string
        readonly env: Readonly<Record<string, string | undefined>>
        readonly timeoutMs: number
        readonly homedir?: string | undefined
        readonly secrets?: readonly string[] | undefined
        readonly onSlowStop?: (() => void) | undefined
    },
): Promise<TriageTraceResult> {
    return new Promise((resolveTrace) => {
        const startedAt = Date.now()
        const debugValue = options.env.FLUXERLY_DEBUG?.trim() || "rest,gateway"
        const home = options.homedir ?? homedir()
        const secrets = options.secrets ?? environmentSecrets(options.env)
        const childEnv: Record<string, string | undefined> = {
            ...options.env,
            FLUXERLY_DEBUG: debugValue,
        }
        if (options.env.NO_COLOR === undefined && options.env.FLUXERLY_LOG_COLOR === undefined) {
            childEnv.NO_COLOR = "1"
        }
        const child = spawn(command, {
            cwd: options.cwd,
            env: childEnv,
            shell: true,
            detached: process.platform !== "win32",
            stdio: ["ignore", "pipe", "pipe"],
        })
        const groupAlive = () => process.platform !== "win32" && child.pid !== undefined && processGroupAlive(child.pid)
        let completedMasked = ""
        let completedRaw = ""
        let truncated = false
        let timedOut = false
        let settled = false
        let stopping = false
        let stoppedBy: StopSignal | undefined
        let exited: { readonly code: number | null; readonly signal: NodeJS.Signals | null } | undefined
        let stopPoll: ReturnType<typeof setInterval> | undefined
        let stopNotice: ReturnType<typeof setTimeout> | undefined
        let exitDrainTimer: ReturnType<typeof setTimeout> | undefined

        interface StreamBufferState {
            pendingLine: string
            droppingLongLine: boolean
            readonly decoder: StringDecoder
        }
        const createStreamState = (): StreamBufferState => ({
            pendingLine: "",
            droppingLongLine: false,
            decoder: new StringDecoder("utf8"),
        })
        const stdoutState = createStreamState()
        const stderrState = createStreamState()

        const flushCompletedRaw = () => {
            if (completedRaw.length === 0) return
            const maskedBatch = redactInlineText(completedRaw, home, secrets)
            completedRaw = ""
            const combined = completedMasked + maskedBatch
            if (combined.length > maxTraceCaptureChars) truncated = true
            completedMasked = sliceRedactedTail(combined, maxTraceCaptureChars)
        }

        const pushCompletedLine = (line: string) => {
            completedRaw += `${line}\n`
            if (completedRaw.length > maxTraceRawBufferChars) flushCompletedRaw()
        }

        const appendText = (state: StreamBufferState, text: string) => {
            let offset = 0
            while (offset < text.length) {
                const nlIndex = text.indexOf("\n", offset)
                if (state.droppingLongLine) {
                    if (nlIndex === -1) return
                    state.droppingLongLine = false
                    offset = nlIndex + 1
                    continue
                }
                if (nlIndex !== -1) {
                    const piece = text.slice(offset, nlIndex)
                    if (state.pendingLine.length + piece.length > maxTraceRawLineChars) {
                        state.pendingLine = ""
                        truncated = true
                        pushCompletedLine("[omitted oversized line]")
                    } else {
                        pushCompletedLine(state.pendingLine + piece)
                        state.pendingLine = ""
                    }
                    offset = nlIndex + 1
                } else {
                    const piece = text.slice(offset)
                    if (state.pendingLine.length + piece.length > maxTraceRawLineChars) {
                        state.pendingLine = ""
                        state.droppingLongLine = true
                        truncated = true
                        pushCompletedLine("[omitted oversized line]")
                    } else {
                        state.pendingLine += piece
                    }
                    return
                }
            }
        }

        child.stdout?.on("data", (chunk: Buffer) => appendText(stdoutState, stdoutState.decoder.write(chunk)))
        child.stderr?.on("data", (chunk: Buffer) => appendText(stderrState, stderrState.decoder.write(chunk)))
        const finish = (exitCode: number | null, signal: NodeJS.Signals | null, errorMessage?: string) => {
            if (settled) return
            settled = true
            removeSignalHandlers()
            clearTimeout(timer)
            if (stopPoll !== undefined) clearInterval(stopPoll)
            if (stopNotice !== undefined) clearTimeout(stopNotice)
            if (exitDrainTimer !== undefined) clearTimeout(exitDrainTimer)
            if (groupAlive()) terminateTraceProcessTree(child, "SIGKILL")
            const stdoutRest = stdoutState.decoder.end()
            if (stdoutRest.length > 0) appendText(stdoutState, stdoutRest)
            const stderrRest = stderrState.decoder.end()
            if (stderrRest.length > 0) appendText(stderrState, stderrRest)
            if (stdoutState.pendingLine.length > 0) pushCompletedLine(stdoutState.pendingLine)
            if (stderrState.pendingLine.length > 0) pushCompletedLine(stderrState.pendingLine)
            const maskedTail = completedRaw.length > 0 ? redactInlineText(completedRaw, home, secrets) : ""
            const combined = completedMasked + maskedTail
            const output = sliceRedactedTail(combined, maxTraceCaptureChars)
            resolveTrace({
                command,
                exitCode,
                signal,
                timedOut,
                durationMs: Math.max(0, Date.now() - startedAt),
                output,
                truncated: truncated || combined.length > maxTraceCaptureChars,
                errorMessage,
                ...(stoppedBy === undefined ? {} : { stoppedBy }),
            })
        }
        const kill = (code: number | null = null, signal: NodeJS.Signals | null = "SIGKILL") => {
            terminateTraceProcessTree(child, "SIGKILL")
            child.stdout?.destroy()
            child.stderr?.destroy()
            finish(code, signal)
        }
        const killAfterDrain = (code: number | null, signal: NodeJS.Signals | null) => {
            exitDrainTimer ??= setTimeout(() => kill(code, signal), traceOutputDrainMs)
        }
        // The shell can end before the bot it started, so stopping waits for the whole process group. On Windows, Ctrl+C
        // reaches every process of the console by itself. It ends the shell at once, while the bot keeps the output open
        // until it finished. Nothing else can ask a process to finish there, so a timeout ends the tree at once
        const stopTree = () => {
            if (stopping) return
            stopping = true
            clearTimeout(timer)
            const askedByConsole = process.platform === "win32" && stoppedBy !== undefined
            if (askedByConsole) clearTimeout(exitDrainTimer)
            else terminateTraceProcessTree(child, "SIGTERM")
            const deadline = Date.now() + traceStopGraceMs
            stopPoll = setInterval(() => {
                if (!askedByConsole && exited !== undefined && !groupAlive()) killAfterDrain(exited.code, exited.signal)
                else if (Date.now() >= deadline) kill()
            }, 25)
        }
        const removeSignalHandlers = onStopSignals(["SIGINT", "SIGTERM", "SIGHUP"], {
            stop: (signal) => {
                stoppedBy = signal
                stopNotice = setTimeout(() => options.onSlowStop?.(), slowStopNoticeMs)
                stopTree()
            },
            force: () => kill(),
        })
        const timer = setTimeout(() => {
            timedOut = true
            stopTree()
        }, options.timeoutMs)
        timer.unref()
        child.once("error", (error) => finish(null, null, maskedMessage(error) || "Failed to execute command"))
        child.once("exit", (code, signal) => {
            exited = { code, signal }
            if (!stopping) killAfterDrain(code, signal)
        })
        child.once("close", (code, signal) => {
            if (!stopping || !groupAlive()) finish(code, signal)
        })
    })
}

function formatDependencyLine(label: string, installed: string | undefined, declared: string | null): string {
    const installedText = installed === undefined ? "not installed in node_modules" : maskText(installed)
    return declared ? `- ${label}: ${installedText} (declared ${declared})` : `- ${label}: ${installedText}`
}

function formatTsConfigSummaryLines(tsConfig: RedactedTsConfig | null): readonly string[] {
    if (!tsConfig) return []
    if (!tsConfig.valid) return ["- tsconfig.json compilerOptions: Unreadable (invalid JSONC)"]
    const lines: string[] = []
    if (tsConfig.extends && tsConfig.extends.length > 0) {
        lines.push(`- tsconfig.json extends: ${tsConfig.extends.join(", ")}`)
    }
    if (tsConfig.compilerOptions) {
        const entries = Object.entries(tsConfig.compilerOptions).map(([key, value]) => {
            if (typeof value === "boolean") return `${key}=${value ? "true" : "false"}`
            if (typeof value === "string") return `${key}=${value}`
            const items: readonly string[] = value
            return `${key}=[${items.join(", ")}]`
        })
        if (entries.length > 0) lines.push(`- tsconfig.json compilerOptions: ${entries.join(", ")}`)
    }
    return lines
}

function formatRuntimeHintLines(hints: RuntimeEnvironmentHints): readonly string[] {
    const proxyParts = [
        ...hints.proxies.map((entry) => `${entry.variable}=${entry.value}`),
        ...(hints.noProxySet ? ["NO_PROXY=set"] : []),
    ]
    return [
        `- Proxy environment: ${proxyParts.length > 0 ? proxyParts.join(", ") : "none"}`,
        `- NODE_OPTIONS: ${hints.nodeOptionsSet ? `set (${hints.nodeOptions})` : "not set"}`,
    ]
}

interface TriageContextRenderInput {
    readonly facts: ProjectFacts
    readonly extraFacts: TriageExtraProjectFacts
    readonly project: string
    readonly nodeVersion: string
    readonly platform: NodeJS.Platform
    readonly osRelease: string
    readonly osArch: string
    readonly homedir: string
    readonly secrets?: readonly string[] | undefined
    readonly generatedAt: string
    readonly problem?: string | undefined
    readonly logExcerpt?: TriageLogExcerpt | undefined
    readonly trace?: TriageTraceContext | undefined
    readonly detectedCodes: readonly DetectedSdkCode[]
}

function triageEvidence(input: TriageContextRenderInput) {
    const { trace, logExcerpt, detectedCodes, facts } = input
    const symptom = input.problem ? redactInlineText(input.problem, input.homedir, input.secrets) : null
    const failed = facts.doctor.checks.filter((check) => check.status === "fail")
    const result = trace?.result
    const output = [trace?.redactedOutput, logExcerpt?.excerpt].filter(Boolean).join("\n")
    const intentional = output.split(/\r?\n/).some((line) => line.startsWith("[expected] "))
    // The excerpt can end before the error of a long record begins
    const crashed = crashError(logExcerpt?.redactedFull ?? output, redactHomePath(input.project, input.homedir))
    const failureLine =
        crashed?.error ??
        output
            .split(/\r?\n/)
            .find((line) => /^\s*(?:\[(?:failure|error|fatal)\]|(?:\w*Error|Audit failed):)/i.test(line))
    const failure =
        failureLine?.trim().slice(0, 320) ??
        (result?.errorMessage
            ? redactInlineText(result.errorMessage, input.homedir, input.secrets)
            : result?.timedOut
              ? "The command timed out"
              : result?.signal
                ? `The command stopped with ${result.signal}`
                : result?.exitCode
                  ? `The command exited with code ${result.exitCode}`
                  : (failed[0]?.message ?? null))
    const next = new Set<string>()
    if (crashed?.frame) next.add(`Start at the line in ${crashed.frame.replace(/^at /, "")}`)
    if (intentional && !failureLine)
        next.add("The simulated rejection was deliberate. Check the delivered replies against the scenario")
    else for (const item of detectedCodes) if (item.action) next.add(item.action)
    for (const check of failed) next.add(check.fix ?? check.message)
    if (!next.size)
        next.add(
            symptom || failure
                ? "Reproduce the symptom with an offline test and compare the log with the installed SDK"
                : "Collect the symptom and a redacted failure log",
        )
    return { symptom, failure, codes: detectedCodes.map((item) => item.code), next: [...next].slice(0, 3) }
}

function fullSymptom(input: TriageContextRenderInput): string[] {
    if (!input.problem || (input.problem.length <= 320 && !input.problem.includes("\n"))) return []
    return ["", "## Reported symptom", "", redactInlineText(input.problem, input.homedir, input.secrets)]
}

function evidenceMarkdown(input: TriageContextRenderInput): string[] {
    const { symptom, failure, codes, next } = triageEvidence(input)
    const short = (value: string) => value.replace(/\s+/g, " ").slice(0, 320)
    return [
        "## Evidence",
        "",
        `- Reported symptom: ${symptom ? short(symptom) : "Not provided"}`,
        `- Failure: ${failure ? short(failure) : "None identified"}`,
        `- Detected codes: ${codes.slice(0, 5).join(", ") || "None"}`,
        "",
        "### Next Checks",
        "",
        ...next.map((item) => `- ${item}`),
        "",
        failure
            ? "The cause still needs confirmation. Repeat the failing step after the suggested check"
            : "The failing step is unknown. Capture its output to identify it",
        "",
    ]
}

/** Render redacted machine, SDK and static doctor facts as Markdown for `triage-context.md` */
function formatTriageContext(input: TriageContextRenderInput): string {
    const { facts, extraFacts } = input
    const redact = (value: string) => redactHomePath(value, input.homedir)
    const statusLabels: Record<DoctorStatus, string> = { pass: "OK", warn: "WARN", fail: "FAIL" }
    const installedPin = facts.installedSdkFluxerCommit
        ? `${facts.installedSdkFluxerCommit} (${facts.installedSdkFluxerCommit.slice(0, 7)})`
        : "unknown (older SDK release or not installed)"
    const cliPin = `${facts.cliFluxerCommit} (${facts.cliFluxerCommit.slice(0, 7)})`
    const versionMismatch =
        facts.cliVersion !== undefined &&
        facts.installedSdkVersion !== undefined &&
        facts.cliVersion !== facts.installedSdkVersion
    const intro = input.trace
        ? "Environment, static project facts and captured --run command output collected by `fluxerly triage`. Known token formats, headers, configured secret env values and home paths were masked, but review captured output before sharing it publicly"
        : "Redacted environment and static project facts collected offline by `fluxerly triage`. No `.env` values or secrets were read"
    const { declaredDependencies: declared } = extraFacts
    const lines = [
        "# Fluxerly triage context",
        "",
        ...evidenceMarkdown(input),
        intro,
        "",
        "## Environment",
        "",
        `- Generated: ${input.generatedAt}`,
        `- Operating system: ${input.platform} ${input.osRelease} (${input.osArch})`,
        `- Node.js: ${input.nodeVersion}`,
        `- Package manager: ${facts.packageManager}`,
        `- Project folder: ${redact(input.project)}`,
        `- Triage CLI version: ${facts.cliVersion ?? "unknown"}`,
        `- Target Fluxer server commit (triage CLI): ${cliPin}`,
        formatDependencyLine("Installed @neontechspace/fluxerly version", facts.installedSdkVersion, declared.fluxerly),
        `- Target Fluxer server commit (installed SDK): ${installedPin}`,
        ...(versionMismatch
            ? [
                  `- Version mismatch warning: Triage CLI is ${facts.cliVersion} while installed @neontechspace/fluxerly is ${maskText(facts.installedSdkVersion!)}. Ground diagnosis and issue version fields in the installed SDK version`,
              ]
            : []),
        formatDependencyLine("Installed effect version", facts.installedEffectVersion, declared.effect),
        formatDependencyLine("Installed typescript version", facts.installedTypeScriptVersion, declared.typescript),
        formatDependencyLine("Installed @types/node version", facts.installedTypesNodeVersion, declared.typesNode),
        `- tsconfig.json present: ${facts.hasTsConfig ? "yes" : "no"}`,
        ...formatTsConfigSummaryLines(extraFacts.tsConfig),
        ...formatRuntimeHintLines(extraFacts.runtimeHints),
        "",
        "## Local SDK paths",
        "",
        `- Installed package folder: ${facts.installedSdkPath ? redact(facts.installedSdkPath) : "not found in node_modules"}`,
        `- SDK TypeScript source: ${facts.installedSdkSourcePath ? redact(facts.installedSdkSourcePath) : "unavailable"}`,
        `- SDK agent guide: ${facts.installedAgentsGuidePath ? redact(facts.installedAgentsGuidePath) : "unavailable"}`,
        "- Secrets note: Never read `.env` or credential files in this project",
        "",
        "## Static doctor checks",
        "",
        `Overall: ${facts.doctor.ok ? "ok (no failures)" : "failures found"}`,
        "",
    ]
    for (const check of facts.doctor.checks) {
        lines.push(`- [${statusLabels[check.status]}] (${check.id}) ${check.message}`)
        if (check.fix) lines.push(`  Fix: ${check.fix}`)
    }
    lines.push(...formatDetectedCodesMarkdown(input.detectedCodes))
    lines.push(...fullSymptom(input))
    if (input.logExcerpt) {
        const displaySource = input.logExcerpt.path === "stdin" ? "stdin" : redact(input.logExcerpt.path)
        const heading = input.logExcerpt.truncated
            ? `Redacted tail of ${displaySource} (last ${maxLogExcerptChars} characters):`
            : `Redacted contents of ${displaySource}:`
        const fence = markdownCodeFence(input.logExcerpt.excerpt)
        const origin = input.logExcerpt.crashAge
            ? [`The bot wrote this file itself when it crashed ${input.logExcerpt.crashAge}`, ""]
            : []
        lines.push(
            "",
            "## Redacted log excerpt",
            "",
            ...origin,
            heading,
            "",
            `${fence}text`,
            input.logExcerpt.excerpt,
            fence,
        )
    }
    if (input.trace) {
        const { result, debug, redactedOutput, traceFilePath } = input.trace
        const excerptTruncated = redactedOutput.length > maxLogExcerptChars || result.truncated
        const excerpt = sliceRedactedTail(redactedOutput, maxLogExcerptChars)
        const statusSummary = result.errorMessage
            ? `failed to start (${redactInlineText(result.errorMessage, input.homedir, input.secrets)})`
            : result.timedOut
              ? `timed out (exit ${result.exitCode ?? "null"}, signal ${result.signal ?? "none"})`
              : `exit ${result.exitCode ?? "null"}${result.signal ? ` (signal ${result.signal})` : ""}`
        lines.push(
            "",
            "## Captured debug trace (--run)",
            "",
            `- Command: \`${redactInlineText(result.command, input.homedir, input.secrets)}\``,
            `- FLUXERLY_DEBUG: ${debug}`,
            `- Outcome: ${statusSummary}`,
            ...(result.durationMs === undefined ? [] : [`- Duration: ${result.durationMs} ms`]),
            "- Redaction note: Known token formats, headers, configured secret env values and home paths were masked. Review captured command output before sharing it publicly",
        )
        if (traceFilePath) lines.push(`- Captured trace file: ${redact(traceFilePath)}`)
        if (excerpt.trim().length > 0) {
            const body = excerpt.trimEnd()
            const fence = markdownCodeFence(body)
            lines.push(
                "",
                excerptTruncated
                    ? `Captured trace tail (last ${maxLogExcerptChars} characters):`
                    : "Captured trace output:",
                "",
                `${fence}text`,
                body,
                fence,
            )
        } else {
            lines.push("", "Command produced no stdout or stderr output")
        }
    }
    return `${lines.join("\n")}\n`
}

function buildTriageJsonEnvelope(input: TriageContextRenderInput): TriageJsonEnvelope {
    const { facts, extraFacts } = input
    const redact = (value: string) => redactHomePath(value, input.homedir)
    const sdkVersionMismatch =
        facts.cliVersion !== undefined &&
        facts.installedSdkVersion !== undefined &&
        facts.cliVersion !== facts.installedSdkVersion
    return {
        schemaVersion: 1,
        evidence: triageEvidence(input),
        generatedAt: input.generatedAt,
        facts: {
            operatingSystem: {
                platform: input.platform,
                release: input.osRelease,
                arch: input.osArch,
            },
            nodeVersion: input.nodeVersion,
            packageManager: facts.packageManager,
            projectFolder: redact(input.project),
            cliVersion: facts.cliVersion ?? null,
            cliFluxerCommit: facts.cliFluxerCommit,
            installedSdkVersion: facts.installedSdkVersion ?? null,
            installedSdkFluxerCommit: facts.installedSdkFluxerCommit ?? null,
            sdkVersionMismatch,
            declaredDependencies: extraFacts.declaredDependencies,
            installedDependencies: {
                effect: facts.installedEffectVersion ?? null,
                typescript: facts.installedTypeScriptVersion ?? null,
                typesNode: facts.installedTypesNodeVersion ?? null,
            },
            paths: {
                installedSdk: facts.installedSdkPath ? redact(facts.installedSdkPath) : null,
                sdkSource: facts.installedSdkSourcePath ? redact(facts.installedSdkSourcePath) : null,
                agentsGuide: facts.installedAgentsGuidePath ? redact(facts.installedAgentsGuidePath) : null,
            },
            hasTsConfig: facts.hasTsConfig,
            tsConfig: extraFacts.tsConfig,
            runtimeHints: extraFacts.runtimeHints,
        },
        doctor: {
            ok: facts.doctor.ok,
            checks: facts.doctor.checks,
        },
        detectedCodes: input.detectedCodes,
        reportedProblem: input.problem ? redactInlineText(input.problem, input.homedir, input.secrets) : null,
        log: input.logExcerpt
            ? {
                  source: input.logExcerpt.path === "stdin" ? "stdin" : redact(input.logExcerpt.path),
                  truncated: input.logExcerpt.truncated,
                  excerpt: input.logExcerpt.excerpt,
              }
            : null,
        trace: input.trace
            ? {
                  command: redactInlineText(input.trace.result.command, input.homedir, input.secrets),
                  debug: input.trace.debug,
                  exitCode: input.trace.result.exitCode,
                  signal: input.trace.result.signal,
                  timedOut: input.trace.result.timedOut,
                  durationMs: input.trace.result.durationMs ?? null,
                  truncated: input.trace.redactedOutput.length > maxLogExcerptChars || input.trace.result.truncated,
                  errorMessage: input.trace.result.errorMessage
                      ? redactInlineText(input.trace.result.errorMessage, input.homedir, input.secrets)
                      : null,
                  excerpt: sliceRedactedTail(input.trace.redactedOutput, maxLogExcerptChars).trimEnd(),
              }
            : null,
    }
}

/** Build the single-line launch prompt passed to an agent CLI (Windows `.cmd` and space-in-path safe) */
export function buildTriageLaunchPrompt(promptFilePath: string, hasProblem = false): string {
    const quotedPath = promptFilePath.includes("`") ? `"${promptFilePath}"` : `\`${promptFilePath}\``
    return hasProblem
        ? `Read and follow ${quotedPath}, then read the sibling triage-context.md file (including the reported symptom) and begin investigating`
        : `Read and follow ${quotedPath}, then read the sibling triage-context.md file and ask what went wrong`
}

/** Write `triage-context.md`, `triage-prompt.md` and optional `triage-trace.log` into a fresh temporary session folder */
function writeTriageSession(options: {
    readonly packageRoot: string
    readonly contextInput: TriageContextRenderInput
    readonly sessionRoot?: string | undefined
}): TriageSessionFiles {
    const root = options.sessionRoot ?? tmpdir()
    mkdirSync(root, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, "-")
    const sessionDir = mkdtempSync(join(root, `fluxerly-triage-${stamp}-`))

    try {
        const contextFilePath = join(sessionDir, "triage-context.md")
        const promptFilePath = join(sessionDir, "triage-prompt.md")
        let traceFilePath: string | undefined
        if (options.contextInput.trace) {
            traceFilePath = join(sessionDir, "triage-trace.log")
            writeFileSync(traceFilePath, `${options.contextInput.trace.redactedOutput.trimEnd()}\n`, {
                encoding: "utf8",
                mode: 0o600,
            })
        }
        const context = formatTriageContext({
            ...options.contextInput,
            trace: options.contextInput.trace ? { ...options.contextInput.trace, traceFilePath } : undefined,
        })
        const playbook = readBundledPlaybook(options.packageRoot)
        const prompt = [playbook, "", "---", "", `Session context file: ${contextFilePath}`, ""].join("\n")

        writeFileSync(contextFilePath, context, { encoding: "utf8", mode: 0o600 })
        writeFileSync(promptFilePath, prompt, { encoding: "utf8", mode: 0o600 })
        return { sessionDir, promptFilePath, contextFilePath, traceFilePath }
    } catch (error) {
        try {
            rmSync(sessionDir, { recursive: true, force: true })
        } catch {
            // allow-silent: Original write error is rethrown to the caller
        }
        throw error
    }
}

function sanitizeDoctorChecks(
    checks: readonly DoctorCheck[],
    home: string,
    secrets: readonly string[] | undefined,
): readonly DoctorCheck[] {
    return checks.map((check) => ({
        ...check,
        message: redactInlineText(check.message, home, secrets),
        ...(check.fix === undefined ? {} : { fix: redactInlineText(check.fix, home, secrets) }),
    }))
}

function writeTriageBriefFile(filePath: string, content: string): OutputCheck {
    const recheck = validateOutputPath(filePath)
    if (!recheck.ok) return recheck
    try {
        mkdirSync(dirname(filePath), { recursive: true })
        // The exclusive flag refuses a file or link created since the check
        writeFileSync(filePath, content, { encoding: "utf8", flag: "wx", mode: 0o600 })
        return { ok: true }
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return existingOutputFile(filePath)
        const detail = maskedMessage(error)
        return {
            ok: false,
            message: `Could not write triage brief to "${filePath}"${detail ? ` (${detail})` : ""}`,
        }
    }
}

/** Resolve an executable on PATH across Unix and Windows (including Windows executable shims) */
export function findCommandOnPath(
    command: string,
    env: Readonly<Record<string, string | undefined>>,
    platform: NodeJS.Platform,
): string | undefined {
    const rawPath = env.PATH ?? env.Path ?? ""
    if (!rawPath) return undefined
    const pathDelimiter = platform === "win32" ? ";" : ":"
    const extensions =
        platform === "win32"
            ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
                  .split(";")
                  .map((ext) => ext.trim())
                  .filter(Boolean)
            : [""]
    for (const rawDir of rawPath.split(pathDelimiter)) {
        const dir = platform === "win32" ? rawDir.trim().replace(/^"+|"+$/g, "") : rawDir
        if (!dir) continue
        for (const ext of extensions) {
            const candidate = join(
                dir,
                ext && !command.toLowerCase().endsWith(ext.toLowerCase()) ? `${command}${ext}` : command,
            )
            let stats
            try {
                stats = statSync(candidate)
            } catch {
                // allow-silent: Skip missing or inaccessible PATH entries
                continue
            }
            if (!stats.isFile()) continue
            if (platform === "win32") return candidate
            try {
                accessSync(candidate, fsConstants.X_OK)
                return candidate
            } catch {
                // allow-silent: Skip non-executable PATH matches
            }
        }
    }
    return undefined
}

/** Match a user's numbered or named answer in the agent picker */
export function matchTriageAgentAnswer(
    agents: readonly TriageAgentSpec[],
    answer: string,
): TriageAgentSpec | undefined {
    const trimmed = answer.trim()
    if (!trimmed) return undefined
    const lowered = trimmed.toLowerCase()
    return (
        agents.find((_, index) => String(index + 1) === trimmed) ??
        agents.find(
            (agent) => agent.id === lowered || agent.command === lowered || (agent.aliases?.includes(lowered) ?? false),
        )
    )
}

/** Match either a detected agent CLI or the harness-agnostic "other" option in the interactive picker */
export function matchTriagePickerAnswer(
    agents: readonly TriageAgentSpec[],
    answer: string,
): TriageAgentSpec | "other" | undefined {
    const matched = matchTriageAgentAnswer(agents, answer)
    if (matched !== undefined) return matched
    const trimmed = answer.trim()
    if (!trimmed) return undefined
    const lowered = trimmed.toLowerCase()
    if (
        trimmed === String(agents.length + 1) ||
        trimmed === "0" ||
        lowered === "other" ||
        lowered === "any" ||
        lowered === "none" ||
        lowered === "print"
    )
        return "other"
    return undefined
}

async function pickTriageAgent(
    agents: readonly TriageAgentSpec[],
    input: NodeJS.ReadableStream,
    output: NodeJS.WritableStream & CliStreamLike,
    theme: CliTheme,
): Promise<TriageAgentSpec | "other" | undefined> {
    const streamState = input as { readonly readableEnded?: boolean; readonly destroyed?: boolean }
    if (streamState.readableEnded === true || streamState.destroyed === true) return undefined
    const rl = createInterface({ input, output, terminal: false })
    const closeAbort = new AbortController()
    rl.once("close", () => closeAbort.abort())
    try {
        const sortedAgents = [...agents].sort((left, right) =>
            left.label.localeCompare(right.label, "en", { sensitivity: "base" }),
        )
        const otherIndex = sortedAgents.length + 1
        const menu = [
            ...sortedAgents.map(
                (agent, index) =>
                    `  ${theme.cyan(`[${index + 1}]`)} ${theme.bold(agent.label)} ${theme.faint(`(${agent.command})`)}`,
            ),
            `  ${theme.cyan(`[${otherIndex}]`)} ${theme.bold("Other coding agent")} ${theme.faint("(harness-agnostic prompt and files)")}`,
        ].join("\n")
        for (;;) {
            const answer = await rl.question(
                `${theme.bold("Run triage with:")}\n${menu}\n${theme.cyan(theme.symbols.pointer)} `,
                { signal: closeAbort.signal },
            )
            const picked = matchTriagePickerAnswer(sortedAgents, answer)
            if (picked !== undefined) return picked
            output.write(`${theme.bold(`Enter a number from 1 to ${otherIndex}, an agent name or other`)}\n`)
        }
    } catch (error) {
        if (error instanceof Error && (error.name === "AbortError" || error.message.includes("readline was closed")))
            return undefined
        throw error
    } finally {
        rl.close()
    }
}

function hasCmdLineBreakOrNul(value: string): boolean {
    return value.includes("\r") || value.includes("\n") || value.includes("\0")
}

/**
 * Quote a Windows `.cmd` or `.bat` command path for a single `cmd.exe /d /s /v:off /c "..."` pass.
 * Spaces and shell operators stay inside double quotes, while `%` and `!` are broken out with `^` so `cmd.exe`
 * cannot expand environment variables before locating the shim
 */
export function quoteWindowsCmdCommand(command: string): string {
    if (hasCmdLineBreakOrNul(command) || command.includes('"'))
        throw new Error("Windows .cmd command paths cannot contain quotes or CR, LF or NUL characters")
    if (command.length === 0) return '""'
    const parts = command.split(/([%!])/)
    let out = ""
    for (const part of parts) {
        if (!part) continue
        if (part === "%" || part === "!") out += `^${part}`
        else out += `"${part}"`
    }
    return out
}

/**
 * Quote one argument passed to a Windows `.cmd` or `.bat` shim through `cmd.exe /d /s /v:off /c "..."`.
 * Double-quoted chunks keep spaces, parentheses and operators literal in both `cmd.exe` and the shim's `%*`
 * expansion (including `IF (...)` blocks), trailing backslashes before closing quotes are doubled for
 * `CommandLineToArgvW`, and `"`, `%` and `!` are broken out and double-caret escaped for both `cmd.exe` passes
 */
export function quoteWindowsCmdArg(arg: string): string {
    if (hasCmdLineBreakOrNul(arg))
        throw new Error("Windows .cmd launch arguments cannot contain CR, LF or NUL characters")
    if (arg.length === 0) return '""'
    const parts = arg.split(/([%!"])/)
    let out = ""
    for (const part of parts) {
        if (!part) continue
        if (part === '"') out += '\\^^^"'
        else if (part === "%" || part === "!") out += `^^^${part}`
        else out += `"${part.replace(/\\+$/, "$&$&")}"`
    }
    return out
}

/** Build a `cmd.exe /d /s /v:off /c "..."` spawn request for a Windows `.cmd` or `.bat` agent shim without `shell: true` */
export function buildWindowsCmdSpawnRequest(options: {
    readonly resolved: string
    readonly args: readonly string[]
    readonly cwd: string
    readonly env: Readonly<Record<string, string | undefined>>
}): TriageSpawnRequest {
    const comspec = options.env.ComSpec?.trim() || options.env.COMSPEC?.trim() || "cmd.exe"
    const commandLine = [quoteWindowsCmdCommand(options.resolved), ...options.args.map(quoteWindowsCmdArg)].join(" ")
    return {
        command: comspec,
        args: ["/d", "/s", "/v:off", "/c", `"${commandLine}"`],
        cwd: options.cwd,
        shell: false,
        windowsVerbatimArguments: true,
    }
}

function defaultSpawnSession(request: TriageSpawnRequest): Promise<number> {
    return new Promise((resolveExit, rejectExit) => {
        const child = spawn(request.command, [...request.args], {
            cwd: request.cwd,
            stdio: "inherit",
            shell: request.shell,
            ...(request.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        })
        // The agent shares the terminal and decides what Ctrl+C means, so triage stays until the agent ends
        const leaveToAgent = () => {
            // allow-silent: The agent receives the same key press
        }
        process.on("SIGINT", leaveToAgent)
        child.once("error", (error) => {
            process.off("SIGINT", leaveToAgent)
            rejectExit(error)
        })
        child.once("exit", (code, signal) => {
            process.off("SIGINT", leaveToAgent)
            resolveExit(code ?? (signal === null ? 0 : 1))
        })
    })
}

export interface ClipboardCandidate {
    readonly command: string
    readonly args: readonly string[]
}

const powershellSetClipboardCandidate: ClipboardCandidate = Object.freeze({
    command: "powershell.exe",
    args: Object.freeze([
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "[Console]::InputEncoding = [System.Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())",
    ]),
})

/** Resolve OS clipboard commands for the current platform and display environment */
export function resolveClipboardCandidates(
    platform: NodeJS.Platform,
    env: Readonly<Record<string, string | undefined>>,
    text: string,
): readonly ClipboardCandidate[] {
    if (platform === "darwin") return [{ command: "pbcopy", args: [] }]
    const hasNonAscii = /[^\x20-\x7e\r\n\t]/.test(text)
    if (platform === "win32") {
        // Windows clip.exe reads the legacy OEM code page, so use PowerShell Set-Clipboard over UTF-8 stdin for non-ASCII or as fallback
        return hasNonAscii
            ? [powershellSetClipboardCandidate]
            : [{ command: "clip", args: [] }, powershellSetClipboardCandidate]
    }
    const candidates: ClipboardCandidate[] = []
    if (env.WAYLAND_DISPLAY?.trim()) candidates.push({ command: "wl-copy", args: [] })
    if (env.DISPLAY?.trim()) {
        candidates.push({ command: "xclip", args: ["-selection", "clipboard"] })
        candidates.push({ command: "xsel", args: ["--clipboard", "--input"] })
    }
    if (env.WSL_DISTRO_NAME?.trim() || env.WSL_INTEROP?.trim()) {
        if (!hasNonAscii) candidates.push({ command: "clip.exe", args: [] })
        candidates.push(powershellSetClipboardCandidate)
    }
    return candidates
}

function tryClipboardCommand(candidate: ClipboardCandidate, text: string, timeoutMs?: number): Promise<boolean> {
    const effectiveTimeoutMs = timeoutMs ?? (candidate.command === "powershell.exe" ? 3_000 : 1_500)
    return new Promise((resolveResult) => {
        let settled = false
        const finish = (ok: boolean) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            resolveResult(ok)
        }
        const child = spawn(candidate.command, [...candidate.args], {
            stdio: ["pipe", "ignore", "ignore"],
            windowsHide: true,
        })
        const timer = setTimeout(() => {
            child.kill()
            finish(false)
        }, effectiveTimeoutMs)
        child.once("error", () => finish(false))
        child.once("exit", (code, signal) => finish(signal === null && code === 0))
        child.stdin?.once("error", () => finish(false))
        child.stdin?.end(text, "utf8")
    })
}

async function defaultCopyToClipboard(
    text: string,
    platform: NodeJS.Platform,
    env: Readonly<Record<string, string | undefined>>,
): Promise<boolean> {
    for (const candidate of resolveClipboardCandidates(platform, env, text)) {
        if (await tryClipboardCommand(candidate, text)) return true
    }
    return false
}

function resolveAgentStateDir(
    agent: TriageAgentSpec,
    env: Readonly<Record<string, string | undefined>>,
    home: string,
): string {
    return env[agent.stateDirEnv]?.trim() || join(home, agent.defaultStateDir)
}

function formatAgnosticHandoff(options: {
    readonly dirFlag: string
    readonly theme: CliTheme
    readonly useAgnosticHandoff: boolean
    readonly copied: boolean
    readonly sessionFilePaths: readonly string[]
    readonly launchPrompt: string
}): string {
    const { theme, useAgnosticHandoff, copied, sessionFilePaths, launchPrompt } = options
    const retry = `\`fluxerly triage${options.dirFlag} --print\``
    const intro = useAgnosticHandoff
        ? "Use any coding agent with this redacted triage session"
        : "No supported coding agent CLI (agy, claude, codex, opencode or t3) was found on PATH"
    if (theme.capabilities.color === "none") {
        const promptHeading = copied
            ? `Prompt copied to the clipboard. Paste it into any coding agent, or run ${retry}:`
            : `Paste this prompt into any coding agent, or run ${retry}:`
        return [
            intro,
            "",
            "The triage playbook and project context were written to:",
            ...sessionFilePaths.map((file) => `  ${file}`),
            "",
            promptHeading,
            `  ${launchPrompt}`,
            "",
        ].join("\n")
    }
    const styledIntro = useAgnosticHandoff
        ? `${theme.cyan(theme.symbols.pointer)} ${theme.bold(intro)}`
        : `${theme.gold(theme.symbols.warn)} ${theme.bold(intro)}`
    const styledPromptHeading = copied
        ? `${theme.success(theme.symbols.pass)} ${theme.bold("Prompt copied to the clipboard.")} ${theme.muted(`Paste it into any coding agent, or run ${retry}:`)}`
        : theme.bold(`Paste this prompt into any coding agent, or run ${retry}:`)
    return [
        styledIntro,
        "",
        theme.muted("The triage playbook and project context were written to:"),
        ...sessionFilePaths.map((file) => `  ${file}`),
        "",
        styledPromptHeading,
        `  ${launchPrompt}`,
        "",
    ].join("\n")
}

function formatExitRecovery(options: {
    readonly theme: CliTheme
    readonly agent: TriageAgentSpec
    readonly exitCode: number
    readonly redactedStateDir: string
    readonly sessionFilePaths: readonly string[]
    readonly launchPrompt: string
}): string {
    const { theme, agent, exitCode, redactedStateDir, sessionFilePaths, launchPrompt } = options
    if (theme.capabilities.color === "none") {
        return [
            "",
            `${agent.label} exited with code ${exitCode}`,
            "",
            `${agent.label} stores its state in ${redactedStateDir} (override with ${agent.stateDirEnv})`,
            "",
            "The triage playbook and project context remain at:",
            ...sessionFilePaths.map((file) => `  ${file}`),
            "",
            `To retry: Start \`${agent.command}\` manually or use any coding agent with:`,
            `  ${launchPrompt}`,
            "",
        ].join("\n")
    }
    return [
        "",
        theme.error(`${theme.symbols.fail} ${agent.label} exited with code ${exitCode}`),
        "",
        `${theme.muted(`${agent.label} stores its state in`)} ${theme.cyanLight(redactedStateDir)} ${theme.faint(`(override with ${agent.stateDirEnv})`)}`,
        "",
        theme.muted("The triage playbook and project context remain at:"),
        ...sessionFilePaths.map((file) => `  ${file}`),
        "",
        `${theme.bold("To retry:")} ${theme.muted(`Start \`${agent.command}\` manually or use any coding agent with:`)}`,
        `  ${launchPrompt}`,
        "",
    ].join("\n")
}

function validateProjectDirectory(
    targetProject: string,
): { readonly ok: true } | { readonly ok: false; readonly message: string } {
    let stats
    try {
        stats = statSync(targetProject)
    } catch (error) {
        const errCode = (error as NodeJS.ErrnoException).code
        if (errCode === "ENOENT") return { ok: false, message: `Project folder "${targetProject}" was not found` }
        const detail = maskedMessage(error)
        return {
            ok: false,
            message: `Could not access project folder "${targetProject}"${detail ? ` (${detail})` : ""}`,
        }
    }
    if (!stats.isDirectory()) return { ok: false, message: `Project path "${targetProject}" is not a directory` }
    return { ok: true }
}

interface InstalledTriageAgent {
    readonly agent: TriageAgentSpec
    readonly resolved: string
}

async function loadOptionalTriageLog(options: {
    readonly logOption: string | undefined
    readonly targetProject: string
    readonly input: NodeJS.ReadableStream
    readonly home: string
    readonly secrets: readonly string[]
}): Promise<
    | { readonly ok: true; readonly logExcerpt: TriageLogExcerpt | undefined }
    | { readonly ok: false; readonly message: string }
> {
    if (options.logOption === undefined) return { ok: true, logExcerpt: undefined }
    const isStdin = options.logOption === "-"
    const resolvedPath = isStdin
        ? "stdin"
        : isAbsolute(options.logOption)
          ? options.logOption
          : resolve(options.targetProject, options.logOption)
    const loaded = isStdin
        ? await readRedactedStreamTail(options.input, options.home, options.secrets)
        : readRedactedLogTail(resolvedPath, options.home, options.secrets)
    if (!loaded.ok) return loaded
    return {
        ok: true,
        logExcerpt: {
            path: resolvedPath,
            excerpt: loaded.excerpt,
            redactedFull: loaded.redactedFull,
            truncated: loaded.truncated,
        },
    }
}

async function captureOptionalTrace(options: {
    readonly triageOptions: TriageOptions
    readonly targetProject: string
    readonly environment: TriageEnvironment
    readonly env: Readonly<Record<string, string | undefined>>
    readonly home: string
    readonly secrets: readonly string[]
    readonly theme: CliTheme
}): Promise<TriageTraceContext | undefined> {
    const { triageOptions, targetProject, environment, env, home, secrets, theme } = options
    if (triageOptions.run === undefined) return undefined
    const effectiveDebug = triageOptions.debug ?? (env.FLUXERLY_DEBUG?.trim() || "rest,gateway")
    const effectiveTimeoutMs = triageOptions.timeoutMs ?? environment.traceTimeoutMs ?? defaultTraceTimeoutMs
    const traceEnv: Readonly<Record<string, string | undefined>> = {
        ...env,
        FLUXERLY_DEBUG: effectiveDebug,
    }
    if (!triageOptions.print && !triageOptions.json) {
        const notice = `Running the command for up to ${effectiveTimeoutMs >= 1000 ? `${Math.round(effectiveTimeoutMs / 100) / 10} s` : `${effectiveTimeoutMs} ms`}, with FLUXERLY_DEBUG=${effectiveDebug}. Ctrl+C stops it`
        environment.output.write(
            theme.capabilities.color === "none"
                ? `${notice}\n`
                : `${theme.cyan(theme.symbols.pointer)} ${theme.muted(notice)}\n`,
        )
    }
    const traceRunner = environment.runTraceCommand ?? defaultRunTraceCommand
    const startedAt = Date.now()
    const rawResult = await traceRunner(triageOptions.run, {
        cwd: targetProject,
        env: traceEnv,
        timeoutMs: effectiveTimeoutMs,
        ...(traceRunner === defaultRunTraceCommand
            ? {
                  homedir: home,
                  secrets,
                  onSlowStop: () =>
                      environment.errorOutput.write(
                          "Waiting for the command to stop. Press Ctrl+C again to end it now\n",
                      ),
              }
            : {}),
    })
    const result: TriageTraceResult =
        rawResult.durationMs === undefined
            ? { ...rawResult, durationMs: Math.max(0, Date.now() - startedAt) }
            : rawResult
    return {
        result,
        debug: effectiveDebug,
        redactedOutput: redactAndTail(result.output, maxTraceCaptureChars, home, secrets).text,
    }
}

async function launchTriageAgent(options: {
    readonly selected: InstalledTriageAgent
    readonly model: string | undefined
    readonly targetProject: string
    readonly launchPrompt: string
    readonly hasInput: boolean
    readonly sessionFilePaths: readonly string[]
    readonly environment: TriageEnvironment
    readonly env: Readonly<Record<string, string | undefined>>
    readonly platform: NodeJS.Platform
    readonly home: string
    readonly theme: CliTheme
    readonly writeError: (message: string) => void
}): Promise<0 | 1> {
    const {
        selected,
        model,
        targetProject,
        launchPrompt,
        hasInput,
        sessionFilePaths,
        environment,
        env,
        platform,
        home,
        theme,
        writeError,
    } = options
    const { agent, resolved } = selected
    const isWindowsCmd = platform === "win32" && /\.(?:cmd|bat)$/i.test(resolved)
    const spawnArgs = agent.buildArgs
        ? agent.buildArgs({ launchPrompt, model, targetProject })
        : [...(model === undefined ? [] : ["--model", model]), ...(agent.promptArgs ?? []), launchPrompt]
    const startNote =
        agent.id === "t3code"
            ? hasInput
                ? "It will start a triage thread and begin investigating"
                : "It will start a triage thread and ask what went wrong"
            : hasInput
              ? "It will read the triage context and begin investigating"
              : "It will read the redacted context and ask what went wrong"
    environment.output.write(
        theme.capabilities.color === "none"
            ? `Starting ${agent.label}. ${startNote}\n\n`
            : `${theme.cyan(theme.symbols.pointer)} Starting ${theme.bold(agent.label)}. ${theme.muted(startNote)}\n\n`,
    )

    const spawnFn = environment.spawnSession ?? defaultSpawnSession
    let exitCode: number
    try {
        const request: TriageSpawnRequest = isWindowsCmd
            ? buildWindowsCmdSpawnRequest({ resolved, args: spawnArgs, cwd: targetProject, env })
            : {
                  command: platform === "win32" ? resolved : resolve(resolved),
                  args: spawnArgs,
                  cwd: targetProject,
                  shell: false,
              }
        exitCode = await spawnFn(request)
    } catch (error) {
        const message = maskedMessage(error)
        const detail = message ? ` (${message})` : ""
        writeError(`Could not start "${agent.command}"${detail}`)
        return 1
    }

    if (exitCode !== 0) {
        const stateDir = resolveAgentStateDir(agent, env, home)
        environment.output.write(
            formatExitRecovery({
                theme,
                agent,
                exitCode,
                redactedStateDir: redactHomePath(stateDir, home),
                sessionFilePaths,
                launchPrompt,
            }),
        )
        return 1
    }
    return 0
}

function preflightAgentSelection(options: {
    readonly dirFlag: string
    readonly triageOptions: TriageOptions
    readonly interactive: boolean
    readonly installed: readonly InstalledTriageAgent[]
    readonly output: NodeJS.WritableStream
    readonly writeError: (message: string) => void
}): boolean {
    const { triageOptions, interactive, installed, output, writeError } = options
    if (triageOptions.agent !== undefined && triageOptions.agent !== "other") {
        if (!installed.some((entry) => entry.agent.id === triageOptions.agent)) {
            const spec = triageAgents.find((item) => item.id === triageOptions.agent)!
            writeError(`The "${spec.command}" CLI (${spec.label}) was not found on PATH`)
            output.write(
                `\nRun \`fluxerly triage${options.dirFlag} --print\`, \`fluxerly triage${options.dirFlag} --out triage.md\` or \`fluxerly triage${options.dirFlag} --agent other\` to use any coding agent\n`,
            )
            return false
        }
    } else if (triageOptions.agent === undefined && !interactive && installed.length > 0) {
        writeError("No agent started. Use --print for a local brief or choose an agent explicitly with --agent <name>")
        return false
    }
    return true
}

function handleDirectOutputMode(options: {
    readonly triageOptions: TriageOptions
    readonly resolvedOut: string | undefined
    readonly packageRoot: string
    readonly contextInput: TriageContextRenderInput
    readonly home: string
    readonly theme: CliTheme
    readonly output: NodeJS.WritableStream
    readonly writeError: (message: string, hint?: string) => void
}): 0 | 1 | undefined {
    const { triageOptions, resolvedOut, packageRoot, contextInput, home, theme, output, writeError } = options
    if (triageOptions.json) {
        output.write(cliJson(buildTriageJsonEnvelope(contextInput), undefined, 2))
        return 0
    }
    if (!triageOptions.print && resolvedOut === undefined) return undefined
    const brief = `${formatTriageContext(contextInput)}\n---\n\n${readBundledPlaybook(packageRoot)}\n`
    if (resolvedOut === undefined) {
        output.write(brief)
        return 0
    }
    const written = writeTriageBriefFile(resolvedOut, brief)
    if (!written.ok) {
        writeError(written.message, written.hint)
        return 1
    }
    const displayOut = redactHomePath(resolvedOut, home)
    output.write(
        theme.capabilities.color === "none"
            ? `Wrote redacted triage brief to ${displayOut}\n`
            : `${theme.success(theme.symbols.pass)} Wrote redacted triage brief to ${displayOut}\n`,
    )
    return 0
}

async function resolveAgentChoice(options: {
    readonly triageOptions: TriageOptions
    readonly installed: readonly InstalledTriageAgent[]
    readonly interactive: boolean
    readonly input: NodeJS.ReadableStream
    readonly output: NodeJS.WritableStream & CliStreamLike
    readonly theme: CliTheme
}): Promise<
    | { readonly cancelled: true }
    | {
          readonly cancelled: false
          readonly selected?: InstalledTriageAgent | undefined
          readonly useAgnosticHandoff: boolean
      }
> {
    const { triageOptions, installed, interactive, input, output, theme } = options
    if (triageOptions.agent === "other") return { cancelled: false, useAgnosticHandoff: true }
    if (triageOptions.agent !== undefined) {
        return {
            cancelled: false,
            selected: installed.find((entry) => entry.agent.id === triageOptions.agent),
            useAgnosticHandoff: false,
        }
    }
    if (installed.length >= 1 && interactive) {
        const picked = await pickTriageAgent(
            installed.map((entry) => entry.agent),
            input,
            output,
            theme,
        )
        if (!picked) return { cancelled: true }
        if (picked === "other") return { cancelled: false, useAgnosticHandoff: true }
        return {
            cancelled: false,
            selected: installed.find((entry) => entry.agent.id === picked.id),
            useAgnosticHandoff: false,
        }
    }
    return {
        cancelled: false,
        useAgnosticHandoff: false,
    }
}

function detectInstalledAgents(detect: (command: string) => string | undefined): readonly InstalledTriageAgent[] {
    const installed: InstalledTriageAgent[] = []
    for (const agent of triageAgents) {
        const resolved = detect(agent.command)
        if (resolved) installed.push({ agent, resolved })
    }
    return installed
}

function resolveUserPath(baseDir: string, maybeRelative: string | undefined): string | undefined {
    if (maybeRelative === undefined) return undefined
    return isAbsolute(maybeRelative) ? maybeRelative : resolve(baseDir, maybeRelative)
}

async function completeAgnosticHandoff(options: {
    readonly dirFlag: string
    readonly environment: TriageEnvironment
    readonly env: Readonly<Record<string, string | undefined>>
    readonly platform: NodeJS.Platform
    readonly theme: CliTheme
    readonly useAgnosticHandoff: boolean
    readonly sessionFilePaths: readonly string[]
    readonly launchPrompt: string
}): Promise<0> {
    const { environment, env, platform, theme, useAgnosticHandoff, sessionFilePaths, launchPrompt } = options
    const copyFn = environment.copyToClipboard ?? ((text: string) => defaultCopyToClipboard(text, platform, env))
    let copied = false
    try {
        copied = await copyFn(launchPrompt)
    } catch {
        // allow-silent: Failed clipboard copies fall back to printing the prompt heading and text below
    }
    environment.output.write(
        formatAgnosticHandoff({
            dirFlag: options.dirFlag,
            theme,
            useAgnosticHandoff,
            copied,
            sessionFilePaths,
            launchPrompt,
        }),
    )
    return 0
}

function prepareAgentSession(options: {
    readonly triageOptions: TriageOptions
    readonly resolvedOut: string | undefined
    readonly environment: TriageEnvironment
    readonly env: Readonly<Record<string, string | undefined>>
    readonly platform: NodeJS.Platform
    readonly writeError: (message: string) => void
}):
    | { readonly ok: true; readonly installed: readonly InstalledTriageAgent[]; readonly interactive: boolean }
    | { readonly ok: false } {
    const { triageOptions, resolvedOut, environment, env, platform, writeError } = options
    const needsAgentSession = !triageOptions.print && !triageOptions.json && resolvedOut === undefined
    const interactive =
        environment.input.isTTY === true && environment.output.isTTY === true && triageOptions.log !== "-"
    if (!needsAgentSession) return { ok: true, installed: [], interactive }
    const detect = environment.detectCommand ?? ((command: string) => findCommandOnPath(command, env, platform))
    const installed = detectInstalledAgents(detect)
    const allowed = preflightAgentSelection({
        dirFlag: directoryFlag(triageOptions.dir, platform),
        triageOptions,
        interactive,
        installed,
        output: environment.output,
        writeError,
    })
    return allowed ? { ok: true, installed, interactive } : { ok: false }
}

async function runLocalTriage(
    options: TriageOptions,
    environment: TriageEnvironment,
    targetProject: string,
    writeError: (message: string) => void,
): Promise<0 | 1> {
    const home = environment.homedir ?? homedir()
    const env = environment.env ?? process.env
    const { localLogReport, savedAccessReport } = await import("./triage-local.js")
    const secrets = environmentSecrets(env)
    const display = (value: string) => redactInlineText(value, home, secrets)
    const theme = createCliTheme(environment.output, { env, platform: environment.platform })
    const show = (text: string, state?: ReportState) => wrapCliText(theme.report(text, state), environment.output)
    if (options.preflight) {
        const file = readCliFile(resolve(targetProject, options.preflight))
        if ("error" in file) {
            writeError(file.error)
            return 1
        }
        const report = await savedAccessReport(file.text, display)
        if (!report) {
            writeError("Expected a complete evaluatePreflight JSON report")
            return 1
        }
        environment.output.write(options.json ? cliJson(report.data, undefined, 2) : show(report.text, report.state))
    } else {
        const limit = 1024 * 1024
        const crash = options.log === undefined ? newestCrash(targetProject) : undefined
        const file = options.log ?? crash?.path
        if (file === undefined) {
            writeError(`No crash file in ${crashFolder}. Pass a log with --log <file|->`)
            return 1
        }
        const loaded =
            file === "-"
                ? await readRedactedStreamTail(environment.input, home, secrets, limit)
                : readRedactedLogTail(resolve(targetProject, file), home, secrets, limit)
        if (!loaded.ok) {
            writeError(loaded.message)
            return 1
        }
        const report = localLogReport(
            loaded.redactedFull,
            loaded.startByte,
            detectSdkCodes,
            redactHomePath(targetProject, home),
            crash && { path: relative(targetProject, crash.path), age: crashAge(crash) },
        )
        environment.output.write(options.json ? cliJson(report.data, undefined, 2) : show(report.text, report.state))
    }
    return 0
}

/** Run `fluxerly triage` and return exit code 0, 1, "help" or "usage" */
export async function runTriage(
    args: readonly string[],
    environment: TriageEnvironment,
): Promise<0 | 1 | "usage" | "help"> {
    const env = environment.env ?? process.env
    const platform = environment.platform ?? osPlatform()
    const nodeVersion = environment.nodeVersion ?? process.versions.node
    const home = environment.homedir ?? homedir()
    const writeError = createCliErrorWriter(environment.errorOutput, { env, platform })

    const parsed = parseTriageArguments(args)
    if (parsed.ok === "help") return "help"
    if (!parsed.ok) {
        writeError(parsed.message)
        return "usage"
    }

    const { options } = parsed
    const targetProject = resolveUserPath(environment.project, options.dir) ?? environment.project
    const dirCheck = validateProjectDirectory(targetProject)
    if (!dirCheck.ok) {
        writeError(dirCheck.message)
        return 1
    }

    const resolvedOut = resolveUserPath(environment.project, options.out)
    if (resolvedOut !== undefined) {
        const outCheck = validateOutputPath(resolvedOut)
        if (!outCheck.ok) {
            writeError(outCheck.message, outCheck.hint)
            return 1
        }
    }

    if (options.logOnly || options.preflight) return runLocalTriage(options, environment, targetProject, writeError)
    const sessionPreflight = prepareAgentSession({
        triageOptions: options,
        resolvedOut,
        environment,
        env,
        platform,
        writeError,
    })
    if (!sessionPreflight.ok) return 1
    const { installed, interactive } = sessionPreflight

    const secrets = environmentSecrets(env)
    // A crash the bot left behind is the best evidence there is, unless the caller brings other evidence
    const crash = options.log === undefined && options.run === undefined ? recentCrash(targetProject) : undefined
    const logLoaded = await loadOptionalTriageLog({
        logOption: options.log ?? crash?.path,
        targetProject,
        input: environment.input,
        home,
        secrets,
    })
    if (!logLoaded.ok) {
        writeError(logLoaded.message)
        return 1
    }
    const logExcerpt = logLoaded.logExcerpt && { ...logLoaded.logExcerpt, ...(crash && { crashAge: crashAge(crash) }) }

    const rawFacts = collectProjectFacts(targetProject, environment.packageRoot, nodeVersion, {
        readEnvFile: false,
        cwd: environment.project,
        platform,
        ...(options.dir && { dir: options.dir }),
    })
    const facts: ProjectFacts = {
        ...rawFacts,
        doctor: {
            ...rawFacts.doctor,
            checks: sanitizeDoctorChecks(rawFacts.doctor.checks, home, secrets),
        },
    }
    const extraFacts = collectExtraProjectFacts(targetProject, home, env, secrets)
    const theme = createCliTheme(environment.output, { env, platform })

    const trace = await captureOptionalTrace({
        triageOptions: options,
        targetProject,
        environment,
        env,
        home,
        secrets,
        theme,
    })

    if (trace?.result.stoppedBy !== undefined) {
        writeError("The triage command was interrupted and stopped the command it ran")
        endWithSignal(trace.result.stoppedBy)
    }

    const contextInput: TriageContextRenderInput = {
        facts,
        extraFacts,
        project: targetProject,
        nodeVersion,
        platform,
        osRelease: environment.osRelease ?? osRelease(),
        osArch: environment.osArch ?? arch(),
        homedir: home,
        secrets,
        generatedAt: new Date().toISOString(),
        problem: options.problem,
        logExcerpt,
        trace,
        detectedCodes: detectSdkCodes([
            ...(logExcerpt ? [logExcerpt.redactedFull] : []),
            ...(trace ? [trace.redactedOutput] : []),
        ]),
    }

    const directExit = handleDirectOutputMode({
        triageOptions: options,
        resolvedOut,
        packageRoot: environment.packageRoot,
        contextInput,
        home,
        theme,
        output: environment.output,
        writeError,
    })
    if (directExit !== undefined) return directExit

    const evidence = triageEvidence(contextInput)
    const found = evidence.codes.length ? `The log holds ${evidence.codes.slice(0, 3).join(", ")}` : undefined
    if (crash && logExcerpt)
        environment.output.write(
            theme.muted(`Read the crash from ${crashAge(crash)}, ${relative(targetProject, crash.path)}\n`),
        )
    const headline = evidence.failure ?? found ?? "Nothing in the project points to a failure"
    const state = evidence.failure ? "fail" : found ? "warn" : undefined
    environment.output.write(
        wrapCliText(`${theme.report(headline, state)}\n${evidence.next[0]}\n\n`, environment.output),
    )
    const choice = await resolveAgentChoice({
        triageOptions: options,
        installed,
        interactive,
        input: environment.input,
        output: environment.output,
        theme,
    })
    if (choice.cancelled) {
        environment.output.write("\nNo agent started\n")
        return 0
    }

    const session = writeTriageSession({
        packageRoot: environment.packageRoot,
        contextInput,
        sessionRoot: environment.sessionRoot,
    })
    const sessionFilePaths = [
        session.promptFilePath,
        session.contextFilePath,
        ...(session.traceFilePath ? [session.traceFilePath] : []),
    ]

    const hasInput = options.problem !== undefined || logExcerpt !== undefined || trace !== undefined
    const launchPrompt = buildTriageLaunchPrompt(session.promptFilePath, hasInput)
    if (choice.useAgnosticHandoff || !choice.selected) {
        return completeAgnosticHandoff({
            dirFlag: directoryFlag(options.dir, platform),
            environment,
            env,
            platform,
            theme,
            useAgnosticHandoff: choice.useAgnosticHandoff,
            sessionFilePaths,
            launchPrompt,
        })
    }

    return launchTriageAgent({
        selected: choice.selected,
        model: options.model,
        targetProject,
        launchPrompt,
        hasInput,
        sessionFilePaths,
        environment,
        env,
        platform,
        home,
        theme,
        writeError,
    })
}
