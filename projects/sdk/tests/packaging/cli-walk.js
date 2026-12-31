/**
 * Walks through the fluxerly command as a bot developer types it, on the system the script runs on: Start a project with
 * npx, test and check it, simulate, inspect and stop the playground with Ctrl+C. The packed SDK comes from a registry on
 * this computer, so init installs the version under test through the real package manager. Everything else installs from
 * npm, and nothing reaches Fluxer
 */
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { EOL, tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { stageRelease } from "../../scripts/packages.js"
import { inTerminal, keys, screenText, terminalProblem } from "../support/terminal.ts"

const sdk = fileURLToPath(new URL("../../", import.meta.url))
const source = JSON.parse(readFileSync(join(sdk, "package.json"), "utf8"))
const guard = `--import=${new URL("../../../scripts/no-fluxer-network.mjs", import.meta.url).href}`
const applicationId = "1234567890123456789"

// Unpacking packages takes minutes on the system drive of a Windows runner, and seconds on its work drive
const temporary = mkdtempSync(join(realpathSync(process.env.RUNNER_TEMP ?? tmpdir()), "fluxerly-cli-walk-"))
// The space is part of the check, since user folders on Windows and macOS often hold one
const workspace = join(temporary, "my bots")
const bot = join(workspace, "ts bot")
const children = new Set()
let registry
let environment

/** Only the variables a user's own shell would hold, without those the package manager running this script added */
function userEnvironment(port) {
    const configuration = join(temporary, "npmrc")
    writeFileSync(
        configuration,
        [
            `@neontechspace:registry=http://127.0.0.1:${port}/`,
            `cache=${join(temporary, "npm cache")}`,
            "audit=false",
            "fund=false",
            "update-notifier=false",
        ].join("\n"),
    )
    const inherited = Object.entries(process.env).filter(
        ([name]) => !/^(?:npm_|pnpm_|node_test_context$|node_options$|init_cwd$)/i.test(name),
    )
    return {
        ...Object.fromEntries(inherited),
        npm_config_userconfig: configuration,
        NODE_OPTIONS: guard,
        NO_COLOR: "1",
        TERM: "xterm",
    }
}

/** Serve the packed SDK the way npm's registry does */
async function serveSdk() {
    const { npm } = await stageRelease({ version: source.version, output: join(temporary, "artifacts") })
    const tarball = readFileSync(npm.tarball)
    const manifest = JSON.parse(readFileSync(join(npm.directory, "package.json"), "utf8"))
    const integrity = `sha512-${createHash("sha512").update(tarball).digest("base64")}`
    const server = createServer((request, response) => {
        const { port } = server.address()
        if (request.url === "/sdk.tgz") return response.end(tarball)
        if (decodeURIComponent(request.url ?? "").toLowerCase() !== `/${source.name}`)
            return response.writeHead(404).end("{}")
        const dist = { tarball: `http://127.0.0.1:${port}/sdk.tgz`, integrity }
        response.setHeader("content-type", "application/json")
        return response.end(
            JSON.stringify({
                name: source.name,
                "dist-tags": { latest: source.version },
                versions: { [source.version]: { ...manifest, dist } },
            }),
        )
    })
    // allow-loopback-bind: npm and every command it starts read this one address from their configuration
    await new Promise((listening) => server.listen(0, "127.0.0.1", listening))
    return server
}

function start(command, args, { cwd = bot, shell = false, env = {} } = {}) {
    const child = spawn(command, args, { cwd, shell, env: { ...environment, ...env }, windowsHide: true })
    children.add(child)
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk))
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk))
    const ended = new Promise((resolve, reject) => {
        child.once("error", reject)
        child.once("close", (code) => {
            children.delete(child)
            resolve(code)
        })
    })
    return { child, ended, stdout: () => stdout, stderr: () => stderr }
}

/** Run a command line in the system's shell, as typed, and return its standard output */
async function run(line, { cwd = bot, code = 0 } = {}) {
    const startedAt = performance.now()
    const child = start(line, [], { cwd, shell: true })
    child.child.stdin.end()
    const ended = await child.ended
    console.log(`${line} ended with ${ended} after ${Math.round(performance.now() - startedAt)} ms`)
    assert.equal(ended, code, `${line}\n--- stdout ---\n${child.stdout()}\n--- stderr ---\n${child.stderr()}`)
    return child.stdout()
}

/** Run a command line in a terminal, through the shell that finds npm and npx on this system */
function typed(line, cwd = bot) {
    const shell = process.platform === "win32" ? ["cmd.exe", "/d", "/c"] : ["/bin/sh", "-c"]
    const { command, args, env } = inTerminal(
        process.platform === "win32" ? [...shell, ...line.split(" ")] : [...shell, line],
    )
    const terminal = start(command, args, { cwd, env: { ...env, NO_COLOR: "" } })
    const screen = () => screenText(terminal.stdout())
    return {
        ...terminal,
        screen,
        press: (text) => terminal.child.stdin.write(text),
        async shows(text) {
            const deadline = performance.now() + 60_000
            while (!screen().includes(text)) {
                const running = children.has(terminal.child)
                if (!running || performance.now() > deadline)
                    throw new Error(
                        `${running ? "Still running" : "Ended"} without showing ${text}\n${screen()}\n${terminal.stderr()}`,
                    )
                await sleep(20)
            }
        },
        /** Press Ctrl+C and wait for the end. Command Prompt first asks about every .cmd file that saw the key */
        async stop() {
            terminal.child.stdin.write(keys.ctrlC)
            for (let answered = 0; process.platform === "win32" && children.has(terminal.child); await sleep(50)) {
                if (screen().split("(Y/N)?").length - 1 <= answered) continue
                answered++
                terminal.child.stdin.write(`y${keys.enter}`)
            }
            return terminal.ended
        },
    }
}

