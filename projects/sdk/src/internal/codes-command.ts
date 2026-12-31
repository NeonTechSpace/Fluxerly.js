/**
 * Runs `fluxerly codes [query] [--kind errors|logs|reasons|all] [--json]`: Instant offline lookup of SDK error codes,
 * operation reasons and log record codes from the local code catalogue
 */

import { isHelpFlag, readOptionValue, splitOption } from "./cli-args.js"
import { countLabel, cliJson, createCliErrorWriter, createCliTheme, type CliStreamLike } from "./cli-theme.js"
import {
    errorCodes,
    logCodes,
    operationReasonMeanings,
    type ErrorCodeEntry,
    type LogCodeEntry,
} from "./code-catalogue.js"

/** Streams and platform context for `runCodesCommand` */
export interface CodesEnvironment {
    readonly output: NodeJS.WritableStream & CliStreamLike
    readonly errorOutput: NodeJS.WritableStream & CliStreamLike
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly platform?: NodeJS.Platform
}

/** Section filter accepted by `--kind` */
export type CodesKind = "all" | "errors" | "logs" | "reasons"

export interface MatchedErrorCode {
    readonly code: string
    readonly error: string
    readonly values?: readonly string[]
    readonly meaning: string
    readonly action?: string
}

export interface MatchedOperationReason {
    readonly reason: string
    readonly meaning: string
}

export interface MatchedLogCode {
    readonly code: string
    readonly levels: readonly string[]
    readonly meaning: string
    readonly action?: string
}

export interface CodesLookupResult {
    readonly query: string | null
    readonly kind: CodesKind
    readonly total: number
    readonly errors: readonly MatchedErrorCode[]
    readonly reasons: readonly MatchedOperationReason[]
    readonly logs: readonly MatchedLogCode[]
}

interface ParsedCodesArgs {
    readonly query?: string
    readonly kind: CodesKind
    readonly json: boolean
}

const validKinds = new Set<CodesKind>(["all", "errors", "logs", "reasons"])

function parseCodesArguments(args: readonly string[]): ParsedCodesArgs | "help" | { readonly error: string } {
    let query: string | undefined
    let kind: CodesKind | undefined
    let json = false
    for (let index = 0; index < args.length; index++) {
        const arg = args[index] ?? ""
        if (isHelpFlag(arg)) return "help"
        const { flag, inlineValue } = splitOption(arg)
        if (flag === "--json") {
            if (inlineValue !== undefined) return { error: "The --json option does not take a value" }
            if (json) return { error: "The --json option was passed more than once" }
            json = true
            continue
        }
        if (flag === "--kind") {
            if (kind !== undefined) return { error: "The --kind option was passed more than once" }
            const { value, nextIndex } = readOptionValue(args, index, inlineValue)
            if (value === undefined || value === "")
                return { error: "Missing value for --kind. Supported kinds are errors, logs, reasons and all" }
            if (!validKinds.has(value as CodesKind))
                return {
                    error: `Unsupported --kind value "${value}". Supported kinds are errors, logs, reasons and all`,
                }
            kind = value as CodesKind
            index = nextIndex
            continue
        }
        if (arg.startsWith("-")) return { error: `Unknown option "${arg}" for codes` }
        if (arg.trim() === "") return { error: "Search query cannot be empty" }
        if (query !== undefined) return { error: `Unexpected argument "${arg}". Pass at most one [query]` }
        query = arg.trim()
    }
    return {
        ...(query === undefined ? {} : { query }),
        kind: kind ?? "all",
        json,
    }
}

function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/**
 * Match a concrete error code such as "guild.rejected" or "connection.gateway.closed" against a family key such as
 * "guild.<reason>" or "connection.<phase>.<reason>", returning the matched placeholder suffix when present
 */
function matchErrorFamily(
    familyKey: string,
    entry: ErrorCodeEntry,
    queryLower: string,
): { readonly reason?: string } | undefined {
    if (!familyKey.includes("<")) return undefined
    const segments = familyKey.split(".")
    const querySegments = queryLower.split(".")
    if (segments.length !== querySegments.length) return undefined
    const knownPhases = new Set(["discovery", "gateway"])
    const knownConnReasons = new Set(["network", "protocol", "closed"])
    let matchedReason: string | undefined
    for (let index = 0; index < segments.length; index++) {
        const expected = segments[index]!
        const actual = querySegments[index]!
        if (expected === "<phase>") {
            if (!knownPhases.has(actual)) return undefined
            continue
        }
        if (expected === "<reason>") {
            if (entry.values !== undefined) {
                const valueMatch = entry.values.find((value) => value.toLowerCase() === actual)
                if (valueMatch === undefined) return undefined
                matchedReason = valueMatch
                continue
            }
            if (familyKey === "connection.<phase>.<reason>") {
                if (!knownConnReasons.has(actual)) return undefined
                continue
            }
            if (!/^[a-z0-9]+$/i.test(actual)) return undefined
            continue
        }
        if (expected.toLowerCase() !== actual) return undefined
    }
    return matchedReason === undefined ? {} : { reason: matchedReason }
}

