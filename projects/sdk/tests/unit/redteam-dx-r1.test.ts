import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { request as httpRequest } from "node:http"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { Cause, Config, Context, Effect, Exit, Layer } from "effect"
import { describe, expect, test, vi } from "vitest"
import {
    ApplicationError,
    ChannelType,
    ConfigurationError,
    Permissions,
    SdkDefect,
    commands as defaultCommands,
    createClient,
    defineBot,
    guards as defaultGuards,
} from "../../src/index.js"
import {
    commands as nativeCommands,
    defineBot as defineNativeBot,
    guards as nativeGuards,
    runBot as runNativeBot,
} from "../../src/effect.js"
import {
    TestTimeoutError,
    UnhandledTestFailuresError,
    createDryRunTransport,
    createFixtures,
    createTestBot as createDefaultTestBot,
    createTestClient as createDefaultTestClient,
    createTestWorld,
} from "../../src/testing.js"
import { createTestBot as createNativeTestBot, runTestBot as runNativeTestBot } from "../../src/effect-testing.js"
import {
    normalizeRestRoute,
    profileRestTurn,
    runDevCommand,
    type DevServerInfo,
} from "../../src/internal/dev-command.js"
import { inspectBotPermissions, runInvite } from "../../src/internal/invite-command.js"
import { runSimulateCommand } from "../../src/internal/simulate-command.js"
import { generateSimulateTest } from "../../src/internal/simulate-export.js"
import { hostedDiscoveryDocument, hostedDiscoveryUrl } from "../../src/internal/testing/discovery.js"
import { captureCliStreams, runExportedTest, sdkRoot, useTempDirs } from "../support/cli-harness.js"
import { fixtureHost } from "../support/loopback.js"

const temporaryDir = useTempDirs("fluxerly-redteam-dx-r1-")
const defaultEntryHref = pathToFileURL(join(sdkRoot, "src/index.ts")).href
const effectEntryHref = pathToFileURL(join(sdkRoot, "src/effect.ts")).href
const defaultTestingHref = pathToFileURL(join(sdkRoot, "src/testing.ts")).href
const effectTestingHref = pathToFileURL(join(sdkRoot, "src/effect-testing.ts")).href

class AppStore extends Context.Service<AppStore, { readonly value: string }>()("RedTeamAppStore") {}
const AppStoreLive = Layer.succeed(AppStore, { value: "from-app-layer" })

function linkEffectNodeModules(dir: string): void {
    const target = join(dir, "node_modules")
    mkdirSync(target, { recursive: true })
    const effectPkg = join(sdkRoot, "node_modules/effect")
    if (existsSync(effectPkg) && !existsSync(join(target, "effect"))) {
        symlinkSync(effectPkg, join(target, "effect"), "dir")
    }
}

function rawHttpRequest(options: {
    readonly host: string
    readonly port: number
    readonly path: string
    readonly method: string
    readonly headers?: Readonly<Record<string, string>>
    readonly body?: string
}): Promise<{ readonly status: number; readonly body: string }> {
    return new Promise((resolve, reject) => {
        const req = httpRequest(
            {
                hostname: options.host,
                port: options.port,
                path: options.path,
                method: options.method,
                headers: options.headers,
            },
            (res) => {
                const chunks: Buffer[] = []
                res.on("data", (chunk: Buffer) => chunks.push(chunk))
                res.on("end", () => {
                    resolve({
                        status: res.statusCode ?? 0,
                        body: Buffer.concat(chunks).toString("utf8"),
                    })
                })
                res.on("error", reject)
            },
        )
        req.on("error", reject)
        if (options.body !== undefined) req.write(options.body)
        req.end()
    })
}

describe("Task 1: TestWorld role creation position matches Fluxer", () => {
    test("POST /guilds/:guildId/roles creates roles at position 1 below bot role under enforcePermissions", async () => {
        const world = createTestWorld({ botPermissions: Permissions.ManageRoles })
        await using test = createDefaultTestClient({ world })
        await test.ready()
        const { client } = test
        const guildId = world.guild.id
        const targetId = world.personas.member.user.id

        const created = await client.roles.create(guildId, { name: "Helper" })
        expect(created.isOk()).toBe(true)
        if (created.isErr()) return
        expect(created.value.position).toBe(1)

        // Because the created role is below the bot's default role (position 3), edit/assign/delete all succeed
        const edited = await client.roles.edit(created.value, { name: "Trial Helper" })
        expect(edited.isOk()).toBe(true)

        const assigned = await client.members.addRole({ guildId, userId: targetId }, created.value.id)
        expect(assigned.isOk()).toBe(true)

        const deleted = await client.roles.delete(created.value)
        expect(deleted.isOk()).toBe(true)
    })
})

describe("Task 2: createDryRunTransport write routes decode cleanly through a real createClient", () => {
    test("channels.create, threads.createFromMessage, threads.createPost, threads.edit and members.editSelf all decode", async () => {
        const dryRun = createDryRunTransport({
            fetch: async (url) => {
                if (url === hostedDiscoveryUrl) return Response.json(hostedDiscoveryDocument)
                return Response.json({ code: "NOT_FOUND", message: "not found" }, { status: 404 })
            },
        })
        const client = createClient({
            token: "dry-run-test-token",
            transport: dryRun,
        })
        try {
            const guildId = "100000000000000001"
            const channelId = "100000000000000002"
            const messageId = "100000000000000003"
            const forumChannelId = "100000000000000004"
            const threadId = "100000000000000005"

            // 1. POST /guilds/:id/channels returns HTTP 200
            const createdChannel = await client.channels.create(guildId, {
                name: "announcements",
                type: ChannelType.Text,
            })
            expect(createdChannel.isOk(), createdChannel.isErr() ? String(createdChannel.error) : "").toBe(true)
            if (createdChannel.isOk()) {
                expect(createdChannel.value.name).toBe("announcements")
                expect(createdChannel.value.guildId).toBe(guildId)
            }

            // 2. POST /channels/:id/messages/:messageId/threads sets id === messageId
            const fromMessage = await client.threads.createFromMessage(
                { channelId, id: messageId },
                { name: "discussion" },
            )
            expect(fromMessage.isOk(), fromMessage.isErr() ? String(fromMessage.error) : "").toBe(true)
            if (fromMessage.isOk()) {
                expect(fromMessage.value.id).toBe(messageId)
                expect(fromMessage.value.parentId).toBe(channelId)
                expect(fromMessage.value.name).toBe("discussion")
            }

            // 3. POST /channels/:id/threads with body.message (forum post) includes starter message with channel_id === thread.id
            const forumPost = await client.threads.createPost(forumChannelId, {
                name: "release-notes",
                message: { content: "Starter forum body" },
            })
            expect(forumPost.isOk(), forumPost.isErr() ? String(forumPost.error) : "").toBe(true)
            if (forumPost.isOk()) {
                expect(forumPost.value.thread.name).toBe("release-notes")
                expect(forumPost.value.message.channelId).toBe(forumPost.value.thread.id)
                expect(forumPost.value.message.content).toBe("Starter forum body")
            }

            // 4. PATCH /channels/:id with thread fields returns thread_metadata
            const editedThread = await client.threads.edit(threadId, {
                archived: true,
                locked: true,
                autoArchiveMinutes: 60,
            })
            expect(editedThread.isOk(), editedThread.isErr() ? String(editedThread.error) : "").toBe(true)
            if (editedThread.isOk()) {
                expect(editedThread.value.id).toBe(threadId)
                expect(editedThread.value.archived).toBe(true)
                expect(editedThread.value.locked).toBe(true)
                expect(editedThread.value.autoArchiveMinutes).toBe(60)
            }

            // 5. PATCH /guilds/:id/members/@me resolves @me to a valid snowflake user ID
            const editedSelf = await client.members.editSelf(guildId, { nickname: "DryRunNick" })
            expect(editedSelf.isOk(), editedSelf.isErr() ? String(editedSelf.error) : "").toBe(true)
            if (editedSelf.isOk()) {
                expect(editedSelf.value.user?.id).toMatch(/^\d+$/)
                expect(editedSelf.value.user?.id).not.toBe("@me")
                expect(editedSelf.value.nickname).toBe("DryRunNick")
            }

            expect(dryRun.writes().length).toBe(5)
        } finally {
            await client.shutdown()
        }
    })
})

