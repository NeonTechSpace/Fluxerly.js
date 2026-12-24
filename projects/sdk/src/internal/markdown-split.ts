/**
 * Split Markdown between messages without changing what Fluxer shows as code.
 * Invariant: Every piece is one stretch of the source between an added opening and an added closing, so the stretches
 * join back to the source. A stretch that ends inside a code block closes its fence, and the next one opens it again.
 * Implements [SDK contracts: Validation requirements](/docs/SDK-CONTRACTS.md#validation-requirements)
 */
import { findMarkdownTokens } from "./markdown.js"
import {
    closesFence,
    codeBlockLines,
    findCodeBlocks,
    firstVisible,
    hasVisibleText,
    startsBlock,
    type CodeBlockRange,
    type SpoilerRange,
} from "./markdown-code.js"

/** A language tag longer than this is a title or a mistake, and repeating it would leave little room for code */
const longestRepeatedLanguage = 64

/** How good a place for a cut is. The best place wins, and among equals the one that fills the piece most */
const Cut = {
    /** Leaves a piece or a part of a block without visible text */
    Empty: 0,
    /** Inside something that would fit into the next piece as a whole */
    Inside: 1,
    InsideSpace: 2,
    /** Between two characters of a word */
    Word: 3,
    /** Next to a link, a mention or another token */
    Token: 4,
    Space: 5,
    /** After a line, or next to a code block */
    Line: 6,
} as const
/** Taken off a cut that would give the text after it a new meaning, such as a list item in the middle of a sentence */
const riskyCut = 1.5

interface CutPlace {
    readonly rank: number
    /** Added to the end of the piece before the cut */
    readonly close: string
    /** Added to the start of the piece after the cut */
    readonly reopen: string
}

/** What a cut needs because of the block spoiler around it, before the text or the code block itself is looked at */
interface OuterPlace {
    readonly close: string
    readonly reopen: string
    /** Whether the spoiler would fit into the next piece as a whole */
    readonly inside: boolean
    /** Whether the piece holds visible text before the cut */
    readonly visible: boolean
}

/** Something to keep whole when it fits: A code block or a block spoiler, from the start of its line */
interface Unit<A> {
    readonly from: number
    readonly end: number
    readonly fits: boolean
    readonly range: A
}

/** Visible characters of one stretch of the source. A cut needs some on both sides, or Fluxer shows the bare fences */
class VisibleText {
    readonly #start: number
    readonly #value: string
    /** End of the last visible character */
    readonly end: number
    #from = -1
    #first = -1

