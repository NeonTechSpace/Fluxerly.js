// Read the editor's syntax tree without evaluating shared or unfinished code in the page
import { typescriptLanguage } from "@codemirror/lang-javascript"
import type { PlaygroundPreset, PlaygroundQuickPrompt } from "../islands/playground-presets"

type SyntaxNode = ReturnType<typeof typescriptLanguage.parser.parse>["topNode"]

function text(code: string, node: SyntaxNode | null | undefined): string {
    return node ? code.slice(node.from, node.to) : ""
}

function literal(code: string, node: SyntaxNode | null | undefined): string | undefined {
    if (node?.name !== "String") return undefined
    const raw = text(code, node)
    if (!raw.includes("\\")) return raw.slice(1, -1)
    if (raw.startsWith('"')) {
        try {
            return JSON.parse(raw) as string
        } catch {
            // Incomplete literals are normal while typing
        }
    }
    return undefined
}

function key(code: string, property: SyntaxNode): string {
    return literal(code, property.firstChild) ?? text(code, property.getChild("PropertyDefinition"))
}

function field(code: string, object: SyntaxNode | null | undefined, name: string) {
    return object?.getChildren("Property").find((property) => key(code, property) === name)?.lastChild
}

function botOptions(code: string, preParsed?: SyntaxNode) {
    const script = preParsed ?? typescriptLanguage.parser.parse(code).topNode
    for (let statement = script.firstChild; statement; statement = statement.nextSibling) {
        const exported = statement.name === "ExportDeclaration"
        if (!exported && statement.name !== "ExpressionStatement") continue
        const value = statement.getChild("VariableDeclaration") ?? statement.getChild("AwaitExpression") ?? statement
        const call = value.getChild("CallExpression")
        const name = text(code, call?.getChild("VariableName"))
        // The live and offline variants of a starter can share a factory. Inspect only
        // the exported bot's direct return, without running a user-supplied function
        if (exported && name === "makeBot" && text(code, value.getChild("VariableDefinition")) === "bot") {
            const factory = script.getChildren("FunctionDeclaration").find(
                (fn) => text(code, fn.getChild("VariableDefinition")) === name,
            )
            const result = factory?.getChild("Block")?.getChild("ReturnStatement")?.getChild("CallExpression")
            if (text(code, result?.getChild("VariableName")) === "defineBot") {
                const object = result?.getChild("ArgList")?.getChild("ObjectExpression")
                if (object) return { object, statement, inline: false }
            }
        }
        if (call && (name === "runBot" || (exported && name === "defineBot"))) {
            const object = call.getChild("ArgList")?.getChild("ObjectExpression")
            if (object) return { object, statement, inline: name === "runBot" }
        }
        const object = exported && value.getChild("ObjectExpression")
        if (object && (field(code, object, "commands") || field(code, object, "events"))) {
            return { object, statement, inline: false }
        }
    }
}

/** Move only the launch options out of a guide's top-level runBot call, leaving its handlers intact */
export function splitInlineBot(code: string) {
    const source = botOptions(code)
    if (!source?.inline) return
    const { object, statement } = source
    if (!field(code, object, "commands") && !field(code, object, "events")) return
    const launch: string[] = []
    const options: string[] = []
    for (const property of object.getChildren("Property")) {
        const name = key(code, property)
        const target = ["token", "processSignals", "signal", "reportFailure", "drainMs"].includes(name)
            ? launch
            : options
        target.push(text(code, property))
    }
    return {
        start: statement.from,
        end: statement.to,
        options: `{\n    ${options.join(",\n    ")},\n}`,
        launch,
        program: text(code, statement.getChild("VariableDeclaration")?.getChild("VariableDefinition")),
    }
}

interface PlaygroundCommand extends PlaygroundQuickPrompt {
    readonly content?: string
    readonly embed?: { readonly title: string; readonly description?: string }
    readonly poll?: { readonly question: string; readonly answers: readonly string[] }
    readonly includes?: string
}

