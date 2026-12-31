#!/usr/bin/env node
/**
 * The `fluxerly` command installed with the package.
 * Running `fluxerly init` writes a JavaScript, TypeScript or Effect starter or example bot project without replacing existing files,
 * then installs its dependencies.
 * Running `fluxerly agents` adds or checks the SDK's rules for coding agents in AGENTS.md, skills or tool rule files.
 * Running `fluxerly doctor` verifies a bot project's Node.js, ESM, TypeScript, Effect and hygiene settings offline.
 * Running `fluxerly verify` runs an opt-in read-only check against Fluxer to verify the bot token and gateway discovery.
 * Running `fluxerly simulate` runs a bot locally in an offline interactive simulator and exports runnable tests.
 * Running `fluxerly dev` starts a local hot-reload visual playground and REST cost profiler on 127.0.0.1.
 * Running `fluxerly codes` looks up SDK error codes, operation reasons and log codes offline.
 * Running `fluxerly triage` starts a coding agent with redacted project facts and Fluxerly's triage playbook.
 * Running `fluxerly invite` checks required permissions or builds a Fluxer bot installation URL offline.
 * Running `fluxerly audit` checks a project and its permissions, running a simulation only with an explicit script
 */

import { readFileSync, realpathSync } from "node:fs"
import { Writable } from "node:stream"
import { directoryFlag, readOptionValue, splitOption } from "./internal/cli-args.js"
import { maskedMessage } from "./internal/masking.js"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { CliStreamLike } from "./internal/cli-theme.js"
import { assertSupportedNodeVersion } from "./internal/node-support.js"

const defaultPackageRoot = fileURLToPath(new URL("../", import.meta.url))

type CliCommandName =
    "init" | "agents" | "doctor" | "audit" | "verify" | "simulate" | "dev" | "codes" | "triage" | "invite"

interface OptionRow {
    readonly flag: string
    readonly description: string
    readonly continuation?: string
}

interface CommandMetadata {
    readonly name: CliCommandName
    readonly task: string
    readonly usage: string
    readonly description: string
    readonly heading: string
    readonly rows: readonly OptionRow[]
}

