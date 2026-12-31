/**
 * Runs `fluxerly simulate [entry]`: Boots a local Fluxerly bot offline against a seeded TestWorld, provides an
 * interactive or scripted REPL for talking as personas, reacting, emitting dispatches and injecting faults, and
 * exports recorded sessions as standalone runnable node:test files
 */
import { resolveEntryFile } from "./cli-entry.js"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import * as nodeModule from "node:module"
import { dirname, isAbsolute, relative, resolve, sep } from "node:path"
import { Writable } from "node:stream"
import { createInterface } from "node:readline/promises"
import { clearTimeout, setTimeout } from "node:timers"
import { fileURLToPath, pathToFileURL } from "node:url"
import type { ClientCounters, LogRecord } from "#sdk/logging"
import { describeError } from "#sdk/error-tools"
import { quoteFolder, directoryFlag, isHelpFlag, parseTimeout, readOptionValue, splitOption } from "./cli-args.js"
import { endWithSignal, onStopSignals, settlesWithin, stopGraceMs, type StopSignal } from "./cli-exit.js"
import { traceMessage } from "./command-trace.js"
import { clientServices } from "./client-registry.js"
import {
    countLabel,
    cliJson,
    createCliErrorWriter,
    createCliTheme,
    wrapCliText,
    type CliStreamLike,
    type CliTheme,
} from "./cli-theme.js"
import { createSimulatedEffectClock } from "./simulation-clock.js"
import { replayLocation, SimulationReport, type StuckStep } from "./simulate-report.js"
import { replayReferences, type ReplayReference } from "./replay-references.js"
import type { WireMessage } from "./testing/fixtures.js"
import type {
    TestGatewayCommand,
    TestPersonaName,
    TestRequest,
    TestRequestMatcher,
    TestResponder,
    TestResponse,
    TestWorld,
    TestWorldOptions,
} from "./testing/types.js"
import { isTestPersonaName, isTestWorld, testWorldOptionKeys } from "./testing/world.js"
import {
    generateSimulateTest,
    inferSimulateExportSyntax,
    relativeBotImportPath,
    recordedRequests,
    recordedEffects,
    recordedChannelRef,
    type SimulateBotExportKind,
    type SimulateFixtures,
    type SimulateMode,
    type SimulateReactionTargetRecord,
    type SimulateRecordedStep,
} from "./simulate-export.js"

import {
    checkSimulationReaction,
    configuredPermissions,
    resolveSimulationChannel,
    simulationChannels,
    simulationCanView,
    simulationMessageOptions,
    simulationPermissions,
    type SimulationPermissions,
} from "./simulation-world.js"
export { simulationChannels }

/** Injectable streams, paths and environment values for `runSimulateCommand` */
export interface SimulateEnvironment {
    /** Consume the JSON result directly when called by the audit command */
    readonly onReport?: (report: ReturnType<SimulationReport["result"]>) => void
    readonly input?: NodeJS.ReadableStream & { readonly isTTY?: boolean }
    readonly output?: NodeJS.WritableStream & CliStreamLike
    readonly errorOutput?: NodeJS.WritableStream & CliStreamLike
    readonly project?: string
    readonly packageRoot?: string
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly platform?: NodeJS.Platform
    /** Optional override for the testing package import written by :export and --export */
    readonly testingImportSpecifier?: string
    /** Optional override for how long `:fault disconnect` waits for gateway reconnection (default 15_000 ms) */
    readonly disconnectRecoveryTimeoutMs?: number
    /** Optional override for the least time a script gives the bot to start and to stop (default 30_000 ms) */
    readonly minimumStartStopMs?: number
}

const defaultDisconnectRecoveryTimeoutMs = 15_000
const defaultFaultMatcher = "POST /channels/:id/messages"
/** Maximum single clock jump allowed in `fluxerly simulate` and `fluxerly dev` (24 hours) */
export const maxClockJumpMs = 24 * 60 * 60 * 1_000
/** Long fake gateway heartbeat interval used in simulate and dev so large clock jumps stay responsive */
const simulatedHeartbeatIntervalMs = 24 * 60 * 60 * 1_000
/**
 * The real time a script step may wait for the bot. A handler can call a database, a slow service or a language model,
 * which answers within a minute or so, while one that is stuck never ends
 */
const defaultStepTimeoutMs = 2 * 60 * 1_000
/** Loading a bot takes longer than most steps, so a short limit for steps must not fail its start or its teardown */
const defaultMinimumStartStopMs = 30_000
const stepTimeoutRange = { minMs: 50, maxMs: 60 * 60 * 1_000 }
const supportedHttpMethods = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"])

export type SimulateModeOption = "auto" | SimulateMode

interface ParsedSimulateArgs {
    readonly entry?: string
    readonly dir?: string
    readonly mode: SimulateModeOption
    readonly persona: TestPersonaName
    readonly script?: string
    readonly exportFile?: string
    readonly timeoutMs?: number
    readonly strict: boolean
    readonly json: boolean
    readonly debug: boolean
}

const strippedBotOptionKeys = new Set([
    "token",
    "transport",
    "instance",
    "sharding",
    "signal",
    "processSignals",
    "reportFailure",
    "drainMs",
    "world",
])

export interface SimulateRestControls {
    respond(
        matcher: TestRequestMatcher,
        response: TestResponse | TestResponder,
    ): { requests(): readonly TestRequest[]; remove(): void }
    respondOnce(
        matcher: TestRequestMatcher,
        response: TestResponse | TestResponder,
    ): { requests(): readonly TestRequest[]; remove(): void }
}

export interface SimulateBotAdapter {
    readonly routeKey: object
    readonly mode: SimulateMode
    readonly clockMode: "manual" | "offset"
    readonly world: TestWorld
    readonly rest: SimulateRestControls
    readonly fixtures: SimulateFixtures
    readonly permissions: SimulationPermissions
    say(
        content: string,
        persona: string,
        channelId?: string,
        onInput?: (message: WireMessage) => void,
    ): Promise<readonly WireMessage[]>
    react(
        target: string,
        emoji: string,
        options: { readonly action: "add" | "remove"; readonly persona: string },
    ): Promise<readonly WireMessage[]>
    emit(type: string, payload: unknown): Promise<readonly WireMessage[]>
    advance(ms: number): Promise<readonly WireMessage[]>
    clockOffsetMs(): number
    disconnect(): Promise<void>
    idle(): Promise<void>
    /** Work in progress apart from handlers, which name themselves only when the bot stops */
    pendingWork(): Pick<StuckStep, "waitingEvents" | "scheduledTasks" | "requests">
    requests(): readonly TestRequest[]
    commands(): readonly TestGatewayCommand[]
    logs(): readonly LogRecord[]
    failures(): readonly LogRecord[]
    counters(): ClientCounters
    state(): string
    shutdown(): Promise<void>
}

export interface LoadedBotModule {
    readonly module: Record<string, unknown>
    readonly options: Readonly<Record<string, unknown>>
    readonly exportKind: SimulateBotExportKind
}

export type ParsedFaultSpec =
    | { readonly kind: "clear" }
    | { readonly kind: "disconnect" }
    | { readonly kind: "http"; readonly status: number; readonly matcher: string; readonly isDefaultRoute: boolean }

interface ActiveFault {
    readonly status: number
    readonly matcher: string
    readonly label: string
    readonly route: { requests(): readonly TestRequest[]; remove(): void }
    readonly routeVar: string | undefined
}

function currentActiveFault(state: SessionState): ActiveFault | undefined {
    if (state.activeFault === undefined) return undefined
    if (state.activeFault.route.requests().length > 0) {
        state.activeFault = undefined
        return undefined
    }
    return state.activeFault
}

interface SessionState {
    explanation?: string | undefined
    expectStep?: number | undefined
    bot: SimulateBotAdapter
    persona: string
    channelId: string | undefined
    stepSeq: number
    faultSeq: number
    seenFailures: number
    lastReplyId: string | undefined
    activeFault: ActiveFault | undefined
    readonly replyRefs: Map<string, { readonly stepVar: string; readonly index: number }>
    readonly steps: SimulateRecordedStep[]
    readonly references: ReplayReference[]
    readonly failureCodes: string[]
    readonly failureStatuses: (number | null)[]
}

interface SessionContext {
    readonly report: SimulationReport
    readonly entryPath: string
    readonly reload: () => ReturnType<typeof loadBotModule>
    readonly targetDir: string
    readonly baseDir: string
    readonly requestedMode: SimulateModeOption
    loadedModule: Record<string, unknown>
    botOptions: Readonly<Record<string, unknown>>
    botExportKind: SimulateBotExportKind
    mode: SimulateMode
    readonly debug: boolean
    readonly testingImportSpecifier: string | undefined
    readonly disconnectRecoveryTimeoutMs: number
    readonly output: NodeJS.WritableStream & CliStreamLike
    /** Heads the lines of a replayed step with its place and text in the script */
    readonly onStep?: ((line: number, input: string) => void) | undefined
    readonly theme: CliTheme
    readonly writeError: (message: string, hint?: string, line?: number) => void
    readonly signal: AbortSignal
}

export function parseModeOption(value: string): SimulateModeOption | undefined {
    return value === "auto" || value === "default" || value === "effect" ? value : undefined
}

function readPathFlag(input: {
    readonly flag: string
    readonly label: string
    readonly current: string | undefined
    readonly args: readonly string[]
    readonly index: number
    readonly inlineValue: string | undefined
}): { readonly value: string; readonly nextIndex: number } | { readonly error: string } {
    if (input.current !== undefined) return { error: `The ${input.flag} option was passed more than once` }
    const { value, nextIndex } = readOptionValue(input.args, input.index, input.inlineValue)
    if (value === undefined || value.trim() === "" || value.startsWith("-"))
        return { error: `Missing ${input.label} for ${input.flag}` }
    return { value, nextIndex }
}

function readEnumFlag<T extends string>(input: {
    readonly flag: string
    readonly supported: string
    readonly current: T | undefined
    readonly args: readonly string[]
    readonly index: number
    readonly inlineValue: string | undefined
    readonly parse: (value: string) => T | undefined
}): { readonly value: T; readonly nextIndex: number } | { readonly error: string } {
    if (input.current !== undefined) return { error: `The ${input.flag} option was passed more than once` }
    const { value, nextIndex } = readOptionValue(input.args, input.index, input.inlineValue)
    if (value === undefined || value === "") return { error: `Missing value for ${input.flag}. ${input.supported}` }
    const parsed = input.parse(value)
    if (parsed === undefined) return { error: `Unsupported ${input.flag} value "${value}". ${input.supported}` }
    return { value: parsed, nextIndex }
}

/** Read the --timeout option that simulate and audit share */
export function readStepTimeout(input: {
    readonly current: number | undefined
    readonly args: readonly string[]
    readonly index: number
    readonly inlineValue: string | undefined
}): { readonly value: number; readonly nextIndex: number } | { readonly error: string } {
    if (input.current !== undefined) return { error: "The --timeout option was passed more than once" }
    const { value, nextIndex } = readOptionValue(input.args, input.index, input.inlineValue)
    if (value === undefined || value.trim() === "" || value.startsWith("-"))
        return { error: "The --timeout option requires a duration such as 45s, 60000 or 5m" }
    const parsed = parseTimeout(value, stepTimeoutRange)
    if (parsed === undefined)
        return {
            error: `Invalid --timeout value "${value}". Use a duration between 50ms and 60m such as 45s, 60000 or 5m`,
        }
    return { value: parsed, nextIndex }
}

