/**
 * Zero-dependency SSR-safe Fluxer Markdown AST parser and mention resolver.
 * Invariant: Untrusted Markdown produces frozen AST nodes without HTML synthesis, unsafe URI schemes stay inert text,
 * recursion depth is bounded, and all scanning runs in linear or tightly bounded time with zero Node or Effect imports.
 * Implements [SDK contracts: Validation requirements](/docs/SDK-CONTRACTS.md#validation-requirements)
 */
import { ConfigurationError } from "#sdk/errors"
import { TimestampStyles, type TimestampStyle } from "#sdk/helpers"
import { inputId, record } from "./decode/primitives.js"

const maxMarkdownDepth = 16
const largestTimestampSeconds = 8_640_000_000_000
const timestampStyleSet = new Set<string>(Object.values(TimestampStyles))
const escapableCharacters = new Set(["*", "_", "~", "|", "`", "\\", "<", ">", "[", "]", "(", ")"])
const trailingUrlPunctuation = new Set([".", ",", ";", ":", "!", "?", "'", '"'])

/**
 * Plain text leaf node in a parsed Fluxer Markdown tree
 *
 * @category Builders and formatting
 */
export interface FluxerMarkdownTextNode {
    /** Node kind discriminator */
    readonly type: "text"
    /** Literal unformatted text */
    readonly value: string
}

/**
 * Bold formatting container parsed from `**text**`
 *
 * @category Builders and formatting
 */
export interface FluxerMarkdownBoldNode {
    /** Node kind discriminator */
    readonly type: "bold"
    /** Nested inline nodes inside the bold span */
    readonly children: readonly FluxerMarkdownNode[]
}

/**
 * Italic formatting container parsed from `*text*` or `_text_`
 *
 * @category Builders and formatting
 */
export interface FluxerMarkdownItalicNode {
    /** Node kind discriminator */
    readonly type: "italic"
    /** Nested inline nodes inside the italic span */
    readonly children: readonly FluxerMarkdownNode[]
}

/**
 * Underline formatting container parsed from `__text__`
 *
 * @category Builders and formatting
 */
export interface FluxerMarkdownUnderlineNode {
    /** Node kind discriminator */
    readonly type: "underline"
    /** Nested inline nodes inside the underline span */
    readonly children: readonly FluxerMarkdownNode[]
}

/**
 * Strikethrough formatting container parsed from `~~text~~`
 *
 * @category Builders and formatting
 */
export interface FluxerMarkdownStrikethroughNode {
    /** Node kind discriminator */
    readonly type: "strikethrough"
    /** Nested inline nodes inside the strikethrough span */
    readonly children: readonly FluxerMarkdownNode[]
}

/**
 * Spoiler formatting container parsed from `||text||`
 *
 * @category Builders and formatting
 */
export interface FluxerMarkdownSpoilerNode {
    /** Node kind discriminator */
    readonly type: "spoiler"
    /** Nested inline nodes inside the spoiler span */
    readonly children: readonly FluxerMarkdownNode[]
}

/**
 * Inline code span parsed from backtick-delimited text
 *
 * @category Builders and formatting
 */
export interface FluxerMarkdownInlineCodeNode {
    /** Node kind discriminator */
    readonly type: "inlineCode"
    /** Raw code text without surrounding backticks */
    readonly code: string
}

/**
 * Fenced code block parsed from three or more backticks
 *
 * @category Builders and formatting
 */
export interface FluxerMarkdownCodeBlockNode {
    /** Node kind discriminator */
    readonly type: "codeBlock"
    /** Optional language tag from the opening fence, or null when omitted */
    readonly language: string | null
    /** Raw code contents inside the fence */
    readonly code: string
}

/**
 * User, role or channel mention token parsed from `<@id>`, `<@!id>`, `<@&id>` or `<#id>`
 *
 * @category Builders and formatting
 */
export interface FluxerMarkdownMentionNode {
    /** Node kind discriminator */
    readonly type: "mention"
    /** Mentioned target kind */
    readonly kind: "user" | "role" | "channel"
    /** Canonical decimal Fluxer snowflake ID */
    readonly id: string
}

/**
 * Fluxer timestamp token parsed from `<t:unix>` or `<t:unix:style>`
 *
 * @category Builders and formatting
 */