// Sample values for the named arguments used by the guides
const examples = new Map([
    ["name", "Luna Wave"],
    ["delay", "10m"],
    ["seconds", "10"],
    ["note", "stretch"],
    ["count", "5"],
    ["text", "Hello Fluxer"],
    ["user", "<@42>"],
    ["version", "1004.0.0"],
    ["summary", "New release"],
])

function replyExpectation(code: string, handler: SyntaxNode, message: string, values: ReadonlyMap<string, string>) {
    const contents = new Set<string | undefined>()
    let title: string | undefined
    let description: string | undefined
    let includes: string | undefined
    let sendsEmbed = false
    let poll: PlaygroundCommand["poll"]
    handler.cursor().iterate((node) => {
        if (node.name !== "CallExpression") return
        const call = node.node
        const name = text(code, call.getChild("VariableName"))
        const argument = call.getChild("ArgList")?.firstChild?.nextSibling
        if (name === "help" || name === "sendHelp") includes = message
        if (name === "reply") {
            sendsEmbed = Boolean(field(code, argument, "embeds"))
            const survey = field(code, argument, "poll")
            if (survey) {
                const question = literal(code, field(code, survey, "question"))
                const answers = field(code, survey, "answers")
                    ?.getChildren("ObjectExpression")
                    .map((answer) => literal(code, field(code, answer, "text")))
                if (question && answers?.length && answers.every((answer) => answer !== undefined)) {
                    poll = { question, answers }
                }
            }
            const contentField = field(code, argument, "content")
            let content = literal(code, argument) ?? literal(code, contentField)
            if ((sendsEmbed || poll) && !contentField) content = ""
            if (argument?.name === "MemberExpression") content = values.get(text(code, argument))
            if (argument?.name === "TemplateString") {
                const template = text(code, argument).slice(1, -1)
                const rendered = template.replace(/\$\{(values\.\w+)\}/g, (match, key) => values.get(key) ?? match)
                if (!rendered.includes("${") && !rendered.includes("\\")) content = rendered
            }
            contents.add(content)
        }
        const method = text(code, call.firstChild?.getChild("PropertyName"))
        if (method === "title") title = literal(code, argument)
        if (method === "description") description = literal(code, argument) ?? values.get(text(code, argument))
    })
    // Branches can reply differently. Only assert a literal when every reply agrees
    if (contents.size > 1) return {}
    const [content] = contents
    if (sendsEmbed && title) return { content, embed: { title, description } }
    return { content, includes, poll }
}

export function playgroundCommands(code: string, preParsed?: SyntaxNode): PlaygroundCommand[] {
    const source = botOptions(code, preParsed)
    if (!source) return []
    const router = field(code, source.object, "commands")
    const prefix = literal(code, field(code, router, "prefix"))
    const prompts: PlaygroundCommand[] = []
    if (prefix !== undefined) {
        const quoted = text(code, field(code, router, "parse")).endsWith(".parseQuoted")
        for (const command of field(code, router, "commands")?.getChildren("Property") ?? []) {
            const name = key(code, command)
            const config = command.lastChild
            const handler = field(code, config, "execute")
            if (!name || !handler || text(code, field(code, config, "hidden")) === "true") continue
            const values = new Map<string, string>()
            for (const argument of field(code, config, "arguments")?.getChildren("Property") ?? []) {
                if (text(code, field(code, argument.lastChild, "optional")) === "true") continue
                const keyName = key(code, argument)
                const sample = examples.get(keyName)
                if (!sample) continue
                const rest = text(code, field(code, argument.lastChild, "rest")) === "true"
                values.set(`values.${keyName}`, quoted || rest ? sample : sample.split(" ")[0]!)
            }
            const args = [...values.values()].map((value) =>
                quoted && value.includes(" ") ? JSON.stringify(value) : value,
            )
            const message = [prefix + name, ...args].join(" ")
            const hint = literal(code, field(code, config, "description")) ?? "Run this command"
            prompts.push({ message, hint, ...replyExpectation(code, handler, message, values) })
        }
    }
    const listener = field(code, field(code, source.object, "events"), "messageCreate")
    if (listener) {
        const messages = new Set<string>()
        listener.cursor().iterate((node) => {
            if (node.name !== "BinaryExpression") return
            const comparison = node.node
            if (text(code, comparison.firstChild) !== "message.content") return
            if (!["===", "!=="].includes(text(code, comparison.getChild("CompareOp")))) return
            const message = literal(code, comparison.lastChild)
            if (message) messages.add(message)
        })
        const expected = replyExpectation(code, listener, "", new Map())
        for (const message of messages) prompts.push({ message, hint: "Trigger the message handler", ...expected })
    }
    return prompts
}

