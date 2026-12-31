import { execFileSync } from "node:child_process"
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { fileURLToPath, pathToFileURL } from "node:url"
import { afterEach, expect, test, vi } from "vitest"
import { permissionBits } from "../../src/helpers.js"
import { nodeEngineRange } from "../../src/internal/node-support.js"
import { starterSettings } from "../../src/internal/starter-data.js"
import { stripAnsi, visibleLength } from "../../src/internal/cli-theme.js"
import {
    detectPackageManager,
    exampleQuestion,
    parseInitArguments,
    runCommand,
    runInit,
    selectStarterExample,
    selectStarterTemplate,
    starterExamples,
    templateQuestion,
    type PackageManager,
} from "../../src/internal/init-command.js"

/** Standard streams that report themselves as terminals or not, with everything init prints */
function streams(terminal: boolean) {
    const input = Object.assign(new PassThrough(), { isTTY: terminal })
    const output = Object.assign(new PassThrough(), { isTTY: terminal })
    let printed = ""
    output.on("data", (chunk: Buffer) => (printed += chunk.toString()))
    return { input, output, printed: () => printed }
}

/** Resolve once the prompt has asked its question this many times, so an answer is never typed before the question */
function asked(printed: () => string, times: number, output: PassThrough) {
    return new Promise<void>((resolve) => {
        const check = () => {
            if (printed().split(templateQuestion).length - 1 < times) return
            output.off("data", check)
            resolve()
        }
        output.on("data", check)
        check()
    })
}

test.each(["js", "ts", "effect"] as const)("--template %s selects that starter without asking", async (template) => {
    const terminal = streams(true)
    await expect(selectStarterTemplate(template, terminal)).resolves.toBe(template)
    expect(terminal.printed()).toBe("")
})

test("without a terminal and without --template, init writes the JavaScript starter without asking", async () => {
    const piped = streams(false)
    await expect(selectStarterTemplate(undefined, piped)).resolves.toBe("js")
    expect(piped.printed()).toBe("")
})

test.each([
    [[], { template: undefined, install: true }],
    [["my-bot"], { template: undefined, install: true, dir: "my-bot" }],
    [["--template", "ts"], { template: "ts", install: true }],
    [["--template", "ts", "my-bot"], { template: "ts", install: true, dir: "my-bot" }],
    [
        ["--template=ts", "--dir=./bot", "--pm=pnpm", "--no-install"],
        { template: "ts", install: false, dir: "./bot", manager: "pnpm" },
    ],
    [
        ["./bot", "--template=effect", "--example=moderation", "--no-install"],
        { template: "effect", install: false, dir: "./bot", example: "moderation" },
    ],
    [["--example", "tickets"], { template: undefined, install: true, example: "tickets" }],
    [["--no-install"], { template: undefined, install: false }],
    [["--no-install", "--template", "effect"], { template: "effect", install: false }],
    [["--template", "js", "--no-install"], { template: "js", install: false }],
])("init accepts the arguments %j", (args, expected) => {
    expect(parseInitArguments(args)).toEqual(expected)
})

test.each(["--help", "-h"])("init recognizes %s as a help request", (flag) => {
    expect(parseInitArguments([flag])).toBe("help")
})

test.each([
    ["an unknown template", ["--template", "rust"]],
    ["a missing template", ["--template"]],
    ["an empty inline template", ["--template="]],
    ["an empty inline dir", ["--dir="]],
    ["an empty inline pm", ["--pm="]],
    ["an empty inline example", ["--example="]],
    ["a missing example", ["--example"]],
    ["an unknown example", ["--example", "nonexistent"]],
    ["a repeated example", ["--example", "starter", "--example=tickets"]],
    ["a value for --no-install", ["--no-install=true"]],
    ["both positional dir and --dir", ["my-bot", "--dir", "other-bot"]],
    ["both --dir and positional dir", ["--dir", "other-bot", "my-bot"]],
    ["extra positional arguments", ["dir-a", "dir-b"]],
    ["extra positional arguments after options", ["--template", "ts", "dir-a", "dir-b"]],
    ["an empty positional dir", ["   "]],
    ["a repeated option", ["--no-install", "--no-install"]],
    ["a second template", ["--template", "ts", "--template=js"]],
])("%s is invalid", (_, args) => {
    expect(parseInitArguments(args)).toBe("invalid")
})

