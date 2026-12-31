import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, isAbsolute, join, relative } from "node:path"
import { pathToFileURL } from "node:url"
import { describe, expect, onTestFinished, test, vi } from "vitest"
import { writeStarterProject } from "../../src/internal/starter-project.js"
import { bootSessionBot, runSimulateCommand } from "../../src/internal/simulate-command.js"
import { generateSimulateTest, relativeBotImportPath } from "../../src/internal/simulate-export.js"
import { builtSdkProblem } from "../support/built-sdk.js"
import { captureCliStreams, runExportedTest, sdkRoot, useTempDirs } from "../support/cli-harness.js"

const temporaryDir = useTempDirs("fluxerly-simulate-test-")
const seededChannel = 'export const simulateWorld = { channels: [{ id: "20", name: "test" }] }'

const defaultEntryHref = pathToFileURL(join(sdkRoot, "src/index.ts")).href
const effectEntryHref = pathToFileURL(join(sdkRoot, "src/effect.ts")).href
const defaultTestingHref = pathToFileURL(join(sdkRoot, "src/testing.ts")).href
const effectTestingHref = pathToFileURL(join(sdkRoot, "src/effect-testing.ts")).href
const defaultDistEntryHref = pathToFileURL(join(sdkRoot, "dist/index.js")).href
const effectDistEntryHref = pathToFileURL(join(sdkRoot, "dist/effect.js")).href
const defaultDistTestingHref = pathToFileURL(join(sdkRoot, "dist/testing.js")).href
const effectDistTestingHref = pathToFileURL(join(sdkRoot, "dist/effect-testing.js")).href
const tscBin = join(dirname(createRequire(import.meta.url).resolve("typescript/package.json")), "bin/tsc")

function linkEffectNodeModules(dir: string): void {
    const target = join(dir, "node_modules")
    mkdirSync(target, { recursive: true })
    for (const pkg of ["effect", "neverthrow", "@types"]) {
        const source = join(sdkRoot, "node_modules", pkg)
        if (existsSync(source) && !existsSync(join(target, pkg))) {
            symlinkSync(source, join(target, pkg), "dir")
        }
    }
}

function toPosixRelative(fromDir: string, targetPath: string): string {
    const raw = relative(fromDir, targetPath).replaceAll("\\", "/")
    // On Windows the temporary folder can sit on another drive than the repository
    return raw.startsWith("./") || raw.startsWith("../") || isAbsolute(raw) ? raw : `./${raw}`
}

