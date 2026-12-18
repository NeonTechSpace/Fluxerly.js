import { linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"
import { runDevCommand, type DevServerInfo } from "../../src/internal/dev-command.js"
import { createBotReloader, runSimulateCommand } from "../../src/internal/simulate-command.js"
import { captureCliStreams, useTempDirs } from "../support/cli-harness.js"
import { fixtureHost } from "../support/loopback.js"

const temporaryDir = useTempDirs("fluxerly-simulate-files-")
const botSource = `export const bot = {
    commands: { prefix: "!", commands: { ping: { execute: ({ reply }) => reply("still running") } } }
}`

test.each(["bot.mjs", "session.sim", "existing.test.mjs", "symlink.mjs", "hard-link.mjs"])(
    "--export leaves %s intact and reports the collision",
    async (target) => {
        const project = temporaryDir()
        const bot = join(project, "bot.mjs")
        const script = join(project, "session.sim")
        const existing = join(project, "existing.test.mjs")
        writeFileSync(bot, botSource)
        writeFileSync(script, "!ping")
        writeFileSync(existing, "previous export")
        symlinkSync(bot, join(project, "symlink.mjs"))
        linkSync(script, join(project, "hard-link.mjs"))
        const streams = captureCliStreams()
        const code = await runSimulateCommand(["--script", "session.sim", "--json", "--export", target], {
            ...streams,
            project,
        })
        expect(code).toBe(1)
        expect(JSON.parse(streams.stdout())).toMatchObject({
            ok: false,
            errors: [{ line: null, message: expect.stringContaining(target) }],
        })
        expect(readFileSync(bot, "utf8")).toBe(botSource)
        expect(readFileSync(script, "utf8")).toBe("!ping")
        expect(readFileSync(existing, "utf8")).toBe("previous export")
    },
)

test(":export protects the bot, allows another filename and still prints to stdout", async () => {
    const project = temporaryDir()
    const entry = join(project, "bot.mjs")
    writeFileSync(entry, botSource)
    const streams = captureCliStreams()
    streams.input.end(":export ./bot.mjs\n!ping\n:export\n:export next.test.mjs\n")
    expect(await runSimulateCommand([], { ...streams, project })).toBe(0)
    expect(readFileSync(entry, "utf8")).toBe(botSource)
    expect(streams.stderr()).toContain(entry)
    const source = readFileSync(join(project, "next.test.mjs"), "utf8")
    expect(source).toContain("still running")
    expect(streams.stdout()).toContain(source)
})

// Vitest delegates this entry to Node so the tests exercise Node's ESM resolver, including lazy imports.
const nativeEntry = "node_modules/bot.mjs"

function writeBotWithHelper(project: string) {
    mkdirSync(join(project, "node_modules"))
    // A package self-reference lives outside node_modules but must still share a single instance.
    writeFileSync(
        join(project, "package.json"),
        JSON.stringify({ name: "version-counter", type: "module", exports: "./counter.mjs" }),
    )
    writeFileSync(join(project, "counter.mjs"), "export const counter = { value: 0 }")
    writeFileSync(
        join(project, "commands.mjs"),
        `export { version } from "./version.ts"
        export { counter } from "version-counter"`,
    )
    writeFileSync(
        join(project, nativeEntry),
        `import { version, counter } from "../commands.mjs"
        const label = version + "-" + (++counter.value)
        export const bot = {
            commands: { prefix: "!", commands: { version: { execute: ({ reply }) => reply(label) } } }
        }`,
    )
    const changeVersion = (version: string) =>
        writeFileSync(join(project, "version.ts"), `export const version: string = "${version}"`)
    changeVersion("first")
    return changeVersion
}

test.each(["default", "effect"])("%s reloads edited helpers while retaining package identity", async (mode) => {
    const project = temporaryDir()
    const changeVersion = writeBotWithHelper(project)
    const streams = captureCliStreams()
    streams.output.on("data", (chunk: Buffer) => {
        if (chunk.includes("first-1")) changeVersion("second")
        if (chunk.includes("second-2")) changeVersion("third")
    })
    streams.input.end("!version\n:reload\n!version\n:reload fresh\n!version\n")
    const result = await runSimulateCommand([nativeEntry, "--mode", mode, "--strict"], { ...streams, project })
    expect(result, streams.stderr()).toBe(0)
    expect(streams.stdout()).toMatch(/first-1[\s\S]*second-2[\s\S]*third-3/)
})

test.each(["default", "effect"])("%s dev keeps the working bot after a bad helper edit and recovers", async (mode) => {
    const project = temporaryDir()
    const changeVersion = writeBotWithHelper(project)
    const streams = captureCliStreams()
    const ready = Promise.withResolvers<DevServerInfo>()
    const running = runDevCommand([nativeEntry, "--mode", mode, "--port", "0", "--no-open"], {
        ...streams,
        project,
        host: await fixtureHost(),
        onReady: ready.resolve,
    })
    const server = await Promise.race([ready.promise, running])
    if (typeof server !== "object") throw new Error(streams.stderr())
    const versions = async () => {
        const response = await fetch(`${server.url}/api/say`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-fluxerly-dev-token": server.token },
            body: JSON.stringify({ content: "!version" }),
        })
        const { state } = (await response.json()) as { state: { messages: { kind: string; content: string }[] } }
        return state.messages.filter((message) => message.kind === "bot").map((message) => message.content)
    }
    try {
        writeFileSync(join(project, "version.ts"), "export const version =")
        expect((await server.reload()).ok).toBe(false)
        expect(await versions()).toEqual(["first-1"])
        changeVersion("second")
        expect((await server.reload()).ok).toBe(true)
        expect(await versions()).toEqual(["first-1", "second-2"])
        changeVersion("third")
        expect((await server.reload(true)).ok).toBe(true)
        expect(await versions()).toEqual(["third-3"])
    } finally {
        await server.close()
        await running
    }
})

test("the reload hook covers lazy imports only for the lifetime of the session", async () => {
    const project = temporaryDir()
    mkdirSync(join(project, "node_modules"))
    const entry = join(project, nativeEntry)
    const helper = join(project, "version.mjs")
    writeFileSync(entry, 'export const bot = {}\nexport const read = () => import("../version.mjs")')
    writeFileSync(helper, 'export const version = "during"')
    let read: () => Promise<{ version: string }>
    {
        using reloader = createBotReloader(entry)
        const loaded = await reloader.reload()
        if ("error" in loaded) throw new Error(loaded.error)
        read = loaded.module.read as typeof read
        expect((await read()).version).toBe("during")
    }
    writeFileSync(helper, 'export const version = "after"')
    expect((await read()).version).toBe("after")
})
