/**
 * Runs `fluxerly init`: It chooses the starter, writes it, installs its dependencies with the package manager that
 * launched init, and prints the next steps.
 * The starter is the one the --template option names, a choice from a prompt when both standard streams are terminals,
 * or JavaScript otherwise, so scripts and CI never wait for input. The prompt is an arrow-key menu when the input
 * terminal supports raw mode, and a numbered question otherwise
 */

import { spawn } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs"
import { join, resolve } from "node:path"
import { emitKeypressEvents, type Key } from "node:readline"
import { createInterface } from "node:readline/promises"
import { AgentsSectionError } from "./agents-section.js"
import { isHelpFlag, readOptionValue, splitOption } from "./cli-args.js"
import { maskText } from "./masking.js"
import { isSupportedNodeVersion, nodeEngineRange } from "./node-support.js"
import {
    createCliErrorWriter,
    createCliTheme,
    truncateVisible,
    type CliStreamLike,
    type CliTheme,
} from "./cli-theme.js"
import { starterSettings } from "./starter-data.js"
import {
    StarterConflictError,
    starterExamples,
    starterTemplates,
    writeStarterProject,
    type StarterExample,
    type StarterResult,
    type StarterTemplate,
} from "./starter-project.js"

export { starterExamples, type StarterExample }

/** The streams init talks through. Their isTTY flags decide whether it asks, and raw mode decides how */
interface InitStreams {
    readonly input: NodeJS.ReadableStream & {
        readonly isTTY?: boolean
        readonly isRaw?: boolean
        setRawMode?(mode: boolean): unknown
    }
    // A terminal's hasColors and getColorDepth respect NO_COLOR and FORCE_COLOR
    readonly output: NodeJS.WritableStream &
        CliStreamLike & {
            on?(event: "resize", listener: () => void): unknown
            off?(event: "resize", listener: () => void): unknown
        }
    readonly env?: Readonly<Record<string, string | undefined>> | undefined
    readonly platform?: NodeJS.Platform | undefined
}
type MenuInput = InitStreams["input"] & { setRawMode(mode: boolean): unknown }

const question = "Which starter should fluxerly init write?"
interface MenuChoice<T extends string> {
    readonly value: T
    readonly name: string
    readonly description: string
    readonly label: string
}

const templateChoices: readonly MenuChoice<StarterTemplate>[] = [
    { value: "js", name: "JavaScript", description: "Zero-build ESM starter", label: "JavaScript" },
    { value: "ts", name: "TypeScript", description: "Native .ts with TypeScript 7 check", label: "TypeScript" },
    {
        value: "effect",
        name: "Effect",
        description: "TypeScript with the native Effect API",
        label: "Effect (TypeScript with the native Effect API)",
    },
]
const templateMenu = [question, ...templateChoices.map(({ label }, index) => `  ${index + 1}. ${label}`)].join("\n")
export const templateQuestion = "Enter 1, 2 or 3, or press Enter for JavaScript: "

const examplePromptHeading = "Which bot example should fluxerly init write?"
const exampleChoices: readonly MenuChoice<StarterExample>[] = [
    { value: "starter", name: "starter", description: "Minimal !ping starter bot", label: "starter" },
    {
        value: "small-bot",
        name: "small-bot",
        description: "Multi-command community bot with embeds and welcome",
        label: "small-bot",
    },
    {
        value: "moderation",
        name: "moderation",
        description: "Timeout, kick, ban, tempban and message cleanup commands",
        label: "moderation",
    },
    {
        value: "reaction-roles",
        name: "reaction-roles",
        description: "Assign and remove roles from message reactions",
        label: "reaction-roles",
    },
    { value: "tickets", name: "tickets", description: "Channel-based support ticket workflow", label: "tickets" },
    {
        value: "welcome",
        name: "welcome",
        description: "Greet new members with optional auto-role",
        label: "welcome",
    },
]
const exampleMenu = [
    examplePromptHeading,
    ...exampleChoices.map(({ name, description }, index) => `  ${index + 1}. ${name} (${description})`),
].join("\n")
export const exampleQuestion = "Enter 1 to 6, or press Enter for starter: "