const commands: readonly CommandMetadata[] = [
    {
        name: "init",
        task: "Make a new bot",
        usage: "fluxerly init [dir] [options]",
        description: "Writes a starter or example bot without replacing existing files, and installs its dependencies",
        heading: "Options for init:",
        rows: [
            { flag: "[dir]", description: "Optional destination folder (mutually exclusive with --dir)" },
            {
                flag: "--template js|ts|effect",
                description: "Writes the JavaScript, TypeScript or Effect template. Without it, init asks in a",
                continuation: "terminal and writes the JavaScript template otherwise",
            },
            {
                flag: "--example <name>",
                description: "Scaffolds starter, small-bot, moderation, reaction-roles, tickets or welcome.",
                continuation: "Without it, init asks in a terminal and writes the starter otherwise",
            },
            { flag: "--dir <folder>", description: "Writes the project into <folder>, creating it if needed" },
            { flag: "--pm npm|pnpm|bun", description: "Selects the package manager instead of detecting the launcher" },
            {
                flag: "--no-install",
                description: "Skips the install and prints the install commands, for offline or CI use",
            },
        ],
    },
    {
        name: "agents",
        task: "Rules for coding agents, kept up to date",
        usage: "fluxerly agents [options]",
        description: "Adds, refreshes or checks Fluxerly rules for coding agents",
        heading: "Options for agents:",
        rows: [
            {
                flag: "--target agents|skill|cursor|claude|gemini|copilot|all",
                description: "Chooses which agent instruction files to write or check",
            },
            { flag: "--dir <folder>", description: "Targets a bot project folder other than the current directory" },
            {
                flag: "--check",
                description: "Exits non-zero when the targeted agent instruction files are missing or out of date",
            },
            { flag: "--print", description: "Prints the Fluxerly rules section without modifying files" },
        ],
    },
    {
        name: "doctor",
        task: "Is the project ready",
        usage: "fluxerly doctor [options]",
        description: "Runs offline static checks on Node.js, ESM, tsconfig.json, Effect, AGENTS.md and .gitignore",
        heading: "Options for doctor:",
        rows: [
            { flag: "--dir <folder>", description: "Targets a bot project folder other than the current directory" },
            { flag: "--json", description: "Prints structured JSON check results" },
            { flag: "--strict", description: "Exits non-zero when warnings or failures are found" },
            {
                flag: "--compare <file>",
                description: "Show new and resolved findings against a saved JSON report from the same mode",
            },
            { flag: "--projects <file>", description: "Check one folder per line, relative to the current directory" },
            { flag: "--offline", description: "Checks test setup without reading credentials or requiring a token" },
            {
                flag: "--launch",
                description: "Requires a token and settings listed as empty assignments in .env.example",
            },
        ],
    },
    {
        name: "audit",
        task: "Setup, permissions and a replay in one check, for CI",
        usage: "fluxerly audit [entry] [options]",
        description: "Checks offline setup and invite permissions without running the bot unless --script is given",
        heading: "Options for audit:",
        rows: [
            { flag: "[entry]", description: "Bot entry file (auto-detected if omitted)" },
            { flag: "--dir <folder>", description: "Resolves the bot and script in this project folder" },
            {
                flag: "--script <file>",
                description: "Runs trusted project code in the local simulator with strict checks",
            },
            {
                flag: "--timeout <duration>",
                description: "Sets the time limit for each script step (for example 45s, 60000 or 5m, default 2m)",
            },
            {
                flag: "--json",
                description: "Prints machine-readable checks, permissions and optional simulation results",
            },
        ],
    },
    {
        name: "verify",
        task: "Does the token work",
        usage: "fluxerly verify [options]",
        description: "Runs an opt-in read-only check against Fluxer to verify the bot token and gateway discovery",
        heading: "Options for verify:",
        rows: [
            { flag: "--dir <folder>", description: "Targets a bot project folder other than the current directory" },
            {
                flag: "--instance <url>",
                description: "Checks a self-hosted Fluxer instance origin instead of https://fluxer.com",
            },
            {
                flag: "--timeout <duration>",
                description: "Sets the request timeout (for example 10s or 5000, default 10s)",
            },
            { flag: "--json", description: "Prints structured JSON verification results" },
        ],
    },
    {
        name: "simulate",
        task: "Talk to the bot without a token",
        usage: "fluxerly simulate [entry] [options]",
        description: 'Runs a bot offline. Use :why after silence and :expect reply "Pong!" to test a response',
        heading: "Options for simulate:",
        rows: [
            {
                flag: "[entry]",
                description: "Bot entry file exporting a bot or default export (defaults to bot.ts or bot.js)",
            },
            { flag: "--dir <folder>", description: "Targets a bot project folder other than the current directory" },
            { flag: "--mode auto|default|effect", description: "Selects the default or Effect runtime harness" },
            { flag: "--persona owner|moderator|member|dm", description: "Sets the initial simulated sender persona" },
            { flag: "--script <file>", description: "Replays lines and simulator commands from a script file" },
            {
                flag: "--timeout <duration>",
                description: "Sets the time limit for each script step (for example 45s, 60000 or 5m, default 2m)",
            },
            { flag: "--strict", description: "Exits non-zero for invalid steps and unexpected bot failures" },
            { flag: "--json", description: "Prints a JSON report for a script or piped commands" },
            { flag: "--export <file>", description: "Saves the recorded session to a new node:test file" },
            {
                flag: "--debug",
                description: "Lowers the simulated client's log level to debug so :logs captures Debug records",
            },
        ],
    },
    {
        name: "dev",
        task: "The same in the browser",
        usage: "fluxerly dev [entry] [options]",
        description: "Starts a local hot-reload visual playground and REST cost profiler on 127.0.0.1",
        heading: "Options for dev:",
        rows: [
            {
                flag: "[entry]",
                description: "Bot entry file exporting a bot or default export (defaults to bot.ts or bot.js)",
            },
            { flag: "--dir <folder>", description: "Targets a bot project folder other than the current directory" },
            { flag: "--port <number>", description: "Sets the local HTTP port on 127.0.0.1 (default 4317)" },
            { flag: "--mode auto|default|effect", description: "Selects the default or Effect runtime harness" },
            { flag: "--persona owner|moderator|member|dm", description: "Sets the initial simulated sender persona" },
            { flag: "--debug", description: "Lowers the simulated client's log level to debug" },
            { flag: "--no-open", description: "Skips opening the playground URL in the default browser" },
        ],
    },
    {
        name: "codes",
        task: "Look up a log or error code",
        usage: "fluxerly codes [query] [options]",
        description: "Looks up SDK error codes, operation reasons and log codes offline",
        heading: "Options for codes:",
        rows: [
            { flag: "[query]", description: "Optional exact code, concrete family code or substring filter" },
            {
                flag: "--kind errors|logs|reasons|all",
                description: "Limits lookup to error codes, log codes, operation reasons or all",
            },
            { flag: "--json", description: "Prints structured JSON code catalogue results" },
        ],
    },
    {
        name: "triage",
        task: "Find out what happened, from a log or a run",
        usage: "fluxerly triage [options] [problem]",
        description: "Explains failures from local evidence, with optional handoff to a chosen agent",
        heading: "Options for triage:",
        rows: [
            {
                flag: "[problem]",
                description: "Optional short description of what went wrong to pass into triage context",
            },
            {
                flag: "--agent antigravity|claude|codex|opencode|t3code|other",
                description: "Chooses which coding agent CLI to start, or other for a harness-agnostic prompt",
            },
            { flag: "--log-only", description: "Read --log, or the newest crash without it, on this computer only" },
            { flag: "--preflight <file>", description: "Explain saved permission findings without contacting Fluxer" },
            { flag: "--model <id>", description: "Passes a model identifier through to the chosen agent CLI" },
            { flag: "--dir <folder>", description: "Targets a bot project folder other than the current directory" },
            {
                flag: "--log <file|->",
                description: "Includes a redacted tail (up to 16 KB) of a local log file or standard input",
            },
            {
                flag: "--run <command>",
                description: "Runs <command> once with FLUXERLY_DEBUG=rest,gateway and attaches redacted output",
            },
            {
                flag: "--timeout <duration>",
                description: "Sets the timeout for --run (for example 45s, 60000 or 2m)",
            },
            {
                flag: "--debug <categories>",
                description: "Overrides FLUXERLY_DEBUG categories used by --run",
            },
            {
                flag: "--print",
                description: "Prints the triage playbook and redacted context without starting an agent",
            },
            {
                flag: "--out <file>",
                description: "Writes the redacted Markdown triage brief to a new file without starting an agent",
            },
            {
                flag: "--json",
                description: "Prints structured JSON triage facts, doctor checks and detected SDK codes",
            },
        ],
    },
    {
        name: "invite",
        task: "Make the invite link",
        usage: "fluxerly invite [applicationId] [options]",
        description: "Inspects bot permissions or builds a Fluxer bot installation URL offline",
        heading: "Options for invite:",
        rows: [
            {
                flag: "[applicationId]",
                description: "Decimal application ID, optional with --from and --json or --check",
            },
            { flag: "--permissions <value>", description: "Comma-separated permission names or a decimal bitfield" },
            {
                flag: "--from <file>",
                description: "Inspects the bot and its local imports without executing them",
            },
            { flag: "--json", description: "Prints a structured permission report and the URL when available" },
            { flag: "--check", description: "Fails if --from finds an incomplete declaration or unresolved code" },
            {
                flag: "--instance <url>",
                description: "Targets a self-hosted Fluxer web app origin instead of https://fluxer.com",
            },
        ],
    },
]