export interface FluxerMarkdownTimestampNode {
    /** Node kind discriminator */
    readonly type: "timestamp"
    /** Unix timestamp in whole seconds */
    readonly unixSeconds: number
    /** Display style from TimestampStyles, defaulting to ShortDateTime ("f") */
    readonly style: TimestampStyle
}

/**
 * Custom emoji token parsed from `<:name:id>` or `<a:name:id>`
 *
 * @category Builders and formatting
 */
export interface FluxerMarkdownCustomEmojiNode {
    /** Node kind discriminator */
    readonly type: "customEmoji"
    /** Emoji name containing ASCII letters, digits, underscores or hyphens */
    readonly name: string
    /** Canonical decimal Fluxer emoji ID */
    readonly id: string
    /** Whether the emoji markup used the animated `<a:...>` prefix */
    readonly animated: boolean
}

/**
 * Safe HTTPS hyperlink parsed from a bare or angle-bracketed `https://` URL
 *
 * @category Builders and formatting
 */
export interface FluxerMarkdownLinkNode {
    /** Node kind discriminator */
    readonly type: "link"
    /** Validated normalized `https://` destination URL */
    readonly href: string
    /** Original matched URL text for display */
    readonly label: string
}

/**
 * Union of every AST node produced by parseFluxerMarkdown
 *
 * @category Builders and formatting
 */
export type FluxerMarkdownNode =
    | FluxerMarkdownTextNode
    | FluxerMarkdownBoldNode
    | FluxerMarkdownItalicNode
    | FluxerMarkdownUnderlineNode
    | FluxerMarkdownStrikethroughNode
    | FluxerMarkdownSpoilerNode
    | FluxerMarkdownInlineCodeNode
    | FluxerMarkdownCodeBlockNode
    | FluxerMarkdownMentionNode
    | FluxerMarkdownTimestampNode
    | FluxerMarkdownCustomEmojiNode
    | FluxerMarkdownLinkNode

/**
 * Lookup source mapping a decimal ID to a display label for resolveMentions
 *
 * @category Builders and formatting
 */
export type MentionNameSource =
    ReadonlyMap<string, string> | Readonly<Record<string, string>> | ((id: string) => string | undefined)

/**
 * Lookup tables or callbacks supplied to resolveMentions for replacing raw Fluxer mention tokens
 *
 * @category Builders and formatting
 */
export interface MentionLookup {
    /** User ID to display name mapping for `<@id>` and `<@!id>` mentions */
    readonly users?: MentionNameSource
    /** Channel ID to channel name mapping for `<#id>` mentions */
    readonly channels?: MentionNameSource
    /** Role ID to role name mapping for `<@&id>` mentions */
    readonly roles?: MentionNameSource
}

interface TokenMatch<N extends FluxerMarkdownNode> {
    readonly node: N
    readonly nextIndex: number
}

type BacktickIndex = ReadonlyMap<number, readonly number[]>

interface ScanCache {
    readonly noDelimiterAfter: Map<string, number>
    readonly backticks: BacktickIndex
    readonly baseOffset: number
    nextCloseAngle: number
}

function createScanCache(backticks: BacktickIndex, baseOffset: number): ScanCache {
    return {
        noDelimiterAfter: new Map(),
        backticks,
        baseOffset,
        nextCloseAngle: -2,
    }
}

function indexBacktickRuns(input: string): BacktickIndex {
    const runs = new Map<number, number[]>()
    let index = 0
    while (index < input.length) {
        const found = input.indexOf("`", index)
        if (found === -1) break
        const count = countRun(input, found, "`")
        let list = runs.get(count)
        if (list === undefined) {
            list = []
            runs.set(count, list)
        }
        list.push(found)
        index = found + count
    }
    return runs
}

function findCodeClose(start: number, tickCount: number, cache: ScanCache, inputLength: number): number {
    if (tickCount === 0) return -1
    const positions = cache.backticks.get(tickCount)
    if (positions === undefined || positions.length === 0) return -1
    const minRootPos = cache.baseOffset + start + tickCount
    const endOffset = cache.baseOffset + inputLength
    let low = 0
    let high = positions.length
    while (low < high) {
        const mid = (low + high) >>> 1
        if (positions[mid]! < minRootPos) low = mid + 1
        else high = mid
    }
    if (low >= positions.length) return -1
    const pos = positions[low]!
    return pos + tickCount <= endOffset ? pos - cache.baseOffset : -1
}