function parseSimulateArguments(args: readonly string[]): ParsedSimulateArgs | "help" | { readonly error: string } {
    let entry: string | undefined
    let dir: string | undefined
    let mode: SimulateModeOption | undefined
    let persona: TestPersonaName | undefined
    let script: string | undefined
    let exportFile: string | undefined
    let timeoutMs: number | undefined
    const switches = new Set<string>()

    for (let index = 0; index < args.length; index++) {
        const arg = args[index] ?? ""
        if (isHelpFlag(arg)) return "help"
        const { flag, inlineValue } = splitOption(arg)
        if (flag === "--debug" || flag === "--strict" || flag === "--json") {
            if (inlineValue !== undefined) return { error: `The ${flag} option does not take a value` }
            if (switches.has(flag)) return { error: `The ${flag} option was passed more than once` }
            switches.add(flag)
        } else if (flag === "--dir") {
            const read = readPathFlag({ flag, label: "folder path", current: dir, args, index, inlineValue })
            if ("error" in read) return read
            dir = read.value
            index = read.nextIndex
        } else if (flag === "--script") {
            const read = readPathFlag({ flag, label: "file path", current: script, args, index, inlineValue })
            if ("error" in read) return read
            script = read.value
            index = read.nextIndex
        } else if (flag === "--export") {
            const read = readPathFlag({
                flag,
                label: "output file path",
                current: exportFile,
                args,
                index,
                inlineValue,
            })
            if ("error" in read) return read
            exportFile = read.value
            index = read.nextIndex
        } else if (flag === "--timeout") {
            const read = readStepTimeout({ current: timeoutMs, args, index, inlineValue })
            if ("error" in read) return read
            timeoutMs = read.value
            index = read.nextIndex
        } else if (flag === "--mode") {
            const read = readEnumFlag({
                flag,
                supported: "Supported modes are auto, default and effect",
                current: mode,
                args,
                index,
                inlineValue,
                parse: parseModeOption,
            })
            if ("error" in read) return read
            mode = read.value
            index = read.nextIndex
        } else if (flag === "--persona") {
            const read = readEnumFlag({
                flag,
                supported: "Supported personas are owner, moderator, member and dm",
                current: persona,
                args,
                index,
                inlineValue,
                parse: (value) => (isTestPersonaName(value) ? value : undefined),
            })
            if ("error" in read) return read
            persona = read.value
            index = read.nextIndex
        } else if (arg.startsWith("-")) {
            return { error: `Unknown option "${arg}" for simulate` }
        } else if (entry === undefined) {
            entry = arg
        } else {
            return { error: `Unexpected argument "${arg}". Pass at most one [entry] file path` }
        }
    }

    if (timeoutMs !== undefined && script === undefined && !switches.has("--json"))
        return { error: "The --timeout option requires --script or --json" }
    return {
        ...(entry === undefined ? {} : { entry }),
        ...(dir === undefined ? {} : { dir }),
        mode: mode ?? "auto",
        persona: persona ?? "owner",
        ...(script === undefined ? {} : { script }),
        ...(exportFile === undefined ? {} : { exportFile }),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        debug: switches.has("--debug"),
        strict: switches.has("--strict"),
        json: switches.has("--json"),
    }
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

function extractBotDefinition(
    loaded: Record<string, unknown>,
): { readonly options: Readonly<Record<string, unknown>>; readonly exportKind: SimulateBotExportKind } | undefined {
    if (isPlainRecord(loaded.bot)) return { options: loaded.bot, exportKind: "named" }
    if (isPlainRecord(loaded.default)) return { options: loaded.default, exportKind: "default" }
    return undefined
}

/** Keep each reload's local ESM imports together, including lazy imports made later by command handlers */
export function createBotReloader(
    entryPath: string,
    onLocalFile?: (path: string) => void,
    projectRoot = dirname(entryPath),
) {
    const session = `${randomUUID()}-`
    // Node reports loaded files by their real path, also when the project was opened through a linked folder
    const realRoot = realpathSync(projectRoot)
    let generation = 0
    let hooks: nodeModule.ModuleHooks | undefined
    const resolveHelper: nodeModule.ResolveHookSync = (specifier, context, next) => {
        const result = next(specifier, context)
        // Only propagate the tag from this session's modules to local files. Packages retain their identity.
        if (!context.parentURL?.includes(session) || !result.url.startsWith("file:")) return result
        const tag = new URL(context.parentURL).searchParams.get("fluxerlyReload")
        if (!tag?.startsWith(session)) return result
        const url = new URL(result.url)
        if (url.pathname.includes("/node_modules/")) return result
        const path = fileURLToPath(url)
        if (!/^(?:\.\.?\/|#)/.test(specifier)) {
            if (!specifier.startsWith("file:") && !isAbsolute(specifier)) return result
            const local = relative(realRoot, path)
            if (local === ".." || local.startsWith(`..${sep}`) || isAbsolute(local)) return result
        }
        onLocalFile?.(path)
        url.searchParams.set("fluxerlyReload", tag)
        return { ...result, url: url.href }
    }
    return {
        reload: () => {
            hooks ??= nodeModule.registerHooks({ resolve: resolveHelper })
            return loadBotModule(entryPath, `${session}${++generation}`)
        },
        [Symbol.dispose]() {
            hooks?.deregister()
        },
    }
}

/** Dynamically import a bot entry file and extract its bot export */
async function loadBotModule(
    entryPath: string,
    reloadTag?: string,
): Promise<LoadedBotModule | { readonly error: string; readonly hint?: string }> {
    const baseHref = pathToFileURL(entryPath).href
    const specifier = reloadTag === undefined ? baseHref : `${baseHref}?fluxerlyReload=${encodeURIComponent(reloadTag)}`
    let loadedModule: Record<string, unknown>
    try {
        loadedModule = (await import(specifier)) as Record<string, unknown>
    } catch (error) {
        return { error: `Failed to load bot entry ${entryPath}: ${formatErrorLine(error)}` }
    }
    const extracted = extractBotDefinition(loadedModule)
    if (extracted === undefined) {
        return {
            error: `No bot definition found in ${entryPath}`,
            hint: 'Export the bot options as "export const bot = defineBot({ ... })" or as the default export',
        }
    }
    return {
        module: loadedModule,
        options: extracted.options,
        exportKind: extracted.exportKind,
    }
}

const effectSpecifierPattern = /^(?:@neontechspace\/fluxerly\/effect(?:\.js)?|effect(?:\/.+)?|#sdk\/effect(?:\.js)?)$/
const defaultSpecifierPattern = /^(?:@neontechspace\/fluxerly(?:\.js)?|#sdk\/index(?:\.js)?)$/
const localEffectSpecifierPattern = /^(?:file:\/\/.*|\.\.(?:\/\.\.)*)\/(?:src|dist)\/effect(?:\.js|\.ts)$/

type SourceToken =
    | { readonly kind: "ident"; readonly value: string }
    | { readonly kind: "string"; readonly value: string }
    | { readonly kind: "punct"; readonly value: string }
    | { readonly kind: "other" }

const regexPrecedingKeywords = new Set([
    "return",
    "case",
    "throw",
    "delete",
    "void",
    "typeof",
    "yield",
    "await",
    "in",
    "instanceof",
    "of",
    "new",
    "else",
    "do",
    "export",
    "default",
])
const controlParenKeywords = new Set(["if", "while", "for", "with"])

function skipLineComment(source: string, start: number): number {
    let index = start + 2
    while (index < source.length && source[index] !== "\n") index++
    return index
}

function skipBlockComment(source: string, start: number): number {
    let index = start + 2
    while (index < source.length) {
        if (source[index] === "*" && source[index + 1] === "/") return index + 2
        index++
    }
    return index
}

function skipQuotedString(source: string, start: number): { readonly value: string; readonly nextIndex: number } {
    const quote = source[start]!
    let index = start + 1
    let value = ""
    while (index < source.length) {
        const ch = source[index]!
        if (ch === "\n" || ch === "\r") return { value, nextIndex: index }
        if (ch === "\\") {
            if (index + 1 < source.length) value += source[index + 1]!
            index += 2
            continue
        }
        if (ch === quote) return { value, nextIndex: index + 1 }
        value += ch
        index++
    }
    return { value, nextIndex: index }
}

function skipNumberLiteral(source: string, start: number): number {
    let index = start
    const isRadix =
        source[index] === "0" &&
        (source[index + 1] === "x" ||
            source[index + 1] === "X" ||
            source[index + 1] === "b" ||
            source[index + 1] === "B" ||
            source[index + 1] === "o" ||
            source[index + 1] === "O")
    if (isRadix) index += 2
    while (index < source.length) {
        const ch = source[index]!
        if (!isRadix && (ch === "e" || ch === "E") && (source[index + 1] === "+" || source[index + 1] === "-")) {
            index += 2
            continue
        }
        if (/[0-9A-Za-z._]/.test(ch)) {
            index++
            continue
        }
        break
    }
    return index
}

function skipRegexLiteral(source: string, start: number): number {
    let index = start + 1
    let inCharClass = false
    while (index < source.length) {
        const ch = source[index]!
        if (ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029") return index
        if (ch === "\\") {
            const next = source[index + 1]
            if (next !== undefined && next !== "\n" && next !== "\r" && next !== "\u2028" && next !== "\u2029") {
                index += 2
                continue
            }
            return index + 1
        }
        if (inCharClass) {
            if (ch === "]") inCharClass = false
            index++
            continue
        }
        if (ch === "[") {
            inCharClass = true
            index++
            continue
        }
        if (ch === "/") {
            index++
            while (index < source.length && /[A-Za-z]/.test(source[index]!)) index++
            return index
        }
        index++
    }
    return index
}

function canStartRegexLiteral(
    prevToken: SourceToken | undefined,
    prevWasProperty: boolean,
    lastClosedControlParen: boolean,
): boolean {
    if (prevToken === undefined) return true
    if (prevToken.kind === "ident") return !prevWasProperty && regexPrecedingKeywords.has(prevToken.value)
    if (prevToken.kind === "string" || prevToken.kind === "other") return false
    if (prevToken.value === "]" || prevToken.value === "++" || prevToken.value === "--" || prevToken.value === ".")
        return false
    if (prevToken.value === ")") return lastClosedControlParen
    return true
}

function skipTemplateLiteral(source: string, start: number): number {
    let index = start + 1
    while (index < source.length) {
        const ch = source[index]
        if (ch === "\\") {
            index += 2
            continue
        }
        if (ch === "`") return index + 1
        if (ch === "$" && source[index + 1] === "{") {
            index = scanCode(source, index + 2, true, undefined)
            continue
        }
        index++
    }
    return index
}

function scanCode(
    source: string,
    start: number,
    stopAtClosingBrace: boolean,
    tokens: SourceToken[] | undefined,
): number {
    let index = start
    let braceDepth = stopAtClosingBrace ? 1 : 0
    let prevToken: SourceToken | undefined
    let prevPrevToken: SourceToken | undefined
    let prevWasProperty = false
    let prevPrevWasProperty = false
    let lastClosedControlParen = false
    const parenControlStack: boolean[] = []

    const pushToken = (token: SourceToken) => {
        const wasProp = prevToken?.kind === "punct" && prevToken.value === "."
        if (token.kind === "punct" && token.value === "(") {
            const isControl =
                (prevToken?.kind === "ident" && !prevWasProperty && controlParenKeywords.has(prevToken.value)) ||
                (prevToken?.kind === "ident" &&
                    !prevWasProperty &&
                    prevToken.value === "await" &&
                    prevPrevToken?.kind === "ident" &&
                    !prevPrevWasProperty &&
                    prevPrevToken.value === "for")
            parenControlStack.push(isControl)
            lastClosedControlParen = false
        } else if (token.kind === "punct" && token.value === ")") {
            lastClosedControlParen = parenControlStack.pop() ?? false
        } else {
            lastClosedControlParen = false
        }
        prevPrevToken = prevToken
        prevPrevWasProperty = prevWasProperty
        prevToken = token
        prevWasProperty = wasProp
        tokens?.push(token)
    }

    while (index < source.length) {
        const ch = source[index]!
        if (/\s/.test(ch)) {
            index++
            continue
        }
        if (ch === "/" && source[index + 1] === "/") {
            index = skipLineComment(source, index)
            continue
        }
        if (ch === "/" && source[index + 1] === "*") {
            index = skipBlockComment(source, index)
            continue
        }
        if (ch === "/" && canStartRegexLiteral(prevToken, prevWasProperty, lastClosedControlParen)) {
            index = skipRegexLiteral(source, index)
            pushToken({ kind: "other" })
            continue
        }
        if (ch === '"' || ch === "'") {
            const parsed = skipQuotedString(source, index)
            pushToken({ kind: "string", value: parsed.value })
            index = parsed.nextIndex
            continue
        }
        if (ch === "`") {
            index = skipTemplateLiteral(source, index)
            pushToken({ kind: "other" })
            continue
        }
        if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(source[index + 1] ?? ""))) {
            index = skipNumberLiteral(source, index)
            pushToken({ kind: "other" })
            continue
        }
        if (/[A-Za-z_$]/.test(ch)) {
            let end = index + 1
            while (end < source.length && /[A-Za-z0-9_$]/.test(source[end]!)) end++
            pushToken({ kind: "ident", value: source.slice(index, end) })
            index = end
            continue
        }
        if (stopAtClosingBrace) {
            if (ch === "{") braceDepth++
            else if (ch === "}") {
                braceDepth--
                if (braceDepth === 0) return index + 1
            }
        }
        if ((ch === "+" && source[index + 1] === "+") || (ch === "-" && source[index + 1] === "-")) {
            pushToken({ kind: "punct", value: ch + ch })
            index += 2
            continue
        }
        pushToken({ kind: "punct", value: ch })
        index++
    }
    return index
}

function tokenizeForImports(source: string): readonly SourceToken[] {
    const tokens: SourceToken[] = []
    scanCode(source, 0, false, tokens)
    return tokens
}

const importClausePunct = new Set(["{", "}", "*", ","])

function isTypeImportModifier(tokens: readonly SourceToken[], index: number): boolean {
    const token = tokens[index]
    if (token?.kind !== "ident" || token.value !== "type") return false
    const following = tokens[index + 1]
    if (following === undefined) return false
    return (
        !(following.kind === "ident" && following.value === "from") &&
        !(following.kind === "punct" && following.value === ",")
    )
}

function isInlineTypeSpecifier(item: readonly SourceToken[]): boolean {
    if (item[0]?.kind !== "ident" || item[0].value !== "type") return false
    if (item.length === 2) return item[1]?.kind === "ident"
    if (item.length === 4) {
        return (
            (item[1]?.kind === "ident" || item[1]?.kind === "string") &&
            item[2]?.kind === "ident" &&
            item[2].value === "as" &&
            item[3]?.kind === "ident"
        )
    }
    return false
}

function readImportClauseSpecifier(
    tokens: readonly SourceToken[],
    start: number,
): { readonly specifier?: string; readonly nextIndex: number } {
    let cursor = start
    const isTypeOnly = isTypeImportModifier(tokens, cursor)
    if (isTypeOnly) cursor += 1
    let braceDepth = 0
    let hasDefaultOrNamespace = false
    const namedItems: SourceToken[][] = []
    let currentItem: SourceToken[] = []
    while (cursor < tokens.length) {
        const current = tokens[cursor]!
        if (current.kind === "ident" && current.value === "from" && braceDepth === 0) {
            const spec = tokens[cursor + 1]
            if (spec?.kind === "string") {
                const allNamedAreTypeOnly =
                    !hasDefaultOrNamespace && namedItems.length > 0 && namedItems.every(isInlineTypeSpecifier)
                const skip = isTypeOnly || allNamedAreTypeOnly
                return { ...(skip ? {} : { specifier: spec.value }), nextIndex: cursor + 1 }
            }
            return { nextIndex: cursor }
        }
        if (current.kind === "punct") {
            if (!importClausePunct.has(current.value)) return { nextIndex: cursor }
            if (current.value === "{") {
                braceDepth++
            } else if (current.value === "}") {
                if (braceDepth === 1 && currentItem.length > 0) {
                    namedItems.push(currentItem)
                    currentItem = []
                }
                braceDepth--
                if (braceDepth < 0) return { nextIndex: cursor }
            } else if (current.value === ",") {
                if (braceDepth === 1 && currentItem.length > 0) {
                    namedItems.push(currentItem)
                    currentItem = []
                }
            } else if (current.value === "*" && braceDepth === 0) {
                hasDefaultOrNamespace = true
            }
            cursor++
            continue
        }
        if (current.kind === "ident" || (current.kind === "string" && braceDepth > 0)) {
            if (braceDepth === 0) hasDefaultOrNamespace = true
            else if (braceDepth === 1) currentItem.push(current)
            cursor++
            continue
        }
        return { nextIndex: cursor }
    }
    return { nextIndex: cursor }
}

function extractStaticImportSpecifiers(source: string): readonly string[] {
    const tokens = tokenizeForImports(source)
    const specifiers: string[] = []
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i]!
        if (token.kind !== "ident" || token.value !== "import") continue
        const prev = i > 0 ? tokens[i - 1] : undefined
        if (prev?.kind === "punct" && (prev.value === "." || prev.value === ":")) continue
        const next = tokens[i + 1]
        if (next === undefined) break
        if (next.kind === "punct" && (next.value === "(" || next.value === "." || next.value === ":")) continue
        if (next.kind === "string") {
            specifiers.push(next.value)
            i += 1
            continue
        }
        const parsed = readImportClauseSpecifier(tokens, i + 1)
        if (parsed.specifier !== undefined) specifiers.push(parsed.specifier)
        i = parsed.nextIndex
    }
    return specifiers
}

function hasEffectCallbackSource(options: Readonly<Record<string, unknown>>): boolean {
    const queue: unknown[] = [options.setup, options.events, options.commands]
    const seen = new Set<unknown>()
    while (queue.length > 0) {
        const item = queue.pop()
        if (item === null || item === undefined || seen.has(item)) continue
        seen.add(item)
        if (typeof item === "function") {
            if (/\bEffect\./.test(Function.prototype.toString.call(item))) return true
        } else if (typeof item === "object") {
            for (const value of Object.values(item as Record<string, unknown>)) queue.push(value)
        }
    }
    return false
}

export function detectMode(
    entryPath: string,
    requested: SimulateModeOption,
    botOptions: Readonly<Record<string, unknown>>,
): SimulateMode {
    if (requested !== "auto") return requested
    try {
        const source = readFileSync(entryPath, "utf8")
        const specifiers = extractStaticImportSpecifiers(source)
        if (specifiers.some((specifier) => effectSpecifierPattern.test(specifier))) return "effect"
        if (specifiers.some((specifier) => defaultSpecifierPattern.test(specifier))) return "default"
        if (specifiers.some((specifier) => localEffectSpecifierPattern.test(specifier))) return "effect"
    } catch {
        // allow-silent: Source inspection fallback uses callback heuristics when the entry source cannot be read
    }
    return hasEffectCallbackSource(botOptions) ? "effect" : "default"
}

const durationUnitMs: Readonly<Record<string, number>> = {
    ms: 1,
    s: 1_000,
    m: 60_000,
    h: 3_600_000,
    d: 86_400_000,
}

/** Parse a positive simulator duration such as "+30s", "+5m", "+1h30m", "500ms" or "5000" into milliseconds */
export function parseDurationMs(raw: string): number | undefined {
    const trimmed = raw.trim()
    if (trimmed === "") return undefined
    const body = trimmed.startsWith("+") ? trimmed.slice(1).trim() : trimmed
    if (body === "" || body.startsWith("-")) return undefined
    if (/^\d+$/.test(body)) {
        const value = Number.parseInt(body, 10)
        return Number.isSafeInteger(value) && value > 0 && value <= maxClockJumpMs ? value : undefined
    }
    const tokenPattern = /(\d+)(ms|s|m|h|d)/gi
    let total = 0
    let matchedLength = 0
    for (const match of body.matchAll(tokenPattern)) {
        if (match.index !== matchedLength) return undefined
        const amount = Number.parseInt(match[1]!, 10)
        const unit = match[2]!.toLowerCase()
        const scale = durationUnitMs[unit]
        if (!Number.isSafeInteger(amount) || scale === undefined) return undefined
        total += amount * scale
        if (!Number.isFinite(total) || total > maxClockJumpMs) return undefined
        matchedLength += match[0].length
    }
    if (matchedLength !== body.length || total <= 0) return undefined
    return total
}

/** Format a millisecond offset into a compact human-readable duration such as "30s" or "5m" */
export function formatDurationMs(ms: number): string {
    if (ms === 0) return "0ms"
    const units: readonly (readonly [string, number])[] = [
        ["d", 86_400_000],
        ["h", 3_600_000],
        ["m", 60_000],
        ["s", 1_000],
        ["ms", 1],
    ]
    let remaining = Math.floor(ms)
    const parts: string[] = []
    for (const [label, scale] of units) {
        if (remaining >= scale) {
            const count = Math.floor(remaining / scale)
            remaining %= scale
            parts.push(`${count}${label}`)
        }
    }
    return parts.join("") || "0ms"
}

/** Parse a `:fault` argument such as "429", "403", "500 GET /guilds/:id", "disconnect" or "clear" */
export function parseFaultSpec(raw: string): ParsedFaultSpec | undefined {
    const trimmed = raw.trim()
    if (trimmed === "") return undefined
    const lower = trimmed.toLowerCase()
    if (lower === "clear") return { kind: "clear" }
    if (lower === "disconnect") return { kind: "disconnect" }
    const parts = trimmed.split(/\s+/).filter(Boolean)
    const statusText = parts[0]
    if (statusText === undefined || !/^\d{3}$/.test(statusText)) return undefined
    const status = Number.parseInt(statusText, 10)
    if (status < 400 || status > 599) return undefined
    if (parts.length === 1) return { kind: "http", status, matcher: defaultFaultMatcher, isDefaultRoute: true }
    if (parts.length === 2) {
        const pathOnly = parts[1]!
        if (!pathOnly.startsWith("/")) return undefined
        return { kind: "http", status, matcher: pathOnly, isDefaultRoute: false }
    }
    if (parts.length === 3) {
        const method = parts[1]!.toUpperCase()
        const path = parts[2]!
        if (!supportedHttpMethods.has(method) || !path.startsWith("/")) return undefined
        const matcher = `${method} ${path}`
        return { kind: "http", status, matcher, isDefaultRoute: matcher === defaultFaultMatcher }
    }
    return undefined
}

/** Build a Fluxer-shaped HTTP fault response for a simulated status code */
export function buildFaultResponse(status: number) {
    if (status === 429) {
        return {
            status: 429,
            headers: { "retry-after": "0.35" },
            body: { code: "RATE_LIMITED", message: "You are being rate limited", retry_after: 0.35 },
        }
    }
    if (status === 403) {
        return {
            status: 403,
            body: { code: "MISSING_PERMISSIONS", message: "Missing Permissions" },
        }
    }
    if (status === 401) {
        return {
            status: 401,
            body: { code: "UNAUTHORIZED", message: "Unauthorized" },
        }
    }
    if (status === 404) {
        return {
            status: 404,
            body: { code: "UNKNOWN_RESOURCE", message: "Not Found" },
        }
    }
    if (status === 400) {
        return {
            status: 400,
            body: { code: "INVALID_REQUEST", message: "Bad Request" },
        }
    }
    if (status >= 500) {
        return {
            status,
            body: { code: "INTERNAL_SERVER_ERROR", message: `HTTP ${status} simulated fault` },
        }
    }
    return {
        status,
        body: { code: `HTTP_${status}`, message: `HTTP ${status} simulated fault` },
    }
}

/** Format full error and hint detail lines attached to a LogRecord for failures and :logs */
export function formatLogDetails(record: LogRecord): readonly string[] {
    const details: string[] = []
    if (record.error !== undefined) {
        const errorLabel = record.error.code ? `${record.error.name} (${record.error.code})` : record.error.name
        details.push(`Error: ${errorLabel}: ${record.error.message}`)
        if (record.error.hint !== undefined) details.push(`Hint: ${record.error.hint}`)
    }
    if (record.hint !== undefined && record.hint !== record.error?.hint) {
        details.push(`Hint: ${record.hint}`)
    }
    return details
}

interface ResolvedSimulationSetup {
    readonly permissions: SimulationPermissions
    readonly fixtures: SimulateFixtures
    readonly configuredBot?: Readonly<Record<string, unknown>>
    readonly world: TestWorld
    readonly afterBoot?: (context: { readonly rest: SimulateRestControls; readonly world: TestWorld }) => Promise<void>
}

async function simulationSeed(
    { loadedModule, botOptions }: SessionBootOptions,
    createTestWorld: (options?: TestWorldOptions) => TestWorld,
) {
    const simulateWorld = loadedModule?.simulateWorld
    if (typeof simulateWorld === "function") {
        const candidate: unknown = await simulateWorld({ createTestWorld })
        return { source: "factory", candidate } as const
    }
    if (simulateWorld !== undefined) return { source: "simulateWorld", candidate: simulateWorld } as const
    return { source: "bot", candidate: botOptions.world } as const
}

type SimulationWorldFactory = (options?: TestWorldOptions) => TestWorld

function resolveWorld(createTestWorld: SimulationWorldFactory, candidate: unknown, explicit: boolean) {
    if (isTestWorld(candidate)) return { world: candidate, kind: "world" } as const
    if (!isPlainRecord(candidate)) return undefined
    if (!explicit && !Object.keys(candidate).some((key) => testWorldOptionKeys.includes(key))) return undefined
    return { world: createTestWorld(candidate as TestWorldOptions), kind: "options" } as const
}

async function initialSimulationWorld(
    options: SessionBootOptions,
    createTestWorld: SimulationWorldFactory,
): Promise<{
    world: TestWorld
    permissions: SimulationPermissions
    seed: SimulateFixtures["seed"]
    scannedBits: string | undefined
}> {
    const { preserved, entryPath, targetDir } = options
    // A preserved world still needs its original seed when a standalone test starts from scratch.
    if (preserved) {
        const { fixtures, world, permissions } = preserved
        const base = { seed: fixtures.seed, world, scannedBits: fixtures.botPermissions }
        if (permissions.source === "world" || !entryPath) return { ...base, permissions }
        const next = simulationPermissions(entryPath, targetDir)
        if (permissions.bits === next.bits) return { ...base, permissions: next }
        return {
            ...base,
            permissions: {
                ...permissions,
                complete: false,
                warnings: [
                    ...next.warnings,
                    "The new permissions differ from this world's settings. Use :reload fresh to apply them",
                ],
            },
        }
    }
    const { source, candidate } = await simulationSeed(options, createTestWorld)
    const explicit = source !== "bot" || typeof options.loadedModule?.configureSimulate === "function"
    const initial = resolveWorld(createTestWorld, candidate, explicit)
    if (initial)
        return {
            seed: { source, kind: initial.kind },
            world: initial.world,
            permissions: configuredPermissions(initial.world),
            scannedBits: undefined,
        }
    const permissions = simulationPermissions(entryPath, targetDir)
    const bits = permissions.bits
    const world =
        bits === null
            ? createTestWorld()
            : createTestWorld({
                  botPermissions: bits,
                  enforceCapabilities: { permissions: BigInt(bits), mode: "record" },
              })
    return {
        world,
        permissions,
        scannedBits: bits ?? undefined,
        seed: source === "factory" ? { source, kind: "default" } : undefined,
    }
}

async function resolveSimulationSetup(
    options: SessionBootOptions,
    createTestWorld: SimulationWorldFactory,
): Promise<ResolvedSimulationSetup> {
    const { loadedModule, preserved } = options
    const configure = loadedModule?.configureSimulate
    const hasConfigure = typeof configure === "function"
    const initial = await initialSimulationWorld(options, createTestWorld)
    const { seed, scannedBits } = initial
    let world = initial.world
    let replacement = preserved?.fixtures.replacement
    let configuredBot: ResolvedSimulationSetup["configuredBot"]
    let afterBoot: ResolvedSimulationSetup["afterBoot"]
    if (hasConfigure) {
        const configured: unknown = await configure({ world, createTestWorld, preserved: preserved !== undefined })
        if (!preserved && isPlainRecord(configured)) {
            const nested = !isTestWorld(configured) && configured.world !== undefined
            const next = resolveWorld(createTestWorld, nested ? configured.world : configured, nested)
            if (next) {
                replacement = { source: nested ? "nested" : "direct", kind: next.kind }
                world = next.world
            }
        }
        if (isPlainRecord(configured) && isPlainRecord(configured.bot)) configuredBot = configured.bot
        if (isPlainRecord(configured) && typeof configured.rest === "function") {
            const installRest = configured.rest as (rest: SimulateRestControls, currentWorld: TestWorld) => unknown
            afterBoot = async ({ rest, world: activeWorld }) => {
                await installRest(rest, activeWorld)
            }
        }
    }

    if (configuredBot) options.report?.rememberToken(configuredBot)
    const fixtures = {
        ...(scannedBits && { botPermissions: scannedBits }),
        ...(seed && { seed }),
        configure: hasConfigure,
        ...(replacement && { replacement }),
        bot: configuredBot !== undefined,
        rest: afterBoot !== undefined,
    }
    const permissions =
        replacement || initial.permissions.source === "world" ? configuredPermissions(world) : initial.permissions
    return { world, fixtures, permissions, ...(configuredBot && { configuredBot }), ...(afterBoot && { afterBoot }) }
}

function sanitizeBotOptions(options: {
    readonly raw: Readonly<Record<string, unknown>>
    readonly world: TestWorld
    readonly debug: boolean
    readonly mode: SimulateMode
    readonly clock?: "manual"
}): Record<string, unknown> {
    const { raw, world, debug, mode, clock } = options
    const sanitized: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(raw)) {
        if (mode === "default" && key === "layer") continue
        if (!strippedBotOptionKeys.has(key)) sanitized[key] = value
    }
    if (isPlainRecord(sanitized.rest) && "rateLimitCoordinator" in sanitized.rest) {
        const { rateLimitCoordinator: _rateLimitCoordinator, ...rest } = sanitized.rest
        sanitized.rest = rest
    }
    if (isPlainRecord(sanitized.cache) && "snapshotStore" in sanitized.cache) {
        const { snapshotStore: _snapshotStore, ...cache } = sanitized.cache
        sanitized.cache = cache
    }
    if (debug) {
        const existingLogging = isPlainRecord(sanitized.logging) ? sanitized.logging : {}
        sanitized.logging = { ...existingLogging, level: "debug" }
    }
    if (clock !== undefined) sanitized.clock = clock
    if (sanitized.heartbeatIntervalMs === undefined) sanitized.heartbeatIntervalMs = simulatedHeartbeatIntervalMs
    sanitized.world = world
    return sanitized
}