    constructor(content: string, start: number, end: number, quoted: boolean) {
        this.#start = start
        const value = content.slice(start, end)
        this.#value = quoted ? value.replace(/^[ \t\r]*>/gm, (marker) => " ".repeat(marker.length)) : value
        let last = value.length
        while (last > 0 && !hasVisibleText(this.#value[last - 1]!)) last -= 1
        this.end = start + last
    }

    /** Whether something is visible between two positions */
    between(from: number, to: number): boolean {
        if (from !== this.#from) {
            this.#from = from
            const found = firstVisible(this.#value.slice(Math.max(0, from - this.#start)))
            this.#first = found === -1 ? Infinity : Math.max(from, this.#start) + found
        }
        return this.#first < to
    }
}

const isIndent = (lead: string) => /^[ \t\r]*$/.test(lead)

/** How many ranges end at or before a position, from ranges in source order that do not overlap */
function countBefore(ranges: readonly { readonly end: number }[], position: number): number {
    let low = 0
    let high = ranges.length
    while (low < high) {
        const middle = (low + high) >>> 1
        if (ranges[middle]!.end <= position) low = middle + 1
        else high = middle
    }
    return low
}

function lastBefore<A extends { readonly end: number }>(ranges: readonly A[], position: number): A | undefined {
    return ranges[countBefore(ranges, position) - 1]
}

/** The range that holds a position strictly inside it */
function around<A extends { readonly end: number }>(
    ranges: readonly A[],
    position: number,
    startOf: (range: A) => number,
): A | undefined {
    const found = ranges[countBefore(ranges, position)]
    return found !== undefined && startOf(found) < position ? found : undefined
}

/**
 * Split well-formed Markdown into pieces of at most maxLength UTF-16 units, or return undefined when the added fences
 * leave no room for text
 */
export function splitMarkdown(
    content: string,
    maxLength: number,
    segments: Intl.Segments,
): readonly string[] | undefined {
    const { blocks, spoilers } = findCodeBlocks(content, true)
    const tokens = findMarkdownTokens(content, blocks)
    // Candidates of one piece mostly share a line, so its start and its first backtick are looked up once
    let line = { start: 0, end: 0, tick: -1 }
    const lineOf = (at: number) => {
        if (at <= line.start || at > line.end)
            line = { start: content.lastIndexOf("\n", at - 1) + 1, end: at, tick: -1 }
        return line
    }
    const lineStart = (at: number) => (at === 0 ? 0 : lineOf(at).start)
    const hasTickBefore = (at: number): boolean => {
        const current = lineOf(at)
        if (current.tick === -1) {
            const found = content.indexOf("`", current.start)
            current.tick = found === -1 ? Infinity : found
        }
        return current.tick < at
    }
    const whole = new VisibleText(content, 0, content.length, false)
    const codeTexts = new Map<CodeBlockRange, VisibleText>()
    const codeOf = (block: CodeBlockRange): VisibleText => {
        const known = codeTexts.get(block)
        if (known !== undefined) return known
        const created = new VisibleText(content, block.body, block.close, block.quote !== "")
        codeTexts.set(block, created)
        return created
    }
    /** End of the line that opens a block */
    const openingEnd = (block: CodeBlockRange) => {
        const end = content.indexOf("\n", block.open)
        return end === -1 ? content.length : end
    }
    /** Quote markers and indentation before a position belong to what follows them */
    const withMarkers = (at: number) => (/^[ \t\r>]*$/.test(content.slice(lineStart(at), at)) ? lineStart(at) : at)
    const linesIn = (block: CodeBlockRange) => content.slice(block.body, block.close).split("\n").length - 1
    const blockUnits = blocks.map((range): Unit<CodeBlockRange> => {
        const from = withMarkers(
            range.quote !== "" || isIndent(range.lead) ? range.open - range.lead.length : range.open,
        )
        const room = maxLength - (range.spoiler === undefined ? 0 : spoilerOpening(range.spoiler).length + 3)
        return { from, end: range.end, fits: range.end - from <= room && linesIn(range) <= codeBlockLines, range }
    })
    const spoilerUnits = spoilers.map((range): Unit<SpoilerRange> => {
        const from = withMarkers(range.open)
        return { from, end: range.close + 2, fits: range.close + 2 - from <= maxLength, range }
    })
    const edges = new Set([...blockUnits, ...spoilerUnits].flatMap(({ from, end }) => [from, end]))
    const fences = new Set(blocks.map(({ open }) => open))
    const tokenEdges = new Set(tokens.flatMap(({ start, end }) => [start, end]))

    /** Where the piece that starts here has to end so that Fluxer still searches far enough for the closing fence */
    const tallBlocks = blocks.filter((block) => linesIn(block) > codeBlockLines)
    const lineLimit = (start: number): number => {
        const block = tallBlocks.find(({ close }) => close > start)
        if (block === undefined) return Infinity
        let at = Math.max(start, block.body)
        for (let line = 0; line < codeBlockLines; line += 1) {
            at = content.indexOf("\n", at) + 1
            if (at === 0 || at >= block.close) return Infinity
        }
        return at
    }

    /** Whether a cut on the closing line of a block would leave out the text that makes Fluxer read that fence as it does */
    const breaksClosingFence = (at: number): boolean => {
        const block = lastBefore(blocks, at)
        if (block === undefined || openingEnd(block) > block.close) return false
        const trailing = content.slice(block.end, at)
        if (trailing.includes("\n")) return false
        if (block.end - block.close > block.fence) return !hasVisibleText(trailing)
        return trailing !== "" && !closesFence(content.slice(block.close, at), block.fence)
    }

    const meansSomethingElse = (at: number): boolean => {
        if (edges.has(at)) return false
        const middle = content[at - 1] !== "\n"
        const after = content.slice(at, at + maxLength)
        const [rest = ""] = after.split("\n", 1)
        const [text = ""] = after.trimStart().split("\n", 1)
        if (text.startsWith("||") && !text.includes("||", 2)) return true
        if (middle && startsBlock.test(text)) return true
        const fence = rest.indexOf("```")
        if (fence === -1) return false
        return !fences.has(at + fence) || (middle && hasTickBefore(at))
    }

    /** A cut between text, where `outer` holds what a spoiler around it needs */
    const placeInText = (at: number, outer: OuterPlace): CutPlace => {
        const newLine = content[at - 1] === "\n"
        const space = /\s/.test(content[at - 1]!)
        const { close, reopen } = outer
        if (!outer.visible) return { rank: Cut.Empty, close, reopen }
        const token = around(tokens, at, (range) => range.start)
        if (outer.inside || (token !== undefined && token.end - token.start <= maxLength))
            return { rank: space ? Cut.InsideSpace : Cut.Inside, close, reopen }
        if (newLine || edges.has(at)) return { rank: Cut.Line, close, reopen }
        return { rank: space ? Cut.Space : tokenEdges.has(at) ? Cut.Token : Cut.Word, close, reopen }
    }

    /** A cut inside a code block or on its opening line, or undefined where it would break a fence */
    const placeInBlock = (block: Unit<CodeBlockRange>, start: number, at: number, outer: OuterPlace) => {
        const { open, body, close: end, fence, language, quote, lead } = block.range
        const newLine = content[at - 1] === "\n"
        const inside = outer.inside || (block.fits && start <= block.from)
        const space = /\s/.test(content[at - 1]!)
        const rank = inside ? (space ? Cut.InsideSpace : Cut.Inside) : newLine ? Cut.Line : space ? Cut.Space : Cut.Word
        if (at <= open) {
            // Text before a fence on a quoted line needs the marker again, or the fence would leave the quote
            if (at <= open - lead.length || isIndent(lead)) return undefined
            return { rank, close: outer.close, reopen: outer.reopen === "" ? quote : outer.reopen }
        }
        if (at <= body || at > end) return undefined
        if (quote !== "" && !newLine && /^[ \t\r]*(?:> ?)?$/.test(content.slice(lineStart(at), at))) return undefined
        const opening = body === open + fence && at <= openingEnd(block.range)
        // A backtick next to the cut would join the added fence or end the block early
        if (!newLine && (content[at - 1] === "`" || (opening && content[at] === "`"))) return undefined
        const ticks = "`".repeat(fence)
        const tag = language !== null && language.length <= longestRepeatedLanguage ? language : ""
        // Code that starts and ends on one line has to do so in every piece
        const fenceAgain =
            opening && openingEnd(block.range) >= end
                ? ticks
                : `${isIndent(lead) ? lead : ""}${ticks}${tag}\n${newLine ? "" : quote}`
        const code = codeOf(block.range)
        const visible = outer.visible && code.between(Math.max(start, body), at) && at < code.end
        const lineBreak = opening ? "" : newLine ? quote : `\n${quote}`
        const { spoiler } = block.range
        return {
            rank: visible ? rank : Cut.Empty,
            close: `${lineBreak}${ticks}${outer.close}`,
            reopen: `${spoiler === undefined ? "" : spoilerOpening(spoiler)}${quote}${fenceAgain}`,
        }
    }

    const place = (start: number, at: number): CutPlace | undefined => {
        let outer: OuterPlace = { close: "", reopen: "", inside: false, visible: whole.between(start, at) }
        const spoiler = around(spoilerUnits, at, ({ from }) => from)
        if (spoiler !== undefined) {
            const { open, close, quote } = spoiler.range
            if (at <= open + 2 || at > close) return undefined
            outer = {
                close: `\n${quote}||`,
                reopen: spoilerOpening(spoiler.range) + (content[at - 1] === "\n" ? "" : quote),
                inside: spoiler.fits && start <= spoiler.from,
                visible:
                    hasVisibleText(content.slice(Math.max(start, open + 2), at)) &&
                    hasVisibleText(content.slice(at, close)),
            }
        }
        const block = around(blockUnits, at, ({ from }) => from)
        return block === undefined ? placeInText(at, outer) : placeInBlock(block, start, at, outer)
    }

    const pieces: string[] = []
    let reopen = ""
    let start = 0
    // The end of a single visible character longer than a piece, which is cut between its code points
    let clusterEnd = 0
    while (start < content.length) {
        const room = maxLength - reopen.length
        const last = Math.min(start + room, lineLimit(start))
        if (last >= content.length) {
            pieces.push(reopen + content.slice(start))
            break
        }
        let best: (CutPlace & { readonly at: number }) | undefined
        /** Keep a place that beats the best one so far */
        const consider = (at: number): void => {
            const found = place(start, at)
            if (found === undefined || at - start + found.close.length > room) return
            let { rank } = found
            if (rank > Cut.Inside && breaksClosingFence(at)) rank = Cut.Inside
            else if (rank >= Cut.Word && found.close === "" && meansSomethingElse(at)) rank -= riskyCut
            if (rank > (best?.rank ?? -1)) best = { ...found, rank, at }
        }
        for (let at = last; at > start && last >= clusterEnd && (best?.rank ?? -1) < Cut.Line; at -= 1) {
            const before = content[at - 1]!
            const reachable =
                before === "\n" || edges.has(at)
                    ? Cut.Line
                    : /\s/.test(before)
                      ? Cut.Space
                      : tokenEdges.has(at)
                        ? Cut.Token
                        : Cut.Word
            if (reachable <= (best?.rank ?? -1)) continue
            const cluster = segments.containing(at)!
            if (cluster.index === at) consider(at)
            else if (cluster.index > start) at = cluster.index + 1
            else {
                clusterEnd = cluster.index + cluster.segment.length
                break
            }
        }
        for (let at = last; at > start && best === undefined; at -= 1)
            if (!/[\ud800-\udbff]/.test(content[at - 1]!)) consider(at)
        if (best === undefined) return undefined
        const cut: CutPlace & { readonly at: number } = best
        pieces.push(reopen + content.slice(start, cut.at) + cut.close)
        reopen = cut.reopen
        start = cut.at
    }
    return pieces
}

const spoilerOpening = ({ quote }: SpoilerRange) => `${quote}||\n`