function isWordCharacter(char: string | undefined): boolean {
    return char !== undefined && /[A-Za-z0-9_]/.test(char)
}

function countRun(input: string, start: number, char: string): number {
    let end = start
    while (end < input.length && input[end] === char) end += 1
    return end - start
}

function pushText(nodes: FluxerMarkdownNode[], value: string): void {
    if (value.length === 0) return
    const previous = nodes.at(-1)
    if (previous !== undefined && previous.type === "text") {
        nodes[nodes.length - 1] = Object.freeze({ type: "text", value: previous.value + value })
        return
    }
    nodes.push(Object.freeze({ type: "text", value }))
}

function matchCodeBlock(
    input: string,
    start: number,
    fenceLength: number,
    cursor: number,
): TokenMatch<FluxerMarkdownCodeBlockNode> | undefined {
    if (fenceLength < 3 || cursor === -1) return undefined
    const afterOpen = start + fenceLength

    const rawBody = input.slice(afterOpen, cursor)
    let language: string | null = null
    let code = rawBody
    const newlineIndex = rawBody.indexOf("\n")
    if (newlineIndex !== -1) {
        const firstLine = rawBody.slice(0, newlineIndex).replace(/\r$/, "")
        const trimmedLang = firstLine.trim()
        if (trimmedLang.length > 0 && /^[A-Za-z0-9_+#.-]+$/.test(trimmedLang)) language = trimmedLang
        if (trimmedLang.length === 0 || language !== null) {
            code = rawBody.slice(newlineIndex + 1)
        }
    }
    if (code.endsWith("\r\n")) code = code.slice(0, -2)
    else if (code.endsWith("\n")) code = code.slice(0, -1)

    return {
        node: Object.freeze({ type: "codeBlock", language, code }),
        nextIndex: cursor + fenceLength,
    }
}

function matchInlineCode(
    input: string,
    start: number,
    tickCount: number,
    found: number,
): TokenMatch<FluxerMarkdownInlineCodeNode> | undefined {
    if (tickCount === 0 || found === -1) return undefined
    let code = input.slice(start + tickCount, found)
    if (code.length >= 2 && code.startsWith(" ") && code.endsWith(" ") && /[^ ]/.test(code)) {
        code = code.slice(1, -1)
    }
    return {
        node: Object.freeze({ type: "inlineCode", code }),
        nextIndex: found + tickCount,
    }
}

function matchCode(
    input: string,
    start: number,
    tickCount: number,
    cache: ScanCache,
): TokenMatch<FluxerMarkdownCodeBlockNode | FluxerMarkdownInlineCodeNode> | undefined {
    const close = findCodeClose(start, tickCount, cache, input.length)
    if (close === -1) return undefined
    return tickCount >= 3
        ? matchCodeBlock(input, start, tickCount, close)
        : matchInlineCode(input, start, tickCount, close)
}

function validateSafeHttpsUrl(candidate: string): string | undefined {
    if (!candidate.startsWith("https://")) return undefined
    // oxlint-disable-next-line no-control-regex -- rejects ASCII control characters inside URLs
    if (/[\u0000-\u001f\u007f\s<>]/.test(candidate)) return undefined
    try {
        const parsed = new URL(candidate)
        if (parsed.protocol !== "https:" || parsed.hostname.length === 0) return undefined
        if (parsed.username !== "" || parsed.password !== "") return undefined
        return parsed.href
    } catch {
        // allow-silent: Malformed URLs remain inert plain text in the Markdown AST
        return undefined
    }
}

function matchAngleToken(
    input: string,
    start: number,
    cache: ScanCache,
):
    | TokenMatch<
          | FluxerMarkdownMentionNode
          | FluxerMarkdownTimestampNode
          | FluxerMarkdownCustomEmojiNode
          | FluxerMarkdownLinkNode
      >
    | undefined {
    if (cache.nextCloseAngle === -1) return undefined
    if (cache.nextCloseAngle <= start) cache.nextCloseAngle = input.indexOf(">", start + 1)
    const close = cache.nextCloseAngle
    if (close === -1 || close - start > 2_050) return undefined
    const inner = input.slice(start + 1, close)
    if (inner.length === 0 || inner.includes("<") || /[\r\n]/.test(inner)) return undefined

    if (inner.startsWith("https://")) {
        const href = validateSafeHttpsUrl(inner)
        if (href === undefined) return undefined
        return { node: Object.freeze({ type: "link", href, label: inner }), nextIndex: close + 1 }
    }

    const userMatch = /^@!?([0-9]+)$/.exec(inner)
    if (userMatch !== null) {
        const id = inputId(userMatch[1])
        if (id !== undefined)
            return { node: Object.freeze({ type: "mention", kind: "user", id }), nextIndex: close + 1 }
        return undefined
    }

    const roleMatch = /^@&([0-9]+)$/.exec(inner)
    if (roleMatch !== null) {
        const id = inputId(roleMatch[1])
        if (id !== undefined)
            return { node: Object.freeze({ type: "mention", kind: "role", id }), nextIndex: close + 1 }
        return undefined
    }

    const channelMatch = /^#([0-9]+)$/.exec(inner)
    if (channelMatch !== null) {
        const id = inputId(channelMatch[1])
        if (id !== undefined)
            return { node: Object.freeze({ type: "mention", kind: "channel", id }), nextIndex: close + 1 }
        return undefined
    }

    const timeMatch = /^t:([0-9]+)(?::([A-Za-z]))?$/.exec(inner)
    if (timeMatch !== null) {
        const unixSeconds = Number(timeMatch[1])
        const rawStyle = timeMatch[2] ?? TimestampStyles.ShortDateTime
        if (
            Number.isSafeInteger(unixSeconds) &&
            unixSeconds > 0 &&
            unixSeconds <= largestTimestampSeconds &&
            timestampStyleSet.has(rawStyle)
        ) {
            return {
                node: Object.freeze({ type: "timestamp", unixSeconds, style: rawStyle as TimestampStyle }),
                nextIndex: close + 1,
            }
        }
        return undefined
    }

    const emojiMatch = /^(a?):([A-Za-z0-9_-]+):([0-9]+)$/.exec(inner)
    if (emojiMatch !== null) {
        const id = inputId(emojiMatch[3])
        if (id !== undefined) {
            return {
                node: Object.freeze({
                    type: "customEmoji",
                    name: emojiMatch[2]!,
                    id,
                    animated: emojiMatch[1] === "a",
                }),
                nextIndex: close + 1,
            }
        }
    }
    return undefined
}

function matchBareHttpsLink(input: string, start: number): TokenMatch<FluxerMarkdownLinkNode> | undefined {
    if (!input.startsWith("https://", start)) return undefined
    const minEnd = start + "https://".length
    let end = minEnd
    let parenBalance = 0
    let bracketBalance = 0
    while (end < input.length && end - start < 2_048) {
        const ch = input[end]!
        const code = ch.charCodeAt(0)
        if (code <= 0x20 || code === 0x7f || ch === "<" || ch === ">" || ch === "`") break
        if (ch === "(") parenBalance += 1
        else if (ch === ")") parenBalance -= 1
        else if (ch === "[") bracketBalance += 1
        else if (ch === "]") bracketBalance -= 1
        end += 1
    }
    let trimEnd = end
    while (trimEnd > minEnd) {
        const last = input[trimEnd - 1]!
        if (trailingUrlPunctuation.has(last)) {
            trimEnd -= 1
            continue
        }
        if (last === ")" && parenBalance < 0) {
            parenBalance += 1
            trimEnd -= 1
            continue
        }
        if (last === "]" && bracketBalance < 0) {
            bracketBalance += 1
            trimEnd -= 1
            continue
        }
        break
    }
    const candidate = input.slice(start, trimEnd)
    const href = validateSafeHttpsUrl(candidate)
    if (href === undefined) return undefined
    return {
        node: Object.freeze({ type: "link", href, label: candidate }),
        nextIndex: trimEnd,
    }
}

function findUnescapedDelimiter(input: string, start: number, delimiter: string, cache: ScanCache): number {
    const knownMiss = cache.noDelimiterAfter.get(delimiter)
    if (knownMiss !== undefined && start >= knownMiss) return -1
    let index = start
    while (index <= input.length - delimiter.length) {
        const ch = input[index]!
        if (ch === "\\") {
            index += 2
            continue
        }
        if (ch === "`") {
            const tickCount = countRun(input, index, "`")
            const close = findCodeClose(index, tickCount, cache, input.length)
            index = close !== -1 ? close + tickCount : index + tickCount
            continue
        }
        if (input.startsWith(delimiter, index)) {
            if (delimiter === "*" && input[index + 1] === "*") {
                // Allow closing * inside *** or skip ** when scanning for single *
                const run = countRun(input, index, "*")
                if (run % 2 === 1) return index + run - 1
                index += run
                continue
            }
            if (delimiter === "_" && isWordCharacter(input[index + 1])) {
                index += 1
                continue
            }
            return index
        }
        index += 1
    }
    if (knownMiss === undefined || start < knownMiss) cache.noDelimiterAfter.set(delimiter, start)
    return -1
}

type ContainerType = "bold" | "italic" | "underline" | "strikethrough" | "spoiler"

interface ContainerSpec {
    readonly delimiter: string
    readonly type: ContainerType
    readonly depth: number
}

function matchContainer(
    input: string,
    start: number,
    spec: ContainerSpec,
    cache: ScanCache,
): TokenMatch<FluxerMarkdownNode> | undefined {
    const { delimiter, type, depth } = spec
    if (!input.startsWith(delimiter, start)) return undefined
    if (delimiter === "_" && isWordCharacter(input[start - 1])) return undefined
    const innerStart = start + delimiter.length
    if (innerStart >= input.length) return undefined
    if (delimiter === "*" && /\s/.test(input[innerStart]!)) return undefined
    const close = findUnescapedDelimiter(input, innerStart, delimiter, cache)
    if (close === -1 || close === innerStart) return undefined
    if (delimiter === "*" && /\s/.test(input[close - 1]!)) return undefined
    const inner = input.slice(innerStart, close)
    const children = parseInline(inner, depth + 1, cache.backticks, cache.baseOffset + innerStart)
    return {
        node: Object.freeze({ type, children }) as FluxerMarkdownNode,
        nextIndex: close + delimiter.length,
    }
}

function matchFormatting(
    input: string,
    start: number,
    depth: number,
    cache: ScanCache,
): TokenMatch<FluxerMarkdownNode> | undefined {
    if (depth >= maxMarkdownDepth) return undefined
    const ch = input[start]
    if (ch === "*") {
        if (input.startsWith("***", start)) {
            const innerStart = start + 3
            if (innerStart < input.length && !/\s/.test(input[innerStart]!)) {
                const close = findUnescapedDelimiter(input, innerStart, "***", cache)
                if (close !== -1 && close > innerStart && !/\s/.test(input[close - 1]!)) {
                    const inner = parseInline(
                        input.slice(innerStart, close),
                        depth + 2,
                        cache.backticks,
                        cache.baseOffset + innerStart,
                    )
                    const italicNode: FluxerMarkdownItalicNode = Object.freeze({ type: "italic", children: inner })
                    return {
                        node: Object.freeze({ type: "bold", children: Object.freeze([italicNode]) }),
                        nextIndex: close + 3,
                    }
                }
            }
        }
        return (
            matchContainer(input, start, { delimiter: "**", type: "bold", depth }, cache) ??
            (input[start + 1] !== "*"
                ? matchContainer(input, start, { delimiter: "*", type: "italic", depth }, cache)
                : undefined)
        )
    }
    if (ch === "_") {
        return (
            matchContainer(input, start, { delimiter: "__", type: "underline", depth }, cache) ??
            (input[start + 1] !== "_"
                ? matchContainer(input, start, { delimiter: "_", type: "italic", depth }, cache)
                : undefined)
        )
    }
    if (ch === "~") return matchContainer(input, start, { delimiter: "~~", type: "strikethrough", depth }, cache)
    if (ch === "|") return matchContainer(input, start, { delimiter: "||", type: "spoiler", depth }, cache)
    return undefined
}

function parseInline(
    input: string,
    depth: number,
    backticks: BacktickIndex,
    baseOffset: number,
): readonly FluxerMarkdownNode[] {
    const nodes: FluxerMarkdownNode[] = []
    const cache = createScanCache(backticks, baseOffset)
    let index = 0
    while (index < input.length) {
        const ch = input[index]!
        if (ch === "\\" && index + 1 < input.length && escapableCharacters.has(input[index + 1]!)) {
            pushText(nodes, input[index + 1]!)
            index += 2
            continue
        }
        if (ch === "`") {
            const tickCount = countRun(input, index, "`")
            const match = matchCode(input, index, tickCount, cache)
            if (match !== undefined) {
                nodes.push(match.node)
                index = match.nextIndex
                continue
            }
            pushText(nodes, input.slice(index, index + tickCount))
            index += tickCount
            continue
        }
        if (ch === "<") {
            const match = matchAngleToken(input, index, cache)
            if (match !== undefined) {
                nodes.push(match.node)
                index = match.nextIndex
                continue
            }
        }
        if (ch === "h" && input.startsWith("https://", index)) {
            const match = matchBareHttpsLink(input, index)
            if (match !== undefined) {
                nodes.push(match.node)
                index = match.nextIndex
                continue
            }
        }
        if (ch === "*" || ch === "_" || ch === "~" || ch === "|") {
            const match = matchFormatting(input, index, depth, cache)
            if (match !== undefined) {
                nodes.push(match.node)
                index = match.nextIndex
                continue
            }
        }
        pushText(nodes, ch)
        index += 1
    }
    return Object.freeze(nodes)
}

/**
 * Parse Fluxer message Markdown into a deeply frozen, SSR-safe AST supporting bold, italic, underline, strikethrough,
 * spoilers, inline code, fenced code blocks, user/role/channel mentions, timestamps, custom emojis and safe HTTPS URLs.
 * Unsafe URI schemes such as javascript:, data: or http: remain plain text nodes.
 * Throws ConfigurationError when input is not a string
 *
 * @category Builders and formatting
 */
export function parseFluxerMarkdown(input: string): readonly FluxerMarkdownNode[] {
    if (typeof input !== "string") throw new ConfigurationError("message", "Fluxer Markdown input must be a string")
    if (input.length === 0) return Object.freeze([])
    return parseInline(input, 0, indexBacktickRuns(input), 0)
}

function lookupMentionName(source: MentionNameSource | undefined, id: string): string | undefined {
    if (source === undefined) return undefined
    let value: unknown
    if (typeof source === "function") value = source(id)
    else if (source instanceof Map) value = source.get(id)
    else if (record(source) && Object.hasOwn(source, id)) value = source[id]
    return typeof value === "string" && value.length > 0 ? value : undefined
}

/**
 * Replace Fluxer user (`<@id>`, `<@!id>`), role (`<@&id>`) and channel (`<#id>`) mention tokens outside code spans and
 * fenced code blocks using the supplied lookup maps, records or resolver callbacks.
 * Unmatched or malformed mentions stay unchanged.
 * Throws ConfigurationError when text is not a string or lookup is not an object
 *
 * @category Builders and formatting
 */
export function resolveMentions(text: string, lookup: MentionLookup): string {
    if (typeof text !== "string") throw new ConfigurationError("message", "Mention text must be a string")
    if (typeof lookup !== "object" || lookup === null || Array.isArray(lookup)) {
        throw new ConfigurationError("configuration", "Mention lookup must be an object")
    }
    if (text.length === 0 || !text.includes("<")) return text

    let output = ""
    const cache = createScanCache(indexBacktickRuns(text), 0)
    let index = 0
    while (index < text.length) {
        const ch = text[index]!
        if (ch === "\\" && index + 1 < text.length && escapableCharacters.has(text[index + 1]!)) {
            output += text.slice(index, index + 2)
            index += 2
            continue
        }
        if (ch === "`") {
            const tickCount = countRun(text, index, "`")
            const close = findCodeClose(index, tickCount, cache, text.length)
            const next = close !== -1 ? close + tickCount : index + tickCount
            output += text.slice(index, next)
            index = next
            continue
        }
        if (ch === "<") {
            const token = matchAngleToken(text, index, cache)
            if (token !== undefined && token.node.type === "mention") {
                const { kind, id } = token.node
                const source = kind === "user" ? lookup.users : kind === "role" ? lookup.roles : lookup.channels
                const name = lookupMentionName(source, id)
                if (name !== undefined) {
                    output += `${kind === "channel" ? "#" : "@"}${name}`
                    index = token.nextIndex
                    continue
                }
            }
        }
        output += ch
        index += 1
    }
    return output
}