// A send can be edited or deleted by the time the action settles. The transport retains each confirmed delivery.
async function collectedReplies(
    bot: Pick<SimulateBotAdapter, "requests">,
    action: () => Promise<unknown>,
): Promise<readonly WireMessage[]> {
    const before = bot.requests().length
    await action()
    const replies: WireMessage[] = []
    for (const request of bot.requests().slice(before)) {
        if (request.sentMessage) replies.push(request.sentMessage)
    }
    return replies
}

function pendingWork(bot: {
    readonly client: object
    requests(): readonly TestRequest[]
}): ReturnType<SimulateBotAdapter["pendingWork"]> {
    const { events, tasks } = clientServices(bot.client)!
    return {
        waitingEvents: events.drainState().waiting,
        scheduledTasks: tasks.running,
        requests: bot
            .requests()
            .filter((request) => request.outcome === undefined)
            .map(({ method, path }) => ({ method, path })),
    }
}

interface SessionBootOptions {
    readonly entryPath?: string
    readonly targetDir?: string
    readonly report?: SimulationReport
    readonly botOptions: Readonly<Record<string, unknown>>
    readonly loadedModule?: Record<string, unknown>
    readonly preserved?: Pick<SimulateBotAdapter, "world" | "fixtures" | "permissions">
    readonly debug: boolean
}