describe("Task 3: Typed setup state in router callbacks, Effect runBot early validation and nativeBotSetup guard", () => {
    test("Default and Effect router-builder callbacks receive typed ctx.state without casts", async () => {
        const defWorld = createTestWorld()
        const modRoleId = defWorld.members.get(defWorld.personas.moderator.user.id)!.roles[0]!
        const defChannelId = defWorld.channel.id
        const defaultBot = defineBot({
            setup: () => ({ roleId: modRoleId, channelId: defChannelId, tag: "default-state" }),
            commands: {
                prefix: "!",
                commands: (router) =>
                    router
                        .registerGroup({
                            name: "mod",
                            guard: defaultGuards.requireRoles((ctx) => [ctx.state.roleId]),
                        })
                        .register(
                            {
                                name: "check",
                                guard: defaultGuards.channelOnly((ctx) => ctx.state.channelId),
                                execute: (ctx) => ctx.reply(`${ctx.state.tag}:${ctx.message.guildId}`),
                            },
                            { group: ["mod"] },
                        ),
            },
        })
        await using defTest = createDefaultTestBot({ ...defaultBot, world: defWorld })
        await defTest.ready()
        const defReplies = await defTest.say("!mod check", { persona: "moderator" })
        expect(defReplies.map((m) => m.content)).toEqual([`default-state:${defWorld.guild.id}`])

        const effWorld = createTestWorld()
        const effModRoleId = effWorld.members.get(effWorld.personas.moderator.user.id)!.roles[0]!
        const effChannelId = effWorld.channel.id
        const effectBot = defineNativeBot({
            setup: () => Effect.succeed({ roleId: effModRoleId, channelId: effChannelId, tag: "effect-state" }),
            commands: {
                prefix: "!",
                commands: (router) =>
                    router
                        .registerGroup({
                            name: "mod",
                            guard: nativeGuards.requireRoles((ctx) => [ctx.state.roleId]),
                        })
                        .register(
                            {
                                name: "check",
                                guard: nativeGuards.channelOnly((ctx) => ctx.state.channelId),
                                execute: (ctx) => ctx.reply(`${ctx.state.tag}:${ctx.message.guildId}`),
                            },
                            { group: ["mod"] },
                        ),
            },
        })
        const effectReplies = await runNativeTestBot(
            effectBot,
            (test) => test.say("!mod check", { persona: "moderator" }),
            { world: effWorld },
        )
        expect(effectReplies.map((m) => m.content)).toEqual([`effect-state:${effWorld.guild.id}`])
    })

    test("Effect runBot checks commandsFailure and pre-aborted signal before building options.layer", async () => {
        let layerBuilds = 0
        const countingLayer = Layer.effect(
            AppStore,
            Effect.sync(() => {
                layerBuilds += 1
                return { value: "built" }
            }),
        )

        // 1. Throwing commands callback must fail BEFORE building layer
        const commandsBoom = await Effect.runPromiseExit(
            runNativeBot({
                token: "test-token",
                layer: countingLayer,
                commands: {
                    prefix: "!",
                    commands: () => {
                        throw new Error("commands callback boom")
                    },
                },
            }),
        )
        expect(Exit.isFailure(commandsBoom)).toBe(true)
        expect(layerBuilds).toBe(0)

        // 2. Pre-aborted signal must exit cleanly BEFORE building layer
        const controller = new AbortController()
        controller.abort()
        const aborted = await Effect.runPromiseExit(
            runNativeBot({
                token: "test-token",
                layer: countingLayer,
                signal: controller.signal,
            }),
        )
        expect(Exit.isSuccess(aborted)).toBe(true)
        expect(layerBuilds).toBe(0)
    })

    test("Effect nativeBotSetup rejects non-Effect setup return with ConfigurationError defect", async () => {
        const exit = await Effect.runPromiseExit(
            Effect.scoped(
                Effect.gen(function* () {
                    const testBot = yield* createNativeTestBot({
                        setup: (() => "not-an-effect") as never,
                    })
                    yield* testBot.ready()
                }),
            ),
        )
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
            expect(Cause.hasDies(exit.cause)).toBe(true)
            const defect = Cause.squash(exit.cause)
            expect(defect).toBeInstanceOf(ConfigurationError)
            expect((defect as ConfigurationError).field).toBe("configuration")
        }
    })
})

