import { spawn, type ChildProcess } from "node:child_process"
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { afterAll, describe, expect, test, vi } from "vitest"
import { requireBuiltSdk } from "../support/built-sdk.js"
import { sdkRoot } from "../support/cli-harness.js"
import { inTerminal, keys, screenText, terminalProblem } from "../support/terminal.js"

// These tests run the built CLI as its own process, because signals, terminal input and the end of the process cannot
// be observed through injected streams
requireBuiltSdk()

const cli = join(sdkRoot, "dist/cli.js")
const directories: string[] = []
const children = new Set<ChildProcess>()

afterAll(() => {
    for (const child of children) child.kill("SIGKILL")
    for (const directory of directories) rmSync(directory, { recursive: true, force: true })
})

/** A folder outside the repository whose files can import the built SDK by its package name */
function project(files: Readonly<Record<string, string>> = {}): string {
    const directory = mkdtempSync(join(tmpdir(), "fluxerly-cli-process-"))
    directories.push(directory)
    mkdirSync(join(directory, "node_modules/@neontechspace"), { recursive: true })
    symlinkSync(sdkRoot, join(directory, "node_modules/@neontechspace/fluxerly"), "junction")
    writeFileSync(join(directory, "package.json"), JSON.stringify({ name: "cli-process", type: "module" }))
    for (const [name, text] of Object.entries(files)) writeFileSync(join(directory, name), text)
    return directory
}

interface StartOptions {
    /** A folder to search for commands before the ones on PATH */
    readonly commandFolder?: string
    readonly env?: Readonly<Record<string, string>>
    /** Turns what a terminal received into the text on its screen */
    readonly read?: (output: string) => string
}

function start(command: string, args: readonly string[], cwd: string, options: StartOptions = {}) {
    const read = options.read ?? ((output) => output)
    const child = spawn(command, args, {
        cwd,
        env: {
            PATH: [options.commandFolder, process.env.PATH].filter(Boolean).join(delimiter),
            HOME: cwd,
            TMPDIR: cwd,
            TERM: "xterm",
            NO_COLOR: "1",
            ...options.env,
        },
        stdio: ["pipe", "pipe", "pipe"],
    })
    children.add(child)
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
    const ended = new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>((resolve) => {
        child.once("close", (code, signal) => {
            children.delete(child)
            resolve({ code, signal })
        })
    })
    /** Resolve once the output contains the text, and fail with the whole output when the process ends without it */
    const shows = async (text: string) => {
        const startedAt = performance.now()
        while (!read(stdout + stderr).includes(text)) {
            if (!children.has(child)) throw new Error(`Ended without printing ${text}\n${read(stdout)}\n${stderr}`)
            if (performance.now() - startedAt > 50_000)
                throw new Error(`Still running without printing ${text}\n${read(stdout)}\n${stderr}`)
            await sleep(10)
        }
    }
    return { child, ended, shows, stdout: () => read(stdout), stderr: () => stderr }
}

const runCli = (args: readonly string[], cwd: string) => start(process.execPath, [cli, ...args], cwd)

// Skipping in CI would hide the terminal bugs again, so a runner that cannot open a terminal fails there
const noTerminal = terminalProblem()
const terminalTest = test.skipIf(noTerminal !== undefined && process.env.GITHUB_ACTIONS !== "true")
// Windows cannot send a signal to another process, so there the tests that press Ctrl+C in a terminal cover the same stops
const posixTest = test.skipIf(process.platform === "win32")
const windowsTest = test.runIf(process.platform === "win32")

function runInTerminal(args: readonly string[], cwd: string, commandFolder?: string) {
    const { command, args: terminalArgs, env } = inTerminal([process.execPath, cli, ...args])
    const terminal = start(command, terminalArgs, cwd, {
        env: { ...env, ...(args[0] === "init" && { NO_COLOR: "" }) },
        read: screenText,
        ...(commandFolder === undefined ? {} : { commandFolder }),
    })
    return { ...terminal, press: (text: string) => terminal.child.stdin.write(text) }
}

