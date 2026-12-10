import { Context, Effect, Exit } from "effect"
import { afterEach, describe, expect, test, vi } from "vitest"
import {
    ChannelType,
    ConfigurationError,
    commands,
    guards,
    type Message,
    type PrefixCommandMetadata,
    type PrefixCommandRouter,
    type PrefixCommandUnmatched,
} from "../../../src/index.js"
import { createFixtures } from "../../../src/testing.js"
import {
    commands as nativeCommands,
    guards as nativeGuards,
    type PrefixCommandRouter as NativePrefixCommandRouter,
} from "../../../src/effect.js"
import { modes } from "../../support/both-apis.js"
import { waitUntil } from "../../support/clock.js"
import { act, attach, commandFixture, configurationError, connect, createRouter } from "./command-fixture.js"

vi.mock("ws", (original) => import("../../support/ws-redirect.js").then((ws) => ws.redirectWebSocket(original)))

afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

class RolePolicy extends Context.Service<
    RolePolicy,
    { readonly allowedRoles: (guildId: string) => readonly string[] }
>()("RolePolicy") {}

class ChannelPolicy extends Context.Service<
    ChannelPolicy,
    { readonly allowedChannels: (guildId: string | undefined) => readonly string[] }
>()("ChannelPolicy") {}

class HelpPolicy extends Context.Service<HelpPolicy, { readonly visible: (name: string) => boolean }>()("HelpPolicy") {}

const sampleMessage = (content: string, overrides: Partial<Message> = {}): Message =>
    ({
        id: "100",
        channelId: "20",
        guildId: "40",
        content,
        type: 0,
        author: {
            id: "30",
            username: "alice",
            discriminator: "0001",
            globalName: null,
            avatar: null,
            avatarColor: null,
            isBot: false,
            flags: 0,
        },
        ...overrides,
    }) as Message