// A Map has no inherited keys, so an answer such as "constructor" matches nothing
const templateAnswers = new Map<string, StarterTemplate>([
    ["", "js"],
    ["1", "js"],
    ["2", "ts"],
    ["3", "effect"],
])
const exampleAnswers = new Map<string, StarterExample>([
    ["", "starter"],
    ...exampleChoices.map(({ value }, index) => [String(index + 1), value] as const),
    ...exampleChoices.map(({ value }) => [value, value] as const),
])

const isTemplate = (value: string | undefined): value is StarterTemplate =>
    starterTemplates.some((template) => template === value)
const isExample = (value: string | undefined): value is StarterExample =>
    starterExamples.some((example) => example === value)
const isManager = (value: string | undefined): value is PackageManager =>
    value === "npm" || value === "pnpm" || value === "bun"
const availableExamplesText = `${starterExamples.slice(0, -1).join(", ")} and ${starterExamples.at(-1)}`

export interface ParsedInitArguments {
    readonly template: StarterTemplate | undefined
    readonly install: boolean
    readonly dir?: string
    readonly manager?: PackageManager
    readonly example?: StarterExample
}

interface MutableInitParseState {
    template: StarterTemplate | undefined
    install: boolean
    flagDir: string | undefined
    positionalDir: string | undefined
    manager: PackageManager | undefined
    example: StarterExample | undefined
}

type InitOptionHandler = (value: string | undefined, state: MutableInitParseState) => string | undefined

const initValueOptionHandlers: Readonly<Record<string, InitOptionHandler>> = {
    "--template": (value, state) => {
        if (state.template !== undefined) return "The --template option was passed more than once"
        if (value === undefined || value === "")
            return "Missing value for --template. Supported templates are js, ts and effect"
        if (!isTemplate(value))
            return `Unsupported --template value "${value}". Supported templates are js, ts and effect`
        state.template = value
        return undefined
    },
    "--dir": (value, state) => {
        if (state.flagDir !== undefined) return "The --dir option was passed more than once"
        if (state.positionalDir !== undefined) return "Pass either a positional folder path or --dir, not both"
        if (value === undefined || value.trim() === "" || value.startsWith("-")) return "Missing folder path for --dir"
        state.flagDir = value
        return undefined
    },
    "--pm": (value, state) => {
        if (state.manager !== undefined) return "The --pm option was passed more than once"
        if (value === undefined || value === "")
            return "Missing value for --pm. Supported package managers are npm, pnpm and bun"
        if (!isManager(value))
            return `Unsupported --pm value "${value}". Supported package managers are npm, pnpm and bun`
        state.manager = value
        return undefined
    },
    "--example": (value, state) => {
        if (state.example !== undefined) return "The --example option was passed more than once"
        if (value === undefined || value === "")
            return `Missing value for --example. Available examples are ${availableExamplesText}`
        if (!isExample(value))
            return `Unsupported --example value "${value}". Available examples are ${availableExamplesText}`
        state.example = value
        return undefined
    },
}

