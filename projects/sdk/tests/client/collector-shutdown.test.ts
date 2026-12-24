/*
 * A collector callback that shuts its own client down. Closure waits for collector callbacks, so a callback that awaits
 * that closure must not hold it open, while the rest of a callback's work and every cleanup defect still count
 */
import { Cause, Effect, Exit, Scope } from "effect"
import { ok, type ResultAsync } from "neverthrow"
import { expect, onTestFinished, test } from "vitest"
import { SdkDefect, type Client, type FailureReport } from "../../src/index.js"
import { createTestClient as createNativeTestClient } from "../../src/effect-testing.js"
import { createTestClient, type Fixtures } from "../../src/testing.js"
import { hostTurnsUntil } from "../support/client-clock.js"

const kinds = ["message", "reaction"] as const
type Kind = (typeof kinds)[number]
const drains = [0, 60_000]
const cases = kinds.flatMap((kind) => drains.map((drainMs) => ({ kind, drainMs })))

const promptId = "77"
/** The event that runs the callback of a collector in the fixture channel */
const trigger = (kind: Kind, fixtures: Fixtures): [string, unknown] =>
    kind === "message"
        ? ["MESSAGE_CREATE", fixtures.message({ content: "stop" })]
        : [
              "MESSAGE_REACTION_ADD",
              {
                  message_id: promptId,
                  channel_id: fixtures.ids.channel,
                  guild_id: fixtures.ids.guild,
                  user_id: fixtures.ids.user,
                  emoji: { name: "👍" },
              },
          ]

async function openDefault() {
    const reports: FailureReport[] = []
    const bot = await createTestClient({
        gateway: { ignoredEvents: [] },
        onError: (report) => void reports.push(report),
    })
    onTestFinished(() => {
        // Every test ends with a closed client. Not waiting here keeps a callback that never ends from blocking the run
        void bot.client.shutdown().then(
            () => undefined,
            () => undefined,
        )
    })
    await bot.ready()
    const { channel } = bot.fixtures.ids
    return {
        bot,
        reports,
        channel,
        codes: () => bot.logs().map((record) => record.code),
        collect: (kind: Kind, callback: (signal: AbortSignal) => unknown) =>
            kind === "message"
                ? bot.client.messages.collect(channel, {
                      maxMessages: 2,
                      onMessage: (_message, signal) => callback(signal),
                  })
                : bot.client.messages.collectReactions(
                      { channelId: channel, id: promptId },
                      { maxReactions: 2, onReaction: (_reaction, signal) => callback(signal) },
                  ),
        run: async (kind: Kind) => {
            const [type, payload] = trigger(kind, bot.fixtures)
            await bot.emit(type as "MESSAGE_CREATE", payload as never)
        },
    }
}

/** The ways a callback can chain work on the closure it started, which only a wait for the chain turns into a wait */
const chains: Record<
    string,
    (
        shutdown: ReturnType<Client["shutdown"]>,
        work: () => undefined,
    ) => ResultAsync<unknown, unknown> | PromiseLike<unknown>
> = {
    "then with one function": (shutdown, work) => shutdown.then(work),
    "then with two functions": (shutdown, work) => shutdown.then(work, work),
    "then with two bound functions": (shutdown, work) => shutdown.then(work.bind(undefined), work.bind(undefined)),
    map: (shutdown, work) => shutdown.map(work),
    mapErr: (shutdown, work) => shutdown.mapErr(work),
    andThen: (shutdown, work) => shutdown.andThen(() => ok(work())),
    match: (shutdown, work) => shutdown.match(work, work),
    "match and catch": (shutdown, work) => shutdown.match(work, work).catch(work),
    "match and finally": (shutdown, work) => shutdown.match(work, work).finally(work),
    "several methods": (shutdown, work) =>
        shutdown.map(work).match(work, work).then(work).finally(work).then(work, work),
}

