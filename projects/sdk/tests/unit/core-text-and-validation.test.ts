import { describe, expect, test } from "vitest"
import { format, parseFluxerMarkdown, resolveMentions, validateMessageInput } from "../../src/core.js"
import type { EmbedInput } from "../../src/embeds.js"
import { InputValidationFailure } from "../../src/input-validation.js"
import { encodeEmbeds } from "../../src/internal/embeds.js"

/** Every string over the alphabet up to a length, shortest first */
function* strings(alphabet: readonly string[], maxLength: number): Generator<string> {
    let current = [""]
    for (let length = 1; length <= maxLength; length += 1) {
        current = current.flatMap((prefix) => alphabet.map((letter) => prefix + letter))
        yield* current
    }
}

/**
 * The one code span Fluxer's parser reads from the start of a line, ported from classify_formatting,
 * unescape_inline_code and code_span_end (fluxer_common/js/fluxer-markdown-parser/rust/src/inline.rs:681-710, 817-845
 * and scan.rs:523-575 at dceea4e2), or undefined when the text is not one whole span
 */
function fluxerCodeSpan(text: string): string | undefined {
    const run = (at: number) => /^`*/.exec(text.slice(at))![0].length
    const marker = run(0)
    if (marker === 0) return undefined
    let close = -1
    for (let at = marker; at < text.length && close === -1;) {
        const count = run(at)
        if (marker === 1 && text[at] === "\\" && at + 1 < text.length) at += 2
        else if (marker === 1 ? count === 1 : count >= marker) close = at + count - marker
        else at += Math.max(1, count)
    }
    if (close === -1 || close + marker !== text.length) return undefined
    return text
        .slice(marker, close)
        .replace(/(\\+)`/g, (_run, slashes: string) => `${"\\".repeat(Math.floor(slashes.length / 2))}\``)
}

describe("format and parseFluxerMarkdown", () => {
    test("inlineCode shows every text exactly as one code span in Fluxer's parser and in the SDK's", () => {
        for (const text of strings(["a", " ", "\\", "`"], 6)) {
            const markdown = format.inlineCode(text)
            // Three backticks in a row would start a code block, on a line of its own and in the middle of one
            expect([text, markdown.includes("```")]).toEqual([text, false])
            const visible = text.trim() !== ""
            if (visible) expect([text, fluxerCodeSpan(markdown)]).toEqual([text, text])
            for (const [before, after] of [
                ["", ""],
                ["Say ", " now"],
                ["- ", ""],
                ["Line\n", "\nLine"],
            ] as const) {
                const shown = visible
                    ? [
                          { type: "text", value: before },
                          { type: "inlineCode", code: text },
                          { type: "text", value: after },
                      ]
                    : [{ type: "text", value: `${before}\`${text}\`${after}` }]
                expect([text, parseFluxerMarkdown(before + markdown + after)]).toEqual([
                    text,
                    shown.filter((node) => node.type !== "text" || node.value !== ""),
                ])
            }
        }
    })

    test("inlineCode keeps text it cannot show exactly inside code and free of mentions", () => {
        const received = (text: string) => parseFluxerMarkdown(text.replace(/[\f\u202e]/g, ""))
        const alphabet = ["`", "\\", "\n", "\r\n", "\f", "\u202e", "<@1>"]
        for (const text of strings(alphabet, 4)) {
            const code = text.replace(/[\f\u202e]/g, "").replace(/\r?\n/g, " ")
            const expected =
                code.trim() === "" ? [{ type: "text", value: `\`${code}\`` }] : [{ type: "inlineCode", code }]
            expect([text, received(format.inlineCode(text))]).toEqual([text, expected])
        }
        // Fluxer reads at most 4,096 bytes as one span, so longer text continues in another one
        for (const character of ["a", "\u5b57", "`", "\\", "\u{1f600}"])
            for (const length of [1_000, 2_047, 2_048, 4_094, 4_095]) {
                const text = `${character.repeat(length)}<@1>`
                const nodes = received(format.inlineCode(text))
                const spans = nodes.filter((node) => node.type === "inlineCode")
                expect(
                    nodes.every((node) => node.type === "inlineCode" || (node.type === "text" && node.value === " ")),
                ).toBe(true)
                expect(spans.map((node) => node.code).join("")).toBe(text)
            }
        // An empty value leaves no backtick that could pair with the next value
        expect(received(`${format.inlineCode("")} ${format.inlineCode("a`<@1>")}`)).toEqual([
            { type: "text", value: "`` " },
            { type: "inlineCode", code: "a`<@1>" },
        ])
    })

    test("a backslash keeps a backtick from closing a one-backtick span, as in Fluxer", () => {
        expect(parseFluxerMarkdown("`C:\\`")).toEqual([{ type: "text", value: "`C:`" }])
        expect(parseFluxerMarkdown("`a\\`b`")).toEqual([{ type: "inlineCode", code: "a`b" }])
        expect(resolveMentions("`C:\\` <@1>", { users: { 1: "Ada" } })).toBe("`C:\\` @Ada")
    })

    test("escapeMarkdown text reads back unchanged", () => {
        const alphabet = [..."a *_~|\\`<>[]():#@-\n"]
        const plain = (text: string) =>
            parseFluxerMarkdown(format.escapeMarkdown(text))
                .map((node) => (node.type === "text" ? node.value : `[${node.type}]`))
                .join("")
        for (const text of strings(alphabet, 3)) expect([text, plain(text)]).toEqual([text, text])
        for (const text of ["#general", "e@mail", ":smile:", "<@123>", "https://example.com/a_b", "- item", "C:\\x"])
            expect(plain(text)).toBe(text)
    })
})

test("validateMessageInput refuses exactly the embed texts that a send refuses", () => {
    const texts = ["", " ", "\n\u202e", "Text", " Text "]
    const fields: readonly ((text: string) => EmbedInput)[] = [
        (title) => ({ title, description: "Body" }),
        (description) => ({ title: "Title", description }),
        (name) => ({ title: "Title", author: { name } }),
        (text) => ({ title: "Title", footer: { text } }),
        (name) => ({ title: "Title", fields: [{ name, value: "Value" }] }),
        (value) => ({ title: "Title", fields: [{ name: "Name", value }] }),
        (description) => ({ title: "Title", image: { url: "https://example.com/a.png", description } }),
        (description) => ({ title: "Title", thumbnail: { url: "https://example.com/a.png", description } }),
        (url) => ({ title: "Title", url }),
        (url) => ({ title: "Title", author: { name: "Name", url, iconUrl: url } }),
        (iconUrl) => ({ title: "Title", footer: { text: "Text", iconUrl } }),
        (url) => ({ title: "Title", image: { url } }),
    ]
    for (const build of fields)
        for (const text of texts) {
            const embed = build(text)
            const sent = !(encodeEmbeds([embed]) instanceof InputValidationFailure)
            expect([embed, validateMessageInput({ embeds: [embed] }).length === 0]).toEqual([embed, sent])
        }
    expect(validateMessageInput({ embeds: [{ title: "Title", footer: { text: " " } }] })).toMatchObject([
        { path: "embeds[0].footer.text", code: "length" },
    ])
})