describe.each(modes)("%s Wave 2-A router and guard enhancements", (mode) => {
    const commandApi = mode === "default" ? commands : (nativeCommands as unknown as typeof commands)
    const guardSet: typeof guards = mode === "default" ? guards : (nativeGuards as unknown as typeof guards)

    test("router.dispatch runs matched commands directly without attaching a messageCreate listener", async () => {
        const remote = await commandFixture()
        const connected = await connect(mode)
        const calls: string[] = []
        const unmatchedReasons: string[] = []

        const router = createRouter(mode, {
            prefix: "!",
            onUnmatched: (_ctx: unknown, unmatched: PrefixCommandUnmatched) =>
                act(mode, () => {
                    unmatchedReasons.push(unmatched._tag)
                }),
        }).register({
            name: "echo",
            arguments: { text: { type: "text", rest: true } },
            execute: ({ values, reply }: { values: { text: string }; reply: (text: string) => unknown }) => {
                calls.push(values.text)
                return reply(`Echo: ${values.text}`) as never
            },
        })

        const dispatch = async (message: Message) => {
            if (mode === "default")
                return await (router as unknown as PrefixCommandRouter).dispatch(connected.client as never, message)
            return await Effect.runPromise(
                (router as unknown as NativePrefixCommandRouter).dispatch(connected.client as never, message),
            )
        }

        // Plain non-command message returns false and does not invoke onUnmatched
        expect(await dispatch(sampleMessage("hello world"))).toBe(false)
        expect(calls).toEqual([])
        expect(unmatchedReasons).toEqual([])

        // Unknown command returns false and invokes onUnmatched
        expect(await dispatch(sampleMessage("!missing"))).toBe(false)
        expect(unmatchedReasons).toEqual(["CommandUnknownName"])

        // Matched command returns true, executes handler, and sends reply
        expect(await dispatch(sampleMessage("!echo custom pipeline"))).toBe(true)
        expect(calls).toEqual(["custom pipeline"])
        expect(remote.replies()).toEqual(["Echo: custom pipeline"])

        // Invalid dispatch client/message rejects with ConfigurationError
        if (mode === "default") {
            const defaultRouter = router as unknown as PrefixCommandRouter
            await expect(defaultRouter.dispatch(null as never, sampleMessage("!echo hi"))).rejects.toThrow(
                ConfigurationError,
            )
            await expect(defaultRouter.dispatch(connected.client as never, null as never)).rejects.toThrow(
                ConfigurationError,
            )
        } else {
            const badClient = await Effect.runPromiseExit(
                (router as unknown as NativePrefixCommandRouter).dispatch(null as never, sampleMessage("!echo hi")),
            )
            expect(Exit.isFailure(badClient)).toBe(true)
        }
    })

    test("guardFeedbackWindowMs configures denial reply suppression and 0 disables it", async () => {
        const remote = await commandFixture()
        const connected = await connect(mode)

        // Invalid values throw ConfigurationError at create time
        expect(configurationError(() => createRouter(mode, { prefix: "!", guardFeedbackWindowMs: -1 }))).toBeInstanceOf(
            ConfigurationError,
        )
        expect(
            configurationError(() => createRouter(mode, { prefix: "!", guardFeedbackWindowMs: 1.5 })),
        ).toBeInstanceOf(ConfigurationError)

        const router = createRouter(mode, {
            prefix: "!",
            onReject: "reply",
            guardFeedbackWindowMs: 0,
        }).register({
            name: "locked",
            guard: () => act(mode, () => ({ deny: "Members only" })),
            execute: () => act(mode, () => undefined),
        })

        await attach(connected, router)
        remote.deliver("!locked")
        remote.deliver("!locked")
        await waitUntil(() => remote.replies().length === 2)
        expect(remote.replies()).toEqual(["Members only", "Members only"])
    })

    test('boolean arguments with aliases: "toggle" accept on/off/yes/no alongside true/false', async () => {
        const remote = await commandFixture()
        const connected = await connect(mode)

        // Standalone parseArgument checks: (token, descriptor)
        expect(commandApi.parseArgument("ON", { type: "boolean", aliases: "toggle" })).toBe(true)
        expect(commandApi.parseArgument("off", { type: "boolean", aliases: "toggle" })).toBe(false)
        expect(commandApi.parseArgument("Yes", { type: "boolean", aliases: "toggle" })).toBe(true)
        expect(commandApi.parseArgument("NO", { type: "boolean", aliases: "toggle" })).toBe(false)
        expect(commandApi.parseArgument("on", { type: "boolean" })).toBeUndefined()
        expect(
            configurationError(() => commandApi.parseArgument("on", { type: "boolean", aliases: "yesno" as never })),
        ).toBeInstanceOf(ConfigurationError)

        const values: boolean[] = []
        const router = createRouter(mode, { prefix: "!", onReject: "reply" }).register({
            name: "slowmode",
            arguments: { enabled: { type: "boolean", aliases: "toggle" } },
            execute: ({ values: parsed }: { values: { enabled: boolean } }) =>
                act(mode, () => {
                    values.push(parsed.enabled)
                }),
        })
        const focusedHelp = (router as unknown as PrefixCommandRouter)
            .help({ prefix: "!", maxLength: 2000, command: "slowmode" })
            .join("\n")
        expect(focusedHelp).toContain("true, false, on, off, yes or no")

        await attach(connected, router)
        remote.deliver("!slowmode on")
        remote.deliver("!slowmode NO")
        remote.deliver("!slowmode maybe")
        await waitUntil(() => values.length === 2 && remote.replies().length === 1)
        expect(values).toEqual([true, false])
        expect(remote.replies()[0]).toContain("true, false, on, off, yes or no")
    })

    test("allowUnmatchedQuotes lets trailing rest text accept natural prose while earlier arguments remain strict", async () => {
        const remote = await commandFixture()
        const connected = await connect(mode)

        // Direct parseQuoted option
        const proseInput = {
            source: "remind 2h don't forget \"keys",
            prefix: "!",
            message: sampleMessage("!remind 2h don't forget \"keys"),
        }
        expect(commandApi.parseQuoted(proseInput, { allowUnmatchedQuotes: true })).toEqual({
            name: "remind",
            args: ["2h", "don't", "forget", '"keys'],
            rawArgs: "2h don't forget \"keys",
        })
        expect(commandApi.parseQuoted(proseInput)).toEqual({
            name: "remind",
            reason: "A double quote was opened but never closed",
        })
        expect(
            configurationError(() => commandApi.parseQuoted(proseInput, { allowUnmatchedQuotes: "yes" as never })),
        ).toBeInstanceOf(ConfigurationError)

        // Integrated command schema rest argument with allowUnmatchedQuotes: true
        const captured: Array<{ delay: string; text: string }> = []
        const unmatched: string[] = []
        const router = createRouter(mode, {
            prefix: "!",
            parse: commandApi.parseQuoted,
            onUnmatched: (_ctx: unknown, info: PrefixCommandUnmatched) =>
                act(mode, () => {
                    unmatched.push(info._tag)
                }),
        }).register({
            name: "remind",
            arguments: {
                delay: { type: "text" },
                text: { type: "text", rest: true, allowUnmatchedQuotes: true },
            },
            execute: ({ values }: { values: { delay: string; text: string } }) =>
                act(mode, () => {
                    captured.push({ delay: values.delay, text: values.text })
                }),
        })

        await attach(connected, router)
        remote.deliver("!remind 2h don't forget \"keys")
        // An unmatched quote in the earlier non-rest argument must still be rejected
        remote.deliver('!remind "2h broken')
        await waitUntil(() => captured.length === 1 && unmatched.length === 1)
        expect(captured).toEqual([{ delay: "2h", text: "don't forget \"keys" }])
        expect(unmatched).toEqual(["CommandParserRejected"])
    })

    test("router.entries returns structured commands and groups, and filterHelp / sendHelp support async include", async () => {
        const remote = await commandFixture()
        const connected = await connect(mode)

        const router = createRouter(mode, { prefix: "!" })
            .register({
                name: "ping",
                description: "Check latency",
                execute: () => act(mode, () => undefined),
            })
            .register({
                name: "secret",
                description: "Hidden",
                hidden: true,
                execute: () => act(mode, () => undefined),
            })
            .registerGroup({ name: "mod", description: "Moderation tools" })
            .register(
                {
                    name: "ban",
                    description: "Ban a user",
                    execute: () => act(mode, () => undefined),
                },
                { group: ["mod"] },
            )
            .register({
                name: "help",
                execute: ({ sendHelp }: { sendHelp: (options?: unknown) => unknown }) =>
                    (mode === "default"
                        ? sendHelp({ include: async (entry: PrefixCommandMetadata) => entry.name !== "mod" })
                        : sendHelp({
                              include: (entry: PrefixCommandMetadata) => Effect.succeed(entry.name !== "mod"),
                          })) as never,
            })

        // entries() returns all commands and groups in registration order including hidden ones
        const typedDefaultRouter = router as unknown as PrefixCommandRouter
        const entries = typedDefaultRouter.entries()
        expect(Object.isFrozen(entries)).toBe(true)
        expect(
            entries.map((entry: PrefixCommandMetadata) => [entry.name, entry.kind ?? "command", entry.hidden === true]),
        ).toEqual([
            ["ping", "command", false],
            ["secret", "command", true],
            ["mod", "group", false],
            ["ban", "command", false],
            ["help", "command", false],
        ])

        // Sync router.help() stays synchronous
        const syncPages = typedDefaultRouter.help({ prefix: "!", maxLength: 2000 })
        expect(syncPages.join("\n")).toContain("ping")
        expect(syncPages.join("\n")).toContain("mod")
        expect(syncPages.join("\n")).not.toContain("secret")

        // filterHelp evaluates async / Effect include predicate and skips hidden entries before calling include
        const seenNames: string[] = []
        const asyncPages =
            mode === "default"
                ? await typedDefaultRouter.filterHelp({
                      prefix: "!",
                      maxLength: 2000,
                      include: async (entry: PrefixCommandMetadata) => {
                          seenNames.push(entry.name)
                          return entry.name === "ping"
                      },
                  })
                : await Effect.runPromise(
                      (router as unknown as NativePrefixCommandRouter).filterHelp({
                          prefix: "!",
                          maxLength: 2000,
                          include: (entry) =>
                              Effect.sync(() => {
                                  seenNames.push(entry.name)
                                  return entry.name === "ping"
                              }),
                      }),
                  )
        expect(seenNames).not.toContain("secret")
        expect(asyncPages.join("\n")).toContain("ping")
        expect(asyncPages.join("\n")).not.toContain("mod")

        // context.sendHelp with async / Effect include sends filtered help
        await attach(connected, router)
        remote.deliver("!help")
        await waitUntil(() => remote.replies().length === 1)
        expect(remote.replies()[0]).toContain("ping")
        expect(remote.replies()[0]).not.toContain("mod")
    })

    test("guards.channelOnly supports includeThreads (cache + fetch) and dynamic resolvers (empty fails closed)", async () => {
        let channelFetches = 0
        const fx = createFixtures()
        const remote = await commandFixture((call) => {
            if (call.method === "GET" && call.path === "/api/v1/channels/70") {
                channelFetches += 1
                return Response.json(
                    fx.thread({
                        id: "70",
                        guild_id: "40",
                        type: ChannelType.PublicThread,
                        name: "support-thread",
                        parent_id: "50",
                    }),
                )
            }
            if (call.method === "GET" && call.path === "/api/v1/channels/71") {
                channelFetches += 1
                return Response.json(
                    fx.thread({
                        id: "71",
                        guild_id: "40",
                        type: ChannelType.PublicThread,
                        name: "other-thread",
                        parent_id: "99",
                    }),
                )
            }
            return undefined
        })
        const connected = await connect(mode, { cache: { channels: true } })
        const ran: string[] = []
        let allowedDynamic: readonly string[] = ["50"]

        const router = createRouter(mode, { prefix: "!", onReject: "reply", guardFeedbackWindowMs: 0 })
            .register({
                name: "threaded",
                guard: guardSet.channelOnly("50", { includeThreads: true }),
                execute: ({ message }: { message: Message }) =>
                    act(mode, () => {
                        ran.push(`threaded:${message.channelId}`)
                    }),
            })
            .register({
                name: "dynamic",
                guard: guardSet.channelOnly(() => act(mode, () => allowedDynamic) as never, { includeThreads: true }),
                execute: ({ message }: { message: Message }) =>
                    act(mode, () => {
                        ran.push(`dynamic:${message.channelId}`)
                    }),
            })

        await attach(connected, router)
        // Direct match in allowed channel does not fetch
        remote.deliver("!threaded", { guildId: "40", channelId: "50" })
        // Thread under allowed parent 50 fetches once, caches, and allows
        remote.deliver("!threaded", { guildId: "40", channelId: "70" })
        await waitUntil(() => ran.length === 2)
        // Second call in same thread hits channel cache with zero extra REST calls
        remote.deliver("!threaded", { guildId: "40", channelId: "70" })
        // Thread under disallowed parent 99 denies
        remote.deliver("!threaded", { guildId: "40", channelId: "71" })
        // DM message in non-listed channel does NOT fetch even with includeThreads: true
        remote.deliver("!threaded", { channelId: "88" })
        await waitUntil(() => ran.length === 3 && remote.replies().length === 2)
        expect(ran).toEqual(["threaded:50", "threaded:70", "threaded:70"])
        expect(channelFetches).toBe(2)

        // Dynamic resolver returning empty array fails closed without fetching channel
        allowedDynamic = []
        const fetchesBeforeEmpty = channelFetches
        remote.deliver("!dynamic", { guildId: "40", channelId: "70" })
        await waitUntil(() => remote.replies().length === 3)
        expect(channelFetches).toBe(fetchesBeforeEmpty)

        // Dynamic resolver updated to allow parent 50 matches cached thread 70
        allowedDynamic = ["50"]
        remote.deliver("!dynamic", { guildId: "40", channelId: "70" })
        await waitUntil(() => ran.length === 4)
        expect(ran.at(-1)).toBe("dynamic:70")
    })

    test("guards.requireRoles supports dynamic resolvers, fails closed on empty array and skips resolver in DMs", async () => {
        let memberFetches = 0
        const remote = await commandFixture((call) => {
            if (call.method === "GET" && call.path === "/api/v1/guilds/40/members/30") {
                memberFetches += 1
                return Response.json({
                    user: { id: "30", username: "alice", discriminator: "0001", bot: false },
                    roles: ["100"],
                    joined_at: "2026-09-08T12:00:00Z",
                    deaf: false,
                    mute: false,
                })
            }
            return undefined
        })
        const connected = await connect(mode)
        const ran: string[] = []
        let resolverCalls = 0
        let requiredRoles: readonly string[] = []

        const router = createRouter(mode, { prefix: "!", onReject: "reply", guardFeedbackWindowMs: 0 }).register({
            name: "staff",
            guard: guardSet.requireRoles(
                () => {
                    resolverCalls += 1
                    return act(mode, () => requiredRoles) as never
                },
                { mode: "all" },
            ),
            execute: ({ message }: { message: Message & { readonly guildId: string } }) =>
                act(mode, () => {
                    ran.push(message.guildId)
                }),
        })

        await attach(connected, router)
        // DM denies before invoking resolver or fetching member
        remote.deliver("!staff")
        await waitUntil(() => remote.replies().length === 1)
        expect(resolverCalls).toBe(0)
        expect(memberFetches).toBe(0)

        // Empty array from resolver fails closed even in mode: "all" without fetching member
        remote.deliver("!staff", { guildId: "40" })
        await waitUntil(() => remote.replies().length === 2)
        expect(resolverCalls).toBe(1)
        expect(memberFetches).toBe(0)

        // Returning ["100"] fetches member and allows
        requiredRoles = ["100"]
        remote.deliver("!staff", { guildId: "40" })
        await waitUntil(() => ran.length === 1)
        expect(ran).toEqual(["40"])
        expect(memberFetches).toBe(1)
    })
})