describe("Task 4: Effect testing layer/Config support, effect-error-yield, simulate-export and Default shutdown", () => {
    test("effect-testing imports effect-error-yield so Fluxerly errors are directly yieldable", async () => {
        const effectTestingSource = readFileSync(join(sdkRoot, "src/effect-testing.ts"), "utf8")
        expect(effectTestingSource).toContain('import "./internal/effect-error-yield.js"')
        const exit = await Effect.runPromiseExit(
            Effect.gen(function* () {
                return yield* new TestTimeoutError("idle", 10) as unknown as Effect.Effect<never, TestTimeoutError>
            }),
        )
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
            expect(Cause.hasFails(exit.cause)).toBe(true)
            expect(Cause.squash(exit.cause)).toBeInstanceOf(TestTimeoutError)
        }
    })

    test("Effect defineBot with Config token + layer works in createTestBot, runTestBot and fluxerly simulate", async () => {
        const bot = defineNativeBot({
            token: Config.Redacted("NONEXISTENT_REDTEAM_BOT_TOKEN"),
            layer: AppStoreLive,
            commands: {
                prefix: "!",
                commands: {
                    store: {
                        execute: ({ reply }) =>
                            Effect.flatMap(
                                AppStore.use((s) => Effect.succeed(s.value)),
                                reply,
                            ),
                    },
                },
            },
        })

        // 1. Direct createTestBot without providing external layer or env token
        const replies = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const testBot = yield* createNativeTestBot(bot)
                    yield* testBot.ready()
                    return yield* testBot.say("!store")
                }),
            ),
        )
        expect(replies.map((m) => m.content)).toEqual(["from-app-layer"])

        // 2. Direct runTestBot
        const runReplies = await runNativeTestBot(bot, (testBot) => testBot.say("!store"))
        expect(runReplies.map((m) => m.content)).toEqual(["from-app-layer"])

        // 3. Through fluxerly simulate CLI end-to-end (including running exported Effect test)
        const dir = temporaryDir()
        linkEffectNodeModules(dir)
        const entry = join(dir, "layered-effect-bot.ts")
        const exported = join(dir, "layered-effect-bot.test.mjs")
        writeFileSync(
            entry,
            [
                'import { Config, Context, Effect, Layer } from "effect"',
                `import { defineBot } from ${JSON.stringify(effectEntryHref)}`,
                'class Store extends Context.Service<Store, { readonly value: string }>()("SimStore") {}',
                'const StoreLive = Layer.succeed(Store, { value: "simulated-layer-ok" })',
                "export const bot = defineBot({",
                '    token: Config.Redacted("MISSING_SIM_TOKEN"),',
                "    layer: StoreLive,",
                "    commands: {",
                '        prefix: "!",',
                "        commands: {",
                "            store: {",
                "                execute: ({ reply }) => Effect.flatMap(Store.use((s) => Effect.succeed(s.value)), reply),",
                "            },",
                "        },",
                "    },",
                "})",
                "",
            ].join("\n"),
        )
        const scriptPath = join(dir, "store.script.txt")
        writeFileSync(scriptPath, "!store\n", "utf8")
        const io = captureCliStreams()
        const result = await runSimulateCommand([entry, "--script", scriptPath, "--export", exported], {
            ...io,
            project: dir,
            testingImportSpecifier: effectTestingHref,
        })
        expect(result, io.stderr()).toBe(0)
        expect(io.stdout()).toContain("simulated-layer-ok")

        await runExportedTest(`${exported}.run.ts`, readFileSync(exported, "utf8"))
    })

    test("simulate-export strips lifecycle keys and exports runnable clock + custom HTTP fault tests", async () => {
        const dir = temporaryDir()
        const botPath = join(dir, "clock-bot.ts")
        const exportedPath = join(dir, "clock-bot.test.mjs")
        writeFileSync(
            botPath,
            [
                `import { defineBot } from ${JSON.stringify(defaultEntryHref)}`,
                "export const bot = defineBot({",
                '    token: "secret-token",',
                "    signal: new AbortController().signal,",
                "    processSignals: false,",
                "    drainMs: 1000,",
                "    commands: {",
                '        prefix: "!",',
                "        commands: {",
                "            remind: {",
                "                execute: ({ client, message, reply }) => {",
                '                    client.schedule(async () => { await client.messages.send(message.channelId, "Reminder fired!") }, { delayMs: 5_000 })',
                '                    return reply("Scheduled!")',
                "                },",
                "            },",
                "            ping: {",
                '                execute: ({ reply }) => reply("pong"),',
                "            },",
                "        },",
                "    },",
                "    events: {",
                "        messageReactionAdd: ({ client, event }) => {",
                '            if (event.emoji.name === "✅") return client.messages.send(event.channelId, "Ack!")',
                "        },",
                "    },",
                "})",
                "",
            ].join("\n"),
        )

        const source = generateSimulateTest({
            mode: "default",
            botImportPath: "./clock-bot.ts",
            botExportKind: "named",
            testingImportSpecifier: defaultTestingHref,
            steps: [
                { kind: "say", stepVar: "step1", persona: "member", content: "!remind", replies: ["Scheduled!"] },
                { kind: "clock", stepVar: "clock2", ms: 5_000, replies: ["Reminder fired!"] },
                {
                    kind: "react",
                    stepVar: "step3",
                    persona: "member",
                    target: { kind: "symbolic", stepVar: "clock2", index: 0 },
                    emoji: "✅",
                    action: "add",
                    replies: ["Ack!"],
                },
                {
                    kind: "fault",
                    fault: "http",
                    status: 500,
                    matcher: "GET /guilds/:id",
                    routeVar: "faultRoute1",
                },
                { kind: "fault", fault: "clear", clearedRouteVar: "faultRoute1" },
                { kind: "say", stepVar: "step4", persona: "member", content: "!ping", replies: ["pong"] },
            ],
            failureCodes: [],
        })

        expect(source).toContain("token: _token,")
        expect(source).toContain("layer: _layer,")
        expect(source).toContain("signal: _signal,")
        expect(source).toContain("processSignals: _processSignals,")
        expect(source).toContain("reportFailure: _reportFailure,")
        expect(source).toContain("drainMs: _drainMs,")
        expect(source).toContain("world: _world,")
        expect(source).toContain('clock: "manual",')
        expect(source).toContain("await testBot.advance(5000)")
        expect(source).toContain("const clock2 = ")
        expect(source).toContain('testBot.rest.respondOnce("GET /guilds/:id"')
        expect(source).toContain("status: 500,")

        writeFileSync(exportedPath, source)
        await runExportedTest(`${exportedPath}.run.ts`, source)
    })

    test("Default createTestBot.shutdown awaits setupDone before teardown and preserves secondary teardown error", async () => {
        const order: string[] = []
        let releaseSetup!: () => void
        const setupGate = new Promise<void>((resolve) => {
            releaseSetup = resolve
        })

        const testBot = createDefaultTestBot({
            setup: async () => {
                order.push("setup-start")
                await setupGate
                order.push("setup-end")
                return { tag: "ready-state" }
            },
            teardown: (_client, state) => {
                order.push(`teardown:${state?.tag ?? "none"}`)
            },
        })

        const readyPromise = testBot.ready()
        await new Promise((resolve) => setTimeout(resolve, 15))
        const shutdownPromise = testBot.shutdown()
        await new Promise((resolve) => setTimeout(resolve, 15))
        expect(order).toEqual(["setup-start"])
        releaseSetup()
        await Promise.allSettled([readyPromise, shutdownPromise])
        expect(order).toEqual(["setup-start", "setup-end", "teardown:ready-state"])

        // When both unhandled test failures AND teardown fail, primary error is preserved with teardown error attached as cause
        const secondaryError = new Error("teardown boom")
        const failingBot = createDefaultTestBot({
            commands: {
                prefix: "!",
                commands: {
                    boom: {
                        execute: () => {
                            throw new Error("handler boom")
                        },
                    },
                },
            },
            teardown: () => {
                throw secondaryError
            },
        })
        await failingBot.ready()
        await failingBot.say("!boom")
        let caught: unknown
        try {
            await failingBot.shutdown()
        } catch (error) {
            caught = error
        }
        expect(caught).toBeInstanceOf(UnhandledTestFailuresError)
        const teardownErr = (caught as Error).cause
        expect(teardownErr).toBeInstanceOf(ApplicationError)
        expect((teardownErr as ApplicationError).source).toBe("runBot teardown")
        expect((teardownErr as ApplicationError).cause).toBe(secondaryError)
    })
})

