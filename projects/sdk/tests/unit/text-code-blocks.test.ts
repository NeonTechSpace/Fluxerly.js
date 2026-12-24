import { describe, expect, test } from "vitest"
import * as core from "../../src/core.js"
import * as defaultApi from "../../src/index.js"
import * as native from "../../src/effect.js"
import { format, parseFluxerMarkdown, renderCard, text, type FluxerMarkdownNode } from "../../src/core.js"
import { EmbedLimits, type EmbedInput } from "../../src/embeds.js"
import recorded from "../contract/fixtures/markdown-code.json" with { type: "json" }

/** A seeded sequence, so every run checks the same texts */
function sequence(seed: number) {
    let state = seed
    const below = (limit: number): number => {
        state = (state + 0x6d2b79f5) >>> 0
        let mixed = Math.imul(state ^ (state >>> 15), state | 1)
        mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
        return ((mixed ^ (mixed >>> 14)) >>> 0) % limit
    }
    const pick = <A>(values: readonly A[]): A => values[below(values.length)]!
    const repeat = <A>(limit: number, make: () => A): A[] => Array.from({ length: 1 + below(limit) }, make)
    return { below, pick, repeat }
}

const fence = (length: number) => "`".repeat(length)

/** Markdown with code blocks in every place Fluxer reads them, next to fences that open nothing */
function markdown({ pick, repeat }: ReturnType<typeof sequence>, withBlocks = true): string {
    const words = [
        ..."alpha beta it is a long-word naïve 😀 👨‍👩‍👧‍👦 e\u0301 1. - #5 **bold**".split(" "),
        ...["<@123>", "<#45>", "<t:1700000000:R>", "<:wave:222>", "`in line`", "``a`b``"],
        ...["[a link](https://a.co/b)", "https://a.co/path"],
    ]
    const codeLines = [
        ...["", "  return x", "const a = `t`", "if (a) { b() }", "- item", "> quoted", "# note", "<@123> in code"],
        ...["x".repeat(40), "a b c d e f", "`` two", "```js inner", "\tz", "end"],
    ]
    const sentence = (limit = 12) => repeat(limit, () => pick(words)).join(" ")
    const block = (start = "") => {
        const ticks = fence(pick([3, 3, 3, 4, 5]))
        const info = pick(["", "js", "ts", "js title", "foo bar", "c++", " x"])
        return [ticks + info, ...repeat(8, () => pick(codeLines)), ticks].map((line) => start + line).join("\n")
    }
    const blocks = [
        () => block(),
        () => `> \n${block("> ")}\n> ${sentence(4)}`,
        () => `- ${sentence(5)}\n${block("  ")}\n- ${sentence(4)}`,
        () => `1. ${sentence(5)}\n${block("   ")}`,
        () => `||\n${sentence(4)}\n${block()}\n${sentence(4)}||\n# ${sentence(2)}`,
        () => `${sentence(4)} ${block()} ${sentence(3)}`,
        () => `see \`\`\`${sentence(4).replaceAll("`", "")}\`\`\` ok`,
    ]
    const others = [
        () => sentence(),
        () => `# ${sentence(3)}`,
        () => `> ${sentence(5)}\n> ${sentence(5)}`,
        () => "\n\n",
        () => "| a | b |\n|---|---|\n| `x` | y |",
    ]
    const parts = repeat(8, () => pick(withBlocks ? [...blocks, ...others.slice(0, 3), ...others] : others)())
    return parts.join(pick(["\n", "\n\n"])) + (withBlocks ? "" : pick(["", "\n```js\nnever closed", "\n> ```js"]))
}

const bare = (value: string) => value.replace(/\s/g, "")

/** The code inside blocks, and everything else as the parser shows it without markers that a cut can repeat */
function readAs(source: string): { readonly code: string; readonly rest: string } {
    let code = ""
    const read = (nodes: readonly FluxerMarkdownNode[]): string =>
        nodes
            .map((node) => {
                if (node.type === "codeBlock") code += node.code
                if (node.type === "text") return node.value
                if (node.type === "inlineCode") return node.code
                if (node.type === "mention") return `@${node.id}`
                return "children" in node && node.children !== undefined ? read(node.children) : ""
            })
            .join("")
    const rest = read(parseFluxerMarkdown(source))
    return { code: bare(code), rest: bare(rest).replace(/[>|*]/g, "") }
}

