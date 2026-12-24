/**
 * Runs a command in a real terminal: The script command of util-linux on Linux, Python's pty module on macOS and a small
 * pseudoconsole host on Windows, built once by the compiler that Windows ships. Each passes on keys from standard
 * input, the screen on standard output and the command's exit code
 */
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

export interface TerminalCommand {
    readonly command: string
    readonly args: readonly string[]
    /** Variables the terminal itself needs, on top of the command's environment */
    readonly env: Readonly<Record<string, string>>
}

/** The keys as a terminal sends them */
export const keys = { enter: "\r", down: "\x1b[B", ctrlC: "\x03" } as const

const macTerminal = `import os, pty, sys
code = os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:]))
sys.exit(code if code >= 0 else 128 - code)`

let windowsHost: string | undefined

function buildWindowsHost(): string {
    if (windowsHost !== undefined) return windowsHost
    const folder = mkdtempSync(join(tmpdir(), "fluxerly-terminal-"))
    process.once("exit", () => rmSync(folder, { recursive: true, force: true, maxRetries: 3 }))
    const host = join(folder, "terminal.exe")
    const compiler = join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET/Framework64/v4.0.30319/csc.exe")
    execFileSync(compiler, ["/nologo", `/out:${host}`, fileURLToPath(new URL("windows-terminal.cs", import.meta.url))])
    return (windowsHost = host)
}

/** The command that runs these arguments in a terminal of 100 columns */
export function inTerminal(parts: readonly string[]): TerminalCommand {
    if (process.platform === "win32")
        return {
            command: buildWindowsHost(),
            args: [],
            // A quoted batch file on PATH, such as npx, looks for its own files in the current folder
            env: { TERMINAL_COMMAND: parts.map((part) => (/\s/.test(part) ? `"${part}"` : part)).join(" ") },
        }
    const line = `stty cols 100 && exec ${parts.map((part) => `'${part.replaceAll("'", String.raw`'\''`)}'`).join(" ")}`
    // Node connects standard input as a socket, which the script command of macOS refuses, while Python's pty copies it
    return process.platform === "darwin"
        ? { command: "python3", args: ["-c", macTerminal, "/bin/sh", "-c", line], env: {} }
        : { command: "script", args: ["-qec", line, "/dev/null"], env: {} }
}

/** Why this system can't open a terminal, or undefined when it can */
export function terminalProblem(): string | undefined {
    if (process.platform === "win32")
        return existsSync(join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET/Framework64/v4.0.30319/csc.exe"))
            ? undefined
            : "The .NET Framework compiler that builds the Windows terminal host is missing"
    const { command, args } = inTerminal(["/bin/sh", "-c", "exit 7"])
    return spawnSync(command, args, { input: "" }).status === 7
        ? undefined
        : `The ${command} command, which opens a pseudo-terminal here, is missing or does not pass on exit codes`
}

/**
 * The text on the screen, without the sequences that move the cursor and set colors. Windows redraws the screen itself
 * and may move the cursor instead of writing spaces
 */
export function screenText(output: string): string {
    return (
        output
            // oxlint-disable-next-line no-control-regex -- Terminal output holds these control characters
            .replace(/\x1b\[(\d*)C/g, (_, count: string) => " ".repeat(Number(count || 1)))
            // oxlint-disable-next-line no-control-regex -- Terminal output holds these control characters
            .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[=>78])/g, "")
    )
}
