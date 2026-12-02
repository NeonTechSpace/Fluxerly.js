/**
 * Runs `fluxerly simulate [entry]`: Boots a local Fluxerly bot offline against a seeded TestWorld, provides an
 * interactive or scripted REPL for talking as personas, reacting, emitting dispatches and injecting faults, and
 * exports recorded sessions as standalone runnable node:test files
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { createInterface } from "node:readline/promises"
import { pathToFileURL } from "node:url"
import type { ClientCounters, LogRecord } from "#sdk/logging"
import { describeError } from "#sdk/error-tools"
import { isHelpFlag, readOptionValue, splitOption } from "./cli-args.js"
import { createCliErrorWriter, createCliTheme, type CliStreamLike, type CliTheme } from "./cli-theme.js"
import type { WireMessage } from "./testing/fixtures.js"
import type {
    TestPersonaName,
    TestRequest,
    TestRequestMatcher,
    TestResponder,
    TestResponse,
    TestWorld,
} from "./testing/types.js"
import { isTestPersonaName, testPersonaNames } from "./testing/world.js"
import {
    generateSimulateTest,
    relativeBotImportPath,
    type SimulateBotExportKind,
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

type ModeOption = "auto" | SimulateMode

interface ParsedSimulateArgs {
    readonly entry?: string
    readonly dir?: string
    readonly mode: ModeOption
    readonly persona: TestPersonaName
    readonly script?: string
    readonly exportFile?: string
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

interface SimulateRestControls {
    respondOnce(
        matcher: TestRequestMatcher,
        response: TestResponse | TestResponder,
    ): { requests(): readonly TestRequest[]; remove(): void }
}

interface SimulateBotAdapter {
    readonly mode: SimulateMode
    readonly world: TestWorld
    readonly rest: SimulateRestControls
    say(content: string, persona: TestPersonaName): Promise<readonly WireMessage[]>
    react(
        target: string,
        emoji: string,
        options: { readonly action: "add" | "remove"; readonly persona: TestPersonaName },
    ): Promise<readonly WireMessage[]>
    emit(type: string, payload: unknown): Promise<void>
    disconnect(): Promise<void>
    idle(): Promise<void>
    requests(): readonly TestRequest[]
    logs(): readonly LogRecord[]
    failures(): readonly LogRecord[]
    counters(): ClientCounters
    state(): string
    shutdown(): Promise<void>
}

interface ActiveFault {
    readonly fault: "429" | "403"
    readonly route: { requests(): readonly TestRequest[]; remove(): void }
    readonly routeVar: string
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
}

interface SessionContext {
    readonly entryPath: string
    readonly targetDir: string
    readonly botOptions: Readonly<Record<string, unknown>>
    readonly botExportKind: SimulateBotExportKind
    readonly mode: SimulateMode
    readonly debug: boolean
    readonly testingImportSpecifier: string | undefined
    readonly disconnectRecoveryTimeoutMs: number
    readonly output: NodeJS.WritableStream & CliStreamLike
    readonly errorOutput: NodeJS.WritableStream & CliStreamLike
    readonly theme: CliTheme
    readonly writeError: (message: string, hint?: string) => void
    readonly signal: AbortSignal
}

function parseModeOption(value: string): ModeOption | undefined {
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
    let mode: ModeOption | undefined
    let persona: TestPersonaName | undefined
    let script: string | undefined
    let exportFile: string | undefined
    let debug = false

    for (let index = 0; index < args.length; index++) {
        const arg = args[index] ?? ""
        if (isHelpFlag(arg)) return "help"
        const { flag, inlineValue } = splitOption(arg)
        if (flag === "--debug") {
            if (inlineValue !== undefined) return { error: "The --debug option does not take a value" }
            if (debug) return { error: "The --debug option was passed more than once" }
            debug = true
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
        debug,
    }
}

function resolveEntryFile(
    targetDir: string,
    explicitEntry: string | undefined,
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
        hint: "Expected bot.ts, bot.js, src/bot.ts or src/bot.js, or pass an explicit path with fluxerly simulate <entry>",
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

function detectMode(
    entryPath: string,
    requested: ModeOption,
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

function sanitizeBotOptions(
    raw: Readonly<Record<string, unknown>>,
    world: TestWorld,
    debug: boolean,
): Record<string, unknown> {
    const sanitized: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(raw)) {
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
    sanitized.world = world
    return sanitized
}

async function bootDefaultBot(
    botOptions: Readonly<Record<string, unknown>>,
    debug: boolean,
): Promise<SimulateBotAdapter> {
    const { createTestBot, createTestWorld } = await import("../testing.js")
    const world = createTestWorld()
    const options = sanitizeBotOptions(botOptions, world, debug)
    const bot = createTestBot(options as never)
    try {
        await bot.ready()
    } catch (error) {
        await bot.shutdown().catch(() => {
            // allow-silent: The original startup failure is rethrown to the caller
        })
        throw error
    }
    return {
        mode: "default",
        world,
        rest: bot.rest,
        say: (content, persona) => bot.say(content, { persona }),
        react: (target, emoji, reactOptions) => bot.react(target, emoji, reactOptions),
        emit: async (type, payload) => bot.emit(type, payload),
        disconnect: async () => bot.disconnect({ code: 4000 }),
        idle: () => bot.idle(),
        requests: () => bot.requests(),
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

async function bootEffectBot(
    botOptions: Readonly<Record<string, unknown>>,
    debug: boolean,
): Promise<SimulateBotAdapter> {
    let Effect: typeof import("effect/Effect")
    let Scope: typeof import("effect/Scope")
    let Exit: typeof import("effect/Exit")
    let Cause: typeof import("effect/Cause")
    try {
        ;[Effect, Scope, Exit, Cause] = await Promise.all([
            import("effect/Effect"),
            import("effect/Scope"),
            import("effect/Exit"),
            import("effect/Cause"),
        ])
    } catch (cause) {
        throw new Error(
            "Effect mode requires the effect package to be installed. Install effect or pass --mode default",
            { cause },
        )
    }
    const { createTestBot, createTestWorld } = await import("../effect-testing.js")
    const runEffect = async <A>(effect: import("effect/Effect").Effect<A, unknown>): Promise<A> => {
        const exit = await Effect.runPromiseExit(effect)
        if (Exit.isSuccess(exit)) return exit.value
        throw Cause.squash(exit.cause)
    }
    const world = createTestWorld()
    const options = sanitizeBotOptions(botOptions, world, debug)
    const scope = Scope.makeUnsafe()
    try {
        const bot = await runEffect(
            createTestBot(options as never).pipe(Scope.provide(scope)) as unknown as import("effect/Effect").Effect<
                import("../effect-testing.js").TestBot,
                unknown
            >,
        )
        await runEffect(bot.ready())
        return {
            mode: "effect",
            world,
            rest: bot.rest,
            say: (content, persona) => runEffect(bot.say(content, { persona })),
            react: (target, emoji, reactOptions) => runEffect(bot.react(target, emoji, reactOptions)),
            emit: (type, payload) => runEffect(bot.emit(type, payload)),
            disconnect: () => runEffect(bot.disconnect({ code: 4000 })),
            idle: () => runEffect(bot.idle()),
            requests: () => bot.requests(),
            logs: () => bot.logs(),
            failures: () => bot.failures(),
            counters: () => bot.counters(),
            state: () => bot.client.state,
            shutdown: async () => {
                bot.failures()
                await runEffect(Scope.close(scope, Exit.void))
            },
        }
    } catch (error) {
        await Effect.runPromiseExit(Scope.close(scope, Exit.void)).catch(() => {
            // allow-silent: Cleanup rejection is secondary to the startup failure rethrown below
        })
        throw error
    }
}

async function bootSessionBot(
    mode: SimulateMode,
    botOptions: Readonly<Record<string, unknown>>,
    debug: boolean,
): Promise<SimulateBotAdapter> {
    return mode === "effect" ? bootEffectBot(botOptions, debug) : bootDefaultBot(botOptions, debug)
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
    for (const record of fresh) {
        state.failureCodes.push(record.code)
        const line = `[failure] ${record.code}: ${record.message}`
        context.output.write(`${context.theme.capabilities.color === "none" ? line : context.theme.error(line)}\n`)
    }
}

function recordReplyRefs(state: SessionState, stepVar: string, replies: readonly WireMessage[]): void {
    for (let index = 0; index < replies.length; index++) {
        const reply = replies[index]!
        state.replyRefs.set(reply.id, { stepVar, index })
        state.lastReplyId = reply.id
    }
}

function helpLines(): readonly string[] {
    return [
        "Commands:",
        "  <message>                               Send a message as the active persona",
        "  :help                                   Show available simulator commands",
        "  :persona [owner|moderator|member|dm]    Show or switch the active persona (alias: :as)",
        "  :react <id|last> <emoji> [add|remove]   Add or remove a reaction on a message",
        "  :emit <TYPE> [json]                     Emit a raw gateway dispatch and wait for idle",
        "  :fault <429|403|disconnect|clear>       Inject a one-shot REST fault, disconnect or clear fault",
        "  :rest [n]                               Show the last n recorded HTTP requests (default 10)",
        "  :logs [n]                               Show the last n captured log records (default 10)",
        "  :world                                  Show the seeded guild, channels, roles and personas",
        "  :reset                                  Restart the bot with a fresh world and clear session history",
        "  :export [file]                          Print or write a standalone node:test file for this session",
        "  :quit                                   Exit the simulator (alias: :exit)",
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
        const replies = await state.bot.react(messageId, emoji, { action, persona: state.persona })
        if (context.signal.aborted) return
        recordReplyRefs(state, stepVar, replies)
        state.steps.push({
            kind: "react",
            stepVar,
            persona: state.persona,
            target: targetRecord,
            emoji,
            action,
            replies: replies.map((reply) => reply.content),
        })
        context.output.write(`Reaction ${action} ${emoji} on ${messageId} as ${state.persona}\n`)
        printReplies(context, replies)
        collectNewFailures(context, state)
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
    let payload: unknown = {}
    if (jsonText !== "") {
        try {
            payload = JSON.parse(jsonText) as unknown
        } catch (error) {
            context.writeError(`Invalid JSON payload for :emit ${type}: ${formatErrorLine(error)}`)
            return
        }
    }
    const stepVar = `step${++state.stepSeq}`
    const beforeReqs = state.bot.requests().length
    try {
        await state.bot.emit(type, payload)
        await state.bot.idle()
        if (context.signal.aborted) return
        const sentReqs = state.bot
            .requests()
            .slice(beforeReqs)
            .filter((request) => request.method === "POST" && /^\/channels\/[^/]+\/messages$/.test(request.path))
        const replies = sentReqs.map((request) =>
            isPlainRecord(request.body) && typeof request.body.content === "string" ? request.body.content : "",
        )
        state.steps.push({ kind: "emit", stepVar, type, payload, replies })
        context.output.write(`Emitted ${type}\n`)
        for (const content of replies) context.output.write(`bot: ${content || "(empty message)"}\n`)
        collectNewFailures(context, state)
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

async function waitForDisconnectRecovery(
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
    const kind = restText.trim()
    if (kind !== "429" && kind !== "403" && kind !== "disconnect" && kind !== "clear") {
        context.writeError("Usage: :fault <429|403|disconnect|clear>")
        return
    }
    if (kind === "clear") {
        const armed = currentActiveFault(state)
        if (armed === undefined) {
            context.output.write("No active fault to clear\n")
            return
        }
        armed.route.remove()
        state.activeFault = undefined
        state.steps.push({ kind: "fault", fault: "clear", clearedRouteVar: armed.routeVar })
        context.output.write(`Cleared armed ${armed.fault} fault\n`)
        return
    }
    if (kind === "disconnect") {
        const before = state.bot.counters()
        try {
            await state.bot.disconnect()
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
                collectNewFailures(context, state)
                return
            }
            await state.bot.idle()
            if (context.signal.aborted) return
            state.steps.push({ kind: "fault", fault: "disconnect" })
            const after = state.bot.counters()
            context.output.write(
                `Simulated gateway disconnect (resumes: ${after.resumes}, reconnects: ${after.reconnects})\n`,
            )
            collectNewFailures(context, state)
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
        state.steps.push({ kind: "fault", fault: "clear", clearedRouteVar: displaced.routeVar })
    }
    const routeVar = `fault${++state.faultSeq}`
    const faultResponse: TestResponse =
        kind === "429"
            ? {
                  status: 429,
                  headers: { "retry-after": "0.35" },
                  body: { code: "RATE_LIMITED", message: "You are being rate limited", retry_after: 0.35 },
              }
            : {
                  status: 403,
                  body: { code: "MISSING_PERMISSIONS", message: "Missing Permissions" },
              }
    const route = state.bot.rest.respondOnce("POST /channels/:id/messages", () => {
        if (state.activeFault?.routeVar === routeVar) state.activeFault = undefined
        return faultResponse
    })
    state.activeFault = { fault: kind, route, routeVar }
    state.steps.push({ kind: "fault", fault: kind, routeVar })
    context.output.write(
        kind === "429"
            ? "Armed one-shot HTTP 429 fault (Retry-After: 0.35s) on the next message send\n"
            : "Armed one-shot HTTP 403 MISSING_PERMISSIONS fault on the next message send\n",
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
    for (const record of recent) context.output.write(`  [${record.level}] ${record.code}: ${record.message}\n`)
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
    context.output.write(`Active fault: ${currentActiveFault(state)?.fault ?? "none"}\n`)
}

function writeExportOutput(context: SessionContext, state: SessionState, targetFile: string | undefined): boolean {
    const resolvedOutput = targetFile === undefined ? undefined : resolve(context.targetDir, targetFile)
    const source = generateSimulateTest({
        mode: context.mode,
        botImportPath: relativeBotImportPath(context.entryPath, resolvedOutput),
        botExportKind: context.botExportKind,
        steps: state.steps,
        failureCodes: state.failureCodes,
        testingImportSpecifier: context.testingImportSpecifier,
    })
    if (resolvedOutput === undefined) {
        context.output.write(`${source}`)
        return true
    }
    try {
        mkdirSync(dirname(resolvedOutput), { recursive: true })
        writeFileSync(resolvedOutput, source, "utf8")
    } catch (error) {
        context.writeError(`Failed to write export file ${resolvedOutput}: ${formatErrorLine(error)}`)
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
        nextBot = await bootSessionBot(context.mode, context.botOptions, context.debug)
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
    context.output.write("Reset world, bot state and recorded session steps\n")
}

async function executeLine(
    context: SessionContext,
    state: SessionState,
    rawLine: string,
): Promise<"continue" | "quit"> {
    if (context.signal.aborted) return "quit"
    const line = rawLine.trim()
    if (line === "") return "continue"
    if (!line.startsWith(":")) {
        const stepVar = `step${++state.stepSeq}`
        try {
            const replies = await state.bot.say(line, state.persona)
            if (context.signal.aborted) return "quit"
            recordReplyRefs(state, stepVar, replies)
            state.steps.push({
                kind: "say",
                stepVar,
                persona: state.persona,
                content: line,
                replies: replies.map((reply) => reply.content),
            })
            if (replies.length === 0) context.output.write("(no reply)\n")
            else printReplies(context, replies)
            collectNewFailures(context, state)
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
 * CLI arguments
 */