/** Whether the pieces join back to the source once fences, quote markers and spoiler markers are taken off their ends */
function joinsBack(source: string, pieces: readonly string[]): boolean {
    const start = /^(?:> )?(?:\|\|\n)?(?:> )?(?:[ \t]*`{3,}[^\n`]*(?:\n(?:> )?)?)?$/
    const end = /^(?:\n(?:> )?|> )?(?:`{3,})?(?:\n(?:> )?\|\|)?$/
    let reached = new Set([0])
    for (const piece of pieces) {
        const next = new Set<number>()
        for (let head = 0; head < piece.length; head += 1) {
            if (!start.test(piece.slice(0, head))) continue
            for (let tail = piece.length; tail > head; tail -= 1)
                if (end.test(piece.slice(tail)))
                    for (const at of reached)
                        if (source.startsWith(piece.slice(head, tail), at)) next.add(at + tail - head)
        }
        reached = next
    }
    return reached.has(source.length)
}

const keep = (content: string, maxLength: number) => text.split(content, { maxLength, keepCodeBlocks: true })

describe("text.split with keepCodeBlocks", () => {
    test("closes a block that has to be cut and opens it again with the same fence and language", () => {
        const lines = ["const a = 1", "const b = 2", "const c = 3"]
        const source = `Intro\n\`\`\`\`js\n${lines.join("\n")}\n\`\`\`\`\nDone`
        expect(keep(source, 30)).toEqual([
            "Intro\n````js\nconst a = 1\n````",
            "````js\nconst b = 2\n````",
            "````js\nconst c = 3\n````\nDone",
        ])
        expect(text.split(source, { maxLength: 36, keepCodeBlocks: false })).toEqual(
            text.split(source, { maxLength: 36 }),
        )
        expect(keep(source, source.length)).toEqual([source])
        expect(keep("", 5)).toEqual([])
        expect(Object.isFrozen(keep(source, 36))).toBe(true)
    })

    test("moves a block that fits into the next piece instead of cutting it", () => {
        const block = "```js\nconst a = 1\nconst b = 2\n```"
        expect(keep(`First line\nSecond line\n${block}\nDone`, 45)).toEqual([
            "First line\nSecond line\n",
            `${block}\nDone`,
        ])
        expect(keep(`> A quote\n> ${block.replaceAll("\n", "\n> ")}`, 45)).toEqual([
            "> A quote\n",
            `> ${block.replaceAll("\n", "\n> ")}`,
        ])
    })

    test("repeats what a block needs in a quote, a list, a spoiler and the middle of a line", () => {
        expect(keep("> ```js\n> first\n> second\n> ```", 24)).toEqual([
            "> ```js\n> first\n> ```",
            "> ```js\n> second\n> ```",
        ])
        expect(keep("- a\n  ```js\n  first\n  second\n  ```", 24)).toEqual([
            "- a\n  ```js\n  first\n```",
            "  ```js\n  second\n  ```",
        ])
        expect(keep("||\n```js\nfirst\nsecond\n```\n||", 24)).toEqual([
            "||\n```js\nfirst\n```\n||",
            "||\n```js\nsecond\n```\n||",
        ])
        expect(keep(`Use \`\`\`${"ab ".repeat(8)}\`\`\``, 20)).toEqual([
            "Use ",
            "```ab ab ab ab ```",
            "```ab ab ab ab ```",
        ])
        // One line that is longer than a piece continues in the next one, after a space where there is one
        expect(keep(`\`\`\`\n${"x".repeat(20)}\n\`\`\``, 18)).toEqual([
            `\`\`\`\n${"x".repeat(10)}\n\`\`\``,
            `\`\`\`\n${"x".repeat(10)}\n\`\`\``,
        ])
    })

    test("leaves a fence that opens nothing as text", () => {
        for (const source of [
            "```js\nnever closed, so this is text",
            "\\```js\nescaped\n```",
            "```\n\n\n```\nEmpty block",
        ])
            expect(keep(source, 16).join("")).toBe(source)
    })

    test("cuts next to inline code, links, mentions, emoji and timestamps rather than inside them", () => {
        for (const token of [
            "`some inline code`",
            "[a masked link](https://a.co)",
            "<@123456789012345678>",
            "<a:some_emoji:12345678>",
            "<t:1700000000:R>",
        ]) {
            const word = "w".repeat(30)
            for (let maxLength = token.length + 1; maxLength < 60; maxLength += 1)
                for (const source of [`${word}${token}${word}`, `ab ${token} ${word}`]) {
                    const pieces = keep(source, maxLength)
                    expect(pieces.join("")).toBe(source)
                    expect(pieces.some((piece) => piece.includes(token))).toBe(true)
                }
        }
    })

    test("keeps all code as code, all text as text and every piece within the limit", () => {
        const values = sequence(1)
        let cut = 0
        for (let round = 0; round < 2_000; round += 1) {
            const source = markdown(values)
            const maxLength = 50 + values.below(150)
            const pieces = keep(source, maxLength)
            const context = JSON.stringify([source, maxLength, pieces])
            if (pieces.length > 1 && pieces.join("") !== source) cut += 1
            expect(
                pieces.every((piece) => piece.length > 0 && piece.length <= maxLength),
                context,
            ).toBe(true)
            expect(joinsBack(source, pieces), context).toBe(true)
            const shown = pieces.map(readAs)
            const expected = readAs(source)
            expect(shown.map(({ code }) => code).join(""), context).toBe(expected.code)
            expect(shown.map(({ rest }) => rest).join(""), context).toBe(expected.rest)
        }
        // Enough of the texts had a block that needed closing for the checks above to mean something
        expect(cut).toBeGreaterThan(300)
    })

    test("keeps visible characters whole inside a block and still advances through a huge one", () => {
        const family = "👨‍👩‍👧‍👦"
        const pieces = keep(`\`\`\`\n${family.repeat(10)}\n\`\`\``, 40)
        expect(pieces.length).toBeGreaterThan(3)
        for (const piece of pieces) expect(piece.replaceAll(family, "")).toBe("```\n\n```")
        const huge = `e${"\u0301".repeat(200)}`
        for (const piece of keep(`\`\`\`\n${huge}\n\`\`\``, 40)) {
            expect(piece.length).toBeLessThanOrEqual(40)
            expect(readAs(piece).code).not.toBe("")
        }
    })

    test("cuts a block before the line where Fluxer stops looking for its end", () => {
        const source = `\`\`\`\n${"1\n".repeat(1_500)}\`\`\``
        expect(readAs(source).code).toBe("")
        const pieces = keep(source, 4_000)
        expect(pieces).toHaveLength(2)
        expect(pieces.map((piece) => readAs(piece).code).join("")).toBe("1".repeat(1_500))
    })

    test("refuses a limit without room for the fences, and options it does not know", () => {
        const refusal = { operation: "text.split", reason: "limit" }
        const failure = (options: unknown) => {
            try {
                text.split("```js\nconst a = 1\n```\nText", options as never)
            } catch (error) {
                return error
            }
        }
        expect(failure({ maxLength: 10, keepCodeBlocks: true })).toMatchObject(refusal)
        expect(failure({ maxLength: 11, keepCodeBlocks: true })).toBeUndefined()
        expect(failure({ maxLength: 10 })).toBeUndefined()
        for (const keepCodeBlocks of [null, "true", 1])
            expect(failure({ maxLength: 100, keepCodeBlocks })).toMatchObject(refusal)
        // Text without a block needs no room for one
        expect(keep("Plain words", 6)).toEqual(["Plain ", "words"])
    })

    test("is the same helper in every entry point", () => {
        expect(defaultApi.text.split).toBe(core.text.split)
        expect(native.text.split).toBe(core.text.split)
    })
})

