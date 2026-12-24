/**
 * What Fluxer shows as code: Fenced blocks and inline spans, by position in the source text.
 * Follows fluxer_common/js/fluxer-markdown-parser/rust/src/{block,parser,inline,scan,links,text}.rs at dceea4e2, reduced
 * to the structure that decides where code starts and ends. Quotes, lists, tables, spoilers and paragraphs matter only
 * because they change which fences count.
 * Invariant: Zero Node.js and Effect imports, and every scan stays linear in the text for each fence length it contains.
 * Implements [SDK contracts: Validation requirements](/docs/SDK-CONTRACTS.md#validation-requirements)
 */

/** Most lines Fluxer searches for the closing fence of a block (MAX_CODE_BLOCK_SEARCH_LINES in constants.rs) */
export const codeBlockLines = 1_000
/** Most UTF-8 bytes Fluxer searches for the end of an inline code span (MAX_LINE_LENGTH in constants.rs) */
export const codeSpanBytes = 4_096

/** Fence languages that keep further words on the opening line out of the code (links.rs:1283-1490) */
const languagesWithTitle = /* @__PURE__ */ new Set(
    "ada agda ansi adoc ansible asciidoc asm awk bash bat batch c c# c++ caddy capnp cedar cedarschema cfg cl clj cljc cljs clojure cmake cmd cobol commonlisp conf config cpp cs csharp css cts cxx d dart devicetree diff docker dockerfile dot dts dtsi ecmascript elisp elixir elm erlang erl ex exs f# fish fs fsharp fsi fsx gleam glsl go gql graphql graphqls groovy h haskell hh hcl hrl hs html htm hpp hxx idris ini j2 java javascript jinja jinja2 jq js json json5 jsonc julia jl jsx katex kt kotlin kts ksh latex lean lisp log lua markdown matlab meson md mdown mjs mkdn ml mli mm mts nasm nginx ninja nix node obj-c objective-c objc ocaml patch pbtxt perl pgsq pgsql php plain plaintext pl plist pm postgres postgresql postscript proto protobuf ps ps1 psd1 psm1 psql pwsh powershell prolog py py3 python python3 query r rb rego res rescript resi ron rq rs ruby rust scala scheme scss sh shell shellscript solidity sparql sql ss svg sv svh svelte swift terraform tex text textproto tf tfvars thrift tla tlaplus toml ts tsx txt typescript typst vb vbnet verilog vhdl vhd vim viml vimscript vue xml yaml yml zig zshell zsh".split(
        " ",
    ),
)

/** A character Fluxer counts as visible (has_visible_content in text.rs:166-193) */
const visibleCharacter =
    // oxlint-disable-next-line no-misleading-character-class -- lists single code points, not characters joined by them
    /[^\s\0\u0085\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2069\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\u{e0100}-\u{e01ef}]/u

/** Whether Fluxer shows anything for this text. Code without a visible character is not code to Fluxer */
export function hasVisibleText(value: string): boolean {
    return visibleCharacter.test(value)
}

/** Index of the first character Fluxer shows, or -1 */
export function firstVisible(value: string): number {
    return value.search(visibleCharacter)
}

/** One fenced block that Fluxer shows as code. Every number is an index in the source text */
export interface CodeBlockRange {
    /** Start of the opening fence */
    readonly open: number
    /** Start of the code, after the opening line, or directly after the fence when code follows it on that line */
    readonly body: number
    /** Start of the closing fence */
    readonly close: number
    /** End of the closing fence */
    readonly end: number
    /** Backticks in the opening fence */
    readonly fence: number
    /** The language tag, or null when the opening line holds none */
    readonly language: string | null
    /** The code as shown, without quote markers, list indentation and the last line break */
    readonly code: string
    /** Quote marker that starts every line of the block, or "" outside a one-line quote */
    readonly quote: string
    /** Text between the start of the line, after any quote marker, and the opening fence */
    readonly lead: string
    /** The block spoiler around the block */
    readonly spoiler: SpoilerRange | undefined
}

/** One block spoiler that starts a line with `||` and ends on a later line */
export interface SpoilerRange {
    /** Start of the opening marker */
    readonly open: number
    /** Start of the closing marker */
    readonly close: number
    /** Quote marker that starts every line of the spoiler, or "" outside a one-line quote */
    readonly quote: string
}