/** Where the code answers this message or event, so the editor can show which lines are at work */
export function handlerSpan(
    code: string,
    cause: { readonly message: string } | { readonly event: string },
    preParsed?: SyntaxNode,
): { readonly from: number; readonly to: number } | undefined {
    const source = botOptions(code, preParsed)
    if (!source) return
    const property = (object: SyntaxNode | null | undefined, name: string) =>
        object?.getChildren("Property").find((entry) => key(code, entry) === name)
    const span = (found: SyntaxNode | undefined) => found && { from: found.from, to: found.to }
    const events = field(code, source.object, "events")
    if ("event" in cause) return span(property(events, cause.event))
    const router = field(code, source.object, "commands")
    const prefix = literal(code, field(code, router, "prefix"))
    if (prefix && cause.message.startsWith(prefix)) {
        const name = cause.message.slice(prefix.length).split(/\s/, 1)[0]!
        const command = property(field(code, router, "commands"), name)
        if (command) return span(command)
    }
    return span(property(events, "messageCreate"))
}

/** The argument a command's reply refuses: Its name in the code, and the word of the message that did not fit */
export function refusedArgument(code: string, message: string, reply: string, preParsed?: SyntaxNode) {
    const name = /^(?:Invalid|Missing) ([\w-]+)\b/.exec(reply)?.[1]
    const router = field(code, botOptions(code, preParsed)?.object, "commands")
    const prefix = literal(code, field(code, router, "prefix"))
    if (!name || !prefix || !message.startsWith(prefix)) return
    const words = [...message.slice(prefix.length).matchAll(/"[^"]*"|\S+/g)]
    const command = field(code, field(code, router, "commands"), words[0]?.[0] ?? "")
    const args = field(code, command, "arguments")?.getChildren("Property") ?? []
    const at = args.findIndex((entry) => key(code, entry) === name)
    const label = args[at]?.getChild("PropertyDefinition")
    if (!label) return
    const word = words[at + 1]
    const from = prefix.length + (word?.index ?? 0)
    const rest = text(code, field(code, args[at]!.lastChild, "rest")) === "true"
    return {
        name,
        code: { from: label.from, to: label.to },
        word: word && { from, to: rest ? message.length : from + word[0].length },
    }
}

/** Preserve the curated messages and fault injections only while the matching preset is loaded */
export function playgroundPrompts(code: string, preset: PlaygroundPreset, memberId?: string, preParsed?: SyntaxNode) {
    // Moderation needs a real target in the running community, whose IDs can change between runs
    if (code === preset.code && preset.example === "moderation" && memberId && /^\d+$/.test(memberId)) {
        const member = `<@${memberId}>`
        const quickPrompts = [
            { message: `!timeout ${member} 10m`, hint: "Time out the member for ten minutes" },
            ...preset.quickPrompts,
            { message: `!kick ${member}`, hint: "Remove the member from the community" },
            { message: `!tempban ${member} 7d`, hint: "Ban the member for one week" },
            { message: `!ban ${member}`, hint: "Ban the member permanently" },
        ]
        return { quickMessages: quickPrompts.map(({ message }) => message), quickPrompts }
    }
    if (code === preset.code) return preset
    const quickPrompts = playgroundCommands(code, preParsed).map(({ message, hint }) => ({ message, hint }))
    return { quickMessages: quickPrompts.map(({ message }) => message), quickPrompts }
}