function parseInitArgumentsDetailed(
    args: readonly string[],
): ParsedInitArguments | "help" | { readonly error: string } {
    const state: MutableInitParseState = {
        template: undefined,
        install: true,
        flagDir: undefined,
        positionalDir: undefined,
        manager: undefined,
        example: undefined,
    }
    for (let index = 0; index < args.length; index++) {
        const arg = args[index] ?? ""
        if (isHelpFlag(arg)) return "help"
        const { flag, inlineValue } = splitOption(arg)
        if (flag === "--no-install") {
            if (inlineValue !== undefined) return { error: "The --no-install option does not take a value" }
            if (!state.install) return { error: "The --no-install option was passed more than once" }
            state.install = false
            continue
        }
        const handler = Object.hasOwn(initValueOptionHandlers, flag) ? initValueOptionHandlers[flag] : undefined
        if (handler !== undefined) {
            const { value, nextIndex } = readOptionValue(args, index, inlineValue)
            const error = handler(value, state)
            if (error !== undefined) return { error }
            index = nextIndex
            continue
        }
        if (arg.startsWith("-")) return { error: `Unknown argument "${arg}" for init` }
        if (arg.trim() === "") return { error: "Target folder path cannot be empty" }
        if (state.flagDir !== undefined) return { error: "Pass either a positional folder path or --dir, not both" }
        if (state.positionalDir !== undefined)
            return { error: `Unexpected argument "${arg}". Pass at most one target folder` }
        state.positionalDir = arg
    }
    const dir = state.flagDir ?? state.positionalDir
    return {
        template: state.template,
        install: state.install,
        ...(dir !== undefined ? { dir } : {}),
        ...(state.manager !== undefined ? { manager: state.manager } : {}),
        ...(state.example !== undefined ? { example: state.example } : {}),
    }
}

/** What the arguments after `init` ask for, "help" for help flags, or "invalid" for arguments init does not accept */
export function parseInitArguments(args: readonly string[]): ParsedInitArguments | "help" | "invalid" {
    const parsed = parseInitArgumentsDetailed(args)
    if (parsed === "help") return "help"
    return "error" in parsed ? "invalid" : parsed
}

async function pickFromNumberedPrompt<T extends string>(options: {
    readonly menu: string
    readonly promptText: string
    readonly retryHint: string
    readonly answers: ReadonlyMap<string, T>
    readonly streams: InitStreams
}): Promise<T | "cancelled"> {
    const { input, output } = options.streams
    const prompt = createInterface({ input, output })
    // Ctrl+C and the end of input close the prompt, which cancels the question
    const closed = new Promise<"cancelled">((resolve) => prompt.once("close", () => resolve("cancelled")))
    try {
        output.write(`${options.menu}\n`)
        for (;;) {
            const answer = await Promise.race([
                prompt.question(options.promptText).then(
                    (text) => options.answers.get(text.trim()) ?? null,
                    // allow-silent: A question pending when the prompt closes rejects, and init reports the cancellation
                    () => "cancelled" as const,
                ),
                closed,
            ])
            if (answer !== null) return answer
            output.write(`${options.retryHint}\n`)
        }
    } finally {
        prompt.close()
    }
}

/**
 * Select the starter: The named template, or a choice from the prompt. Returns "cancelled" when the prompt ends
 * without an answer, such as after Ctrl+C or Escape
 */
export async function selectStarterTemplate(
    template: StarterTemplate | undefined,
    streams: InitStreams,
): Promise<StarterTemplate | "cancelled"> {
    const { input, output, env, platform } = streams
    if (template !== undefined) return template
    if (!input.isTTY || !output.isTTY) return "js"
    if (typeof input.setRawMode === "function")
        return pickFromMenu({
            input: input as MenuInput,
            output,
            env,
            platform,
            heading: question,
            menuChoices: templateChoices,
        })
    return pickFromNumberedPrompt({
        menu: templateMenu,
        promptText: templateQuestion,
        retryHint: "Enter 1, 2 or 3",
        answers: templateAnswers,
        streams,
    })
}

/**
 * Select the starter example: The named example, or a choice from the prompt in a terminal. Returns "cancelled" when
 * the prompt ends without an answer, such as after Ctrl+C or Escape
 */