const commandMetadataByName = new Map<CliCommandName, CommandMetadata>(commands.map((entry) => [entry.name, entry]))

function readPackageVersion(root: string): string | undefined {
    try {
        const parsed = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: unknown }
        return typeof parsed.version === "string" ? parsed.version : undefined
    } catch {
        // allow-silent: CLI help still prints cleanly if package metadata cannot be read
        return undefined
    }
}

interface UsageFormatOptions {
    readonly packageRoot: string
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly platform?: NodeJS.Platform
}

function appendOptionRows(lines: string[], rows: readonly OptionRow[], opt: (name: string) => string): void {
    for (const row of rows) {
        const padded = row.flag.length < 23 ? row.flag.padEnd(23) : row.flag
        lines.push(`  ${opt(padded)}  ${row.description}`)
        if (row.continuation) lines.push(`  ${" ".repeat(23)}  ${row.continuation}`)
    }
}

/** The commands by the moment a bot is in, which is how somebody looks for them */
const moments: readonly (readonly [string, readonly CliCommandName[]])[] = [
    ["Start", ["init", "simulate", "dev"]],
    ["Go live", ["doctor", "verify", "invite"]],
    ["When something is wrong", ["triage", "codes"]],
    ["Keep it in shape", ["audit", "agents"]],
]