test.each([
    ["Enter", "", "js"],
    ["1", "1", "js"],
    ["2", "2", "ts"],
    ["3", " 3 ", "effect"],
])("without raw mode, answering %s at the numbered prompt selects that starter", async (_, answer, template) => {
    const terminal = streams(true)
    const selected = selectStarterTemplate(undefined, terminal)
    await asked(terminal.printed, 1, terminal.output)
    terminal.input.write(`${answer}\n`)
    await expect(selected).resolves.toBe(template)
    expect(terminal.printed()).toContain("1.")
    expect(terminal.printed()).toContain("2.")
    expect(terminal.printed()).toContain("3.")
    expect(terminal.printed()).toContain("Effect")
})

test("an answer outside the numbered prompt asks again", async () => {
    const terminal = streams(true)
    const selected = selectStarterTemplate(undefined, terminal)
    await asked(terminal.printed, 1, terminal.output)
    terminal.input.write("typescript\n")
    await asked(terminal.printed, 2, terminal.output)
    terminal.input.write("2\n")
    await expect(selected).resolves.toBe("ts")
})

test("input that ends before an answer at the numbered prompt cancels init", async () => {
    const terminal = streams(true)
    const selected = selectStarterTemplate(undefined, terminal)
    await asked(terminal.printed, 1, terminal.output)
    terminal.input.end()
    await expect(selected).resolves.toBe("cancelled")
})

test("Ctrl+C at the numbered prompt cancels init", async () => {
    const terminal = streams(true)
    const selected = selectStarterTemplate(undefined, terminal)
    await asked(terminal.printed, 1, terminal.output)
    terminal.input.write("\x03")
    await expect(selected).resolves.toBe("cancelled")
})

const showCursor = "\x1b[?25h"

/** A terminal whose input supports raw mode, recording each raw mode change, so init shows the arrow-key menu */
function menuTerminal({
    colors = false,
    truecolor = false,
    columns = 80,
    rows = 24,
    platform = "win32" as NodeJS.Platform,
    env = {} as Record<string, string | undefined>,
} = {}) {
    const terminal = streams(true)
    const rawModes: boolean[] = []
    const input = Object.assign(terminal.input, {
        isRaw: false,
        setRawMode(mode: boolean) {
            rawModes.push(mode)
            input.isRaw = mode
        },
    })
    const output = Object.assign(terminal.output, {
        columns,
        rows,
        hasColors: () => colors || truecolor,
        ...(truecolor ? { getColorDepth: () => 24 } : {}),
    })
    return { ...terminal, input, output, rawModes, env, platform }
}

test.each([
    ["Enter", "\r", "js", "JavaScript"],
    ["↓ and Enter", "\x1b[B\r", "ts", "TypeScript"],
    ["↑ from the first option and Enter", "\x1b[A\r", "effect", "Effect"],
    ["j, j, k and Enter", "jjk\r", "ts", "TypeScript"],
])("in the menu, %s selects that starter and collapses the menu to the choice", async (_, keys, template, label) => {
    const terminal = menuTerminal()
    const selected = selectStarterTemplate(undefined, terminal)
    terminal.input.write(keys)
    await expect(selected).resolves.toBe(template)
    expect(terminal.printed()).toContain("> JavaScript")
    // The collapse clears the menu and writes the chosen starter name in its place
    const collapsed = terminal.printed().split("\x1b[0J")[1] ?? ""
    expect(collapsed).toContain(label)
    expect(terminal.rawModes).toEqual([true, false])
    expect(terminal.printed().endsWith(showCursor)).toBe(true)
})

test.each([
    ["Escape", "\x1b"],
    ["Ctrl+C", "\x03"],
])("%s in the menu cancels init and restores the terminal", async (_, key) => {
    const terminal = menuTerminal()
    const selected = selectStarterTemplate(undefined, terminal)
    terminal.input.write(`\x1b[B${key}`)
    await expect(selected).resolves.toBe("cancelled")
    expect(terminal.rawModes).toEqual([true, false])
    expect(terminal.input.isPaused()).toBe(true)
    expect(terminal.printed().endsWith(showCursor)).toBe(true)
})

