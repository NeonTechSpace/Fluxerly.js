/**
 * Zero-dependency SSR-safe Fluxer Markdown AST parser and mention resolver.
 * Invariant: Untrusted Markdown produces frozen AST nodes without HTML synthesis, unsafe URI schemes stay inert text,
 * recursion depth is bounded, and all scanning runs in linear or tightly bounded time with zero Node or Effect imports.
 * Implements [SDK contracts: Validation requirements](/docs/SDK-CONTRACTS.md#validation-requirements)
 */
import { ConfigurationError } from "#sdk/errors"
import { inputId, record } from "./decode/primitives.js"
import { findCodeBlocks, indexCodeSpans, ticksAt, type CodeBlockRange, type CodeSpanFinder } from "./markdown-code.js"
import { TimestampStyles, type TimestampStyle } from "./timestamp-styles.js"

const maxMarkdownDepth = 16
const maxUrlLength = 2_048
const largestTimestampSeconds = 8_640_000_000_000
const timestampStyleSet = /* @__PURE__ */ new Set<string>(/* @__PURE__ */ Object.values(TimestampStyles))
// is_escapable_character in fluxer_common/js/fluxer-markdown-parser/rust/src/text.rs:184-204
const escapableCharacters = /* @__PURE__ */ new Set("[]()\\*_~`@#-|:<>")
const trailingUrlPunctuation = /* @__PURE__ */ new Set([".", ",", ";", ":", "!", "?", "'", '"'])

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
 * Inline code span parsed from one or more backticks on one line, by Fluxer's own rules
 *
 * @category Builders and formatting
 */
export interface FluxerMarkdownInlineCodeNode {
    /** Node kind discriminator */
    readonly type: "inlineCode"
    /** Code as Fluxer shows it: Spaces next to the backticks stay, and an escaped backtick loses its backslash */
    readonly code: string
}

/**
 * Fenced code block parsed from three or more backticks, by Fluxer's own rules
 *
 * @category Builders and formatting
 */