async function formatUsage(
    stream: NodeJS.WritableStream & CliStreamLike,
    options: UsageFormatOptions,
): Promise<string> {
    const { createCliTheme, wrapCliText } = await import("./internal/cli-theme.js")
    const theme = createCliTheme(stream, { env: options.env, platform: options.platform })
    const plain = theme.capabilities.color === "none"
    const section = (title: string) => (plain ? title : theme.bold(title))
    const cmd = (name: string) => (plain ? name : theme.bold(name))
    const opt = (name: string) => (plain ? name : theme.bold(name))
    const lines: string[] = []

    lines.push(section(`Fluxerly.js ${readPackageVersion(options.packageRoot) ?? ""}`.trimEnd()))
    for (const [title, names] of moments) {
        lines.push("", section(title))
        for (const name of names) lines.push(`  ${cmd(name.padEnd(8))}   ${commandMetadataByName.get(name)!.task}`)
    }
    lines.push(
        "",
        `New here         ${cmd("npx @neontechspace/fluxerly init my-bot")}`,
        `Bot crashed      ${cmd("npx --no fluxerly triage --log-only")}`,
        `Bot went quiet   ${cmd("npx --no fluxerly triage --log bot.log --log-only")}`,
        "",
        `${cmd("fluxerly <command> --help")} shows what a command can do`,
    )

    lines.push("", section("Global options:"))
    appendOptionRows(
        lines,
        [
            { flag: "--help, -h", description: "Prints usage for the CLI or a specific command" },
            { flag: "--version, -v", description: "Prints the installed SDK version" },
        ],
        opt,
    )
    return wrapCliText(lines.join("\n"), stream)
}

async function formatCommandUsage(
    name: CliCommandName,
    stream: NodeJS.WritableStream & CliStreamLike,
    options: UsageFormatOptions,
): Promise<string> {
    const entry = commandMetadataByName.get(name)!
    const { createCliTheme, wrapCliText } = await import("./internal/cli-theme.js")
    const theme = createCliTheme(stream, { env: options.env, platform: options.platform })
    const plain = theme.capabilities.color === "none"
    const section = (title: string) => (plain ? title : theme.bold(title))
    const cmd = (text: string) => (plain ? text : theme.bold(text))
    const opt = (text: string) => (plain ? text : theme.bold(text))
    const lines: string[] = []

    lines.push(plain ? `Usage: ${entry.usage}` : `${section("Usage:")} ${cmd(entry.usage)}`, "", entry.description, "")
    lines.push(section(entry.heading))
    appendOptionRows(lines, [...entry.rows, { flag: "--help, -h", description: `Prints help for ${entry.name}` }], opt)
    return wrapCliText(lines.join("\n"), stream)
}

async function writeCliError(
    stream: NodeJS.WritableStream & CliStreamLike,
    message: string,
    options: { readonly env?: Readonly<Record<string, string | undefined>>; readonly platform?: NodeJS.Platform },
    hint?: string,
): Promise<void> {
    const { createCliErrorWriter } = await import("./internal/cli-theme.js")
    createCliErrorWriter(stream, options)(message, hint)
}

/** Injectable streams, paths and environment values for testing or embedding `runCli` */
export interface CliEnvironment {
    readonly input?: NodeJS.ReadableStream & {
        readonly isTTY?: boolean
        readonly isRaw?: boolean
        setRawMode?(mode: boolean): unknown
    }
    readonly output?: NodeJS.WritableStream & CliStreamLike
    readonly errorOutput?: NodeJS.WritableStream & CliStreamLike
    readonly project?: string
    readonly packageRoot?: string
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly platform?: NodeJS.Platform
    readonly userAgent?: string | undefined
    readonly nodeVersion?: string
}

async function requireSupportedNodeVersion(options: {
    readonly rest: readonly string[]
    readonly nodeVersion: string | undefined
    readonly errorOutput: NodeJS.WritableStream & CliStreamLike
    readonly env: Readonly<Record<string, string | undefined>>
    readonly platform: NodeJS.Platform
}): Promise<boolean> {
    const { isHelpFlag } = await import("./internal/cli-args.js")
    if (options.rest.some(isHelpFlag)) return true
    try {
        assertSupportedNodeVersion({ node: options.nodeVersion ?? process.versions.node })
        return true
    } catch (error) {
        const message = error instanceof Error ? error.message : "Unsupported Node.js version"
        await writeCliError(options.errorOutput, message, { env: options.env, platform: options.platform })
        return false
    }
}