test("input that ends in the menu cancels init and restores the terminal", async () => {
    const terminal = menuTerminal()
    const selected = selectStarterTemplate(undefined, terminal)
    terminal.input.end()
    await expect(selected).resolves.toBe("cancelled")
    expect(terminal.rawModes).toEqual([true, false])
    expect(terminal.printed().endsWith(showCursor)).toBe(true)
})

test("a failure while redrawing the menu still restores the terminal", async () => {
    const terminal = menuTerminal()
    const write = terminal.output.write.bind(terminal.output)
    let writes = 0
    // The first write draws the menu, and the second, the redraw after ↓, fails
    terminal.output.write = ((chunk: string) => {
        if (++writes === 2) throw new Error("The terminal went away")
        return write(chunk)
    }) as typeof terminal.output.write
    const selected = selectStarterTemplate(undefined, terminal)
    terminal.input.write("\x1b[B")
    await expect(selected).rejects.toThrow("The terminal went away")
    expect(terminal.rawModes).toEqual([true, false])
    expect(terminal.printed().endsWith(showCursor)).toBe(true)
})

test("the menu highlights in color only when the terminal supports color", async () => {
    const ansi16 = menuTerminal({ colors: true, platform: "win32" })
    const ansi16Pick = selectStarterTemplate(undefined, ansi16)
    ansi16.input.write("\r")
    await ansi16Pick
    expect(ansi16.printed()).toContain("\x1b[36m>\x1b[39m JavaScript")

    const truecolor = menuTerminal({ truecolor: true, platform: "linux" })
    const truecolorPick = selectStarterTemplate(undefined, truecolor)
    truecolor.input.write("\r")
    await truecolorPick
    expect(truecolor.printed()).toContain("\x1b[38;2;70;227;239m›\x1b[39m JavaScript")

    const plain = menuTerminal()
    const plainPick = selectStarterTemplate(undefined, plain)
    plain.input.write("\r")
    await plainPick
    expect(plain.printed()).toContain("> JavaScript")
    expect(plain.printed()).not.toContain("\x1b[36m")
    expect(plain.printed()).not.toContain("\x1b[38;2;")
})

test("the menu truncates lines to prevent soft-wrapping and cleans up its resize listener", async () => {
    const terminal = menuTerminal({ truecolor: true, columns: 28, platform: "linux" })
    const selected = selectStarterTemplate(undefined, terminal)
    expect(terminal.output.listenerCount("resize")).toBe(1)

    // Shrink the viewport mid-menu and fire resize, then select
    terminal.output.columns = 24
    terminal.output.emit("resize")
    terminal.input.write("\r")
    await expect(selected).resolves.toBe("js")
    expect(terminal.output.listenerCount("resize")).toBe(0)

    const interactivePart = terminal.printed().split("\x1b[0J")[0]!
    const drawnLines = interactivePart.split("\n").filter((line) => line.length > 0 && !line.endsWith("\x1b[5A"))
    // Every interactive menu row stays within the terminal width so soft wrapping cannot shift cursor-up redraws
    for (const line of drawnLines) expect(visibleLength(line)).toBeLessThanOrEqual(27)
    expect(stripAnsi(interactivePart)).toContain("…")
})

const sdk = fileURLToPath(new URL("../../", import.meta.url))
const release = JSON.parse(readFileSync(join(sdk, "package.json"), "utf8")) as {
    version: string
    peerDependencies: { effect: string }
}
const directories: string[] = []