export async function selectStarterExample(
    example: StarterExample | undefined,
    streams: InitStreams,
): Promise<StarterExample | "cancelled"> {
    const { input, output, env, platform } = streams
    if (example !== undefined) return example
    if (!input.isTTY || !output.isTTY) return "starter"
    if (typeof input.setRawMode === "function")
        return pickFromMenu({
            input: input as MenuInput,
            output,
            env,
            platform,
            heading: examplePromptHeading,
            menuChoices: exampleChoices,
        })
    return pickFromNumberedPrompt({
        menu: exampleMenu,
        promptText: exampleQuestion,
        retryHint: "Enter a number from 1 to 6 or an example name",
        answers: exampleAnswers,
        streams,
    })
}

/**
 * Show choices as a menu that ↑ and ↓ (or k and j) move through and Enter picks, then collapse it to one line
 * with the choice. Every line is truncated to the terminal width so soft wrapping never breaks cursor redraws, and
 * raw mode, resize listeners and the cursor are restored however the menu ends
 */
async function pickFromMenu<T extends string>(options: {
    readonly input: MenuInput
    readonly output: InitStreams["output"]
    readonly env?: Readonly<Record<string, string | undefined>> | undefined
    readonly platform?: NodeJS.Platform | undefined
    readonly heading: string
    readonly menuChoices: readonly MenuChoice<T>[]
}): Promise<T | "cancelled"> {
    const { input, output, env, platform, heading, menuChoices } = options
    const theme = createCliTheme(output, { env, platform })
    const maxWidth = () => Math.max(20, (output.columns ?? 80) - 1)
    const fit = (line: string) => truncateVisible(line, maxWidth(), theme.symbols.ellipsis)
    const keyHint = theme.capabilities.unicode
        ? "↑/↓ or j/k to move  Enter to select  Esc to cancel"
        : "Up/Down or j/k to move  Enter to select  Esc to cancel"
    let selected = 0
    // Each line clears what an earlier draw left on it and stays within one row so cursor-up redraws stay aligned
    const drawQuestion = () => `\x1b[2K${fit(theme.bold(heading))}\n`
    const drawBody = () =>
        [
            ...menuChoices.map(({ name, description }, index) => {
                const active = index === selected
                const lead = active ? theme.cyan(`${theme.symbols.pointer} ${name}`) : `  ${name}`
                const detail = description ? `  ${theme.muted(description)}` : ""
                return `\x1b[2K${fit(`${lead}${detail}`)}\n`
            }),
            `\x1b[2K${fit(theme.faint(keyHint))}\n`,
        ].join("")
    const bodyLines = menuChoices.length + 1
    const totalLines = bodyLines + 1

    const wasRaw = input.isRaw === true
    let onKeypress: ((text: string | undefined, key: Key | undefined) => void) | undefined
    let onEnd: (() => void) | undefined
    let onResize: (() => void) | undefined
    emitKeypressEvents(input)
    input.setRawMode(true)
    try {
        output.write(`\x1b[?25l${drawQuestion()}${drawBody()}`)
        const picked = await new Promise<number | null>((resolve, reject) => {
            onEnd = () => resolve(null)
            onResize = () => {
                try {
                    output.write(`\x1b[${totalLines}A${drawQuestion()}${drawBody()}`)
                } catch (error) {
                    reject(error)
                }
            }
            onKeypress = (_, key) => {
                try {
                    if (key === undefined) return
                    if ((key.ctrl === true && key.name === "c") || key.name === "escape") return resolve(null)
                    if (key.name === "return" || key.name === "enter") return resolve(selected)
                    const step =
                        key.name === "up" || key.name === "k" ? -1 : key.name === "down" || key.name === "j" ? 1 : 0
                    if (step === 0) return
                    // Moving past either end wraps around to the other
                    selected = (selected + step + menuChoices.length) % menuChoices.length
                    output.write(`\x1b[${bodyLines}A${drawBody()}`)
                } catch (error) {
                    reject(error)
                }
            }
            input.on("keypress", onKeypress)
            input.once("end", onEnd)
            output.on?.("resize", onResize)
            // An earlier menu paused the input, and adding a key listener does not resume it
            input.resume()
        })
        const answer = picked === null ? "" : ` ${theme.cyan(menuChoices[picked]!.label)}`
        output.write(`\x1b[${totalLines}A\x1b[0J${heading}${answer}\n`)
        return picked === null ? "cancelled" : menuChoices[picked]!.value
    } finally {
        if (onKeypress) input.off("keypress", onKeypress)
        if (onEnd) input.off("end", onEnd)
        if (onResize) output.off?.("resize", onResize)
        input.setRawMode(wasRaw)
        // Reading stops so the process can exit once init is done
        input.pause()
        output.write("\x1b[?25h")
    }
}

