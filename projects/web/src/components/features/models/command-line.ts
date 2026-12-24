// What the router does with one message, for the two commands of the page's second example: Take the prefix, find the name,
// split the arguments as commands.parseQuoted does and convert each one. tests/feature-models.test.ts holds it to the SDK

export interface ShownPart {
    readonly kind: "prefix" | "name" | "argument"
    /** The text as typed */
    readonly text: string
    readonly label: string
    /** The converted value as code, when the argument converts */
    readonly value?: string
    readonly refused?: boolean
}

export interface ReadLine {
    readonly parts: readonly ShownPart[]
    /** What the bot answers, or undefined when it stays silent */
    readonly reply: string | undefined
    readonly outcome: "runs" | "refused" | "silent"
    /** Why, in a sentence */
    readonly note: string
}

type Argument = { readonly name: string; readonly type: "text"; readonly rest?: true } | { readonly name: string; readonly type: "duration"; readonly min: number; readonly max: number }

const registered: Record<string, { readonly arguments: readonly Argument[]; readonly run: (values: Record<string, string | number>) => string }> = {
    greet: { arguments: [{ name: "name", type: "text" }], run: (values) => `Hello, ${values.name}!` },
    remind: {
        arguments: [
            { name: "delay", type: "duration", min: 1_000, max: 3_600_000 },
            { name: "note", type: "text", rest: true },
        ],
        run: () => "Reminder set",
    },
}

const units = [604_800_000, 86_400_000, 3_600_000, 60_000, 1_000, 1]
const durations = /^(?:(\d+)w)?(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m(?!s))?(?:(\d+)s)?(?:(\d+)ms)?$/i

function milliseconds(text: string): number | undefined {
    const match = durations.exec(text)
    if (!match || text === "") return undefined
    const total = units.reduce((sum, unit, index) => sum + Number(match[index + 1] ?? 0) * unit, 0)
    return Number.isSafeInteger(total) ? total : undefined
}

export interface Token {
    /** Without its quotes and escapes */
    readonly value: string
    /** Where it stands in the text it came from */
    readonly from: number
    readonly to: number
}

/** Words of a command, with quoted words kept together, or undefined when a quote or an escape stays open */
export function quotedWords(text: string): Token[] | undefined {
    const words: Token[] = []
    let current = ""
    let quote: string | undefined
    let from = -1
    let closedAt = -1
    for (let at = 0; at < text.length; at++) {
        const letter = text[at]!
        const started = from >= 0
        if (letter === "\\") {
            if (at + 1 === text.length) return undefined
            if (!started) from = at
            current += text[++at]!
        } else if (quote !== undefined) {
            if (letter === quote && (quote === '"' || !/[\p{L}\p{N}]/u.test(String.fromCodePoint(text.codePointAt(at + 1) ?? 32)))) {
                quote = undefined
                closedAt = at
            } else current += letter
        } else if (letter === '"' || (letter === "'" && (!started || closedAt === at - 1))) {
            quote = letter
            if (!started) from = at
        } else if (/\s/.test(letter)) {
            if (started) words.push({ value: current, from, to: at })
            current = ""
            from = -1
        } else {
            if (!started) from = at
            current += letter
        }
    }
    if (quote !== undefined) return undefined
    if (from >= 0) words.push({ value: current, from, to: text.length })
    return words
}

const usage = (name: string) =>
    `Usage: !${name} ${registered[name]!.arguments.map((argument) => `<${argument.name}${argument.type === "text" && argument.rest ? "..." : ""}>`).join(" ")}`

export function readLine(message: string): ReadLine {
    const silent = (parts: ShownPart[], note: string): ReadLine => ({ parts, reply: undefined, outcome: "silent", note })
    if (!message.startsWith("!")) return silent([], "Without the prefix this is an ordinary message, so no command runs")
    const prefix: ShownPart = { kind: "prefix", text: "!", label: "Prefix" }
    const source = message.slice(1).trimStart()
    const [, typed = "", tail = ""] = /^(\S+)(?:\s+([\s\S]*))?$/.exec(source) ?? []
    const name = typed.toLowerCase()
    if (!Object.hasOwn(registered, name)) return silent(typed ? [prefix, { kind: "name", text: typed, label: "Command", refused: true }] : [prefix], "No command has this name, so the bot stays silent")
    const command: ShownPart = { kind: "name", text: typed, label: "Command" }
    const words = quotedWords(tail)
    if (!words) return silent([prefix, command, { kind: "argument", text: tail, label: "Unclosed Quote", refused: true }], "The quote never closes, so the parser finds no command and the bot stays silent")

    const parts: ShownPart[] = [prefix, command]
    const refuse = (reason: string): ReadLine => ({ parts, reply: `${reason}. ${usage(name)}`, outcome: "refused", note: "The conversion fails before execute, and the bot replies with the reason and the usage" })
    const values: Record<string, string | number> = {}
    let next = 0
    for (const argument of registered[name]!.arguments) {
        const taken = argument.type === "text" && argument.rest ? words.slice(next) : words.slice(next, next + 1)
        if (taken.length === 0) {
            parts.push({ kind: "argument", text: "", label: argument.name, refused: true })
            return refuse(`Missing ${argument.name}`)
        }
        next += taken.length
        const text = tail.slice(taken[0]!.from, taken.at(-1)!.to)
        const raw = taken.map((word) => word.value).join(" ")
        if (argument.type === "text") {
            if (raw === "") {
                parts.push({ kind: "argument", text, label: argument.name, refused: true })
                return refuse(`Invalid ${argument.name}. Expected text`)
            }
            values[argument.name] = raw
            parts.push({ kind: "argument", text, label: argument.name, value: JSON.stringify(raw) })
        } else {
            const delay = milliseconds(raw)
            if (delay === undefined || delay < argument.min || delay > argument.max) {
                parts.push({ kind: "argument", text, label: argument.name, refused: true })
                return refuse(`Invalid ${argument.name}. Expected a duration such as 10m or 1h30m from 1s to 1h`)
            }
            values[argument.name] = delay
            parts.push({ kind: "argument", text, label: argument.name, value: delay.toLocaleString("en-US").replaceAll(",", "_") })
        }
    }
    if (next < words.length) {
        parts.push({ kind: "argument", text: tail.slice(words[next]!.from, words.at(-1)!.to), label: "Unexpected", refused: true })
        return refuse("Too many arguments")
    }
    return { parts, reply: registered[name]!.run(values), outcome: "runs", note: "Every argument converts, so execute runs with typed values" }
}

/** The lines the page offers. The first one is on the page before any script runs */
export const offered = ['!greet "Ada Lovelace"', "!greet Ada Lovelace", "!remind 10m Check the oven", "!remind soon Check the oven"] as const
