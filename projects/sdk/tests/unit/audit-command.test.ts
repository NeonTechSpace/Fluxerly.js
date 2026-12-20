import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs"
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
