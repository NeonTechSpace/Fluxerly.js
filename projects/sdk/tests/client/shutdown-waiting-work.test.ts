import { Cause, Effect, Exit, Scope } from "effect"
import { describe, expect, onTestFinished, test } from "vitest"
import { ClientClosedError, commands } from "../../src/index.js"
import { commands as nativeCommands } from "../../src/effect.js"
import { createTestClient as createNativeTestClient } from "../../src/effect-testing.js"
import { createTestClient } from "../../src/testing.js"
import { waitUntil } from "../support/clock.js"

const timeoutMs = 600_000

/** A connected native client whose failures are collected through onError */
async function connectNative() {
    const reported: unknown[] = []
    const scope = Scope.makeUnsafe()
    const api = await Effect.runPromise(
        createNativeTestClient({
            world: { syncGateway: true, botPermissions: 8n },
            onError: (report) => Effect.sync(() => void reported.push(report.error)),
        }).pipe(Scope.provide(scope)),
    )
    onTestFinished(async () => {
        await Effect.runPromise(Effect.exit(api.shutdown()))
        await Effect.runPromise(Scope.close(scope, Exit.void))
    })
    await Effect.runPromise(api.ready())
    const world = api.world!
    const author = world.personas.member.user!
    return {
        api,
        scope,
        reported,
        channelId: world.channel.id,
        guildId: world.guild.id,
        userId: author.id,
        say: () =>
            Effect.runPromise(
                api.emit(
                    "MESSAGE_CREATE",
                    api.fixtures.message({
                        content: "start",
                        channel_id: world.channel.id,
                        guild_id: world.guild.id,
                        author,
                    }),
                ),
            ),
    }
}

type Connected = Awaited<ReturnType<typeof connectNative>>

/** Everything an application can wait for that client closure ends */
const waits: readonly (readonly [string, (connected: Connected) => Effect.Effect<unknown, unknown>])[] = [
    ["ask", ({ api, channelId, userId }) => api.client.messages.ask(channelId, "Name?", { userId, timeoutMs })],
    [
        "confirm",
        ({ api, channelId }) => api.client.messages.confirm(channelId, "Sure?", { users: () => true, timeoutMs }),
    ],
    ["paginate", ({ api, channelId }) => api.client.messages.paginate(channelId, ["1", "2"], { users: () => true })],
    [
        "a collector's result",
        ({ api, channelId, guildId }) =>
            Effect.scoped(
                Effect.flatMap(api.client.messages.collect(channelId, { guildId, timeoutMs }), (collector) =>
                    collector.result(),
                ),
            ),
    ],
    ["an event", ({ api }) => api.client.waitFor("guildMemberAdd", { timeoutMs })],
]

describe.each(waits)("native client shutdown while application code waits for %s", (_name, wait) => {
    test.each([
        ["a handler", 0],
        ["a handler, after a drain", 20],
        ["a collector callback", 0],
        ["a scheduled task", 0],
    ])("ends %s without reporting the closure as its failure", async (owner, drainMs) => {
        const connected = await connectNative()
        const { api, scope, channelId, reported } = connected
        let waiting = false
        let ended: Exit.Exit<unknown, unknown> | undefined
        const work = Effect.sync(() => void (waiting = true)).pipe(
            Effect.andThen(wait(connected)),
            Effect.onExit((exit) => Effect.sync(() => void (ended = exit))),
        )
        const register: Effect.Effect<unknown, unknown, Scope.Scope> = owner.startsWith("a handler")
            ? api.client.on("messageCreate", () => work)
            : owner === "a scheduled task"
              ? api.client.schedule(work)
              : api.client.messages.collect(channelId, { timeoutMs, maxMessages: 2, onMessage: () => work })
        await Effect.runPromise(register.pipe(Scope.provide(scope)))
        if (owner !== "a scheduled task") await connected.say()
        await waitUntil(() => waiting)
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(ended).toBeUndefined()

        await Effect.runPromise(api.client.shutdown(drainMs > 0 ? { drainMs } : undefined))
        expect(ended !== undefined && Exit.isFailure(ended)).toBe(true)
        expect(reported).toEqual([])
        expect(api.failures()).toEqual([])
    })
})

/** Hold a handler until its client drains, so the handler starts to wait for something that can no longer happen */
function drainGate() {
    let open = () => {}
    const opened = new Promise<void>((resolve) => void (open = resolve))
    return { opened, open }
}