export interface FluxerMarkdownCodeBlockNode {
    /** Node kind discriminator */
    readonly type: "codeBlock"
    /** Language tag from the opening fence, or null when the fence has none or Fluxer shows that text as code */
    readonly language: string | null
    /** Code inside the fence, without the last line break, quote markers and the indentation of a list */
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
 * Safe HTTPS hyperlink parsed from a bare, angle-bracketed or Markdown masked `https://` URL
 *
 * @category Builders and formatting
 */
export interface FluxerMarkdownLinkNode {
    /** Node kind discriminator */
    readonly type: "link"
    /** Validated normalized `https://` destination URL */
    readonly href: string
    /** Original matched URL text or raw masked-link label text for display */
    readonly label: string
    /** Parsed inline formatting nodes inside a masked-link label when the label contains Markdown formatting or escapes */
    readonly children?: readonly FluxerMarkdownNode[]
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

/** Where Fluxer reads code in the whole source text */
interface CodeIndex {
    /** Code blocks and literal text in source order, which no other markup reaches into */
    readonly fixed: readonly FixedRange[]
    readonly spans: CodeSpanFinder
}

interface FixedRange {
    readonly start: number
    readonly end: number
    readonly node: FluxerMarkdownCodeBlockNode | FluxerMarkdownTextNode
}

type DelimiterPairs = ReadonlyMap<number, number>
type SpanDelimiter = "__" | "~~" | "||" | "**" | "***"
type SpanPositions = ReadonlyMap<SpanDelimiter, readonly number[]>

interface MarkdownIndex {
    readonly code: CodeIndex
    readonly brackets: DelimiterPairs
    readonly parens: DelimiterPairs
    readonly spans: SpanPositions
}

interface InlineContext {
    readonly index: MarkdownIndex
    readonly baseOffset: number
    readonly inLink: boolean
}

interface ScanMemo {
    readonly from: number
    readonly result: number
    readonly skips: readonly number[] | undefined
}

interface ScanCache {
    readonly noDelimiterAfter: Map<string, ScanMemo>
    readonly index: MarkdownIndex
    readonly baseOffset: number
    readonly inLink: boolean
    nextCloseAngle: number
    unusableStar: ScanMemo | undefined
}

const emptyPairs: DelimiterPairs = /* @__PURE__ */ new Map()
const emptySpans: SpanPositions = /* @__PURE__ */ new Map()

function createScanCache(context: InlineContext): ScanCache {
    return {
        noDelimiterAfter: new Map(),
        index: context.index,
        baseOffset: context.baseOffset,
        inLink: context.inLink,
        nextCloseAngle: -2,
        unusableStar: undefined,
    }
}

function isInsideSkippedRange(position: number, skips: readonly number[] | undefined): boolean {
    if (skips === undefined || skips.length === 0) return false
    let low = 0
    let high = skips.length >>> 1
    while (low < high) {
        const mid = (low + high) >>> 1
        if (skips[mid * 2 + 1]! <= position) low = mid + 1
        else high = mid
    }
    if (low >= skips.length >>> 1) return false
    return position >= skips[low * 2]! && position < skips[low * 2 + 1]!
}

function indexDelimiterPairs(
    input: string,
    code: CodeIndex,
): Readonly<{ brackets: DelimiterPairs; parens: DelimiterPairs; spans: SpanPositions }> {
    const trackPairs = input.includes("[") && input.includes("]")
    const trackSpans = input.includes("**") || input.includes("__") || input.includes("~~") || input.includes("||")
    if (!trackPairs && !trackSpans) return { brackets: emptyPairs, parens: emptyPairs, spans: emptySpans }
    const brackets = trackPairs ? new Map<number, number>() : emptyPairs
    const parens = trackPairs ? new Map<number, number>() : emptyPairs
    const bracketStack: number[] = []
    const parenStack: number[] = []
    const spans = new Map<SpanDelimiter, number[]>()
    const recordSpan = (delimiter: SpanDelimiter, position: number): void => {
        let list = spans.get(delimiter)
        if (list === undefined) {
            list = []
            spans.set(delimiter, list)
        }
        list.push(position)
    }
    const fixed = new FixedCursor(code, 0, input.length)
    let index = 0
    while (index < input.length) {
        const limit = fixed.startFrom(index)
        if (limit === index) {
            index = fixed.read().end
            continue
        }
        const ch = input[index]!
        const escape = escapeLength(input, index, limit)
        if (escape > 0) {
            index += escape
            continue
        }
        if (trackPairs) {
            if (ch === "[") {
                bracketStack.push(index)
                index += 1
                continue
            }
            if (ch === "]") {
                if (bracketStack.length > 0) (brackets as Map<number, number>).set(bracketStack.pop()!, index)
                index += 1
                continue
            }
            if (ch === "(") {
                parenStack.push(index)
                index += 1
                continue
            }
            if (ch === ")") {
                if (parenStack.length > 0) (parens as Map<number, number>).set(parenStack.pop()!, index)
                index += 1
                continue
            }
        }
        if (trackSpans) {
            if (ch === "*" && input[index + 1] === "*") {
                const run = countRun(input, index, "*")
                if (run >= 3) recordSpan("***", index)
                recordSpan("**", index)
                index += run
                continue
            }
            if ((ch === "_" || ch === "~" || ch === "|") && input[index + 1] === ch) {
                recordSpan((ch + ch) as "__" | "~~" | "||", index)
                index += 2
                continue
            }
        }
        index += 1
    }
    return { brackets, parens, spans }
}

function findIndexedSpan(delimiter: SpanDelimiter, minLocalPos: number, cache: ScanCache, inputLength: number): number {
    const positions = cache.index.spans.get(delimiter)
    if (positions === undefined || positions.length === 0) return -1
    const minRootPos = cache.baseOffset + minLocalPos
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
    return pos + delimiter.length <= endOffset ? pos - cache.baseOffset : -1
}

function indexCode(input: string, { blocks, literals } = findCodeBlocks(input)): CodeIndex {
    const fixed: FixedRange[] = [
        ...blocks.map(({ open: start, end, language, code }) => {
            return { start, end, node: Object.freeze({ type: "codeBlock" as const, language, code }) }
        }),
        ...literals.map(({ start, end }) => {
            return { start, end, node: Object.freeze({ type: "text" as const, value: input.slice(start, end) }) }
        }),
    ]
    return { fixed: fixed.sort((left, right) => left.start - right.start), spans: indexCodeSpans(input) }
}

/** Walks the fixed ranges of one stretch of text from left to right */
class FixedCursor {
    readonly #fixed: readonly FixedRange[]
    readonly #offset: number
    readonly #length: number
    #next = 0