describe("Task 5: router.dispatch, commandHelpEffect and dynamic guards", () => {
    test("Effect router.dispatch dies on ConfigurationError misuse and rejects invalid {} client", async () => {
        const router = nativeCommands.create({ prefix: "!" }).register({
            name: "ping",
            execute: ({ reply }) => reply("pong"),
        })
        const exit = await Effect.runPromiseExit(router.dispatch({} as never, {} as never))
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
            expect(Cause.hasDies(exit.cause)).toBe(true)
            const defect = Cause.squash(exit.cause)
            expect(defect).toBeInstanceOf(ConfigurationError)
            expect((defect as ConfigurationError).field).toBe("commands")
        }
    })

    test("Default router.dispatch validates client, wraps throwing options getter and surfaces command failures over abort", async () => {
        const router = defaultCommands.create({ prefix: "!" }).register({
            name: "fail",
            execute: () => {
                throw new Error("real command failure")
            },
        })

        // 1. Invalid {} client rejects with ConfigurationError (not TypeError)
        await expect(router.dispatch({} as never, {} as never)).rejects.toBeInstanceOf(ConfigurationError)

        // 2. Throwing options getter rejects with SdkDefect
        await using test = createDefaultTestClient({ world: true })
        await test.ready()
        const sampleMessage = (id: string, content: string) =>
            ({
                id,
                channelId: test.world!.channel.id,
                guildId: test.world!.guild.id,
                content,
                author: {
                    id: test.world!.personas.member.user.id,
                    username: "member",
                    discriminator: "0001",
                    isBot: false,
                    globalName: null,
                    avatarHash: null,
                    flags: 0,
                },
                type: 0,
                timestamp: "2026-09-08T12:00:00.000Z",
                editedTimestamp: null,
                flags: 0,
                pinned: false,
                tts: false,
                mentionEveryone: false,
                mentions: [],
                mentionRoles: [],
                attachments: [],
                embeds: [],
                reactions: [],
            }) as never

        const badOptions = {
            get signal(): AbortSignal {
                throw new Error("getter exploded")
            },
        }
        await expect(router.dispatch(test.client, sampleMessage("1001", "!fail"), badOptions)).rejects.toBeInstanceOf(
            SdkDefect,
        )

        // 3. Non-interrupt failure alongside signal abort surfaces the real failure instead of returning false
        const controller = new AbortController()
        const abortingRouter = defaultCommands
            .create({
                prefix: "!",
                parse: () => {
                    controller.abort()
                    throw new Error("failure before abort check")
                },
            })
            .register({
                name: "failAndAbort",
                execute: () => undefined,
            })
        await expect(
            abortingRouter.dispatch(test.client, sampleMessage("1002", "!failAndAbort"), {
                signal: controller.signal,
            }),
        ).rejects.toThrow("failure before abort check")
    })

    test("Effect router.filterHelp dies on misuse ConfigurationError while keeping Effect predicate errors typed", async () => {
        const router = nativeCommands.create({ prefix: "!" }).register({
            name: "ping",
            description: "Ping",
            execute: ({ reply }) => reply("pong"),
        })

        // 1. Misuse (invalid maxLength) dies with ConfigurationError
        const misuseExit = await Effect.runPromiseExit(router.filterHelp({ prefix: "!", maxLength: 0 }))
        expect(Exit.isFailure(misuseExit)).toBe(true)
        if (Exit.isFailure(misuseExit)) {
            expect(Cause.hasDies(misuseExit.cause)).toBe(true)
            expect(Cause.squash(misuseExit.cause)).toBeInstanceOf(ConfigurationError)
        }

        // 2. Non-boolean predicate return dies with ConfigurationError
        const badReturnExit = await Effect.runPromiseExit(
            router.filterHelp({ prefix: "!", maxLength: 2000, include: (() => "yes") as never }),
        )
        expect(Exit.isFailure(badReturnExit)).toBe(true)
        if (Exit.isFailure(badReturnExit)) {
            expect(Cause.hasDies(badReturnExit.cause)).toBe(true)
            expect(Cause.squash(badReturnExit.cause)).toBeInstanceOf(ConfigurationError)
        }

        // 3. Typed Effect failure in include predicate stays in the typed Fail channel (not a Die)
        const typedFailureExit = await Effect.runPromiseExit(
            router.filterHelp({
                prefix: "!",
                maxLength: 2000,
                include: () => Effect.fail("policy-unavailable" as const),
            }),
        )
        expect(Exit.isFailure(typedFailureExit)).toBe(true)
        if (Exit.isFailure(typedFailureExit)) {
            expect(Cause.hasFails(typedFailureExit.cause)).toBe(true)
            expect(Cause.hasDies(typedFailureExit.cause)).toBe(false)
            expect(Cause.squash(typedFailureExit.cause)).toBe("policy-unavailable")
        }
    })
})