const { enter, down, ctrlC } = keys
/** The exit code a shell and a terminal report for a command that Ctrl+C ended */
const interrupted = 130

describe.concurrent("init menus in a real terminal", () => {
    const templateMenu = "Which starter should"
    const exampleMenu = "Which bot example should"

    terminalTest("both menus take a choice one after the other", async () => {
        const directory = project()
        const terminal = runInTerminal(["init", "my bot", "--no-install"], directory)
        await terminal.shows(templateMenu)
        terminal.press(down + enter)
        await terminal.shows(exampleMenu)
        terminal.press(down + enter)
        expect(await terminal.ended).toEqual({ code: 0, signal: null })
        const written = join(directory, "my bot")
        expect(existsSync(join(written, "bot.ts"))).toBe(true)
        expect(readFileSync(join(written, "bot.ts"), "utf8")).toBe(
            readFileSync(join(sdkRoot, "examples/small-bot/bot.ts"), "utf8"),
        )
    })

    terminalTest.for([
        ["first", [ctrlC]],
        ["second", [enter, ctrlC]],
    ] as const)("Ctrl+C at the %s menu cancels and writes nothing", async ([, keys]) => {
        const directory = project()
        const before = readdirSync(directory)
        const terminal = runInTerminal(["init", "--no-install"], directory)
        for (const [index, key] of keys.entries()) {
            await terminal.shows(index === 0 ? templateMenu : exampleMenu)
            terminal.press(key)
        }
        expect(await terminal.ended).toEqual({ code: 1, signal: null })
        expect(readdirSync(directory)).toEqual(before)
    })
})

const simulatedBot = `
import { writeFileSync } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"
import { defineBot } from "@neontechspace/fluxerly"
export const bot = defineBot({
    teardown: async () => {
        await sleep(300)
        writeFileSync("teardown.txt", "done")
    },
    commands: {
        prefix: "!",
        commands: {
            ping: { execute: ({ reply }) => reply("Pong!") },
            slow: { execute: async ({ reply }) => { console.log("slow started"); await sleep(300); return reply("Slow!") } },
            hang: { execute: () => { console.log("hang started"); return new Promise(() => {}) } },
        },
    },
})
`
const openTimer = "setInterval(() => {}, 1000)\n"