export type PackageManager = "npm" | "pnpm" | "bun"

/** The package manager that launched init, read from the user agent it sets, such as "pnpm/10.0.0 npm/? node/v24" */
export function detectPackageManager(userAgent: string | undefined): PackageManager {
    const name = userAgent?.split("/", 1)[0]
    return name === "pnpm" || name === "bun" ? name : "npm"
}

// The test and start scripts have a short form in every manager, while any other script needs the run command
const managers = {
    npm: {
        add: "install",
        exact: "--save-exact",
        dev: "--save-dev",
        run: "npm",
        check: "npm run check",
        watch: "npm run dev",
        cli: "npx --no fluxerly",
    },
    pnpm: {
        add: "add",
        exact: "--save-exact",
        dev: "--save-dev",
        run: "pnpm",
        check: "pnpm run check",
        watch: "pnpm dev",
        cli: "pnpm exec fluxerly",
    },
    // bun test is Bun's own test runner, so the package's scripts run through bun run
    bun: {
        add: "add",
        exact: "--exact",
        dev: "--dev",
        run: "bun run",
        check: "bun run check",
        watch: "bun run dev",
        cli: "bunx --no-install fluxerly",
    },
}
const installed = {
    js: "the SDK",
    ts: "the SDK, TypeScript and the Node.js types",
    effect: "the SDK, Effect, TypeScript and the Node.js types",
}

// Where the token and the invite are explained, under the address that the SDK's other documentation links use
const createBotGuide = "https://fluxerly.neontechspace.com/docs/create-a-bot/"

/** The SDK release that init installs, read from its own package.json */
interface SdkRelease {
    readonly version: string
    readonly peerDependencies: { readonly effect: string }
}

/** The install commands for a starter, each as the manager's name followed by its arguments */
function installCommands(
    manager: PackageManager,
    template: StarterTemplate,
    { version, peerDependencies }: SdkRelease,
): readonly (readonly string[])[] {
    const { add, exact, dev } = managers[manager]
    // Install the version that wrote the starter. A prerelease's API can change between versions, so it is pinned
    // exactly
    const sdk = [manager, add, ...(version.includes("-") ? [exact] : []), `@neontechspace/fluxerly@${version}`]
    // The lowest Effect release in the SDK's peer range, which the documentation recommends and the SDK is tested
    // against
    const effect = [manager, add, `effect@${peerDependencies.effect.replace(/^\^/, "")}`]
    // The check script runs TypeScript 7, the version that the SDK documents as required, and the SDK's types use the
    // Node.js types
    const typeTools = [manager, add, dev, "@types/node", "typescript@7"]
    if (template === "js") return [sdk]
    return template === "ts" ? [sdk, typeTools] : [sdk, effect, typeTools]
}

/** Runs a command in `cwd` with the terminal's standard streams, and resolves whether it ran and succeeded */
export type CommandRunner = (command: string, args: readonly string[], cwd: string) => Promise<boolean>

export const runCommand: CommandRunner = (command, args, cwd) =>
    new Promise((resolve) => {
        // On Windows, npm and pnpm are .cmd shims, which only a shell starts. Init builds every argument itself, so the
        // joined command line carries no user input
        const child =
            process.platform === "win32"
                ? spawn([command, ...args].join(" "), { cwd, stdio: "inherit", shell: true })
                : spawn(command, args, { cwd, stdio: "inherit" })
        // A manager that is not installed fails to start, and init reports the failed install
        child.once("error", () => resolve(false))
        child.once("close", (code) => resolve(code === 0))
    })

