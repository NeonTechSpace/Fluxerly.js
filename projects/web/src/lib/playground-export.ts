// Pure export helpers turning browser sandbox defineBot configs into standalone runnable Node.js bot files and starter ZIP archives
import {
    starterEnvTemplate,
    starterScripts,
    starterTestSource,
    starterTsconfig,
    type StarterExample,
} from "../../../sdk/src/internal/starter-data.ts"
import type { SandboxMode } from "../playground-runtime/protocol"
import { playgroundCommands, splitInlineBot } from "./playground-commands.ts"
import { literal, replayTest } from "./playground-scenario-test.ts"
import { containsPlaygroundSecret, isScenario, needsServerReplay, type PlaygroundScenarioStep } from "./playground-share.ts"

declare const __FLUXERLY_ZIP_GUIDANCE__: Readonly<Record<string, string>>

const standaloneCallPattern = /\b(?:runBot|createTestBot|createTestClient)\s*\(/
const identPattern = "[A-Za-z_$][A-Za-z0-9_$]*"
const standaloneTestImportPattern =
    /(?:^|[;\r\n])[ \t]*import\s+(?:\*\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*|\{[^}]*\}|[A-Za-z_$][A-Za-z0-9_$]*(?:\s*,\s*(?:\{[^}]*\}|\*\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*))?)\s+from\s*(["'])([^"'\r\n]*)\1/g
const staticImportExportFromPattern = new RegExp(
    `(?:^|[;\\r\\n])[ \\t]*(import|export)\\s+(?:(type)\\s+)?(\\*\\s+as\\s+${identPattern}|\\*|\\{[^}]*\\}|${identPattern}(?:\\s*,\\s*(?:\\{[^}]*\\}|\\*\\s+as\\s+${identPattern}))?)\\s*\\bfrom\\s*(["'])([^"'\\r\\n]*)\\4`,
    "g",
)
const dynamicImportPattern = /\bimport\s*\(\s*(["'])([^"'\r\n]*)\1/g
const effectSpecifierPattern = /^(?:effect(?:\/.*)?|@neontechspace\/fluxerly\/effect(?:\/.*)?)$/
const defaultSpecifierPattern = /^@neontechspace\/fluxerly(?:\/testing)?$/
const namedImportPattern =
    /(^|[;\r\n])([ \t]*import)(?:(\s+type)\s*|\s*)(\{)([^}]*)(\}\s*from\s*)(["'])([^"'\r\n]*)\7/g
const effectNamespaceImportPattern = /(?:^|[;\r\n])[ \t]*import\s+\*\s+as\s+Effect\s+from\s*(["'])([^"'\r\n]*)\1/g
const exportDefaultDefineBotPattern = /^([ \t]*)export\s+default\s+defineBot\s*\(/m
const exportDefaultObjectPattern = /^([ \t]*)export\s+default\s+(?=\{)/m
const exportNamedDefineBotPattern = /^([ \t]*)export\s+const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*defineBot\s*\(/m
// Complete examples also export the result of a factory, such as makeBot(process.env)
const exportNamedBotPattern = /^([ \t]*)export\s+const\s+(bot)\s*=\s*(?:makeBot\s*\(|\{)/m
const guardedLaunch = /\bif\s*\(\s*import\.meta\.main\s*\)\s*\{?\s*(?:await\s+)?(?:Effect\.runPromise(?:Exit)?\s*\(\s*)?runBot\s*\(/

const regexLeadKeywords = new Set([
    "return",
    "throw",
    "case",
    "in",
    "of",
    "instanceof",
    "typeof",
    "void",
    "delete",
    "new",
    "await",
    "yield",
    "else",
    "do",
])

const parenConditionKeywords = new Set(["if", "while", "for", "with"])

/**
 * Strip JS/TS comments (and optionally string, template and regex literal contents) while preserving exact character
 * offsets and newlines so pattern checks ignore comments and strings
 */
function stripJsSource(source: string, stripStrings: boolean): string {
    const out: string[] = []
    const templateBraceDepths: number[] = []
    const parenConditionStack: boolean[] = []
    let index = 0
    let canStartRegex = true
    let nextParenIsCondition = false
    let prevWasProperty = false
    let prevWasFor = false

    const pushBlank = (char: string) => {
        out.push(char === "\n" || char === "\r" ? char : " ")
    }

    const skipTemplateChunk = () => {
        while (index < source.length) {
            const ch = source[index]!
            if (ch === "\\" && index + 1 < source.length) {
                if (stripStrings) {
                    pushBlank(ch)
                    pushBlank(source[index + 1]!)
                } else {
                    out.push(ch, source[index + 1]!)
                }
                index += 2
                continue
            }
            if (ch === "`") {
                out.push(ch)
                index += 1
                canStartRegex = false
                nextParenIsCondition = false
                prevWasProperty = false
                prevWasFor = false
                return
            }
            if (ch === "$" && source[index + 1] === "{") {
                out.push("${")
                index += 2
                templateBraceDepths.push(0)
                canStartRegex = true
                nextParenIsCondition = false
                prevWasProperty = false
                prevWasFor = false
                return
            }
            if (stripStrings) pushBlank(ch)
            else out.push(ch)
            index += 1
        }
    }

    while (index < source.length) {
        const ch = source[index]!
        const next = source[index + 1]

        if (ch === "/" && next === "/") {
            pushBlank(ch)
            pushBlank(next)
            index += 2
            while (index < source.length && source[index] !== "\n" && source[index] !== "\r") {
                pushBlank(source[index]!)
                index += 1
            }
            continue
        }

        if (ch === "/" && next === "*") {
            pushBlank(ch)
            pushBlank(next)
            index += 2
            while (index < source.length) {
                const cur = source[index]!
                if (cur === "*" && source[index + 1] === "/") {
                    pushBlank(cur)
                    pushBlank("/")
                    index += 2
                    break
                }
                pushBlank(cur)
                index += 1
            }
            continue
        }

        if (ch === '"' || ch === "'") {
            const quote = ch
            out.push(ch)
            index += 1
            while (index < source.length) {
                const cur = source[index]!
                if (cur === "\\" && index + 1 < source.length) {
                    if (stripStrings) {
                        pushBlank(cur)
                        pushBlank(source[index + 1]!)
                    } else {
                        out.push(cur, source[index + 1]!)
                    }
                    index += 2
                    continue
                }
                if (cur === quote) {
                    out.push(cur)
                    index += 1
                    break
                }
                if (stripStrings) pushBlank(cur)
                else out.push(cur)
                index += 1
            }
            canStartRegex = false
            nextParenIsCondition = false
            prevWasProperty = false
            prevWasFor = false
            continue
        }

        if (ch === "`") {
            out.push(ch)
            index += 1
            nextParenIsCondition = false
            prevWasProperty = false
            prevWasFor = false
            skipTemplateChunk()
            continue
        }

        if (ch === "/" && canStartRegex) {
            out.push(ch)
            index += 1
            let inCharClass = false
            while (index < source.length) {
                const cur = source[index]!
                if (cur === "\\" && index + 1 < source.length) {
                    if (stripStrings) {
                        pushBlank(cur)
                        pushBlank(source[index + 1]!)
                    } else {
                        out.push(cur, source[index + 1]!)
                    }
                    index += 2
                    continue
                }
                if (cur === "[") inCharClass = true
                else if (cur === "]") inCharClass = false
                else if (cur === "/" && !inCharClass) {
                    out.push(cur)
                    index += 1
                    while (index < source.length && /[a-z]/i.test(source[index]!)) {
                        out.push(source[index]!)
                        index += 1
                    }
                    break
                } else if (cur === "\n" || cur === "\r") {
                    out.push(cur)
                    index += 1
                    break
                }
                if (stripStrings) pushBlank(cur)
                else out.push(cur)
                index += 1
            }
            canStartRegex = false
            nextParenIsCondition = false
            prevWasProperty = false
            prevWasFor = false
            continue
        }

        if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
            out.push(ch, next)
            index += 2
            canStartRegex = false
            nextParenIsCondition = false
            prevWasProperty = false
            prevWasFor = false
            continue
        }

        if (ch === "." && next === "." && source[index + 2] === ".") {
            out.push("...")
            index += 3
            canStartRegex = true
            nextParenIsCondition = false
            prevWasProperty = false
            prevWasFor = false
            continue
        }

        if (ch === "(") {
            parenConditionStack.push(nextParenIsCondition)
            nextParenIsCondition = false
            out.push(ch)
            index += 1
            canStartRegex = true
            prevWasProperty = false
            prevWasFor = false
            continue
        }

        if (ch === ")") {
            const wasCondition = parenConditionStack.pop() ?? false
            nextParenIsCondition = false
            out.push(ch)
            index += 1
            canStartRegex = wasCondition
            prevWasProperty = false
            prevWasFor = false
            continue
        }

        if (ch === "{") {
            if (templateBraceDepths.length > 0) {
                templateBraceDepths[templateBraceDepths.length - 1]! += 1
            }
            out.push(ch)
            index += 1
            canStartRegex = true
            nextParenIsCondition = false
            prevWasProperty = false
            prevWasFor = false
            continue
        }

        if (ch === "}") {
            if (templateBraceDepths.length > 0) {
                const depth = templateBraceDepths[templateBraceDepths.length - 1]!
                if (depth === 0) {
                    templateBraceDepths.pop()
                    out.push(ch)
                    index += 1
                    nextParenIsCondition = false
                    prevWasProperty = false
                    prevWasFor = false
                    skipTemplateChunk()
                    continue
                }
                templateBraceDepths[templateBraceDepths.length - 1] = depth - 1
            }
            out.push(ch)
            index += 1
            canStartRegex = true
            nextParenIsCondition = false
            prevWasProperty = false
            prevWasFor = false
            continue
        }

        if (/[A-Za-z_$]/.test(ch)) {
            const start = index
            index += 1
            while (index < source.length && /[A-Za-z0-9_$]/.test(source[index]!)) index += 1
            const word = source.slice(start, index)
            out.push(word)
            if (prevWasProperty) {
                canStartRegex = false
                nextParenIsCondition = false
                prevWasFor = false
            } else {
                canStartRegex = regexLeadKeywords.has(word)
                nextParenIsCondition = parenConditionKeywords.has(word) || (prevWasFor && word === "await")
                prevWasFor = word === "for"
            }
            prevWasProperty = false
            continue
        }

        out.push(ch)
        if (!/\s/.test(ch)) {
            canStartRegex = "(=,[!&|?:;+*%^~<>-".includes(ch)
            nextParenIsCondition = false
            prevWasProperty = ch === "."
            prevWasFor = false
        }
        index += 1
    }

    return out.join("")
}

interface ParsedNamedSpecifier {
    readonly isType: boolean
    readonly imported: string
    readonly local: string
}

function parseNamedSpecifier(part: string): ParsedNamedSpecifier | undefined {
    const typeAlias = /^type\s+(?:"[^"]*"|'[^']*'|([A-Za-z_$][A-Za-z0-9_$]*))\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(
        part,
    )
    if (typeAlias) {
        return { isType: true, imported: typeAlias[1] ?? "", local: typeAlias[2]! }
    }
    const typePlain = /^type\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(part)
    if (typePlain && typePlain[1] !== "as") {
        return { isType: true, imported: typePlain[1]!, local: typePlain[1]! }
    }
    const valueAlias = /^(?:"[^"]*"|'[^']*'|([A-Za-z_$][A-Za-z0-9_$]*))\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(part)
    if (valueAlias) {
        return { isType: false, imported: valueAlias[1] ?? "", local: valueAlias[2]! }
    }
    const valuePlain = /^([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(part)
    if (valuePlain) {
        return { isType: false, imported: valuePlain[1]!, local: valuePlain[1]! }
    }
    return undefined
}

interface NamedImportChunk {
    readonly start: number
    readonly end: number
    readonly text: string
    readonly parsed: ParsedNamedSpecifier | undefined
}

function splitNamedImportBody(bodyNoComments: string): NamedImportChunk[] {
    const chunks: NamedImportChunk[] = []
    let cursor = 0
    while (cursor <= bodyNoComments.length) {
        const comma = bodyNoComments.indexOf(",", cursor)
        const end = comma === -1 ? bodyNoComments.length : comma
        const text = bodyNoComments.slice(cursor, end)
        const trimmed = text.trim()
        if (trimmed.length > 0) {
            chunks.push({
                start: cursor,
                end,
                text,
                parsed: parseNamedSpecifier(trimmed),
            })
        }
        if (comma === -1) break
        cursor = comma + 1
    }
    return chunks
}

function isTypeOnlyNamedClause(clause: string): boolean {
    const parts = clause
        .slice(1, -1)
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean)
    if (parts.length === 0) return false
    return parts.every((part) => parseNamedSpecifier(part)?.isType === true)
}

function hasStandaloneTestImport(source: string, stripped: string): boolean {
    for (const match of stripped.matchAll(standaloneTestImportPattern)) {
        const specEnd = match.index + match[0].length - 1
        const specStart = specEnd - match[2]!.length
        if (source.slice(specStart, specEnd) === "node:test") return true
    }
    return false
}

function hasEffectNamespaceBinding(source: string, stripped: string): boolean {
    for (const match of stripped.matchAll(effectNamespaceImportPattern)) {
        const specEnd = match.index + match[0].length - 1
        const specStart = specEnd - match[2]!.length
        if (source.slice(specStart, specEnd) === "effect/Effect") return true
    }
    return false
}

interface MatchedNamedImport {
    readonly importKeywordEnd: number
    readonly braceOpenIndex: number
    readonly bodyStart: number
    readonly bodyEnd: number
    readonly isTypeImport: boolean
    readonly bodyNoComments: string
    readonly specifier: string
}

function matchNamedImports(source: string, stripped: string, specifier: string): MatchedNamedImport[] {
    const matches: MatchedNamedImport[] = []
    for (const match of stripped.matchAll(namedImportPattern)) {
        const statementStart = match.index + match[1]!.length
        const importKeywordEnd = statementStart + match[2]!.length
        const braceOpenIndex = match.index + match[0].indexOf("{", match[1]!.length + match[2]!.length)
        const bodyStart = braceOpenIndex + 1
        const bodyNoComments = match[5]!
        const bodyEnd = bodyStart + bodyNoComments.length
        const specStart = bodyEnd + match[6]!.length + 1
        const specEnd = specStart + match[8]!.length
        const matchedSpecifier = source.slice(specStart, specEnd)
        if (matchedSpecifier !== specifier) continue
        matches.push({
            importKeywordEnd,
            braceOpenIndex,
            bodyStart,
            bodyEnd,
            isTypeImport: match[3] !== undefined,
            bodyNoComments,
            specifier: matchedSpecifier,
        })
    }
    return matches
}

function hasNamedBinding(
    source: string,
    specifier: string,
    symbol: string,
    stripped = stripJsSource(source, true),
): boolean {
    for (const item of matchNamedImports(source, stripped, specifier)) {
        if (item.isTypeImport) continue
        const chunks = splitNamedImportBody(item.bodyNoComments)
        if (chunks.some((chunk) => chunk.parsed && !chunk.parsed.isType && chunk.parsed.local === symbol)) {
            return true
        }
    }
    return false
}

function ensureNamedImport(source: string, specifier: string, symbol: string): string {
    const stripped = stripJsSource(source, true)
    if (hasNamedBinding(source, specifier, symbol, stripped)) return source
    const imports = matchNamedImports(source, stripped, specifier)

    // Promote an existing type-only binding for the same symbol in place so export never emits duplicate bindings
    for (const item of imports) {
        const chunks = splitNamedImportBody(item.bodyNoComments)
        const typeChunkIndex = chunks.findIndex(
            (chunk) =>
                chunk.parsed !== undefined &&
                (item.isTypeImport || chunk.parsed.isType) &&
                chunk.parsed.imported === symbol &&
                chunk.parsed.local === symbol,
        )
        if (typeChunkIndex === -1) continue
        const chunk = chunks[typeChunkIndex]!
        if (!item.isTypeImport) {
            const typeWordMatch = /\btype\b/.exec(chunk.text)
            if (typeWordMatch) {
                const removeStart = item.bodyStart + chunk.start + typeWordMatch.index
                let removeEnd = removeStart + 4
                while (removeEnd < item.bodyEnd && /[ \t\r\n]/.test(source[removeEnd]!)) removeEnd += 1
                return `${source.slice(0, removeStart)}${source.slice(removeEnd)}`
            }
            continue
        }
        if (chunks.length === 1) {
            return `${source.slice(0, item.importKeywordEnd)} ${source.slice(item.braceOpenIndex)}`
        }
        const originalBody = source.slice(item.bodyStart, item.bodyEnd)
        if (!/\/\/|\/\*/.test(originalBody)) {
            const nextNames = chunks
                .map((entry) => {
                    if (entry === chunk) return symbol
                    const trimmed = entry.text.trim()
                    return /^type\s+/.test(trimmed) ? trimmed : `type ${trimmed}`
                })
                .sort((a, b) => a.localeCompare(b))
            return `${source.slice(0, item.importKeywordEnd)} { ${nextNames.join(", ")} ${source.slice(item.bodyEnd)}`
        }
        const leadingWs = chunk.text.length - chunk.text.trimStart().length
        const trailingWs = chunk.text.length - chunk.text.trimEnd().length
        const tokenStart = item.bodyStart + chunk.start + leadingWs
        const tokenEnd = item.bodyStart + chunk.end - trailingWs
        let withoutSymbol: string
        if (item.bodyNoComments[chunk.end] === ",") {
            const commaIndex = item.bodyStart + chunk.end
            withoutSymbol = `${source.slice(0, tokenStart)}${source.slice(tokenEnd, commaIndex)}${source.slice(commaIndex + 1)}`
        } else {
            const prevCommaIndex = item.bodyStart + chunks[typeChunkIndex - 1]!.end
            withoutSymbol = `${source.slice(0, prevCommaIndex)}${source.slice(prevCommaIndex + 1, tokenStart)}${source.slice(tokenEnd)}`
        }
        return ensureNamedImport(withoutSymbol, specifier, symbol)
    }

    for (const item of imports) {
        if (item.isTypeImport) continue
        const originalBody = source.slice(item.bodyStart, item.bodyEnd)

        if (/\/\/|\/\*/.test(originalBody)) {
            const trimmedCode = item.bodyNoComments.trimEnd()
            let nextBody = originalBody
            if (trimmedCode.length > 0 && !trimmedCode.endsWith(",")) {
                nextBody = `${originalBody.slice(0, trimmedCode.length)},${originalBody.slice(trimmedCode.length)}`
            }
            const indentMatch = /(?:^|\r?\n)([ \t]+)\S/.exec(item.bodyNoComments)
            const indent = indentMatch?.[1] ?? "    "
            const suffix = nextBody.endsWith("\n") ? `${indent}${symbol},\n` : `\n${indent}${symbol},\n`
            return `${source.slice(0, item.bodyStart)}${nextBody}${suffix}${source.slice(item.bodyEnd)}`
        }

        const names = item.bodyNoComments
            .split(",")
            .map((part) => part.trim())
            .filter(Boolean)
        const nextNames = [...names, symbol].sort((a, b) => a.localeCompare(b))
        return `${source.slice(0, item.bodyStart)} ${nextNames.join(", ")} ${source.slice(item.bodyEnd)}`
    }
    return `import { ${symbol} } from "${specifier}"\n${source}`
}

function pickBotBinding(codeWithoutCommentsAndStrings: string): string {
    if (!/\bbot\b/.test(codeWithoutCommentsAndStrings)) return "bot"
    let index = 1
    while (true) {
        const candidate = index === 1 ? "fluxerlyBot" : `fluxerlyBot${index}`
        if (!new RegExp(`\\b${candidate}\\b`).test(codeWithoutCommentsAndStrings)) return candidate
        index += 1
    }
}

function detectUseEffect(source: string, stripped: string, mode: SandboxMode): boolean {
    let hasEffectImport = false
    let hasDefaultImport = false
    const recordSpecifier = (specifier: string) => {
        if (effectSpecifierPattern.test(specifier)) hasEffectImport = true
        else if (defaultSpecifierPattern.test(specifier)) hasDefaultImport = true
    }
    for (const match of stripped.matchAll(staticImportExportFromPattern)) {
        if (match[2] !== undefined) continue
        const clause = match[3]!.trim()
        if (clause.startsWith("{") && isTypeOnlyNamedClause(clause)) continue
        const specEnd = match.index + match[0].length - 1
        const specStart = specEnd - match[5]!.length
        recordSpecifier(source.slice(specStart, specEnd))
    }
    for (const match of stripped.matchAll(dynamicImportPattern)) {
        const specEnd = match.index + match[0].length - 1
        const specStart = specEnd - match[2]!.length
        recordSpecifier(source.slice(specStart, specEnd))
    }
    return hasEffectImport || (!hasDefaultImport && mode === "effect")
}

interface RunnableTransform {
    readonly code: string
    readonly binding: string | undefined
    readonly useEffect: boolean
    readonly testOnly?: boolean
}

function transformToRunnableBot(code: string, mode: SandboxMode): RunnableTransform {
    const codeNoCommentsOrStrings = stripJsSource(code, true)
    const useEffect = detectUseEffect(code, codeNoCommentsOrStrings, mode)
    if (hasStandaloneTestImport(code, codeNoCommentsOrStrings)) {
        return { code, binding: undefined, useEffect, testOnly: true }
    }

    const pkg = useEffect ? "@neontechspace/fluxerly/effect" : "@neontechspace/fluxerly"
    const inline = hasNamedBinding(code, pkg, "runBot", codeNoCommentsOrStrings) && splitInlineBot(code)
    if (!inline && standaloneCallPattern.test(codeNoCommentsOrStrings)) {
        // Importing an unguarded launcher in an offline test could connect the real bot
        if (standaloneCallPattern.test(codeNoCommentsOrStrings.replace(guardedLaunch, ""))) {
            return { code, binding: undefined, useEffect }
        }
        const existingNamed =
            exportNamedDefineBotPattern.exec(codeNoCommentsOrStrings) ??
            exportNamedBotPattern.exec(codeNoCommentsOrStrings)
        return { code, binding: existingNamed?.[2], useEffect }
    }

    let binding: string
    let transformed: string
    const defaultDefineMatch = exportDefaultDefineBotPattern.exec(codeNoCommentsOrStrings)
    const defaultObjectMatch = defaultDefineMatch ? null : exportDefaultObjectPattern.exec(codeNoCommentsOrStrings)
    if (inline) {
        binding = pickBotBinding(codeNoCommentsOrStrings)
        const definition = `export const ${binding} = defineBot(${inline.options})`
        transformed = ensureNamedImport(code.slice(0, inline.start) + definition + code.slice(inline.end), pkg, "defineBot")
    } else if (defaultDefineMatch) {
        binding = pickBotBinding(codeNoCommentsOrStrings)
        const start = defaultDefineMatch.index
        const end = start + defaultDefineMatch[0].length
        transformed = `${code.slice(0, start)}${defaultDefineMatch[1]!}export const ${binding} = defineBot(${code.slice(end)}`
    } else if (defaultObjectMatch) {
        binding = pickBotBinding(codeNoCommentsOrStrings)
        const start = defaultObjectMatch.index
        const end = start + defaultObjectMatch[0].length
        transformed = `${code.slice(0, start)}${defaultObjectMatch[1]!}export const ${binding} = ${code.slice(end)}`
    } else {
        const namedMatch =
            exportNamedDefineBotPattern.exec(codeNoCommentsOrStrings) ??
            exportNamedBotPattern.exec(codeNoCommentsOrStrings)
        if (!namedMatch) return { code, binding: undefined, useEffect }
        binding = namedMatch[2]!
        transformed = code
    }

    transformed = ensureNamedImport(transformed, pkg, "runBot")

    if (useEffect) {
        const transformedStripped = stripJsSource(transformed, true)
        const hasEffectBinding =
            hasNamedBinding(transformed, "effect", "Effect", transformedStripped) ||
            hasEffectNamespaceBinding(transformed, transformedStripped)
        if (!hasEffectBinding) {
            transformed = ensureNamedImport(transformed, "effect", "Effect")
        }
    }

    // Both local simulators discover a named "bot" or the default export
    const alias = binding !== "bot" && !/\bexport\s*(?:const\s+bot\b|\{[^}]*\bbot\s*[,}])/.test(codeNoCommentsOrStrings)
        ? `\n\nexport { ${binding} as bot }`
        : ""
    const trimmed = transformed.trimEnd() + alias
    const launch = inline ? inline.launch : ["token: process.env.FLUXER_BOT_TOKEN"]
    if (useEffect && !launch.some((option) => /^processSignals\b/.test(option))) launch.push("processSignals: true")
    const indent = useEffect ? "            " : "        "
    const options = [`...${binding}`, ...launch].join(`,\n${indent}`)
    const runner = useEffect && inline && inline.program
        ? `export const ${inline.program} = runBot({ ...${binding}, ${launch.join(", ")} })\n\nif (import.meta.main) await Effect.runPromiseExit(${inline.program})\n`
        : useEffect
          ? `if (import.meta.main) {\n    await Effect.runPromiseExit(\n        runBot({\n            ${options},\n        }),\n    )\n}\n`
          : `if (import.meta.main) {\n    await runBot({\n        ${options},\n    })\n}\n`

    return {
        code: `${trimmed}\n\n// Running this file starts the bot, while importing it from a test does not\n${runner}`,
        binding,
        useEffect,
    }
}

export function toRunnableBot(code: string, mode: SandboxMode): string {
    return transformToRunnableBot(code, mode).code
}

const crc32Table = (() => {
    const table = new Uint32Array(256)
    for (let index = 0; index < 256; index += 1) {
        let value = index
        for (let bit = 0; bit < 8; bit += 1) {
            value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
        }
        table[index] = value >>> 0
    }
    return table
})()

function crc32(bytes: Uint8Array): number {
    let crc = 0xffffffff
    for (let index = 0; index < bytes.length; index += 1) {
        crc = crc32Table[(crc ^ bytes[index]!) & 0xff]! ^ (crc >>> 8)
    }
    return (crc ^ 0xffffffff) >>> 0
}

const zipUtf8Flag = 0x0800
const zipDosTime = 0x0000
// Fixed deterministic DOS date: 2026-01-01
const zipDosDate = ((2026 - 1980) << 9) | (1 << 5) | 1
const zipUnixFileAttrs = (0o100644 << 16) >>> 0

function normalizeZipPath(rawPath: string): string {
    const normalized = rawPath.replaceAll("\\", "/")
    const segments = normalized.split("/")
    if (segments.some((segment) => segment === "..")) {
        throw new Error(`Invalid ZIP entry path "${rawPath}": Path traversal segments ("..") are not allowed`)
    }
    return segments.filter((segment) => segment.length > 0 && segment !== ".").join("/")
}

/** Build a pure store-mode (method 0) ZIP archive with standard IEEE CRC-32 checksums and UTF-8 filenames */
export function buildZipBytes(files: Record<string, string>): Uint8Array<ArrayBuffer> {
    const encoder = new TextEncoder()
    const entries = Object.entries(files)
        .map(([rawPath, content]) => {
            const name = normalizeZipPath(rawPath)
            const nameBytes = encoder.encode(name)
            const dataBytes = encoder.encode(content)
            return {
                nameBytes,
                dataBytes,
                checksum: crc32(dataBytes),
                offset: 0,
            }
        })
        .filter((entry) => entry.nameBytes.byteLength > 0)

    let localTotal = 0
    let centralTotal = 0
    for (const entry of entries) {
        entry.offset = localTotal
        localTotal += 30 + entry.nameBytes.byteLength + entry.dataBytes.byteLength
        centralTotal += 46 + entry.nameBytes.byteLength
    }

    const totalSize = localTotal + centralTotal + 22
    const out = new Uint8Array(new ArrayBuffer(totalSize))
    const view = new DataView(out.buffer)

    let cursor = 0
    for (const entry of entries) {
        // Local file header
        view.setUint32(cursor, 0x04034b50, true)
        view.setUint16(cursor + 4, 20, true)
        view.setUint16(cursor + 6, zipUtf8Flag, true)
        view.setUint16(cursor + 8, 0, true)
        view.setUint16(cursor + 10, zipDosTime, true)
        view.setUint16(cursor + 12, zipDosDate, true)
        view.setUint32(cursor + 14, entry.checksum, true)
        view.setUint32(cursor + 18, entry.dataBytes.byteLength, true)
        view.setUint32(cursor + 22, entry.dataBytes.byteLength, true)
        view.setUint16(cursor + 26, entry.nameBytes.byteLength, true)
        view.setUint16(cursor + 28, 0, true)
        cursor += 30
        out.set(entry.nameBytes, cursor)
        cursor += entry.nameBytes.byteLength
        out.set(entry.dataBytes, cursor)
        cursor += entry.dataBytes.byteLength
    }

    const centralOffset = cursor
    for (const entry of entries) {
        // Central directory file header
        view.setUint32(cursor, 0x02014b50, true)
        view.setUint16(cursor + 4, 0x0314, true)
        view.setUint16(cursor + 6, 20, true)
        view.setUint16(cursor + 8, zipUtf8Flag, true)
        view.setUint16(cursor + 10, 0, true)
        view.setUint16(cursor + 12, zipDosTime, true)
        view.setUint16(cursor + 14, zipDosDate, true)
        view.setUint32(cursor + 16, entry.checksum, true)
        view.setUint32(cursor + 20, entry.dataBytes.byteLength, true)
        view.setUint32(cursor + 24, entry.dataBytes.byteLength, true)
        view.setUint16(cursor + 28, entry.nameBytes.byteLength, true)
        view.setUint16(cursor + 30, 0, true)
        view.setUint16(cursor + 32, 0, true)
        view.setUint16(cursor + 34, 0, true)
        view.setUint16(cursor + 36, 0, true)
        view.setUint32(cursor + 38, zipUnixFileAttrs, true)
        view.setUint32(cursor + 42, entry.offset, true)
        cursor += 46
        out.set(entry.nameBytes, cursor)
        cursor += entry.nameBytes.byteLength
    }

    // End of central directory record
    view.setUint32(cursor, 0x06054b50, true)
    view.setUint16(cursor + 4, 0, true)
    view.setUint16(cursor + 6, 0, true)
    view.setUint16(cursor + 8, entries.length, true)
    view.setUint16(cursor + 10, entries.length, true)
    view.setUint32(cursor + 12, centralTotal, true)
    view.setUint32(cursor + 16, centralOffset, true)
    view.setUint16(cursor + 20, 0, true)

    return out
}

export interface StarterProjectOptions {
    readonly code: string
    readonly mode: SandboxMode
    readonly filename?: string
    readonly sdkVersion?: string
    readonly effectVersion?: string
    readonly scenario?: readonly PlaygroundScenarioStep[]
    readonly example?: StarterExample
    readonly exampleTest?: string
}

function formatDependencyRange(version: string | undefined, fallback: string): string {
    const trimmed = version?.trim()
    if (!trimmed) return fallback
    if (/^[~^<>=\s]/.test(trimmed) || trimmed.includes("-")) return trimmed
    return `^${trimmed}`
}

function commandTest(code: string, wait: string) {
    const checks: string[] = []
    for (const { message, content, embed, includes, poll } of playgroundCommands(code)) {
        if (content === undefined && !includes && !embed && !poll) continue
        const replies = `replies${checks.length + 1}`
        const lines = [
            `const ${replies} = ${wait} testBot.say(${literal(message)})`,
            "assert.deepEqual(testBot.failures(), [])",
            "assert.equal(testBot.counters().handlerFailures, 0)",
            `for (const reply of ${replies}) assert.equal(reply.channel_id, world.channel.id)`,
        ]
        if (includes) {
            lines.push(`assert.ok(${replies}.some((reply) => reply.content.includes(${literal(includes)})))`)
        } else if (content !== undefined) {
            lines.push(`assert.deepEqual(${replies}.map((reply) => reply.content), [${literal(content)}])`)
        }
        if (embed) {
            lines.push(`assert.partialDeepStrictEqual(${replies}[0]?.embeds, [${literal(embed)}])`)
        }
        if (poll) {
            const name = `poll${checks.length + 1}`
            lines.push(
                `assert.ok(${replies}[0])`,
                `const ${name} = testBot.world?.messages.get(${replies}[0].id)?.poll`,
                `assert.equal(${name}?.question.text, ${literal(poll.question)})`,
                `assert.deepEqual(${name}?.answers.map((answer) => answer.poll_media.text), ${literal(poll.answers)})`,
            )
        }
        checks.push(lines.join("\n"))
    }
    return checks.join("\n\n")
}

// Older SDK versions gave simulated bots administrator access by default
const previewRole = `enforcePermissions: true,
    botPermissions: permissionBits.from([
        "ViewChannel", "SendMessages", "ReadMessageHistory", "AddReactions", "EmbedLinks", "AttachFiles", "SendPolls",
    ]),`

// The hooks run only when the developer runs the downloaded test. Exporting code in
// the parent page must never evaluate it, including projects received in a share link
function fixtureSetup(isJs: boolean): string {
    return `async function offlineSetup() {
    const hooks${isJs ? "" : ": Record<string, unknown>"} = entry
    const make = (options${isJs ? "" : ": TestWorldOptions"} = {}) => createTestWorld({
        ${previewRole.replaceAll("\n", "\n    ")}
        ...options,
        ...(hooks.simulateWorld !== undefined || typeof hooks.configureSimulate === "function"
            ? { personas: { outsider: {}, ...options.personas } }
            : {}),
    })
    const makeWorld = (seed${isJs ? "" : ": unknown"}) => {
        if (seed && typeof seed === "object" && "install" in seed) return seed${isJs ? "" : " as TestWorld"}
        return make((seed ?? {})${isJs ? "" : " as TestWorldOptions"})
    }
    const seed = hooks.simulateWorld ?? ("world" in bot ? bot.world : undefined)
    let world = makeWorld(typeof seed === "function" ? await seed({ createTestWorld: make }) : seed)
    const configure = hooks.configureSimulate
    const settings = typeof configure === "function" ? await configure({ world, createTestWorld: make, preserved: false }) : undefined
    if (settings?.world) world = makeWorld(settings.world)
    else if (settings && typeof settings === "object" && !settings.bot && !settings.rest) world = makeWorld(settings)
    const options = (settings?.bot ?? bot)${isJs ? "" : " as typeof bot"}
    return { world, options, install: settings?.rest }
}

`
}

function starterTestContent(
    botFile: string,
    binding: string,
    useEffect: boolean,
    options: StarterProjectOptions,
) {
    const isJs = botFile.endsWith(".js")
    const importClause = binding === "bot" ? "{ bot }" : `{ ${binding} as bot }`
    const wait = useEffect ? "yield*" : "await"
    const replay = options.scenario?.length ? options.scenario : undefined
    const clock = replay?.some((step) => step.action?.type === "clock")
    const checks = replay ? replayTest(replay, wait, isJs) : commandTest(options.code, wait)
    const title = replay
        ? "the bot replays the conversation"
        : checks
          ? "the bot answers its commands"
          : "the bot starts (startup only, no command or event was checked)"
    const hooks = /\b(?:simulateWorld\b|configureSimulate\b|world\s*:)/.test(stripJsSource(options.code, true))
    const setup = hooks
        ? `const { world, options, install } = ${useEffect ? "yield* Effect.promise(offlineSetup)" : "await offlineSetup()"}`
        : `const world = createTestWorld({\n    ${previewRole}\n})`
    const clockOptions = clock ? `, ${useEffect ? "" : 'clock: "manual", '}heartbeatIntervalMs: 86_400_000` : ""
    const body = [
        setup,
        `const testBot = ${useEffect ? "yield* " : ""}createTestBot({ ...${hooks ? "options" : "bot"}, world${clockOptions} })`,
        ...(useEffect ? [] : ["t.after(() => testBot.shutdown())"]),
        ...(hooks ? [
            useEffect
                ? 'if (typeof install === "function") yield* Effect.promise(async () => install(testBot.rest, world))'
                : 'if (typeof install === "function") await install(testBot.rest, world)',
        ] : []),
        `${wait} testBot.ready()`,
        "",
        checks || "assert.deepEqual(testBot.failures(), [])\nassert.equal(testBot.counters().handlerFailures, 0)",
    ]
        .join("\n")
        .replace(/^(.+)/gm, useEffect ? "                $1" : "    $1")
    const run = useEffect
        ? `    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
${body}
            }),
        )${clock ? ".pipe(Effect.provide(TestClock.layer()))" : ""},
    )`
        : body
    const contents = `import assert from "node:assert/strict"
import { test } from "node:test"
import { permissionBits } from "@neontechspace/fluxerly${useEffect ? "/effect" : ""}"
${useEffect ? 'import { Effect } from "effect"\n' : ""}${useEffect && clock ? 'import { TestClock } from "effect/testing"\n' : ""}import { createTestBot, createTestWorld${hooks && !isJs ? ", type TestWorld, type TestWorldOptions" : ""} } from "@neontechspace/fluxerly${useEffect ? "/effect" : ""}/testing"
import ${importClause} from "./${botFile}"
${hooks ? `import * as entry from "./${botFile}"\n` : ""}
${hooks ? fixtureSetup(isJs) : ""}// The in-memory Fluxer needs no token or network
test("${title}", async (${useEffect ? "" : "t"}) => {
${run}
})
`
    return { contents, hasChecks: Boolean(checks) }
}

type TestScope = "provided" | "none" | "startup" | "behavior"

function projectReadme(scope: TestScope, botFile: string, { example, scenario }: StarterProjectOptions): string {
    const typecheck = botFile.endsWith(".ts") ? ["- Run `npm run check` to check TypeScript"] : []
    const intro = [
        "# Fluxerly.js Playground",
        "",
        "The latest Node.js 26 LTS patch is recommended. For Node.js 22 or 24, check the selected SDK version's `engines.node` range. Older SDK versions may require Node.js 26",
        "",
        "Review the downloaded code, then run `npm install` in this folder to install the dependencies",
        "",
        "## Offline",
        "",
    ]
    if (scope === "none") {
        return [...intro, "No testable bot export was found. Export a bot configuration and record a conversation in the Playground to include a test", ""].join("\n")
    }
    const offline = [
        scope === "startup"
            ? "- Run `npm test` to check startup only. Record a conversation in the Playground to check actual replies"
            : "- Run `npm test` to run the included tests",
        ...typecheck,
    ]
    if (scope === "provided") return [...intro, ...offline, ""].join("\n")
    return [
        ...intro,
        ...offline,
        ...(scenario && needsServerReplay(scenario)
            ? ["- Advanced replay needs an SDK with `TestWorld.permissionsFor` and `TestRequest.sentMessage`. Update Fluxerly if the installed version lacks these checks"]
            : []),
        "- Run `npm run playground` for a local preview or `npm run simulate` for a terminal session",
        ...(example ? ["- The original example tests stay with edited bots. Check any differences against the intended behavior"] : []),
        "",
        "## Connect to Fluxer",
        "",
        "Only live use needs a bot token. Copy `.env.example` to `.env` and fill in the required settings. Keep the token private",
        "",
        `Check permissions with \`npx --no fluxerly invite <applicationId> --from ${botFile}\` using the real application ID`,
        "",
        "Run `npm start` to connect the bot. The `npm run dev` command also connects and restarts the bot after edits",
        "",
    ].join("\n")
}

/** Build an offline project and tell the UI exactly what the archive tests */
export function createStarterProject(options: StarterProjectOptions): { files: Record<string, string>; scope: TestScope } {
    if (containsPlaygroundSecret(options.code) || (options.scenario?.length && !isScenario(options.scenario))) {
        throw new Error("Remove credentials and check the recorded conversation before exporting")
    }
    const isJs = Boolean(options.filename && /\.(?:m?js)$/i.test(options.filename))
    const botFile = isJs ? "bot.js" : "bot.ts"
    const testFile = isJs ? "bot.test.js" : "bot.test.ts"
    const runnable = transformToRunnableBot(options.code, options.mode)
    const botSource = runnable.code.endsWith("\n") ? runnable.code : `${runnable.code}\n`
    const scripts = starterScripts(botFile)
    const sdkVersion = options.sdkVersion?.trim() || "latest"
    const dependencies: Record<string, string> = {
        "@neontechspace/fluxerly": sdkVersion,
        ...(runnable.useEffect ? { effect: formatDependencyRange(options.effectVersion, "^4.1.2") } : {}),
    }
    const pkg = `${JSON.stringify(
        {
            private: true,
            type: "module",
            scripts: runnable.binding ? scripts : {
                ...(runnable.testOnly ? { test: scripts.test } : {}),
                ...(!isJs ? { check: scripts.check } : {}),
            },
            dependencies,
            ...(isJs
                ? {}
                : {
                      devDependencies: {
                          "@types/node": "^26.0.0",
                          typescript: "^7.0.0",
                      },
                  }),
        },
        null,
        2,
    )}\n`
    const guidance = typeof __FLUXERLY_ZIP_GUIDANCE__ === "undefined" ? undefined : __FLUXERLY_ZIP_GUIDANCE__[sdkVersion]
    const files: Record<string, string> = {
        "package.json": pkg,
        ...(isJs ? {} : { "tsconfig.json": starterTsconfig }),
        [runnable.testOnly ? testFile : botFile]: botSource,
        ".gitignore": "node_modules\n.env\n",
        "AGENTS.md": `# Agent instructions\n\n${guidance ?? "Run `npx --no fluxerly agents` after installing the SDK to load this version’s rules"}\n`,
    }

    let scope: TestScope = runnable.testOnly ? "provided" : "none"
    if (runnable.binding) {
        files[".env.example"] = starterEnvTemplate(options.example ?? "starter")
        const shipped = options.example && runnable.binding === "bot" && options.exampleTest
        if (shipped) {
            files[testFile] = starterTestSource(shipped, isJs ? "js" : runnable.useEffect ? "effect" : "ts")
            scope = "behavior"
        }
        if (!shipped || options.scenario?.length) {
            const test = starterTestContent(botFile, runnable.binding, runnable.useEffect, options)
            files[shipped ? `replay.test.${isJs ? "js" : "ts"}` : testFile] = test.contents
            scope = test.hasChecks ? "behavior" : "startup"
        }
    }
    files["README.md"] = projectReadme(scope, botFile, options)
    return { files, scope }
}

/** Build a ready-to-run local Fluxerly starter project matching `fluxerly init` conventions */
export function createStarterProjectFiles(options: StarterProjectOptions): Record<string, string> {
    return createStarterProject(options).files
}

function triggerBlobDownload(filename: string, blob: Blob): boolean {
    if (typeof document === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
        return false
    }
    try {
        const url = URL.createObjectURL(blob)
        const anchor = document.createElement("a")
        anchor.href = url
        anchor.download = filename
        anchor.style.display = "none"
        document.body.append(anchor)
        anchor.click()
        anchor.remove()
        window.setTimeout(() => URL.revokeObjectURL(url), 1000)
        return true
    } catch {
        return false
    }
}

export function downloadStarterFile(filename: string, content: string): boolean {
    return triggerBlobDownload(filename, new Blob([content], { type: "text/typescript;charset=utf-8" }))
}

export function downloadStarterZip(name: string, files: Record<string, string>): boolean {
    const zipFilename = name.endsWith(".zip") ? name : `${name}.zip`
    const bytes = buildZipBytes(files)
    return triggerBlobDownload(zipFilename, new Blob([bytes], { type: "application/zip" }))
}