/** The embeds of a rendered card, which holds plain embed data */
function embedsOf(card: core.CardInput): readonly EmbedInput[] {
    return renderCard(card).messages.flatMap((message) =>
        typeof message === "string" ? [] : ((message.embeds ?? []) as readonly EmbedInput[]),
    )
}

describe("Markdown that the SDK splits itself", () => {
    const code = Array.from({ length: 400 }, (_, line) => `const value${line} = ${line}`).join("\n")
    const block = `\`\`\`ts\n${code}\n\`\`\``

    test("cards keep long code blocks as code in descriptions, fields and text mode", () => {
        const card = { title: "Report", description: `Before\n${block}`, fields: [{ name: "Log", value: block }] }
        const embeds = embedsOf(card)
        const descriptions = embeds.flatMap(({ description }) => description ?? [])
        const values = embeds.flatMap(({ fields }) => (fields ?? []).map(({ value }) => value))
        const contents = renderCard(card, { mode: "text", maxTextLength: 2_000 }).messages.map((message) =>
            typeof message === "string" ? message : (message.content ?? ""),
        )
        for (const [parts, limit, copies] of [
            [descriptions, EmbedLimits.description, 1],
            [values, EmbedLimits.fieldValue, 1],
            [contents, 2_000, 2],
        ] as const) {
            expect(parts.length).toBeGreaterThan(1)
            expect(parts.every((part) => part.length <= limit)).toBe(true)
            expect(parts.map((part) => readAs(part).code).join("")).toBe(bare(code).repeat(copies))
        }
    })

    test("cards without a code block are split exactly as before", () => {
        const values = sequence(2)
        for (let round = 0; round < 60; round += 1) {
            const description = Array.from({ length: 80 }, () => markdown(values, false)).join("\n\n")
            const embeds = embedsOf({ description, fields: [{ name: "Text", value: description }] })
            expect(embeds.flatMap((embed) => embed.description ?? [])).toEqual(
                text.split(description, { maxLength: EmbedLimits.description }),
            )
            expect(embeds.flatMap((embed) => (embed.fields ?? []).map(({ value }) => value))).toEqual(
                text.split(description, { maxLength: EmbedLimits.fieldValue }),
            )
            const plain = renderCard({ description }, { mode: "text", maxTextLength: 500 })
            expect(plain.messages.map((message) => (typeof message === "string" ? message : message.content))).toEqual(
                text.split(description.trim(), { maxLength: 500 }),
            )
        }
    })

    test("cards with fences that leave no room for code still render, in about as many parts", () => {
        const value = `${fence(500)}js\n${"code line\n".repeat(300)}${fence(500)}`
        const plain = text.split(value, { maxLength: EmbedLimits.fieldValue })
        const embeds = embedsOf({ title: "Log", fields: [{ name: "Text", value }] })
        expect(embeds.flatMap(({ fields }) => fields ?? [])).toHaveLength(plain.length)
        expect(renderCard({ description: block }, { mode: "text", maxTextLength: 5 }).messages.length).toBeGreaterThan(
            1,
        )
    })

    test("help pages keep a code block in a description as code", () => {
        const router = defaultApi.commands
            .create({ prefix: "!" })
            .register({ name: "deploy", description: `Example:\n${block}`, execute: () => undefined })
        const pages = router.help({ prefix: "!", maxLength: 2_000 })
        expect(pages.length).toBeGreaterThan(1)
        expect(pages.map((page) => readAs(page).code).join("")).toBe(bare(code))
    })
})