async function bootDefaultBot(options: SessionBootOptions): Promise<SimulateBotAdapter> {
    const { createTestBot, createTestWorld } = await import("../testing.js")
    const setup = await resolveSimulationSetup(options, createTestWorld)
    const { world } = setup
    const sanitized = sanitizeBotOptions({
        raw: setup.configuredBot ?? options.botOptions,
        world,
        debug: options.debug,
        mode: "default",
        clock: "manual",
    })
    options.report?.track(sanitized)
    const bot = createTestBot(sanitized as never)
    const { clock } = clientServices(bot.client)!.logging
    // The manual clock starts at 0, so its time is the offset, also while an advance is still running
    const clockOffset = () => clock!.currentTimeMillisUnsafe()
    try {
        if (setup.afterBoot !== undefined) await setup.afterBoot({ rest: bot.rest, world })
        await bot.ready()
    } catch (error) {
        await bot.shutdown().catch(() => {
            // allow-silent: The original startup failure is rethrown to the caller
        })
        throw error
    }

    const drainRestBackoffs = async (before: ClientCounters): Promise<void> => {
        for (let step = 0; step < 12; step++) {
            const diag = bot.client.diagnostics().rest
            const counters = bot.counters()
            const pendingRest = diag.activeRequests > 0 || diag.queuedRequests > 0
            const waitingForBackoff =
                diag.rateLimitHold !== null ||
                ((counters.rateLimitWaits > before.rateLimitWaits || counters.restRetries > before.restRetries) &&
                    pendingRest)
            if (!waitingForBackoff) break
            await bot.advance(Math.max(1, (diag.rateLimitHold?.waitMs ?? 1_500) + 10))
        }
    }

    return {
        routeKey: clientServices(bot.client)!.logging,
        mode: "default",
        clockMode: "manual",
        world,
        rest: bot.rest,
        fixtures: setup.fixtures,
        permissions: setup.permissions,
        say: (content, persona, channelId, onInput) =>
            collectedReplies(bot, async () => {
                const before = bot.counters()
                const { message } = await bot.turn(
                    content,
                    simulationMessageOptions(world, persona, channelId, clockOffset()),
                )
                onInput?.(message)
                await drainRestBackoffs(before)
            }),
        react: (target, emoji, reactOptions) =>
            collectedReplies(bot, async () => {
                const before = bot.counters()
                checkSimulationReaction(world, reactOptions, target, clockOffset())
                await bot.react(target, emoji, reactOptions)
                await drainRestBackoffs(before)
            }),
        emit: (type, payload) =>
            collectedReplies(bot, async () => {
                const before = bot.counters()
                bot.emit(type, payload)
                // Settle until only the manual clock can make progress. idle() would wait for the retry itself.
                await bot.advance(0)
                await drainRestBackoffs(before)
            }),
        advance: (ms) => collectedReplies(bot, () => bot.advance(ms)),
        clockOffsetMs: clockOffset,
        disconnect: async () => bot.disconnect({ code: 4000 }),
        idle: () => bot.idle(),
        pendingWork: () => pendingWork(bot),
        requests: () => bot.requests(),
        commands: () => bot.commands(),
        logs: () => bot.logs(),
        failures: () => bot.failures(),
        counters: () => bot.counters(),
        state: () => bot.client.state,
        shutdown: async () => {
            bot.failures()
            await bot.shutdown()
        },
    }
}

async function bootEffectBot(options: SessionBootOptions): Promise<SimulateBotAdapter> {
    let Effect: typeof import("effect/Effect")
    let Scope: typeof import("effect/Scope")
    let Exit: typeof import("effect/Exit")
    let Cause: typeof import("effect/Cause")
    let Clock: typeof import("effect/Clock")
    let Duration: typeof import("effect/Duration")
    try {
        ;[Effect, Scope, Exit, Cause, Clock, Duration] = await Promise.all([
            import("effect/Effect"),
            import("effect/Scope"),
            import("effect/Exit"),
            import("effect/Cause"),
            import("effect/Clock"),
            import("effect/Duration"),
        ])
    } catch (cause) {
        throw new Error(
            "Effect mode requires the effect package to be installed. Install effect or pass --mode default",
            { cause },
        )
    }
    const { createTestBot, createTestWorld } = await import("../effect-testing.js")
    const simClock = createSimulatedEffectClock(Effect, Duration)
    const runEffect = async <A>(effect: import("effect/Effect").Effect<A, unknown>): Promise<A> => {
        const provided = effect.pipe(Effect.provideService(Clock.Clock, simClock.clock))
        const exit = await Effect.runPromiseExit(provided)
        if (Exit.isSuccess(exit)) return exit.value
        throw Cause.squash(exit.cause)
    }
    const setup = await resolveSimulationSetup(options, createTestWorld)
    const { world } = setup
    const sanitized = sanitizeBotOptions({
        raw: setup.configuredBot ?? options.botOptions,
        world,
        debug: options.debug,
        mode: "effect",
    })
    options.report?.track(sanitized)
    const scope = Scope.makeUnsafe()
    try {
        const bot = await runEffect(
            createTestBot(sanitized as never).pipe(Scope.provide(scope)) as unknown as import("effect/Effect").Effect<
                import("../effect-testing.js").TestBot,
                unknown
            >,
        )
        if (setup.afterBoot !== undefined) await setup.afterBoot({ rest: bot.rest, world })
        await runEffect(bot.ready())
        return {
            routeKey: clientServices(bot.client)!.logging,
            mode: "effect",
            clockMode: "offset",
            world,
            rest: bot.rest,
            fixtures: setup.fixtures,
            permissions: setup.permissions,
            say: async (content, persona, channelId, onInput) => {
                const turn = await runEffect(
                    bot.turn(
                        content,
                        simulationMessageOptions(world, persona, channelId, simClock.clock.currentTimeMillisUnsafe()),
                    ),
                )
                onInput?.(turn.message)
                return turn.replies
            },
            react: async (target, emoji, reactOptions) => {
                checkSimulationReaction(world, reactOptions, target, simClock.clock.currentTimeMillisUnsafe())
                return runEffect(bot.react(target, emoji, reactOptions))
            },
            emit: (type, payload) =>
                collectedReplies(bot, async () => {
                    await runEffect(bot.emit(type, payload))
                    await runEffect(bot.idle())
                }),
            advance: (ms) => collectedReplies(bot, () => simClock.advance(ms, () => runEffect(bot.idle()))),
            clockOffsetMs: () => Math.round(simClock.offsetMs()),
            disconnect: () => runEffect(bot.disconnect({ code: 4000 })),
            idle: () => runEffect(bot.idle()),
            pendingWork: () => pendingWork(bot),
            requests: () => bot.requests(),
            commands: () => bot.commands(),
            logs: () => bot.logs(),
            failures: () => bot.failures(),
            counters: () => bot.counters(),
            state: () => bot.client.state,
            shutdown: async () => {
                try {
                    bot.failures()
                    await runEffect(Scope.close(scope, Exit.void))
                } finally {
                    simClock.dispose()
                }
            },
        }
    } catch (error) {
        simClock.dispose()
        await Effect.runPromiseExit(Scope.close(scope, Exit.void)).catch(() => {
            // allow-silent: Cleanup rejection is secondary to the startup failure rethrown below
        })
        throw error
    }
}

