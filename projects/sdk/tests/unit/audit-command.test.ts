import { chmodSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, test } from "vitest"
import { runCli } from "../../src/cli.js"
import { writeStarterProject } from "../../src/internal/starter-project.js"
import { captureCliStreams, createFakeInstalledSdk, sdkRoot, sdkVersion, useTempDirs } from "../support/cli-harness.js"

const temp = useTempDirs("fluxerly-audit-")

function setup() {
    const project = temp()
    writeStarterProject(project, sdkRoot, "js", { example: "tickets", manager: "npm" })
    const path = (file: string) => join(project, file)
    rmSync(path(".env"))
    const pkg = JSON.parse(readFileSync(path("package.json"), "utf8"))
    writeFileSync(
        path("package.json"),
        JSON.stringify({ ...pkg, dependencies: { "@neontechspace/fluxerly": sdkVersion } }),
    )
    createFakeInstalledSdk(project, sdkVersion)
    return {
        path,
        async invoke(args: string[], env: Record<string, string> = {}) {
            const streams = captureCliStreams()
            const code = await runCli(args, { ...streams, project, packageRoot: sdkRoot, env })
            return { code, out: streams.stdout(), err: streams.stderr() }
        },
    }
}

describe("offline audit and launch checks", () => {
    test("distinguishes a runnable offline project from a configured live bot without printing settings", async () => {
        const { path, invoke } = setup()
        const offline = await invoke(["doctor", "--offline", "--strict", "--json"])
        expect(offline.code, offline.out).toBe(0)
        expect(JSON.parse(offline.out).checks).not.toContainEqual(expect.objectContaining({ id: "env-token" }))
        const args = ["doctor", "--launch", "--json"]
        const empty = await invoke(args)
        expect(empty.code).toBe(1)
        expect(JSON.parse(empty.out).summary.fail).toBe(3)
        const token = "never-print-this"
        writeFileSync(path(".env"), `FLUXER_BOT_TOKEN=${token}\nTICKET_CATEGORY_ID="123"\n`)
        if (process.platform !== "win32") chmodSync(path(".env"), 0o600)
        const partial = await invoke(args, { TICKET_STAFF_ROLE_ID: "bad-1234" })
        expect(partial.code).toBe(1)
        expect(partial.out).toContain("TICKET_STAFF_ROLE_ID")
        expect(partial.out + partial.err).not.toContain(token)
        expect(partial.out).not.toContain("bad-1234")
        const ready = await invoke(args, { TICKET_STAFF_ROLE_ID: "456" })
        expect(ready.code, ready.out).toBe(0)
        expect(ready.out + ready.err).not.toContain(token)
        expect((await invoke(["doctor", "--launch", "--offline"])).code).toBe(1)
    })
    test("inspects imports and setup without running a bot or needing credentials", async () => {
        const { invoke, path } = setup()
        writeFileSync(path("entry.js"), 'throw new Error("never import me")\nexport {bot} from "./bot.js"\n')
        const r = await invoke(["audit", "entry.js", "--json"])
        expect(r.code, r.out + r.err).toBe(0)
        const result = JSON.parse(r.out)
        expect(result).toMatchObject({ ok: true, schemaVersion: 1, doctor: { ok: true }, simulation: null })
        expect(result.permissions.permissions).toEqual(expect.arrayContaining(["ManageChannels", "ManageRoles"]))
        expect(typeof result.permissions.bits).toBe("string")
        expect((await invoke(["audit", "missing.js", "--json"])).code).toBe(1)
    })
    test("requires explicit, meaningful simulation and propagates strict failures into one report", async () => {
        const { invoke, path } = setup()
        writeFileSync(
            path("bot.js"),
            'export const bot = { commands: { prefix: "!", commands: { ping: { execute: ({reply}) => reply("Pong!") } } } }',
        )
        const args = ["audit", "--script=session.sim", "--json"]
        writeFileSync(path("session.sim"), "!ping\n")
        const result = await invoke(args)
        expect(result.code, result.out + result.err).toBe(0)
        expect(JSON.parse(result.out).simulation).toMatchObject({
            ok: true,
            exercised: true,
            summary: { attempts: 1, delivered: 1 },
        })
        for (const script of ["# no steps\n", ":unknown\n", "!ping\n:unknown\n"]) {
            writeFileSync(path("session.sim"), script)
            const rejected = await invoke(args)
            expect(rejected.code, rejected.out).toBe(1)
            expect(JSON.parse(rejected.out)).toMatchObject({
                ok: false,
                simulation: { ok: false, errors: [expect.anything()] },
            })
        }
        writeFileSync(path("session.sim"), "!ping\n")
        writeFileSync(
            path("unenforced.js"),
            'export { bot } from "./bot.js"\nexport const simulateWorld = { enforcePermissions: false }',
        )
        const unenforced = await invoke([...args, "unenforced.js"])
        expect(unenforced.code, unenforced.out).toBe(1)
        expect(JSON.parse(unenforced.out).simulation).toMatchObject({
            ok: false,
            permissions: { enforced: false },
            summary: { delivered: 1 },
        })
    })
})