/** Typecheck a generated bot.ts + exported test pair under strict tsc --noEmit */
function typecheckExportedPair(dir: string, botFile: string, testFile: string): void {
    linkEffectNodeModules(dir)
    const rewriteSpecifiers = (source: string): string =>
        source
            .replaceAll(defaultEntryHref, toPosixRelative(dir, join(sdkRoot, "src/index.ts")))
            .replaceAll(effectEntryHref, toPosixRelative(dir, join(sdkRoot, "src/effect.ts")))
            .replaceAll(defaultTestingHref, toPosixRelative(dir, join(sdkRoot, "src/testing.ts")))
            .replaceAll(effectTestingHref, toPosixRelative(dir, join(sdkRoot, "src/effect-testing.ts")))

    const checkedBot = join(dir, "_bot.typecheck.ts")
    const checkedTest = join(dir, "_session.typecheck.test.ts")
    writeFileSync(checkedBot, rewriteSpecifiers(readFileSync(botFile, "utf8")), "utf8")
    const rewrittenTest = rewriteSpecifiers(readFileSync(testFile, "utf8")).replace(
        /from\s+["']\.\/bot\.ts["']/,
        'from "./_bot.typecheck.ts"',
    )
    writeFileSync(checkedTest, rewrittenTest, "utf8")
    const tsconfigPath = join(dir, "tsconfig.typecheck.json")
    writeFileSync(
        tsconfigPath,
        JSON.stringify({
            compilerOptions: {
                target: "ES2024",
                module: "NodeNext",
                moduleResolution: "NodeNext",
                customConditions: ["fluxerly-source"],
                lib: ["ES2024", "ESNext.Disposable", "DOM"],
                types: ["node"],
                strict: true,
                exactOptionalPropertyTypes: true,
                noUncheckedIndexedAccess: true,
                noUnusedLocals: true,
                noUnusedParameters: true,
                allowImportingTsExtensions: true,
                noEmit: true,
            },
            files: ["_bot.typecheck.ts", "_session.typecheck.test.ts"],
        }),
        "utf8",
    )
    const run = spawnSync(process.execPath, [tscBin, "-p", tsconfigPath, "--noEmit"], {
        cwd: dir,
        encoding: "utf8",
        timeout: 30_000,
    })
    expect(run.status, `tsc --noEmit failed\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`).toBe(0)
}

/**
 * Execute an exported node:test file end-to-end. Runs in-process through Vitest's module loader so it works before
 * dist/ is built, and additionally verifies real `node --test` execution whenever dist/ is up to date
 */
async function executeExportedTest(dir: string, testFile: string): Promise<void> {
    const source = readFileSync(testFile, "utf8")
    const isJsTest = /\.[cm]?js$/i.test(testFile)
    await runExportedTest(`${testFile}.run.${isJsTest ? "mjs" : "ts"}`, source)

    if (builtSdkProblem(sdkRoot) === undefined) {
        const botName = existsSync(join(dir, "bot.mjs"))
            ? "bot.mjs"
            : existsSync(join(dir, "bot.js"))
              ? "bot.js"
              : "bot.ts"
        const distBotName = botName.endsWith(".ts") ? "bot.dist.ts" : "bot.dist.mjs"
        const distTestFile = `${testFile}.dist.${isJsTest ? "mjs" : "ts"}`
        const distBotFile = join(dir, distBotName)
        const botSource = readFileSync(join(dir, botName), "utf8")
            .replaceAll(defaultEntryHref, defaultDistEntryHref)
            .replaceAll(effectEntryHref, effectDistEntryHref)
            .replaceAll(defaultTestingHref, defaultDistTestingHref)
            .replaceAll(effectTestingHref, effectDistTestingHref)
        writeFileSync(distBotFile, botSource, "utf8")
        const distSource = source
            .replaceAll(defaultTestingHref, defaultDistTestingHref)
            .replaceAll(effectTestingHref, effectDistTestingHref)
            .replaceAll(`/${botName}`, `/${distBotName}`)
            .replaceAll(`./${botName}`, `./${distBotName}`)
        writeFileSync(distTestFile, distSource, "utf8")
        const run = spawnSync(process.execPath, ["--test", distTestFile], {
            cwd: dir,
            encoding: "utf8",
            timeout: 30_000,
        })
        expect(run.status, `node --test failed\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`).toBe(0)
    }
}

function writeDefaultBot(dir: string, filename = "bot.ts", sentinelPath?: string): string {
    const file = join(dir, filename)
    const sentinelCode = sentinelPath === undefined ? "" : `import { writeFileSync } from "node:fs"\n`
    const mainGuard =
        sentinelPath === undefined
            ? `if (import.meta.main) throw new Error("import.meta.main should never run during simulate")\n`
            : `if (import.meta.main) writeFileSync(${JSON.stringify(sentinelPath)}, "ran")\n`
    writeFileSync(
        file,
        `${sentinelCode}import { defineBot } from ${JSON.stringify(defaultEntryHref)}

${seededChannel}
export const bot = defineBot({
    commands: {
        prefix: "!",
        commands: {
            ping: { execute: ({ reply }) => reply("Pong!") },
            whoami: {
                execute: ({ message, reply }) => reply(\`\${message.author.username}@\${message.guildId ?? "dm"}\`),
            },
            poll: { execute: ({ reply }) => reply("Cast your vote") },
        },
    },
    events: {
        messageReactionAdd: ({ event, client }) =>
            client.messages.send(event.channelId, { content: \`voted:\${event.emoji.name}:\${event.userId}\` }),
        messageReactionRemove: ({ event, client }) =>
            client.messages.send(event.channelId, { content: \`removed:\${event.emoji.name}\` }),
        guildMemberAdd: ({ event, client }) =>
            client.messages.send("20", { content: \`welcome:\${event.username}\` }),
    },
})

${mainGuard}`,
        "utf8",
    )
    return file
}

function writeEffectBot(dir: string, filename = "bot.ts"): string {
    linkEffectNodeModules(dir)
    const file = join(dir, filename)
    writeFileSync(
        file,
        `import { Effect } from "effect"
import { defineBot } from ${JSON.stringify(effectEntryHref)}

export const bot = defineBot({
    commands: {
        prefix: "!",
        commands: {
            ping: { execute: ({ reply }) => reply("Effect Pong!") },
            poll: { execute: ({ reply }) => reply("Effect poll") },
        },
    },
    events: {
        messageReactionAdd: ({ event, client }) =>
            client.messages.send(event.channelId, { content: \`effect-voted:\${event.emoji.name}\` }),
    },
})

if (import.meta.main) {
    void Effect.runPromise(Effect.void)
    throw new Error("import.meta.main should never run during simulate")
}
`,
        "utf8",
    )
    return file
}

describe("fluxerly simulate CLI argument parsing and entry discovery", () => {
    test.each(["--help", "-h"])("returns help on %s without touching the filesystem", async (flag) => {
        const dir = temporaryDir()
        const streams = captureCliStreams()
        const code = await runSimulateCommand([flag], { ...streams, project: dir, env: {}, platform: "linux" })
        expect(code).toBe("help")
        expect(streams.stdout()).toBe("")
        expect(streams.stderr()).toBe("")
    })

    test("returns usage for unknown options and invalid enum values", async () => {
        const dir = temporaryDir()
        for (const args of [
            ["--bogus"],
            ["--mode", "rust"],
            ["--persona", "admin"],
            ["--debug=yes"],
            ["--strict=yes"],
            ["--strict", "--strict"],
            ["a.ts", "b.ts"],
        ]) {
            const streams = captureCliStreams()
            const code = await runSimulateCommand(args, { ...streams, project: dir, env: {}, platform: "linux" })
            expect(code, args.join(" ")).toBe("usage")
            expect(streams.stderr()).not.toBe("")
        }
    })

    test("fails cleanly when no bot entry or export exists", async () => {
        const emptyDir = temporaryDir()
        const missingStreams = captureCliStreams()
        expect(await runSimulateCommand([], { ...missingStreams, project: emptyDir, env: {}, platform: "linux" })).toBe(
            1,
        )
        expect(missingStreams.stderr()).toContain("Could not find a bot entry file")

        const noExportDir = temporaryDir()
        writeFileSync(join(noExportDir, "bot.js"), "export const answer = 42\n", "utf8")
        const noExportStreams = captureCliStreams()
        expect(
            await runSimulateCommand([], { ...noExportStreams, project: noExportDir, env: {}, platform: "linux" }),
        ).toBe(1)
        expect(noExportStreams.stderr()).toContain("No bot definition found")
    })
})

describe("fluxerly simulate REPL, scripting, faults and export", () => {
    test("auto-detects default bot without running import.meta.main and handles REPL commands", async () => {
        const dir = temporaryDir()
        const sentinel = join(dir, "main-ran.txt")
        writeDefaultBot(dir, "bot.ts", sentinel)
        const streams = captureCliStreams()

        const lines = [
            ":help",
            ":world",
            ":persona",
            "!whoami",
            ":as moderator",
            "!whoami",
            ":persona dm",
            "!whoami",
            ":persona owner",
            "!poll",
            ":react last 👍",
            ":react last 👍 remove",
            ":rest 5",
            ":logs 5",
            ":unknown",
            ":export",
            ":quit",
        ]
        streams.input.end(`${lines.join("\n")}\n`)

        const code = await runSimulateCommand(["--debug"], {
            ...streams,
            project: dir,
            env: {},
            platform: "linux",
        })
        expect(code).toBe(0)
        expect(existsSync(sentinel)).toBe(false)

        const out = streams.stdout()
        expect(out).toContain("default mode")
        expect(out).toContain("Commands:")
        expect(out).toContain("Guild: Fixture Guild")
        expect(out).toContain("owner@")
        expect(out).toContain("Switched persona to moderator")
        expect(out).toContain("moderator@")
        expect(out).toContain("owner@dm")
        expect(out).toContain("Cast your vote")
        expect(out).toContain("voted:👍:")
        expect(out).toContain("removed:👍")
        expect(out).toContain("POST /channels/")
        expect(out).toContain('test("simulated bot session"')
        expect(streams.stderr()).toContain('Unknown simulator command ":unknown"')
    })

    test("runs --script with faults, :emit, :reset and --export, and the exported Default test passes node --test", async () => {
        const dir = temporaryDir()
        writeDefaultBot(dir, "bot.ts")
        const scriptPath = join(dir, "session.sim")
        writeFileSync(
            scriptPath,
            [
                "# First test reset discards prior history",
                "!ping",
                ":reset",
                "!poll",
                ":as moderator",
                ":react last 👍",
                ":fault 429",
                "!ping",
                ":fault 403",
                ":fault clear",
                "!ping",
                ':emit GUILD_MEMBER_ADD {"guild_id":"1","user":{"id":"999","username":"newcomer","discriminator":"0001","global_name":null,"avatar":null,"avatar_color":null,"flags":0},"nick":null,"avatar":null,"banner":null,"accent_color":null,"roles":[],"joined_at":"2026-01-01T00:00:00.000Z","mute":false,"deaf":false,"communication_disabled_until":null}',
                ":quit",
            ].join("\n"),
            "utf8",
        )

        const streams = captureCliStreams()
        const code = await runSimulateCommand(
            ["--dir", dir, "--script", "session.sim", "--export", "tests/session.test.ts"],
            {
                ...streams,
                project: dir,
                env: {},
                platform: "linux",
                testingImportSpecifier: defaultTestingHref,
            },
        )
        expect(code).toBe(0)
        expect(streams.stderr()).toBe("")

        const out = streams.stdout()
        expect(out).toContain("Reset world, bot state and recorded session steps")
        expect(out).toContain("The next message fails with HTTP 429")
        expect(out).toContain("Cleared armed 403 fault")
        expect(out).toContain("welcome:newcomer")

        const exportedPath = join(dir, "tests/session.test.ts")
        expect(existsSync(exportedPath)).toBe(true)
        const exportedSource = readFileSync(exportedPath, "utf8")
        // :reset cleared the earlier !ping, and :react last uses a symbolic reference to step1[0]
        expect(exportedSource).toContain("const step2Target = step1[0]")
        expect(exportedSource).toContain("assert.ok(step2Target)")
        expect(exportedSource).toContain("assert.deepEqual(testBot.failures(), [])")

        // Execute the exported standalone test end-to-end
        await executeExportedTest(dir, exportedPath)
    })

    test("records 403 fault failures and exports an Effect test that passes node --test", async () => {
        const dir = temporaryDir()
        writeEffectBot(dir, "bot.ts")
        const scriptPath = join(dir, "effect.sim")
        writeFileSync(
            scriptPath,
            ["!poll", ":react last 👍", ":fault 403", "!ping", ":export effect-session.test.ts", ":quit"].join("\n"),
            "utf8",
        )

        const streams = captureCliStreams()
        const code = await runSimulateCommand(["bot.ts", "--script", "effect.sim"], {
            ...streams,
            project: dir,
            env: {},
            platform: "linux",
            testingImportSpecifier: effectTestingHref,
        })
        expect(code).toBe(0)
        expect(streams.stdout()).toContain("effect mode")
        expect(streams.stdout()).toContain("Effect poll")
        expect(streams.stdout()).toContain("effect-voted:👍")
        expect(streams.stdout()).toContain("[expected] commands.failed")

        const exportedPath = join(dir, "effect-session.test.ts")
        expect(existsSync(exportedPath)).toBe(true)
        const exportedSource = readFileSync(exportedPath, "utf8")
        expect(exportedSource).toContain('import { Effect } from "effect"')
        expect(exportedSource).toContain("const step2Target = step1[0]")
        expect(exportedSource).toContain('["commands.failed"]')

        await executeExportedTest(dir, exportedPath)
    })

    test.each(["default", "effect"] as const)(
        "separates rejected, retried and delivered replies and replays them in %s mode",
        async (mode) => {
            const dir = temporaryDir()
            if (mode === "default") writeDefaultBot(dir)
            else writeEffectBot(dir)
            const streams = captureCliStreams()
            writeFileSync(
                join(dir, "check.sim"),
                [":fault 403", "!ping", ":fault 429", "!ping", ":fault 403", ":react last ✅", ":react last ✅"].join(
                    "\n",
                ),
            )
            const code = await runSimulateCommand(
                ["--strict", "--json", "--script", "check.sim", "--export", "session.test.ts"],
                {
                    ...streams,
                    project: dir,
                    env: {},
                    testingImportSpecifier: mode === "effect" ? effectTestingHref : defaultTestingHref,
                },
            )
            expect(code, streams.stdout()).toBe(0)
            expect(streams.stderr()).toBe("")
            const report = JSON.parse(streams.stdout())
            expect(report).toMatchObject({
                schemaVersion: 1,
                ok: true,
                mode,
                summary: { attempts: 5, delivered: 2, injectedFaults: 3, expectedFailures: 2, unexpectedFailures: 0 },
                errors: [],
                failures: [
                    { line: 2, expected: true, errorCode: "message.send.rejected" },
                    { line: 6, expected: true, errorCode: "message.send.rejected" },
                ],
            })
            expect(report.steps[1]).toMatchObject({ attempts: 1, delivered: [], injected: { status: 403 } })
            expect(report.steps[3]).toMatchObject({
                attempts: 2,
                delivered: [{ content: expect.stringMatching(/Pong!$/) }],
                injected: { status: 429 },
                requests: [
                    { status: 429, attempt: 1 },
                    { status: 200, attempt: 2 },
                ],
            })
            expect(report.steps[5]).toMatchObject({ attempts: 1, delivered: [] })
            expect(report.steps[6].delivered).toHaveLength(1)
            await executeExportedTest(dir, join(dir, "session.test.ts"))
        },
    )

    test("an invalid script reports physical line numbers and never uses a rejected attempt as :react last", async () => {
        const dir = temporaryDir()
        writeDefaultBot(dir)
        writeFileSync(
            join(dir, "bad.sim"),
            [
                "# replies",
                "",
                ":fault 403",
                "!ping",
                ":react last ✅",
                ":as admin",
                ":emit BAD {",
                ":reset",
                "!ping",
            ].join("\n"),
        )
        const streams = captureCliStreams()
        const code = await runSimulateCommand(["--script", "bad.sim", "--json", "--strict"], {
            ...streams,
            project: dir,
            env: {},
        })
        expect(code).toBe(1)
        expect(JSON.parse(streams.stdout())).toMatchObject({
            ok: false,
            summary: { errors: 3, delivered: 1, expectedFailures: 1 },
            errors: [{ line: 5 }, { line: 6 }, { line: 7 }],
        })
        const text = captureCliStreams()
        expect(await runSimulateCommand(["--script", "bad.sim"], { ...text, project: dir, env: {} })).toBe(1)
        expect(text.stdout().match(/Pong!/g)).toHaveLength(1)
    })

    test("strict mode reports unrelated handler errors even in the turn that consumed a fault", async () => {
        const dir = temporaryDir()
        writeFileSync(
            join(dir, "bot.ts"),
            `export const bot = {
            commands: {prefix: "!", commands: {ping:{ execute: async ({reply})=>{
                await reply("blocked")
                throw new Error("unrelated failure")
            }}}},
        }`,
        )
        for (const strict of [false, true]) {
            const streams = captureCliStreams()
            streams.input.end(":fault 403\n!ping\n:export bad.test.ts\n:reset\n")
            const code = await runSimulateCommand(strict ? ["--json", "--strict"] : ["--json"], {
                ...streams,
                project: dir,
                env: {},
                testingImportSpecifier: defaultTestingHref,
            })
            expect(code).toBe(strict ? 1 : 0)
            expect(JSON.parse(streams.stdout())).toMatchObject({
                ok: false,
                summary: { attempts: 1, delivered: 0, injectedFaults: 1, unexpectedFailures: 1, expectedFailures: 0 },
                failures: [{ line: 2, expected: false, message: expect.stringContaining("unrelated failure") }],
            })
        }
        await expect(executeExportedTest(dir, join(dir, "bad.test.ts"))).rejects.toThrow(/unrelated failure/)
    })

    test.each(["default", "effect"] as const)(
        "strict mode and %s exports preserve onError and reject unexpected handled failures",
        async (mode) => {
            // Loading the bot twice needs one address, and temporary folders are linked on macOS
            const dir = realpathSync(temporaryDir())
            const effect = mode === "effect"
            if (effect) linkEffectNodeModules(dir)
            writeFileSync(
                join(dir, "bot.ts"),
                `${effect ? 'import { Effect } from "effect"' : ""}
            import { defineBot } from ${JSON.stringify(effect ? effectEntryHref : defaultEntryHref)}
            export const statuses: (number | null)[] = []
            export const failures: string[] = []
            export let closed = 0
            export const bot = defineBot({
                teardown() { ${effect ? "return Effect.sync(() => { closed += 1 })" : "closed += 1"} },
                observe(event) { if (event.type === "rest") statuses.push(event.status) },
                onError(report) { ${effect ? "return Effect.sync(() => failures.push(report.kind))" : "failures.push(report.kind)"} },
                commands: {prefix:"!",commands:{
                    ping: { execute: ({reply}) => reply("hello") },
                    fail: { execute: () => ${effect ? 'Effect.fail(new Error("failed after recovery"))' : '{ throw new Error("failed after recovery") }'} },
                }},
            })
        `,
            )
            const streams = captureCliStreams()
            streams.input.end(":fault 403\n!ping\n!ping\n:export recovered.test.ts\n!fail\n")
            expect(
                await runSimulateCommand(["--strict", "--json", "--export", "failed.test.ts"], {
                    ...streams,
                    project: dir,
                    env: {},
                    testingImportSpecifier: effect ? effectTestingHref : defaultTestingHref,
                }),
            ).toBe(1)
            const report = JSON.parse(streams.stdout())
            expect(report.failures).toMatchObject([
                { expected: true, status: 403 },
                { expected: false, line: 5 },
            ])
            const loaded = await import(pathToFileURL(join(dir, "bot.ts")).href)
            expect(loaded.statuses).toEqual([403, 200])
            expect(loaded.failures).toEqual(["handler", "handler"])
            typecheckExportedPair(dir, join(dir, "bot.ts"), join(dir, "failed.test.ts"))
            const closedBeforeReplay = loaded.closed
            await executeExportedTest(dir, join(dir, "recovered.test.ts"))
            expect(loaded.closed).toBe(closedBeforeReplay + 1)
            expect(loaded.failures).toEqual(["handler", "handler", "handler"])
            await expect(executeExportedTest(dir, join(dir, "failed.test.ts"))).rejects.toThrow(/failed after recovery/)
            expect(loaded.closed).toBe(closedBeforeReplay + 2)
            expect(loaded.statuses).toEqual([403, 200, 403, 200, 403, 200])
            expect(loaded.failures).toEqual(Array(5).fill("handler"))
        },
    )

    test("replays masked replies without exposing a custom token in the file or the assertion", async () => {
        const dir = temporaryDir()
        const secret = "sample-value-329"
        writeFileSync(
            join(dir, "bot.ts"),
            `
            const token = ${JSON.stringify(secret)}
            export const bot = {
                token,
                commands: { prefix: "!", commands: { ping: { execute: ({reply}) => reply("echo " + token) } } },
            }
        `,
        )
        const streams = captureCliStreams()
        streams.input.end("!ping\n")
        expect(
            await runSimulateCommand(["--strict", "--json", "--export", "secret.test.ts"], {
                ...streams,
                project: dir,
                env: {},
                testingImportSpecifier: defaultTestingHref,
            }),
        ).toBe(0)
        const file = join(dir, "secret.test.ts")
        expect(readFileSync(file, "utf8")).not.toContain(secret)
        await executeExportedTest(dir, file)
    })

    test.each(["default", "effect"] as const)(
        "%s exports reject undeclared sends and uncertain writes even when a command ignores the result",
        async (mode) => {
            const dir = temporaryDir()
            const effect = mode === "effect"
            if (effect) linkEffectNodeModules(dir)
            writeFileSync(
                join(dir, "bot.ts"),
                `${effect ? 'import { Effect } from "effect"' : ""}
                export const simulateWorld = { enforceCapabilities: { permissions: 0n, mode: "record" } }
                export function configureSimulate() {
                    return { rest(rest) {
                        let sends = 0
                        rest.respondOnce((request) => request.method === "POST" && request.path.endsWith("/messages") && ++sends === 2, { status: 200, body: {} })
                    } }
                }
                export const bot = {
                    commands: { prefix: "!", commands: { ping: {
                        execute: ({ reply }) => ${effect ? 'Effect.ignore(reply("Pong!"))' : '(async () => { await reply("Pong!") })()'}
                    } } }
                }`,
            )
            const streams = captureCliStreams()
            streams.input.end("!ping\n:export undeclared.test.ts\n!ping\n")
            expect(
                await runSimulateCommand(["--mode", mode, "--strict", "--json", "--export", "unknown.test.ts"], {
                    ...streams,
                    project: dir,
                    env: {},
                    testingImportSpecifier: effect ? effectTestingHref : defaultTestingHref,
                }),
            ).toBe(1)
            expect(JSON.parse(streams.stdout()).summary).toMatchObject({
                delivered: 1,
                capabilityViolations: 1,
                unconfirmedWrites: 1,
            })
            await expect(executeExportedTest(dir, join(dir, "undeclared.test.ts"))).rejects.toMatchObject({
                code: "ERR_ASSERTION",
                actual: [expect.objectContaining({ missingPermissions: expect.arrayContaining(["SendMessages"]) })],
            })
            await expect(executeExportedTest(dir, join(dir, "unknown.test.ts"))).rejects.toMatchObject({
                code: "ERR_ASSERTION",
                actual: [expect.stringContaining("unknown")],
            })
        },
    )

    test.each(["default", "effect"] as const)(
        "%s replays an emitted event with a manual clock, a 429 retry and a reply deleted before idle",
        async (mode) => {
            const dir = temporaryDir()
            const effect = mode === "effect"
            if (effect) linkEffectNodeModules(dir)
            writeFileSync(
                join(dir, "bot.ts"),
                effect
                    ? `
                import { Effect } from "effect"
                ${seededChannel}
                export const bot = { events: {
                    guildMemberAdd: ({ client }) => Effect.gen(function* () {
                        const message = yield* client.messages.send("20", "welcome")
                        yield* client.messages.delete(message)
                    }),
                }}
            `
                    : `
                ${seededChannel}
                export const bot = { events: {
                    guildMemberAdd: async ({ client }) => {
                        const message = await client.messages.send("20", "welcome")
                        if (message.isOk()) await client.messages.delete(message.value)
                    },
                }}
            `,
            )
            const streams = captureCliStreams()
            streams.input.end(":clock +1s\n:fault 429\n:emit GUILD_MEMBER_ADD\n:react last ✅\n")
            const code = await runSimulateCommand(["--strict", "--json", "--export", "replay.test.ts"], {
                ...streams,
                project: dir,
                env: {},
                testingImportSpecifier: effect ? effectTestingHref : defaultTestingHref,
            })
            expect(code, streams.stdout()).toBe(0)
            expect(JSON.parse(streams.stdout()).steps[2]).toMatchObject({
                attempts: 2,
                delivered: [{ content: "welcome" }],
                requests: [{ status: 429 }, { status: 200 }, { method: "DELETE", status: 204 }],
            })
            await executeExportedTest(dir, join(dir, "replay.test.ts"))
        },
    )

    test("rejected dispatch and scheduled sends have no reply in the transcript or its replay", async () => {
        const dir = temporaryDir()
        writeFileSync(
            join(dir, "bot.ts"),
            `${seededChannel}
export const bot = {
            setup(client) {client.schedule(()=>client.messages.send("20", "tick"), {delayMs:1000})},
            events: {guildMemberAdd: ({client})=>client.messages.send("20","join")},
        }`,
        )
        const streams = captureCliStreams()
        streams.input.end(
            ":fault 403\n:emit GUILD_MEMBER_ADD\n:fault 403\n:clock +1s\n:emit GUILD_MEMBER_ADD\n:react last ✅\n",
        )
        const code = await runSimulateCommand(["--strict", "--json", "--export", "replay.test.ts"], {
            ...streams,
            project: dir,
            env: {},
            testingImportSpecifier: defaultTestingHref,
        })
        expect(code, streams.stdout()).toBe(0)
        const report = JSON.parse(streams.stdout())
        expect(report.summary).toMatchObject({ attempts: 3, delivered: 1, expectedFailures: 2 })
        expect(report.steps[1].delivered).toEqual([])
        expect(report.steps[3].delivered).toEqual([])
        expect(report.steps[4].delivered).toMatchObject([{ content: "join" }])
        await executeExportedTest(dir, join(dir, "replay.test.ts"))
    })

    test("JSON mode returns one report for invalid options, a missing entry or a startup failure", async () => {
        const dir = temporaryDir()
        for (const args of [["--persona", "unknown"], ["missing.ts"], ["bot.ts"]]) {
            writeFileSync(join(dir, "bot.ts"), 'export const bot = { setup() { throw new Error("broken setup") } }')
            const streams = captureCliStreams()
            expect(await runSimulateCommand(["--json", ...args], { ...streams, project: dir, env: {} })).toBe(1)
            expect(JSON.parse(streams.stdout())).toMatchObject({ ok: false, steps: [], errors: [{ line: null }] })
            expect(streams.stderr()).toBe("")
        }
    })

    test.each(["js", "ts", "effect"] as const)(
        "generated %s starters run offline, replay and still require settings for the live bot",
        async (template) => {
            const mode = template === "effect" ? "effect" : "default"
            const ext = template === "js" ? "js" : "ts"
            const testingImportSpecifier = mode === "effect" ? effectTestingHref : defaultTestingHref
            for (const name of [
                "WELCOME_CHANNEL_ID",
                "WELCOME_ROLE_ID",
                "ROLE_CHANNEL_ID",
                "ROLE_MESSAGE_ID",
                "ROLE_ID",
                "ROLE_EMOJI",
                "TICKET_CATEGORY_ID",
                "TICKET_STAFF_ROLE_ID",
            ])
                vi.stubEnv(name, undefined)
            try {
                for (const [example, commands] of [
                    ["welcome", ":emit GUILD_MEMBER_ADD"],
                    [
                        "tickets",
                        ":persona member\n!ticket\n:clock +1m\n!ticket\n:channel last\n:persona outsider\n:persona moderator\n:channel last\n:reload\n!close\n:channel",
                    ],
                    ["reaction-roles", ":persona member\n:react 100 ✅\n:react 100 ✅ remove"],
                ] as const) {
                    const dir = temporaryDir()
                    writeStarterProject(dir, sdkRoot, template, { example })
                    if (mode === "effect") linkEffectNodeModules(dir)
                    const entry = join(dir, `bot.${ext}`)
                    // Exercise source before the package build, just like the other exported bot tests
                    const source = readFileSync(entry, "utf8")
                        .replaceAll('"@neontechspace/fluxerly"', JSON.stringify(defaultEntryHref))
                        .replaceAll('"@neontechspace/fluxerly/effect"', JSON.stringify(effectEntryHref))
                        .replaceAll('"@neontechspace/fluxerly/testing"', JSON.stringify(defaultTestingHref))
                        .replaceAll('"@neontechspace/fluxerly/effect/testing"', JSON.stringify(effectTestingHref))
                    writeFileSync(entry, source)
                    writeFileSync(join(dir, "check.sim"), commands)
                    const streams = captureCliStreams()
                    const output = `session.test.${ext}`
                    const code = await runSimulateCommand(
                        ["--json", "--strict", "--script", "check.sim", "--export", output],
                        { ...streams, project: dir, env: {}, testingImportSpecifier },
                    )
                    expect(code, example + streams.stdout()).toBe(0)
                    const report = JSON.parse(streams.stdout())
                    expect(report).toMatchObject({ ok: true, mode })
                    if (example === "welcome")
                        expect(report.steps[0].delivered).toMatchObject([
                            { content: expect.stringMatching(/^Welcome, <@\d+>!$/) },
                        ])
                    if (example === "tickets") {
                        const [, opened, , repeated, member, outsider, staff, selected, , closed, after] = report.steps
                        expect(opened.delivered).toHaveLength(2)
                        const id = opened.delivered[0].channelId
                        expect(repeated.delivered).toMatchObject([{ content: `A ticket is already open: <#${id}>` }])
                        expect(member).toMatchObject({ persona: "member", channelId: id })
                        const ticket = expect.objectContaining({ id })
                        expect(outsider.channels).not.toContainEqual(ticket)
                        expect(outsider.channelId).not.toBe(id)
                        expect(staff.roles).toContain("Moderator")
                        expect(staff.channels).toContainEqual(ticket)
                        expect(selected.channelId).toBe(id)
                        expect(closed.channelId).toBe(id)
                        expect(after.channels).not.toContainEqual(ticket)
                    }
                    if (example === "reaction-roles") {
                        expect(report.steps[1].roleRequests).toEqual([expect.stringMatching(/^PUT .*\/roles\/101$/)])
                        expect(report.steps[2].roleRequests).toEqual([expect.stringMatching(/^DELETE .*\/roles\/101$/)])
                    }
                    await executeExportedTest(dir, join(dir, output))
                    if (example === "tickets") {
                        // The bot still replies with exactly the same ticket link when everyone can see it.
                        // Its exported test must reject the change in access even if all the text matches.
                        const changed = `leaking-bot.${ext}`
                        const replay = join(dir, `privacy.test.${ext}`)
                        writeFileSync(
                            join(dir, changed),
                            source.replace('deny: ["ViewChannel"]', 'allow: ["ViewChannel"]'),
                        )
                        writeFileSync(
                            replay,
                            readFileSync(join(dir, output), "utf8").replace(`./bot.${ext}`, `./${changed}`),
                        )
                        await expect(executeExportedTest(dir, replay)).rejects.toMatchObject({
                            code: "ERR_ASSERTION",
                            actual: expect.arrayContaining([expect.objectContaining({ kind: "channel" })]),
                        })
                    }
                    const { bot } = await import(pathToFileURL(entry).href)
                    await expect(bootSessionBot(mode, bot, false)).rejects.toThrow()
                }
            } finally {
                vi.unstubAllEnvs()
            }
        },
    )

    test("generateSimulateTest and relativeBotImportPath format default and named exports cleanly", () => {
        expect(relativeBotImportPath("/proj/src/bot.ts", "/proj/tests/bot.test.ts")).toBe("../src/bot.ts")
        expect(relativeBotImportPath("/proj/bot.js", "/proj/bot.test.js")).toBe("./bot.js")
        expect(relativeBotImportPath("/proj/bot.js")).toBe("./bot.js")
        // Dot-prefixed directories stay relative specifiers instead of bare package names
        expect(relativeBotImportPath("/proj/.bots/bot.ts", "/proj/bot.test.ts")).toBe("./.bots/bot.ts")
        expect(relativeBotImportPath("/proj/..bots/bot.ts", "/proj/bot.test.ts")).toBe("./..bots/bot.ts")
        if (process.platform === "win32")
            expect(relativeBotImportPath("D:\\my bots\\bot.ts", "C:\\tests\\bot.test.ts")).toBe(
                "file:///D:/my%20bots/bot.ts",
            )

        const defaultExported = generateSimulateTest({
            mode: "default",
            botImportPath: "./bot.js",
            botExportKind: "default",
            steps: [{ kind: "say", stepVar: "step1", persona: "owner", content: "!ping", replies: ["Pong!"] }],
            failureCodes: [],
        })
        expect(defaultExported).toContain('import bot from "./bot.js"')
        expect(defaultExported).toContain('import { createTestBot } from "@neontechspace/fluxerly/testing"')
        expect(defaultExported).not.toContain('from "effect"')
    })

    test("exported :fault disconnect waits for reconnection and displaced faults are removed cleanly", async () => {
        for (const mode of ["default", "effect"] as const) {
            const dir = temporaryDir()
            if (mode === "default") writeDefaultBot(dir, "bot.ts")
            else writeEffectBot(dir, "bot.ts")
            const scriptPath = join(dir, "faults.sim")
            writeFileSync(
                scriptPath,
                [
                    // Replace an armed 429 with 403 so only the 403 remains active on the next !ping
                    ":fault 429",
                    ":fault 403",
                    "!ping",
                    // Subsequent !ping must succeed without hitting the displaced 429
                    "!ping",
                    // Disconnect and wait for recovery, then send another message
                    ":fault disconnect",
                    "!ping",
                    ":quit",
                ].join("\n"),
                "utf8",
            )

            const streams = captureCliStreams()
            const code = await runSimulateCommand(["--script", "faults.sim", "--export", "faults.test.ts"], {
                ...streams,
                project: dir,
                env: {},
                platform: "linux",
                testingImportSpecifier: mode === "effect" ? effectTestingHref : defaultTestingHref,
            })
            expect(code, mode).toBe(0)
            expect(streams.stderr(), mode).toBe("")

            const exportedPath = join(dir, "faults.test.ts")
            const exportedSource = readFileSync(exportedPath, "utf8")
            expect(exportedSource, mode).toContain("fault1.remove()")
            expect(exportedSource, mode).toContain("Date.now() + 15_000")
            expect(exportedSource, mode).toContain('testBot.client.state !== "Connected"')

            await executeExportedTest(dir, exportedPath)
        }
    })

    test("exported tests strip instance and transport for self-hosted bots and omit redundant remove() after a consumed fault", async () => {
        for (const mode of ["default", "effect"] as const) {
            const dir = temporaryDir()
            const entry = join(dir, "bot.ts")
            if (mode === "effect") {
                linkEffectNodeModules(dir)
                writeFileSync(
                    entry,
                    `import { Effect } from "effect"
import { defineBot } from ${JSON.stringify(effectEntryHref)}

export const bot = defineBot({
    instance: "https://chat.example.com",
    commands: {
        prefix: "!",
        commands: {
            ping: { execute: ({ reply }) => Effect.asVoid(reply("SelfHosted Effect Pong!")) },
        },
    },
})
`,
                    "utf8",
                )
            } else {
                writeFileSync(
                    entry,
                    `import { defineBot } from ${JSON.stringify(defaultEntryHref)}

export const bot = defineBot({
    instance: "https://chat.example.com",
    commands: {
        prefix: "!",
        commands: {
            ping: { execute: ({ reply }) => reply("SelfHosted Pong!") },
        },
    },
})
`,
                    "utf8",
                )
            }
            const scriptPath = join(dir, "self-hosted.sim")
            writeFileSync(
                scriptPath,
                [
                    // Consume fault1 via !ping before arming fault2 so fault1.remove() is never emitted
                    ":fault 429",
                    "!ping",
                    ":world",
                    ":fault 403",
                    "!ping",
                    ":quit",
                ].join("\n"),
                "utf8",
            )

            const streams = captureCliStreams()
            const code = await runSimulateCommand(["--script", "self-hosted.sim", "--export", "self-hosted.test.ts"], {
                ...streams,
                project: dir,
                env: {},
                platform: "linux",
                testingImportSpecifier: mode === "effect" ? effectTestingHref : defaultTestingHref,
            })
            expect(code, mode).toBe(0)
            expect(streams.stderr(), mode).toBe("")
            expect(streams.stdout(), mode).toContain("Active fault: none")

            const exportedPath = join(dir, "self-hosted.test.ts")
            const exportedSource = readFileSync(exportedPath, "utf8")
            expect(exportedSource, mode).toContain("instance: _instance,")
            expect(exportedSource, mode).toContain("transport: _transport,")
            expect(exportedSource, mode).not.toContain("fault1.remove()")
            expect(exportedSource, mode).not.toContain("const fault1 =")

            await executeExportedTest(dir, exportedPath)
        }
    })

    test("strips rest.rateLimitCoordinator, cache.snapshotStore and sharding in simulation and exported tests while preserving cache.messages", async () => {
        for (const mode of ["default", "effect"] as const) {
            const dir = temporaryDir()
            const hookLogPath = join(dir, "external-hooks.log")
            const entry = join(dir, "bot.ts")
            if (mode === "effect") {
                linkEffectNodeModules(dir)
                writeFileSync(
                    entry,
                    `import { appendFileSync } from "node:fs"
import { Effect } from "effect"
import { defineBot } from ${JSON.stringify(effectEntryHref)}

const recordHook = (name: string) => {
    appendFileSync(${JSON.stringify(hookLogPath)}, \`\${name}\\n\`, "utf8")
    throw new Error(\`Unexpected external hook call: \${name}\`)
}

export const bot = defineBot({
    rest: {
        concurrency: 2,
        rateLimitCoordinator: {
            acquire: async () => {
                recordHook("rest.acquire")
                return { delayMs: 0 }
            },
            report: async () => {
                recordHook("rest.report")
            },
        },
    },
    cache: {
        messages: true,
        snapshotStore: {
            store: {
                load: async () => {
                    recordHook("cache.load")
                    return undefined
                },
                save: async () => {
                    recordHook("cache.save")
                },
            },
        },
    },
    sharding: {
        totalShards: 1,
        sessions: {
            load: () =>
                Effect.sync(() => {
                    recordHook("sharding.sessions.load")
                    return undefined
                }),
            save: () =>
                Effect.sync(() => {
                    recordHook("sharding.sessions.save")
                }),
        },
        identify: {
            permit: () =>
                Effect.sync(() => {
                    recordHook("sharding.identify.permit")
                }),
        },
    },
    commands: {
        prefix: "!",
        commands: {
            check: {
                execute: ({ client, message, reply }) =>
                    Effect.gen(function* () {
                        const cached = yield* client.messages.get(message)
                        yield* reply(\`cached:\${cached?.id === message.id}\`)
                    }),
            },
        },
    },
})
`,
                    "utf8",
                )
            } else {
                writeFileSync(
                    entry,
                    `import { appendFileSync } from "node:fs"
import { defineBot } from ${JSON.stringify(defaultEntryHref)}

const recordHook = (name: string) => {
    appendFileSync(${JSON.stringify(hookLogPath)}, \`\${name}\\n\`, "utf8")
    throw new Error(\`Unexpected external hook call: \${name}\`)
}

export const bot = defineBot({
    rest: {
        concurrency: 2,
        rateLimitCoordinator: {
            acquire: async () => {
                recordHook("rest.acquire")
                return { delayMs: 0 }
            },
            report: async () => {
                recordHook("rest.report")
            },
        },
    },
    cache: {
        messages: true,
        snapshotStore: {
            store: {
                load: async () => {
                    recordHook("cache.load")
                    return undefined
                },
                save: async () => {
                    recordHook("cache.save")
                },
            },
        },
    },
    sharding: {
        totalShards: 1,
        sessions: {
            load: async () => {
                recordHook("sharding.sessions.load")
                return undefined
            },
            save: async () => {
                recordHook("sharding.sessions.save")
            },
        },
        identify: {
            permit: async () => {
                recordHook("sharding.identify.permit")
            },
        },
    },
    commands: {
        prefix: "!",
        commands: {
            check: {
                execute: ({ client, message, reply }) => {
                    const cached = client.messages.get(message)
                    return reply(\`cached:\${cached?.id === message.id}\`)
                },
            },
        },
    },
})
`,
                    "utf8",
                )
            }

            const scriptPath = join(dir, "hooks.sim")
            writeFileSync(scriptPath, ["!check", ":export hooks.test.ts", ":quit"].join("\n"), "utf8")

            const streams = captureCliStreams()
            const code = await runSimulateCommand(["--script", "hooks.sim"], {
                ...streams,
                project: dir,
                env: {},
                platform: "linux",
                testingImportSpecifier: mode === "effect" ? effectTestingHref : defaultTestingHref,
            })
            expect(code, `${mode} simulate stderr: ${streams.stderr()}`).toBe(0)
            expect(streams.stderr(), mode).toBe("")
            expect(streams.stdout(), mode).toContain("cached:true")
            expect(existsSync(hookLogPath), `${mode} simulator called external hook`).toBe(false)

            const exportedPath = join(dir, "hooks.test.ts")
            expect(existsSync(exportedPath), mode).toBe(true)
            await executeExportedTest(dir, exportedPath)
            expect(existsSync(hookLogPath), `${mode} exported test called external hook`).toBe(false)
        }

        // Boolean cache values pass through exported setup without crashing object stripping
        const boolCacheDir = temporaryDir()
        writeFileSync(
            join(boolCacheDir, "bot.ts"),
            `export const bot = { cache: true, commands: { prefix: "!", commands: {} } }\n`,
            "utf8",
        )
        const boolTestFile = join(boolCacheDir, "bool-cache.test.ts")
        writeFileSync(
            boolTestFile,
            generateSimulateTest({
                mode: "default",
                botImportPath: "./bot.ts",
                botExportKind: "named",
                steps: [],
                failureCodes: [],
                testingImportSpecifier: defaultTestingHref,
            }),
            "utf8",
        )
        await expect(executeExportedTest(boolCacheDir, boolTestFile)).rejects.toThrow(
            /Cache settings must be an object/,
        )
    })

    test("reports :fault disconnect recovery timeout clearly without recording a disconnect step", async () => {
        const dir = temporaryDir()
        writeFileSync(
            join(dir, "bot.ts"),
            `import { defineBot } from ${JSON.stringify(defaultEntryHref)}

export const bot = defineBot({
    connection: { recovery: { minDelayMs: 60_000 } },
    commands: {
        prefix: "!",
        commands: {
            ping: { execute: ({ reply }) => reply("Pong!") },
        },
    },
})
`,
            "utf8",
        )
        const scriptPath = join(dir, "timeout.sim")
        writeFileSync(scriptPath, [":fault disconnect", ":quit"].join("\n"), "utf8")

        const streams = captureCliStreams()
        const code = await runSimulateCommand(["--script", "timeout.sim", "--export", "timeout.test.ts"], {
            ...streams,
            project: dir,
            env: {},
            platform: "linux",
            disconnectRecoveryTimeoutMs: 0,
            testingImportSpecifier: defaultTestingHref,
        })
        expect(code).toBe(1)
        expect(streams.stderr()).toContain("Timed out waiting for gateway reconnection")
        expect(streams.stdout()).not.toContain("Simulated gateway disconnect")

        const exportedSource = readFileSync(join(dir, "timeout.test.ts"), "utf8")
        expect(exportedSource).not.toContain("testBot.disconnect(")
    })

    test("handles filesystem errors on --script, --export and :export cleanly without uncaught throws", async () => {
        const dir = temporaryDir()
        writeDefaultBot(dir, "bot.ts")
        mkdirSync(join(dir, "existing-dir"))

        // --script pointing to a directory returns exit 1 with a clear error
        const badScriptStreams = captureCliStreams()
        expect(
            await runSimulateCommand(["--script", "existing-dir"], {
                ...badScriptStreams,
                project: dir,
                env: {},
                platform: "linux",
            }),
        ).toBe(1)
        expect(badScriptStreams.stderr()).toContain("Failed to read script file")

        // --export pointing to a directory returns exit 1 with a clear error
        const badExportStreams = captureCliStreams()
        badExportStreams.input.end("!ping\n:quit\n")
        expect(
            await runSimulateCommand(["--export", "existing-dir"], {
                ...badExportStreams,
                project: dir,
                env: {},
                platform: "linux",
            }),
        ).toBe(1)
        expect(badExportStreams.stderr()).toContain("Failed to write export file")

        // REPL :export pointing to a directory prints an error and continues the session
        const replExportStreams = captureCliStreams()
        replExportStreams.input.end(":export existing-dir\n!ping\n:quit\n")
        expect(
            await runSimulateCommand([], {
                ...replExportStreams,
                project: dir,
                env: {},
                platform: "linux",
            }),
        ).toBe(0)
        expect(replExportStreams.stderr()).toContain("Failed to write export file")
        expect(replExportStreams.stdout()).toContain("Pong!")
    })

    test("--mode auto ignores comments, strings, regexes, inline type-only imports and local effect helpers", async () => {
        const dir = temporaryDir()
        linkEffectNodeModules(dir)
        mkdirSync(join(dir, "node_modules/@neontechspace/fluxerly"), { recursive: true })
        writeFileSync(
            join(dir, "node_modules/@neontechspace/fluxerly/package.json"),
            JSON.stringify({ name: "@neontechspace/fluxerly", type: "module", exports: { ".": "./index.js" } }),
            "utf8",
        )
        writeFileSync(
            join(dir, "node_modules/@neontechspace/fluxerly/index.js"),
            "export const defineBot = (options) => options\n",
            "utf8",
        )
        mkdirSync(join(dir, "game"), { recursive: true })
        writeFileSync(join(dir, "game/effect.ts"), 'export const effectLabel = "spark"\n', "utf8")
        mkdirSync(join(dir, "src"), { recursive: true })
        writeFileSync(join(dir, "src/effect.ts"), 'export const srcEffectLabel = "glow"\n', "utf8")

        writeFileSync(
            join(dir, "bot.ts"),
            `import { defineBot } from "@neontechspace/fluxerly"
import { type Effect, type Scope as ScopeAlias } from "effect"
import { effectLabel } from "./game/effect.ts"
import { srcEffectLabel } from "./src/effect.ts"

// Example: import { Effect } from "effect"
/*
import { defineBot } from "@neontechspace/fluxerly/effect"
*/
const docs = 'import { Effect } from "effect"'
const snippet = \`
import { Effect } from "effect/Effect"
\${/}/.test("}") ? "ok" : "no"}
\`
const tickRegex = /\`/
const afterTick = \`import { Effect } from "effect"\`
const quoteRegex = /["']/
const afterQuote = 'import { Effect } from "effect"'
const escapedRegex = /\\/["']/g
const charClassRegex = /[/"'\`\\]\\\\]/g
const afterCharClass = "import { Effect } from 'effect'"
const fakeImportRegex = /import { Effect } from "effect"/
let count = 4
const dividedInc = String(count++ / 2) + "/" + 'import { Effect } from "effect"'
const dividedDec = String(count-- / 2) + "/" + 'import { Effect } from "effect"'
type UnusedEffect = Effect.Effect<string, never, ScopeAlias>

export const bot = defineBot({
    commands: {
        prefix: "!",
        commands: {
            ping: {
                execute: ({ reply }) =>
                    reply(
                        \`Default \${docs.length + snippet.length + tickRegex.source.length + afterTick.length + quoteRegex.source.length + afterQuote.length + escapedRegex.source.length + charClassRegex.source.length + afterCharClass.length + fakeImportRegex.source.length + dividedInc.length + dividedDec.length}:\${effectLabel}:\${srcEffectLabel}\`,
                    ),
            },
        },
    },
})
`,
            "utf8",
        )
        const streams = captureCliStreams()
        streams.input.end("!ping\n:quit\n")
        expect(await runSimulateCommand([], { ...streams, project: dir, env: {}, platform: "linux" })).toBe(0)
        expect(streams.stdout()).toContain("default mode")
        expect(streams.stdout()).toContain(":spark:glow")

        // Without @neontechspace/fluxerly, local ./game/effect.ts still never triggers effect mode
        const localHelperDir = temporaryDir()
        mkdirSync(join(localHelperDir, "game"), { recursive: true })
        writeFileSync(join(localHelperDir, "game/effect.ts"), 'export const tag = "local-effect"\n', "utf8")
        writeFileSync(
            join(localHelperDir, "bot.ts"),
            `import { defineBot } from ${JSON.stringify(defaultEntryHref)}
import { tag } from "./game/effect.ts"

export const bot = defineBot({
    commands: {
        prefix: "!",
        commands: {
            ping: { execute: ({ reply }) => reply(\`Helper:\${tag}\`) },
        },
    },
})
`,
            "utf8",
        )
        const localHelperStreams = captureCliStreams()
        localHelperStreams.input.end("!ping\n:quit\n")
        expect(
            await runSimulateCommand([], {
                ...localHelperStreams,
                project: localHelperDir,
                env: {},
                platform: "linux",
            }),
        ).toBe(0)
        expect(localHelperStreams.stdout()).toContain("default mode")
        expect(localHelperStreams.stdout()).toContain("Helper:local-effect")

        // Mixed inline type + runtime value import from "effect" still selects effect mode on its own
        const mixedDir = temporaryDir()
        linkEffectNodeModules(mixedDir)
        writeFileSync(
            join(mixedDir, "define-stub.ts"),
            "export const defineBot = <T>(options: T): T => options\n",
            "utf8",
        )
        writeFileSync(
            join(mixedDir, "bot.ts"),
            `import { type Scope, pipe } from "effect"
import { defineBot } from "./define-stub.ts"
type UnusedScope = Scope.Scope

export const bot = defineBot({
    commands: {
        prefix: "!",
        commands: {
            ping: { execute: ({ reply }: { reply: (text: string) => unknown }) => reply(pipe("Mixed Effect", (value) => \`\${value}!\`)) },
        },
    },
})
`,
            "utf8",
        )
        const mixedStreams = captureCliStreams()
        mixedStreams.input.end("!ping\n:quit\n")
        expect(await runSimulateCommand([], { ...mixedStreams, project: mixedDir, env: {}, platform: "linux" })).toBe(0)
        expect(mixedStreams.stdout()).toContain("effect mode")
        expect(mixedStreams.stdout()).toContain("Mixed Effect!")
    })

    test("SIGINT during :reset shuts down the newly booted bot cleanly without leaking it", async () => {
        const dir = temporaryDir()
        const stateKey = "__fluxerlySimulateResetRaceTest"
        const globalState = globalThis as unknown as Record<
            string,
            | {
                  setupCalls: number
                  teardownCalls: number
                  secondSetupStarted: PromiseWithResolvers<void>
                  releaseSecondSetup: PromiseWithResolvers<void>
                  secondTeardownDone: PromiseWithResolvers<void>
              }
            | undefined
        >
        const tracker = {
            setupCalls: 0,
            teardownCalls: 0,
            secondSetupStarted: Promise.withResolvers<void>(),
            releaseSecondSetup: Promise.withResolvers<void>(),
            secondTeardownDone: Promise.withResolvers<void>(),
        }
        globalState[stateKey] = tracker

        try {
            writeFileSync(
                join(dir, "bot.ts"),
                `import { defineBot } from ${JSON.stringify(defaultEntryHref)}

const tracker = globalThis[${JSON.stringify(stateKey)}]

export const bot = defineBot({
    setup: async () => {
        tracker.setupCalls += 1
        if (tracker.setupCalls === 2) {
            tracker.secondSetupStarted.resolve()
            await tracker.releaseSecondSetup.promise
        }
    },
    teardown: () => {
        tracker.teardownCalls += 1
        if (tracker.teardownCalls === 2) tracker.secondTeardownDone.resolve()
    },
    commands: {
        prefix: "!",
        commands: {
            ping: { execute: ({ reply }) => reply("Pong!") },
        },
    },
})
`,
                "utf8",
            )

            const streams = captureCliStreams()
            const running = runSimulateCommand([], { ...streams, project: dir, env: {}, platform: "linux" })
            await new Promise<void>((resolve) => {
                const check = () => {
                    if (streams.stdout().includes("Talking to ")) {
                        streams.output.off("data", check)
                        resolve()
                    }
                }
                streams.output.on("data", check)
                check()
            })

            streams.input.write(":reset\n")
            await tracker.secondSetupStarted.promise
            process.emit("SIGINT")
            expect(await running).toBe(0)
            expect(tracker.teardownCalls).toBe(1)

            // Once the in-flight boot finishes after SIGINT, handleResetCommand must immediately shut down the new bot
            tracker.releaseSecondSetup.resolve()
            await tracker.secondTeardownDone.promise
            expect(tracker.teardownCalls).toBe(2)
            expect(streams.stdout()).not.toContain("Reset world, bot state and recorded session steps")
        } finally {
            delete globalState[stateKey]
        }
    })

    test("SIGINT shuts down cleanly during piped input and in-flight commands and removes its listener", async () => {
        const dir = temporaryDir()
        const started = Promise.withResolvers<void>()
        const marker = Symbol.for("fluxerly.fixture.simulator.hang")
        const signals = globalThis as Record<symbol, unknown>
        signals[marker] = started.resolve
        onTestFinished(() => {
            delete signals[marker]
        })
        const teardownMarker = join(dir, "teardown-ran.txt")
        writeFileSync(
            join(dir, "bot.ts"),
            `import { writeFileSync } from "node:fs"
import { defineBot } from ${JSON.stringify(defaultEntryHref)}

export const bot = defineBot({
    commands: {
        prefix: "!",
        commands: {
            hang: { execute: () => new Promise(() => { globalThis[Symbol.for("fluxerly.fixture.simulator.hang")]() }) },
        },
    },
    teardown: () => {
        writeFileSync(${JSON.stringify(teardownMarker)}, "closed")
    },
})
`,
            "utf8",
        )

        const listenersBefore = process.listenerCount("SIGINT")
        const streams = captureCliStreams()
        const running = runSimulateCommand([], { ...streams, project: dir, env: {}, platform: "linux" })
        // Wait until simulator prints its banner and starts waiting for input, then trigger an in-flight hang and SIGINT
        await new Promise<void>((resolve) => {
            const check = () => {
                if (streams.stdout().includes("Talking to ")) {
                    streams.output.off("data", check)
                    resolve()
                }
            }
            streams.output.on("data", check)
            check()
        })
        streams.input.write("!hang\n")
        await started.promise
        process.emit("SIGINT")

        expect(await running).toBe(0)
        expect(process.listenerCount("SIGINT")).toBe(listenersBefore)
        expect(existsSync(teardownMarker)).toBe(true)
    })

    test("displays full record.error.message and hint on failures and in :logs", async () => {
        const dir = temporaryDir()
        writeDefaultBot(dir, "bot.ts")
        const streams = captureCliStreams()
        streams.input.end([":fault 403", "!ping", ":logs 10", ":quit"].join("\n") + "\n")

        const code = await runSimulateCommand([], { ...streams, project: dir, env: {}, platform: "linux" })
        expect(code).toBe(0)
        const out = streams.stdout()
        expect(out).toContain("[expected] commands.failed")
        expect(out).toContain("Error: MessageError (message.send.rejected):")
        expect(out).toContain("Hint:")
        expect(out).toContain("Send messages")
    })

    test("advances simulated clock with :clock +30s and :clock +5m for cooldowns and schedules in both default and effect modes", async () => {
        for (const mode of ["default", "effect"] as const) {
            const dir = temporaryDir()
            const entry = join(dir, "bot.ts")
            if (mode === "effect") {
                linkEffectNodeModules(dir)
                writeFileSync(
                    entry,
                    `import { Effect } from "effect"
import { defineBot } from ${JSON.stringify(effectEntryHref)}

${seededChannel}
export const bot = defineBot({
    setup: (client) =>
        Effect.asVoid(
            client.schedule(
                Effect.asVoid(client.messages.send("20", "scheduled-tick")),
                { delayMs: 300_000 },
            ),
        ),
    commands: {
        prefix: "!",
        commands: {
            cool: {
                cooldown: { durationMs: 25_000, per: "user" },
                execute: ({ reply }) => Effect.asVoid(reply("cool-ok")),
            },
        },
    },
})
`,
                    "utf8",
                )
            } else {
                writeFileSync(
                    entry,
                    `import { defineBot } from ${JSON.stringify(defaultEntryHref)}

${seededChannel}
export const bot = defineBot({
    setup: (client) => {
        client.schedule(() => client.messages.send("20", "scheduled-tick"), { delayMs: 300_000 })
    },
    commands: {
        prefix: "!",
        commands: {
            cool: {
                cooldown: { durationMs: 25_000, per: "user" },
                execute: ({ reply }) => reply("cool-ok"),
            },
        },
    },
})
`,
                    "utf8",
                )
            }

            const streams = captureCliStreams()
            streams.input.end(
                ["!cool", "!cool", ":clock +30s", "!cool", ":clock +5m", ":clock", ":quit"].join("\n") + "\n",
            )
            const code = await runSimulateCommand([], { ...streams, project: dir, env: {}, platform: "linux" })
            expect(code, `${mode} stderr: ${streams.stderr()}`).toBe(0)
            const out = streams.stdout()
            // First !cool succeeds, second is blocked by 25s cooldown, third succeeds after :clock +30s
            expect(out.match(/cool-ok/g)?.length, mode).toBe(2)
            expect(out, mode).toContain("Advanced simulated clock by +30s")
            expect(out, mode).toContain("Advanced simulated clock by +5m")
            expect(out, mode).toContain("scheduled-tick")
            expect(out, mode).toContain("Simulated clock offset: +5m30s")
        }
    })

    test("supports generalized :fault <status> [METHOD /path], custom simulateWorld / configureSimulate and :reload preserving world", async () => {
        const dir = temporaryDir()
        const entry = join(dir, "bot.ts")
        writeFileSync(
            entry,
            `import { defineBot, orThrow } from ${JSON.stringify(defaultEntryHref)}

export const simulateWorld = {
    guild: { name: "Custom Sandbox Guild" },
}

export function configureSimulate({ world }: { world: { channels: Map<string, unknown> } }) {
    return {
        rest: (rest: { respond: (matcher: string, response: { body: unknown }) => void }) => {
            rest.respond("GET /users/@me", { body: { id: "999", username: "configured-bot", discriminator: "0001", global_name: null, avatar: null, avatar_color: null, flags: 0, bot: true } })
        },
    }
}

export const bot = defineBot({
    commands: {
        prefix: "!",
        commands: {
            version: { execute: ({ reply }) => reply("v1") },
            guild: {
                execute: async ({ client, message, reply }) => {
                    const g = await client.guilds.fetch(message.guildId!)
                    if (g.isErr()) return reply(\`guild-err:\${g.error.status ?? g.error.reason}\`)
                    return reply(\`guild:\${g.value.name}\`)
                },
            },
            me: {
                execute: async ({ client, reply }) => {
                    const self = orThrow(await client.users.fetchSelf())
                    return reply(\`self:\${self.username}\`)
                },
            },
        },
    },
})
`,
            "utf8",
        )

        const streams = captureCliStreams()
        // Run initial commands, arm generalized 500 fault on GET /guilds/:id, then update bot on disk and :reload
        const running = runSimulateCommand([], { ...streams, project: dir, env: {}, platform: "linux" })
        await new Promise<void>((resolve) => {
            const check = () => {
                if (streams.stdout().includes("Custom Sandbox Guild")) {
                    streams.output.off("data", check)
                    resolve()
                }
            }
            streams.output.on("data", check)
            check()
        })

        streams.input.write(
            "!version\n!guild\n!me\n:fault 404 GET /guilds/:id\n!guild\n:fault 500 GET /guilds/:id\n!guild\n",
        )
        await new Promise<void>((resolve) => {
            const check = () => {
                const text = streams.stdout()
                if (text.includes("guild-err:") && text.split("guild:Custom Sandbox Guild").length >= 3) {
                    streams.output.off("data", check)
                    resolve()
                }
            }
            streams.output.on("data", check)
            check()
        })

        // Edit the bot file on disk to change !version reply from v1 to v2, then trigger :reload
        const updatedSource = readFileSync(entry, "utf8").replace('reply("v1")', 'reply("v2")')
        writeFileSync(entry, updatedSource, "utf8")
        streams.input.write(":reload\n!version\n:world\n:quit\n")
        streams.input.end()

        expect(await running).toBe(0)
        const out = streams.stdout()
        expect(out).toContain("guild:Custom Sandbox Guild")
        expect(out).toContain("self:configured-bot")
        expect(out).toContain("The next GET /guilds/:id fails with HTTP 404")
        expect(out).toContain("The next GET /guilds/:id fails with HTTP 500")
        expect(out).toContain("guild-err:")
        expect(out).toContain("world preserved")
        expect(out).toContain("v1")
        expect(out).toContain("v2")
        expect(out).toContain("Guild: Custom Sandbox Guild")
    })

    test.each(["default", "effect"] as const)(
        "%s replays the world factory, replacement world and async REST fixtures before setup",
        async (mode) => {
            const dir = temporaryDir()
            const effect = mode === "effect"
            if (effect) linkEffectNodeModules(dir)
            const testingImportSpecifier = effect ? effectTestingHref : defaultTestingHref
            const entry = join(dir, "bot.ts")
            writeFileSync(
                entry,
                `import { defineBot${effect ? "" : ", orThrow"} } from ${JSON.stringify(effect ? effectEntryHref : defaultEntryHref)}
import type { createTestWorld as seed, TestWorld, TestRest } from ${JSON.stringify(testingImportSpecifier)}

export async function simulateWorld({ createTestWorld }: { createTestWorld: typeof seed }) {
    return createTestWorld({ guild: { name: "seed" } })
}

export async function configureSimulate({ world }: { world: TestWorld }) {
    return {
        world: { guild: { name: world.guild.name + "-configured", id: "98765" } },
        async rest(rest: TestRest, active: TestWorld) {
            await Promise.resolve()
            rest.respond("GET /users/@me", { body: { ...active.botUser, username: "mock-" + active.guild.name } })
        },
    }
}

export default defineBot({
    setup: ${effect ? "(client) => client.users.fetchSelf()" : "async (client) => orThrow(await client.users.fetchSelf())"},
    commands: { prefix: "!", commands: {
        who: { execute: ({ state, message, reply }) => reply(state.username + "@" + message.guildId) },
    } },
})
`,
            )
            const streams = captureCliStreams()
            streams.input.end("!who\n")
            const code = await runSimulateCommand(["--mode", mode, "--strict", "--export", "session.test.ts"], {
                ...streams,
                project: dir,
                testingImportSpecifier,
            })
            expect(code, streams.stderr()).toBe(0)
            expect(streams.stdout()).toContain("mock-seed-configured@98765")
            const output = join(dir, "session.test.ts")
            await executeExportedTest(dir, output)
            typecheckExportedPair(dir, entry, output)
        },
    )

    test("replays an already constructed TestWorld under strict TypeScript", async () => {
        const dir = temporaryDir()
        const entry = join(dir, "bot.ts")
        writeFileSync(
            entry,
            `import { defineBot } from ${JSON.stringify(defaultEntryHref)}
import { createTestWorld } from ${JSON.stringify(defaultTestingHref)}
export const simulateWorld = createTestWorld({ guild: { id: "98765" } })
export const bot = defineBot({ commands: { prefix: "!", commands: {
    who: { execute: ({ message, reply }) => reply(String(message.guildId)) },
} } })`,
        )
        const streams = captureCliStreams()
        streams.input.end("!who\n")
        const code = await runSimulateCommand(["--strict", "--export", "session.test.ts"], {
            ...streams,
            project: dir,
            testingImportSpecifier: defaultTestingHref,
        })
        expect(code, streams.stderr()).toBe(0)
        expect(streams.stdout()).toContain("98765")
        const output = join(dir, "session.test.ts")
        await executeExportedTest(dir, output)
        typecheckExportedPair(dir, entry, output)
    })

    test.each([
        ["effect", "export const simulateWorld = seed", ":reload\n"],
        ["effect", "export function configureSimulate() { return seed }", ""],
        ["default", "export function configureSimulate({createTestWorld}) { return createTestWorld(seed) }", ""],
        [
            "default",
            "bot.world = seed\nexport function configureSimulate({world}) { return { bot: makeBot(world.guild.id) } }",
            "",
        ],
        [
            "effect",
            "export function configureSimulate({createTestWorld}) { return { bot: makeBot('configured'), world: createTestWorld(seed) } }",
            "",
        ],
    ])("%s replays JavaScript fixtures from %s", async (mode, setup, reload) => {
        const dir = temporaryDir()
        if (mode === "effect") linkEffectNodeModules(dir)
        writeFileSync(
            join(dir, "bot.mjs"),
            `const seed = { guild: { id: "98765" } }
function makeBot(label) {
    return { commands: { prefix: "!", commands: {
        who: { execute: ({ message, reply }) => reply(label + "@" + message.guildId) },
    } } }
}
export const bot = makeBot("entry")
${setup}`,
        )
        const streams = captureCliStreams()
        streams.input.end(reload + "!who\n:export session.test.mjs\n")
        const code = await runSimulateCommand(["--mode", mode, "--strict"], {
            ...streams,
            project: dir,
            testingImportSpecifier: mode === "effect" ? effectTestingHref : defaultTestingHref,
        })
        expect(code, streams.stderr()).toBe(0)
        expect(streams.stdout()).toContain("@98765")
        await executeExportedTest(dir, join(dir, "session.test.mjs"))
    })

    test("executes +1h and +24h clock jumps quickly and rejects jumps over 24h in default and effect modes", async () => {
        for (const mode of ["default", "effect"] as const) {
            const dir = temporaryDir()
            if (mode === "default") writeDefaultBot(dir, "bot.ts")
            else writeEffectBot(dir, "bot.ts")

            const streams = captureCliStreams()
            streams.input.end(
                [":clock +1h", ":clock +24h", ":clock +25h", ":clock +365d", ":clock", ":quit"].join("\n") + "\n",
            )
            const started = performance.now()
            const code = await runSimulateCommand([], {
                ...streams,
                project: dir,
                env: {},
                platform: "linux",
            })
            const elapsedMs = performance.now() - started

            expect(code, `${mode} stderr: ${streams.stderr()}`).toBe(0)
            expect(elapsedMs, `${mode} +1h/+24h took ${elapsedMs.toFixed(1)}ms`).toBeLessThan(4_000)
            const out = streams.stdout()
            expect(out, mode).toContain("Advanced simulated clock by +1h")
            expect(out, mode).toContain("Advanced simulated clock by +1d")
            expect(out, mode).toContain("Simulated clock offset: +1d1h")
            expect(streams.stderr(), mode).toContain('Invalid duration "+25h"')
            expect(streams.stderr(), mode).toContain('Invalid duration "+365d"')
            expect(streams.stderr(), mode).toContain("up to 1d")
        }
    })

    test("exported default and effect tests combining :clock with :fault 429 and :fault 500 compile strictly under tsc and execute cleanly", async () => {
        for (const mode of ["default", "effect"] as const) {
            const dir = temporaryDir()
            const entry = join(dir, "bot.ts")
            if (mode === "effect") {
                linkEffectNodeModules(dir)
                writeFileSync(
                    entry,
                    `import { Effect } from "effect"
import { defineBot } from ${JSON.stringify(effectEntryHref)}

${seededChannel}
export const bot = defineBot({
    setup: (client) =>
        Effect.asVoid(
            client.schedule(
                Effect.asVoid(client.messages.send("20", "scheduled-tick")),
                { delayMs: 300_000 },
            ),
        ),
    commands: {
        prefix: "!",
        commands: {
            ping: { execute: ({ reply }) => Effect.asVoid(reply("Effect Pong!")) },
            cool: {
                cooldown: { durationMs: 25_000, per: "user" },
                execute: ({ reply }) => Effect.asVoid(reply("cool-ok")),
            },
            guild: {
                execute: ({ client, message, reply }) =>
                    Effect.gen(function* () {
                        const guild = yield* client.guilds.fetch(message.guildId!)
                        yield* reply(\`guild:\${guild.name}\`)
                    }),
            },
        },
    },
})
`,
                    "utf8",
                )
            } else {
                writeFileSync(
                    entry,
                    `import { defineBot, orThrow } from ${JSON.stringify(defaultEntryHref)}

${seededChannel}
export const bot = defineBot({
    setup: (client) => {
        client.schedule(() => client.messages.send("20", "scheduled-tick"), { delayMs: 300_000 })
    },
    commands: {
        prefix: "!",
        commands: {
            ping: { execute: ({ reply }) => reply("Default Pong!") },
            cool: {
                cooldown: { durationMs: 25_000, per: "user" },
                execute: ({ reply }) => reply("cool-ok"),
            },
            guild: {
                execute: async ({ client, message, reply }) => {
                    const guild = orThrow(await client.guilds.fetch(message.guildId!))
                    return reply(\`guild:\${guild.name}\`)
                },
            },
        },
    },
})
`,
                    "utf8",
                )
            }

            const scriptPath = join(dir, "clock-fault.sim")
            writeFileSync(
                scriptPath,
                [
                    "!cool",
                    "!cool",
                    ":fault 429",
                    "!ping",
                    ":fault 500 GET /guilds/:id",
                    "!guild",
                    ":clock +30s",
                    "!cool",
                    ":clock +5m",
                    ":quit",
                ].join("\n"),
                "utf8",
            )

            const streams = captureCliStreams()
            const code = await runSimulateCommand(["--script", "clock-fault.sim", "--export", "session.test.ts"], {
                ...streams,
                project: dir,
                env: {},
                platform: "linux",
                testingImportSpecifier: mode === "effect" ? effectTestingHref : defaultTestingHref,
            })
            expect(code, `${mode} stderr: ${streams.stderr()}`).toBe(0)
            expect(streams.stderr(), mode).toBe("")
            expect(streams.stdout(), mode).toContain("guild:Fixture Guild")
            expect(streams.stdout(), mode).toContain("scheduled-tick")

            const exportedPath = join(dir, "session.test.ts")
            expect(existsSync(exportedPath), mode).toBe(true)

            // Verify strict TypeScript compilation (strict + exactOptionalPropertyTypes + noUncheckedIndexedAccess + noUnusedLocals)
            typecheckExportedPair(dir, entry, exportedPath)

            // Verify exported test executes cleanly with zero deadlock on combined :clock + :fault 429 / 500
            await executeExportedTest(dir, exportedPath)
        }

        // Also verify an Effect defineBot with Config.Redacted token and a service Layer compiles strictly under tsc
        const layeredDir = temporaryDir()
        linkEffectNodeModules(layeredDir)
        const layeredBot = join(layeredDir, "bot.ts")
        writeFileSync(
            layeredBot,
            `import { Config, Context, Effect, Layer } from "effect"
import { defineBot } from ${JSON.stringify(effectEntryHref)}

class Greeter extends Context.Service<Greeter, { readonly greet: () => string }>()("Greeter") {}

export const bot = defineBot({
    token: Config.Redacted("FLUXER_BOT_TOKEN"),
    layer: Layer.succeed(Greeter, { greet: () => "Hello from Layer" }),
    commands: {
        prefix: "!",
        commands: {
            hi: {
                execute: ({ reply }) =>
                    Effect.gen(function* () {
                        const greeter = yield* Greeter
                        yield* reply(greeter.greet())
                    }),
            },
        },
    },
})
`,
            "utf8",
        )
        const layeredExport = join(layeredDir, "layered.test.ts")
        writeFileSync(
            layeredExport,
            generateSimulateTest({
                mode: "effect",
                botImportPath: "./bot.ts",
                botExportKind: "named",
                steps: [
                    { kind: "say", stepVar: "step1", persona: "owner", content: "!hi", replies: ["Hello from Layer"] },
                ],
                failureCodes: [],
                testingImportSpecifier: effectTestingHref,
            }),
            "utf8",
        )
        typecheckExportedPair(layeredDir, layeredBot, layeredExport)
        await executeExportedTest(layeredDir, layeredExport)
    })

    test("exported .mjs files with :clock emit valid JavaScript passing node --check and execution in both default and effect modes", async () => {
        for (const mode of ["default", "effect"] as const) {
            const dir = temporaryDir()
            const entry = join(dir, "bot.mjs")
            if (mode === "effect") {
                linkEffectNodeModules(dir)
                writeFileSync(
                    entry,
                    `import { Effect } from "effect"
import { defineBot } from ${JSON.stringify(effectEntryHref)}

${seededChannel}
export const bot = defineBot({
    setup: (client) =>
        Effect.asVoid(
            client.schedule(
                Effect.asVoid(client.messages.send("20", "mjs-scheduled")),
                { delayMs: 300_000 },
            ),
        ),
    commands: {
        prefix: "!",
        commands: {
            ping: { execute: ({ reply }) => Effect.asVoid(reply("Mjs Effect Pong!")) },
            cool: {
                cooldown: { durationMs: 25_000, per: "user" },
                execute: ({ reply }) => Effect.asVoid(reply("mjs-cool-ok")),
            },
        },
    },
    events: {
        messageReactionAdd: ({ event, client }) =>
            Effect.asVoid(client.messages.send(event.channelId, { content: \`mjs-rx:\${event.emoji.name}\` })),
    },
})
`,
                    "utf8",
                )
            } else {
                writeFileSync(
                    entry,
                    `import { defineBot } from ${JSON.stringify(defaultEntryHref)}

${seededChannel}
export const bot = defineBot({
    setup: (client) => {
        client.schedule(() => client.messages.send("20", "mjs-scheduled"), { delayMs: 300_000 })
    },
    commands: {
        prefix: "!",
        commands: {
            ping: { execute: ({ reply }) => reply("Mjs Default Pong!") },
            cool: {
                cooldown: { durationMs: 25_000, per: "user" },
                execute: ({ reply }) => reply("mjs-cool-ok"),
            },
        },
    },
    events: {
        messageReactionAdd: ({ event, client }) =>
            client.messages.send(event.channelId, { content: \`mjs-rx:\${event.emoji.name}\` }),
    },
})
`,
                    "utf8",
                )
            }

            const scriptPath = join(dir, "clock-mjs.sim")
            writeFileSync(
                scriptPath,
                [
                    "!cool",
                    "!cool",
                    ":react last 👍",
                    ":fault 429",
                    "!ping",
                    ":clock +30s",
                    "!cool",
                    ":clock +5m",
                    ":export",
                    ":quit",
                ].join("\n"),
                "utf8",
            )

            const streams = captureCliStreams()
            const code = await runSimulateCommand(
                ["bot.mjs", "--script", "clock-mjs.sim", "--export", "session.test.mjs"],
                {
                    ...streams,
                    project: dir,
                    env: {},
                    platform: "linux",
                    testingImportSpecifier: mode === "effect" ? effectTestingHref : defaultTestingHref,
                },
            )
            expect(code, `${mode} stderr: ${streams.stderr()}`).toBe(0)
            expect(streams.stderr(), mode).toBe("")

            const exportedPath = join(dir, "session.test.mjs")
            expect(existsSync(exportedPath), mode).toBe(true)
            const exportedSource = readFileSync(exportedPath, "utf8")
            expect(exportedSource, mode).not.toContain(": number")
            expect(exportedSource, mode).not.toContain(": Set<string>")
            expect(exportedSource, mode).not.toContain("ReturnType<")
            expect(exportedSource, mode).not.toContain("<A, E>")
            expect(exportedSource, mode).not.toContain("Effect.Effect<")
            expect(exportedSource, mode).not.toContain("new Promise<void>")
            expect(exportedSource, mode).not.toContain("as Parameters<")
            expect(exportedSource, mode).not.toContain("botRest: unknown")

            // Stdout :export from a .mjs entry also defaults to JS syntax
            const stdoutText = streams.stdout()
            expect(stdoutText, mode).not.toContain(": number")
            expect(stdoutText, mode).not.toContain("<A, E>")
            expect(stdoutText, mode).not.toContain("as Parameters<")

            // Verify Node's JavaScript parser accepts the exported .mjs file without any TS syntax
            const checkRun = spawnSync(process.execPath, ["--check", exportedPath], {
                cwd: dir,
                encoding: "utf8",
                timeout: 30_000,
            })
            expect(
                checkRun.status,
                `${mode} node --check failed\nstdout:\n${checkRun.stdout}\nstderr:\n${checkRun.stderr}`,
            ).toBe(0)

            // Execute the exported .mjs test (and run node --test when dist is up to date)
            await executeExportedTest(dir, exportedPath)
        }
    })

    test("exported .test.ts from plain-object TS bots without defineBot compiles strictly under tsc --noEmit and executes", async () => {
        for (const mode of ["default", "effect"] as const) {
            const dir = temporaryDir()
            const entry = join(dir, "bot.ts")
            if (mode === "effect") {
                linkEffectNodeModules(dir)
                writeFileSync(
                    entry,
                    `import { Effect } from "effect"

export const bot = {
    commands: {
        prefix: "!",
        commands: {
            ping: {
                execute: ({ reply }: { reply: (text: string) => Effect.Effect<unknown, unknown> }) =>
                    Effect.asVoid(reply("Plain Effect Pong!")),
            },
        },
    },
}
`,
                    "utf8",
                )
            } else {
                writeFileSync(
                    entry,
                    `export const bot = {
    commands: {
        prefix: "!",
        commands: {
            ping: {
                execute: ({ reply }: { reply: (text: string) => unknown }) => reply("Plain Default Pong!"),
            },
        },
    },
}
`,
                    "utf8",
                )
            }

            const scriptPath = join(dir, "plain.sim")
            writeFileSync(scriptPath, ["!ping", ":clock +30s", ":fault 429", "!ping", ":quit"].join("\n"), "utf8")

            const streams = captureCliStreams()
            const code = await runSimulateCommand(["--script", "plain.sim", "--export", "plain.test.ts"], {
                ...streams,
                project: dir,
                env: {},
                platform: "linux",
                testingImportSpecifier: mode === "effect" ? effectTestingHref : defaultTestingHref,
            })
            expect(code, `${mode} stderr: ${streams.stderr()}`).toBe(0)
            expect(streams.stderr(), mode).toBe("")

            const exportedPath = join(dir, "plain.test.ts")
            expect(existsSync(exportedPath), mode).toBe(true)

            typecheckExportedPair(dir, entry, exportedPath)
            await executeExportedTest(dir, exportedPath)
        }

        // Plain-object TS bot with invalid boolean cache compiles under tsc and still fails at runtime
        const invalidCacheDir = temporaryDir()
        const invalidCacheBot = join(invalidCacheDir, "bot.ts")
        writeFileSync(
            invalidCacheBot,
            `export const bot = { cache: true, commands: { prefix: "!", commands: {} } }\n`,
            "utf8",
        )
        const invalidCacheTest = join(invalidCacheDir, "invalid-cache.test.ts")
        writeFileSync(
            invalidCacheTest,
            generateSimulateTest({
                mode: "default",
                botImportPath: "./bot.ts",
                botExportKind: "named",
                steps: [],
                failureCodes: [],
                testingImportSpecifier: defaultTestingHref,
            }),
            "utf8",
        )
        typecheckExportedPair(invalidCacheDir, invalidCacheBot, invalidCacheTest)
        await expect(executeExportedTest(invalidCacheDir, invalidCacheTest)).rejects.toThrow(
            /Cache settings must be an object/,
        )
    })
})

test("silence is explained at once, and why adds to it without asking the bot again", async () => {
    const project = temporaryDir()
    writeFileSync(
        join(project, "bot.js"),
        `
export let calls=0
export const bot={commands:{
    prefix:()=>{calls++;return "!"},
    onReject:"silent",
    commands:{
        ping:{execute:({reply})=>reply("Pong!")},
        guard:{guard:()=>({deny:"Use another channel"}), execute:()=>{}},
        wait:{cooldown:{durationMs:60000},execute:()=>{}}
    }
}}`,
    )
    const streams = captureCliStreams()
    streams.input.end("ping\n:why\n:why\n!pign\n:why\n!guard\n:why\n!wait\n!wait\n:why\n:reset\n:why\n")
    expect(await runSimulateCommand([], { ...streams, project, env: {} })).toBe(0)
    const text = streams.stdout()
    expect(text).toMatch(/No answer\. .*! prefix\. Try !ping/)
    expect(text).toContain("The bot did not try to answer")
    expect(text).toMatch(/Unknown command pign[\s\S]+Try !ping/)
    expect(text).toContain("Use another channel")
    expect(text).toContain("cooldown")
    expect(text).toContain("Send a message first")
    const loaded = await import(pathToFileURL(join(project, "bot.js")).href)
    expect(loaded.calls).toBe(5)
})

test.each(["default", "effect"] as const)(
    "an exported %s expectation fails until the intended reply arrives",
    async (mode) => {
        const project = temporaryDir()
        if (mode === "effect") linkEffectNodeModules(project)
        const execute = mode === "effect" ? "Effect.void" : "undefined"
        const body = `${mode === "effect" ? 'import {Effect} from "effect"' : ""}
    export const bot={commands:{prefix:"!",commands:{ping:{execute:({reply})=>${execute}}}}}`
        const bot = join(project, "bot.js")
        writeFileSync(bot, body)
        writeFileSync(join(project, "check.sim"), '!ping\n:expect reply "Pong!"\n')
        const streams = captureCliStreams()
        const result = await runSimulateCommand(
            ["--mode", mode, "--strict", "--json", "--script", "check.sim", "--export", "reply.test.js"],
            {
                ...streams,
                project,
                env: {},
                testingImportSpecifier: mode === "effect" ? effectTestingHref : defaultTestingHref,
            },
        )
        expect(result).toBe(1)
        expect(JSON.parse(streams.stdout())).toMatchObject({
            steps: [{ line: 1 }, { expectation: { reply: "Pong!", passed: false } }],
            errors: [{ line: 2 }],
        })
        const source = readFileSync(join(project, "reply.test.js"), "utf8")
        await expect(runExportedTest(join(project, "before.mjs"), source)).rejects.toMatchObject({
            code: "ERR_ASSERTION",
        })
        writeFileSync(join(project, "fixed.js"), body.replace(`=>${execute}`, '=>reply("Pong!")'))
        await runExportedTest(join(project, "after.mjs"), source.replace("./bot.js", "./fixed.js"))
    },
)