export async function bootSessionBot(
    mode: SimulateMode,
    botOptions: Readonly<Record<string, unknown>>,
    debug: boolean,
    extra: Omit<SessionBootOptions, "botOptions" | "debug"> = {},
): Promise<SimulateBotAdapter> {
    const bootOptions = { botOptions, debug, ...extra }
    return mode === "effect" ? bootEffectBot(bootOptions) : bootDefaultBot(bootOptions)
}

function formatErrorLine(error: unknown): string {
    return describeError(error)
}

function summarizeReply(reply: WireMessage): string {
    const parts: string[] = []
    if (reply.content !== "") parts.push(reply.content)
    if (reply.embeds.length > 0)
        parts.push(`[${reply.embeds.length} ${reply.embeds.length === 1 ? "embed" : "embeds"}]`)
    return parts.length > 0 ? parts.join(" ") : "(empty message)"
}

function printReplies(context: SessionContext, replies: readonly WireMessage[]): void {
    const { output, theme } = context
    const botName = context.theme.capabilities.color === "none" ? "bot" : theme.cyan("bot")
    for (const reply of replies) {
        // An ID is only good for :react, which a script cannot know in advance
        const id = context.onStep ? "" : `   ${theme.muted(reply.id)}`
        output.write(`${botName}   ${context.report.scrub(summarizeReply(reply))}${id}\n`)
    }
}

function collectNewFailures(context: SessionContext, state: SessionState): void {
    const all = state.bot.failures()
    if (all.length <= state.seenFailures) return
    const fresh = all.slice(state.seenFailures)
    state.seenFailures = all.length
    const plain = context.theme.capabilities.color === "none"
    for (const record of fresh) {
        state.failureCodes.push(record.code)
        const status = record.error?.details?.status
        state.failureStatuses.push(typeof status === "number" ? status : null)
        const { expected, source, line: step, message } = context.report.failure(record)
        const line = expected
            ? `[expected] ${record.code}: Simulated HTTP ${typeof status === "number" ? status : "error"} rejected the request on purpose`
            : `[failure] ${record.code}: ${message}`
        context.output.write(`${line}\n`)
        if (!expected && source) context.output.write(`  Handler: ${source}\n`)
        if (step !== null && context.report.script && !context.onStep)
            context.output.write(`  ${replayLocation(context.report.script, step)}\n`)
        if (expected) continue
        for (const detail of formatLogDetails(record)) {
            const indented = `  ${context.report.scrub(detail)}`
            context.output.write(`${plain ? indented : context.theme.muted(indented)}\n`)
        }
    }
}

function recordDelivery(
    context: SessionContext,
    state: SessionState,
    delivery: { readonly stepVar: string; readonly replies: readonly WireMessage[]; readonly before: number },
) {
    const { stepVar, replies, before } = delivery
    const all = state.bot.requests()
    const requests = all.slice(before)
    const { attempts, roleRequests } = recordedRequests(requests)
    const effects = recordedEffects(state.bot.world, requests, replies, { previousRequests: state.references })
    for (const reference of replayReferences(requests)) state.references.push(reference)
    const warnings = context.report.delivery({ attempts, replies, roleRequests, effects, requests })
    for (const warning of warnings) context.output.write(`[rest-profiler] ${warning.message}\n`)
    if (replies.length && attempts !== replies.length)
        context.output.write(`${replies.length} of ${countLabel(attempts, "answer")} delivered\n`)
    for (const change of roleRequests) context.output.write(`Role request: ${change}\n`)
    for (let index = 0; index < replies.length; index++) {
        const reply = replies[index]!
        state.replyRefs.set(reply.id, { stepVar, index })
        state.lastReplyId = reply.id
    }
    return { attempts, roleRequests, replies: replies.map((reply) => reply.content), effects }
}

function helpLines(): readonly string[] {
    return [
        "Commands:",
        "  <message>                                   Send a message as the active persona",
        "  :why                                        Explain the last message without running it again",
        '  :expect reply "Pong!"                       Require exactly one delivered reply after a message',
        "  :help                                       Show available simulator commands",
        "  :persona [name]                            Show or switch the active persona (alias: :as)",
        "  :channel [name|id|last|default]             List visible channels or switch the active destination",
        "  :react <id|last> <emoji> [add|remove]       Add or remove a reaction on a message",
        "  :emit <TYPE> [json]                         Emit a raw gateway dispatch and wait for idle",
        "  :fault <status> [METHOD /path]              Inject a one-shot HTTP fault (default POST /channels/:id/messages)",
        "  :fault <disconnect|clear>                   Simulate a gateway disconnect or clear the active fault",
        "  :clock [+<duration>]                        Show or advance the simulated clock (for example :clock +30s)",
        "  :reload [fresh]                             Reload the bot and local helpers. Use fresh to reset the world",
        "  :rest [n]                                   Show the last n recorded HTTP requests (default 10)",
        "  :logs [n]                                   Show the last n captured log records with errors and hints",
        "  :world                                      Show the seeded guild, channels, roles and personas",
        "  :reset                                      Restart the bot with a fresh world and clear session history",
        "  :export [file]                              Print the session test or save it to a new file",
        "  :quit                                       Exit the simulator (alias: :exit)",
    ]
}

function handlePersonaCommand(context: SessionContext, state: SessionState, restText: string): void {
    const target = restText.trim()
    if (target === "") {
        reportLocation(context, state)
        context.output.write(`Active persona: ${state.persona}\n`)
        for (const [name, p] of Object.entries(state.bot.world.personas)) {
            const marker = name === state.persona ? "*" : " "
            const scope = p.guildId === undefined ? `dm:${p.channelId}` : `channel:${p.channelId}`
            context.output.write(`  ${marker} ${name} (@${p.user.username}, ${scope})\n`)
        }
        return
    }
    if (!Object.hasOwn(state.bot.world.personas, target)) {
        context.writeError(`Unknown persona "${target}"`, "Use :persona to list available personas")
        return
    }
    state.persona = target
    checkSelectedChannel(context, state)
    context.output.write(`Switched persona to ${target}\n`)
    reportLocation(context, state)
}

function checkSelectedChannel(context: SessionContext, state: SessionState) {
    if (state.channelId && !simulationCanView(state.bot.world, state.persona, state.channelId)) {
        state.channelId = undefined
        context.output.write("Previous channel unavailable. Using the persona's default channel\n")
    }
}

function reportLocation(context: SessionContext, state: SessionState) {
    const { world } = state.bot
    const actor = world.personas[state.persona]!
    const channelId = state.channelId ?? actor.channelId
    const channels = simulationChannels(world, state.persona)
    const guild = actor.guildId === undefined ? undefined : world.getGuild(actor.guildId)
    const roles = guild?.members.get(actor.user.id)?.roles.map((id) => guild.roles.get(id)?.name ?? id) ?? []
    context.report.location(state.persona, channelId, channels, roles)
    return { channelId, channels, roles }
}

function handleChannelCommand(context: SessionContext, state: SessionState, restText: string) {
    const target = restText.trim()
    if (target) {
        const channel = resolveSimulationChannel(state.bot.world, state.persona, target)
        if (typeof channel !== "string") {
            context.writeError(channel.error, "Use :channel to list available channels")
            return
        }
        state.channelId = target === "default" ? undefined : channel
        context.output.write(`Switched channel to ${channel}\n`)
    }
    const { channelId, channels } = reportLocation(context, state)
    for (const channel of channels) {
        context.output.write(`  ${channel.id === channelId ? "*" : " "} #${channel.name} (${channel.id})\n`)
    }
    if (!channels.length) context.output.write("No channels available for this persona\n")
}

async function handleReactCommand(context: SessionContext, state: SessionState, restText: string): Promise<void> {
    const parts = restText.trim().split(/\s+/).filter(Boolean)
    if (parts.length < 2 || parts.length > 3) {
        context.writeError("Usage: :react <id|last> <emoji> [add|remove]")
        return
    }
    const [rawTarget, emoji, rawAction] = parts as [string, string, string | undefined]
    const action = rawAction ?? "add"
    if (action !== "add" && action !== "remove") {
        context.writeError(`Unsupported reaction action "${action}"`, 'Use "add" or "remove"')
        return
    }
    let messageId: string
    if (rawTarget === "last") {
        if (state.lastReplyId === undefined) {
            context.writeError(
                "No bot reply yet to react to",
                "Send a message that produces a reply first, or pass an explicit message ID",
            )
            return
        }
        messageId = state.lastReplyId
    } else {
        messageId = rawTarget
    }
    const symbolic = state.replyRefs.get(messageId)
    const targetRecord: SimulateReactionTargetRecord =
        symbolic !== undefined
            ? { kind: "symbolic", stepVar: symbolic.stepVar, index: symbolic.index }
            : { kind: "literal", messageId }
    const stepVar = `step${++state.stepSeq}`
    try {
        const before = state.bot.requests().length
        const replies = await state.bot.react(messageId, emoji, { action, persona: state.persona })
        if (context.signal.aborted) return
        state.steps.push({
            kind: "react",
            stepVar,
            persona: state.persona,
            target: targetRecord,
            emoji,
            action,
            ...recordDelivery(context, state, { stepVar, replies, before }),
        })
        context.output.write(`Reaction ${action} ${emoji} on ${messageId} as ${state.persona}\n`)
        printReplies(context, replies)
    } catch (error) {
        state.stepSeq--
        if (context.signal.aborted) return
        context.writeError(`Reaction failed: ${formatErrorLine(error)}`)
    }
}

async function handleEmitCommand(context: SessionContext, state: SessionState, restText: string): Promise<void> {
    const trimmed = restText.trim()
    if (trimmed === "") {
        context.writeError("Usage: :emit <TYPE> [json]")
        return
    }
    const space = trimmed.search(/\s/)
    const type = space < 0 ? trimmed : trimmed.slice(0, space)
    const jsonText = space < 0 ? "" : trimmed.slice(space + 1).trim()
    let payload: unknown =
        jsonText === "" && type === "GUILD_MEMBER_ADD"
            ? state.bot.world.fixtures.member({
                  guild_id: state.bot.world.guild.id,
                  user: state.bot.world.personas.member.user,
              })
            : {}
    if (jsonText !== "") {
        try {
            payload = JSON.parse(jsonText) as unknown
        } catch (error) {
            context.writeError(`Invalid JSON payload for :emit ${type}: ${formatErrorLine(error)}`)
            return
        }
    }
    const stepVar = `step${++state.stepSeq}`
    try {
        const before = state.bot.requests().length
        const replies = await state.bot.emit(type, payload)
        if (context.signal.aborted) return
        state.steps.push({
            kind: "emit",
            stepVar,
            type,
            payload,
            ...recordDelivery(context, state, { stepVar, replies, before }),
        })
        context.output.write(`Emitted ${type}\n`)
        printReplies(context, replies)
    } catch (error) {
        state.stepSeq--
        if (context.signal.aborted) return
        context.writeError(`Emit failed: ${formatErrorLine(error)}`)
    }
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve()
    return new Promise((done) => {
        const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort)
            done()
        }, ms)
        const onAbort = () => {
            clearTimeout(timer)
            done()
        }
        signal.addEventListener("abort", onAbort, { once: true })
    })
}

export async function waitForDisconnectRecovery(
    bot: SimulateBotAdapter,
    before: ClientCounters,
    timeoutMs: number,
    signal: AbortSignal,
): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (!signal.aborted && Date.now() < deadline) {
        const current = bot.counters()
        if ((current.resumes > before.resumes || current.reconnects > before.reconnects) && bot.state() === "Connected")
            return true
        if (bot.clockMode === "manual") {
            try {
                await bot.advance(50)
            } catch {
                // allow-silent: Reconnect wait checks live counters and state immediately after advancing
            }
            const afterStep = bot.counters()
            if (
                (afterStep.resumes > before.resumes || afterStep.reconnects > before.reconnects) &&
                bot.state() === "Connected"
            )
                return true
        }
        await sleepAbortable(25, signal)
    }
    const current = bot.counters()
    return (
        !signal.aborted &&
        (current.resumes > before.resumes || current.reconnects > before.reconnects) &&
        bot.state() === "Connected"
    )
}