test("Effect API dynamic guards and filterHelp propagate Effect service requirements", async () => {
    const remote = await commandFixture((call) => {
        if (call.method === "GET" && call.path === "/api/v1/guilds/40/members/30") {
            return Response.json({
                user: { id: "30", username: "alice", discriminator: "0001", bot: false },
                roles: ["200"],
                joined_at: "2026-09-08T12:00:00Z",
                deaf: false,
                mute: false,
            })
        }
        return undefined
    })
    const connected = await connect("native")
    const executed: string[] = []

    const router = nativeCommands.create({ prefix: "!" }).register({
        name: "modonly",
        guard: [
            nativeGuards.requireRoles((ctx) =>
                RolePolicy.use((p) => Effect.succeed(p.allowedRoles(ctx.message.guildId))),
            ),
            nativeGuards.channelOnly((ctx) =>
                ChannelPolicy.use((p) => Effect.succeed(p.allowedChannels(ctx.message.guildId))),
            ),
        ],
        execute: ({ message }) =>
            Effect.sync(() => {
                // Guild message narrowing still holds alongside Effect service propagation
                const guildId: string = message.guildId
                executed.push(guildId)
            }),
    })

    const helpPages = await Effect.runPromise(
        router
            .filterHelp({
                prefix: "!",
                maxLength: 2000,
                include: (entry) => HelpPolicy.use((p) => Effect.succeed(p.visible(entry.name))),
            })
            .pipe(Effect.provideService(HelpPolicy, { visible: (name) => name === "modonly" })),
    )
    expect(helpPages.join("\n")).toContain("modonly")

    const services = Context.make(RolePolicy, { allowedRoles: () => ["200"] }).pipe(
        Context.add(ChannelPolicy, { allowedChannels: () => ["55"] }),
    )
    const dispatched = await Effect.runPromise(
        router
            .dispatch(connected.client as never, sampleMessage("!modonly", { guildId: "40", channelId: "55" }))
            .pipe(Effect.provide(services)),
    )
    expect(dispatched).toBe(true)
    expect(executed).toEqual(["40"])
    expect(remote.calls.some((call) => call.path === "/api/v1/guilds/40/members/30")).toBe(true)
})