/** The ways a callback can wait for the closure it started */
const waits: Record<string, (client: Client, drainMs: number) => unknown> = {
    "awaits shutdown": async (client, drainMs) => {
        await client.shutdown({ drainMs })
    },
    "returns shutdown": (client, drainMs) => client.shutdown({ drainMs }),
    "awaits Promise.all with shutdown": async (client, drainMs) => {
        await Promise.all([client.shutdown({ drainMs }), Promise.resolve()])
    },
    "awaits waitForClose after starting shutdown": async (client, drainMs) => {
        void client.shutdown({ drainMs })
        await client.waitForClose()
    },
}

for (const [name, chain] of Object.entries(chains)) {
    waits[`awaits shutdown with ${name}`] = async (client, drainMs) => {
        await chain(client.shutdown({ drainMs }), () => undefined)
    }
    waits[`returns shutdown with ${name}`] = (client, drainMs) => chain(client.shutdown({ drainMs }), () => undefined)
}

for (const [name, wait] of Object.entries(waits))
    test.each(cases)(
        `a default $kind collector callback that ${name} with a drain of $drainMs ms closes the client`,
        async ({ kind, drainMs }) => {
            const { bot, reports, codes, collect, run } = await openDefault()
            let aborted: AbortSignal | undefined
            const ended = Promise.withResolvers<void>()
            const collector = collect(kind, async (signal) => {
                aborted = signal
                await wait(bot.client, drainMs)
                ended.resolve()
            })
            await run(kind)
            const result = await collector.result()
            expect(result.isErr() && result.error._tag).toBe("ClientClosedError")
            await ended.promise
            expect(bot.client.state).toBe("Closed")
            expect(aborted?.aborted).toBe(true)
            expect(reports).toEqual([])
            expect(codes()).toContain("lifecycle.shutdownComplete")
            for (const code of ["collectors.failed", "lifecycle.drainTimedOut", "lifecycle.cleanupFailed"])
                expect(codes()).not.toContain(code)
        },
    )

const unawaited = Object.entries(chains).flatMap(([name, chain]) => cases.map((each) => ({ ...each, name, chain })))
test.each(unawaited)(
    "closure still waits for a default $kind collector callback that chains $name on a shutdown of $drainMs ms without awaiting it",
    async ({ kind, drainMs, chain }) => {
        const { bot, collect, run } = await openDefault()
        const order: string[] = []
        const working = Promise.withResolvers<void>()
        const aborted = Promise.withResolvers<void>()
        collect(kind, async (signal) => {
            signal.addEventListener("abort", () => aborted.resolve(), { once: true })
            void chain(bot.client.shutdown({ drainMs }), () => undefined)
            await working.promise
            order.push("callback")
        })
        await run(kind)
        await aborted.promise
        void bot.client.waitForClose().then(() => order.push("closed"))
        await hostTurnsUntil(() => bot.client.state === "Closing")
        // Closure must stay open for as long as the callback works, so give it more turns than it needs to finish
        let turns = 0
        await hostTurnsUntil(() => ++turns > 20)
        expect(order).toEqual([])
        working.resolve()
        await hostTurnsUntil(() => order.length === 2)
        expect(order).toEqual(["callback", "closed"])
    },
)

test("a promise chained on a shutdown keeps its value and its failure", async () => {
    const { bot } = await openDefault()
    const shutdown = bot.client.shutdown()
    const closed = shutdown.then((result) => result.isOk())
    expect(closed).toBeInstanceOf(Promise)
    expect(await closed).toBe(true)
    expect(await Promise.all([closed, shutdown.map(() => 1).unwrapOr(2)])).toEqual([true, 1])
    const failure = new Error("chained")
    const failed = shutdown.then(() => {
        throw failure
    })
    await expect(failed).rejects.toBe(failure)
    await expect(Promise.resolve(failed).finally(() => undefined)).rejects.toBe(failure)
})

