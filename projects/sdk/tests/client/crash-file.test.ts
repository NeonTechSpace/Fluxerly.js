import { spawn } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { describe, expect, test } from "vitest"
import { runDoctor } from "../../src/internal/doctor-command.js"
import { runTriage } from "../../src/internal/triage-command.js"
import type { LogRecord } from "../../src/logging.js"
import { requireBuiltSdk } from "../support/built-sdk.js"
import { captureCliStreams, sdkRoot, useTempDirs } from "../support/cli-harness.js"
import { startInstance } from "../support/instance.js"

requireBuiltSdk()

const temporaryDir = useTempDirs("fluxerly-crash-file-")
const token = "1517224576309133568.crash-file-secret"
const dist = (file: string) => JSON.stringify(pathToFileURL(join(sdkRoot, "dist", file)).href)

/** A bot in a project folder of its own, run by the built SDK outside the test runner */
async function project(source: string, extra: Readonly<Record<string, string>> = {}) {
    const folder = temporaryDir()
    writeFileSync(join(folder, "package.json"), JSON.stringify({ type: "module" }))
    writeFileSync(
        join(folder, "bot.js"),
        `import * as Effect from ${JSON.stringify(import.meta.resolve("effect/Effect"))}
import * as sdk from ${dist("index.js")}
import * as native from ${dist("effect.js")}
const options = { token: ${JSON.stringify(token)}, instance: { url: process.env.INSTANCE, allowInsecure: true } }
const connected = (client, run) => client.observeState((state) => { if (state === "Connected") setTimeout(run, 50) })
const block = (ms) => { for (const end = performance.now() + ms; performance.now() < end; ); }
${source}`,
    )
    const instance = await startInstance()
    const { NODE_ENV: _, VITEST: __, NODE_OPTIONS: ___, ...env } = process.env
    const child = spawn(process.execPath, ["bot.js"], {
        cwd: folder,
        env: { ...env, INSTANCE: instance.instance, DATABASE_PASSWORD: "correct-horse-battery", ...extra },
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 30_000,
        killSignal: "SIGKILL",
    })
    let output = ""
    const seen: (() => void)[] = []
    for (const stream of [child.stdout, child.stderr])
        stream.setEncoding("utf8").on("data", (text: string) => {
            output += text
            for (const check of seen) check()
        })
    const exit = new Promise<number | null>((resolve) => child.once("close", resolve))
    return {
        folder,
        gateway: instance.gateway,
        exit: () => exit,
        stop: () => child.kill("SIGKILL"),
        output: () => output,
        prints: (text: string) =>
            new Promise<void>((resolve, reject) => {
                const check = () => output.includes(text) && resolve()
                seen.push(check)
                void exit.then(() => reject(new Error(`The bot ended before it printed ${text}:\n${output}`)))
                check()
            }),
        records: () =>
            output
                .split("\n")
                .filter((line) => line.startsWith('{"time"'))
                .map((line) => JSON.parse(line) as LogRecord),
        crashes: () => {
            const crashes = join(folder, ".fluxerly", "crashes")
            return existsSync(crashes) ? readdirSync(crashes).sort() : []
        },
        crash: (name: string) => readFileSync(join(folder, ".fluxerly", "crashes", name), "utf8"),
    }
}

const throwLater = `connected(client, () => { throw new TypeError("password=hunter22 " + process.env.DATABASE_PASSWORD + options.token) })`