    constructor(code: CodeIndex, baseOffset: number, length: number, from = 0) {
        this.#fixed = code.fixed
        this.#offset = baseOffset
        this.#length = length
        let high = this.#fixed.length
        while (this.#next < high) {
            const middle = (this.#next + high) >>> 1
            if (this.#fixed[middle]!.start < baseOffset + from) this.#next = middle + 1
            else high = middle
        }
    }

    /** Where the next range starts, or the length of the text when none is left */
    startFrom(index: number): number {
        while (this.#next < this.#fixed.length && this.#fixed[this.#next]!.start < this.#offset + index) this.#next += 1
        const start = this.#fixed[this.#next]?.start
        return start === undefined ? this.#length : Math.min(start - this.#offset, this.#length)
    }

    /** The range at an index that startFrom returned */
    read(): { readonly node: FixedRange["node"]; readonly end: number } {
        const { node, end } = this.#fixed[this.#next]!
        return { node, end: Math.min(end - this.#offset, this.#length) }
    }
}

interface FoundCode {
    /** The span, or undefined when all of the backticks are plain text */
    readonly node: FluxerMarkdownInlineCodeNode | undefined
    /** Start of the span. Backticks before it are plain text */
    readonly start: number
    /** End of the span, or of the backticks when none of them open one */
    readonly next: number
}

/**
 * Read the inline code that a run of backticks opens, up to `limit`. When Fluxer finds no end for the whole run, it shows
 * the first backtick as text and tries again with the rest
 */
function findCode(input: string, start: number, limit: number, spans: CodeSpanFinder, baseOffset: number): FoundCode {
    const run = Math.min(ticksAt(input, start), limit - start)
    for (let ticks = run; ticks > 0; ticks -= 1) {
        const open = start + run - ticks
        const close = spans.closeOf(baseOffset + open, ticks, baseOffset + limit) - baseOffset
        if (close < open) continue
        const code = unescapeInlineCode(input.slice(open + ticks, close))
        return { node: Object.freeze({ type: "inlineCode", code }), start: open, next: close + ticks }
    }
    return { node: undefined, start, next: start + run }
}

/** Length of an escape at a backslash. Fluxer escapes three or more backticks together (inline.rs:201-208) */
function escapeLength(input: string, index: number, limit: number): number {
    if (input[index] !== "\\" || index + 1 >= limit || !escapableCharacters.has(input[index + 1]!)) return 0
    const run = Math.min(ticksAt(input, index + 1), limit - index - 1)
    return run >= 3 ? run + 1 : 2
}

/** Remove the escapes Fluxer resolves inside a code span, which are only backslashes directly before a backtick
 * (unescape_inline_code in fluxer_common/js/fluxer-markdown-parser/rust/src/inline.rs:817-845)
 */
function unescapeInlineCode(code: string): string {
    return code.replace(/\\+`?/g, (run) =>
        run.endsWith("`") ? `${run.slice(0, Math.floor((run.length - 1) / 2))}\`` : run,
    )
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
    nodes.push(Object.freeze({ type: "text", value }))
}

function validateSafeHttpsUrl(candidate: string): string | undefined {
    if (!candidate.startsWith("https://")) return undefined
    // oxlint-disable-next-line no-control-regex -- rejects ASCII control characters and backslashes inside URLs
    if (/[\u0000-\u001f\u007f\s<>\\]/.test(candidate)) return undefined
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

function findBoundedAngleClose(input: string, openAngle: number): number {
    const limit = Math.min(input.length, openAngle + 2 + maxUrlLength)
    for (let cursor = openAngle + 1; cursor < limit; cursor += 1) {
        const ch = input[cursor]!
        if (ch === ">") return cursor
        const code = ch.charCodeAt(0)
        if (code <= 0x20 || code === 0x7f || ch === "<" || ch === "\\") return -1
    }
    return -1
}

function skipBareHttpsBeforeDelimiter(input: string, start: number, delimiter: string): number {
    if (!input.startsWith("https://", start)) return -1
    const minEnd = start + "https://".length
    let end = minEnd
    while (end < input.length && end - start < maxUrlLength) {
        if (input.startsWith(delimiter, end)) break
        const ch = input[end]!
        const code = ch.charCodeAt(0)
        if (code <= 0x20 || code === 0x7f || ch === "<" || ch === ">" || ch === "`") break
        end += 1
    }
    const candidate = input.slice(start, end)
    return validateSafeHttpsUrl(candidate) !== undefined ? end : -1
}

function matchAngleHttpsEnd(input: string, start: number): number {
    if (!input.startsWith("<https://", start)) return -1
    const closeAngle = findBoundedAngleClose(input, start)
    if (closeAngle === -1) return -1
    const href = validateSafeHttpsUrl(input.slice(start + 1, closeAngle))
    return href === undefined ? -1 : closeAngle + 1
}

function matchMaskedLinkSpan(
    input: string,
    start: number,
    cache: ScanCache,
): Readonly<{ href: string; label: string; nextIndex: number }> | undefined {
    if (cache.inLink) return undefined
    const rootCloseBracket = cache.index.brackets.get(cache.baseOffset + start)
    if (rootCloseBracket === undefined) return undefined
    const closeBracket = rootCloseBracket - cache.baseOffset
    if (closeBracket <= start + 1 || closeBracket + 2 >= input.length) return undefined
    const openParen = closeBracket + 1
    if (input[openParen] !== "(") return undefined

    let rawUrl: string
    let nextIndex: number
    const urlStart = openParen + 1
    if (input[urlStart] === "<") {
        if (!input.startsWith("https://", urlStart + 1)) return undefined
        const closeAngle = findBoundedAngleClose(input, urlStart)
        if (closeAngle === -1 || input[closeAngle + 1] !== ")") return undefined
        rawUrl = input.slice(urlStart + 1, closeAngle)
        nextIndex = closeAngle + 2
    } else {
        if (!input.startsWith("https://", urlStart)) return undefined
        const rootCloseParen = cache.index.parens.get(cache.baseOffset + openParen)
        if (rootCloseParen === undefined) return undefined
        const closeParen = rootCloseParen - cache.baseOffset
        if (closeParen <= urlStart || closeParen >= input.length || closeParen - urlStart > maxUrlLength) {
            return undefined
        }
        rawUrl = input.slice(urlStart, closeParen)
        nextIndex = closeParen + 1
    }

    const href = validateSafeHttpsUrl(rawUrl)
    if (href === undefined) return undefined
    const label = input.slice(start + 1, closeBracket)
    if (label.trim().length === 0) return undefined
    return { href, label, nextIndex }
}

function matchMaskedLink(
    input: string,
    start: number,
    depth: number,
    cache: ScanCache,
): TokenMatch<FluxerMarkdownLinkNode> | undefined {
    const matched = matchMaskedLinkSpan(input, start, cache)
    if (matched === undefined) return undefined
    const { href, label, nextIndex } = matched
    if (depth < maxMarkdownDepth) {
        const children = parseInline(label, depth + 1, {
            index: cache.index,
            baseOffset: cache.baseOffset + start + 1,
            inLink: true,
        })
        const hasFormatting = children.length !== 1 || children[0]!.type !== "text" || children[0]!.value !== label
        if (hasFormatting) {
            return {
                node: Object.freeze({ type: "link", href, label, children }),
                nextIndex,
            }
        }
    }
    return {
        node: Object.freeze({ type: "link", href, label }),
        nextIndex,
    }
}

/**
 * Find the delimiter that ends formatting in the middle of inline code. Fluxer looks for the end of formatting before it
 * reads code, so `**` inside code closes the bold text around it (classify_formatting in inline.rs:661-727)
 */
function delimiterInCode(input: string, start: number, end: number, delimiter: string): number {
    for (let index = start; index < end; index += input[index] === "\\" ? 2 : 1) {
        if (!input.startsWith(delimiter, index)) continue
        if (delimiter.length > 1) return index
        const run = countRun(input, index, delimiter)
        if (run === 1 && closesEmphasis(delimiter, input[index - 1], input[index + 1])) return index
        index += run - 1
    }
    return -1
}

/** can_close_single_emphasis in links.rs:1501-1526 */
function closesEmphasis(delimiter: string, before = " ", after = " "): boolean {
    const space = /[\0\s]/
    const punctuation = /[!-/:-@[-`{-~]/
    if (space.test(before)) return false
    if (punctuation.test(before) && !space.test(after) && !punctuation.test(after)) return false
    return delimiter !== "_" || space.test(after) || punctuation.test(after)
}

function findUnescapedDelimiter(
    input: string,
    start: number,
    delimiter: string,
    cache: ScanCache,
    stopAt = input.length,
): number {
    const knownMiss = cache.noDelimiterAfter.get(delimiter)
    if (knownMiss !== undefined && start >= knownMiss.from && !isInsideSkippedRange(start, knownMiss.skips)) return -1
    const fullScan = stopAt >= input.length
    const unusable = delimiter === "*" && fullScan && input[start] !== "*" ? cache.unusableStar : undefined
    if (
        unusable !== undefined &&
        start >= unusable.from &&
        start < unusable.result &&
        !isInsideSkippedRange(start, unusable.skips)
    ) {
        return unusable.result
    }
    const maxIndex = Math.min(input.length - delimiter.length, stopAt - 1)
    let index = start
    let skips: number[] | undefined
    const recordSkip = (from: number, to: number): void => {
        if (skips === undefined) skips = [from, to]
        else skips.push(from, to)
    }
    let openSingleStar = false
    const fixed = new FixedCursor(cache.index.code, cache.baseOffset, input.length, start)
    while (index <= maxIndex) {
        const limit = fixed.startFrom(index)
        if (limit === index) {
            index = fixed.read().end
            continue
        }
        const ch = input[index]!
        if (ch === "\\") {
            index += 2
            continue
        }
        if (ch === "`") {
            const span = findCode(input, index, limit, cache.index.code.spans, cache.baseOffset)
            const inside = span.node === undefined ? -1 : delimiterInCode(input, span.start, span.next, delimiter)
            if (inside !== -1 && inside <= maxIndex) return inside
            index = span.next
            continue
        }
        if (ch === "<") {
            const angleEnd = matchAngleHttpsEnd(input, index)
            if (angleEnd !== -1) {
                index = angleEnd
                continue
            }
        }
        if (ch === "h" && input.startsWith("https://", index)) {
            const bareEnd = skipBareHttpsBeforeDelimiter(input, index, delimiter)
            if (bareEnd !== -1) {
                index = bareEnd
                continue
            }
        }
        if (ch === "[" && !cache.inLink) {
            const masked = matchMaskedLinkSpan(input, index, cache)
            if (masked !== undefined) {
                index = masked.nextIndex
                continue
            }
        }
        if (
            (delimiter === "**" || delimiter === "***") &&
            (ch === "|" || ch === "~" || ch === "_") &&
            input[index + 1] === ch
        ) {
            const pair = (ch + ch) as "__" | "~~" | "||"
            const pairClose = findIndexedSpan(pair, index + 2, cache, input.length)
            if (pairClose > index + 2) {
                const nextStar =
                    delimiter === "***"
                        ? findIndexedSpan("***", index + 2, cache, input.length)
                        : findIndexedSpan("**", index + 2, cache, input.length)
                if (nextStar === -1 || pairClose < nextStar) {
                    const pairEnd = pairClose + 2
                    recordSkip(index, pairEnd)
                    index = pairEnd
                    continue
                }
            }
        }
        if (
            (delimiter === "**" || delimiter === "*") &&
            ch === "*" &&
            input[index + 1] === "*" &&
            input[index + 2] === "*" &&
            input[index + 3] !== "*"
        ) {
            if (
                index + 3 < input.length &&
                !/\s/.test(input[index + 3]!) &&
                (index === start || /\s/.test(input[index - 1]!))
            ) {
                const tripleClose = findIndexedSpan("***", index + 3, cache, input.length)
                if (tripleClose > index + 3 && !/\s/.test(input[tripleClose - 1]!)) {
                    const tripleEnd = tripleClose + 3
                    recordSkip(index, tripleEnd)
                    index = tripleEnd
                    continue
                }
            }
        }
        if (delimiter === "**" && ch === "*") {
            if (input[index + 1] !== "*") {
                if (!openSingleStar) {
                    if (index + 1 < input.length && !/\s/.test(input[index + 1]!)) openSingleStar = true
                } else if (index > start && !/\s/.test(input[index - 1]!)) {
                    openSingleStar = false
                }
                index += 1
                continue
            }
            if (openSingleStar && index > start && !/\s/.test(input[index - 1]!) && input[index + 2] === "*") {
                return index + 1
            }
            return index
        }
        if (input.startsWith(delimiter, index)) {
            if (delimiter === "*" && input[index + 1] === "*") {
                // Allow closing * inside *** only after non-whitespace, skipping even ** runs
                const run = countRun(input, index, "*")
                if (run % 2 === 1 && index > start && !/\s/.test(input[index - 1]!)) return index + run - 1
                index += run
                continue
            }
            if (delimiter === "_" && isWordCharacter(input[index + 1])) {
                index += 1
                continue
            }
            if (
                delimiter === "*" &&
                fullScan &&
                index > start &&
                /\s/.test(input[index - 1]!) &&
                (cache.unusableStar === undefined ||
                    index > cache.unusableStar.result ||
                    (index === cache.unusableStar.result && start < cache.unusableStar.from))
            ) {
                cache.unusableStar = { from: start, result: index, skips }
            }
            return index
        }
        index += 1
    }
    if (fullScan && (knownMiss === undefined || start < knownMiss.from)) {
        cache.noDelimiterAfter.set(delimiter, { from: start, result: -1, skips })
    }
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
    const children = parseInline(inner, depth + 1, {
        index: cache.index,
        baseOffset: cache.baseOffset + innerStart,
        inLink: cache.inLink,
    })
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
                const tripleClose = findUnescapedDelimiter(input, innerStart, "***", cache)
                const boldClose = findUnescapedDelimiter(input, innerStart, "**", cache)
                const hasValidTriple =
                    tripleClose !== -1 && tripleClose > innerStart && !/\s/.test(input[tripleClose - 1]!)
                const hasCandidateBold =
                    boldClose !== -1 &&
                    boldClose > innerStart &&
                    !/\s/.test(input[boldClose - 1]!) &&
                    (tripleClose === -1 || boldClose < tripleClose)
                const italicClose =
                    hasCandidateBold || hasValidTriple
                        ? findUnescapedDelimiter(
                              input,
                              innerStart,
                              "*",
                              cache,
                              hasCandidateBold ? boldClose : tripleClose,
                          )
                        : -1
                const hasEarlierInnerItalic =
                    italicClose !== -1 &&
                    italicClose > innerStart &&
                    !/\s/.test(input[italicClose - 1]!) &&
                    (tripleClose === -1 || italicClose < tripleClose)
                const hasEarlierInnerBold = hasCandidateBold && (!hasEarlierInnerItalic || boldClose < italicClose)
                if (hasEarlierInnerBold) {
                    const italicOuter = matchContainer(input, start, { delimiter: "*", type: "italic", depth }, cache)
                    if (italicOuter !== undefined) return italicOuter
                }
                if (!hasEarlierInnerItalic && hasValidTriple) {
                    const inner = parseInline(input.slice(innerStart, tripleClose), depth + 2, {
                        index: cache.index,
                        baseOffset: cache.baseOffset + innerStart,
                        inLink: cache.inLink,
                    })
                    const italicNode: FluxerMarkdownItalicNode = Object.freeze({ type: "italic", children: inner })
                    return {
                        node: Object.freeze({ type: "bold", children: Object.freeze([italicNode]) }),
                        nextIndex: tripleClose + 3,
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

function parseInline(input: string, depth: number, context: InlineContext): readonly FluxerMarkdownNode[] {
    const nodes: FluxerMarkdownNode[] = []
    const cache = createScanCache(context)
    const { inLink } = context
    let pendingText = ""
    const flushText = () => {
        if (pendingText.length === 0) return
        pushText(nodes, pendingText)
        pendingText = ""
    }
    const fixed = new FixedCursor(context.index.code, context.baseOffset, input.length)
    let index = 0
    while (index < input.length) {
        const limit = fixed.startFrom(index)
        if (limit === index) {
            const { node, end } = fixed.read()
            if (node.type === "text") pendingText += input.slice(index, end)
            else {
                flushText()
                nodes.push(node)
            }
            index = end
            continue
        }
        const ch = input[index]!
        const escape = escapeLength(input, index, limit)
        if (escape > 0) {
            pendingText += input.slice(index + 1, index + escape)
            index += escape
            continue
        }
        if (ch === "`") {
            const { node, start, next } = findCode(input, index, limit, context.index.code.spans, context.baseOffset)
            pendingText += input.slice(index, node === undefined ? next : start)
            if (node !== undefined) {
                flushText()
                nodes.push(node)
            }
            index = next
            continue
        }
        if (ch === "[" && !inLink) {
            const match = matchMaskedLink(input, index, depth, cache)
            if (match !== undefined) {
                flushText()
                nodes.push(match.node)
                index = match.nextIndex
                continue
            }
        }
        if (ch === "<") {
            const match = matchAngleToken(input, index, cache)
            if (match !== undefined && (!inLink || match.node.type !== "link")) {
                flushText()
                nodes.push(match.node)
                index = match.nextIndex
                continue
            }
        }
        if (!inLink && ch === "h" && input.startsWith("https://", index)) {
            const match = matchBareHttpsLink(input, index)
            if (match !== undefined) {
                flushText()
                nodes.push(match.node)
                index = match.nextIndex
                continue
            }
        }
        if (ch === "*" || ch === "_" || ch === "~" || ch === "|") {
            const match = matchFormatting(input, index, depth, cache)
            if (match !== undefined) {
                flushText()
                nodes.push(match.node)
                index = match.nextIndex
                continue
            }
        }
        pendingText += ch
        index += 1
    }
    flushText()
    return Object.freeze(nodes)
}

/**
 * Parse Fluxer message Markdown into a deeply frozen, SSR-safe AST supporting bold, italic, underline, strikethrough,
 * spoilers, inline code, fenced code blocks, user/role/channel mentions, timestamps, custom emojis and safe HTTPS links
 * including Markdown masked links.
 * Code follows Fluxer's parser: A fence that never closes, code without a visible character and code across lines in one
 * pair of backticks stay text, and formatting such as bold ends at its mark even inside inline code.
 * Quote, list, heading and table markers stay in the text, because the tree holds no nodes for them.
 * Unsafe URI schemes such as javascript:, data: or http: remain plain text nodes.
 * Throws ConfigurationError when input is not a string
 *
 * @category Builders and formatting
 */
export function parseFluxerMarkdown(input: string): readonly FluxerMarkdownNode[] {
    if (typeof input !== "string") throw new ConfigurationError("message", "Fluxer Markdown input must be a string")
    if (input.length === 0) return Object.freeze([])
    const code = indexCode(input)
    const { brackets, parens, spans } = indexDelimiterPairs(input, code)
    return parseInline(input, 0, {
        index: { code, brackets, parens, spans },
        baseOffset: 0,
        inLink: false,
    })
}

/** A stretch of the source text */
export interface SourceRange {
    readonly start: number
    readonly end: number
}

const tokenPatterns = {
    "<": /<(?:@[!&]?|#|t:|a?:[\w-]+:|https?:\/\/)[^<>\s]*>/y,
    h: /https?:\/\/[^\s<>]+/y,
    f: /fluxer:\/\/[^\s<>]+/y,
}

/**
 * Find the markup outside code blocks that loses its meaning when it is cut: Inline code, links, mentions, custom emoji,
 * timestamps, escapes and runs of backticks. The ranges are in source order and never overlap
 */
export function findMarkdownTokens(input: string, blocks: readonly CodeBlockRange[]): readonly SourceRange[] {
    const code = indexCode(input, { blocks, spoilers: [], literals: [] })
    const { brackets, parens } = indexDelimiterPairs(input, code)
    const fixed = new FixedCursor(code, 0, input.length)
    const tokenEnd = (index: number, limit: number): number => {
        const ch = input[index]!
        if (ch === "`") return findCode(input, index, limit, code.spans, 0).next
        if (ch === "\\") return index + escapeLength(input, index, limit)
        if (ch === "[") {
            const label = brackets.get(index)
            const target = label !== undefined && input[label + 1] === "(" ? parens.get(label + 1) : undefined
            if (target !== undefined && target < limit) return target + 1
        }
        if (ch !== "<" && ch !== "h" && ch !== "f") return index
        const pattern = tokenPatterns[ch]
        pattern.lastIndex = index
        return Math.min(pattern.test(input) ? pattern.lastIndex : index, limit)
    }
    const tokens: SourceRange[] = []
    let index = 0
    while (index < input.length) {
        const limit = fixed.startFrom(index)
        const end = limit === index ? fixed.read().end : tokenEnd(index, limit)
        if (end > index && limit > index) tokens.push({ start: index, end })
        index = Math.max(end, index + 1)
    }
    return tokens
}

/**
 * The text with everything that hides a mention from Fluxer replaced by spaces of the same length: Code, escapes, plain
 * links and text that Fluxer shows without any markup
 */
export function blankLiteralMarkdown(input: string): string {
    const code = indexCode(input)
    const fixed = new FixedCursor(code, 0, input.length)
    let output = ""
    let index = 0
    while (index < input.length) {
        const limit = fixed.startFrom(index)
        let end = index
        if (limit === index) end = fixed.read().end
        else if (input[index] === "`") end = findCode(input, index, limit, code.spans, 0).next
        else if (input[index] === "\\") end = index + escapeLength(input, index, limit)
        else if (input[index] === "h") {
            tokenPatterns.h.lastIndex = index
            if (tokenPatterns.h.test(input)) end = Math.min(tokenPatterns.h.lastIndex, limit)
        }
        output += end > index ? " ".repeat(end - index) : input[index]!
        index = Math.max(end, index + 1)
    }
    return output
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
    const cache = createScanCache({
        index: { code: indexCode(text), brackets: emptyPairs, parens: emptyPairs, spans: emptySpans },
        baseOffset: 0,
        inLink: false,
    })
    const { code } = cache.index
    const fixed = new FixedCursor(code, 0, text.length)
    let index = 0
    while (index < text.length) {
        const limit = fixed.startFrom(index)
        if (limit === index) {
            const { end } = fixed.read()
            output += text.slice(index, end)
            index = end
            continue
        }
        const ch = text[index]!
        const escape = escapeLength(text, index, limit)
        if (escape > 0) {
            output += text.slice(index, index + escape)
            index += escape
            continue
        }
        if (ch === "`") {
            const { next } = findCode(text, index, limit, code.spans, 0)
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
