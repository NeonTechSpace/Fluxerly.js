/**
 * Runs `fluxerly simulate [entry]`: Boots a local Fluxerly bot offline against a seeded TestWorld, provides an
 * interactive or scripted REPL for talking as personas, reacting, emitting dispatches and injecting faults, and
 * exports recorded sessions as standalone runnable node:test files
 */
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import * as nodeModule from "node:module"
import { dirname, resolve } from "node:path"
import { Writable } from "node:stream"
import { createInterface } from "node:readline/promises"
import { clearTimeout, setTimeout } from "node:timers"
import { pathToFileURL } from "node:url"
import type { ClientCounters, LogRecord } from "#sdk/logging"
import { describeError } from "#sdk/error-tools"
import { isHelpFlag, readOptionValue, splitOption } from "./cli-args.js"
import { createCliErrorWriter, createCliTheme, type CliStreamLike, type CliTheme } from "./cli-theme.js"
import { SimulationReport } from "./simulate-report.js"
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
import { isTestPersonaName, isTestWorld, testPersonaNames, testWorldOptionKeys } from "./testing/world.js"
import {
    generateSimulateTest,
    inferSimulateExportSyntax,
    relativeBotImportPath,
    recordedRequests,
    type SimulateBotExportKind,
    type SimulateFixtures,
    type SimulateMode,
    type SimulateReactionTargetRecord,
    type SimulateRecordedStep,
} from "./simulate-export.js"

/** Injectable streams, paths and environment values for `runSimulateCommand` */
export interface SimulateEnvironment {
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
}

const defaultDisconnectRecoveryTimeoutMs = 15_000
const defaultFaultMatcher = "POST /channels/:id/messages"
/** Maximum single clock jump allowed in `fluxerly simulate` and `fluxerly dev` (24 hours) */
export const maxClockJumpMs = 24 * 60 * 60 * 1_000
/** Long fake gateway heartbeat interval used in simulate and dev so large clock jumps stay responsive */
const simulatedHeartbeatIntervalMs = 24 * 60 * 60 * 1_000
const supportedHttpMethods = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"])

export type SimulateModeOption = "auto" | SimulateMode

interface ParsedSimulateArgs {
    readonly entry?: string
    readonly dir?: string
    readonly mode: SimulateModeOption
    readonly persona: TestPersonaName
    readonly script?: string
    readonly exportFile?: string
    readonly strict: boolean
    readonly json: boolean
    readonly debug: boolean
}

const entryCandidates: readonly string[] = [
    "bot.ts",
    "bot.js",
    "bot.mjs",
    "src/bot.ts",
    "src/bot.js",
    "src/bot.mjs",
    "index.ts",
    "index.js",
    "src/index.ts",
    "src/index.js",
]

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
    readonly mode: SimulateMode
    readonly clockMode: "manual" | "offset"
    readonly world: TestWorld
    readonly rest: SimulateRestControls
    readonly fixtures: SimulateFixtures
    say(content: string, persona: TestPersonaName): Promise<readonly WireMessage[]>
    react(
        target: string,
        emoji: string,
        options: { readonly action: "add" | "remove"; readonly persona: TestPersonaName },
    ): Promise<readonly WireMessage[]>
    emit(type: string, payload: unknown): Promise<readonly WireMessage[]>
    advance(ms: number): Promise<readonly WireMessage[]>
    clockOffsetMs(): number
    disconnect(): Promise<void>
    idle(): Promise<void>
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
    bot: SimulateBotAdapter
    persona: TestPersonaName
    stepSeq: number
    faultSeq: number
    seenFailures: number
    lastReplyId: string | undefined
    activeFault: ActiveFault | undefined
    readonly replyRefs: Map<string, { readonly stepVar: string; readonly index: number }>
    readonly steps: SimulateRecordedStep[]
    readonly failureCodes: string[]
    readonly failureStatuses: (number | null)[]
}