test("a default collector callback that awaits another client's shutdown still holds its own client open", async () => {
    const first = await openDefault()
    const second = await openDefault()
    const working = Promise.withResolvers<void>()
    const reached = Promise.withResolvers<void>()
    let finished = false
    first.collect("message", async () => {
        await second.bot.client.shutdown()
        reached.resolve()
        await working.promise
        finished = true
    })
    await first.run("message")
    await reached.promise
    const closed = first.bot.client.shutdown().then(() => finished)
    await hostTurnsUntil(() => first.bot.client.state === "Closing")
    working.resolve()
    expect(await closed).toBe(true)
})

test.each(drains)(
    "a default collector callback that awaits a %s ms shutdown sees its cleanup defect",
    async (drainMs) => {
        const { bot, channel, codes, collect, run } = await openDefault()
        const fault = new Error("listener-cleanup-sentinel")
        const { signal } = new AbortController()
        // Shutdown collects the cleanup outcome of every collector that has a callback
        bot.client.messages.collect(channel, {
            filter: () => false,
            onMessage: () => undefined,
            signal: {
                aborted: false,
                addEventListener: signal.addEventListener.bind(signal),
                removeEventListener: () => {
                    throw fault
                },
            } as unknown as AbortSignal,
        })
        const rejected = Promise.withResolvers<unknown>()
        collect("message", async () => {
            await bot.client.shutdown({ drainMs }).then(() => rejected.resolve(undefined), rejected.resolve)
        })
        await run("message")
        for (const error of [
            await rejected.promise,
            await bot.client.waitForClose().then(String, (error: unknown) => error),
        ])
            expect(error instanceof SdkDefect && error.reasons).toEqual([
                expect.objectContaining({ kind: "Defect", origin: "application", defect: fault }),
            ])
        expect(codes().filter((code) => code === "lifecycle.cleanupFailed")).toHaveLength(1)
    },
)

test.each(cases)(
    "a native $kind collector callback that shuts down with a drain of $drainMs ms keeps its cleanup defect",
    async ({ kind, drainMs }) => {
        const fault = new Error("collector-cleanup-sentinel")
        for (const awaited of [true, false]) {
            const scope = Scope.makeUnsafe()
            const reports: unknown[] = []
            const bot = await Effect.runPromise(
                createNativeTestClient({
                    gateway: { ignoredEvents: [] },
                    onError: (report) => Effect.sync(() => void reports.push(report)),
                }).pipe(Scope.provide(scope)),
            )
            await Effect.runPromise(bot.ready())
            const stop = () =>
                (awaited
                    ? bot.client.shutdown({ drainMs })
                    : bot.client.shutdown({ drainMs }).pipe(Effect.forkDetach, Effect.andThen(Effect.never))
                ).pipe(Effect.ensuring(Effect.die(fault)))
            const { channel } = bot.fixtures.ids
            const result = await Effect.runPromise(
                (kind === "message"
                    ? Effect.map(bot.client.messages.collect(channel, { maxMessages: 2, onMessage: stop }), (opened) =>
                          Effect.asVoid(opened.result()),
                      )
                    : Effect.map(
                          bot.client.messages.collectReactions(
                              { channelId: channel, id: promptId },
                              { maxReactions: 2, onReaction: stop },
                          ),
                          (opened) => Effect.asVoid(opened.result()),
                      )
                ).pipe(Scope.provide(scope)),
            )
            const [type, payload] = trigger(kind, bot.fixtures)
            await Effect.runPromise(bot.emit(type as "MESSAGE_CREATE", payload as never))
            for (const exit of [
                await Effect.runPromise(Effect.exit(result)),
                await Effect.runPromise(Effect.exit(bot.client.waitForClose())),
            ] as readonly Exit.Exit<unknown, unknown>[])
                expect(
                    Exit.isFailure(exit)
                        ? exit.cause.reasons.filter(Cause.isDieReason).map((reason) => reason.defect)
                        : [],
                ).toEqual([fault])
            expect(bot.client.state).toBe("Closed")
            expect(reports).toEqual([])
            await Effect.runPromiseExit(Scope.close(scope, Exit.void))
        }
    },
)