describe.concurrent("simulate and audit", () => {
    terminalTest("the prompt keeps lines typed while a step runs", async () => {
        const terminal = runInTerminal(["simulate", "bot.js"], project({ "bot.js": simulatedBot }))
        await terminal.shows("fluxerly [owner]>")
        terminal.press(`!slow${enter}`)
        await terminal.shows("slow started")
        terminal.press(`!ping${enter}:quit${enter}`)
        expect(await terminal.ended).toEqual({ code: 0, signal: null })
        expect(terminal.stdout()).toContain("Slow!")
        expect(terminal.stdout()).toContain("Pong!")
    })

    terminalTest("Ctrl+C at the prompt interrupts a step that never ends", async () => {
        const directory = project({ "bot.js": simulatedBot })
        const terminal = runInTerminal(["simulate", "bot.js"], directory)
        await terminal.shows("fluxerly [owner]>")
        terminal.press(`!hang${enter}`)
        await terminal.shows("hang started")
        terminal.press(ctrlC)
        expect(await terminal.ended).toEqual({ code: 0, signal: null })
        expect(existsSync(join(directory, "teardown.txt"))).toBe(true)
    })

    test.for([
        ["a passing script", ["simulate", "bot.js", "--script", "steps.sim"], "!ping", 0],
        ["a failing strict script", ["simulate", "bot.js", "--script", "steps.sim", "--strict"], ":unknown", 1],
        ["an audit", ["audit", "bot.js", "--script", "steps.sim"], "!ping", 1],
        ["a stuck script", ["simulate", "bot.js", "--script", "steps.sim", "--timeout", "1s"], "!hang", 1],
    ] as const)("%s ends with its exit code although the bot keeps a timer", async ([, args, steps, code]) => {
        const cwd = project({
            // The write starts when the bot stops and takes a while, but nothing waits for it
            "bot.js": `${openTimer}${simulatedBot.replace(
                'writeFileSync("teardown.txt", "done")',
                'setTimeout(() => writeFileSync("teardown.txt", "done"), 1000)',
            )}`,
            "steps.sim": steps,
        })
        const run = runCli(args, cwd)
        expect(await run.ended).toEqual({ code, signal: null })
        expect(readFileSync(join(cwd, "teardown.txt"), "utf8")).toBe("done")
    })

    posixTest("one Ctrl+C ends a teardown that never finishes", async () => {
        const run = runCli(
            ["simulate", "bot.js", "--script", "steps.sim"],
            project({
                "bot.js":
                    openTimer +
                    simulatedBot.replace(
                        "await sleep(300)",
                        'console.log("teardown started"); await new Promise(() => {})',
                    ),
                "steps.sim": "!ping",
            }),
        )
        await run.shows("teardown started")
        run.child.kill("SIGINT")
        expect(await run.ended).toEqual({ code: null, signal: "SIGINT" })
    })

    terminalTest("Ctrl+C in a terminal ends a teardown that never finishes", async () => {
        const terminal = runInTerminal(
            ["simulate", "bot.js", "--script", "steps.sim"],
            project({
                "bot.js":
                    openTimer +
                    simulatedBot.replace(
                        "await sleep(300)",
                        'console.log("teardown started"); await new Promise(() => {})',
                    ),
                "steps.sim": "!ping",
            }),
        )
        await terminal.shows("teardown started")
        terminal.press(ctrlC)
        expect(await terminal.ended).toEqual({ code: interrupted, signal: null })
    })

    test("a slow reader still receives the whole report", async () => {
        const run = runCli(
            ["simulate", "bot.js", "--script", "steps.sim", "--json"],
            project({ "bot.js": openTimer + simulatedBot, "steps.sim": "!ping\n".repeat(400) }),
        )
        // Reading starts only after the grace period that a bot with open work gets, and the report exceeds what a pipe
        // holds by itself
        run.child.stdout.pause()
        await sleep(8_000)
        run.child.stdout.resume()
        expect(await run.ended).toEqual({ code: 0, signal: null })
        expect(run.stdout().length).toBeGreaterThan(200_000)
        expect((JSON.parse(run.stdout()) as { steps: unknown[] }).steps).toHaveLength(400)
    })

    test("a reader that closes the pipe early ends the command without an error", async () => {
        const run = runCli(
            ["simulate", "bot.js", "--script", "steps.sim"],
            project({ "bot.js": simulatedBot, "steps.sim": "!ping\n".repeat(400) }),
        )
        run.child.stdout.once("data", () => run.child.stdout.destroy())
        expect(await run.ended).toEqual({ code: 0, signal: null })
        expect(run.stderr()).toBe("")
    })
})

function isRunning(pid: number): boolean {
    try {
        process.kill(pid, 0)
        return true
    } catch {
        return false
    }
}

/** Resolve once none of the processes run. A killed process can stay listed for a moment */
const gone = (pids: readonly number[]) =>
    vi.waitFor(() => expect(pids.filter(isRunning)).toEqual([]), { timeout: 5_000 })