describe("code in parseFluxerMarkdown", () => {
    const codeIn = (source: string): string[] => {
        const found: string[] = []
        const read = (nodes: readonly FluxerMarkdownNode[]): void => {
            for (const node of nodes) {
                if (node.type === "codeBlock")
                    found.push(`block ${node.language ?? ""}|${node.code.replaceAll("\r\n", "\n")}`)
                if (node.type === "inlineCode") found.push(`inline ${node.code}`)
                if ("children" in node && node.children !== undefined) read(node.children)
            }
        }
        read(parseFluxerMarkdown(source))
        return found
    }

    test("matches what Fluxer's own parser read in recorded texts", () => {
        expect(recorded.cases.length).toBeGreaterThan(200)
        for (const [source, code] of recorded.cases) expect([source, codeIn(source as string)]).toEqual([source, code])
    })

    test("applies Fluxer's limits on the length of a block and a span", () => {
        const block = (lines: number) => `\`\`\`\n${"x\n".repeat(lines)}\`\`\``
        expect(codeIn(block(1_000))).toHaveLength(1)
        expect(codeIn(block(1_001))).toEqual([])
        expect(codeIn(`\`${"字".repeat(1_365)}\``)).toHaveLength(1)
        expect(codeIn(`\`${"字".repeat(1_366)}\``)).toEqual([])
    })
})

describe("format.codeBlock and format.inlineCode", () => {
    test("format.codeBlock holds any text, also when Fluxer removes characters or the text has many lines", () => {
        for (const hostile of [
            "``\f`\n<@1>",
            "``\u202e`\n<@1>",
            `${"\n".repeat(1_500)}<@1>`,
            `${"x\n".repeat(2_500)}<@1>`,
        ]) {
            const received = format.codeBlock(hostile).replace(/[\f\u202e]/g, "")
            const nodes = parseFluxerMarkdown(received)
            expect(nodes.some((node) => node.type === "mention")).toBe(false)
            expect(readAs(received).code).toContain("<@1>")
        }
        expect(format.codeBlock("a\nb")).toBe("```\na\nb\n```")
    })

    test("format.stripMentions leaves no mention that Fluxer would put together", () => {
        expect(format.stripMentions("@every\fone <@\u202e1> hi")).toBe("  hi")
    })
})