afterEach(() => {
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

/**
 * Run init without a terminal in a new folder. The runner records each command instead of installing, and fails the
 * command at index failAt
 */
async function init(
    args: readonly string[],
    userAgent?: string,
    { failAt = -1, existing = {} as Record<string, string>, platform = process.platform } = {},
) {
    const project = mkdtempSync(join(tmpdir(), "fluxerly-init-"))
    directories.push(project)
    for (const [name, text] of Object.entries(existing)) writeFileSync(join(project, name), text)
    const { input, output, printed } = streams(false)
    const errors = streams(false)
    const commands: { command: string; args: readonly string[]; cwd: string }[] = []
    const outcome = await runInit(args, {
        input,
        output,
        errorOutput: errors.output,
        project,
        packageRoot: sdk,
        userAgent,
        platform,
        run: async (command, commandArgs, cwd) => {
            commands.push({ command, args: commandArgs, cwd })
            return commands.length - 1 !== failAt
        },
    })
    return { outcome, project, commands, printed: printed(), errors: errors.printed() }
}

test.each([
    ["pnpm/10.18.0 npm/? node/v24.9.0 win32 x64", "pnpm"],
    ["bun/1.2.23 npm/? node/v24.3.0 linux x64", "bun"],
    ["npm/11.6.0 node/v24.9.0 darwin arm64 workspaces/false", "npm"],
    ["yarn/1.22.22 npm/? node/v24.9.0 linux x64", "npm"],
    [undefined, "npm"],
])("the user agent %s selects %s", (userAgent, manager) => {
    expect(detectPackageManager(userAgent)).toBe(manager)
})

const userAgents = { npm: "npm/11.6.0 node/v24.9.0", pnpm: "pnpm/10.18.0 npm/? node/v24.9.0", bun: "bun/1.2.23" }

// Init writes AGENTS.md before any install creates a lockfile, so the manager that launched it picks the refresh command
test.each([
    ["npm", "npx --no fluxerly agents"],
    ["pnpm", "pnpm exec fluxerly agents"],
    ["bun", "bunx --no-install fluxerly agents"],
] as const)("a starter made with %s records its refresh command in AGENTS.md", async (manager, command) => {
    const result = await init(["--template", "js", "--no-install"], userAgents[manager])
    expect(result.outcome).toBe(0)
    expect(readFileSync(join(result.project, "AGENTS.md"), "utf8")).toContain(command)
})
const flags = {
    npm: ["install", "--save-exact", "--save-dev"],
    pnpm: ["add", "--save-exact", "--save-dev"],
    bun: ["add", "--exact", "--dev"],
}
const scripts = { npm: "npm", pnpm: "pnpm", bun: "bun run" }
// Only test and start have a short form, so the check script needs the run command in every manager
const checkScripts = { npm: "npm run check", pnpm: "pnpm run check", bun: "bun run check" }
// npm runs dev only through its run command
const devScripts = { npm: "npm run dev", pnpm: "pnpm dev", bun: "bun run dev" }

/** The install commands each starter needs, as the printed steps have always named them */
function expectedInstall(manager: PackageManager, template: "js" | "ts" | "effect") {
    const [add, exact, dev] = flags[manager]
    const sdkArgs = [
        add!,
        ...(release.version.includes("-") ? [exact!] : []),
        `@neontechspace/fluxerly@${release.version}`,
    ]
    const effectArgs = [add!, `effect@${release.peerDependencies.effect.replace(/^\^/, "")}`]
    // The check script needs the compiler, at the TypeScript major that the documentation requires
    const typeToolsArgs = [add!, dev!, "@types/node", "typescript@7"]
    const all =
        template === "js"
            ? [sdkArgs]
            : template === "ts"
              ? [sdkArgs, typeToolsArgs]
              : [sdkArgs, effectArgs, typeToolsArgs]
    return all.map((args) => ({ command: manager, args }))
}

test.each(
    (["npm", "pnpm", "bun"] as const).flatMap((manager) =>
        (["js", "ts", "effect"] as const).map((template) => [manager, template] as const),
    ),
)("%s installs the %s starter's dependencies in the project, then prints its next steps", async (manager, template) => {
    const result = await init(["--template", template], userAgents[manager])
    expect(result.outcome).toBe(0)
    expect(result.commands).toEqual(
        expectedInstall(manager, template).map((command) => ({ ...command, cwd: result.project })),
    )
    expect(result.printed).toContain(`${scripts[manager]} test`)
    expect(result.printed).toContain(`${manager} run playground`)
    expect(result.printed).toContain(`${manager} run simulate`)
    expect(result.printed).toContain(`${scripts[manager]} start`)
    expect(result.printed).toContain(devScripts[manager])
    // Only a TypeScript starter has the check script, which a manager runs only through its run command
    expect(result.printed.includes(checkScripts[manager])).toBe(template !== "js")
    // The next steps link the guide that explains the token and the invite
    expect(result.printed).toMatch(/https:\/\/\S+\/docs\/create-a-bot\/(?:\s|$)/)
    // The install already ran, so the next steps do not repeat it
    expect(result.printed).not.toContain("@neontechspace/fluxerly@")
    expect(result.errors).toBe("")
})

test("init copies .env.example to .env, so the token goes straight into .env", async () => {
    const { project, printed } = await init(["--template", "ts"])
    expect(readFileSync(join(project, ".env"), "utf8")).toBe(readFileSync(join(project, ".env.example"), "utf8"))
    expect(printed).toContain("FLUXER_BOT_TOKEN")
    expect(printed).toContain(".env")
})

test("an existing .env does not stop init and keeps its token", async () => {
    const { outcome, project, commands, printed } = await init(["--template", "js"], undefined, {
        existing: { ".env": "FLUXER_BOT_TOKEN=own-token\n" },
    })
    expect(outcome).toBe(0)
    expect(readFileSync(join(project, ".env"), "utf8")).toBe("FLUXER_BOT_TOKEN=own-token\n")
    expect(printed).toContain(".env")
    expect(commands).toHaveLength(1)
})

// Create a bot has the reader save the token in .env and ignore it in .gitignore before the quick start runs init
test("a folder with the .env and .gitignore from the token guide does not stop init", async () => {
    const { outcome, project, commands, printed, errors } = await init(["--template", "ts"], undefined, {
        existing: { ".env": "FLUXER_BOT_TOKEN=own-token\n", ".gitignore": ".env\n" },
    })
    expect(outcome).toBe(0)
    expect(errors).toBe("")
    expect(commands).toHaveLength(2)
    expect(readFileSync(join(project, ".env"), "utf8")).toBe("FLUXER_BOT_TOKEN=own-token\n")
    // Only the missing line is added, so the reader's own file stays as written
    expect(readFileSync(join(project, ".gitignore"), "utf8")).toBe(".env\nnode_modules\n")
    expect(readdirSync(project)).toContain("bot.ts")
    expect(printed).toContain("node_modules")
    expect(printed).toContain(".gitignore")
})

test("an existing .gitignore that has the starter's lines is kept as it is", async () => {
    const { outcome, project, printed } = await init(["--template", "js"], undefined, {
        existing: { ".gitignore": "node_modules\n.env\ndist\n" },
    })
    expect(outcome).toBe(0)
    expect(readFileSync(join(project, ".gitignore"), "utf8")).toBe("node_modules\n.env\ndist\n")
    expect(printed).toContain(".gitignore")
})

test("a failed install keeps the written files, prints the install commands and exits with 1", async () => {
    const { outcome, project, commands, printed, errors } = await init(["--template", "effect"], userAgents.pnpm, {
        failAt: 1,
    })
    expect(outcome).toBe(1)
    // The install stops at the failed command
    expect(commands).toHaveLength(2)
    expect(readdirSync(project)).toEqual(expect.arrayContaining(["package.json", "bot.ts", ".env"]))
    expect(errors).toContain("pnpm")
    expect(errors).toContain("--pm")
    expect(errors).toContain("--no-install")
    expect(printed).not.toContain("pnpm add @neontechspace/fluxerly")
    for (const { args } of expectedInstall("pnpm", "effect").slice(1))
        expect(printed).toContain(`pnpm ${args.join(" ")}`)
})

test("--no-install writes the starter and .env without installing, and prints the install commands", async () => {
    const { outcome, project, commands, printed } = await init(["--template", "ts", "--no-install"], userAgents.bun)
    expect(outcome).toBe(0)
    expect(commands).toEqual([])
    expect(readdirSync(project)).toContain(".env")
    for (const { args } of expectedInstall("bun", "ts")) expect(printed).toContain(`bun ${args.join(" ")}`)
    expect(printed).toContain("bun run start")
})

test("arguments init does not accept explain the error, write nothing and run nothing", async () => {
    const { outcome, project, commands, errors } = await init(["--template", "rust"])
    expect(outcome).toBe("usage")
    expect(errors).toContain("--template")
    expect(errors).toContain("rust")
    expect(readdirSync(project)).toEqual([])
    expect(commands).toEqual([])
})

test("existing starter files stop init before it writes or installs anything and suggest --dir", async () => {
    const { outcome, project, commands, errors } = await init(["--template", "js"], undefined, {
        existing: { "bot.js": "own bot\n" },
    })
    expect(outcome).toBe(1)
    expect(readdirSync(project)).toEqual(["bot.js"])
    expect(commands).toEqual([])
    expect(errors).toContain("bot.js")
    expect(errors).toContain("--dir")
})

test("cancelling init reports a capitalized message and writes nothing", async () => {
    const project = mkdtempSync(join(tmpdir(), "fluxerly-init-cancel-"))
    directories.push(project)
    const terminal = menuTerminal()
    const errors = streams(false)
    const running = runInit([], {
        input: terminal.input,
        output: terminal.output,
        errorOutput: errors.output,
        project,
        packageRoot: sdk,
        userAgent: undefined,
        env: {},
        platform: "linux",
    })
    terminal.input.write("\x1b")
    await expect(running).resolves.toBe(1)
    const stderr = errors.printed().trim()
    expect(stderr).toMatch(/^[A-Z]/)
    expect(stderr).not.toMatch(/\.$/)
    expect(readdirSync(project)).toEqual([])
})

test("both menus read their keys when init shows one after the other", async () => {
    const project = mkdtempSync(join(tmpdir(), "fluxerly-init-menus-"))
    directories.push(project)
    const terminal = menuTerminal()
    const running = runInit(["--no-install"], {
        input: terminal.input,
        output: terminal.output,
        errorOutput: streams(false).output,
        project,
        packageRoot: sdk,
        userAgent: undefined,
        env: {},
        platform: "linux",
    })
    terminal.input.write("\r")
    await vi.waitFor(() => expect(terminal.printed()).toContain("small-bot"))
    terminal.input.write("\x1b[B\r")
    await expect(running).resolves.toBe(0)
    expect(readFileSync(join(project, "bot.js"), "utf8")).toBe(
        readFileSync(join(sdk, "examples/small-bot/bot.js"), "utf8"),
    )
})

test.each([
    [0, true],
    [3, false],
])("the install runner reports a command that exits with %i as succeeded: %s", async (code, succeeded) => {
    // A bare command name, as the package managers are, resolves through the PATH on every platform
    await expect(runCommand("node", ["-e", `process.exit(${code})`], sdk)).resolves.toBe(succeeded)
})

test("positional [dir] creates the target folder, scaffolds into it and runs installs there", async () => {
    const { outcome, project, commands, errors } = await init(["nested/my-bot", "--template", "ts"], userAgents.pnpm)
    const target = join(project, "nested/my-bot")
    expect(outcome).toBe(0)
    expect(errors).toBe("")
    expect(readdirSync(target)).toEqual(
        expect.arrayContaining(["package.json", "tsconfig.json", "bot.ts", "bot.test.ts"]),
    )
    expect(commands.every((command) => command.cwd === target)).toBe(true)
})

/** The first command of the next steps when it enters a folder */
const enterCommand = (printed: string) => /^ {2}(cd .+)$/m.exec(printed)?.[1]

test.skipIf(process.platform === "win32").each(["nested/my-bot", "my bot", "it's $HOME `x`"])(
    "the next steps first enter the new folder %s",
    async (dir) => {
        for (const args of [[dir, "--no-install"], [`--dir=${dir}`]]) {
            const { project, printed } = await init(args)
            const command = enterCommand(printed)
            expect(command).toBeDefined()
            const entered = execFileSync("sh", ["-c", `${command} && pwd -P`], { cwd: project, encoding: "utf8" })
            expect(entered.trimEnd()).toBe(realpathSync(join(project, dir)))
        }
    },
)

test("the next steps quote a folder for Windows shells and skip the step for the current folder", async () => {
    expect(enterCommand((await init(["my bot"], undefined, { platform: "win32" })).printed)).toBe('cd "my bot"')
    expect(enterCommand((await init([])).printed)).toBeUndefined()
    expect(enterCommand((await init(["."])).printed)).toBeUndefined()
})

test("combining positional [dir] with --dir or extra positionals fails without writing files", async () => {
    for (const args of [
        ["bot-a", "--dir", "bot-b"],
        ["--dir", "bot-a", "bot-b"],
        ["bot-a", "bot-b"],
    ]) {
        const { outcome, project, commands, errors } = await init(args)
        expect(outcome, args.join(" ")).toBe("usage")
        expect(errors.length, args.join(" ")).toBeGreaterThan(0)
        expect(readdirSync(project)).toEqual([])
        expect(commands).toEqual([])
    }
})

test("invalid --example lists all available examples, writes nothing and runs nothing", async () => {
    const { outcome, project, commands, errors } = await init(["--example", "does-not-exist"])
    expect(outcome).toBe("usage")
    expect(errors).toContain("--example")
    expect(errors).toContain("does-not-exist")
    for (const example of starterExamples) expect(errors).toContain(example)
    expect(readdirSync(project)).toEqual([])
    expect(commands).toEqual([])
})

test.each(
    starterExamples.flatMap((example) =>
        (["js", "ts", "effect"] as const).map((template) => [example, template] as const),
    ),
)("--example %s with --template %s copies the shipped bot and matching test file", async (example, template) => {
    const { outcome, project, errors, printed } = await init([
        "--example",
        example,
        "--template",
        template,
        "--no-install",
    ])
    expect(outcome).toBe(0)
    expect(errors).toBe("")
    const botName = template === "js" ? "bot.js" : "bot.ts"
    const testName = template === "js" ? "bot.test.js" : "bot.test.ts"
    const sourceBotFile = template === "effect" ? "bot-effect.ts" : botName
    expect(readFileSync(join(project, botName), "utf8")).toBe(
        readFileSync(join(sdk, "examples", example, sourceBotFile), "utf8"),
    )
    const writtenTest = readFileSync(join(project, testName), "utf8")
    expect(writtenTest).toContain(`./${botName}`)
    expect(writtenTest).not.toContain("./bot-effect.ts")
    const sourceTestFile = template === "effect" ? "bot-effect.test.ts" : testName
    const expectedTest = readFileSync(join(sdk, "examples", example, sourceTestFile), "utf8").replace(
        /(["'])\.\/bot-effect\.ts\1/g,
        "$1./bot.ts$1",
    )
    expect(writtenTest).toBe(expectedTest)
    expect(printed).toContain(`invite <applicationId> --from ${botName}`)
    const { required, permissions } = starterSettings[example]
    for (const key of required) expect(printed).toContain(key)
    const env = readFileSync(join(project, ".env.example"), "utf8")
    expect(env.split("\n").filter((line) => line && !line.startsWith("#"))).toEqual(required.map((name) => `${name}=`))

    // Load the written bot against source even when the SDK has not been built
    if (template === "effect") symlinkSync(join(sdk, "node_modules"), join(project, "node_modules"), "junction")
    const entry = join(project, botName)
    const source = readFileSync(entry, "utf8")
        .replaceAll('"@neontechspace/fluxerly"', JSON.stringify(pathToFileURL(join(sdk, "src/index.ts")).href))
        .replaceAll('"@neontechspace/fluxerly/effect"', JSON.stringify(pathToFileURL(join(sdk, "src/effect.ts")).href))
    writeFileSync(entry, source)
    const { simulateWorld, optionalBotPermissions } = await import(pathToFileURL(entry).href)
    expect(simulateWorld).toMatchObject({ enforcePermissions: true, botPermissions: permissionBits.from(permissions) })
    expect(permissionBits.hasAny(simulateWorld.botPermissions, ["Administrator"])).toBe(false)
    if (example === "welcome") {
        expect(optionalBotPermissions).toEqual({ WELCOME_ROLE_ID: ["ManageRoles"] })
        expect(printed).toContain("--permissions ManageRoles")
    }
})

test("existing files stop --example init atomically before writing anything", async () => {
    const { outcome, project, commands, errors } = await init(
        ["--example", "moderation", "--template", "effect", "--no-install"],
        undefined,
        { existing: { "bot.test.ts": "own test\n" } },
    )
    expect(outcome).toBe(1)
    expect(errors).toContain("bot.test.ts")
    expect(readdirSync(project)).toEqual(["bot.test.ts"])
    expect(readFileSync(join(project, "bot.test.ts"), "utf8")).toBe("own test\n")
    expect(commands).toEqual([])
})

test("init handles AgentsSectionError and --dir targeting a regular file cleanly with exit 1", async () => {
    const brokenAgents = "Mine\n<!-- fluxerly:start -->\nhalf a section\n"
    const broken = await init(["--template", "js", "--no-install"], undefined, {
        existing: { "AGENTS.md": brokenAgents },
    })
    expect(broken.outcome).toBe(1)
    expect(broken.errors).toContain("AGENTS.md")
    expect(broken.errors).toContain("wrote nothing")
    expect(readFileSync(join(broken.project, "AGENTS.md"), "utf8")).toBe(brokenAgents)
    expect(readdirSync(broken.project)).toEqual(["AGENTS.md"])

    // --dir pointing directly to a regular file or beneath a regular file fails cleanly instead of crashing
    const directFile = await init(["--template", "js", "--dir", "existing-file.txt", "--no-install"], undefined, {
        existing: { "existing-file.txt": "keep me\n" },
    })
    expect(directFile.outcome).toBe(1)
    expect(directFile.errors).toContain("not a directory")
    expect(readFileSync(join(directFile.project, "existing-file.txt"), "utf8")).toBe("keep me\n")

    const nestedUnderFile = await init(
        ["--template", "js", "--dir", "existing-file.txt/sub", "--no-install"],
        undefined,
        {
            existing: { "existing-file.txt": "keep me\n" },
        },
    )
    expect(nestedUnderFile.outcome).toBe(1)
    expect(nestedUnderFile.errors).toContain("not a directory")
})

test("selectStarterExample prompts interactively in TTY (raw menu and numbered) and defaults to starter when piped", async () => {
    const piped = streams(false)
    await expect(selectStarterExample(undefined, piped)).resolves.toBe("starter")
    expect(piped.printed()).toBe("")

    await expect(selectStarterExample("moderation", streams(true))).resolves.toBe("moderation")

    const menu = menuTerminal()
    const pickedMenu = selectStarterExample(undefined, menu)
    menu.input.write("\x1b[B\x1b[B\r")
    await expect(pickedMenu).resolves.toBe("moderation")

    const numbered = streams(true)
    const pickedNumbered = selectStarterExample(undefined, numbered)
    await new Promise<void>((resolve) => {
        const check = () => {
            if (!numbered.printed().includes(exampleQuestion)) return
            numbered.output.off("data", check)
            resolve()
        }
        numbered.output.on("data", check)
        check()
    })
    numbered.input.write("5\n")
    await expect(pickedNumbered).resolves.toBe("tickets")
})

test("init warns on unsupported Node versions without blocking scaffolding, detects existing agent tools and mentions CLI workflows", async () => {
    const project = mkdtempSync(join(tmpdir(), "fluxerly-init-old-node-"))
    directories.push(project)
    writeFileSync(join(project, "CLAUDE.md"), "# Team Claude rules\n")
    mkdirSync(join(project, ".cursor"))

    const io = streams(false)
    const errors = streams(false)
    const outcome = await runInit(["--template", "ts", "--no-install"], {
        input: io.input,
        output: io.output,
        errorOutput: errors.output,
        project,
        packageRoot: sdk,
        userAgent: userAgents.pnpm,
        nodeVersion: "22.14.0",
    })
    expect(outcome).toBe(0)
    expect(errors.printed()).toBe("")
    expect(existsSync(join(project, "bot.ts"))).toBe(true)
    const out = io.printed()
    expect(out).toContain("Warning: Node.js 22.14.0")
    expect(out).toContain(nodeEngineRange)
    expect(out).toContain("Detected CLAUDE.md and .cursor/")
    expect(out).toContain("pnpm exec fluxerly agents --target all")
    expect(out).toContain("pnpm exec fluxerly invite")
    expect(out).toContain("pnpm exec fluxerly verify")
    expect(out).toContain("pnpm exec fluxerly doctor --launch")
})

test.each([{ NO_COLOR: "1" }, { TERM: "dumb" }])(
    "calm terminals use numbered prompts without cursor motion",
    async (env) => {
        const terminal = menuTerminal({ env, truecolor: true })
        const choice = selectStarterTemplate(undefined, terminal)
        terminal.input.write("2\n")
        expect(await choice).toBe("ts")
        expect(terminal.rawModes).toEqual([])
        expect(terminal.printed()).not.toContain("\x1b")
    },
)
test("the first offline test precedes the live settings and successful installs are not repeated", async () => {
    const result = await init(["--template", "js"], userAgents.npm)
    expect(result.printed.indexOf("npm test")).toBeLessThan(result.printed.indexOf("FLUXER_BOT_TOKEN"))
    expect(result.printed).not.toContain("npm install @neontechspace")
})