async function handleFaultCommand(context: SessionContext, state: SessionState, restText: string): Promise<void> {
    const spec = parseFaultSpec(restText)
    if (spec === undefined) {
        context.writeError(
            "Usage: :fault <status> [METHOD /path] | :fault disconnect | :fault clear",
            "Examples: :fault 429, :fault 403, :fault 500 GET /guilds/:id, :fault disconnect, :fault clear",
        )
        return
    }
    if (spec.kind === "clear") {
        const armed = currentActiveFault(state)
        if (armed === undefined) {
            context.output.write("No active fault to clear\n")
            return
        }
        armed.route.remove()
        state.activeFault = undefined
        if (armed.routeVar !== undefined)
            state.steps.push({ kind: "fault", fault: "clear", clearedRouteVar: armed.routeVar })
        context.output.write(`Cleared armed ${armed.label} fault\n`)
        return
    }
    if (spec.kind === "disconnect") {
        const before = state.bot.counters()
        try {
            await state.bot.disconnect()
            context.report.disconnect()
            const recovered = await waitForDisconnectRecovery(
                state.bot,
                before,
                context.disconnectRecoveryTimeoutMs,
                context.signal,
            )
            if (context.signal.aborted) return
            if (!recovered) {
                context.writeError(
                    `Timed out waiting for gateway reconnection after ${context.disconnectRecoveryTimeoutMs}ms (state: ${state.bot.state()})`,
                )
                return
            }
            await state.bot.idle()
            if (context.signal.aborted) return
            state.steps.push({ kind: "fault", fault: "disconnect" })
            const after = state.bot.counters()
            context.output.write(
                `Simulated gateway disconnect (resumes: ${after.resumes}, reconnects: ${after.reconnects})\n`,
            )
        } catch (error) {
            if (context.signal.aborted) return
            context.writeError(`Disconnect failed: ${formatErrorLine(error)}`)
        }
        return
    }
    const displaced = currentActiveFault(state)
    if (displaced !== undefined) {
        displaced.route.remove()
        state.activeFault = undefined
        if (displaced.routeVar !== undefined)
            state.steps.push({ kind: "fault", fault: "clear", clearedRouteVar: displaced.routeVar })
    }
    const exportableDefault = spec.isDefaultRoute && (spec.status === 429 || spec.status === 403)
    const routeVar = `fault${++state.faultSeq}`
    const faultResponse = buildFaultResponse(spec.status)
    const label = spec.isDefaultRoute ? String(spec.status) : `${spec.status} (${spec.matcher})`
    const route = state.bot.rest.respondOnce(spec.matcher, (request) => {
        context.report.inject(spec.status, faultResponse.body.code, request)
        context.output.write(
            `HTTP ${spec.status} for ${request.method} ${context.report.scrub(request.path)}, as asked\n`,
        )
        if (state.activeFault?.route === route) state.activeFault = undefined
        return faultResponse
    })
    state.activeFault = { status: spec.status, matcher: spec.matcher, label, route, routeVar }
    context.report.arm(spec.status, spec.matcher)
    if (exportableDefault) {
        state.steps.push({ kind: "fault", fault: spec.status === 429 ? "429" : "403", routeVar })
    } else {
        state.steps.push({ kind: "fault", fault: "http", status: spec.status, matcher: spec.matcher, routeVar })
    }
    if (spec.isDefaultRoute && spec.status === 429) {
        context.output.write("The next message fails with HTTP 429 and a wait of 0.35s\n")
    } else if (spec.isDefaultRoute && spec.status === 403) {
        context.output.write("The next message fails with HTTP 403 MISSING_PERMISSIONS\n")
    } else {
        const retryNote = spec.status === 429 ? " (Retry-After: 0.35s)" : ""
        context.output.write(`The next ${spec.matcher} fails with HTTP ${spec.status}${retryNote}\n`)
    }
}

async function handleClockCommand(context: SessionContext, state: SessionState, restText: string): Promise<void> {
    const trimmed = restText.trim()
    if (trimmed === "") {
        const offset = state.bot.clockOffsetMs()
        context.output.write(`Simulated clock offset: +${formatDurationMs(offset)} (${offset}ms)\n`)
        return
    }
    const ms = parseDurationMs(trimmed)
    if (ms === undefined) {
        context.writeError(
            `Invalid duration "${trimmed}"`,
            `Pass a positive duration up to ${formatDurationMs(maxClockJumpMs)}, such as :clock +30s, :clock +5m or :clock +1h30m`,
        )
        return
    }
    const stepVar = `clock${++state.stepSeq}`
    try {
        const before = state.bot.requests().length
        const replies = await state.bot.advance(ms)
        if (context.signal.aborted) {
            state.stepSeq--
            return
        }
        state.steps.push({
            kind: "clock",
            stepVar,
            ms,
            ...recordDelivery(context, state, { stepVar, replies, before }),
        })
        const totalOffset = state.bot.clockOffsetMs()
        context.output.write(
            `Advanced simulated clock by +${formatDurationMs(ms)} (total offset: +${formatDurationMs(totalOffset)})\n`,
        )
        printReplies(context, replies)
    } catch (error) {
        state.stepSeq--
        if (context.signal.aborted) return
        context.writeError(`Clock advance failed: ${formatErrorLine(error)}`)
    }
}

async function handleReloadCommand(context: SessionContext, state: SessionState, restText: string): Promise<void> {
    const arg = restText.trim().toLowerCase()
    if (arg !== "" && arg !== "fresh" && arg !== "--reset") {
        context.writeError(
            "Usage: :reload [fresh]",
            "Omit fresh to keep the current TestWorld state, or pass fresh to reset it",
        )
        return
    }
    const fresh = arg === "fresh" || arg === "--reset"
    const loaded = await context.reload()
    if ("error" in loaded) {
        context.writeError(loaded.error, loaded.hint)
        return
    }
    const nextMode = detectMode(context.entryPath, context.requestedMode, loaded.options)
    let nextBot: SimulateBotAdapter
    try {
        nextBot = await bootSessionBot(nextMode, loaded.options, context.debug, {
            loadedModule: loaded.module,
            report: context.report,
            entryPath: context.entryPath,
            targetDir: context.targetDir,
            ...(fresh ? {} : { preserved: state.bot }),
        })
    } catch (error) {
        if (context.signal.aborted) return
        context.writeError(`Failed to reload bot: ${formatErrorLine(error)}`)
        return
    }
    if (context.signal.aborted) {
        await nextBot.shutdown().catch(() => {
            // allow-silent: Teardown errors during abort cleanup do not surface after SIGINT
        })
        return
    }
    if (state.activeFault !== undefined) {
        const { route, routeVar } = state.activeFault
        route.remove()
        if (!fresh && routeVar) state.steps.push({ kind: "fault", fault: "clear", clearedRouteVar: routeVar })
        state.activeFault = undefined
    }
    const previousBot = state.bot
    state.bot = nextBot
    state.seenFailures = 0
    context.loadedModule = loaded.module
    context.botOptions = loaded.options
    context.botExportKind = loaded.exportKind
    context.mode = nextMode
    context.report.setBot(nextMode, loaded.options)
    if (fresh) clearSessionSteps(state)
    updateSessionWorld(context, state)
    await previousBot.shutdown().catch((error: unknown) => {
        context.writeError(`Failed to stop the previous bot: ${formatErrorLine(error)}`)
    })
    context.output.write(
        `Reloaded ${context.report.displayFile(context.entryPath)} (${nextMode} mode, ${fresh ? "fresh world" : "world preserved"})\n`,
    )
}

function parseTailCount(raw: string, fallback = 10): number | undefined {
    const trimmed = raw.trim()
    if (trimmed === "") return fallback
    if (!/^[1-9][0-9]*$/.test(trimmed)) return undefined
    return Number.parseInt(trimmed, 10)
}

function handleRestCommand(context: SessionContext, state: SessionState, restText: string): void {
    const count = parseTailCount(restText)
    if (count === undefined) {
        context.writeError("Usage: :rest [n] where n is a positive integer")
        return
    }
    const recent = state.bot.requests().slice(-count)
    if (recent.length === 0) {
        context.output.write("No HTTP requests recorded yet\n")
        return
    }
    for (const request of recent) {
        const tag = request.matched ? "matched" : "unmatched"
        context.output.write(`  ${request.method} ${context.report.scrub(request.path)} (${tag})\n`)
    }
}

function handleLogsCommand(context: SessionContext, state: SessionState, restText: string): void {
    const count = parseTailCount(restText)
    if (count === undefined) {
        context.writeError("Usage: :logs [n] where n is a positive integer")
        return
    }
    const recent = state.bot.logs().slice(-count)
    if (recent.length === 0) {
        context.output.write("No log records captured yet\n")
        return
    }
    const plain = context.theme.capabilities.color === "none"
    for (const record of recent) {
        context.output.write(`  [${record.level}] ${record.code}: ${context.report.scrub(record.message)}\n`)
        for (const detail of formatLogDetails(record)) {
            const indented = `    ${context.report.scrub(detail)}`
            context.output.write(`${plain ? indented : context.theme.muted(indented)}\n`)
        }
    }
}

function handleWorldCommand(context: SessionContext, state: SessionState): void {
    const { world } = state.bot
    const guildId = world.personas[state.persona]!.guildId
    const guild = guildId === undefined ? undefined : world.getGuild(guildId)
    if (guild) context.output.write(`Guild: ${guild.guild.name} (${guild.guild.id})\n`)
    context.output.write(`Bot: @${world.botUser.username} (${world.botUser.id})\n`)
    const { channels, roles, channelId } = reportLocation(context, state)
    context.output.write(`Channels: ${channels.map((channel) => `#${channel.name} (${channel.id})`).join(", ")}\n`)
    context.output.write(`Active channel: ${channelId}\n`)
    context.output.write(`Persona roles: ${roles.join(", ") || "none"}\n`)
    if (guild) context.output.write(`Roles: ${[...guild.roles.values()].map((role) => role.name).join(", ")}\n`)
    context.output.write(`Messages stored: ${world.messages.size}\n`)
    context.output.write(`Active persona: ${state.persona}\n`)
    context.output.write(`Active fault: ${currentActiveFault(state)?.label ?? "none"}\n`)
    context.output.write(`Clock offset: +${formatDurationMs(state.bot.clockOffsetMs())}\n`)
}

function writeExportOutput(context: SessionContext, state: SessionState, targetFile: string | undefined): boolean {
    const resolvedOutput = targetFile === undefined ? undefined : resolve(context.targetDir, targetFile)
    const botImportPath = relativeBotImportPath(context.entryPath, resolvedOutput)
    const source = generateSimulateTest({
        mode: context.mode,
        botImportPath,
        botExportKind: context.botExportKind,
        fixtures: state.bot.fixtures,
        steps: state.steps.map((step) => context.report.scrub(step)),
        failureCodes: state.failureCodes,
        failureStatuses: state.failureStatuses,
        testingImportSpecifier: context.testingImportSpecifier,
        syntax: inferSimulateExportSyntax(resolvedOutput ?? botImportPath),
    })
    if (resolvedOutput === undefined) {
        context.output.write(`${source}`)
        return true
    }
    try {
        mkdirSync(dirname(resolvedOutput), { recursive: true })
        writeFileSync(resolvedOutput, source, { flag: "wx", mode: 0o600 })
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
            context.writeError(
                `Failed to write export file because ${resolvedOutput} already exists`,
                "Choose a new filename",
            )
        } else {
            context.writeError(`Failed to write export file ${resolvedOutput}: ${formatErrorLine(error)}`)
        }
        return false
    }
    const label = context.report.displayFile(resolvedOutput)
    context.output.write(`Exported test file to ${label}\n`)
    if (state.steps.some((step) => step.kind === "say" && step.expectedReply !== undefined))
        context.output.write(
            `Run node --test ${quoteFolder(relative(context.baseDir, resolvedOutput))}${context.report.errors.length ? " after the fix" : ""}\n`,
        )
    return true
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | "aborted"> {
    if (signal.aborted) return Promise.resolve("aborted")
    return new Promise<T | "aborted">((resolvePromise, rejectPromise) => {
        const onAbort = () => resolvePromise("aborted")
        signal.addEventListener("abort", onAbort, { once: true })
        promise.then(
            (value) => {
                signal.removeEventListener("abort", onAbort)
                resolvePromise(value)
            },
            (error: unknown) => {
                signal.removeEventListener("abort", onAbort)
                if (signal.aborted) resolvePromise("aborted")
                else rejectPromise(error)
            },
        )
    })
}

/**
 * Wait for work of the bot, or resolve "stuck" once it takes limitMs of real time. Time that the simulated clock skips
 * does not count, and the limit starts over while that clock still moves, so a long :clock that runs a slow but healthy
 * task many times is not stuck
 */
async function withinLimit<T>(work: Promise<T>, limitMs: number, clockMs: () => number): Promise<T | "stuck"> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const limit = new Promise<"stuck">((resolvePromise) => {
        const watch = (since: number) => {
            timer = setTimeout(() => {
                const now = clockMs()
                if (now === since) resolvePromise("stuck")
                else watch(now)
            }, limitMs)
        }
        watch(clockMs())
    })
    try {
        return await Promise.race([work, limit])
    } finally {
        clearTimeout(timer)
    }
}