describe("Task 6: TestWorld parity/safety, TestHarness replay timeout and TestRest hold().remove()", () => {
    test("TestWorld: thread capability enforcement, multi-guild snapshot, emoji quote rejection, pins, overwrites, role delete, cursors, ban reason and syncGateway", async () => {
        // (a) enforceCapabilities maps thread messages to SendMessagesInThreads
        const capWorld = createTestWorld({
            enforceCapabilities: {
                permissions: Permissions.ViewChannel | Permissions.SendMessages,
                mode: "reject",
            },
        })
        const thread = capWorld.fixtures.thread({
            id: "5001",
            guild_id: capWorld.guild.id,
            parent_id: capWorld.channel.id,
            name: "help-thread",
            type: ChannelType.PublicThread,
        })
        capWorld.threads.set(thread.id, thread)
        await using capTest = createDefaultTestClient({ world: capWorld })
        await capTest.ready()
        const threadSend = await capTest.client.messages.send(thread.id, "Blocked in thread")
        expect(threadSend.isErr()).toBe(true)
        if (threadSend.isErr()) {
            expect(threadSend.error.code).toBe("message.send.rejected")
            expect("status" in threadSend.error ? threadSend.error.status : undefined).toBe(403)
        }
        expect(capWorld.capabilityViolations().at(-1)?.missingPermissions).toContain("SendMessagesInThreads")

        // (b) world.snapshot() aggregates across ALL guilds
        const multiWorld = createTestWorld()
        multiWorld.addGuild({
            guild: { id: "9000", name: "Second Guild" },
            channels: [{ id: "9001", name: "second-general", type: 0 }],
            roles: [{ id: "9002", name: "Second Mod", position: 1 }],
            members: [{ user: multiWorld.fixtures.user({ id: "9003", username: "bob" }), roles: ["9002"] }],
        })
        const snap = multiWorld.snapshot()
        expect(snap.channels["9001"]?.name).toBe("second-general")
        expect(snap.roles["9002"]?.name).toBe("Second Mod")
        expect(snap.members["9003"]?.user.username).toBe("bob")

        // (c) parseTestReactionEmoji rejects quotes in emoji
        await using emojiTest = createDefaultTestBot({ world: true })
        await emojiTest.ready()
        expect(() => emojiTest.react("100", 'bad"emoji')).toThrow(ConfigurationError)
        expect(() => emojiTest.react("100", "bad'emoji")).toThrow(ConfigurationError)

        // (d) An unpin emits CHANNEL_PINS_UPDATE for a DM and keeps the latest pin time, which Fluxer never moves back
        const pinWorld = createTestWorld({ syncGateway: true })
        await using pinTest = createDefaultTestClient({ world: pinWorld })
        await pinTest.ready()
        const dmChannel = pinWorld.dmChannel
        const pinEvents: Array<{ channelId: string; lastPinTimestamp: string | null | undefined }> = []
        pinTest.client.on("channelPinsUpdate", (event) => {
            pinEvents.push({ channelId: event.channelId, lastPinTimestamp: event.lastPinTimestamp })
        })
        const m1 = await pinTest.client.messages.send(dmChannel.id, "First pin")
        const m2 = await pinTest.client.messages.send(dmChannel.id, "Second pin")
        expect(m1.isOk() && m2.isOk()).toBe(true)
        if (m1.isOk() && m2.isOk()) {
            await pinTest.client.messages.pin(m1.value)
            await pinTest.client.messages.pin(m2.value)
            await pinTest.client.messages.unpin(m2.value)
            await pinTest.client.messages.unpin(m1.value)
            await pinTest.idle()
            const dmPinUpdates = pinEvents.filter((e) => e.channelId === dmChannel.id)
            const [first, second, ...unpins] = dmPinUpdates.map((event) => event.lastPinTimestamp)
            expect(Date.parse(second!)).toBeGreaterThan(Date.parse(first!))
            expect(unpins).toEqual([second, second])
        }

        // (e) PUT/DELETE channel permissions require ManageRoles
        const permWorld = createTestWorld({
            enforcePermissions: true,
            botPermissions: Permissions.ViewChannel,
        })
        await using permTest = createDefaultTestClient({ world: permWorld })
        await permTest.ready()
        const overwriteDenied = await permTest.client.channels.setPermissionOverwrite(permWorld.channel.id, {
            id: permWorld.personas.member.user.id,
            type: "member",
            allow: 0n,
            deny: 0n,
        })
        expect(overwriteDenied.isErr()).toBe(true)
        if (overwriteDenied.isErr()) {
            expect(overwriteDenied.error.code).toBe("channel.rejected")
            expect("status" in overwriteDenied.error ? overwriteDenied.error.status : undefined).toBe(403)
        }

        // (f) DELETE role removes stale permission overwrites targeting that role
        const roleWorld = createTestWorld({ botPermissions: Permissions.ManageRoles })
        await using roleTest = createDefaultTestClient({ world: roleWorld })
        await roleTest.ready()
        const role = await roleTest.client.roles.create(roleWorld.guild.id, { name: "Ephemeral" })
        expect(role.isOk()).toBe(true)
        if (role.isOk()) {
            await roleTest.client.channels.setPermissionOverwrite(roleWorld.channel.id, {
                id: role.value.id,
                type: "role",
                allow: 0n,
                deny: 0n,
            })
            const hasOverwrite = (id: string) =>
                roleWorld.channels
                    .get(roleWorld.channel.id)
                    ?.permission_overwrites?.some(
                        (o) => typeof o === "object" && o !== null && "id" in o && o.id === id,
                    )
            expect(hasOverwrite(role.value.id)).toBe(true)
            await roleTest.client.roles.delete(role.value)
            expect(hasOverwrite(role.value.id)).toBe(false)
        }

        // (g) Community pages start at the smallest matching ID, even when the cursor isn't a membership
        const cursorWorld = createTestWorld({ guild: { id: "100" } })
        cursorWorld.addGuild({ guild: { id: "200", name: "Guild 200" } })
        cursorWorld.addGuild({ guild: { id: "300", name: "Guild 300" } })
        cursorWorld.addGuild({ guild: { id: "400", name: "Guild 400" } })
        await using cursorTest = createDefaultTestClient({ world: cursorWorld })
        await cursorTest.ready()
        for (const [bounds, expected] of [
            [{ after: "200" }, ["300", "400"]],
            [{ before: "400" }, ["100", "200"]],
            [{ before: "250" }, ["100", "200"]],
            [{ before: "100" }, []],
            [{ after: "250", before: "200" }, ["300", "400"]],
        ] as const) {
            const page = await cursorTest.client.guilds.fetchPage({ ...bounds, limit: 2 })
            if (page.isErr()) throw page.error
            expect(page.value.map((guild) => guild.id)).toEqual(expected)
        }

        // (h) A ban stores the reason of its body, while X-Audit-Log-Reason names the audit entry, as on Fluxer
        const banWorld = createTestWorld({ botPermissions: Permissions.BanMembers })
        await using banTest = createDefaultTestBot({
            world: banWorld,
            commands: {
                prefix: "!",
                commands: {
                    ban: {
                        execute: ({ client }) =>
                            client.members.ban(
                                { guildId: banWorld.guild.id, userId: banWorld.personas.member.user.id },
                                { reason: "body reason wins" },
                                { auditReason: "header reason names the entry" },
                            ),
                    },
                },
            },
        })
        await banTest.ready()
        const banTurn = await banTest.turn("!ban", { persona: "moderator" })
        expect(banWorld.bans.get(banWorld.personas.member.user.id)?.reason).toBe("body reason wins")
        expect(banWorld.auditLogs.at(-1)?.reason).toBe("header reason names the entry")
        expect(banTurn.bans.at(-1)?.reason).toBe("body reason wins")

        // (i) syncGateway: true emits MESSAGE_CREATE, MESSAGE_UPDATE, MESSAGE_REACTION_* for bot REST writes
        const syncWorld = createTestWorld({ syncGateway: true, botPermissions: Permissions.ManageMessages })
        await using syncTest = createDefaultTestClient({ world: syncWorld })
        await syncTest.ready()
        const seenEvents: string[] = []
        syncTest.client.on("messageCreate", () => {
            seenEvents.push("MESSAGE_CREATE")
        })
        syncTest.client.on("messageUpdate", () => {
            seenEvents.push("MESSAGE_UPDATE")
        })
        syncTest.client.on("messageReactionAdd", () => {
            seenEvents.push("MESSAGE_REACTION_ADD")
        })
        syncTest.client.on("messageReactionRemove", () => {
            seenEvents.push("MESSAGE_REACTION_REMOVE")
        })
        syncTest.client.on("messageReactionRemoveEmoji", () => {
            seenEvents.push("MESSAGE_REACTION_REMOVE_EMOJI")
        })
        syncTest.client.on("messageReactionRemoveAll", () => {
            seenEvents.push("MESSAGE_REACTION_REMOVE_ALL")
        })
        const sent = await syncTest.client.messages.send(syncWorld.channel.id, "sync-test")
        expect(sent.isOk()).toBe(true)
        if (sent.isOk()) {
            await syncTest.client.messages.edit(sent.value, "sync-edited")
            await syncTest.client.messages.addReaction(sent.value, "🔥")
            await syncTest.client.messages.removeReaction(sent.value, "🔥")
            await syncTest.client.messages.addReaction(sent.value, "⭐")
            await syncTest.client.messages.clearReaction(sent.value, "⭐")
            await syncTest.client.messages.addReaction(sent.value, "🎉")
            await syncTest.client.messages.clearReactions(sent.value)
            await syncTest.idle()
        }
        expect(seenEvents).toEqual(
            expect.arrayContaining([
                "MESSAGE_CREATE",
                "MESSAGE_UPDATE",
                "MESSAGE_REACTION_ADD",
                "MESSAGE_REACTION_REMOVE",
                "MESSAGE_REACTION_REMOVE_EMOJI",
                "MESSAGE_REACTION_REMOVE_ALL",
            ]),
        )
    })

    test("test.replay clamps real delay to timeoutMs and rejects with TestTimeoutError('replay', ...)", async () => {
        await using test = createDefaultTestClient({ world: true })
        await test.ready()
        let caught: unknown
        try {
            await test.replay(
                [{ delayMs: 5_000, type: "MESSAGE_CREATE", payload: test.fixtures.message({ content: "late" }) }],
                { timeoutMs: 40 },
            )
        } catch (error) {
            caught = error
        }
        expect(caught).toBeInstanceOf(TestTimeoutError)
        expect((caught as TestTimeoutError).wait).toBe("replay")
    })

    test("rest.hold().remove() rejects pending unmatched hold.request cleanly instead of hanging", async () => {
        await using test = createDefaultTestClient({ world: true })
        await test.ready()
        const held = test.rest.hold("POST /channels/:id/messages")
        held.remove()
        await expect(held.request).rejects.toThrow(/removed/i)
    })
})