export async function runSimulateCommand(
    argv: readonly string[],
    environment: SimulateEnvironment = {},
): Promise<0 | 1 | "usage" | "help"> {
    const input = environment.input ?? process.stdin
    const output = environment.output ?? process.stdout
    const errorOutput = environment.errorOutput ?? process.stderr
    const project = environment.project ?? process.cwd()
    const env = environment.env ?? process.env
    const platform = environment.platform ?? process.platform

    const theme = createCliTheme(output, { env, platform })
    const writeError = createCliErrorWriter(errorOutput, { env, platform })

    const parsed = parseSimulateArguments(argv)
    if (parsed === "help") return "help"
    if ("error" in parsed) {
        writeError(parsed.error)
        return "usage"
    }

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
            scriptLines = readFileSync(scriptPath, "utf8")
                .split(/\r?\n/)
                .map((line) => line.trim())
                .filter((line) => line !== "" && !line.startsWith("#"))
        } catch (error) {
            writeError(`Failed to read script file ${scriptPath}: ${formatErrorLine(error)}`)
            return 1
        }
    }

    let loadedModule: Record<string, unknown>
    try {
        loadedModule = (await import(pathToFileURL(resolvedEntry).href)) as Record<string, unknown>
    } catch (error) {
        writeError(`Failed to load bot entry ${resolvedEntry}: ${formatErrorLine(error)}`)
        return 1
    }

    const extracted = extractBotDefinition(loadedModule)
    if (extracted === undefined) {
        writeError(
            `No bot definition found in ${resolvedEntry}`,
            'Export the bot options as "export const bot = defineBot({ ... })" or as the default export',
        )
        return 1
    }

    const mode = detectMode(resolvedEntry, parsed.mode, extracted.options)
    let bot: SimulateBotAdapter
    try {
        bot = await bootSessionBot(mode, extracted.options, parsed.debug)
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

    const context: SessionContext = {
        entryPath: resolvedEntry,
        targetDir,
        botOptions: extracted.options,
        botExportKind: extracted.exportKind,
        mode,
        debug: parsed.debug,
        testingImportSpecifier: environment.testingImportSpecifier,
        disconnectRecoveryTimeoutMs: environment.disconnectRecoveryTimeoutMs ?? defaultDisconnectRecoveryTimeoutMs,
        output,
        errorOutput,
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
    }

    try {
        output.write(
            `Simulating ${resolvedEntry} (${mode} mode, persona: ${state.persona}, guild: ${bot.world.guild.name})\n`,
        )
        output.write("Type a message to send it, or :help for simulator commands\n")
        if (scriptLines !== undefined) {
            for (const line of scriptLines) {
                if (interrupt.signal.aborted) break
                const outcome = await raceAbort(executeLine(context, state, line), interrupt.signal)
                if (outcome === "quit" || outcome === "aborted") break
            }
        } else {
            await runInteractiveLoop(context, state, input, (rl) => {
                activeReadline = rl
            })
        }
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
        await state.bot.shutdown().catch(() => {
            // allow-silent: Teardown errors do not override the completed simulation exit code
        })
    }
}