/** Say which step got stuck and on what, once the stopped bot has named its cancelled handlers */
function reportStuckStep(context: SessionContext, { line, limitMs, ...work }: StuckStep): void {
    const names = work.handlers.map(({ event, command }) =>
        command === undefined ? `the ${event} handler` : `the ${command} command`,
    )
    const running = [
        ...new Set(names),
        ...(work.scheduledTasks ? [countLabel(work.scheduledTasks, "scheduled task")] : []),
        ...work.requests.map(({ method, path }) => `${method} ${path}`),
        ...(work.waitingEvents ? [countLabel(work.waitingEvents, "waiting event")] : []),
    ]
    if (running.length === 0) running.push("the bot's own start, stop or reconnection")
    const hint = "Make this work finish, or raise --timeout when it only needs longer"
    context.writeError(
        `The step got stuck and did not finish within ${formatDurationMs(limitMs)}. Still running: ${new Intl.ListFormat("en").format(running)}`,
        context.mode === "effect" ? `${hint}. Effect handlers sleep and wait for messages in real time` : hint,
        line,
    )
}

async function handleResetCommand(context: SessionContext, state: SessionState): Promise<void> {
    if (state.activeFault !== undefined) {
        state.activeFault.route.remove()
        state.activeFault = undefined
    }
    await state.bot.shutdown()
    if (context.signal.aborted) return
    let nextBot: SimulateBotAdapter
    try {
        nextBot = await bootSessionBot(context.mode, context.botOptions, context.debug, {
            loadedModule: context.loadedModule,
            report: context.report,
            entryPath: context.entryPath,
            targetDir: context.targetDir,
        })
    } catch (error) {
        if (context.signal.aborted) return
        throw error
    }
    if (context.signal.aborted) {
        await nextBot.shutdown().catch(() => {
            // allow-silent: Teardown errors during abort cleanup do not surface after SIGINT
        })
        return
    }
    state.bot = nextBot
    clearSessionSteps(state)
    updateSessionWorld(context, state)
    context.output.write("Reset world, bot state and recorded session steps\n")
}

function updateSessionWorld(context: SessionContext, state: SessionState) {
    if (!Object.hasOwn(state.bot.world.personas, state.persona)) {
        state.persona = "member"
        state.channelId = undefined
        context.output.write("Previous persona unavailable. Switched to member\n")
    }
    context.report.setPermissions(state.bot.permissions)
    for (const warning of state.bot.permissions.warnings) context.output.write(`[permissions] ${warning}\n`)
}

function clearSessionSteps(state: SessionState) {
    state.explanation = undefined
    state.expectStep = undefined
    state.channelId = undefined
    state.stepSeq = 0
    state.faultSeq = 0
    state.seenFailures = 0
    state.lastReplyId = undefined
    state.replyRefs.clear()
    state.steps.length = 0
    state.references.length = 0
    for (const reference of replayReferences(state.bot.requests())) state.references.push(reference)
    state.failureCodes.length = 0
    state.failureStatuses.length = 0
}

function collectPermissionViolations(context: SessionContext, world: TestWorld) {
    for (const violation of context.report.collectViolations(world)) {
        context.output.write(`[permissions] Undeclared permissions: ${violation.missingPermissions.join(", ")}\n`)
    }
}

async function executeLine(
    context: SessionContext,
    state: SessionState,
    rawLine: string,
    lineNumber?: number,
): Promise<"continue" | "quit"> {
    if (context.signal.aborted) return "quit"
    const line = rawLine.trim()
    if (line === "") return "continue"
    const { world } = state.bot
    context.report.begin(line, state.persona, lineNumber, state.channelId ?? world.personas[state.persona]!.channelId)
    try {
        return await runStep(context, state, line)
    } catch (error) {
        if (!context.signal.aborted) context.writeError(`Simulator step failed: ${formatErrorLine(error)}`)
        return "continue"
    } finally {
        if (!context.signal.aborted) collectNewFailures(context, state)
        collectPermissionViolations(context, world)
        if (world !== state.bot.world) collectPermissionViolations(context, state.bot.world)
        context.report.end()
        // A ticket can disappear, or permissions can change, while a handler is running.
        checkSelectedChannel(context, state)
    }
}

async function handleMessage(context: SessionContext, state: SessionState, line: string): Promise<"continue" | "quit"> {
    const stepVar = `step${++state.stepSeq}`
    try {
        const before = state.bot.requests().length
        const { channelId } = state
        const channelRef = channelId === undefined ? undefined : recordedChannelRef(state.references, channelId)
        state.explanation = undefined
        const {
            replies,
            channelId: inputChannel,
            decisions,
        } = await traceMessage(state.bot.routeKey, (remember) =>
            state.bot.say(line, state.persona, channelId, remember),
        )
        if (context.signal.aborted) return "quit"
        const delivery = recordDelivery(context, state, { stepVar, replies, before })
        state.steps.push({
            kind: "say",
            stepVar,
            persona: state.persona,
            content: line,
            ...delivery,
            ...(channelId === undefined ? {} : { channelId }),
            ...(channelRef === undefined ? {} : { channelRef }),
        })
        state.expectStep = state.steps.length - 1
        const decision = decisions.length === 1 ? decisions[0] : undefined
        const lost = !replies.length && delivery.attempts > 0
        const other = replies.length && inputChannel && replies.every((reply) => reply.channel_id !== inputChannel)
        if (!replies.length || other) {
            const reason = lost
                ? "The bot answered, but nothing arrived"
                : other
                  ? "The bot replied in another channel"
                  : (decision?.reason ??
                    (decisions.length > 1
                        ? "Several routers handled this message"
                        : "No rejection was recorded for this message"))
            const counts = delivery.attempts
                ? `The bot tried to answer ${delivery.attempts === 1 ? "once" : `${delivery.attempts} times`}, and ${replies.length || "nothing"} arrived`
                : "The bot did not try to answer"
            const advice = decision?.suggestion ? [`Try ${decision.suggestion}`] : []
            state.explanation = context.report.scrub([reason, counts, ...advice].join("\n"))
            context.report.explain(state.explanation)
            const why = context.report.scrub([reason, ...advice].join(". "))
            const silence = lost ? why : `No answer${other ? " here" : ""}. ${why}`
            context.output.write(`${silence}\n`)
        } else
            state.explanation = context.report.scrub(
                `${decision ? decision.reason + "\n" : ""}Delivered ${replies.length} ${replies.length === 1 ? "reply" : "replies"}`,
            )
        printReplies(context, replies)
    } catch (error) {
        state.stepSeq--
        if (context.signal.aborted) return "quit"
        context.writeError(`Message failed: ${formatErrorLine(error)}`)
    }
    return "continue"
}

function expectReply(context: SessionContext, state: SessionState, raw: string, index: number | undefined) {
    const step = index === undefined ? undefined : state.steps[index]
    if (index === undefined || step?.kind !== "say") {
        context.writeError("Place :expect reply immediately after a message")
        return
    }
    const match = /^reply\s+(".*")\s*$/.exec(raw.trim())
    let expected: unknown
    try {
        if (match) expected = JSON.parse(match[1]!)
    } catch {
        // allow-silent: Malformed quoted text uses the same usage error as a missing string
    }
    if (typeof expected !== "string") {
        context.writeError('Use :expect reply "Pong!" with one JSON string')
        return
    }
    const passed = step.replies.length === 1 && step.replies[0] === expected
    state.steps[index] = { ...step, expectedReply: expected }
    context.report.expectReply(expected, passed)
    if (!passed) {
        const [only, ...more] = step.replies
        const got = only === undefined ? "nothing" : more.length ? JSON.stringify(step.replies) : JSON.stringify(only)
        context.writeError(`Expected ${JSON.stringify(expected)} and got ${got}`)
    } else context.output.write("As expected\n")
}

async function runStep(context: SessionContext, state: SessionState, line: string): Promise<"continue" | "quit"> {
    const previous = state.expectStep
    state.expectStep = undefined
    if (!line.startsWith(":")) return handleMessage(context, state, line)

    const space = line.search(/\s/)
    const command = (space < 0 ? line : line.slice(0, space)).toLowerCase()
    const restText = space < 0 ? "" : line.slice(space + 1)

    if (restText.trim() !== "" && [":quit", ":exit", ":help", ":world", ":reset"].includes(command)) {
        context.writeError(`Usage: ${command}`)
        return "continue"
    }
    if (command === ":why") {
        const explanation = state.explanation ?? "Send a message first"
        context.report.explain(explanation)
        context.output.write(`${explanation}\n`)
        return "continue"
    }
    if (command === ":expect") {
        expectReply(context, state, restText, previous)
        return "continue"
    }
    if (command === ":quit" || command === ":exit") return "quit"
    if (command === ":help") {
        context.output.write(`${helpLines().join("\n")}\n`)
        return "continue"
    }
    if (command === ":persona" || command === ":as") {
        handlePersonaCommand(context, state, restText)
        return "continue"
    }
    if (command === ":channel") {
        handleChannelCommand(context, state, restText)
        return "continue"
    }
    if (command === ":react") {
        await handleReactCommand(context, state, restText)
        return "continue"
    }
    if (command === ":emit") {
        await handleEmitCommand(context, state, restText)
        return "continue"
    }
    if (command === ":fault") {
        await handleFaultCommand(context, state, restText)
        return "continue"
    }
    if (command === ":clock") {
        await handleClockCommand(context, state, restText)
        return "continue"
    }
    if (command === ":reload") {
        await handleReloadCommand(context, state, restText)
        return "continue"
    }
    if (command === ":rest") {
        handleRestCommand(context, state, restText)
        return "continue"
    }
    if (command === ":logs") {
        handleLogsCommand(context, state, restText)
        return "continue"
    }
    if (command === ":world") {
        handleWorldCommand(context, state)
        return "continue"
    }
    if (command === ":reset") {
        await handleResetCommand(context, state)
        return "continue"
    }
    if (command === ":export") {
        const file = restText.trim()
        writeExportOutput(context, state, file === "" ? undefined : file)
        return "continue"
    }
    context.writeError(`Unknown simulator command "${command}"`, "Type :help to list available commands")
    return "continue"
}

/** How a step ended: Go on with the next one, or end the session */
type StepOutcome = "continue" | "quit" | "aborted" | "stuck"

async function runInteractiveLoop(
    context: SessionContext,
    state: SessionState,
    input: NodeJS.ReadableStream & { readonly isTTY?: boolean },
    {
        runLine,
        onReadline,
        onInterrupt,
    }: {
        readonly runLine: (line: string) => Promise<StepOutcome>
        readonly onReadline: (rl: ReturnType<typeof createInterface> | undefined) => void
        readonly onInterrupt: () => void
    },
): Promise<void> {
    const interactive = input.isTTY === true && context.output.isTTY === true
    const rl = createInterface({
        input,
        ...(interactive ? { output: context.output } : {}),
        terminal: interactive,
    })
    onReadline(rl)
    let closed = false
    let running = false
    rl.once("close", () => {
        closed = true
    })
    // A terminal prompt reads Ctrl+C as a key, so no signal arrives. It ends an idle session and interrupts a running step
    if (interactive) rl.on("SIGINT", () => (running ? onInterrupt() : rl.close()))
    const prompt = () => {
        if (!interactive || closed) return
        rl.setPrompt(
            context.theme.capabilities.color === "none"
                ? `fluxerly [${state.persona}]> `
                : `${context.theme.cyan("fluxerly")} ${context.theme.muted(`[${state.persona}]`)}> `,
        )
        rl.prompt()
    }
    try {
        prompt()
        // Iterating keeps the lines typed or pasted while a step runs, which rl.question would drop
        for await (const line of rl) {
            if (context.signal.aborted) break
            running = true
            const outcome = await runLine(line)
            running = false
            if (outcome !== "continue") break
            prompt()
        }
    } finally {
        onReadline(undefined)
        rl.close()
    }
}

/** Announce a slow replay without adding progress noise to a pipe or a quick check */
export function simulationWait(stream: SimulateEnvironment["errorOutput"], timeoutMs: number | undefined) {
    if (!stream?.isTTY) return undefined
    const limit = formatDurationMs(timeoutMs ?? defaultStepTimeoutMs)
    return setTimeout(() => stream.write(`Replaying with up to ${limit} per step. Press Ctrl+C to stop\n`), 500).unref()
}

/** Keeps what a replay says until its verdict is known. Everything a step leads to stands under the step */
class ReplayTranscript extends Writable {
    readonly lines: string[] = []
    #inStep = false

    override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void) {
        for (const line of chunk.toString("utf8").replace(/\n$/, "").split("\n"))
            this.lines.push(`${this.#inStep ? "      " : ""}${line}`)
        done()
    }

    step(line: number, input: string) {
        this.#inStep = true
        this.lines.push(`${String(line).padStart(3)}   ${input}`)
    }
}

/**
 * Run `fluxerly simulate [entry]` and return its exit code (0 or 1), "help" for help flags, or "usage" for invalid
 * CLI arguments. Invalid script steps fail the run. Strict mode also fails on unexpected bot failures.
 * JSON mode writes one report and directs application output to stderr when run from the terminal
 */