describe.concurrent("triage --run", () => {
    const started: number[] = []
    // A regression leaves these processes behind, and they would run until the machine stops
    afterAll(() => {
        for (const pid of started.filter(isRunning)) process.kill(pid, "SIGKILL")
    })

    // The command starts a child of its own, and each reports its process and what it does when asked to stop
    const worker = (onStop: string) => `
import { spawn } from "node:child_process"
import { writeFileSync } from "node:fs"
const name = process.argv[2]
// Without a process group, Windows shows a running child only by the output it holds open
const stdio = process.platform === "win32" ? "inherit" : "ignore"
if (name === "parent") spawn(process.execPath, ["worker.mjs", "child"], { stdio })
// Triage asks with SIGTERM, except on Windows, where the command receives the key press itself
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => { ${onStop} })
setInterval(() => {}, 1000)
writeFileSync(name + ".pid", String(process.pid))
`
    // Node on Windows ends the processes it started when it ends itself, so the child has to finish first there
    const finishes = `setTimeout(() => { writeFileSync(name + ".done", ""); process.exit() },
        process.platform === "win32" && name === "child" ? 400 : 900)`

    async function startTrace<Run>(
        onStop: string,
        options: readonly string[],
        launch: (args: readonly string[], cwd: string) => Run,
    ) {
        const cwd = project({ "worker.mjs": worker(onStop) })
        const run = launch(["triage", "--print", ...options, "--run", "node worker.mjs parent"], cwd)
        const pids: number[] = []
        for (const name of ["parent", "child"]) {
            const file = join(cwd, `${name}.pid`)
            while (!existsSync(file) || readFileSync(file, "utf8") === "") await sleep(10)
            pids.push(Number(readFileSync(file, "utf8")))
        }
        started.push(...pids)
        return { cwd, run, pids }
    }

    posixTest.for(["SIGINT", "SIGTERM", "SIGHUP"] as const)(
        "%s lets the command and its children finish, then ends triage by that signal",
        async (signal) => {
            const { cwd, run, pids } = await startTrace(finishes, [], runCli)
            run.child.kill(signal)
            expect(await run.ended).toEqual({ code: null, signal })
            await gone(pids)
            expect(existsSync(join(cwd, "parent.done"))).toBe(true)
            expect(existsSync(join(cwd, "child.done"))).toBe(true)
            expect(run.stdout()).toBe("")
        },
    )

    posixTest("a command that ignores the stop is killed after a bounded wait", async () => {
        const { run, pids } = await startTrace("", [], runCli)
        run.child.kill("SIGINT")
        expect(await run.ended).toEqual({ code: null, signal: "SIGINT" })
        await gone(pids)
    })

    posixTest("a second Ctrl+C kills a command that ignores the first", async () => {
        const { run, pids } = await startTrace("", [], runCli)
        run.child.kill("SIGINT")
        await run.shows("Press Ctrl+C again")
        const pressed = performance.now()
        run.child.kill("SIGINT")
        expect(await run.ended).toEqual({ code: null, signal: "SIGINT" })
        expect(performance.now() - pressed).toBeLessThan(3_000)
        await gone(pids)
    })

    posixTest("the timeout also lets the command and its children finish", async () => {
        const { cwd, run, pids } = await startTrace(finishes, ["--timeout", "5s"], runCli)
        expect(await run.ended).toEqual({ code: 0, signal: null })
        expect(run.stdout()).toContain("timed out")
        await gone(pids)
        expect(existsSync(join(cwd, "parent.done"))).toBe(true)
        expect(existsSync(join(cwd, "child.done"))).toBe(true)
    })

    terminalTest("Ctrl+C in a terminal lets the command and its children finish", async () => {
        const { cwd, run, pids } = await startTrace(finishes, [], runInTerminal)
        run.press(ctrlC)
        expect(await run.ended).toEqual({ code: interrupted, signal: null })
        await gone(pids)
        expect(existsSync(join(cwd, "parent.done"))).toBe(true)
        expect(existsSync(join(cwd, "child.done"))).toBe(true)
    })

    terminalTest("a second Ctrl+C in a terminal kills a command that ignores the first", async () => {
        const { run, pids } = await startTrace("", [], runInTerminal)
        run.press(ctrlC)
        await run.shows("Press Ctrl+C again")
        run.press(ctrlC)
        expect(await run.ended).toEqual({ code: interrupted, signal: null })
        await gone(pids)
    })

    windowsTest("the timeout ends the command and its children at once on Windows", async () => {
        const { cwd, run, pids } = await startTrace(finishes, ["--timeout", "5s"], runCli)
        expect(await run.ended).toEqual({ code: 0, signal: null })
        expect(run.stdout()).toContain("timed out")
        await gone(pids)
        expect(existsSync(join(cwd, "parent.done"))).toBe(false)
    })
})

