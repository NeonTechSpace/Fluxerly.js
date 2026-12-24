/**
 * Zero-dependency SSR-safe Fluxer Markdown AST parser and mention resolver.
 * Invariant: Untrusted Markdown produces frozen AST nodes without HTML synthesis, unsafe URI schemes stay inert text,
 * recursion depth is bounded, and all scanning runs in linear or tightly bounded time with zero Node or Effect imports.
 * Implements [SDK contracts: Validation requirements](/docs/SDK-CONTRACTS.md#validation-requirements)
 */
import { ConfigurationError } from "#sdk/errors"
import { inputId, record } from "./decode/primitives.js"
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

type BacktickIndex = ReadonlyMap<number, readonly number[]>
type DelimiterPairs = ReadonlyMap<number, number>
type SpanDelimiter = "__" | "~~" | "||" | "**" | "***"
type SpanPositions = ReadonlyMap<SpanDelimiter, readonly number[]>

interface MarkdownIndex {
    readonly backticks: BacktickIndex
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

function findRootCodeClose(
    inputLength: number,
    rootStart: number,
    tickCount: number,
    backticks: BacktickIndex,
): number {
    if (tickCount === 0) return -1
    const positions = backticks.get(tickCount)
    if (positions === undefined || positions.length === 0) return -1
    const minRootPos = rootStart + tickCount
    let low = 0
    let high = positions.length
    while (low < high) {
        const mid = (low + high) >>> 1
        if (positions[mid]! < minRootPos) low = mid + 1
        else high = mid
    }
    if (low >= positions.length) return -1
    const pos = positions[low]!
    return pos + tickCount <= inputLength ? pos : -1
}

function indexDelimiterPairs(
    input: string,
    backticks: BacktickIndex,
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
    let index = 0
    while (index < input.length) {
        const ch = input[index]!
        if (ch === "\\" && index + 1 < input.length && escapableCharacters.has(input[index + 1]!)) {
            index += 2
            continue
        }
        if (ch === "`") {
            const tickCount = countRun(input, index, "`")
            const close = findRootCodeClose(input.length, index, tickCount, backticks)
            index = close !== -1 ? close + tickCount : index + tickCount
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

/**
 * Index the positions that can close a code span by delimiter length. A one-backtick span treats a backslash as an
 * escape, so a backtick after an odd number of them closes nothing, while longer delimiters ignore backslashes
 * (fluxer_common/js/fluxer-markdown-parser/rust/src/inline.rs:654-710 and scan.rs:523-575)
 */
function indexBacktickRuns(input: string): BacktickIndex {
    const runs = new Map<number, number[]>()
    const recordRun = (count: number, position: number): void => {
        const list = runs.get(count)
        if (list === undefined) runs.set(count, [position])
        else list.push(position)
    }
    let index = 0
    while (index < input.length) {
        const found = input.indexOf("`", index)
        if (found === -1) break
        const count = countRun(input, found, "`")
        let backslashes = 0
        while (input[found - backslashes - 1] === "\\") backslashes += 1
        const escaped = backslashes % 2
        if (count - escaped === 1) recordRun(1, found + escaped)
        if (count > 1) recordRun(count, found)
        index = found + count
    }
    return runs
}

/** Remove the escapes Fluxer resolves inside a code span, which are only backslashes directly before a backtick
 * (unescape_inline_code in fluxer_common/js/fluxer-markdown-parser/rust/src/inline.rs:817-845)
 */
function unescapeInlineCode(code: string): string {
    return code.replace(/\\+`?/g, (run) =>
        run.endsWith("`") ? `${run.slice(0, Math.floor((run.length - 1) / 2))}\`` : run,
    )
}

function findCodeClose(start: number, tickCount: number, cache: ScanCache, inputLength: number): number {
    if (tickCount === 0) return -1
    const positions = cache.index.backticks.get(tickCount)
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
        node: Object.freeze({ type: "inlineCode", code: unescapeInlineCode(code) }),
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
    while (index <= maxIndex) {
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
    let index = 0
    while (index < input.length) {
        const ch = input[index]!
        if (ch === "\\" && index + 1 < input.length && escapableCharacters.has(input[index + 1]!)) {
            pendingText += input[index + 1]!
            index += 2
            continue
        }
        if (ch === "`") {
            const tickCount = countRun(input, index, "`")
            const match = matchCode(input, index, tickCount, cache)
            if (match !== undefined) {
                flushText()
                nodes.push(match.node)
                index = match.nextIndex
                continue
            }
            pendingText += input.slice(index, index + tickCount)
            index += tickCount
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
 * Unsafe URI schemes such as javascript:, data: or http: remain plain text nodes.
 * Throws ConfigurationError when input is not a string
 *
 * @category Builders and formatting
 */
export function parseFluxerMarkdown(input: string): readonly FluxerMarkdownNode[] {
    if (typeof input !== "string") throw new ConfigurationError("message", "Fluxer Markdown input must be a string")
    if (input.length === 0) return Object.freeze([])
    const backticks = indexBacktickRuns(input)
    const { brackets, parens, spans } = indexDelimiterPairs(input, backticks)
    return parseInline(input, 0, {
        index: { backticks, brackets, parens, spans },
        baseOffset: 0,
        inLink: false,
    })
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
        index: { backticks: indexBacktickRuns(text), brackets: emptyPairs, parens: emptyPairs, spans: emptySpans },
        baseOffset: 0,
        inLink: false,
    })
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