/** The streams, folders and package manager that init works with */
export interface InitEnvironment extends InitStreams {
    readonly errorOutput: NodeJS.WritableStream & CliStreamLike
    /** The folder the starter is written into */
    readonly project: string
    /** The installed SDK package, whose package.json names the version to install */
    readonly packageRoot: string
    readonly userAgent: string | undefined
    readonly nodeVersion?: string | undefined
    readonly run?: CommandRunner
}

function unsupportedNodeWarning(nodeVersion: string | undefined): string | undefined {
    const found = nodeVersion ?? process.versions.node
    if (isSupportedNodeVersion(found) !== false) return undefined
    return `Warning: Node.js ${found} does not meet ${nodeEngineRange}. Install the latest Node.js LTS before running the bot`
}

function detectUnlinkedAgentTools(targetProject: string, manager: PackageManager): string | undefined {
    const detected: { readonly label: string; readonly target: "claude" | "gemini" | "cursor" | "copilot" }[] = []
    for (const [name, target] of [
        ["CLAUDE.md", "claude"],
        ["GEMINI.md", "gemini"],
    ] as const) {
        const path = join(targetProject, name)
        if (existsSync(path) && !readFileSync(path, "utf8").includes("AGENTS.md"))
            detected.push({ label: name, target })
    }
    const cursorDir = join(targetProject, ".cursor")
    if (
        existsSync(cursorDir) &&
        statSync(cursorDir).isDirectory() &&
        !existsSync(join(targetProject, ".cursor/rules/fluxerly.mdc"))
    ) {
        detected.push({ label: ".cursor/", target: "cursor" })
    }
    const copilotFile = join(targetProject, ".github/copilot-instructions.md")
    if (existsSync(copilotFile)) {
        const text = readFileSync(copilotFile, "utf8")
        if (!text.includes("AGENTS.md") && !text.includes("<!-- fluxerly:start -->"))
            detected.push({ label: ".github/copilot-instructions.md", target: "copilot" })
    }
    if (detected.length === 0) return undefined
    const labels =
        detected.length === 1
            ? detected[0]!.label
            : `${detected
                  .slice(0, -1)
                  .map((item) => item.label)
                  .join(", ")} and ${detected.at(-1)!.label}`
    const targetFlag = detected.length === 1 ? detected[0]!.target : "all"
    return `Detected ${labels}. Link Fluxerly agent rules with: ${managers[manager].cli} agents --target ${targetFlag}`
}

/** The command that enters a folder, quoted when a shell would split or expand the path */
function enterFolder(dir: string, platform: NodeJS.Platform): string {
    if (/^[\w./:@+-]+$/.test(dir) || (platform === "win32" && /^[\w./\\:@+-]+$/.test(dir))) return `cd ${dir}`
    return platform === "win32" ? `cd "${dir}"` : `cd '${dir.replaceAll("'", String.raw`'\''`)}'`
}