test("dependency credentials stay masked in plain and structured project reports", async () => {
    const { path, invoke } = setup()
    const secret = "SYNTHETIC_ABC"
    const dependency = `git+https://label:${secret}@example.invalid/mock/sdk.git`
    writeFileSync(
        path("package.json"),
        JSON.stringify({ type: "module", dependencies: { "@neontechspace/fluxerly": dependency, effect: dependency } }),
    )
    for (const args of [
        ["doctor", "--offline", "--strict"],
        ["doctor", "--json"],
        ["audit", "--json"],
        ["audit"],
        ["triage", "--json"],
        ["triage", "--print"],
    ]) {
        const { out, err } = await invoke(args)
        expect(out + err).not.toContain(secret)
        if (args.includes("--json")) expect(JSON.parse(out)).toBeDefined()
        // The readable reports only say that the dependency is fine
        if (args.includes("--json") || args[0] === "triage") expect(out).toContain("example.invalid")
    }
})

test("launch rejects embedded control characters without disclosing either token fragment", async () => {
    const { invoke } = setup()
    for (const separator of ["\n", "\t", "\x7f"]) {
        const env = {
            FLUXER_BOT_TOKEN: `first-part${separator}last-part`,
            TICKET_CATEGORY_ID: "1",
            TICKET_STAFF_ROLE_ID: "2",
        }
        const { code, out, err } = await invoke(["doctor", "--launch", "--json"], env)
        expect(code).toBe(1)
        expect(JSON.parse(out).checks).toContainEqual(expect.objectContaining({ id: "env-token", status: "fail" }))
        expect(out + err).not.toMatch(/first-part|last-part/)
    }
})

test("audit distinguishes skipped simulation and failed setup from a successful replay", async () => {
    const { invoke, path } = setup()
    writeFileSync(path("ping.txt"), "!ping\n")
    const skipped = await invoke(["audit", "missing.js", "--script", "ping.txt"])
    expect(skipped.code).toBe(1)
    expect(skipped.out).toContain("missing.js")
    expect(skipped.out).toMatch(/^Simulation +skipped/m)
    expect(skipped.out).not.toContain("Pass --script")
    writeFileSync(
        path("bot.js"),
        'export const bot = { commands: { prefix: "!", commands: { ping: { execute: ({reply}) => reply("Pong!") } } } }',
    )
    const args = ["audit", "--script", "ping.txt"]
    const clean = await invoke(args)
    expect(clean.out.split("\n")[0]).toBe("Audit passed")
    expect(clean.out).toMatch(/^Simulation .*1 answer$/m)
    rmSync(path(".gitignore"))
    const failed = await invoke(args)
    expect(failed.code).toBe(1)
    expect(failed.out).toMatch(/^Simulation .*1 answer$/m)
    expect(failed.out.split("\n")[0]).toMatch(/failed.*gitignore/i)
})