/** The start of a line that Fluxer reads as something other than a paragraph */
export const startsBlock = /^[ \t\r]*(?:-#|#{1,4} |```|(?:>>)?> |[*-] |[0-9]+\. )/

interface Line {
    readonly start: number
    readonly end: number
}

interface ScanContext {
    /** Whether `> ` starts a quote here */
    readonly quotes: boolean
    /** Whether `>>> ` starts a quote here */
    readonly longQuotes: boolean
    readonly quote: string
    readonly spoiler: SpoilerRange | undefined
    readonly unsplit: boolean
}

interface ScannedBlock {
    readonly block: CodeBlockRange
    /** The first line not read yet, or the closing line when text follows the block on it */
    readonly next: number
    readonly rest: Line | undefined
}

const trimLeft = (value: string) => value.replace(/^[ \t\r]+/, "")
/** Read from the end, because a pattern would start again at every space inside the text */
function trimEnds(value: string): string {
    let end = value.length
    while (end > 0 && " \t\r".includes(value[end - 1]!)) end -= 1
    return trimLeft(value.slice(0, end))
}

/** Backticks in a row from this index on */
export function ticksAt(value: string, at: number): number {
    let end = at
    while (value[end] === "`") end += 1
    return end - at
}

/** The first fence whose backslashes do not escape it (find_unescaped_fence in block.rs) */
function unescapedFence(line: string): number {
    for (let at = line.indexOf("```"); at !== -1; at = line.indexOf("```", at + 1)) {
        let slashes = 0
        while (line[at - slashes - 1] === "\\") slashes += 1
        if (slashes % 2 === 0) return at
    }
    return -1
}

/** Whether a line ends a block opened with this many backticks (find_closing_fence in block.rs) */
export function closesFence(line: string, fence: number): boolean {
    const ticks = "`".repeat(fence)
    const at = line.indexOf(ticks)
    if (at === -1) return false
    const end = at + ticksAt(line, at)
    return end === line.length || /[\0 \t]/.test(line[end]!) || line.includes(ticks, end)
}

/** Whether a fence later on the line would sit inside inline code (has_open_inline_code in links.rs) */
function opensInlineCode(prefix: string): boolean {
    let open = 0
    for (const { length } of prefix.match(/`+/g) ?? [])
        if (open === 0) open = length
        else if (open === length) open = 0
    return open !== 0
}

/** The language tag of an opening line, or null when Fluxer shows that text as code (has_valid_code_fence_language) */
function fenceLanguage(info: string): string | null {
    if (/^[\0 \t\r]/.test(info)) return null
    const language = trimEnds(info)
    const [primary = ""] = language.split(/[ \t]/)
    if (!/^[A-Za-z0-9_+.#/-]+$/.test(primary)) return null
    return primary === language || languagesWithTitle.has(primary.toLowerCase()) ? language : null
}

function listItem(line: string): { readonly ordered: boolean; readonly level: number } | undefined {
    const match = /^( *)(?:[*-]|([0-9]+)\.) /.exec(line)
    return match === null ? undefined : { ordered: match[2] !== undefined, level: Math.floor(match[1]!.length / 2) }
}

function tableCells(line: string): readonly string[] {
    const cells = line.replace(/^\|/, "").replace(/\|$/, "")
    return cells === "" ? [] : cells.replaceAll("\\|", "\0").split("|")
}

const isTableRow = (line: string) => line.includes("|") && !/^(?:[#>*-]|[0-9].{0,2}\.)/.test(line)

/** What the block structure of a source text decides, each list in source order */
export interface CodeBlockFindings {
    readonly blocks: readonly CodeBlockRange[]
    readonly spoilers: readonly SpoilerRange[]
    /** Text that Fluxer shows character for character, such as the rest of a message after a block spoiler without an end */
    readonly literals: readonly LiteralRange[]
}

/** Text shown without any markup, by index in the source text */
export interface LiteralRange {
    readonly start: number
    readonly end: number
}

/**
 * Find every fenced code block in source order.
 * Text that is still going to be split ignores the two rules that depend on the length of one message: The line limit of
 * the closing-fence search, and a block spoiler without an end that turns the rest of its message into plain text
 */
export function findCodeBlocks(source: string, unsplit = false): CodeBlockFindings {
    const found = { blocks: [] as CodeBlockRange[], spoilers: [] as SpoilerRange[], literals: [] as LiteralRange[] }
    if (!/```|\|\||-#|>>>/.test(source)) return found
    const lines: Line[] = []
    for (let start = 0; start < source.length;) {
        const feed = source.indexOf("\n", start)
        const end = feed === -1 ? source.length : feed
        lines.push({ start, end: feed !== -1 && end > start && source[end - 1] === "\r" ? end - 1 : end })
        start = end + 1
    }
    scanLines(source, lines, { quotes: true, longQuotes: true, quote: "", spoiler: undefined, unsplit }, found)
    return found
}

function scanLines(
    source: string,
    lines: Line[],
    context: ScanContext,
    found: {
        readonly blocks: CodeBlockRange[]
        readonly spoilers: SpoilerRange[]
        readonly literals: LiteralRange[]
    },
): void {
    const textOf = (line: Line) => source.slice(line.start, line.end)
    /** The last search for each fence length, whose answer holds for every line up to its result */
    const searches = new Map<number, { readonly from: number; readonly at: number }>()
    const closingLine = (from: number, fence: number): number => {
        const known = searches.get(fence)
        if (known !== undefined && from >= known.from && from <= known.at) return known.at
        let at = from
        while (at < lines.length && !closesFence(textOf(lines[at]!), fence)) at += 1
        searches.set(fence, { from, at })
        return at
    }
    const startsQuote = (trimmed: string) =>
        (context.longQuotes && trimmed.startsWith(">>> ")) || (context.quotes && trimmed.startsWith("> "))

    /** scan_code_block in block.rs. The line can be the part of a source line that starts at a fence */
    const codeBlock = (index: number, line: Line): ScannedBlock | undefined => {
        const text = textOf(line)
        const trimmed = trimLeft(text)
        const indent = text.slice(0, text.length - trimmed.length)
        const fence = ticksAt(trimmed, 0)
        if (fence < 3) return undefined
        const ticks = "`".repeat(fence)
        const info = trimmed.slice(fence)
        const open = line.start + indent.length
        const shared = {
            open,
            fence,
            quote: context.quote,
            lead: source.slice(lines[index]!.start, open),
            spoiler: context.spoiler,
        }
        const sameLine = info.indexOf(ticks)
        if (sameLine !== -1) {
            const code = info.slice(0, sameLine)
            if (!hasVisibleText(code)) return undefined
            const close = open + fence + sameLine
            const end = close + fence
            const rest = end < line.end ? { start: end, end: line.end } : undefined
            return {
                block: { ...shared, body: open + fence, close, end, language: null, code },
                next: rest === undefined ? index + 1 : index,
                rest,
            }
        }
        const last = closingLine(index + 1, fence)
        if (last >= lines.length || (!context.unsplit && last - index - 1 > codeBlockLines)) return undefined
        const language = fenceLanguage(info)
        const code: string[] = language === null && info !== "" ? [info] : []
        const unindent = (value: string) =>
            indent !== "" && value.startsWith(indent) ? value.slice(indent.length) : value
        for (let at = index + 1; at < last; at += 1) code.push(unindent(textOf(lines[at]!)))
        const closing = textOf(lines[last]!)
        const at = closing.indexOf(ticks)
        const before = unindent(closing.slice(0, at))
        if (before !== "") code.push(before)
        const shown = code.join("\n")
        if (!hasVisibleText(shown)) return undefined
        // Text after the fence belongs to the message again, and so do backticks beyond the length of the opening fence
        const run = ticksAt(closing, at)
        const trailing = closing.slice(at + run)
        const close = lines[last]!.start + at
        const end = close + (trimEnds(trailing) === "" ? fence : run)
        const rest =
            trimEnds(source.slice(end, lines[last]!.end)) === "" ? undefined : { start: end, end: lines[last]!.end }
        return {
            block: {
                ...shared,
                body: language === null && info !== "" ? open + fence : lines[index + 1]!.start,
                close,
                end,
                language,
                code: shown,
            },
            next: rest === undefined ? last + 1 : last,
            rest,
        }
    }

    /** A block whose fence follows other text on the line, or "code" when inline code is still open before the fence */
    const inlineBlock = (index: number): ScannedBlock | "code" | undefined => {
        const line = lines[index]!
        const text = textOf(line)
        const at = unescapedFence(text)
        if (at === -1 || trimLeft(text.slice(0, at)) === "") return undefined
        if (opensInlineCode(text.slice(0, at))) return "code"
        return codeBlock(index, { start: line.start + at, end: line.end })
    }

    const tableStarts = (index: number): boolean => {
        if (index + 2 >= lines.length || !textOf(lines[index]!).includes("|")) return false
        const align = trimEnds(textOf(lines[index + 1]!))
        if (!/^[ :\-|\\\t\r]*$/.test(align) || !align.includes("|")) return false
        if (!isTableRow(trimEnds(textOf(lines[index + 2]!)))) return false
        const names = tableCells(trimEnds(textOf(lines[index]!)))
        const rules = tableCells(align)
        return (
            names.length === rules.length &&
            names.some((name) => trimEnds(name) !== "") &&
            rules.every((rule) => rule.includes("-") && /^[ :-]*$/.test(trimEnds(rule)))
        )
    }

    const breaksParagraph = (index: number): boolean => {
        const trimmed = trimLeft(textOf(lines[index]!))
        return (
            /^(?:-?#|```)/.test(trimmed) ||
            listItem(trimmed) !== undefined ||
            startsQuote(trimmed) ||
            tableStarts(index) ||
            typeof inlineBlock(index) === "object"
        )
    }

    const accept = (scanned: ScannedBlock): number => {
        found.blocks.push(scanned.block)
        if (scanned.rest !== undefined) lines[scanned.next] = scanned.rest
        return scanned.next
    }

    /** parse_list in block.rs, which reads fences only on indented lines after an item */
    const listEnd = (start: number, ordered: boolean, level: number, depth: number): number => {
        let index = start
        while (index < lines.length) {
            const text = textOf(lines[index]!)
            const trimmed = trimLeft(text)
            if (trimmed === "" || trimmed.startsWith("#") || startsQuote(trimmed)) break
            const item = listItem(text)
            if (item === undefined) {
                if (/^ */.exec(text)![0].length <= level * 2) break
                const scanned = trimmed.startsWith("```") ? codeBlock(index, lines[index]!) : undefined
                if (scanned !== undefined) found.blocks.push(scanned.block)
                index = scanned === undefined ? index + 1 : scanned.next + (scanned.rest === undefined ? 0 : 1)
            } else if (item.level === level && item.ordered === ordered) {
                index += 1
                const nested = index < lines.length ? listItem(textOf(lines[index]!)) : undefined
                if (nested !== undefined && nested.level > level && depth < 9)
                    index = listEnd(index, nested.ordered, nested.level, depth + 1)
            } else if (item.level === level + 1 && depth < 9) {
                index = listEnd(index, item.ordered, item.level, depth + 1)
            } else break
        }
        return index
    }

    let index = 0
    while (index < lines.length) {
        const line = lines[index]!
        const text = textOf(line)
        const trimmed = trimLeft(text)
        const start = line.end - trimmed.length
        if (trimmed === "") {
            index += 1
            continue
        }
        if (trimmed.startsWith(">>> ")) {
            index += 1
            if (!context.longQuotes) {
                found.literals.push({ start: line.start, end: line.end })
                continue
            }
            const inside = [{ start: start + 4, end: line.end }, ...lines.slice(index)]
            scanLines(source, inside, { ...context, quotes: true, longQuotes: false }, found)
            return
        }
        if (trimmed.startsWith("> ") && context.quotes) {
            const inside: Line[] = []
            for (; index < lines.length; index += 1) {
                const quoted = trimLeft(textOf(lines[index]!))
                if (!quoted.startsWith("> ")) break
                inside.push({ start: lines[index]!.end - quoted.length + 2, end: lines[index]!.end })
            }
            scanLines(source, inside, { ...context, quotes: false, quote: "> " }, found)
            continue
        }
        const item = listItem(text)
        if (item !== undefined) {
            index = listEnd(index, item.ordered, item.level, 1)
            continue
        }
        if (trimmed.startsWith("||") && !trimmed.includes("||", 2)) {
            let last = index + 1
            while (last < lines.length && !textOf(lines[last]!).includes("||")) last += 1
            if (last >= lines.length) {
                if (context.unsplit) {
                    index += 1
                    continue
                }
                found.literals.push({ start, end: lines.at(-1)!.end })
                return
            }
            const close = lines[last]!.start + textOf(lines[last]!).indexOf("||")
            const inside = [
                { start: start + 2, end: line.end },
                ...lines.slice(index + 1, last),
                { start: lines[last]!.start, end: close },
            ]
            const visible = inside.some((part) => hasVisibleText(textOf(part)))
            if (visible) {
                while (trimLeft(textOf(inside[0]!)) === "") inside.shift()
                const first = inside[0]!
                inside[0] = { start: first.end - trimLeft(textOf(first)).length, end: first.end }
                const spoiler: SpoilerRange = { open: start, close, quote: context.quote }
                found.spoilers.push(spoiler)
                scanLines(source, inside, { ...context, spoiler }, found)
            } else found.literals.push({ start, end: lines[last]!.end })
            const rest = { start: close + 2, end: lines[last]!.end }
            const more = visible && trimEnds(textOf(rest)) !== ""
            if (more) lines[last] = rest
            index = more ? last : last + 1
            continue
        }
        if (!trimmed.startsWith("> ")) {
            const scanned = trimmed.startsWith("```") ? codeBlock(index, line) : inlineBlock(index)
            if (typeof scanned === "object") {
                index = accept(scanned)
                continue
            }
            if (scanned === undefined && !trimmed.startsWith("```")) {
                if (trimmed.startsWith("-#")) {
                    // Fluxer reads no markup in a line that starts like small text but is not
                    if (!/^-# [^ ]/.test(trimmed) || !hasVisibleText(trimmed.slice(3)))
                        found.literals.push({ start: line.start, end: line.end })
                    index += 1
                    continue
                }
                if (/^#{1,4} /.test(trimmed) && trimEnds(trimmed.replace(/^#+/, "")) !== "") {
                    index += 1
                    continue
                }
                if (tableStarts(index)) {
                    index += 2
                    while (index < lines.length && isTableRow(trimEnds(textOf(lines[index]!)))) index += 1
                    continue
                }
            }
        }
        // A paragraph runs on until a line that starts something else
        index += 1
        while (index < lines.length && !breaksParagraph(index)) index += 1
    }
}

/** Finds where an inline code span ends (code_span_end and classify_formatting) */
export interface CodeSpanFinder {
    /**
     * The start of the closing backticks for a span opened at `open` with this many backticks, or -1 when those backticks
     * are plain text. A longer closing run ends the span with its last backticks
     */
    closeOf(open: number, ticks: number, limit?: number): number
}

/** Index the backtick runs of a text once, so that each lookup stays cheap */
export function indexCodeSpans(source: string): CodeSpanFinder {
    const starts: number[] = []
    const lengths: number[] = []
    for (let at = source.indexOf("`"); at !== -1;) {
        const length = ticksAt(source, at)
        starts.push(at)
        lengths.push(length)
        at = source.indexOf("`", at + length)
    }
    const slashesBefore = (at: number): number => {
        let count = 0
        while (source[at - count - 1] === "\\") count += 1
        return count
    }
    /** The longest run from each run on, which rules out most openings without a search */
    const longest = lengths.slice()
    for (let at = longest.length - 2; at >= 0; at -= 1) longest[at] = Math.max(longest[at]!, longest[at + 1]!)
    /** The last search for each opening length, whose answer holds for every run up to its result */
    const searches = new Map<number, { readonly from: number; readonly at: number }>()
    const closingRun = (from: number, ticks: number): number => {
        const known = searches.get(ticks)
        if (known !== undefined && from >= known.from && from <= known.at) return known.at
        let at = from
        while (
            at < starts.length &&
            (ticks === 1 ? lengths[at]! - (slashesBefore(starts[at]!) % 2) !== 1 : lengths[at]! < ticks)
        )
            at += 1
        searches.set(ticks, { from, at })
        return at
    }
    let lineFrom = 0
    let lineEnd = -1
    const nextBreak = (from: number): number => {
        if (from < lineFrom || from > lineEnd) {
            const found = source.slice(from).search(/[\r\n]/)
            lineFrom = from
            lineEnd = found === -1 ? source.length : from + found
        }
        return lineEnd
    }
    return {
        closeOf(open, ticks, limit = source.length) {
            const body = open + ticks
            let low = 0
            let high = starts.length
            while (low < high) {
                const middle = (low + high) >>> 1
                if (starts[middle]! < body) low = middle + 1
                else high = middle
            }
            if (low >= starts.length || longest[low]! < ticks) return -1
            const run = closingRun(low, ticks)
            if (run >= starts.length) return -1
            const start = starts[run]!
            const close = start + lengths[run]! - ticks
            if (close + ticks > limit) return -1
            let lineBreak = nextBreak(body)
            // A one-backtick span skips the character after a backslash, even a line break inside its paragraph
            while (ticks === 1 && lineBreak < start && slashesBefore(lineBreak) % 2 === 1) {
                const next = lineBreak + (source.startsWith("\r\n", lineBreak) ? 2 : 1)
                if (startsBlock.test(source.slice(next, next + 32))) break
                lineBreak = nextBreak(next)
            }
            if (lineBreak < start || utf8Length(source, open, start) > codeSpanBytes) return -1
            return hasVisibleText(source.slice(body, close)) ? close : -1
        },
    }
}

function utf8Length(source: string, start: number, end: number): number {
    if ((end - start) * 3 <= codeSpanBytes || end - start > codeSpanBytes) return end - start
    return new TextEncoder().encode(source.slice(start, end)).length
}