function matchesErrorEntry(
    code: string,
    entry: ErrorCodeEntry,
    queryLower: string,
): { readonly matched: boolean; readonly exact: boolean; readonly matchedReason?: string } {
    const codeLower = code.toLowerCase()
    if (codeLower === queryLower) return { matched: true, exact: true }
    const family = matchErrorFamily(code, entry, queryLower)
    if (family !== undefined)
        return { matched: true, exact: true, ...(family.reason === undefined ? {} : { matchedReason: family.reason }) }
    if (
        codeLower.includes(queryLower) ||
        entry.error.toLowerCase().includes(queryLower) ||
        entry.meaning.toLowerCase().includes(queryLower) ||
        (entry.action?.toLowerCase().includes(queryLower) ?? false) ||
        (entry.values?.some((value) => value.toLowerCase().includes(queryLower)) ?? false)
    ) {
        return { matched: true, exact: false }
    }
    return { matched: false, exact: false }
}

function matchesLogEntry(
    code: string,
    entry: LogCodeEntry,
    queryLower: string,
): { readonly matched: boolean; readonly exact: boolean } {
    const codeLower = code.toLowerCase()
    if (codeLower === queryLower) return { matched: true, exact: true }
    if (
        codeLower.includes(queryLower) ||
        entry.meaning.toLowerCase().includes(queryLower) ||
        (entry.action?.toLowerCase().includes(queryLower) ?? false) ||
        entry.levels.some((level) => level.toLowerCase() === queryLower)
    ) {
        return { matched: true, exact: false }
    }
    return { matched: false, exact: false }
}

function matchesReasonEntry(
    reason: string,
    meaning: string,
    queryLower: string,
    linkedReasons: ReadonlySet<string>,
): { readonly matched: boolean; readonly exact: boolean } {
    const reasonLower = reason.toLowerCase()
    if (reasonLower === queryLower || linkedReasons.has(reason)) return { matched: true, exact: true }
    const pattern = new RegExp(escapeRegExp(queryLower), "i")
    if (pattern.test(reason) || pattern.test(meaning)) return { matched: true, exact: false }
    return { matched: false, exact: false }
}

function collectErrorMatches(queryLower: string | undefined): {
    readonly exact: MatchedErrorCode[]
    readonly partial: MatchedErrorCode[]
    readonly linkedReasons: Set<string>
} {
    const exact: MatchedErrorCode[] = []
    const partial: MatchedErrorCode[] = []
    const linkedReasons = new Set<string>()
    for (const [code, entry] of Object.entries(errorCodes) as [string, ErrorCodeEntry][]) {
        const item: MatchedErrorCode = {
            code,
            error: entry.error,
            ...(entry.values === undefined ? {} : { values: [...entry.values] }),
            meaning: entry.meaning,
            ...(entry.action === undefined ? {} : { action: entry.action }),
        }
        if (queryLower === undefined) {
            partial.push(item)
            continue
        }
        const match = matchesErrorEntry(code, entry, queryLower)
        if (!match.matched) continue
        if (match.matchedReason !== undefined && Object.hasOwn(operationReasonMeanings, match.matchedReason))
            linkedReasons.add(match.matchedReason)
        if (match.exact) exact.push(item)
        else partial.push(item)
    }
    return { exact, partial, linkedReasons }
}

function collectReasonMatches(
    queryLower: string | undefined,
    linkedReasons: ReadonlySet<string>,
): { readonly exact: MatchedOperationReason[]; readonly partial: MatchedOperationReason[] } {
    const exact: MatchedOperationReason[] = []
    const partial: MatchedOperationReason[] = []
    for (const [reason, meaning] of Object.entries(operationReasonMeanings)) {
        const item: MatchedOperationReason = { reason, meaning }
        if (queryLower === undefined) {
            partial.push(item)
            continue
        }
        const match = matchesReasonEntry(reason, meaning, queryLower, linkedReasons)
        if (!match.matched) continue
        if (match.exact) exact.push(item)
        else partial.push(item)
    }
    return { exact, partial }
}

function collectLogMatches(queryLower: string | undefined): {
    readonly exact: MatchedLogCode[]
    readonly partial: MatchedLogCode[]
} {
    const exact: MatchedLogCode[] = []
    const partial: MatchedLogCode[] = []
    for (const [code, entry] of Object.entries(logCodes) as [string, LogCodeEntry][]) {
        const item: MatchedLogCode = {
            code,
            levels: [...entry.levels],
            meaning: entry.meaning,
            ...(entry.action === undefined ? {} : { action: entry.action }),
        }
        if (queryLower === undefined) {
            partial.push(item)
            continue
        }
        const match = matchesLogEntry(code, entry, queryLower)
        if (!match.matched) continue
        if (match.exact) exact.push(item)
        else partial.push(item)
    }
    return { exact, partial }
}