test("simulation and audit separate a handler frame from the physical replay line", async () => {
    const { invoke, path } = setup()
    writeFileSync(
        path("bot.js"),
        'import { execute } from "./handler.js"\nexport const bot = { commands: { prefix: "!", commands: { ping: { execute } } } }',
    )
    writeFileSync(path("handler.js"), 'export function execute() {\n  throw new Error("broken ping")\n}')
    writeFileSync(path("ping.txt"), "!ping\n")
    for (const command of ["simulate", "audit"]) {
        const args = [command, "--script", "ping.txt", ...(command === "simulate" ? ["--strict"] : [])]
        const plain = await invoke(args)
        expect(plain.code).toBe(1)
        expect(plain.out).not.toContain(path(""))
        expect(plain.out).toContain("handler.js:2")
        // A replay shows the line itself, an audit names it
        expect(plain.out).toMatch(command === "simulate" ? /^ +1 +!ping$/m : /ping\.txt:1/)
        const json = await invoke([...args, "--json"])
        expect(json.out).not.toContain(path(""))
        const data = JSON.parse(json.out)
        expect(data.simulation ?? data).toMatchObject({
            script: "ping.txt",
            failures: [{ line: 1, source: "handler.js:2" }],
        })
    }
})

test("a project reached through a link still names the line of its handler", async () => {
    const { path } = setup()
    writeFileSync(
        path("bot.js"),
        'import { execute } from "./handler.js"\nexport const bot = { commands: { prefix: "!", commands: { ping: { execute } } } }',
    )
    writeFileSync(path("handler.js"), 'export function execute() {\n  throw new Error("broken ping")\n}')
    writeFileSync(path("ping.txt"), "!ping\n")
    const link = join(temp(), "linked")
    // Windows makes a junction without special rights
    symlinkSync(path(""), link, "junction")
    const streams = captureCliStreams()
    const code = await runCli(["simulate", "--script", "ping.txt", "--strict"], {
        ...streams,
        project: link,
        packageRoot: sdkRoot,
        env: {},
    })
    expect(code).toBe(1)
    expect(streams.stdout()).toContain("handler.js:2")
    expect(streams.stdout()).not.toContain(path(""))
})

test("simulator replies mask URL credentials on screen and in the replay report", async () => {
    const { invoke, path } = setup()
    writeFileSync(
        path("bot.js"),
        'export const bot = { commands: { prefix: "!", commands: { ping: { execute: ({reply}) => reply("git+https://label:SYNTHETIC_ABC@example.invalid/mock/sdk.git") } } } }',
    )
    writeFileSync(path("ping.txt"), "!ping\n")
    for (const flags of [[], ["--json"]]) {
        const result = await invoke(["simulate", "--script", "ping.txt", ...flags])
        expect(result.out).toContain("example.invalid")
        expect(result.out + result.err).not.toContain("SYNTHETIC_ABC")
    }
})

test("audit checks delivered reply expectations and identifies injected rejections", async () => {
    const { invoke, path } = setup()
    writeFileSync(
        path("bot.js"),
        'export const bot={commands:{prefix:"!",commands:{ping:{execute:({reply})=>reply("Pong!")}}}}',
    )
    const args = ["audit", "--script", "expected.sim"]
    for (const [text, code] of [
        ["Pong!", 0],
        ["Other", 1],
    ] as const) {
        writeFileSync(path("expected.sim"), `!ping\n:expect reply "${text}"\n`)
        const result = await invoke([...args, "--json"])
        expect(result.code).toBe(code)
        expect(JSON.parse(result.out).simulation.steps[1].expectation.passed).toBe(code === 0)
    }
    writeFileSync(path("expected.sim"), ':fault 403\n!ping\n:expect reply "Pong!"\n')
    const failed = await invoke(args)
    expect(failed.code).toBe(1)
    expect(failed.out.split("\n")[0]).toContain("simulation")
    expect(failed.out).toContain("1 refused on purpose")
    expect(failed.out).toContain("expected.sim:3")
})
