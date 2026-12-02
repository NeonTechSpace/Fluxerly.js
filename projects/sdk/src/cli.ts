#!/usr/bin/env node
/**
 * The `fluxerly` command installed with the package.
 * Running `fluxerly init` writes a JavaScript, TypeScript or Effect starter or example bot project without replacing existing files,
 * then installs its dependencies.
 * Running `fluxerly agents` adds or checks the SDK's rules for coding agents in AGENTS.md, skills or tool rule files.
 * Running `fluxerly doctor` verifies a bot project's Node.js, ESM, TypeScript, Effect and hygiene settings offline.
 * Running `fluxerly verify` runs an opt-in read-only check against Fluxer to verify the bot token and gateway discovery.
 * Running `fluxerly simulate` runs a bot locally in an offline interactive simulator and exports runnable tests.
 * Running `fluxerly triage` starts a coding agent with redacted project facts and Fluxerly's triage playbook.
 * Running `fluxerly invite` builds a Fluxer bot installation URL offline
 */

import { readFileSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { CliStreamLike } from "./internal/cli-theme.js"

const deferNodeVersionCheckKey = Symbol.for("fluxerly.internal.deferNodeVersionCheck")

async function withDeferredNodeVersionCheck<T>(load: () => Promise<T>): Promise<T> {
    const store = globalThis as Record<symbol, unknown>
    const previous = typeof store[deferNodeVersionCheckKey] === "number" ? store[deferNodeVersionCheckKey] : 0
    store[deferNodeVersionCheckKey] = previous + 1
    try {
        return await load()
    } finally {
        const current = typeof store[deferNodeVersionCheckKey] === "number" ? store[deferNodeVersionCheckKey] : 1
        if (current <= 1) delete store[deferNodeVersionCheckKey]
        else store[deferNodeVersionCheckKey] = current - 1
    }
}

const defaultPackageRoot = fileURLToPath(new URL("../", import.meta.url))

type CliCommandName = "init" | "agents" | "doctor" | "verify" | "simulate" | "triage" | "invite"

interface OptionRow {
    readonly flag: string
    readonly description: string
    readonly continuation?: string
}

interface CommandMetadata {
    readonly name: CliCommandName
    readonly usage: string
    readonly description: string
    readonly heading: string
    readonly rows: readonly OptionRow[]
}

const commands: readonly CommandMetadata[] = [
    {
        name: "init",
        usage: "fluxerly init [dir] [options]",
        description: "Writes a starter or example bot without replacing existing files, and installs its dependencies",
        heading: "Options for init:",
        rows: [
            { flag: "[dir]", description: "Optional destination folder (mutually exclusive with --dir)" },
            {
                flag: "--template js|ts|effect",
                description: "Writes the JavaScript, TypeScript or Effect template without asking. Without this",
                continuation: "option, init asks in a terminal and writes the JavaScript template otherwise",
            },
            {
                flag: "--example <name>",
                description: "Scaffolds starter, small-bot, moderation, reaction-roles, tickets or welcome",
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
        usage: "fluxerly agents [options]",
        description: "Adds, refreshes or checks Fluxerly rules for coding agents",
        heading: "Options for agents:",
        rows: [
            {
                flag: "--target agents|skill|cursor|claude|gemini|all",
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
        usage: "fluxerly doctor [options]",
        description: "Runs offline static checks on Node.js, ESM, tsconfig.json, Effect, AGENTS.md and .gitignore",
        heading: "Options for doctor:",
        rows: [
            { flag: "--dir <folder>", description: "Targets a bot project folder other than the current directory" },
            { flag: "--json", description: "Prints structured JSON check results" },
            { flag: "--strict", description: "Exits non-zero when warnings or failures are found" },
        ],
    },
    {
        name: "verify",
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
        usage: "fluxerly simulate [entry] [options]",
        description: "Runs a bot locally in an offline interactive simulator and exports runnable tests",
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
            { flag: "--export <file>", description: "Writes the recorded session as a runnable node:test file" },
            {
                flag: "--debug",
                description: "Lowers the simulated client's log level to debug so :logs captures Debug records",
            },
        ],
    },
    {
        name: "triage",
        usage: "fluxerly triage [options] [problem]",
        description: "Investigates a bot or SDK issue with a coding agent (or prints a redacted triage brief)",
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
                description: "Writes the redacted Markdown triage brief to a file without starting an agent",
            },
            {
                flag: "--json",
                description: "Prints structured JSON triage facts, doctor checks and detected SDK codes",
            },
        ],
    },
    {
        name: "invite",
        usage: "fluxerly invite <applicationId> [options]",
        description: "Builds a Fluxer bot installation URL offline from an application ID",
        heading: "Options for invite:",
        rows: [
            { flag: "<applicationId>", description: "Decimal Fluxer application ID" },
            { flag: "--permissions <value>", description: "Comma-separated permission names or a decimal bitfield" },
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

async function formatUsage(
    stream: NodeJS.WritableStream & CliStreamLike,
    options: UsageFormatOptions,
): Promise<string> {
    const { createCliTheme } = await import("./internal/cli-theme.js")
    const theme = createCliTheme(stream, { env: options.env, platform: options.platform })
    const plain = theme.capabilities.color === "none"
    const section = (title: string) => (plain ? title : theme.bold(theme.violet(title)))
    const cmd = (name: string) => (plain ? name : theme.cyan(name))
    const opt = (name: string) => (plain ? name : theme.cyanLight(name))
    const lines: string[] = []

    if (!plain) {
        const banner = theme.renderBanner({
            version: readPackageVersion(options.packageRoot),
            subtitle: "Fluxer-native bot SDK CLI",
        })
        if (banner) lines.push(banner.trimEnd(), "")
    }

    lines.push(plain ? "Usage: fluxerly <command>" : `${section("Usage:")} ${cmd("fluxerly")} ${opt("<command>")}`, "")
    lines.push(section("Commands:"))
    for (const entry of commands) lines.push(`  ${cmd(entry.name.padEnd(8))}  ${entry.description}`)

    for (const entry of commands) {
        lines.push("", section(entry.heading))
        appendOptionRows(lines, entry.rows, opt)
    }

    lines.push("", section("Global options:"))
    appendOptionRows(
        lines,
        [
            { flag: "--help, -h", description: "Prints usage for the CLI or a specific command" },
            { flag: "--version, -v", description: "Prints the installed SDK version" },
        ],
        opt,
    )
    return lines.join("\n")
}

async function formatCommandUsage(
    name: CliCommandName,
    stream: NodeJS.WritableStream & CliStreamLike,
    options: UsageFormatOptions,
): Promise<string> {
    const entry = commandMetadataByName.get(name)!
    const { createCliTheme } = await import("./internal/cli-theme.js")
    const theme = createCliTheme(stream, { env: options.env, platform: options.platform })
    const plain = theme.capabilities.color === "none"
    const section = (title: string) => (plain ? title : theme.bold(theme.violet(title)))
    const cmd = (text: string) => (plain ? text : theme.cyan(text))
    const opt = (text: string) => (plain ? text : theme.cyanLight(text))
    const lines: string[] = []

    lines.push(plain ? `Usage: ${entry.usage}` : `${section("Usage:")} ${cmd(entry.usage)}`, "", entry.description, "")
    lines.push(section(entry.heading))
    appendOptionRows(lines, [...entry.rows, { flag: "--help, -h", description: `Prints help for ${entry.name}` }], opt)
    return lines.join("\n")
}

async function writeCliError(
    stream: NodeJS.WritableStream & CliStreamLike,
    message: string,
    options: { readonly env?: Readonly<Record<string, string | undefined>>; readonly platform?: NodeJS.Platform },
): Promise<void> {
    const { createCliErrorWriter } = await import("./internal/cli-theme.js")
    createCliErrorWriter(stream, options)(message)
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

/** Dispatch one `fluxerly` CLI invocation and return its process exit code (0 or 1) */
export async function runCli(argv: readonly string[], environment: CliEnvironment = {}): Promise<0 | 1> {
    const input = environment.input ?? process.stdin
    const output = environment.output ?? process.stdout
    const errorOutput = environment.errorOutput ?? process.stderr
    const project = environment.project ?? process.cwd()
    const packageRoot = environment.packageRoot ?? defaultPackageRoot
    const env = environment.env ?? process.env
    const platform = environment.platform ?? process.platform
    const userAgent = environment.userAgent ?? env.npm_config_user_agent
    const usageOptions: UsageFormatOptions = { packageRoot, env, platform }

    const finishSubcommand = async (name: CliCommandName, outcome: 0 | 1 | "usage" | "help"): Promise<0 | 1> => {
        if (outcome === "help") {
            output.write(`${await formatCommandUsage(name, output, usageOptions)}\n`)
            return 0
        }
        if (outcome === "usage") {
            errorOutput.write(`\n${await formatCommandUsage(name, errorOutput, usageOptions)}\n`)
            return 1
        }
        return outcome
    }

    const [command, ...rest] = argv
    if (command === "init") {
        const { isHelpFlag } = await import("./internal/cli-args.js")
        if (!rest.some(isHelpFlag)) {
            const { assertSupportedNodeVersion } = await withDeferredNodeVersionCheck(
                () => import("./internal/node-version.js"),
            )
            try {
                assertSupportedNodeVersion({ node: environment.nodeVersion ?? process.versions.node })
            } catch (error) {
                const message = error instanceof Error ? error.message : "Unsupported Node.js version"
                await writeCliError(errorOutput, message, { env, platform })
                return 1
            }
        }
        const { runInit } = await import("./internal/init-command.js")
        const outcome = await runInit(rest, {
            input,
            output,
            errorOutput,
            project,
            packageRoot,
            env,
            platform,
            userAgent,
        })
        return finishSubcommand("init", outcome)
    }
    if (command === "agents") {
        const { runAgentsCommand } = await import("./internal/agents-section.js")
        const outcome = runAgentsCommand(rest, {
            project,
            packageRoot,
            output,
            errorOutput,
            env,
            platform,
        })
        return finishSubcommand("agents", outcome)
    }
    if (command === "doctor") {
        const { runDoctor } = await withDeferredNodeVersionCheck(() => import("./internal/doctor-command.js"))
        const outcome = runDoctor(rest, {
            project,
            packageRoot,
            output,
            errorOutput,
            env,
            platform,
            ...(environment.nodeVersion === undefined ? {} : { nodeVersion: environment.nodeVersion }),
        })
        return finishSubcommand("doctor", outcome)
    }
    if (command === "verify") {
        const { runVerifyCommand } = await withDeferredNodeVersionCheck(() => import("./internal/verify-command.js"))
        const outcome = await runVerifyCommand(rest, {
            project,
            packageRoot,
            output,
            errorOutput,
            env,
            platform,
        })
        return finishSubcommand("verify", outcome)
    }
    if (command === "simulate") {
        const { isHelpFlag } = await import("./internal/cli-args.js")
        if (!rest.some(isHelpFlag)) {
            const { assertSupportedNodeVersion } = await withDeferredNodeVersionCheck(
                () => import("./internal/node-version.js"),
            )
            try {
                assertSupportedNodeVersion({ node: environment.nodeVersion ?? process.versions.node })
            } catch (error) {
                const message = error instanceof Error ? error.message : "Unsupported Node.js version"
                await writeCliError(errorOutput, message, { env, platform })
                return 1
            }
        }
        const { runSimulateCommand } = await import("./internal/simulate-command.js")
        const outcome = await runSimulateCommand(rest, {
            input,
            output,
            errorOutput,
            project,
            env,
            platform,
        })
        return finishSubcommand("simulate", outcome)
    }
    if (command === "triage") {
        const { runTriage } = await withDeferredNodeVersionCheck(() => import("./internal/triage-command.js"))
        const outcome = await runTriage(rest, {
            project,
            packageRoot,
            input,
            output,
            errorOutput,
            env,
            platform,
            ...(environment.nodeVersion === undefined ? {} : { nodeVersion: environment.nodeVersion }),
        })
        return finishSubcommand("triage", outcome)
    }
    if (command === "invite") {
        const { runInvite } = await import("./internal/invite-command.js")
        const outcome = runInvite(rest, {
            output,
            errorOutput,
            env,
            platform,
        })
        return finishSubcommand("invite", outcome)
    }
    if (command === "--help" || command === "-h") {
        output.write(`${await formatUsage(output, usageOptions)}\n`)
        return 0
    }
    if (command === "--version" || command === "-v") {
        output.write(`${readPackageVersion(packageRoot) ?? "unknown"}\n`)
        return 0
    }
    const message =
        command === undefined
            ? "Missing command. Supported commands are init, agents, doctor, verify, simulate, triage and invite"
            : `Unknown command "${command}". Supported commands are init, agents, doctor, verify, simulate, triage and invite`
    await writeCliError(errorOutput, message, { env, platform })
    errorOutput.write(`\n${await formatUsage(errorOutput, usageOptions)}\n`)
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

if (isDirectExecution()) process.exitCode = await runCli(process.argv.slice(2))