export async function runSimulateCommand(
    argv: readonly string[],
    environment: SimulateEnvironment = {},
): Promise<0 | 1 | "usage" | "help"> {
    const parsed = parseSimulateArguments(argv)
    if (parsed === "help") return "help"
    const json = "error" in parsed ? argv.includes("--json") : parsed.json
    const stream = environment.output ?? process.stdout
    const report = new SimulationReport()
    const scripted = !json && "script" in parsed && parsed.script !== undefined
    const transcript = new ReplayTranscript()
    let waiting: ReturnType<typeof setTimeout> | undefined
    const printError = createCliErrorWriter(environment.errorOutput ?? process.stderr, {
        env: environment.env ?? process.env,
        platform: environment.platform ?? process.platform,
    })
    const writeError = (message: string, hint?: string, line?: number) => {
        const error = report.error(message, hint, line)
        if (scripted && error.line !== null)
            transcript.write(`FAIL  ${error.message}\n${error.hint ? `      ${error.hint}\n` : ""}`)
        else if (!json)
            printError(
                error.line === null ? error.message : `${replayLocation(report.script, error.line)}: ${error.message}`,
                error.hint,
            )
    }
    // When the CLI owns stdout, keep logs from imported bots and Effect off the JSON stream.
    const redirect = json && (stream === process.stdout || environment.onReport !== undefined)
    const originalWrite = Object.getOwnPropertyDescriptor(process.stdout, "write")
    if (redirect) process.stdout.write = process.stderr.write.bind(process.stderr)
    let code: 0 | 1 | "usage" = 1
    try {
        if ("error" in parsed) {
            writeError(parsed.error)
            code = json ? 1 : "usage"
        } else if (json && !parsed.script && (environment.input ?? process.stdin).isTTY) {
            writeError("Pass --script <file> or pipe simulator commands to --json")
        } else {
            if (scripted) waiting = simulationWait(environment.errorOutput, parsed.timeoutMs)
            const output = json || scripted ? transcript : stream
            const onStep = scripted
                ? (line: number, input: string) => transcript.step(line, report.scrub(input))
                : undefined
            code = await runSession(parsed, environment, { output, report, writeError, onStep })
        }
    } catch (error) {
        writeError(`Simulation failed: ${formatErrorLine(error)}`)
    } finally {
        clearTimeout(waiting)
        if (redirect) {
            if (originalWrite) Object.defineProperty(process.stdout, "write", originalWrite)
            else Reflect.deleteProperty(process.stdout, "write")
        }
    }
    const result = report.result()
    if (!("error" in parsed) && simulationFailed(parsed, result)) code = 1
    if (json) {
        if (environment.onReport) environment.onReport(result)
        else stream.write(cliJson(result, code === 1 ? simulationError(result) : undefined))
    } else {
        displaySimulation(result, stream, printError, {
            transcript: scripted ? transcript.lines : undefined,
            errorsShown: Boolean((environment.errorOutput ?? process.stderr).isTTY),
        })
    }
    return code
}

function displaySimulation(
    result: ReturnType<SimulationReport["result"]>,
    stream: NodeJS.WritableStream & CliStreamLike,
    printError: (message: string, hint?: string) => void,
    { transcript, errorsShown }: { readonly transcript?: readonly string[] | undefined; readonly errorsShown: boolean },
) {
    const { unexpectedFailures, unconfirmedWrites, expectedFailures, steps } = result.summary
    if (transcript?.length) {
        const messages = result.steps.filter((step) => step.kind === "say")
        const answered = messages.filter((step) => step.delivered.length).length
        const planned = expectedFailures ? `, ${expectedFailures} refused on purpose` : ""
        const counts = messages.length
            ? `${countLabel(messages.length, "message")}, ${answered} answered${planned}`
            : `${countLabel(steps, "step")}${planned}`
        const theme = createCliTheme(stream)
        const text = [
            `${result.ok ? "Passed" : "Failed"}   ${counts}${result.mode === "effect" ? ", in effect mode" : ""}`,
            "",
            ...transcript,
        ].join("\n")
        stream.write(wrapCliText(theme.report(`${text}\n`, result.ok ? "pass" : "fail"), stream))
        // A terminal shows the failure under its step. Whoever reads the errors alone still needs all of it
        if (!errorsShown)
            for (const { line, message, hint } of result.errors)
                if (line !== null) printError(`${replayLocation(result.script, line)}: ${message}`, hint)
    }
    if (unexpectedFailures) printError(`Unexpected bot failures: ${unexpectedFailures}`)
    if (unconfirmedWrites) printError(`Unconfirmed writes: ${unconfirmedWrites}`)
}

function simulationError(result: ReturnType<SimulationReport["result"]>): string {
    return result.errors[0]?.message ?? result.failures.find((item) => !item.expected)?.message ?? "Simulation failed"
}

function simulationFailed(parsed: ParsedSimulateArgs, result: ReturnType<SimulationReport["result"]>) {
    return (parsed.strict && !result.ok) || ((parsed.json || parsed.script !== undefined) && result.errors.length > 0)
}

async function runSession(
    parsed: ParsedSimulateArgs,
    environment: SimulateEnvironment,
    { output, report, writeError, onStep }: Pick<SessionContext, "output" | "report" | "writeError" | "onStep">,
): Promise<0 | 1> {
    const input = environment.input ?? process.stdin
    const project = environment.project ?? process.cwd()
    const theme = createCliTheme(output, {
        env: environment.env ?? process.env,
        platform: environment.platform ?? process.platform,
    })
    const targetDir = parsed.dir === undefined ? project : resolve(project, parsed.dir)
    report.setProject(targetDir, parsed.script)
    const resolvedEntry = resolveEntryFile(
        targetDir,
        parsed.entry,
        "simulate",
        directoryFlag(parsed.dir, environment.platform),
    )
    if (typeof resolvedEntry !== "string") {
        writeError(resolvedEntry.error, resolvedEntry.hint)
        return 1
    }

    let scriptLines: readonly string[] | undefined
    if (parsed.script !== undefined) {
        const scriptPath = resolve(targetDir, parsed.script)
        if (!existsSync(scriptPath)) {
            writeError(`Script file not found: ${scriptPath}`)
            return 1
        }
        try {
            scriptLines = readFileSync(scriptPath, "utf8").split(/\r?\n/)
        } catch (error) {
            writeError(`Failed to read script file ${scriptPath}: ${formatErrorLine(error)}`)
            return 1
        }
    }

    // A script and piped commands with --json report a result, so nothing of the bot may hold them forever. A person at
    // the prompt decides with Ctrl+C
    const limitMs = scriptLines !== undefined || parsed.json ? (parsed.timeoutMs ?? defaultStepTimeoutMs) : undefined
    const startStopMs =
        limitMs === undefined
            ? undefined
            : Math.max(limitMs, environment.minimumStartStopMs ?? defaultMinimumStartStopMs)
    const starting = (async () => {
        const loaded = await loadBotModule(resolvedEntry)
        if ("error" in loaded) return loaded
        const mode = detectMode(resolvedEntry, parsed.mode, loaded.options)
        report.setBot(mode, loaded.options)
        try {
            const bot = await bootSessionBot(mode, loaded.options, parsed.debug, {
                loadedModule: loaded.module,
                report,
                entryPath: resolvedEntry,
                targetDir,
            })
            return { loaded, mode, bot }
        } catch (error) {
            return { error: `Failed to start simulated bot: ${formatErrorLine(error)}`, hint: undefined }
        }
    })()
    const started = startStopMs === undefined ? await starting : await withinLimit(starting, startStopMs, () => 0)
    if (started === "stuck") {
        writeError(
            `The bot did not start within ${formatDurationMs(startStopMs!)}`,
            "Make its imports and setup finish, or raise --timeout when they only need longer",
        )
        void starting
            .then((late) => ("bot" in late ? late.bot.shutdown() : undefined))
            .catch(() => {
                // allow-silent: The run already failed because this bot started too late
            })
        return 1
    }
    if ("error" in started) {
        writeError(started.error, started.hint)
        return 1
    }
    const { loaded, mode, bot } = started

    const interrupt = new AbortController()
    let activeReadline: ReturnType<typeof createInterface> | undefined
    const force = (signal: StopSignal) => {
        removeSignalHandlers()
        endWithSignal(signal)
    }
    const onSigint = () => {
        if (interrupt.signal.aborted) return
        interrupt.abort()
        activeReadline?.close()
    }
    let ending = false
    const removeSignalHandlers = onStopSignals(["SIGINT"], {
        // Once the session ends, only the bot's own teardown is left to interrupt
        stop: (signal) => (ending ? force(signal) : onSigint()),
        force,
    })

    using reloader = createBotReloader(resolvedEntry, undefined, targetDir)
    const context: SessionContext = {
        entryPath: resolvedEntry,
        reload: reloader.reload,
        targetDir,
        baseDir: project,
        requestedMode: parsed.mode,
        loadedModule: loaded.module,
        botOptions: loaded.options,
        botExportKind: loaded.exportKind,
        mode,
        debug: parsed.debug,
        testingImportSpecifier: environment.testingImportSpecifier,
        disconnectRecoveryTimeoutMs: environment.disconnectRecoveryTimeoutMs ?? defaultDisconnectRecoveryTimeoutMs,
        output,
        report,
        theme,
        writeError,
        onStep,
        signal: interrupt.signal,
    }
    const state: SessionState = {
        bot,
        persona: parsed.persona,
        channelId: undefined,
        stepSeq: 0,
        faultSeq: 0,
        seenFailures: 0,
        lastReplyId: undefined,
        activeFault: undefined,
        replyRefs: new Map(),
        steps: [],
        references: replayReferences(bot.requests()),
        failureCodes: [],
        failureStatuses: [],
    }

    let stuck: StuckStep | undefined
    const runLine = async (line: string, lineNumber?: number): Promise<StepOutcome> => {
        const before = state.bot.requests().length
        const stepBot = state.bot
        const step = raceAbort(executeLine(context, state, line, lineNumber), interrupt.signal)
        if (limitMs === undefined) return step
        const outcome = await withinLimit(step, limitMs, () => state.bot.clockOffsetMs())
        if (outcome !== "stuck") return outcome
        // Keep what the bot did before it got stuck. A restart has replaced or stopped the bot that the step began with
        if (state.bot === stepBot) {
            const replies = stepBot
                .requests()
                .slice(before)
                .flatMap((request) => request.sentMessage ?? [])
            recordDelivery(context, state, { stepVar: "stuck", replies, before })
            printReplies(context, replies)
        }
        collectNewFailures(context, state)
        stuck = report.stuck(limitMs, state.bot.pendingWork())
        // The abandoned step stays silent when stopping the bot ends it
        interrupt.abort()
        return outcome
    }

    try {
        if (!scriptLines) {
            output.write(
                `Talking to ${report.displayFile(resolvedEntry)} as ${state.persona} in ${report.scrub(bot.world.guild.name)} (${mode} mode)\n`,
            )
            output.write("Send a message or type :help. Use :quit or Ctrl+C to stop\n")
        }
        updateSessionWorld(context, state)
        collectPermissionViolations(context, bot.world)
        if (scriptLines !== undefined) {
            for (const [index, rawLine] of scriptLines.entries()) {
                if (interrupt.signal.aborted) break
                const line = rawLine.trim()
                if (line === "" || line.startsWith("#")) continue
                onStep?.(index + 1, line)
                if ((await runLine(line, index + 1)) !== "continue") break
            }
        } else {
            await runInteractiveLoop(context, state, input, {
                runLine,
                onReadline: (rl) => {
                    activeReadline = rl
                },
                onInterrupt: onSigint,
            })
        }
        if (interrupt.signal.aborted && !stuck && (parsed.strict || parsed.json)) writeError("Simulation interrupted")
        if (stuck && parsed.exportFile !== undefined)
            output.write(`Did not write ${parsed.exportFile}, because the run ended before its last step\n`)
        if (!interrupt.signal.aborted) collectNewFailures(context, state)
        if (!interrupt.signal.aborted && parsed.exportFile !== undefined) {
            if (!writeExportOutput(context, state, parsed.exportFile)) return 1
        }
        return 0
    } finally {
        ending = true
        activeReadline?.close()
        if (state.activeFault !== undefined) {
            state.activeFault.route.remove()
            state.activeFault = undefined
        }
        try {
            const stopping = state.bot.shutdown()
            const waitMs = stuck ? stopGraceMs : startStopMs
            if (waitMs === undefined || (await settlesWithin(stopping, waitMs))) await stopping
            else if (!stuck)
                writeError(
                    `The bot did not stop within ${formatDurationMs(waitMs)}`,
                    "Make its teardown finish, or raise --timeout when it only needs longer",
                )
        } finally {
            removeSignalHandlers()
            if (stuck) reportStuckStep(context, stuck)
        }
        collectPermissionViolations(context, state.bot.world)
    }
}