function nextSteps(
    manager: PackageManager,
    {
        template,
        example,
        folder,
    }: { readonly template: StarterTemplate; readonly example: StarterExample; readonly folder?: string | undefined },
    theme: CliTheme,
    install?: readonly (readonly string[])[],
) {
    const { run, check, watch, cli } = managers[manager]
    const cmd = (text: string) => (theme.capabilities.color === "none" ? text : theme.cyanLight(text))
    const guideLink = theme.capabilities.color === "none" ? createBotGuide : theme.cyan(createBotGuide)
    const exampleInputs: Record<StarterExample, string> = {
        welcome: ":emit GUILD_MEMBER_ADD",
        tickets: "!ticket",
        "reaction-roles": ":react 100 ✅",
        starter: "!ping",
        "small-bot": "!greet Luna",
        moderation: "!clear 1",
    }
    const botFile = template === "js" ? "bot.js" : "bot.ts"
    const required = starterSettings[example].required.join(", ")
    const roleHint =
        example === "welcome"
            ? `\n   With WELCOME_ROLE_ID, add ${cmd("--permissions ManageRoles")} to the invite command`
            : ""
    const steps = [
        ...(folder === undefined ? [] : [`Open the project folder: ${cmd(folder)}`]),
        ...(install
            ? [[`Install ${installed[template]}:`, ...install.map((args) => `   ${cmd(args.join(" "))}`)].join("\n")]
            : []),
        `Test offline without a token or IDs: ${cmd(`${run} test`)}\n   Explore in a browser with ${cmd(`${manager} run playground`)} or run ${cmd(`${manager} run simulate`)} and try ${cmd(exampleInputs[example])}`,
        ...(template === "js" ? [] : [`Check the types: ${cmd(check)}`]),
        `For a live bot, set ${required} in .env\n   Check the settings with ${cmd(`${cli} doctor --launch`)}\n   Build an invite with ${cmd(`${cli} invite <applicationId> --from ${botFile}`)}${roleHint}\n   Verify the token with ${cmd(`${cli} verify`)}. Guide:\n   ${guideLink}`,
        `Start the bot: ${cmd(`${run} start`)}\n   While changing the bot, ${cmd(watch)} restarts it after each saved change`,
    ]
    const heading = theme.capabilities.color === "none" ? "Next steps:" : theme.bold(theme.violet("Next steps:"))
    return [
        "",
        heading,
        ...steps.map(
            (step, index) =>
                `${theme.capabilities.color === "none" ? `${index + 1}.` : theme.gold(`${index + 1}.`)} ${step}`,
        ),
    ].join("\n")
}

function writeInitStarter(options: {
    readonly targetProject: string
    readonly hasExplicitDir: boolean
    readonly packageRoot: string
    readonly template: StarterTemplate
    readonly manager: PackageManager
    readonly example: StarterExample
}): StarterResult | { readonly error: string } {
    const { targetProject, hasExplicitDir, packageRoot, template, manager, example } = options
    try {
        if (hasExplicitDir) {
            if (existsSync(targetProject) && !statSync(targetProject).isDirectory())
                return { error: `Target path "${targetProject}" is not a directory, so the init command wrote nothing` }
            mkdirSync(targetProject, { recursive: true })
        }
        return writeStarterProject(targetProject, packageRoot, template, { manager, example })
    } catch (error) {
        if (error instanceof StarterConflictError)
            return {
                error: `${error.message}, so the init command wrote nothing. Run it in a new folder with --dir <folder>, or move these files away first`,
            }
        if (error instanceof AgentsSectionError)
            return {
                error: `${error.message}. The init command wrote nothing. Repair the markers in AGENTS.md and try again`,
            }
        const code = (error as NodeJS.ErrnoException | null)?.code
        if (typeof code === "string") {
            const detail = maskText(error instanceof Error ? error.message : code).replace(/\.+$/, "")
            return {
                error:
                    code === "EEXIST" || code === "ENOTDIR"
                        ? `Target path "${targetProject}" is not a directory, so the init command wrote nothing`
                        : `Could not write starter project in "${targetProject}" (${detail})`,
            }
        }
        throw error
    }
}

/**
 * Run `fluxerly init` with the arguments after `init` and resolve its exit code, "help" for help flags, or "usage" for
 * arguments it does not accept. A failed install keeps the written files and prints the install commands instead
 */