describe.concurrent("triage with a coding agent", () => {
    terminalTest("stays until an agent that handles Ctrl+C itself ends", async () => {
        const directory = project({
            // A package manager installs an agent as a script with a shebang, and as a .cmd file on Windows
            "codex.cmd": `@"${process.execPath}" "%~dp0codex" %*\r\n`,
            codex: `#!${process.execPath}
let presses = 0
process.on("SIGINT", () => {
    presses += 1
    console.log("agent saw press " + presses)
    if (presses === 2) process.exit(3)
})
setInterval(() => {}, 1000)
console.log("agent started")
`,
        })
        chmodSync(join(directory, "codex"), 0o755)
        const terminal = runInTerminal(["triage", "--agent", "codex"], directory, directory)
        await terminal.shows("agent started")
        terminal.press(ctrlC)
        await terminal.shows("agent saw press 1")
        terminal.press(ctrlC)
        await terminal.shows("agent saw press 2")
        // Command Prompt asks whether to go on with a .cmd file that saw Ctrl+C, and then reports an exit code of its own
        const windows = process.platform === "win32"
        if (windows) {
            await terminal.shows("(Y/N)?")
            terminal.press(`y${enter}`)
        }
        expect(await terminal.ended).toEqual({ code: 1, signal: null })
        // Triage reports the agent's own exit code, so it was still running when the agent ended
        expect(terminal.stdout()).toContain(windows ? "exited with code" : "code 3")
    })
})

describe.concurrent("dev", () => {
    /** Start the playground and return once the chosen command runs in the bot */
    async function startDev<Run extends ReturnType<typeof runCli>>(
        message: string,
        started: string,
        launch: (args: readonly string[], cwd: string) => Run,
    ) {
        const cwd = project({ "bot.js": simulatedBot })
        const run = launch(["dev", "bot.js", "--port", "0", "--no-open"], cwd)
        await run.shows("Press Ctrl+C to stop")
        const url = /listening at (\S+)/.exec(run.stdout())![1]!
        const token = /[0-9a-f]{48}/.exec(await (await fetch(url)).text())![0]
        void fetch(`${url}/api/say`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-fluxerly-dev-token": token },
            body: JSON.stringify({ content: message }),
        }).catch(() => {
            // allow-silent: Stopping the server ends this request
        })
        await run.shows(started)
        return { cwd, run }
    }

    posixTest("Ctrl+C stops a bot whose handler never ends", async () => {
        const { cwd, run } = await startDev("!hang", "hang started", runCli)
        run.child.kill("SIGINT")
        expect(await run.ended).toEqual({ code: 0, signal: null })
        expect(existsSync(join(cwd, "teardown.txt"))).toBe(true)
    })

    posixTest("a second Ctrl+C ends the process at once", async () => {
        const { run } = await startDev("!hang", "hang started", runCli)
        run.child.kill("SIGINT")
        await run.shows("Press Ctrl+C again")
        run.child.kill("SIGINT")
        expect(await run.ended).toEqual({ code: null, signal: "SIGINT" })
    })

    terminalTest("Ctrl+C in a terminal stops a bot whose handler never ends", async () => {
        const { cwd, run } = await startDev("!hang", "hang started", runInTerminal)
        run.press(ctrlC)
        expect(await run.ended).toEqual({ code: 0, signal: null })
        expect(existsSync(join(cwd, "teardown.txt"))).toBe(true)
    })

    terminalTest("a second Ctrl+C in a terminal ends the process at once", async () => {
        const { run } = await startDev("!hang", "hang started", runInTerminal)
        run.press(ctrlC)
        await run.shows("Press Ctrl+C again")
        run.press(ctrlC)
        expect(await run.ended).toEqual({ code: interrupted, signal: null })
    })

    posixTest("one Ctrl+C that a package manager passes on twice still stops cleanly", async () => {
        const { cwd, run } = await startDev("!slow", "slow started", runCli)
        run.child.kill("SIGINT")
        await sleep(20)
        run.child.kill("SIGINT")
        expect(await run.ended).toEqual({ code: 0, signal: null })
        expect(existsSync(join(cwd, "teardown.txt"))).toBe(true)
    })
})