describe("Task 7: Harden fluxerly dev server and fluxerly invite --from parser", () => {
    test("fluxerly dev escapes quotes, enforces Host/Origin/Content-Type/CSRF token, caps /api/clock, masks paths and rolls back failed /api/say", async () => {
        const dir = temporaryDir()
        const entry = join(dir, 'bot"quoted.ts')
        writeFileSync(
            entry,
            [
                `import { defineBot } from ${JSON.stringify(defaultEntryHref)}`,
                "export const bot = defineBot({",
                "    commands: {",
                '        prefix: "!",',
                "        commands: {",
                "            ping: {",
                '                execute: ({ reply }) => reply("pong"),',
                "            },",
                "            remind: {",
                "                execute: ({ client, message, reply }) => {",
                '                    client.schedule(async () => { await client.messages.send(message.channelId, "tick") }, { delayMs: 5_000 })',
                '                    return reply("ok")',
                "                },",
                "            },",
                "        },",
                "    },",
                "})",
                "",
            ].join("\n"),
        )

        const io = captureCliStreams()
        const host = await fixtureHost()
        let info: DevServerInfo | undefined
        const readyPromise = new Promise<DevServerInfo>((resolve, reject) => {
            void runDevCommand([entry, "--port", "0", "--no-open"], {
                ...io,
                host,
                project: dir,
                env: {},
                platform: "linux",
                testingImportSpecifier: defaultTestingHref,
                onReady: (listening) => {
                    info = listening
                    resolve(listening)
                },
            }).then((code) => {
                if (info === undefined) reject(new Error(`dev exited early (${String(code)}): ${io.stderr()}`))
            }, reject)
        })

        info = await readyPromise

        try {
            // 1. HTML escapes double quotes in filename/title and embeds CSRF token
            const page = await fetch(info.url)
            expect(page.status).toBe(200)
            const html = await page.text()
            expect(html).toContain("bot&quot;quoted.ts")
            expect(html).toContain(info.token)

            // 2. DNS rebinding / untrusted Host header is rejected with 403
            const badHost = await rawHttpRequest({
                host,
                port: info.port,
                path: "/api/state",
                method: "GET",
                headers: { host: "evil.example:80" },
            })
            expect(badHost.status).toBe(403)

            // 3. POST /api/* enforces JSON Content-Type (415)
            const badType = await rawHttpRequest({
                host,
                port: info.port,
                path: "/api/say",
                method: "POST",
                headers: {
                    host: `${host}:${info.port}`,
                    "content-type": "text/plain",
                    "x-fluxerly-dev-token": info.token,
                },
                body: JSON.stringify({ content: "!ping" }),
            })
            expect(badType.status).toBe(415)

            // 4. POST /api/* enforces CSRF token (403)
            const noToken = await fetch(`${info.url}/api/say`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ content: "!ping" }),
            })
            expect(noToken.status).toBe(403)

            // 5. POST /api/* enforces Origin and Sec-Fetch-Site (403)
            const badOrigin = await rawHttpRequest({
                host,
                port: info.port,
                path: "/api/say",
                method: "POST",
                headers: {
                    host: `${host}:${info.port}`,
                    origin: "https://evil.example",
                    "content-type": "application/json",
                    "x-fluxerly-dev-token": info.token,
                },
                body: JSON.stringify({ content: "!ping" }),
            })
            expect(badOrigin.status).toBe(403)

            const crossSite = await rawHttpRequest({
                host,
                port: info.port,
                path: "/api/say",
                method: "POST",
                headers: {
                    host: `${host}:${info.port}`,
                    "sec-fetch-site": "cross-site",
                    "content-type": "application/json",
                    "x-fluxerly-dev-token": info.token,
                },
                body: JSON.stringify({ content: "!ping" }),
            })
            expect(crossSite.status).toBe(403)

            // 6. /api/clock rejects huge 1e15 jump and sub-millisecond jump (400)
            const hugeClock = await fetch(`${info.url}/api/clock`, {
                method: "POST",
                headers: { "content-type": "application/json", "x-fluxerly-dev-token": info.token },
                body: JSON.stringify({ ms: 1e15 }),
            })
            expect(hugeClock.status).toBe(400)

            const tinyClock = await fetch(`${info.url}/api/clock`, {
                method: "POST",
                headers: { "content-type": "application/json", "x-fluxerly-dev-token": info.token },
                body: JSON.stringify({ ms: 0.5 }),
            })
            expect(tinyClock.status).toBe(400)

            // 7. Clock step + export produces valid JS with no ReferenceError
            const sayRemind = await fetch(`${info.url}/api/say`, {
                method: "POST",
                headers: { "content-type": "application/json", "x-fluxerly-dev-token": info.token },
                body: JSON.stringify({ content: "!remind" }),
            })
            expect(sayRemind.status).toBe(200)

            const advanceRes = await fetch(`${info.url}/api/clock`, {
                method: "POST",
                headers: { "content-type": "application/json", "x-fluxerly-dev-token": info.token },
                body: JSON.stringify({ ms: 5_000 }),
            })
            expect(advanceRes.status).toBe(200)

            const exportRes = await fetch(`${info.url}/api/export`)
            expect(exportRes.status).toBe(200)
            const exportedCode = await exportRes.text()
            expect(exportedCode).toContain("await testBot.advance(5000)")
            expect(exportedCode).toContain("const clock")

            // 8. profileRestTurn masks credentials in path and query
            const profiled = profileRestTurn(1, "!webhook", [
                {
                    method: "GET",
                    url: "https://api.fluxer.app/v1/webhooks/123456789012345678/super-secret-webhook-token-value",
                    path: "/webhooks/123456789012345678/super-secret-webhook-token-value",
                    query: { authorization: "Bot secret-bot-token" },
                    headers: {},
                    body: undefined,
                    files: [],
                    matched: true,
                },
                {
                    method: "GET",
                    url: "https://api.fluxer.app/v1/webhooks/123456789012345678/super-secret-webhook-token-value",
                    path: "/webhooks/123456789012345678/super-secret-webhook-token-value",
                    query: { authorization: "Bot secret-bot-token" },
                    headers: {},
                    body: undefined,
                    files: [],
                    matched: true,
                },
            ])
            expect(profiled.byRoute[0]!.route).not.toContain("super-secret-webhook-token-value")
            expect(profiled.warnings.map((w) => w.message).join(" ")).not.toContain("super-secret-webhook-token-value")
            expect(profiled.warnings.map((w) => w.message).join(" ")).not.toContain("secret-bot-token")
            expect(normalizeRestRoute("/channels/10/messages/20")).toBe("/channels/:id/messages/:id")
        } finally {
            await info.close()
        }
    })

    test("fluxerly invite --from parses balanced defineCapabilities, unions operation rules with guards, preserves regex literals and prints merged TTY summary", () => {
        const dir = temporaryDir()
        const capsEntry = join(dir, "caps-bot.ts")
        writeFileSync(
            capsEntry,
            [
                'import { Permissions, defineCapabilities, guards } from "@neontechspace/fluxerly"',
                "const linkPattern = /https?:\\/\\/example\\.com/i",
                "const caps = defineCapabilities({",
                '    basePermissions: ["ViewChannel", Permissions.SendMessages],',
                "    features: {",
                "        moderation: {",
                "            permissions: [Permissions.BanMembers, 'KickMembers'],",
                "        },",
                "    },",
                "})",
                "const guard = guards.requireBotPermissions(['ManageMessages'])",
                "export { linkPattern, caps, guard }",
                "",
            ].join("\n"),
        )

        const inspectedCaps = inspectBotPermissions(capsEntry)
        expect("error" in inspectedCaps).toBe(false)
        if (!("error" in inspectedCaps)) {
            expect(inspectedCaps.permissions).toEqual(
                expect.arrayContaining(["ViewChannel", "SendMessages", "BanMembers", "KickMembers", "ManageMessages"]),
            )
        }

        // Guard-based bot ALSO unions operationPermissionRules instead of short-circuiting
        const guardsEntry = join(dir, "guards-bot.ts")
        writeFileSync(
            guardsEntry,
            [
                'import { guards } from "@neontechspace/fluxerly"',
                "const linkPattern = /https?:\\/\\/example\\.com/i",
                "const guard = guards.requireBotPermissions(['ManageMessages'])",
                "async function run(client: any) {",
                "    await client.members.timeout({ guildId: '1', userId: '2' }, 60_000)",
                "}",
                "export { linkPattern, guard, run }",
                "",
            ].join("\n"),
        )
        const inspectedGuards = inspectBotPermissions(guardsEntry)
        expect("error" in inspectedGuards).toBe(false)
        if (!("error" in inspectedGuards)) {
            expect(inspectedGuards.permissions).toEqual(expect.arrayContaining(["ManageMessages", "ModerateMembers"]))
        }

        // Merged TTY output includes extra --permissions alongside --from
        const ttyIo = captureCliStreams()
        ;(ttyIo.output as { isTTY?: boolean }).isTTY = true
        expect(
            runInvite(["123456789012345678", "--from", guardsEntry, "--permissions", "AddReactions"], {
                ...ttyIo,
                project: dir,
                env: {},
            }),
        ).toBe(0)
        expect(ttyIo.stdout()).toContain("AddReactions")
        expect(ttyIo.stdout()).toContain("ModerateMembers")
    })
})

