import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { expect, onTestFinished, test } from "vitest"
import { runSimulateCommand } from "../../src/internal/simulate-command.js"
import { writeStarterProject } from "../../src/internal/starter-project.js"
import { captureCliStreams, sdkRoot, useTempDirs } from "../support/cli-harness.js"

const temporaryDir = useTempDirs("fluxerly-simulate-delivery-")
const seededChannel = 'export const simulateWorld = { channels: [{ id: "20", name: "test" }] }'

for (const mode of ["default", "effect"] as const) {
    const project = () => {
        const dir = temporaryDir()
        if (mode === "effect") {
            mkdirSync(join(dir, "node_modules"))
            symlinkSync(join(sdkRoot, "node_modules/effect"), join(dir, "node_modules/effect"), "dir")
        }
        return dir
    }

    async function simulate(dir: string, commands: string, expectedCode = 0) {
        const streams = captureCliStreams()
        streams.input.end(commands)
        const listeners = process.listenerCount("SIGINT")
        onTestFinished(() => {
            if (process.listenerCount("SIGINT") > listeners) process.emit("SIGINT")
        })
        const code = await runSimulateCommand(["--mode", mode, "--strict", "--json"], {
            ...streams,
            project: dir,
            env: {},
        })
        expect(code, streams.stdout()).toBe(expectedCode)
        expect(process.listenerCount("SIGINT")).toBe(listeners)
        return JSON.parse(streams.stdout())
    }

    test(`${mode} counts a delivered message even when its handler deletes it immediately`, async () => {
        const dir = project()
        writeFileSync(
            join(dir, "bot.ts"),
            mode === "default"
                ? `${seededChannel}
export const bot = {events: {guildMemberAdd: async ({client}) => {
                    const sent = await client.messages.send("20", "brief")
                    if (sent.isErr()) return sent
                    return client.messages.delete(sent.value)
                }}}`
                : `import { Effect } from "effect"
                ${seededChannel}
                export const bot = {events: {guildMemberAdd: ({client}) => Effect.gen(function* () {
                    const sent = yield* client.messages.send("20", "brief")
                    yield* client.messages.delete(sent)
                })}}`,
        )
        const report = await simulate(dir, ":fault 403\n:emit GUILD_MEMBER_ADD\n:emit GUILD_MEMBER_ADD\n")
        expect(report.summary).toMatchObject({ attempts: 2, delivered: 1, expectedFailures: 1 })
        expect(report.steps[1].delivered).toEqual([])
        expect(report.steps[2]).toMatchObject({
            requests: [
                { method: "POST", status: 200 },
                { method: "DELETE", status: 204 },
            ],
            delivered: [{ id: expect.any(String), channelId: "20", content: "brief" }],
        })
    })

    test(`${mode} Welcome starter retries an emitted join once after a 429 and handles the next join`, async () => {
        const dir = project()
        writeStarterProject(dir, sdkRoot, mode === "effect" ? "effect" : "ts", { example: "welcome" })
        const entry = join(dir, "bot.ts")
        const source = pathToFileURL(join(sdkRoot, mode === "effect" ? "src/effect.ts" : "src/index.ts")).href
        writeFileSync(
            entry,
            readFileSync(entry, "utf8").replace(/"@neontechspace\/fluxerly(?:\/effect)?"/, JSON.stringify(source)),
        )
        const report = await simulate(dir, ":fault 429\n:emit GUILD_MEMBER_ADD\n:emit GUILD_MEMBER_ADD\n")
        expect(report.summary).toMatchObject({ attempts: 3, delivered: 2, injectedFaults: 1, unexpectedFailures: 0 })
        expect(report.steps[1]).toMatchObject({
            requests: [
                { status: 429, attempt: 1 },
                { status: 200, attempt: 2 },
            ],
            delivered: [{ content: expect.stringMatching(/<@\d+>/) }],
        })
        expect(report.steps[2].requests).toMatchObject([{ status: 200, attempt: 1 }])
    })

    test(`${mode} interrupt during an emitted send cancels the retry and remaining input`, async () => {
        const dir = project()
        writeFileSync(
            join(dir, "bot.ts"),
            `${seededChannel}
export const bot = {
                observe(event) { if (event.type === "rateLimit") process.emit("SIGINT") },
                events: {guildMemberAdd: ({client}) => client.messages.send("20", "join")},
            }`,
        )
        const report = await simulate(dir, ":fault 429\n:emit GUILD_MEMBER_ADD\n:emit GUILD_MEMBER_ADD\n", 1)
        expect(report.steps).toHaveLength(2)
        expect(report.steps[1].requests).toMatchObject([{ status: 429, attempt: 1 }])
        expect(report.summary).toMatchObject({ delivered: 0, errors: 1 })
    })
}
