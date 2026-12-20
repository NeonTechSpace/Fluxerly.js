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
import {
    starterBots,
    starterEnvTemplate,
    starterScripts,
    starterTests,
    starterTestSource,
    starterTsconfig,
    type StarterExample,
    type StarterTemplate,
} from "./starter-data.js"

export { starterExamples, starterTemplates, type StarterExample, type StarterTemplate } from "./starter-data.js"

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
const starterBot = (packageRoot: string, example: StarterExample, template: StarterTemplate) =>
    readFileSync(join(packageRoot, "examples", example, starterBots[template]), "utf8")

const packageJson = (botFile: string) =>
    `${JSON.stringify(
        {
            private: true,
            type: "module",
            scripts: starterScripts(botFile),
        },
        null,
        2,
    )}\n`

function starterTest(packageRoot: string, example: StarterExample, template: StarterTemplate): string {
    const shippedPath = join(packageRoot, "examples", example, starterTests[template])
    return starterTestSource(readFileSync(shippedPath, "utf8"), template)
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
        ["tsconfig.json", starterTsconfig],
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
