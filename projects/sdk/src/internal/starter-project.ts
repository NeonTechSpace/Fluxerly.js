/**
 * Writes a ready-to-run starter or example bot project for `fluxerly init`, in JavaScript, TypeScript or TypeScript
 * with the native Effect API.
 * Invariant: Existing files are never replaced. A conflict writes nothing, and a failed write removes only the files
 * this run created. Two files are no conflict. An existing .env is kept, because it holds the bot's own token, and an
 * existing .gitignore is kept with only its missing starter lines appended, last, after every other file is written.
 * Each bot file comes from the example folder that the package ships in examples/<name>
 */

import { appendFileSync, closeSync, existsSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { newAgentsFile, writeAgentsSection, type AgentsPackageManager } from "./agents-section.js"

/** The starters init writes, in the order the prompt offers them */
export const starterTemplates = ["js", "ts", "effect"] as const
export type StarterTemplate = (typeof starterTemplates)[number]

/** The shipped example projects init can scaffold */
export const starterExamples = ["starter", "small-bot", "moderation", "reaction-roles", "tickets", "welcome"] as const
export type StarterExample = (typeof starterExamples)[number]

/** Optional package manager and example selection for writeStarterProject */
export interface StarterWriteOptions {
    readonly manager?: AgentsPackageManager | undefined
    readonly example?: StarterExample | undefined
}

/** The lines the starter needs in .gitignore, so the token and the installed packages stay out of version control */
const ignoredLines = ["node_modules", ".env"]

/** Thrown when a file that init writes already exists. Nothing was written */
export class StarterConflictError extends Error {
    override readonly name = "StarterConflictError"
    constructor(readonly conflicts: readonly string[]) {
        super(`These files already exist: ${conflicts.join(", ")}`)
    }
}

// Each example ships bot.js, bot.ts and bot-effect.ts in examples/<name>, read from the installed package so init
// writes the same bots the documentation shows. Each bot exports its options without the token, so its test can run
// them through createTestBot without a token or a network
const starterBots = { js: "bot.js", ts: "bot.ts", effect: "bot-effect.ts" } satisfies Record<StarterTemplate, string>
const starterTests = {
    js: "bot.test.js",
    ts: "bot.test.ts",
    effect: "bot-effect.test.ts",
} satisfies Record<StarterTemplate, string>

const starterBot = (packageRoot: string, example: StarterExample, template: StarterTemplate) =>
    readFileSync(join(packageRoot, "examples", example, starterBots[template]), "utf8")

const defaultTest = (botFile: string) => `import assert from "node:assert/strict"
import { test } from "node:test"
import { createTestBot } from "@neontechspace/fluxerly/testing"
import { bot } from "./${botFile}"

// createTestBot runs the bot against an in-memory Fluxer, so no token or network is needed
test("the bot answers !ping with Pong! and ignores other messages", async () => {
    await using testBot = createTestBot(bot)
    await testBot.ready()

    // The say method sends a message as a user and returns the messages the bot sent in response
    const replies = await testBot.say("!ping")
    // Checked first, because a failed assertion and a failed cleanup together can hide the reason behind SuppressedError
    assert.deepEqual(testBot.failures(), [])
    assert.deepEqual(replies.map((message) => message.content), ["Pong!"])
    assert.deepEqual(await testBot.say("hello"), [])
})
`

const effectTest = `import assert from "node:assert/strict"
import { test } from "node:test"
import { Effect } from "effect"
import { createTestBot } from "@neontechspace/fluxerly/effect/testing"
import { bot } from "./bot.ts"

// createTestBot runs the bot against an in-memory Fluxer, so no token or network is needed
test("the bot answers !ping with Pong! and ignores other messages", async () => {
    // Effect.scoped shuts the test bot down once the conversation ends
    const { ping, hello } = await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const testBot = yield* createTestBot(bot)
                yield* testBot.ready()
                // The say method sends a message as a user and returns the messages the bot sent in response
                return { ping: yield* testBot.say("!ping"), hello: yield* testBot.say("hello") }
            }),
        ),
    )

    assert.deepEqual(ping.map((message) => message.content), ["Pong!"])
    assert.deepEqual(hello, [])
})
`

// Node.js runs .ts files directly by removing their types, so the scripts need no build step. Removing types checks
// nothing, so a TypeScript starter also gets a check script that runs the compiler.
// The dev script restarts the bot when a file changes. Node.js stops the running bot with SIGTERM and waits for it to
// exit, and runBot then closes the connection with code 1000, which ends the Fluxer session instead of leaving it open.
// The test script ends a test that never settles: The timeout fails the test, and only forcing the exit stops the process
const packageJson = (botFile: string) =>
    `${JSON.stringify(
        {
            private: true,
            type: "module",
            scripts: {
                start: `node --env-file-if-exists=.env ${botFile}`,
                dev: `node --watch --env-file-if-exists=.env ${botFile}`,
                test: "node --test --test-timeout=30000 --test-force-exit",
                ...(botFile.endsWith(".ts") ? { check: "tsc" } : {}),
            },
        },
        null,
        2,
    )}\n`

// TypeScript only checks the code, for editors and the check script. The last three settings keep it in a form Node.js
// can run directly
const tsconfig = `${JSON.stringify(
    {
        compilerOptions: {
            target: "ES2024",
            module: "NodeNext",
            types: ["node"],
            strict: true,
            noEmit: true,
            allowImportingTsExtensions: true,
            verbatimModuleSyntax: true,
            erasableSyntaxOnly: true,
        },
    },
    null,
    4,
)}\n`

function starterTest(packageRoot: string, example: StarterExample, template: StarterTemplate): string {
    const shippedPath = join(packageRoot, "examples", example, starterTests[template])
    if (existsSync(shippedPath)) {
        const source = readFileSync(shippedPath, "utf8")
        return template === "effect" ? source.replace(/(["'])\.\/bot-effect\.ts\1/g, "$1./bot.ts$1") : source
    }
    if (template === "js") return defaultTest("bot.js")
    return template === "ts" ? defaultTest("bot.ts") : effectTest
}

const exampleEnvLines: Readonly<Record<StarterExample, readonly string[]>> = {
    starter: ["FLUXER_BOT_TOKEN="],
    "small-bot": ["FLUXER_BOT_TOKEN=", "# WELCOME_CHANNEL_ID="],
    moderation: ["FLUXER_BOT_TOKEN="],
    tickets: ["FLUXER_BOT_TOKEN=", "TICKET_CATEGORY_ID=", "TICKET_STAFF_ROLE_ID="],
    welcome: ["FLUXER_BOT_TOKEN=", "WELCOME_CHANNEL_ID=", "# WELCOME_ROLE_ID="],
    "reaction-roles": ["FLUXER_BOT_TOKEN=", "ROLE_CHANNEL_ID=", "ROLE_MESSAGE_ID=", "ROLE_ID=", "# ROLE_EMOJI=✅"],
}

function starterEnvTemplate(example: StarterExample): string {
    return `${exampleEnvLines[example].join("\n")}\n`
}

/** The files init writes for a template and example, in the order it reports them */
function starterFiles(
    project: string,
    packageRoot: string,
    template: StarterTemplate,
    options: { readonly manager: AgentsPackageManager | undefined; readonly example: StarterExample },
): ReadonlyMap<string, string> {
    const { manager, example } = options
    const envTemplate = starterEnvTemplate(example)
    const shared = (): [string, string][] => [
        [".env.example", envTemplate],
        [".env", envTemplate],
        [".gitignore", `${ignoredLines.join("\n")}\n`],
        ["AGENTS.md", newAgentsFile(project, packageRoot, manager)],
    ]
    if (template === "js")
        return new Map([
            ["package.json", packageJson("bot.js")],
            ["bot.js", starterBot(packageRoot, example, template)],
            ["bot.test.js", starterTest(packageRoot, example, template)],
            ...shared(),
        ])
    return new Map([
        ["package.json", packageJson("bot.ts")],
        ["tsconfig.json", tsconfig],
        ["bot.ts", starterBot(packageRoot, example, template)],
        ["bot.test.ts", starterTest(packageRoot, example, template)],
        ...shared(),
    ])
}

/** What one run of writeStarterProject changed */
export interface StarterResult {
    /** The files this run created, in the order it wrote them */
    readonly written: readonly string[]
    /** The lines this run appended to an existing .gitignore. None when it had them all or did not exist */
    readonly ignored: readonly string[]
}

/**
 * Whether a later line of a .gitignore can re-include `rule`: A negation of the rule itself, also when it escapes
 * characters with a backslash as in !\.env, or any negated pattern with a wildcard. This is no full Git matcher. A
 * wildcard that spares the file only costs an extra line, while a negation of another path, such as the common
 * !.env.example, adds nothing
 */
function reincludes(line: string, rule: string): boolean {
    if (!line.startsWith("!")) return false
    return /[*?[]/.test(line) || line.replace(/^!\/?/, "").replace(/\\(.)/g, "$1").replace(/\/$/, "") === rule
}

/** Append the starter lines that `file` does not effectively ignore, keeping its text, and return the lines added */
function addMissingIgnoredLines(file: string): readonly string[] {
    const text = readFileSync(file, "utf8")
    // Git ignores trailing spaces, while a leading space is part of the pattern
    const lines = text.split(/\r?\n/).map((line) => line.trimEnd())
    const missing = ignoredLines.filter((rule) => {
        const last = lines.lastIndexOf(rule)
        return last === -1 || lines.slice(last + 1).some((line) => reincludes(line, rule))
    })
    if (missing.length === 0) return []
    const lineEnd = text.includes("\r\n") ? "\r\n" : "\n"
    // A file that ends without a line break gets one first, so the added lines start on their own line
    const lead = text === "" || text.endsWith("\n") ? "" : lineEnd
    appendFileSync(file, `${lead}${missing.map((line) => `${line}${lineEnd}`).join("")}`)
    return missing
}

/** Write a starter or example project into `project` and report what changed, or throw StarterConflictError */
export function writeStarterProject(
    project: string,
    packageRoot: string,
    template: StarterTemplate = "js",
    options?: AgentsPackageManager | StarterWriteOptions,
): StarterResult {
    const manager = typeof options === "string" ? options : options?.manager
    const example: StarterExample = typeof options === "string" ? "starter" : (options?.example ?? "starter")
    const files = starterFiles(project, packageRoot, template, { manager, example })
    const conflicts = [...files.keys()].filter(
        (name) => name !== ".env" && name !== ".gitignore" && name !== "AGENTS.md" && existsSync(join(project, name)),
    )
    if (conflicts.length > 0) throw new StarterConflictError(conflicts)
    const written: string[] = []
    let ignored: readonly string[] = []
    let current = ""
    try {
        // The wx flag refuses a file that appeared after the check, so a concurrent writer's file is never replaced.
        // A file counts as created once opened, so a failed write removes its partial content
        for (const [name, text] of files) {
            current = name
            let descriptor: number
            try {
                // Only the bot's own account may read the token in .env
                descriptor = openSync(join(project, name), "wx", name === ".env" ? 0o600 : 0o666)
            } catch (error) {
                // An existing .env holds the bot's own token, so it is kept. An existing .gitignore or AGENTS.md is
                // kept too and updated in place below
                const keep = name === ".env" || name === ".gitignore" || name === "AGENTS.md"
                if (keep && (error as NodeJS.ErrnoException).code === "EEXIST") continue
                throw error
            }
            written.push(name)
            try {
                writeFileSync(descriptor, text)
            } finally {
                closeSync(descriptor)
            }
        }
        if (!written.includes("AGENTS.md")) writeAgentsSection(project, packageRoot, manager)
        // Last, so a failure above leaves the user's .gitignore as it was
        if (!written.includes(".gitignore")) ignored = addMissingIgnoredLines(join(project, ".gitignore"))
    } catch (error) {
        for (const name of written) rmSync(join(project, name), { force: true })
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new StarterConflictError([current])
        throw error
    }
    return { written, ignored }
}