describe("Round 2: DryRun write routes, replay monotonic timeout and TestWorld live getters", () => {
    test("createDryRunTransport decodes all 16 write routes and tracks thread IDs across GET and POST", async () => {
        const seed = createFixtures()
        const guildId = "200000000000000001"
        const channelId = "200000000000000002"
        const targetChannelId = "200000000000000003"
        const forumChannelId = "200000000000000004"
        const stageChannelId = "200000000000000005"
        const messageId = "200000000000000006"
        const roleId = "200000000000000007"
        const webhookId = "200000000000000008"
        const tagId = "200000000000000009"
        const emojiId = "200000000000000010"
        const stickerId = "200000000000000011"
        const observedPublicThreadId = "200000000000000012"
        const observedPrivateThreadId = "200000000000000013"
        const activeThreadId = "200000000000000014"
        const starterMessageId = "200000000000000015"

        const dryRun = createDryRunTransport({
            fetch: async (url) => {
                if (url === hostedDiscoveryUrl) return Response.json(hostedDiscoveryDocument)
                if (url.endsWith(`/channels/${observedPublicThreadId}`)) {
                    return Response.json(
                        seed.thread({
                            id: observedPublicThreadId,
                            guild_id: guildId,
                            parent_id: channelId,
                            type: ChannelType.PublicThread,
                            name: "observed-public",
                        }),
                    )
                }
                if (url.endsWith(`/channels/${observedPrivateThreadId}`)) {
                    return Response.json(
                        seed.thread({
                            id: observedPrivateThreadId,
                            guild_id: guildId,
                            parent_id: channelId,
                            type: ChannelType.PrivateThread,
                            name: "observed-private",
                        }),
                    )
                }
                if (url.endsWith(`/guilds/${guildId}/threads/active`)) {
                    return Response.json({
                        threads: [
                            seed.thread({
                                id: activeThreadId,
                                guild_id: guildId,
                                parent_id: channelId,
                                type: ChannelType.PublicThread,
                                name: "active-thread",
                            }),
                        ],
                        members: [],
                    })
                }
                return Response.json({ code: "NOT_FOUND", message: "not found" }, { status: 404 })
            },
        })
        const client = createClient({
            token: "dry-run-round2-token",
            transport: dryRun,
        })
        try {
            // 1-2. webhooks.create & webhooks.edit
            const createdWebhook = await client.webhooks.create(channelId, { name: "deploy-hook" })
            expect(createdWebhook.isOk(), createdWebhook.isErr() ? String(createdWebhook.error) : "").toBe(true)
            if (createdWebhook.isOk()) {
                expect(createdWebhook.value.webhook.channelId).toBe(channelId)
                expect(createdWebhook.value.webhook.name).toBe("deploy-hook")
                expect(createdWebhook.value.credentials.revealToken().length).toBeGreaterThan(0)
            }

            const editedWebhook = await client.webhooks.edit(webhookId, { name: "release-hook" })
            expect(editedWebhook.isOk(), editedWebhook.isErr() ? String(editedWebhook.error) : "").toBe(true)
            if (editedWebhook.isOk()) {
                expect(editedWebhook.value.id).toBe(webhookId)
                expect(editedWebhook.value.name).toBe("release-hook")
            }

            // 3. guilds.edit
            const editedGuild = await client.guilds.edit(guildId, {
                name: "Updated Community",
                systemChannelId: "",
            })
            expect(editedGuild.isOk(), editedGuild.isErr() ? String(editedGuild.error) : "").toBe(true)
            if (editedGuild.isOk()) {
                expect(editedGuild.value.id).toBe(guildId)
                expect(editedGuild.value.name).toBe("Updated Community")
                expect(editedGuild.value.systemChannelId).toBeNull()
            }

            // 4-6. channels.reorder, roles.reorder, roles.setHoistPositions -> 204
            const reorderedChannels = await client.channels.reorder(guildId, [{ id: channelId, position: 1 }])
            expect(reorderedChannels.isOk(), reorderedChannels.isErr() ? String(reorderedChannels.error) : "").toBe(
                true,
            )

            const reorderedRoles = await client.roles.reorder(guildId, [{ id: roleId, position: 1 }])
            expect(reorderedRoles.isOk(), reorderedRoles.isErr() ? String(reorderedRoles.error) : "").toBe(true)

            const hoistedRoles = await client.roles.setHoistPositions(guildId, [{ id: roleId, hoistPosition: 2 }])
            expect(hoistedRoles.isOk(), hoistedRoles.isErr() ? String(hoistedRoles.error) : "").toBe(true)

            // 7. messages.publish (crosspost)
            const published = await client.messages.publish({ channelId, id: messageId })
            expect(published.isOk(), published.isErr() ? String(published.error) : "").toBe(true)
            if (published.isOk()) {
                expect(published.value.id).toBe(messageId)
                expect(published.value.channelId).toBe(channelId)
            }

            // 8. channels.follow
            const followed = await client.channels.follow(channelId, { targetChannelId })
            expect(followed.isOk(), followed.isErr() ? String(followed.error) : "").toBe(true)
            if (followed.isOk()) {
                expect(followed.value.channelId).toBe(channelId)
                expect(followed.value.webhookId).toMatch(/^\d+$/)
            }

            // 9-11. Forum tag create, edit and delete -> valid forum channel payload
            const tagCreated = await client.channels.createForumTag(forumChannelId, {
                name: "Bug",
                moderated: true,
            })
            expect(tagCreated.isOk(), tagCreated.isErr() ? String(tagCreated.error) : "").toBe(true)
            if (tagCreated.isOk()) {
                expect(tagCreated.value.id).toBe(forumChannelId)
                expect(tagCreated.value.type).toBe(ChannelType.Forum)
                expect(tagCreated.value.availableTags?.[0]?.name).toBe("Bug")
                expect(tagCreated.value.availableTags?.[0]?.moderated).toBe(true)
            }

            const tagEdited = await client.channels.editForumTag(forumChannelId, tagId, {
                name: "Resolved",
                moderated: false,
            })
            expect(tagEdited.isOk(), tagEdited.isErr() ? String(tagEdited.error) : "").toBe(true)
            if (tagEdited.isOk()) {
                expect(tagEdited.value.id).toBe(forumChannelId)
                expect(tagEdited.value.availableTags?.[0]?.id).toBe(tagId)
                expect(tagEdited.value.availableTags?.[0]?.name).toBe("Resolved")
            }

            const tagDeleted = await client.channels.deleteForumTag(forumChannelId, tagId)
            expect(tagDeleted.isOk(), tagDeleted.isErr() ? String(tagDeleted.error) : "").toBe(true)
            if (tagDeleted.isOk()) {
                expect(tagDeleted.value.id).toBe(forumChannelId)
                expect(tagDeleted.value.availableTags).toEqual([])
            }

            // 12. guilds.editVanityUrl (both normalized string and clearing with null)
            const setVanity = await client.guilds.editVanityUrl(guildId, "My Community")
            expect(setVanity.isOk(), setVanity.isErr() ? String(setVanity.error) : "").toBe(true)
            if (setVanity.isOk()) {
                expect(setVanity.value.code).toBe("my-community")
            }

            const clearedVanity = await client.guilds.editVanityUrl(guildId, null)
            expect(clearedVanity.isOk(), clearedVanity.isErr() ? String(clearedVanity.error) : "").toBe(true)
            if (clearedVanity.isOk()) {
                expect(clearedVanity.value.code).toBeNull()
            }

            // 13-14. stages.create & stages.edit
            const createdStage = await client.stages.create({
                channelId: stageChannelId,
                topic: "Town Hall",
            })
            expect(createdStage.isOk(), createdStage.isErr() ? String(createdStage.error) : "").toBe(true)
            if (createdStage.isOk()) {
                expect(createdStage.value.channelId).toBe(stageChannelId)
                expect(createdStage.value.topic).toBe("Town Hall")
            }

            const editedStage = await client.stages.edit(stageChannelId, { topic: "Q&A Session" })
            expect(editedStage.isOk(), editedStage.isErr() ? String(editedStage.error) : "").toBe(true)
            if (editedStage.isOk()) {
                expect(editedStage.value.channelId).toBe(stageChannelId)
                expect(editedStage.value.topic).toBe("Q&A Session")
            }

            // Created expressions and every soundboard write
            const image = "aW1hZ2U="
            const createdEmoji = await client.emojis.create(guildId, { name: "party_blob", image })
            expect(createdEmoji.isOk() && createdEmoji.value.name, String(createdEmoji)).toBe("party_blob")
            const createdSticker = await client.stickers.create(guildId, { name: "wave", image })
            expect(createdSticker.isOk() && createdSticker.value.name, String(createdSticker)).toBe("wave")
            const createdSound = await client.soundboard.create(guildId, {
                name: "Air horn",
                sound: image,
                volume: 0.5,
            })
            expect(createdSound.isOk() && createdSound.value).toMatchObject({ name: "Air horn", volume: 0.5, guildId })
            const editedSound = await client.soundboard.edit({ guildId, id: emojiId }, { name: "Quack" })
            expect(editedSound.isOk() && editedSound.value).toMatchObject({ id: emojiId, name: "Quack", guildId })
            expect((await client.soundboard.play(guildId, { id: emojiId })).isOk()).toBe(true)

            // 15-16. emojis.edit & stickers.edit
            const editedEmoji = await client.emojis.edit({ guildId, id: emojiId }, { name: "party_blob" })
            expect(editedEmoji.isOk(), editedEmoji.isErr() ? String(editedEmoji.error) : "").toBe(true)
            if (editedEmoji.isOk()) {
                expect(editedEmoji.value.id).toBe(emojiId)
                expect(editedEmoji.value.name).toBe("party_blob")
            }

            const editedSticker = await client.stickers.edit(
                { guildId, id: stickerId },
                { name: "wave", description: null, tags: ["hello"] },
            )
            expect(editedSticker.isOk(), editedSticker.isErr() ? String(editedSticker.error) : "").toBe(true)
            if (editedSticker.isOk()) {
                expect(editedSticker.value.id).toBe(stickerId)
                expect(editedSticker.value.name).toBe("wave")
                expect(editedSticker.value.description).toBe("")
                expect(editedSticker.value.tags).toEqual(["hello"])
            }

            // Thread ID tracking: pass-through GET /channels/:id (public & private), GET /guilds/:id/threads/active,
            // plus synthetic POST .../threads and POST .../messages/:id/threads -> name-only threads.edit decodes cleanly
            const fetchedPublic = await client.channels.fetch(observedPublicThreadId)
            expect(fetchedPublic.isOk()).toBe(true)
            const renamedPublic = await client.threads.edit(observedPublicThreadId, { name: "renamed-public" })
            expect(renamedPublic.isOk(), renamedPublic.isErr() ? String(renamedPublic.error) : "").toBe(true)
            if (renamedPublic.isOk()) expect(renamedPublic.value.name).toBe("renamed-public")

            const fetchedPrivate = await client.channels.fetch(observedPrivateThreadId)
            expect(fetchedPrivate.isOk()).toBe(true)
            const renamedPrivate = await client.threads.edit(observedPrivateThreadId, { name: "renamed-private" })
            expect(renamedPrivate.isOk(), renamedPrivate.isErr() ? String(renamedPrivate.error) : "").toBe(true)
            if (renamedPrivate.isOk()) {
                expect(renamedPrivate.value.name).toBe("renamed-private")
                expect(renamedPrivate.value.type).toBe(ChannelType.PrivateThread)
            }

            const activeList = await client.threads.fetchActive(guildId)
            expect(activeList.isOk()).toBe(true)
            const renamedActive = await client.threads.edit(activeThreadId, { name: "renamed-active" })
            expect(renamedActive.isOk(), renamedActive.isErr() ? String(renamedActive.error) : "").toBe(true)
            if (renamedActive.isOk()) expect(renamedActive.value.name).toBe("renamed-active")

            const createdThread = await client.threads.create(channelId, { name: "fresh-thread" })
            expect(createdThread.isOk(), createdThread.isErr() ? String(createdThread.error) : "").toBe(true)
            if (createdThread.isOk()) {
                const renamedCreated = await client.threads.edit(createdThread.value.id, { name: "renamed-created" })
                expect(renamedCreated.isOk(), renamedCreated.isErr() ? String(renamedCreated.error) : "").toBe(true)
                if (renamedCreated.isOk()) expect(renamedCreated.value.name).toBe("renamed-created")
            }

            const fromMsgThread = await client.threads.createFromMessage(
                { channelId, id: starterMessageId },
                { name: "from-msg" },
            )
            expect(fromMsgThread.isOk(), fromMsgThread.isErr() ? String(fromMsgThread.error) : "").toBe(true)
            if (fromMsgThread.isOk()) {
                const renamedFromMsg = await client.threads.edit(fromMsgThread.value.id, { name: "renamed-from-msg" })
                expect(renamedFromMsg.isOk(), renamedFromMsg.isErr() ? String(renamedFromMsg.error) : "").toBe(true)
                if (renamedFromMsg.isOk()) expect(renamedFromMsg.value.name).toBe("renamed-from-msg")
            }
        } finally {
            await client.shutdown()
        }
    })

    test("replay enforces timeoutMs with monotonic performance.now even when fake timers freeze Date", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
        try {
            await using test = createDefaultTestClient({ world: true })
            await test.ready()
            let caught: unknown
            try {
                await test.replay(
                    [
                        { delayMs: 25, type: "MESSAGE_CREATE", payload: test.fixtures.message({ content: "first" }) },
                        { delayMs: 25, type: "MESSAGE_CREATE", payload: test.fixtures.message({ content: "second" }) },
                        { delayMs: 25, type: "MESSAGE_CREATE", payload: test.fixtures.message({ content: "third" }) },
                    ],
                    { timeoutMs: 40 },
                )
            } catch (error) {
                caught = error
            }
            expect(caught).toBeInstanceOf(TestTimeoutError)
            expect((caught as TestTimeoutError).wait).toBe("replay")
        } finally {
            vi.useRealTimers()
        }
    })

    test("TestWorld exposes live channel and guild getters on world and guild views", async () => {
        const world = createTestWorld({ botPermissions: Permissions.ManageChannels })
        const primaryGuildView = world.getGuild(world.guild.id)!
        const secondaryGuildView = world.addGuild({
            guild: { id: "8800", name: "Secondary Guild" },
            botPermissions: Permissions.ManageChannels,
        })
        await using test = createDefaultTestClient({ world })
        await test.ready()

        // Mutate primary default channel via REST and verify both world.channel and guildView.channel update live
        const editedPrimary = await test.client.channels.edit(world.channel.id, {
            name: "updated-general",
            topic: "Live topic",
        })
        expect(editedPrimary.isOk()).toBe(true)
        expect(world.channel.name).toBe("updated-general")
        expect(world.channel.topic).toBe("Live topic")
        expect(primaryGuildView.channel.name).toBe("updated-general")
        expect(primaryGuildView.channel.topic).toBe("Live topic")

        // Mutate secondary default channel via REST and verify secondaryGuildView.channel updates live
        const editedSecondary = await test.client.channels.edit(secondaryGuildView.channel.id, {
            name: "secondary-updated",
        })
        expect(editedSecondary.isOk()).toBe(true)
        expect(secondaryGuildView.channel.name).toBe("secondary-updated")

        // Mutate guilds map and verify live guild getter on world and publicView
        const renamedPrimaryGuild = Object.freeze({ ...world.guild, name: "Live Primary Guild" })
        world.guilds.set(world.guild.id, renamedPrimaryGuild)
        expect(world.guild.name).toBe("Live Primary Guild")
        expect(primaryGuildView.guild.name).toBe("Live Primary Guild")

        const renamedSecondaryGuild = Object.freeze({ ...secondaryGuildView.guild, name: "Live Secondary Guild" })
        world.guilds.set(secondaryGuildView.guild.id, renamedSecondaryGuild)
        expect(secondaryGuildView.guild.name).toBe("Live Secondary Guild")
    })
})