interface SessionContext {
    readonly report: SimulationReport
    readonly entryPath: string
    readonly reload: () => ReturnType<typeof loadBotModule>
    readonly targetDir: string
    readonly requestedMode: SimulateModeOption
    loadedModule: Record<string, unknown>
    botOptions: Readonly<Record<string, unknown>>
    botExportKind: SimulateBotExportKind
    mode: SimulateMode
    readonly debug: boolean
    readonly testingImportSpecifier: string | undefined
    readonly disconnectRecoveryTimeoutMs: number
    readonly output: NodeJS.WritableStream & CliStreamLike
    readonly theme: CliTheme
    readonly writeError: (message: string, hint?: string) => void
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

function parseSimulateArguments(args: readonly string[]): ParsedSimulateArgs | "help" | { readonly error: string } {
    let entry: string | undefined
    let dir: string | undefined
    let mode: SimulateModeOption | undefined
    let persona: TestPersonaName | undefined
    let script: string | undefined
    let exportFile: string | undefined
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

    return {
        ...(entry === undefined ? {} : { entry }),
        ...(dir === undefined ? {} : { dir }),
        mode: mode ?? "auto",
        persona: persona ?? "owner",
        ...(script === undefined ? {} : { script }),
        ...(exportFile === undefined ? {} : { exportFile }),
        debug: switches.has("--debug"),
        strict: switches.has("--strict"),
        json: switches.has("--json"),
    }
}

export function resolveEntryFile(
    targetDir: string,
    explicitEntry: string | undefined,
    commandName: "simulate" | "dev" = "simulate",
): string | { readonly error: string; readonly hint: string } {
    if (explicitEntry !== undefined) {
        const resolved = resolve(targetDir, explicitEntry)
        if (!existsSync(resolved))
            return {
                error: `Bot entry file not found: ${resolved}`,
                hint: "Pass a valid JavaScript or TypeScript bot file path, or omit [entry] to auto-detect",
            }
        return resolved
    }
    for (const candidate of entryCandidates) {
        const full = resolve(targetDir, candidate)
        if (existsSync(full)) return full
    }
    const manifestPath = resolve(targetDir, "package.json")
    if (existsSync(manifestPath)) {
        try {
            const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as { main?: unknown }
            if (typeof parsed.main === "string" && parsed.main.trim() !== "") {
                const mainPath = resolve(targetDir, parsed.main)
                if (existsSync(mainPath)) return mainPath
            }
        } catch {
            // allow-silent: Malformed package.json falls through to the missing-entry error below
        }
    }
    return {
        error: `Could not find a bot entry file in ${targetDir}`,
        hint: `Expected bot.ts, bot.js, src/bot.ts or src/bot.js, or pass an explicit path with fluxerly ${commandName} <entry>`,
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
export function createBotReloader(entryPath: string) {
    const session = `${randomUUID()}-`
    let generation = 0
    let hooks: nodeModule.ModuleHooks | undefined
    const resolveHelper: nodeModule.ResolveHookSync = (specifier, context, next) => {
        const result = next(specifier, context)
        // Only propagate the tag from this session's modules to local files. Packages retain their identity.
        if (
            !context.parentURL?.includes(session) ||
            !/^(?:\.\.?\/|#)/.test(specifier) ||
            !result.url.startsWith("file:")
        )
            return result
        const tag = new URL(context.parentURL).searchParams.get("fluxerlyReload")
        if (!tag?.startsWith(session)) return result
        const url = new URL(result.url)
        if (url.pathname.includes("/node_modules/")) return result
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
export async function loadBotModule(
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

async function resolveSimulationSetup(
    options: SessionBootOptions,
    createTestWorld: (options?: TestWorldOptions) => TestWorld,
): Promise<ResolvedSimulationSetup> {
    const { loadedModule, preserved } = options
    const configure = loadedModule?.configureSimulate
    const hasConfigure = typeof configure === "function"
    const resolveWorld = (candidate: unknown, explicit: boolean) => {
        if (isTestWorld(candidate)) return { world: candidate, kind: "world" } as const
        if (!isPlainRecord(candidate)) return undefined
        if (!explicit && !Object.keys(candidate).some((key) => testWorldOptionKeys.includes(key))) return undefined
        return { world: createTestWorld(candidate as TestWorldOptions), kind: "options" } as const
    }

    // A preserved world still needs its original seed when a standalone test starts from scratch.
    let seed = preserved?.fixtures.seed
    let replacement = preserved?.fixtures.replacement
    let world = preserved?.world
    if (world === undefined) {
        const { source, candidate } = await simulationSeed(options, createTestWorld)
        const initial = resolveWorld(candidate, hasConfigure || source !== "bot")
        if (initial || source === "factory") {
            seed = { source, kind: initial?.kind ?? "default" }
        }
        world = initial?.world ?? createTestWorld()
    }

    let configuredBot: ResolvedSimulationSetup["configuredBot"]
    let afterBoot: ResolvedSimulationSetup["afterBoot"]
    if (hasConfigure) {
        const configured: unknown = await configure({ world, createTestWorld, preserved: preserved !== undefined })
        if (!preserved && isPlainRecord(configured)) {
            const nested = !isTestWorld(configured) && configured.world !== undefined
            const next = resolveWorld(nested ? configured.world : configured, nested)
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

    const fixtures = {
        ...(seed && { seed }),
        configure: hasConfigure,
        ...(replacement && { replacement }),
        bot: configuredBot !== undefined,
        rest: afterBoot !== undefined,
    }
    return { world, fixtures, ...(configuredBot && { configuredBot }), ...(afterBoot && { afterBoot }) }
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

// Capture accepted sends before a later edit or deletion changes the message store. Each bot owns its
// installation, even when a reload shares the same frozen world and its live getters with the previous bot.
function trackWorldReplies(world: TestWorld) {
    let active: WireMessage[] | undefined
    const install: TestWorld["install"] = (rest, options) =>
        world.install(rest, {
            ...options,
            onHandled(event) {
                if (event.sentMessage) active?.push(event.sentMessage)
                options?.onHandled?.(event)
            },
        })
    return {
        world: Object.create(world, { install: { value: install } }) as TestWorld,
        async collect(action: () => Promise<unknown>): Promise<readonly WireMessage[]> {
            const replies: WireMessage[] = []
            active = replies
            try {
                await action()
                return replies
            } finally {
                active = undefined
            }
        },
    }
}

interface SessionBootOptions {
    readonly report?: SimulationReport
    readonly botOptions: Readonly<Record<string, unknown>>
    readonly loadedModule?: Record<string, unknown>
    readonly preserved?: Pick<SimulateBotAdapter, "world" | "fixtures">
    readonly debug: boolean
}

async function bootDefaultBot(options: SessionBootOptions): Promise<SimulateBotAdapter> {
    const { createTestBot, createTestWorld } = await import("../testing.js")
    const setup = await resolveSimulationSetup(options, createTestWorld)
    const { world } = setup
    const deliveries = trackWorldReplies(world)
    const sanitized = sanitizeBotOptions({
        raw: setup.configuredBot ?? options.botOptions,
        world: deliveries.world,
        debug: options.debug,
        mode: "default",
        clock: "manual",
    })
    options.report?.track(sanitized)
    const bot = createTestBot(sanitized as never)
    let clockOffset = 0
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
            const stepMs = Math.max(1, (diag.rateLimitHold?.waitMs ?? 1_500) + 10)
            await bot.advance(stepMs)
            clockOffset += stepMs
        }
    }

    return {
        mode: "default",
        clockMode: "manual",
        world,
        rest: bot.rest,
        fixtures: setup.fixtures,
        say: async (content, persona) => {
            const before = bot.counters()
            const { replies } = await bot.turn(content, { persona })
            const extra = await deliveries.collect(() => drainRestBackoffs(before))
            return [...replies, ...extra]
        },
        react: (target, emoji, reactOptions) =>
            deliveries.collect(async () => {
                const before = bot.counters()
                await bot.react(target, emoji, reactOptions)
                await drainRestBackoffs(before)
            }),
        emit: (type, payload) =>
            deliveries.collect(async () => {
                const before = bot.counters()
                bot.emit(type, payload)
                // Settle until only the manual clock can make progress. idle() would wait for the retry itself.
                await bot.advance(0)
                await drainRestBackoffs(before)
            }),
        advance: (ms) =>
            deliveries.collect(async () => {
                await bot.advance(ms)
                clockOffset += ms
            }),
        clockOffsetMs: () => clockOffset,
        disconnect: async () => bot.disconnect({ code: 4000 }),
        idle: () => bot.idle(),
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

interface EffectSleepEntry {
    readonly deadlineMonoMs: number
    readonly wake: () => void
    timer: ReturnType<typeof setTimeout> | undefined
}

/**
 * Hybrid Effect Clock combining natural wall/monotonic time (for real-time 429 retries and gateway reconnects) with
 * instant forward jumps via advance() for testing cooldowns, schedules and timeouts
 */
function createSimulatedEffectClock(
    Effect: typeof import("effect/Effect"),
    Duration: typeof import("effect/Duration"),
): {
    readonly clock: import("effect/Clock").Clock
    readonly advance: (ms: number, settle: () => Promise<void>) => Promise<void>
    readonly offsetMs: () => number
    readonly dispose: () => void
} {
    const baseNanos = process.hrtime.bigint()
    let offset = 0
    const sleeps = new Set<EffectSleepEntry>()
    const maxTimerDelay = 2_147_483_647

    const realMonoMs = (): number => Number(process.hrtime.bigint() - baseNanos) / 1_000_000
    const monoMs = (): number => realMonoMs() + offset
    const monoNanos = (): bigint => process.hrtime.bigint() - baseNanos + BigInt(offset) * 1_000_000n
    const wallMs = (): number => Date.now() + offset

    const armTimer = (entry: EffectSleepEntry): void => {
        if (entry.timer !== undefined) {
            clearTimeout(entry.timer)
            entry.timer = undefined
        }
        const remaining = entry.deadlineMonoMs - monoMs()
        if (remaining <= 0) {
            sleeps.delete(entry)
            entry.wake()
            return
        }
        const delay = Math.min(Math.ceil(remaining), maxTimerDelay)
        entry.timer = setTimeout(() => {
            entry.timer = undefined
            if (!sleeps.has(entry)) return
            if (monoMs() >= entry.deadlineMonoMs) {
                sleeps.delete(entry)
                entry.wake()
            } else {
                armTimer(entry)
            }
        }, delay)
    }

    const clock: import("effect/Clock").Clock = {
        currentTimeMillisUnsafe: () => wallMs(),
        currentTimeMillis: Effect.sync(() => wallMs()),
        currentTimeNanosUnsafe: () => BigInt(wallMs()) * 1_000_000n,
        currentTimeNanos: Effect.sync(() => BigInt(wallMs()) * 1_000_000n),
        monotonicTimeNanosUnsafe: () => monoNanos(),
        monotonicTimeNanos: Effect.sync(() => monoNanos()),
        sleep: (duration) =>
            Effect.callback<void>((resume) => {
                const delay = Duration.toMillis(duration)
                if (!(delay > 0)) {
                    resume(Effect.void)
                    return
                }
                const entry: EffectSleepEntry = {
                    deadlineMonoMs: monoMs() + delay,
                    wake: () => resume(Effect.void),
                    timer: undefined,
                }
                sleeps.add(entry)
                armTimer(entry)
                return Effect.sync(() => {
                    if (entry.timer !== undefined) clearTimeout(entry.timer)
                    sleeps.delete(entry)
                })
            }),
    }

    const advance = async (ms: number, settle: () => Promise<void>): Promise<void> => {
        const targetOffset = offset + Math.trunc(ms)
        await settle()
        for (;;) {
            const currentReal = realMonoMs()
            const targetMono = currentReal + targetOffset
            let earliest: EffectSleepEntry | undefined
            for (const entry of sleeps) {
                if (
                    Number.isFinite(entry.deadlineMonoMs) &&
                    entry.deadlineMonoMs <= targetMono &&
                    (earliest === undefined || entry.deadlineMonoMs < earliest.deadlineMonoMs)
                ) {
                    earliest = entry
                }
            }
            if (earliest === undefined) break
            const neededOffset = Math.ceil(earliest.deadlineMonoMs - currentReal)
            if (neededOffset > offset) offset = Math.min(targetOffset, neededOffset)
            const nowMono = monoMs()
            const due = Array.from(sleeps).filter((entry) => entry.deadlineMonoMs <= nowMono + 1)
            due.sort((left, right) => left.deadlineMonoMs - right.deadlineMonoMs)
            for (const entry of due) {
                if (entry.timer !== undefined) clearTimeout(entry.timer)
                sleeps.delete(entry)
                entry.wake()
            }
            await settle()
        }
        offset = targetOffset
        for (const entry of Array.from(sleeps)) armTimer(entry)
        await settle()
    }

    const dispose = (): void => {
        for (const entry of sleeps) {
            if (entry.timer !== undefined) clearTimeout(entry.timer)
        }
        sleeps.clear()
    }

    return { clock, advance, offsetMs: () => offset, dispose }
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
    const deliveries = trackWorldReplies(world)
    const sanitized = sanitizeBotOptions({
        raw: setup.configuredBot ?? options.botOptions,
        world: deliveries.world,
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
            mode: "effect",
            clockMode: "offset",
            world,
            rest: bot.rest,
            fixtures: setup.fixtures,
            say: async (content, persona) => (await runEffect(bot.turn(content, { persona }))).replies,
            react: (target, emoji, reactOptions) =>
                deliveries.collect(() => runEffect(bot.react(target, emoji, reactOptions))),
            emit: (type, payload) =>
                deliveries.collect(async () => {
                    await runEffect(bot.emit(type, payload))
                    await runEffect(bot.idle())
                }),
            advance: (ms) => deliveries.collect(() => simClock.advance(ms, () => runEffect(bot.idle()))),
            clockOffsetMs: () => Math.round(simClock.offsetMs()),
            disconnect: () => runEffect(bot.disconnect({ code: 4000 })),
            idle: () => runEffect(bot.idle()),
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
        const idTag = theme.capabilities.color === "none" ? `[${reply.id}]` : theme.muted(`[${reply.id}]`)
        output.write(`${botName} ${idTag}: ${summarizeReply(reply)}\n`)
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
        const expected = context.report.failure(record)
        const line = `${expected ? "[expected] " : ""}[failure] ${record.code}: ${record.message}`
        context.output.write(`${plain ? line : context.theme.error(line)}\n`)
        for (const detail of formatLogDetails(record)) {
            const indented = `  ${detail}`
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
    const { attempts, roleRequests } = recordedRequests(state.bot.requests().slice(before))
    context.report.delivery(attempts, replies, roleRequests)
    if (attempts !== replies.length)
        context.output.write(`Message sends: ${attempts} attempted, ${replies.length} delivered\n`)
    for (const change of roleRequests) context.output.write(`Role request: ${change}\n`)
    for (let index = 0; index < replies.length; index++) {
        const reply = replies[index]!
        state.replyRefs.set(reply.id, { stepVar, index })
        state.lastReplyId = reply.id
    }
    return { attempts, roleRequests, replies: replies.map((reply) => reply.content) }
}

function helpLines(): readonly string[] {
    return [
        "Commands:",
        "  <message>                                   Send a message as the active persona",
        "  :help                                       Show available simulator commands",
        "  :persona [owner|moderator|member|dm]        Show or switch the active persona (alias: :as)",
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
        context.output.write(`Active persona: ${state.persona}\n`)
        for (const name of testPersonaNames) {
            const p = state.bot.world.personas[name]
            const marker = name === state.persona ? "*" : " "
            const scope = p.guildId === undefined ? `dm:${p.channelId}` : `channel:${p.channelId}`
            context.output.write(`  ${marker} ${name} (@${p.user.username}, ${scope})\n`)
        }
        return
    }
    if (!isTestPersonaName(target)) {
        context.writeError(`Unknown persona "${target}"`, "Supported personas are owner, moderator, member and dm")
        return
    }
    state.persona = target
    context.output.write(`Switched persona to ${target}\n`)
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
        context.output.write(`Injected HTTP ${spec.status} on ${request.method} ${request.path}\n`)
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
        context.output.write("Armed one-shot HTTP 429 fault (Retry-After: 0.35s) on the next message send\n")
    } else if (spec.isDefaultRoute && spec.status === 403) {
        context.output.write("Armed one-shot HTTP 403 MISSING_PERMISSIONS fault on the next message send\n")
    } else {
        const retryNote = spec.status === 429 ? " (Retry-After: 0.35s)" : ""
        context.output.write(`Armed one-shot HTTP ${spec.status} fault${retryNote} on ${spec.matcher}\n`)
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
        state.activeFault.route.remove()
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
    if (fresh) {
        state.replyRefs.clear()
        state.lastReplyId = undefined
    }
    await previousBot.shutdown().catch((error: unknown) => {
        context.writeError(`Failed to stop the previous bot: ${formatErrorLine(error)}`)
    })
    context.output.write(
        `Reloaded ${context.entryPath} (${nextMode} mode, ${fresh ? "fresh world" : "world preserved"})\n`,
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
        context.output.write(`  ${request.method} ${request.path} (${tag})\n`)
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
        context.output.write(`  [${record.level}] ${record.code}: ${record.message}\n`)
        for (const detail of formatLogDetails(record)) {
            const indented = `    ${detail}`
            context.output.write(`${plain ? indented : context.theme.muted(indented)}\n`)
        }
    }
}

function handleWorldCommand(context: SessionContext, state: SessionState): void {
    const { world } = state.bot
    context.output.write(`Guild: ${world.guild.name} (${world.guild.id})\n`)
    context.output.write(`Bot: @${world.botUser.username} (${world.botUser.id})\n`)
    context.output.write(
        `Channels: ${[...world.channels.values()].map((channel) => `#${channel.name} (${channel.id})`).join(", ")}, DM (${world.dmChannel.id})\n`,
    )
    context.output.write(`Roles: ${[...world.roles.values()].map((role) => role.name).join(", ")}\n`)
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
        steps: state.steps,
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
        writeFileSync(resolvedOutput, source, { flag: "wx" })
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
    context.output.write(`Exported test file to ${resolvedOutput}\n`)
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
    state.stepSeq = 0
    state.faultSeq = 0
    state.seenFailures = 0
    state.lastReplyId = undefined
    state.replyRefs.clear()
    state.steps.length = 0
    state.failureCodes.length = 0
    state.failureStatuses.length = 0
    context.output.write("Reset world, bot state and recorded session steps\n")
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
    context.report.begin(line, state.persona, lineNumber)
    try {
        return await runStep(context, state, line)
    } catch (error) {
        if (!context.signal.aborted) context.writeError(`Simulator step failed: ${formatErrorLine(error)}`)
        return "continue"
    } finally {
        if (!context.signal.aborted) collectNewFailures(context, state)
        context.report.end()
    }
}

async function runStep(context: SessionContext, state: SessionState, line: string): Promise<"continue" | "quit"> {
    if (!line.startsWith(":")) {
        const stepVar = `step${++state.stepSeq}`
        try {
            const before = state.bot.requests().length
            const replies = await state.bot.say(line, state.persona)
            if (context.signal.aborted) return "quit"
            const delivery = recordDelivery(context, state, { stepVar, replies, before })
            state.steps.push({ kind: "say", stepVar, persona: state.persona, content: line, ...delivery })
            if (replies.length === 0 && delivery.attempts === 0) context.output.write("(no reply)\n")
            else printReplies(context, replies)
        } catch (error) {
            state.stepSeq--
            if (context.signal.aborted) return "quit"
            context.writeError(`Message failed: ${formatErrorLine(error)}`)
        }
        return "continue"
    }

    const space = line.search(/\s/)
    const command = (space < 0 ? line : line.slice(0, space)).toLowerCase()
    const restText = space < 0 ? "" : line.slice(space + 1)

    if (restText.trim() !== "" && [":quit", ":exit", ":help", ":world", ":reset"].includes(command)) {
        context.writeError(`Usage: ${command}`)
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

async function runInteractiveLoop(
    context: SessionContext,
    state: SessionState,
    input: NodeJS.ReadableStream & { readonly isTTY?: boolean },
    onReadline: (rl: ReturnType<typeof createInterface> | undefined) => void,
): Promise<void> {
    const interactive = input.isTTY === true && context.output.isTTY === true
    const rl = createInterface({
        input,
        ...(interactive ? { output: context.output } : {}),
        terminal: interactive,
    })
    onReadline(rl)
    try {
        if (!interactive) {
            for await (const line of rl) {
                if (context.signal.aborted) break
                const outcome = await raceAbort(executeLine(context, state, line), context.signal)
                if (outcome === "quit" || outcome === "aborted") break
            }
            return
        }
        let closed = false
        rl.once("close", () => {
            closed = true
        })
        while (!closed && !context.signal.aborted) {
            const promptText =
                context.theme.capabilities.color === "none"
                    ? `fluxerly [${state.persona}]> `
                    : `${context.theme.cyan("fluxerly")} ${context.theme.muted(`[${state.persona}]`)}> `
            let answer: string
            try {
                answer = await rl.question(promptText)
            } catch {
                // allow-silent: Closing stdin or Ctrl+C rejects pending question and ends the REPL cleanly
                break
            }
            const outcome = await raceAbort(executeLine(context, state, answer), context.signal)
            if (outcome === "quit" || outcome === "aborted") break
        }
    } finally {
        onReadline(undefined)
        rl.close()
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
    const printError = createCliErrorWriter(environment.errorOutput ?? process.stderr, {
        env: environment.env ?? process.env,
        platform: environment.platform ?? process.platform,
    })
    const writeError = (message: string, hint?: string) => {
        const error = report.error(message, hint)
        if (!json) printError(error.line === null ? error.message : `Line ${error.line}: ${error.message}`, error.hint)
    }
    // When the CLI owns stdout, keep logs from imported bots and Effect off the JSON stream.
    const redirect = json && stream === process.stdout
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
            const output = json
                ? new Writable({
                      write(_chunk, _encoding, done) {
                          done()
                      },
                  })
                : stream
            code = await runSession(parsed, environment, { output, report, writeError })
        }
    } catch (error) {
        writeError(`Simulation failed: ${formatErrorLine(error)}`)
    } finally {
        if (redirect) {
            if (originalWrite) Object.defineProperty(process.stdout, "write", originalWrite)
            else Reflect.deleteProperty(process.stdout, "write")
        }
    }
    const result = report.result()
    if (!json && result.summary.unexpectedFailures > 0)
        printError(`Unexpected bot failures: ${result.summary.unexpectedFailures}`)
    if (json) stream.write(`${JSON.stringify(result)}\n`)
    if (
        !("error" in parsed) &&
        ((parsed.strict && !result.ok) || ((parsed.json || parsed.script !== undefined) && result.errors.length > 0))
    )
        return 1
    return code
}

async function runSession(
    parsed: ParsedSimulateArgs,
    environment: SimulateEnvironment,
    { output, report, writeError }: Pick<SessionContext, "output" | "report" | "writeError">,
): Promise<0 | 1> {
    const input = environment.input ?? process.stdin
    const project = environment.project ?? process.cwd()
    const theme = createCliTheme(output, {
        env: environment.env ?? process.env,
        platform: environment.platform ?? process.platform,
    })
    const targetDir = parsed.dir === undefined ? project : resolve(project, parsed.dir)
    const resolvedEntry = resolveEntryFile(targetDir, parsed.entry)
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

    const loaded = await loadBotModule(resolvedEntry)
    if ("error" in loaded) {
        writeError(loaded.error, loaded.hint)
        return 1
    }

    const mode = detectMode(resolvedEntry, parsed.mode, loaded.options)
    report.setBot(mode, loaded.options)
    let bot: SimulateBotAdapter
    try {
        bot = await bootSessionBot(mode, loaded.options, parsed.debug, { loadedModule: loaded.module, report })
    } catch (error) {
        writeError(`Failed to start simulated bot: ${formatErrorLine(error)}`)
        return 1
    }

    const interrupt = new AbortController()
    let activeReadline: ReturnType<typeof createInterface> | undefined
    const onSigint = () => {
        if (interrupt.signal.aborted) return
        interrupt.abort()
        activeReadline?.close()
    }
    process.on("SIGINT", onSigint)

    using reloader = createBotReloader(resolvedEntry)
    const context: SessionContext = {
        entryPath: resolvedEntry,
        reload: reloader.reload,
        targetDir,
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
        signal: interrupt.signal,
    }
    const state: SessionState = {
        bot,
        persona: parsed.persona,
        stepSeq: 0,
        faultSeq: 0,
        seenFailures: 0,
        lastReplyId: undefined,
        activeFault: undefined,
        replyRefs: new Map(),
        steps: [],
        failureCodes: [],
        failureStatuses: [],
    }

    try {
        output.write(
            `Simulating ${resolvedEntry} (${mode} mode, persona: ${state.persona}, guild: ${bot.world.guild.name})\n`,
        )
        output.write("Type a message to send it, or :help for simulator commands\n")
        if (scriptLines !== undefined) {
            for (const [index, rawLine] of scriptLines.entries()) {
                if (interrupt.signal.aborted) break
                const line = rawLine.trim()
                if (line === "" || line.startsWith("#")) continue
                const outcome = await raceAbort(executeLine(context, state, line, index + 1), interrupt.signal)
                if (outcome === "quit" || outcome === "aborted") break
            }
        } else {
            await runInteractiveLoop(context, state, input, (rl) => {
                activeReadline = rl
            })
        }
        if (interrupt.signal.aborted && (parsed.strict || parsed.json)) writeError("Simulation interrupted")
        if (!interrupt.signal.aborted) collectNewFailures(context, state)
        if (!interrupt.signal.aborted && parsed.exportFile !== undefined) {
            if (!writeExportOutput(context, state, parsed.exportFile)) return 1
        }
        return 0
    } finally {
        process.off("SIGINT", onSigint)
        activeReadline?.close()
        if (state.activeFault !== undefined) {
            state.activeFault.route.remove()
            state.activeFault = undefined
        }
        await state.bot.shutdown()
    }
}
