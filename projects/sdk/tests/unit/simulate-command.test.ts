import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { describe, expect, test } from "vitest"
import { runSimulateCommand } from "../../src/internal/simulate-command.js"
import { generateSimulateTest, relativeBotImportPath } from "../../src/internal/simulate-export.js"
import { builtSdkProblem } from "../support/built-sdk.js"
import { captureCliStreams, sdkRoot, useTempDirs } from "../support/cli-harness.js"

const temporaryDir = useTempDirs("fluxerly-simulate-test-")

const defaultEntryHref = pathToFileURL(join(sdkRoot, "src/index.ts")).href
const effectEntryHref = pathToFileURL(join(sdkRoot, "src/effect.ts")).href
const defaultTestingHref = pathToFileURL(join(sdkRoot, "src/testing.ts")).href
const effectTestingHref = pathToFileURL(join(sdkRoot, "src/effect-testing.ts")).href
const defaultDistEntryHref = pathToFileURL(join(sdkRoot, "dist/index.js")).href
const effectDistEntryHref = pathToFileURL(join(sdkRoot, "dist/effect.js")).href
const defaultDistTestingHref = pathToFileURL(join(sdkRoot, "dist/testing.js")).href
const effectDistTestingHref = pathToFileURL(join(sdkRoot, "dist/effect-testing.js")).href

function linkEffectNodeModules(dir: string): void {
    const target = join(dir, "node_modules")
    mkdirSync(target, { recursive: true })
    const effectPkg = join(sdkRoot, "node_modules/effect")
    if (existsSync(effectPkg) && !existsSync(join(target, "effect"))) {
        symlinkSync(effectPkg, join(target, "effect"), "dir")
    }
}

/**
 * Execute an exported node:test file end-to-end. Runs in-process through Vitest's module loader so it works before
 * dist/ is built, and additionally verifies real `node --test` execution whenever dist/ is up to date
 */
async function executeExportedTest(dir: string, testFile: string): Promise<void> {
    const source = readFileSync(testFile, "utf8")
    const harnessFile = join(dir, "_node-test-capture.mjs")
    writeFileSync(
        harnessFile,
        `export const capturedTests = []\nexport function test(name, fn) { capturedTests.push({ name, fn }) }\n`,
        "utf8",
    )
    const runnableFile = `${testFile}.run.ts`
    writeFileSync(
        runnableFile,
        source.replace('from "node:test"', `from ${JSON.stringify(pathToFileURL(harnessFile).href)}`),
        "utf8",
    )
    const harness = (await import(pathToFileURL(harnessFile).href)) as {
        readonly capturedTests: { readonly name: string; readonly fn: () => Promise<void> }[]
    }
    harness.capturedTests.length = 0
    await import(pathToFileURL(runnableFile).href)
    expect(harness.capturedTests.length).toBe(1)
    for (const entry of harness.capturedTests) await entry.fn()

    if (builtSdkProblem(sdkRoot) === undefined) {
        const distTestFile = `${testFile}.dist.ts`
        const distBotFile = join(dir, "bot.dist.ts")
        const botSource = readFileSync(join(dir, "bot.ts"), "utf8")
            .replaceAll(defaultEntryHref, defaultDistEntryHref)
            .replaceAll(effectEntryHref, effectDistEntryHref)
        writeFileSync(distBotFile, botSource, "utf8")
        const distSource = source
            .replaceAll(defaultTestingHref, defaultDistTestingHref)
            .replaceAll(effectTestingHref, effectDistTestingHref)
            .replaceAll("/bot.ts", "/bot.dist.ts")
            .replaceAll("./bot.ts", "./bot.dist.ts")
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
            client.messages.send(event.guildId, { content: \`welcome:\${event.username}\` }),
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
        expect(out).toContain("Armed one-shot HTTP 429 fault")
        expect(out).toContain("Cleared armed 403 fault")
        expect(out).toContain("welcome:newcomer")

        const exportedPath = join(dir, "tests/session.test.ts")
        expect(existsSync(exportedPath)).toBe(true)
        const exportedSource = readFileSync(exportedPath, "utf8")
        // :reset cleared the earlier !ping, and :react last uses a symbolic reference to step1[0]
        expect(exportedSource).toContain('import { bot } from "../bot.ts"')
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
        expect(streams.stdout()).toContain("[failure] commands.failed")

        const exportedPath = join(dir, "effect-session.test.ts")
        expect(existsSync(exportedPath)).toBe(true)
        const exportedSource = readFileSync(exportedPath, "utf8")
        expect(exportedSource).toContain('import { Effect } from "effect"')
        expect(exportedSource).toContain("const step2Target = step1[0]")
        expect(exportedSource).toContain('["commands.failed"]')

        await executeExportedTest(dir, exportedPath)
    })

    test("generateSimulateTest and relativeBotImportPath format default and named exports cleanly", () => {
        expect(relativeBotImportPath("/proj/src/bot.ts", "/proj/tests/bot.test.ts")).toBe("../src/bot.ts")
        expect(relativeBotImportPath("/proj/bot.js", "/proj/bot.test.js")).toBe("./bot.js")
        expect(relativeBotImportPath("/proj/bot.js")).toBe("./bot.js")
        // Dot-prefixed directories stay relative specifiers instead of bare package names
        expect(relativeBotImportPath("/proj/.bots/bot.ts", "/proj/bot.test.ts")).toBe("./.bots/bot.ts")
        expect(relativeBotImportPath("/proj/..bots/bot.ts", "/proj/bot.test.ts")).toBe("./..bots/bot.ts")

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
        expect(code).toBe(0)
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
                    if (streams.stdout().includes("Simulating ")) {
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
        const teardownMarker = join(dir, "teardown-ran.txt")
        writeFileSync(
            join(dir, "bot.ts"),
            `import { writeFileSync } from "node:fs"
import { defineBot } from ${JSON.stringify(defaultEntryHref)}

export const bot = defineBot({
    commands: {
        prefix: "!",
        commands: {
            hang: { execute: () => new Promise(() => {}) },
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
                if (streams.stdout().includes("Simulating ")) {
                    streams.output.off("data", check)
                    resolve()
                }
            }
            streams.output.on("data", check)
            check()
        })
        streams.input.write("!hang\n")
        await new Promise((resolve) => setTimeout(resolve, 40))
        process.emit("SIGINT")

        expect(await running).toBe(0)
        expect(process.listenerCount("SIGINT")).toBe(listenersBefore)
        expect(existsSync(teardownMarker)).toBe(true)
    })
})