interface ResolvedCliContext {
    readonly input: NonNullable<CliEnvironment["input"]>
    readonly output: NonNullable<CliEnvironment["output"]>
    readonly errorOutput: NonNullable<CliEnvironment["errorOutput"]>
    readonly project: string
    readonly packageRoot: string
    readonly env: Readonly<Record<string, string | undefined>>
    readonly platform: NodeJS.Platform
    readonly userAgent: string | undefined
    readonly nodeVersion: string | undefined
}

async function dispatchSubcommand(
    command: CliCommandName,
    rest: readonly string[],
    ctx: ResolvedCliContext,
): Promise<0 | 1 | "usage" | "help"> {
    const { nodeVersion, ...baseCtx } = ctx
    const versionedCtx = nodeVersion === undefined ? baseCtx : { ...baseCtx, nodeVersion }
    if (command === "init") {
        const { runInit } = await import("./internal/init-command.js")
        return runInit(rest, versionedCtx)
    }
    if (command === "agents") {
        const { runAgentsCommand } = await import("./internal/agents-section.js")
        return runAgentsCommand(rest, baseCtx)
    }
    if (command === "doctor") {
        const { runDoctor } = await import("./internal/doctor-command.js")
        return runDoctor(rest, versionedCtx)
    }
    if (command === "audit") {
        if (!(await requireSupportedNodeVersion({ rest, ...ctx }))) return 1
        const { runAudit } = await import("./internal/audit-command.js")
        return runAudit(rest, versionedCtx)
    }
    if (command === "verify") {
        const { runVerifyCommand } = await import("./internal/verify-command.js")
        return runVerifyCommand(rest, baseCtx)
    }
    if (command === "simulate") {
        if (!(await requireSupportedNodeVersion({ rest, ...ctx }))) return 1
        const { runSimulateCommand } = await import("./internal/simulate-command.js")
        return runSimulateCommand(rest, baseCtx)
    }
    if (command === "dev") {
        if (!(await requireSupportedNodeVersion({ rest, ...ctx }))) return 1
        const { runDevCommand } = await import("./internal/dev-command.js")
        return runDevCommand(rest, baseCtx)
    }
    if (command === "codes") {
        const { runCodesCommand } = await import("./internal/codes-command.js")
        return runCodesCommand(rest, baseCtx)
    }
    if (command === "triage") {
        const { runTriage } = await import("./internal/triage-command.js")
        return runTriage(rest, versionedCtx)
    }
    const { runInvite } = await import("./internal/invite-command.js")
    return runInvite(rest, baseCtx)
}

/** Dispatch one `fluxerly` CLI invocation and return its process exit code (0 or 1) */
export async function runCli(argv: readonly string[], environment: CliEnvironment = {}): Promise<0 | 1> {
    const end = argv.indexOf("--")
    if (!argv.slice(0, end < 0 ? argv.length : end).includes("--json")) return dispatchCli(argv, environment)

    // Existing command reports go directly to stdout. Only early diagnostics need an envelope.
    let diagnostic = ""
    const errorOutput = new Writable({
        write(chunk: Buffer, _encoding, done) {
            diagnostic += chunk.toString("utf8")
            done()
        },
    })
    try {
        const code = await dispatchCli(argv, { ...environment, errorOutput }, true)
        if (!diagnostic) return code
    } catch (error) {
        diagnostic = maskedMessage(error)
    }
    const output = environment.output ?? process.stdout
    const { cliJson } = await import("./internal/cli-theme.js")
    output.write(cliJson({}, diagnostic.trim()))
    return 1
}

function suggestedTarget(command: string, rest: readonly string[], platform: NodeJS.Platform) {
    if (command === "codes" || command === "invite") return ""
    const index = rest.findIndex((arg) => arg === "--" || splitOption(arg).flag === "--dir")
    if (index < 0 || rest[index] === "--") return ""
    const { value } = readOptionValue(rest, index, splitOption(rest[index]!).inlineValue)
    return value && !value.startsWith("-") ? directoryFlag(value, platform) : ""
}