export async function runInit(
    args: readonly string[],
    environment: InitEnvironment,
): Promise<0 | 1 | "usage" | "help"> {
    const { output, errorOutput, project, packageRoot, env, platform } = environment
    const theme = createCliTheme(output, { env, platform })
    const print = (text: string) => output.write(`${text}\n`)
    const printOk = (text: string) =>
        print(theme.capabilities.color === "none" ? text : `${theme.success(theme.symbols.pass)} ${text}`)
    const printWarn = (text: string) =>
        print(theme.capabilities.color === "none" ? text : `${theme.gold(theme.symbols.warn)} ${theme.gold(text)}`)
    const printError = createCliErrorWriter(errorOutput, { env, platform })

    const parsed = parseInitArgumentsDetailed(args)
    if (parsed === "help") return "help"
    if ("error" in parsed) {
        printError(parsed.error)
        return "usage"
    }

    const release = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as SdkRelease
    if (theme.capabilities.color !== "none") {
        const banner = theme.renderBanner({
            version: release.version,
            subtitle:
                parsed.example === undefined || parsed.example === "starter"
                    ? "Starter bot setup"
                    : `Example bot setup (${parsed.example})`,
            detail: parsed.dir !== undefined ? resolve(project, parsed.dir) : project,
        })
        if (banner) output.write(`${banner}\n`)
    }

    const template = await selectStarterTemplate(parsed.template, environment)
    if (template === "cancelled") {
        printError("The init command was cancelled and wrote nothing")
        return 1
    }

    const example = await selectStarterExample(parsed.example, environment)
    if (example === "cancelled") {
        printError("The init command was cancelled and wrote nothing")
        return 1
    }

    // The manager is known before any file is written, so the starter's AGENTS.md names its refresh command
    const manager = parsed.manager ?? detectPackageManager(environment.userAgent)
    const targetProject = parsed.dir !== undefined ? resolve(project, parsed.dir) : project
    const result = writeInitStarter({
        targetProject,
        hasExplicitDir: parsed.dir !== undefined,
        packageRoot,
        template,
        manager,
        example,
    })
    if ("error" in result) {
        printError(result.error)
        return 1
    }
    const { written, ignored } = result
    printOk(
        `Created ${theme.capabilities.color === "none" ? written.join(", ") : written.map((name) => theme.cyan(name)).join(", ")}`,
    )
    if (!written.includes("AGENTS.md")) printOk("Updated the existing AGENTS.md with the Fluxerly section")
    if (!written.includes(".env")) printOk("Kept the existing .env")
    if (!written.includes(".gitignore"))
        printOk(
            ignored.length > 0
                ? `Added ${ignored.join(" and ")} to the existing .gitignore`
                : "Kept the existing .gitignore, which already ignores node_modules and .env",
        )
    const agentToolNote = detectUnlinkedAgentTools(targetProject, manager)
    if (agentToolNote !== undefined) printWarn(agentToolNote)
    const nodeWarning = unsupportedNodeWarning(environment.nodeVersion)

    const folder =
        parsed.dir === undefined || targetProject === resolve(project)
            ? undefined
            : enterFolder(parsed.dir, platform ?? process.platform)
    const starter = { template, example, folder }
    const commands = installCommands(manager, template, release)
    if (!parsed.install) {
        if (nodeWarning !== undefined) printWarn(nodeWarning)
        print(nextSteps(manager, starter, theme, commands))
        return 0
    }
    print(
        theme.capabilities.color === "none"
            ? `Installing ${installed[template]} with ${manager}`
            : `${theme.cyan(theme.symbols.bullet)} Installing ${installed[template]} with ${theme.cyan(manager)}`,
    )
    const run = environment.run ?? runCommand
    for (const [command, ...commandArgs] of commands) {
        if (await run(command!, commandArgs, targetProject)) continue
        printError(
            `Installing with ${manager} failed or ${manager} could not start. The written files are kept, and the next steps include the install. Pass --pm npm|pnpm|bun to use another manager or --no-install to skip installing`,
        )
        if (nodeWarning !== undefined) printWarn(nodeWarning)
        print(nextSteps(manager, starter, theme, commands))
        return 1
    }
    if (nodeWarning !== undefined) printWarn(nodeWarning)
    print(nextSteps(manager, starter, theme))
    return 0
}