before(async () => {
    mkdirSync(workspace)
    registry = await serveSdk()
    environment = userEnvironment(registry.address().port)
    console.log(`Node ${(await run("node --version", { cwd: workspace })).trim()}`)
    console.log(`npm ${(await run("npm --version", { cwd: workspace })).trim()}`)
})

after(async () => {
    for (const child of children) child.kill("SIGKILL")
    registry?.closeAllConnections()
    await new Promise((closed) => (registry ? registry.close(closed) : closed()))
    // Windows keeps the files of a process that just ended for a moment
    rmSync(temporary, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

void test("npx starts a TypeScript project and installs its dependencies", async () => {
    const output = await run(`npx --yes ${source.name} init "ts bot" --template ts --example small-bot`, {
        cwd: workspace,
    })
    const installed = JSON.parse(readFileSync(join(bot, "node_modules", source.name, "package.json"), "utf8"))
    assert.equal(installed.version, source.version)
    assert.ok(existsSync(join(bot, "node_modules/typescript/package.json")))
    const folder = output.match(/Open the project folder: (.+)/)?.[1]?.trim()
    assert.ok(folder, output)
    // The printed command has to work in this system's shell
    await run(`${folder} && node -e "require('node:fs').accessSync('bot.ts')"`, { cwd: workspace })
})

void test("the generated project passes its own tests and type check", async () => {
    await run("npm test")
    await run("npm run check")
})

void test("simulate replays a script and exports a test that passes", async () => {
    writeFileSync(join(bot, "session.sim"), ["# Written by this system's editor", "!greet Luna", ""].join(EOL))
    const report = JSON.parse(
        await run("npx --no fluxerly simulate --script session.sim --strict --json --export session.test.ts"),
    )
    assert.equal(report.ok, true, JSON.stringify(report))
    assert.equal(report.summary.delivered, 1)
    await run("npm test")
    await run("npm run check")
    assert.match(await run("npm run simulate -- --script session.sim"), /Luna/)
})

void test("invite inspects the bot and builds its address", async () => {
    assert.match(await run(`npx --no fluxerly invite ${applicationId} --from bot.ts`), new RegExp(applicationId))
    assert.equal(JSON.parse(await run("npx --no fluxerly invite --from bot.ts --check --json")).ok, true)
})

void test("doctor and audit find nothing wrong with the new project", async () => {
    const doctor = JSON.parse(await run("npx --no fluxerly doctor --offline --strict --json"))
    assert.deepEqual(
        doctor.checks.filter((check) => check.status !== "pass"),
        [],
    )
    const audit = JSON.parse(await run("npx --no fluxerly audit --script session.sim --json"))
    assert.equal(audit.ok, true, JSON.stringify(audit))
})

void test("agents writes every rule file, and a checkout with Windows line endings still counts as current", async () => {
    await run("npx --no fluxerly agents --target all")
    await run("npx --no fluxerly agents --target all --check")
    for (const name of ["AGENTS.md", ".github/copilot-instructions.md"]) {
        const file = join(bot, name)
        writeFileSync(file, readFileSync(file, "utf8").replaceAll(/\r?\n/g, "\r\n"))
    }
    await run("npx --no fluxerly agents --target all --check")
})

void test("triage prints and saves its brief, including the output of a traced command", async () => {
    const brief = await run('npx --no fluxerly triage --print --run "node --version" "the bot stays silent"')
    assert.ok(brief.includes(process.version), brief)
    await run('npx --no fluxerly triage --out "triage brief.md" "the bot stays silent"')
    assert.match(readFileSync(join(bot, "triage brief.md"), "utf8"), /the bot stays silent/)
})

void test("the init menu takes arrow keys in a terminal", { skip: terminalProblem() ?? false }, async () => {
    const terminal = typed(`npx --yes ${source.name} init js-bot --no-install`, workspace)
    await terminal.shows("Which starter should")
    terminal.press(keys.down)
    terminal.press(keys.enter)
    await terminal.shows("Which bot example should")
    terminal.press(keys.enter)
    assert.equal(await terminal.ended, 0, terminal.screen())
    assert.ok(existsSync(join(workspace, "js-bot/bot.ts")))
})

void test("the playground opens, answers and stops with Ctrl+C", { skip: terminalProblem() ?? false }, async () => {
    const terminal = typed("npx --no fluxerly dev --port 0 --no-open")
    await terminal.shows("Press Ctrl+C to stop")
    const url = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(terminal.screen())?.[1]
    assert.ok(url, terminal.screen())
    const page = await fetch(url)
    assert.equal(page.status, 200)
    await page.text()
    console.log(`The playground ended with ${await terminal.stop()}`)
    await assert.rejects(fetch(url), "The playground no longer listens")
})