/** The option that a rejected one probably meant */
function misspelledOption(
    name: CliCommandName,
    rest: readonly string[],
    suggest: (name: unknown, candidates: unknown) => string | undefined,
) {
    const known = commandMetadataByName.get(name)!.rows.flatMap(({ flag }) => flag.match(/--[\w-]+/g) ?? [])
    for (const arg of rest) {
        if (arg === "--") return undefined
        const { flag } = splitOption(arg)
        const meant = flag.startsWith("--") && !known.includes(flag) && suggest(flag, known)
        if (meant) return meant
    }
    return undefined
}

async function dispatchCli(argv: readonly string[], environment: CliEnvironment, json = false): Promise<0 | 1> {
    const env = environment.env ?? process.env
    const ctx: ResolvedCliContext = {
        input: environment.input ?? process.stdin,
        output: environment.output ?? process.stdout,
        errorOutput: environment.errorOutput ?? process.stderr,
        project: environment.project ?? process.cwd(),
        packageRoot: environment.packageRoot ?? defaultPackageRoot,
        env,
        platform: environment.platform ?? process.platform,
        userAgent: environment.userAgent ?? env.npm_config_user_agent,
        nodeVersion: environment.nodeVersion,
    }
    const usageOptions: UsageFormatOptions = { packageRoot: ctx.packageRoot, env: ctx.env, platform: ctx.platform }

    const [command, ...rest] = argv
    if (command !== undefined && commandMetadataByName.has(command as CliCommandName)) {
        const name = command as CliCommandName
        const outcome = await dispatchSubcommand(name, rest, ctx)
        if (outcome === "help") {
            ctx.output.write(`${await formatCommandUsage(name, ctx.output, usageOptions)}\n`)
            return 0
        }
        if (outcome === "usage") {
            const { suggestName } = await import("./internal/suggest.js")
            const suggestion = misspelledOption(name, rest, suggestName)
            if (suggestion) ctx.errorOutput.write(`Did you mean ${suggestion}?\n`)
            // The one word that was wrong says more than the whole help
            if (json || suggestion) return 1
            ctx.errorOutput.write(`\n${await formatCommandUsage(name, ctx.errorOutput, usageOptions)}\n`)
            return 1
        }
        return outcome
    }
    if (command === "--help" || command === "-h") {
        ctx.output.write(`${await formatUsage(ctx.output, usageOptions)}\n`)
        return 0
    }
    if (command === "--version" || command === "-v") {
        ctx.output.write(`${readPackageVersion(ctx.packageRoot) ?? "unknown"}\n`)
        return 0
    }
    const problem = command === undefined ? "Missing command" : `Unknown command "${command}"`
    const suggestion =
        command && (await import("./internal/suggest.js")).suggestName(command, commandMetadataByName.keys())
    const message = suggestion
        ? `${problem}. Did you mean fluxerly ${suggestion}${suggestedTarget(suggestion, rest, ctx.platform)}?`
        : `${problem}. Usage: fluxerly <command> --help`
    if (command !== undefined || json)
        await writeCliError(ctx.errorOutput, message, { env: ctx.env, platform: ctx.platform })
    else ctx.errorOutput.write(`${await formatUsage(ctx.errorOutput, usageOptions)}\n`)
    return 1
}

function isDirectExecution(): boolean {
    const invoked = process.argv[1]
    if (!invoked) return false
    try {
        const self = realpathSync(fileURLToPath(import.meta.url))
        const target = realpathSync(invoked)
        return process.platform === "win32" ? self.toLowerCase() === target.toLowerCase() : self === target
    } catch {
        // allow-silent: Fall back to path comparison when realpath cannot resolve the entry path
        return fileURLToPath(import.meta.url) === invoked
    }
}

// These subcommands run a bot file, which can leave work open that would keep the process running
const botFileCommands: ReadonlySet<string | undefined> = new Set<CliCommandName>(["audit", "simulate", "dev"])

if (isDirectExecution()) {
    // A reader such as head can close the pipe early. Nobody is left to read the rest, so the command just ends
    process.stdout.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EPIPE") throw error
        process.exit()
    })
    const argv = process.argv.slice(2)
    process.exitCode = await runCli(argv)
    if (botFileCommands.has(argv[0])) {
        const { endLeftoverWork } = await import("./internal/cli-exit.js")
        await endLeftoverWork((message, hint) =>
            writeCliError(process.stderr, message, { env: process.env, platform: process.platform }, hint),
        )
    }
}
