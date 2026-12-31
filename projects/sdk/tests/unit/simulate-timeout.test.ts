import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { afterAll, describe, expect, test } from "vitest"
import { runAudit } from "../../src/internal/audit-command.js"
import { runSimulateCommand } from "../../src/internal/simulate-command.js"
import type { SimulationReport } from "../../src/internal/simulate-report.js"
import { captureCliStreams, sdkRoot } from "../support/cli-harness.js"

// The tests mostly wait for a limit, so they run side by side and their folders stay until all of them are done
const root = mkdtempSync(join(tmpdir(), "fluxerly-simulate-timeout-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const temporaryDir = () => mkdtempSync(join(root, "bot-"))
const entry = (name: string) => JSON.stringify(pathToFileURL(join(sdkRoot, "src", name)).href)

/** The same bot in both APIs. Only the hang and stuck work never ends */
const bots = {
    default: `import { setTimeout as sleep } from "node:timers/promises"
import { defineBot } from ${entry("index.ts")}
export const bot = defineBot({
    setup: (client) => {
        client.schedule(() => sleep(60), { intervalMs: 1_800_000 })
        client.schedule(() => new Promise(() => {}), { delayMs: 30 * 3_600_000 })
    },
    events: { messageReactionAdd: () => new Promise(() => {}) },
    commands: { prefix: "!", commands: {
        ping: { execute: ({ reply }) => reply("Pong!") },
        slow: { execute: async ({ reply }) => { await sleep(300); return reply("Slow!") } },
        hang: { execute: async ({ reply }) => { await reply("Working"); await new Promise(() => {}) } },
    } },
})`,
    effect: `import { setTimeout as sleep } from "node:timers/promises"
import * as Effect from "effect/Effect"
import { defineBot } from ${entry("effect.ts")}
export const bot = defineBot({
    setup: (client) => Effect.gen(function* () {
        yield* client.schedule(Effect.promise(() => sleep(60)), { intervalMs: 1_800_000 })
        yield* client.schedule(Effect.never, { delayMs: 30 * 3_600_000 })
    }),
    events: { messageReactionAdd: () => Effect.never },
    commands: { prefix: "!", commands: {
        ping: { execute: ({ reply }) => reply("Pong!") },
        slow: { execute: ({ reply }) => Effect.promise(() => sleep(300)).pipe(Effect.andThen(reply("Slow!"))) },
        hang: { execute: ({ reply }) => reply("Working").pipe(Effect.andThen(Effect.never)) },
    } },
})`,
}
const modes = ["default", "effect"] as const

async function simulate(bot: string, script: string, ...args: string[]) {
    const dir = temporaryDir()
    writeFileSync(join(dir, "bot.ts"), bot)
    writeFileSync(join(dir, "session.sim"), script)
    const streams = captureCliStreams()
    const code = await runSimulateCommand(["--script", "session.sim", ...args], {
        ...streams,
        project: dir,
        env: {},
        platform: "linux",
    })
    return { dir, code, stdout: streams.stdout(), stderr: streams.stderr() }
}

type Report = ReturnType<SimulationReport["result"]>

async function report(bot: string, script: string, ...args: string[]) {
    const run = await simulate(bot, script, "--json", ...args)
    return { ...run, report: JSON.parse(run.stdout) as Report }
}

describe.concurrent("fluxerly simulate --script step limit", () => {
    test.each(modes)(
        "a command that never ends fails the %s run at its line and names what still ran",
        async (mode) => {
            const script = "# Physical lines count\n!ping\n!hang\n!ping\n"
            for (const strict of [[], ["--strict"]]) {
                const run = await simulate(
                    bots[mode],
                    script,
                    "--timeout",
                    "1s",
                    "--export",
                    "session.test.ts",
                    ...strict,
                )
                expect(run.code).toBe(1)
                expect(run.stderr).toMatch(/session\.sim:3: .*\b1s\b.*\bhang\b/m)
                // Only the first of the two pings ran, and the reply sent before the hang is still shown
                expect(run.stdout.match(/Pong!/g)).toHaveLength(1)
                expect(run.stdout).toContain("Working")
                expect(existsSync(join(run.dir, "session.test.ts"))).toBe(false)
            }
            const { code, report: result } = await report(bots[mode], script, "--timeout=1000")
            expect(code).toBe(1)
            expect(result.ok).toBe(false)
            // The abandoned step ends when the bot stops, which is not another error
            expect(result.errors).toEqual([
                { line: 3, message: expect.stringContaining("hang"), hint: expect.stringContaining("--timeout") },
            ])
            expect(result.steps).toHaveLength(2)
            expect(result.steps[0]).not.toHaveProperty("stuck")
            expect(result.steps[1]).toMatchObject({
                line: 3,
                attempts: 1,
                delivered: [{ content: "Working" }],
                stuck: {
                    limitMs: 1_000,
                    handlers: [{ event: "messageCreate", command: "hang" }],
                    waitingEvents: 0,
                    scheduledTasks: 0,
                    requests: [],
                },
            })
        },
    )

    test.each(modes)("a stuck event handler and a stuck scheduled task are named in %s mode", async (mode) => {
        const handler = await report(bots[mode], "!ping\n:react last 👍\n", "--timeout", "1s")
        expect(handler.report.steps.at(-1)?.stuck?.handlers).toEqual([{ event: "messageReactionAdd" }])
        const task = await report(bots[mode], ":clock +24h\n:clock +10h\n", "--timeout", "1s")
        expect(task.code).toBe(1)
        expect(task.report.errors).toEqual([expect.objectContaining({ line: 2 })])
        expect(task.report.steps.at(-1)?.stuck).toMatchObject({ scheduledTasks: 1, handlers: [] })
    })

    // The task takes 60 ms of real time, so its 48 runs take longer than the limit of the step they share
    test.each(modes)("slow work and skipped time do not count as stuck in %s mode", async (mode) => {
        const { code, report: result } = await report(bots[mode], "!slow\n:clock +24h\n", "--strict", "--timeout", "2s")
        expect(result.errors).toEqual([])
        expect(code).toBe(0)
        expect(result.steps[0]?.delivered).toEqual([expect.objectContaining({ content: "Slow!" })])
    })

    test("a request that never gets its response is named without counting as delivered", async () => {
        const bot = `${bots.default}
export const configureSimulate = () => ({
    rest: (rest) => void rest.respond("POST /channels/:id/messages", () => new Promise(() => {})),
})`
        const { report: result } = await report(bot, "!ping\n", "--timeout", "500ms")
        expect(result.steps[0]).toMatchObject({
            attempts: 1,
            delivered: [],
            stuck: { requests: [{ method: "POST", path: expect.stringMatching(/^\/channels\/\d+\/messages$/) }] },
        })
        // Stopping the bot cancels the write, whose result stays unknown
        expect(result.summary.unconfirmedWrites).toBe(1)
    })

    // A step limit shorter than the time to load a bot leaves its start and its stop their own minimum
    test.each([
        ["setup", 500, "500ms", 0],
        ["teardown", 5_000, "5s", 1],
    ] as const)("a %s that never ends also ends the run", async (hook, minimumStartStopMs, shown, steps) => {
        const dir = temporaryDir()
        writeFileSync(
            join(dir, "bot.ts"),
            `import { defineBot } from ${entry("index.ts")}
export const bot = defineBot({ ${hook}: () => new Promise(() => {}) })`,
        )
        writeFileSync(join(dir, "session.sim"), "hello\n")
        const streams = captureCliStreams()
        const environment = { ...streams, project: dir, env: {}, minimumStartStopMs }
        const args = ["--script", "session.sim", "--json", "--timeout", "400ms"]
        expect(await runSimulateCommand(args, environment)).toBe(1)
        const result = JSON.parse(streams.stdout()) as Report
        expect(result.steps).toHaveLength(steps)
        expect(result.errors).toEqual([
            { line: null, message: expect.stringContaining(shown), hint: expect.any(String) },
        ])
    })

    test("piped commands with --json have the limit, and a reload that never ends is reported", async () => {
        const dir = temporaryDir()
        writeFileSync(
            join(dir, "bot.ts"),
            `import { defineBot } from ${entry("index.ts")}
let starts = 0
export const bot = defineBot({ setup: () => (++starts > 1 ? new Promise(() => {}) : undefined) })`,
        )
        const streams = captureCliStreams()
        streams.input.end("hello\n:reset\nhello\n")
        const environment = { ...streams, project: dir, env: {}, platform: "linux" as const }
        expect(await runSimulateCommand(["--json", "--timeout", "500ms"], environment)).toBe(1)
        const result = JSON.parse(streams.stdout()) as Report
        expect(result.errors).toEqual([expect.objectContaining({ line: 2 })])
        expect(result.steps).toHaveLength(2)
    })

    test("rejects a limit outside its range, given twice or for a session at the prompt", async () => {
        const invoke = async (args: string[]) => {
            const streams = captureCliStreams()
            const code = await runSimulateCommand(args, { ...streams, project: temporaryDir(), env: {} })
            return { code, printed: streams.stdout() + streams.stderr() }
        }
        for (const value of ["0", "49ms", "61m", "-5s", "soon", "", "1h"]) {
            const rejected = await invoke(["--script", "session.sim", `--timeout=${value}`])
            expect(rejected.code, value).toBe("usage")
            expect(rejected.printed, value).toContain("--timeout")
            expect(rejected.printed, value).not.toContain("Unknown option")
        }
        for (const args of [["--timeout"], ["--timeout", "5s"], ["--json", "--timeout", "5s", "--timeout", "6s"]])
            expect((await invoke(args)).printed, args.join(" ")).toContain("--timeout")
    })

    test("audit --script passes the limit on and reports the stuck step", async () => {
        const dir = temporaryDir()
        writeFileSync(join(dir, "bot.ts"), bots.default)
        writeFileSync(join(dir, "session.sim"), "!hang\n")
        const audit = async (args: string[]) => {
            const streams = captureCliStreams()
            const code = await runAudit(args, { ...streams, project: dir, packageRoot: sdkRoot, env: {} })
            return { code, stdout: streams.stdout() }
        }
        const json = await audit(["--script", "session.sim", "--timeout", "500ms", "--json"])
        expect(json.code).toBe(1)
        const { simulation } = JSON.parse(json.stdout) as { simulation: Report }
        expect(simulation.steps[0]?.stuck).toMatchObject({ limitMs: 500, handlers: [{ command: "hang" }] })
        expect((await audit(["--script", "session.sim", "--timeout", "500ms"])).stdout).toMatch(
            /session\.sim:1 .*\bhang\b/m,
        )
        expect((await audit(["--timeout", "5s"])).code).toBe("usage")
    })
})