describe("a crash leaves a file", () => {
    test("with the masked error and the log before it, and the process ends as it would without the SDK", async () => {
        const source = `const logging = process.env.PLAIN ? { crashFile: false } : {}
await sdk.runBot({ ...options, logging, setup: (client) => { ${throwLater} } })`
        const [bot, plain] = await Promise.all([project(source), project(source, { PLAIN: "1" })])
        const crashes = join(bot.folder, ".fluxerly", "crashes")
        mkdirSync(crashes, { recursive: true })
        const old = [1, 2, 3, 4, 5, 6].map((day) => `2026-01-0${day}T00-00-00-000Z-1.log`)
        for (const name of [...old, "notes.txt"]) writeFileSync(join(crashes, name), "")

        expect(await bot.exit()).toBe(1)
        expect(await plain.exit()).toBe(1)
        const byNode = ({ folder, output }: typeof bot) =>
            output()
                .split("\n")
                .filter((line) => !line.startsWith('{"time"'))
                .join("\n")
                .replaceAll(folder, "")
        expect(byNode(bot)).toContain("TypeError: password=hunter22")
        expect(byNode(bot)).toBe(byNode(plain))
        const names = bot.crashes()
        const newest = names.at(-2)!
        expect(names).toEqual([...old.slice(2), newest, "notes.txt"])
        expect(bot.records().at(-1)).toMatchObject({
            code: "lifecycle.crashSaved",
            level: "warn",
            fields: { file: join(".fluxerly", "crashes", newest) },
        })
        const text = bot.crash(newest)
        expect(text.indexOf("[lifecycle.connected]")).toBeGreaterThan(-1)
        expect(text.indexOf("[lifecycle.crashed]")).toBeGreaterThan(text.indexOf("[lifecycle.connected]"))
        expect(text).toMatch(/TypeError: password=\[redacted\] .*\n +at .*bot\.js:/)
        for (const secret of ["hunter22", "correct-horse-battery", "crash-file-secret"])
            expect(text).not.toContain(secret)
        expect(readFileSync(join(bot.folder, ".fluxerly", ".gitignore"), "utf8")).toBe("*\n")
        if (process.platform !== "win32") expect(statSync(join(crashes, newest)).mode & 0o777).toBe(0o600)

        // The file names its own bot line, so triage and doctor need no path to it
        const read = captureCliStreams()
        const environment = { ...read, project: bot.folder, packageRoot: sdkRoot, env: {} }
        expect(await runTriage(["--log-only"], environment)).toBe(0)
        expect(read.stdout()).toMatch(
            /^.*The bot crashed (?:just now|1 minute ago)\n\nTypeError: password=\[redacted\]/,
        )
        expect(read.stdout()).toMatch(/\nat [\w.]+ \(bot\.js:\d+:\d+\)\n/)
        const brief = captureCliStreams()
        expect(await runTriage(["--json"], { ...environment, ...brief })).toBe(0)
        const report = JSON.parse(brief.stdout())
        expect(report.evidence).toMatchObject({ failure: expect.stringContaining("TypeError: password=[redacted]") })
        expect(report.log.source).toContain(newest)
        const doctor = captureCliStreams()
        runDoctor([], { ...environment, ...doctor })
        expect(doctor.stdout()).toMatch(/The bot crashed .* triage --log-only to see why/)
    })

    test("when runBot fails in either API, a rejection is unhandled, or a client asked for it", async () => {
        const fails = (api: string) =>
            `${api}.runBot({ ...options, setup: () => { throw new TypeError("setup broke") } })`
        const bots = await Promise.all([
            project(`await ${fails("sdk")}`),
            project(`await Effect.runPromiseExit(${fails("native")})`),
            project(
                `await sdk.runBot({ ...options, setup: () => { void Promise.reject(new TypeError("setup broke")) } })`,
            ),
            project(
                `const client = sdk.createClient({ ...options, logging: { crashFile: true, level: "silent" } })
await client.connect()
throw new TypeError("setup broke")`,
            ),
        ])
        for (const bot of bots) {
            expect(await bot.exit()).toBe(1)
            expect(bot.crashes()).toHaveLength(1)
            expect(bot.crash(bot.crashes()[0]!)).toMatch(/\[lifecycle\.crashed\][^]*TypeError: setup broke/)
        }
        // A silent level hides the records from the terminal and keeps them for the file
        expect(bots[3].output()).not.toContain('{"time"')
        expect(bots[3].crash(bots[3].crashes()[0]!)).toContain("[lifecycle.connected]")
    })

    test("and an error the application handled hides neither the crash after it nor a secret or an end cut off", async () => {
        // The message is longer than the file keeps and full of secrets, so every cut before masking would split one
        const long = `"xxx" + process.env.DATABASE_PASSWORD.repeat(6_000)`
        const bot = await project(
            `process.on("uncaughtException", () => {})
await sdk.runBot({ ...options, setup: async () => {
    setTimeout(() => { throw new TypeError("handled", { cause: new Error("key\\n" + process.env.PRIVATE_KEY) }) }, 0)
    await new Promise((resolve) => setTimeout(resolve, 50))
    throw new TypeError(${long})
} })`,
            { PRIVATE_KEY: "-----BEGIN KEY-----\nsecret-line-one\nsecret-line-two" },
        )
        const crashes = join(bot.folder, ".fluxerly", "crashes")
        mkdirSync(crashes, { recursive: true })
        // Names from the future neither hide nor push out a real crash
        for (const year of [5, 6, 7, 8, 9]) writeFileSync(join(crashes, `909${year}-01-01T00-00-00-000Z-1.log`), "")
        expect(await bot.exit()).toBe(1)
        const files = bot
            .crashes()
            .filter((name) => !name.startsWith("9"))
            .map(bot.crash)
        expect(files).toHaveLength(2)
        expect(files[0]).toMatch(/origin=uncaughtException[^]*TypeError: handled[^]*Caused by: Error: key/)
        expect(files[0]).not.toMatch(/-----BEGIN|line-one|line-two/)
        expect(files[1]).toMatch(/origin=runBot[^]*TypeError: xxx/)
        expect(files[1]).not.toMatch(/correct|battery/)
        const brief = captureCliStreams()
        const environment = { ...brief, project: bot.folder, packageRoot: sdkRoot, env: {} }
        expect(await runTriage(["--json"], environment)).toBe(0)
        expect(JSON.parse(brief.stdout()).evidence.failure).toMatch(/TypeError: xxx/)

        // A person's sentence about a crash is none
        writeFileSync(
            join(bot.folder, "chat.log"),
            "Look for [lifecycle.crashed] in the file\nTypeError: from a chat\n2026-12-31 10:00:00.000 INFO  lifecycle  [lifecycle.crashed] A chat bot answered\nTypeError: from another chat\n",
        )
        const prose = captureCliStreams()
        expect(await runTriage(["--log", "chat.log", "--log-only"], { ...environment, ...prose })).toBe(0)
        expect(prose.stdout()).not.toContain("The bot crashed")
    })

    test.skipIf(process.platform === "win32")("but never through a link out of the project", async () => {
        const outside = temporaryDir()
        const bot = await project(`await new Promise((resolve) => setTimeout(resolve, 300))
await sdk.runBot({ ...options, setup: () => { throw new TypeError("setup broke") } })`)
        symlinkSync(outside, join(bot.folder, ".fluxerly"))
        expect(await bot.exit()).toBe(1)
        expect(readdirSync(outside)).toEqual([])
        mkdirSync(join(outside, "crashes"))
        writeFileSync(join(outside, "crashes", "2026-01-01T00-00-00-000Z-1.log"), "")
        const read = captureCliStreams()
        const environment = { ...read, project: bot.folder, packageRoot: sdkRoot, env: {} }
        expect(await runTriage(["--log-only"], environment)).toBe(1)
        expect(read.stderr()).toContain("No crash file")
    })

    test("except when it is off, the caller reports failures, or nothing crashed", async () => {
        const bots = await Promise.all([
            project(
                `await sdk.runBot({ ...options, logging: { crashFile: false }, setup: (client) => { ${throwLater} } })`,
            ),
            project(`await sdk.runBot({ ...options, reportFailure: false, setup: (client) => { ${throwLater} } })`),
            project(`const client = sdk.createClient(options)
await client.connect()
${throwLater}
`),
            project(`const stop = new AbortController()
await sdk.runBot({ ...options, signal: stop.signal, setup: () => { setTimeout(() => stop.abort(), 100) } })`),
            // Vitest, Jest and node --test break bots on purpose
            project(`await sdk.runBot({ ...options, setup: () => { throw new TypeError("setup broke") } })`, {
                NODE_ENV: "test",
            }),
            // Without a token no client exists, and the terminal already says everything
            project(`await sdk.runBot({ ...options, token: "" })`),
        ])
        expect(await Promise.all(bots.map((bot) => bot.exit()))).toEqual([1, 1, 1, 0, 1, 1])
        for (const bot of bots) expect(existsSync(join(bot.folder, ".fluxerly"))).toBe(false)
    })
})

test("a frozen process says so, and the connection it loses names the freeze", async () => {
    const bot = await project(`await sdk.runBot({
    ...options,
    setup: (client) => { connected(client, () => { console.log("frozen"); block(2_800) }) },
})`)
    await bot.prints("frozen")
    bot.gateway.closeCurrent(4000)
    await bot.prints("lifecycle.connectionLost")
    await bot.prints("lifecycle.eventLoopBlocked")
    bot.stop()
    await bot.exit()
    const records = bot.records()
    const blocked = records.find((record) => record.code === "lifecycle.eventLoopBlocked")!
    expect(blocked).toMatchObject({ level: "warn", hint: expect.any(String) })
    expect(blocked.fields!.cpuMs).toBeGreaterThan(500)
    expect(blocked.durationMs).toBeGreaterThan(2_000)
    expect(blocked.durationMs).toBeLessThan(6_000)
    expect(records.find((record) => record.code === "lifecycle.connectionLost")!.fields).toMatchObject({
        blockedMs: blocked.durationMs,
    })
})