/** Query the offline SDK code catalogue for matching error codes, operation reasons and log codes */
export function lookupSdkCodes(query: string | undefined, kind: CodesKind = "all"): CodesLookupResult {
    const normalized = query?.trim()
    const queryLower = normalized && normalized.length > 0 ? normalized.toLowerCase() : undefined
    const errorMatches =
        kind === "all" || kind === "errors"
            ? collectErrorMatches(queryLower)
            : { exact: [], partial: [], linkedReasons: new Set<string>() }
    const reasonMatches =
        kind === "all" || kind === "reasons"
            ? collectReasonMatches(queryLower, errorMatches.linkedReasons)
            : { exact: [], partial: [] }
    const logMatches = kind === "all" || kind === "logs" ? collectLogMatches(queryLower) : { exact: [], partial: [] }

    // When an exact code or family matched, surface exact hits before broader substring matches
    const hasExact =
        errorMatches.exact.length > 0 ||
        logMatches.exact.length > 0 ||
        (reasonMatches.exact.length > 0 && errorMatches.linkedReasons.size === 0)
    const errors =
        hasExact && errorMatches.exact.length > 0
            ? errorMatches.exact
            : [...errorMatches.exact, ...errorMatches.partial]
    const reasons =
        hasExact && (reasonMatches.exact.length > 0 || errorMatches.linkedReasons.size > 0)
            ? reasonMatches.exact
            : [...reasonMatches.exact, ...reasonMatches.partial]
    const logs =
        hasExact && logMatches.exact.length > 0 ? logMatches.exact : [...logMatches.exact, ...logMatches.partial]

    return {
        query: normalized && normalized.length > 0 ? normalized : null,
        kind,
        total: errors.length + reasons.length + logs.length,
        errors,
        reasons,
        logs,
    }
}

/** Run `fluxerly codes` and return its exit code (0 or 1), "help" or "usage" */
export function runCodesCommand(args: readonly string[], environment: CodesEnvironment): 0 | 1 | "usage" | "help" {
    const outTheme = createCliTheme(environment.output, { env: environment.env, platform: environment.platform })
    const writeError = createCliErrorWriter(environment.errorOutput, {
        env: environment.env,
        platform: environment.platform,
    })

    const parsed = parseCodesArguments(args)
    if (parsed === "help") return "help"
    if ("error" in parsed) {
        writeError(parsed.error)
        return "usage"
    }

    const result = lookupSdkCodes(parsed.query, parsed.kind)
    if (parsed.json) {
        environment.output.write(
            cliJson(result, result.total ? undefined : `No SDK codes matched "${parsed.query ?? ""}"`, 2),
        )
        return result.total > 0 ? 0 : 1
    }

    if (result.total === 0) {
        writeError(
            `No SDK codes matched "${parsed.query ?? ""}"`,
            "Run fluxerly codes without a query to list every error code, operation reason and log code",
        )
        return 1
    }

    const plain = outTheme.capabilities.color === "none"
    const section = (title: string) => (plain ? title : outTheme.bold(title))
    const codeLabel = (code: string) => (plain ? code : outTheme.bold(code))
    const tag = (text: string) => (plain ? text : outTheme.muted(text))
    const actionLabel = (text: string) => (plain ? `Action: ${text}` : `${outTheme.bold("Action:")} ${text}`)
    const lines = [
        `Matched ${countLabel(result.errors.length, "error code")}, ${countLabel(result.reasons.length, "operation reason")} and ${countLabel(result.logs.length, "log code")}`,
        result.total === 1
            ? (result.errors[0]?.action ?? result.logs[0]?.action ?? "Check the matching record and its context")
            : "Use an exact code to narrow the results",
        "",
    ]

    if (result.errors.length > 0) {
        lines.push(section(`Error codes (${result.errors.length}):`))
        for (const item of result.errors) {
            lines.push(`  ${codeLabel(item.code)}  ${tag(`[${item.error}]`)}`)
            lines.push(`    ${item.meaning}`)
            if (item.values !== undefined && item.values.length > 0)
                lines.push(`    ${tag(`Values: ${item.values.join(", ")}`)}`)
            if (result.total > 1 && item.action !== undefined) lines.push(`    ${actionLabel(item.action)}`)
        }
    }

    if (result.reasons.length > 0) {
        if (lines.length > 3) lines.push("")
        lines.push(section(`Operation reasons (${result.reasons.length}):`))
        for (const item of result.reasons) {
            lines.push(`  ${codeLabel(item.reason)}`)
            lines.push(`    ${item.meaning}`)
        }
    }

    if (result.logs.length > 0) {
        if (lines.length > 3) lines.push("")
        lines.push(section(`Log codes (${result.logs.length}):`))
        for (const item of result.logs) {
            lines.push(`  ${codeLabel(item.code)}  ${tag(`[${item.levels.join(", ")}]`)}`)
            lines.push(`    ${item.meaning}`)
            if (result.total > 1 && item.action !== undefined) lines.push(`    ${actionLabel(item.action)}`)
        }
    }

    environment.output.write(`${lines.join("\n")}\n`)
    return 0
}