describe.each(["a handler", "a command"])("%s that starts to wait after a drain began", (owner) => {
    test.each(["ask", "an event"])("ends quietly for %s in the Effect API", async (wait) => {
        const { api, scope, channelId, userId, guildId, reported } = await connectNative()
        const gate = drainGate()
        let ended: Exit.Exit<unknown, unknown> | undefined
        let started = false
        const work = Effect.promise(() => ((started = true), gate.opened)).pipe(
            Effect.andThen(
                Effect.suspend((): Effect.Effect<unknown, unknown> =>
                    wait === "ask"
                        ? api.client.messages.ask(channelId, "Name?", { userId, timeoutMs })
                        : api.client.waitFor("guildMemberAdd", { timeoutMs }),
                ),
            ),
            Effect.onExit((exit) => Effect.sync(() => void (ended = exit))),
        )
        const register: Effect.Effect<unknown, unknown, Scope.Scope> =
            owner === "a handler"
                ? api.client.on("messageCreate", () => work)
                : nativeCommands
                      .create({ prefix: "!" })
                      .register({ name: "start", execute: () => work })
                      .attach(api.client)
        await Effect.runPromise(register.pipe(Scope.provide(scope)))
        await Effect.runPromise(
            api.emit(
                "MESSAGE_CREATE",
                api.fixtures.message({ content: "!start", channel_id: channelId, guild_id: guildId }),
            ),
        )
        await waitUntil(() => started)
        const closed = Effect.runPromise(api.client.shutdown({ drainMs: 30_000 }))
        await new Promise((resolve) => setTimeout(resolve, 20))
        gate.open()
        await closed
        expect(ended !== undefined && Exit.isFailure(ended) && Cause.squash(ended.cause)).toBeInstanceOf(
            ClientClosedError,
        )
        expect(reported).toEqual([])
        expect(api.failures()).toEqual([])
    })

    test.each(["ask", "an event"])("ends quietly for %s in the default API", async (wait) => {
        const reported: unknown[] = []
        const api = createTestClient({
            world: { syncGateway: true, botPermissions: 8n },
            onError: (report) => void reported.push(report.error),
        })
        await api.ready()
        const world = api.world!
        const channelId = world.channel.id
        const gate = drainGate()
        let ended: unknown
        let started = false
        const work = async () => {
            started = true
            await gate.opened
            const result =
                wait === "ask"
                    ? await api.client.messages.ask(channelId, "Name?", {
                          userId: world.personas.member.user.id,
                          timeoutMs,
                      })
                    : await api.client.waitFor("guildMemberAdd", { timeoutMs })
            if (result.isOk()) return
            ended = result.error
            throw result.error
        }
        if (owner === "a handler") api.client.on("messageCreate", work)
        else commands.create({ prefix: "!" }).register({ name: "start", execute: work }).attach(api.client)
        await api.emit(
            "MESSAGE_CREATE",
            api.fixtures.message({ content: "!start", channel_id: channelId, guild_id: world.guild.id }),
        )
        await waitUntil(() => started)
        const closed = api.client.shutdown({ drainMs: 30_000 })
        await new Promise((resolve) => setTimeout(resolve, 20))
        gate.open()
        await closed
        expect(ended).toBeInstanceOf(ClientClosedError)
        expect(reported).toEqual([])
        expect(api.failures()).toEqual([])
    })
})

test("shutdown interrupts every running handler before any of them sees the closed client", async () => {
    const { api, scope, channelId, reported, say } = await connectNative()
    const exits: Exit.Exit<unknown, unknown>[] = []
    let started = 0
    await Effect.runPromise(
        api.client
            .on("messageCreate", (message) =>
                message.content !== "start"
                    ? Effect.void
                    : Effect.sync(() => void (started += 1)).pipe(
                          Effect.andThen(api.client.messages.confirm(channelId, "Sure?", { users: () => true })),
                          Effect.onExit((exit) => Effect.sync(() => void exits.push(exit))),
                      ),
            )
            .pipe(Scope.provide(scope)),
    )
    for (let index = 0; index < 4; index += 1) await say()
    await waitUntil(() => started === 4 && api.requests().filter((request) => request.method === "PUT").length === 8)
    await Effect.runPromise(api.client.shutdown())
    expect(exits).toHaveLength(4)
    expect(exits.every((exit) => Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause))).toBe(true)
    expect(reported).toEqual([])
    expect(api.failures()).toEqual([])
})

test("a handler's ClientClosedError is still reported when its own client did not close", async () => {
    const { api, scope, reported, say } = await connectNative()
    // The same error from another client, or raised by the application itself, is a failure of the handler
    const other = createTestClient()
    await other.ready()
    await other.client.shutdown()
    const errors = [(await other.client.messages.send("20", "late"))._unsafeUnwrapErr(), new ClientClosedError()]
    let next = 0
    await Effect.runPromise(
        api.client.on("messageCreate", () => Effect.fail(errors[next++])).pipe(Scope.provide(scope)),
    )
    await say()
    await say()
    await waitUntil(() => reported.length === 2)
    expect(reported[0]).toBe(errors[0])
    expect(reported[1]).toBe(errors[1])
})
