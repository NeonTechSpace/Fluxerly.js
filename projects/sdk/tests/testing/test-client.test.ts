import { setImmediate as turn } from "node:timers/promises"
import { Cause, Effect, Exit, Fiber, Scope } from "effect"
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest"
import {
    ClientClosedError,
    ConfigurationError,
    createClient,
    type EventContext,
    type EventMap,
    type EventName,
    type LogRecord,
} from "../../src/index.js"
import {
    createTestClient as createDefaultTestClient,
    type TestClient as DefaultTestClient,
    type TestClientOptions,
} from "../../src/testing.js"
import {
    createTestClient as createNativeTestClient,
    type TestClient as NativeTestClient,
} from "../../src/effect-testing.js"
import * as nativeTesting from "../../src/effect-testing.js"
import * as defaultTesting from "../../src/testing.js"
import { fixtureToken } from "../../src/internal/testing/fixtures.js"
import { modes, type Mode } from "../support/both-apis.js"
import { sdkClock } from "../support/client-clock.js"
import { settle } from "../support/settle.js"
import { ownedResources } from "../support/owned-resources.js"

afterEach(() => {
    vi.restoreAllMocks()
})

/**
 * One test client driven through either API style with the same promise-returning calls, so each behavior below is
 * checked once per style. Native effects run here, and native registrations use the test-owned scope
 */
interface Driver {
    readonly test: DefaultTestClient | NativeTestClient
    ready(): Promise<void>
    emit(type: string, payload: unknown, options?: { readonly shardId?: number }): Promise<void>
    disconnect(options?: {
        readonly shardId?: number
        readonly code?: number
        readonly endSession?: boolean
    }): Promise<void>
    on<K extends EventName>(event: K, handler: (value: EventMap[K], context: EventContext) => void): Promise<void>
    shutdown(): Promise<void>
}

async function open(mode: Mode, options: TestClientOptions = {}): Promise<Driver> {
    if (mode === "default") {
        const test = createDefaultTestClient(options)
        onTestFinished(() => test.shutdown())
        return {
            test,
            ready: () => test.ready(),
            emit: async (type, payload, emitOptions) => test.emit(type, payload, emitOptions),
            disconnect: async (disconnectOptions) => test.disconnect(disconnectOptions),
            on: async (event, handler) =>
                void test.client.on(event, (value, _signal, context) => handler(value as never, context)),
            shutdown: () => test.shutdown(),
        }
    }
    const scope = Scope.makeUnsafe()
    onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)))
    const test = await Effect.runPromise(createNativeTestClient(options as never).pipe(Scope.provide(scope)))
    return {
        test,
        ready: () => Effect.runPromise(test.ready()),
        emit: (type, payload, emitOptions) => Effect.runPromise(test.emit(type, payload, emitOptions)),
        disconnect: (disconnectOptions) => Effect.runPromise(test.disconnect(disconnectOptions)),
        on: async (event, handler) => {
            await Effect.runPromise(
                test.client
                    .on(event, (value, context) => Effect.sync(() => handler(value as never, context)))
                    .pipe(Scope.provide(scope)),
            )
        },
        shutdown: () => Effect.runPromise(test.shutdown()),
    }
}

/** Resolve with the first value a handler receives */
function first<A>() {
    const { promise, resolve } = Promise.withResolvers<A>()
    return { promise, handler: (value: A) => resolve(value) }
}

/** The failure a promise rejects with, or the defect a native Effect died with */
async function misuse(run: () => Promise<unknown>): Promise<unknown> {
    try {
        await run()
    } catch (error) {
        if (Cause.isCause(error)) return Cause.squash(error)
        // Effect.runPromise rejects with the squashed defect for a failed or dying Effect
        return error
    }
    return expect.fail("Expected the control to fail")
}

describe.each(modes)("%s test client", (mode) => {
    test("visiting subscriptions focus the first two distinct channels and reject malformed IDs before sending", async () => {
        const driver = await open(mode)
        await driver.ready()
        const { gateway } = driver.test.client
        await settle(
            gateway.updateSubscriptions({
                "100": { focusedChannelId: [" 200 ", "200", "201", "202"] as const },
                "101": { focusedChannelId: "203" },
                "102": { focusedChannelId: [] },
                "103": { focusedChannelId: null },
            }),
        )
        await expect(
            settle(gateway.updateSubscriptions({ "100": { focusedChannelId: ["200", "200", "0"] } })),
        ).rejects.toMatchObject({
            reason: "input",
            inputValidation: { path: "subscriptions.100.focusedChannelId[2]", constraint: "format" },
        })
        expect(
            driver.test
                .commands()
                .filter((command) => command.op === 14)
                .map((command) => command.d),
        ).toEqual([
            {
                subscriptions: {
                    "100": { focused_channel_id: ["200", "201"] },
                    "101": { focused_channel_id: "203" },
                    "102": { focused_channel_id: [] },
                    "103": { focused_channel_id: null },
                },
            },
        ])
    })

    test("rejects auto-suppressed events registered after READY without consuming a sequence", async () => {
        const driver = await open(mode, { gateway: { ignoredEvents: "auto" } })
        await driver.ready()
        const deliveries: unknown[] = []
        await driver.on("typingStart", (event) => void deliveries.push(event))
        const raw = first<EventMap["raw"]>()
        await driver.on("raw", raw.handler)
        const error = await misuse(() => driver.emit("TYPING_START", { channel_id: "20", user_id: "30", timestamp: 1 }))
        expect(error).toBeInstanceOf(ConfigurationError)
        expect(error).toMatchObject({ field: "event", hint: expect.any(String) })
        await driver.emit("FIXTURE_ONLY_UNKNOWN", {})
        expect(await raw.promise).toMatchObject({ t: "FIXTURE_ONLY_UNKNOWN", s: 2 })
        expect(deliveries).toEqual([])
    })

    test("Resume retains automatic filtering after late registrations", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })
        const driver = await open(mode, { gateway: { ignoredEvents: "auto" } })
        try {
            await driver.ready()
            const deliveries: unknown[] = []
            await driver.on("typingStart", (event) => void deliveries.push(event))
            const wire = { channel_id: "20", user_id: "30", timestamp: 1 }
            const recover = async (ready: () => boolean) => {
                for (let step = 0; step < 20 && !ready(); step++) {
                    await turn()
                    await vi.advanceTimersByTimeAsync(1_000)
                    await turn()
                }
                expect(ready()).toBe(true)
            }
            await driver.disconnect()
            await recover(() => driver.test.counters().resumes === 1 && driver.test.client.state === "Connected")
            expect(await misuse(() => driver.emit("TYPING_START", wire))).toBeInstanceOf(ConfigurationError)
            expect(driver.test.commands().filter((command) => command.op === 2)).toHaveLength(1)
            expect(deliveries).toEqual([])
        } finally {
            await driver.shutdown()
            vi.useRealTimers()
        }
    })

    test.each(["early handler", "disabled filtering"] as const)(
        "delivers events with %s at Identify",
        async (configuration) => {
            const driver = await open(mode, {
                gateway: { ignoredEvents: configuration === "early handler" ? "auto" : [] },
            })
            const typed = first<EventMap["typingStart"]>()
            if (configuration === "early handler") await driver.on("typingStart", typed.handler)
            await driver.ready()
            if (configuration === "disabled filtering") await driver.on("typingStart", typed.handler)
            await driver.emit("TYPING_START", { channel_id: "20", user_id: "30", timestamp: 1 })
            expect(await typed.promise).toMatchObject({ channelId: "20", userId: "30" })
        },
    )

    // Fluxer sends only CHANNEL_DELETE to a session that can no longer view a channel, without voice updates for the
    // people in it (guild/dispatch/visibility.gleam in fluxer_gateway at dceea4e2)
    test("the voice cache keeps receiving the event that hides a channel", async () => {
        const cache = { voiceStates: true }
        const driver = await open(mode, { gateway: { ignoredEvents: "auto" }, cache })
        await driver.ready()
        const { client, fixtures } = driver.test
        const guild = fixtures.ids.guild
        const states = async () => {
            const read = client.voice.getGuildStates(guild)
            return (Effect.isEffect(read) ? await Effect.runPromise(read) : read)?.map((state) => state.connectionId)
        }
        const voice = (channelId: string, connectionId: string) =>
            fixtures.voiceState({ guild_id: guild, channel_id: channelId, connection_id: connectionId })
        await driver.emit(
            "GUILD_CREATE",
            fixtures.guildCreate({ voice_states: [voice("555", "hidden"), voice("556", "visible")] }),
        )
        await turn()
        expect(await states()).toEqual(["hidden", "visible"])
        await driver.emit("CHANNEL_DELETE", { id: "555", guild_id: guild })
        await turn()
        expect(await states()).toEqual(["visible"])

        await expect(open(mode, { gateway: { ignoredEvents: ["CHANNEL_DELETE"] }, cache })).rejects.toMatchObject({
            _tag: "ConfigurationError",
        })
    })

    test("explicit suppression rejects registered and unknown event types", async () => {
        const driver = await open(mode, { gateway: { ignoredEvents: ["typing_start", "FIXTURE_ONLY_UNKNOWN"] } })
        await driver.on("raw", () => {})
        await driver.on("typingStart", () => {})
        await driver.ready()
        for (const type of ["TYPING_START", "FIXTURE_ONLY_UNKNOWN"])
            expect(await misuse(() => driver.emit(type, {}))).toBeInstanceOf(ConfigurationError)
    })

    test("poll batches keep anonymous votes without inventing identities or dropping hidden changes", async () => {
        const driver = await open(mode, { gateway: { ignoredEvents: "auto" } })
        const received = first<EventMap["messagePollVoteRemoveMany"]>()
        await driver.on("messagePollVoteRemoveMany", received.handler)
        await driver.ready()
        await driver.emit("MESSAGE_POLL_VOTE_REMOVE_MANY", {
            channel_id: "20",
            message_id: "30",
            votes: [{}, { answer_id: 1 }, { answer_id: 2, user_id: "40" }],
        })
        expect(await received.promise).toEqual({
            channelId: "20",
            id: "30",
            votes: [{}, { answerId: 1 }, { answerId: 2, userId: "40" }],
        })
    })

    test("auto filtering retains the source of registered reaction batches", async () => {
        const driver = await open(mode, {
            gateway: { ignoredEvents: "auto", flags: { debounceMessageReactions: true } },
        })
        const received = first<EventMap["messageReactionAddMany"]>()
        await driver.on("messageReactionAddMany", received.handler)
        await driver.ready()
        const identify = driver.test.commands().find((command) => command.op === 2)!
        expect((identify.d as { ignored_events: readonly string[] }).ignored_events).not.toContain(
            "MESSAGE_REACTION_ADD",
        )
        const fixtures = driver.test.fixtures
        const id = fixtures.nextId()
        await driver.emit("MESSAGE_REACTION_ADD_MANY", {
            channel_id: fixtures.ids.channel,
            message_id: id,
            reactions: [{ user_id: fixtures.ids.user, emoji: { name: "thumbs-up" } }],
        })
        expect(await received.promise).toMatchObject({ channelId: fixtures.ids.channel, id })
    })

    test.each([
        { ignored: "MESSAGE_REACTION_ADD", delivered: false },
        { ignored: "MESSAGE_REACTION_ADD_MANY", delivered: true },
    ])("applies $ignored suppression to generated reaction batches", async ({ ignored, delivered }) => {
        const driver = await open(mode, { gateway: { ignoredEvents: [ignored] } })
        const received = first<EventMap["messageReactionAddMany"]>()
        await driver.on("messageReactionAddMany", received.handler)
        await driver.ready()
        const warning = driver.test.logs().find((record) => record.code === "gateway.ignoredEventRegistered")
        if (delivered) expect(warning).toBeUndefined()
        else expect(warning).toMatchObject({ fields: { events: "messageReactionAddMany" } })
        const fixtures = driver.test.fixtures
        const wire = {
            channel_id: fixtures.ids.channel,
            message_id: fixtures.nextId(),
            reactions: [{ user_id: fixtures.ids.user, emoji: { name: "thumbs-up" } }],
        }
        if (delivered) {
            await driver.emit("MESSAGE_REACTION_ADD_MANY", wire)
            expect(await received.promise).toMatchObject({ channelId: fixtures.ids.channel, id: wire.message_id })
        } else
            expect(await misuse(() => driver.emit("MESSAGE_REACTION_ADD_MANY", wire))).toBeInstanceOf(
                ConfigurationError,
            )
    })

    test.each([
        { name: "ordinary messages", mention: "none", delivered: false },
        { name: "other-user mentions", mention: "other", delivered: false },
        { name: "role-only mentions", mention: "role", delivered: false },
        { name: "direct messages without mentions", mention: "dm", delivered: false },
        { name: "own messages without mentions", mention: "own", delivered: false },
        { name: "bot mentions", mention: "bot", delivered: true },
        { name: "everyone mentions", mention: "everyone", delivered: true },
        { name: "here mentions", mention: "here", delivered: true },
    ])("applies ignored MESSAGE_CREATE to $name", async ({ mention, delivered }) => {
        const driver = await open(mode, { gateway: { ignoredEvents: ["MESSAGE_CREATE"] } })
        const received = first<EventMap["messageCreate"]>()
        await driver.on("messageCreate", received.handler)
        await driver.ready()
        const fixtures = driver.test.fixtures
        const wire = {
            ...fixtures.message(),
            ...(mention === "other" ? { mentions: [fixtures.user()] } : {}),
            ...(mention === "bot" ? { mentions: [fixtures.botUser()] } : {}),
            ...(mention === "role" ? { mention_roles: [fixtures.ids.guild] } : {}),
            ...(mention === "dm" ? { guild_id: undefined } : {}),
            ...(mention === "own" ? { author: fixtures.botUser() } : {}),
            ...(mention === "everyone" ? { mention_everyone: true } : {}),
            ...(mention === "here" ? { mention_here: true } : {}),
        }
        if (delivered) {
            await driver.emit("MESSAGE_CREATE", wire)
            expect(await received.promise).toMatchObject({ id: wire.id })
        } else expect(await misuse(() => driver.emit("MESSAGE_CREATE", wire))).toBeInstanceOf(ConfigurationError)
    })

    test("mention exceptions use the configured session user rather than the default fixture bot", async () => {
        const user = defaultTesting.createFixtures().botUser({ id: "999" })
        const driver = await open(mode, { user, gateway: { ignoredEvents: ["MESSAGE_CREATE"] } })
        const received = first<EventMap["messageCreate"]>()
        await driver.on("messageCreate", received.handler)
        await driver.ready()
        const fixtures = driver.test.fixtures
        expect(
            await misuse(() =>
                driver.emit("MESSAGE_CREATE", { ...fixtures.message(), mentions: [fixtures.botUser()] }),
            ),
        ).toBeInstanceOf(ConfigurationError)
        const wire = { ...fixtures.message(), mentions: [user] }
        await driver.emit("MESSAGE_CREATE", wire)
        expect(await received.promise).toMatchObject({ id: wire.id })
    })

    test("connects through the fake gateway with READY for Identify and records commands without the token", async () => {
        const driver = await open(mode)
        await driver.ready()
        expect(driver.test.client.state).toBe("Connected")
        const identify = driver.test.commands().find((command) => command.op === 2)
        expect(identify).toMatchObject({ shardId: 0, op: 2, d: { token: "[redacted]" } })
        expect(identify?.d).not.toHaveProperty("shard")
        expect(JSON.stringify(driver.test.commands())).not.toContain(fixtureToken)
        // Discovery is served in memory, so no HTTP request was needed to connect
        expect(driver.test.requests()).toEqual([])
    })

    test("emitted wire dispatches pass through the real decoders and message cache before handlers run", async () => {
        const driver = await open(mode, { cache: { messages: true } })
        const received = first<EventMap["messageCreate"]>()
        let cachedAtDelivery: unknown
        await driver.on("messageCreate", (message) => {
            cachedAtDelivery = driver.test.client.messages.get(message)
            received.handler(message)
        })
        await driver.ready()
        const wire = driver.test.fixtures.message({ content: "!ping" })
        await driver.emit("MESSAGE_CREATE", wire)
        const message = await received.promise
        expect(message).toMatchObject({
            id: wire.id,
            channelId: wire.channel_id,
            guildId: wire.guild_id,
            content: "!ping",
            author: { id: wire.author.id, username: wire.author.username, isBot: false },
        })
        const cached = await settle(driver.test.client.messages.get(message))
        expect(cached).toMatchObject({ id: wire.id })
        expect(await settle(cachedAtDelivery as never)).toMatchObject({ id: wire.id })
    })

    test("guild and member fixtures populate resource caches through GUILD_CREATE and GUILD_MEMBER_ADD", async () => {
        const driver = await open(mode, { cache: { guilds: true, members: true, roles: true, channels: true } })
        const joined = first<EventMap["guildMemberAdd"]>()
        await driver.on("guildMemberAdd", joined.handler)
        await driver.ready()
        const { fixtures } = driver.test
        await driver.emit("GUILD_CREATE", fixtures.guildCreate({ guild: { name: "Cached Guild" } }))
        const member = fixtures.member({ nick: "Fixture" })
        await driver.emit("GUILD_MEMBER_ADD", member)
        expect(await joined.promise).toMatchObject({ guildId: fixtures.ids.guild, userId: fixtures.ids.user })
        expect(await settle(driver.test.client.guilds.get(fixtures.ids.guild))).toMatchObject({ name: "Cached Guild" })
        expect(
            await settle(driver.test.client.members.get({ guildId: fixtures.ids.guild, userId: fixtures.ids.user })),
        ).toMatchObject({ nickname: "Fixture" })
    })

    test("rest.respond answers matching requests, hands handlers the parsed body and records requests without credentials", async () => {
        const driver = await open(mode)
        const { fixtures, rest } = driver.test
        let seenBody: unknown
        const sent = rest.respond("POST /channels/:channelId/messages", (request) => {
            seenBody = request.body
            return { body: fixtures.message({ content: String((request.body as { content: string }).content) }) }
        })
        const message = await settle(driver.test.client.messages.send(fixtures.ids.channel, { content: "hello" }))
        expect(message).toMatchObject({ channelId: fixtures.ids.channel, content: "hello" })
        expect(seenBody).toMatchObject({ content: "hello" })
        expect(sent.requests()).toHaveLength(1)
        const [request] = driver.test.requests()
        expect(request).toMatchObject({
            method: "POST",
            path: `/channels/${fixtures.ids.channel}/messages`,
            body: { content: "hello" },
            matched: true,
        })
        expect(request!.headers).not.toHaveProperty("authorization")
        expect(JSON.stringify(driver.test.requests())).not.toContain(fixtureToken)
    })

    test("unmatched requests receive a Fluxer-shaped 404 and a Warn record", async () => {
        const driver = await open(mode)
        const result = driver.test.client.users.fetch(driver.test.fixtures.ids.user)
        await expect(settle(result)).rejects.toMatchObject({ status: 404 })
        expect(driver.test.requests()).toEqual([
            expect.objectContaining({ method: "GET", path: `/users/${driver.test.fixtures.ids.user}`, matched: false }),
        ])
        expect(driver.test.logs()).toContainEqual(
            expect.objectContaining({ level: "warn", code: "testing.unmatchedRequest", status: 404 }),
        )
    })

    test.each(["automatic", "world"])("%s message replies validate decimal colors on raw REST writes", async (kind) => {
        const forum = { id: "200", type: 15, name: "posts" }
        const world = kind === "world" ? defaultTesting.createTestWorld({ channels: [forum] }) : undefined
        const { test: api } = await open(mode, world ? { world } : {})
        const { rest } = api.client
        const params = { channel_id: world?.channel.id ?? api.fixtures.ids.channel }
        const send = (color: string) =>
            settle(
                rest.call("POST /channels/{channel_id}/messages", {
                    params,
                    body: { embeds: [{ color }, { title: "Default" }] },
                }),
            )
        await expect(send("16777216")).rejects.toMatchObject({ status: 400 })
        const sent = await send(" +002003199 ")
        expect(sent.body.embeds?.map((embed) => embed.color)).toEqual([2003199, 0])
        const edit = (color: string) =>
            settle(
                rest.call("PATCH /channels/{channel_id}/messages/{message_id}", {
                    params: { ...params, message_id: sent.body.id },
                    body: { embeds: [{ color }] },
                }),
            )
        await expect(edit("1e2")).rejects.toMatchObject({ status: 400 })
        if (world) {
            const before = world.threads.size
            await expect(
                settle(
                    rest.call("POST /channels/{channel_id}/threads", {
                        params: { channel_id: forum.id },
                        body: { name: "Post", message: { embeds: [{ color: "-1" }] } },
                    }),
                ),
            ).rejects.toMatchObject({ status: 400 })
            expect(world.threads.size).toBe(before)
            expect(world.messages.size).toBe(1)
            expect(world.messages.get(sent.body.id)?.embeds).toMatchObject([{ color: 2003199 }, { color: 0 }])
        }
        expect((await edit("0")).body.embeds?.[0]?.color).toBe(0)
    })

    test("message sends and edits without a registered response receive an echoed bot message", async () => {
        const driver = await open(mode)
        const { client, fixtures } = driver.test
        const sent = await settle(
            client.messages.send(fixtures.ids.channel, { content: "hello", embeds: [{ title: "Card" }] }),
        )
        expect(sent).toMatchObject({
            channelId: fixtures.ids.channel,
            content: "hello",
            author: { id: fixtures.ids.bot },
            embeds: [expect.objectContaining({ title: "Card" })],
        })
        const edited = await settle(client.messages.edit(sent, { content: "edited" }))
        expect(edited).toMatchObject({ id: sent.id, content: "edited", editedAt: expect.anything() })
        // The echo stores content as Fluxer does, without surrounding whitespace
        expect(await settle(client.messages.send(fixtures.ids.channel, " padded\n"))).toMatchObject({
            content: "padded",
        })
        expect(driver.test.requests().map((request) => request.matched)).toEqual([false, false, false])
        expect(driver.test.logs()).not.toContainEqual(expect.objectContaining({ code: "testing.unmatchedRequest" }))

        // A registered response still wins over the automatic reply
        driver.test.rest.respond("POST /channels/:id/messages", { body: fixtures.message({ content: "registered" }) })
        expect(await settle(client.messages.send(fixtures.ids.channel, "hello"))).toMatchObject({
            content: "registered",
        })
    })

    test("emitted dispatches reach the shard a guild routes to and resume with that shard's sequence", async () => {
        const clock = sdkClock()
        const driver = await open(mode, { sharding: { totalShards: 2 } })
        const ready = driver.ready()
        // The SDK starts the second shard's session one second after the first
        await clock.waiting(1_000)
        await clock.advance(1_000)
        await ready
        const identifies = driver.test.commands().filter((command) => command.op === 2)
        expect(identifies.map((command) => (command.d as { shard: unknown }).shard).toSorted()).toEqual([
            [0, 2],
            [1, 2],
        ])
        // A guild ID whose timestamp bits are odd routes to shard 1 of 2
        const guildId = String((1n << 22n) + 5n)
        const typing = { channel_id: "20", user_id: "30", timestamp: 1_767_225_600, guild_id: guildId }
        await driver.emit("TYPING_START", typing)
        await driver.emit("TYPING_START", { ...typing, guild_id: undefined }, { shardId: 1 })
        await driver.disconnect({ shardId: 1 })
        // With the jitter at 0.5, the first recovery waits 500 ms
        await clock.waiting(500)
        await clock.advance(500)
        await vi.waitFor(() => expect(driver.test.client.state).toBe("Connected"))
        await vi.waitFor(() => expect(driver.test.counters().resumes).toBe(1))
        const resume = driver.test.commands().find((command) => command.op === 6)
        // READY is sequence 1, so the two dispatches left shard 1 at sequence 3 and shard 0 untouched
        expect(resume).toMatchObject({ shardId: 1, d: { seq: 3, token: "[redacted]" } })
        expect(await misuse(() => driver.emit("TYPING_START", typing, { shardId: 2 }))).toBeInstanceOf(
            ConfigurationError,
        )
    })

    test("idle and next reject an unknown wait option, so a misspelled timeoutMs cannot remove the deadline", async () => {
        const driver = await open(mode)
        const route = driver.test.rest.respond("GET /users/@me", { body: driver.test.fixtures.botUser() })
        const misspelled = { timeOutMs: 20 } as never
        const run = (wait: () => unknown) => async () => {
            const result = wait()
            if (Effect.isEffect(result)) await Effect.runPromise(result as Effect.Effect<unknown>)
            else await result
        }
        for (const wait of [() => driver.test.idle(misspelled), () => route.next(misspelled)]) {
            const error = await misuse(run(wait))
            expect(error).toBeInstanceOf(ConfigurationError)
            expect(error).toMatchObject({ hint: expect.stringContaining('Did you mean "timeoutMs"?') })
        }
    })

    test("guild create, update and delete reach the shard their community ID routes to", async () => {
        const driver = await open(mode, { sharding: { totalShards: 2, shardIds: [1] } })
        const shards: Record<string, number[]> = { guildCreate: [], guildUpdate: [], guildDelete: [] }
        for (const event of ["guildCreate", "guildUpdate", "guildDelete"] as const)
            await driver.on(event, (_value, context) => void shards[event]!.push(context.shardId))
        await driver.ready()
        // 1 << 22 has odd timestamp bits, so Fluxer routes this community to shard 1 of 2. These payloads carry it in id
        const guildId = String(1n << 22n)
        const { fixtures } = driver.test
        await driver.emit("GUILD_CREATE", fixtures.guildCreate({ guild: { id: guildId } }))
        await driver.emit("GUILD_UPDATE", fixtures.guild({ id: guildId, name: "Renamed" }))
        await driver.emit("GUILD_DELETE", { id: guildId, unavailable: true })
        await vi.waitFor(() => expect(shards).toEqual({ guildCreate: [1], guildUpdate: [1], guildDelete: [1] }))
    })

    test("automatic sharding starts one shard without a registered response", async () => {
        const driver = await open(mode, { sharding: "auto" })
        await driver.ready()
        expect(driver.test.client.shards.map((shard) => shard.shardId)).toEqual([0])
        expect(driver.test.logs()).not.toContainEqual(expect.objectContaining({ code: "testing.unmatchedRequest" }))
    })

    test("a dispatch to the bot's account goes to one shard only when the options name it", async () => {
        const driver = await open(mode, { sharding: { totalShards: 2, identify: { permit: async () => {} } } })
        const shards: number[] = []
        await driver.on("raw", (event) => {
            if (event.t === "ENTRANCE_SOUND_PLAY") shards.push(event.shardId)
        })
        await driver.ready()
        const sound = { user_id: "30", channel_id: "20", guild_id: "4", sound_id: "90" }
        await driver.emit("ENTRANCE_SOUND_PLAY", sound, { shardId: 1 })
        await driver.emit("ENTRANCE_SOUND_PLAY", sound)
        await vi.waitFor(() => expect(shards).toEqual([1, 0, 1]))
    })

    test("a disconnect resumes the same session, even with 4007, while endSession identifies a new one", async () => {
        const clock = sdkClock()
        const driver = await open(mode)
        const contexts: EventContext[] = []
        await driver.on("typingStart", (_event, context) => void contexts.push(context))
        await driver.ready()
        const wire = { channel_id: "20", user_id: "30", timestamp: 1_767_225_600 }
        const handshakes = (op: number) => driver.test.commands().filter((command) => command.op === op).length
        // Wake the shard's recovery wait, whose length the shard reports, then wait for the next connection
        const recover = async (handshake: () => boolean, connected = true) => {
            const delay = await vi.waitFor(
                () => {
                    const retryDelayMs = driver.test.client.shards[0]?.recovery?.retryDelayMs
                    expect(retryDelayMs).toEqual(expect.any(Number))
                    return retryDelayMs!
                },
                { interval: 5 },
            )
            await clock.waiting(delay)
            await clock.advance(delay)
            await vi.waitFor(() => expect(handshake()).toBe(true))
            if (connected) await vi.waitFor(() => expect(driver.test.client.state).toBe("Connected"))
        }
        const received = async (count: number) => {
            await driver.emit("TYPING_START", wire)
            await vi.waitFor(() => expect(contexts).toHaveLength(count))
        }

        await received(1)
        await driver.disconnect()
        await recover(() => handshakes(6) === 1)
        await received(2)
        // 4007 (invalid sequence) discards a session only when it closes a Resume attempt, so here it resumes as well
        await driver.disconnect({ code: 4007 })
        await recover(() => handshakes(6) === 2)
        await received(3)
        expect(handshakes(2)).toBe(1)
        expect(contexts.map((context) => context.sessionEpoch)).toEqual([1, 1, 1])
        // The gateway forgets the session, so the client's Resume gets Invalid Session and it identifies again
        await driver.disconnect({ endSession: true })
        await recover(() => handshakes(6) === 3, false)
        await recover(() => handshakes(2) === 2)
        await received(4)
        expect(handshakes(6)).toBe(3)
        expect(contexts[3]!.sessionEpoch).toBeGreaterThan(contexts[2]!.sessionEpoch)
        expect(driver.test.client.shards[0]!.sessionEpoch).toBe(contexts[3]!.sessionEpoch)
    })

    test("disconnect rejects an endSession that is not a boolean without closing the connection", async () => {
        const driver = await open(mode)
        await driver.ready()
        for (const endSession of ["yes", 1, null])
            expect(await misuse(() => driver.disconnect({ endSession } as never))).toBeInstanceOf(ConfigurationError)
        expect(driver.test.client.state).toBe("Connected")
    })

    test("events decoded from one frame get consecutive receipts in dispatch order", async () => {
        const driver = await open(mode)
        const seen: [string, number][] = []
        await driver.on("guildCreate", (_event, context) => void seen.push(["guildCreate", context.receipt]))
        await driver.on(
            "voiceStateSnapshot",
            (_event, context) => void seen.push(["voiceStateSnapshot", context.receipt]),
        )
        await driver.on("typingStart", (_event, context) => void seen.push(["typingStart", context.receipt]))
        await driver.ready()
        await driver.emit("GUILD_CREATE", driver.test.fixtures.guildCreate())
        await driver.emit("TYPING_START", { channel_id: "20", user_id: "30", timestamp: 1_767_225_600 })
        await vi.waitFor(() => expect(seen).toHaveLength(3))
        expect(seen.toSorted(([, left], [, right]) => left - right)).toEqual([
            ["guildCreate", 1],
            ["voiceStateSnapshot", 2],
            ["typingStart", 3],
        ])
    })

    test("controls reject emits before ready and after shutdown, and shutdown leaves no gateway sockets open", async () => {
        const driver = await open(mode)
        const message = driver.test.fixtures.message()
        expect(await misuse(() => driver.emit("MESSAGE_CREATE", message))).toBeInstanceOf(ConfigurationError)
        expect(await misuse(() => driver.emit("READY", {}))).toBeInstanceOf(ConfigurationError)
        await driver.ready()
        expect(await misuse(() => driver.emit("messageCreate", message))).toBeInstanceOf(ConfigurationError)
        await driver.shutdown()
        expect(driver.test.client.state).toBe("Closed")
        expect(await misuse(() => driver.emit("MESSAGE_CREATE", message))).toBeInstanceOf(ClientClosedError)
        expect(driver.test.logs().map((record) => record.code)).not.toContain("testing.socketsLeftOpen")
        await driver.shutdown()
    })

    test("logs capture records at the caller's level while caller sinks still receive them, and counters read diagnostics", async () => {
        const sinkRecords: LogRecord[] = []
        const driver = await open(mode, {
            logging: { level: "debug", sink: (record) => void sinkRecords.push(record) },
        })
        await driver.ready()
        await driver.emit("FIXTURE_ONLY_UNKNOWN", {})
        expect(driver.test.logs().map((record) => record.code)).toEqual(
            expect.arrayContaining(["lifecycle.ready", "gateway.dispatch", "gateway.unknownDispatch"]),
        )
        expect(sinkRecords).toEqual(driver.test.logs())
        expect(driver.test.counters()).toEqual(driver.test.client.diagnostics().counters)
        expect(driver.test.counters().unknownDispatches).toBe(1)
        const quiet = await open(mode)
        await quiet.ready()
        expect(quiet.test.logs().some((record) => record.level === "debug")).toBe(false)
        expect(quiet.test.logs().map((record) => record.code)).toContain("lifecycle.ready")
    })
})

// The export inventories and the shared fixtures and fixtureToken are checked by contract/module-conformance.test.ts
test("both entry points share the fixture builder factory", () => {
    expect(nativeTesting.createFixtures).toBe(defaultTesting.createFixtures)
})

test("response registrations match newest first, by method, RegExp, predicate and absolute URL, until removed", async () => {
    const test = createDefaultTestClient()
    onTestFinished(() => test.shutdown())
    const { rest, fixtures } = test
    const userPath = `/users/${fixtures.ids.user}`
    rest.respond("/users/:id", { body: fixtures.user({ username: "older" }) })
    const newer = rest.respond(
        { method: "get", path: /^\/users\/\d+$/ },
        { body: fixtures.user({ username: "newer" }) },
    )
    expect(await settle(test.client.users.fetch(fixtures.ids.user))).toMatchObject({ username: "newer" })
    newer.remove()
    expect(await settle(test.client.users.fetch(fixtures.ids.user))).toMatchObject({ username: "older" })
    rest.respond(
        (request) => request.path === userPath && request.method === "GET",
        Response.json(fixtures.user({ username: "raw" })),
    )
    // A registered Response answers repeatedly with its own copy each time
    expect(await settle(test.client.users.fetch(fixtures.ids.user))).toMatchObject({ username: "raw" })
    expect(await settle(test.client.users.fetch(fixtures.ids.user))).toMatchObject({ username: "raw" })
    // A registered static Response whose body is left unread (non-JSON error) must cancel cleanly without stalling on a tee
    rest.respond(
        "POST /channels/:id/messages",
        new Response("Bad Gateway", { status: 502, headers: { "content-type": "text/plain" } }),
    )
    const badGateway = await test.client.messages.send(fixtures.ids.channel, { content: "hi" })
    expect(badGateway.isErr() && badGateway.error).toMatchObject({ reason: "rejected", status: 502 })
    // A registered static JSON 502 whose stream errors in pull() must keep HTTP 502 rather than becoming a statusless network failure
    rest.respond(
        "POST /channels/:id/messages",
        new Response(
            new ReadableStream({
                pull() {
                    throw new Error("stream read failed")
                },
            }),
            { status: 502, headers: { "content-type": "application/json" } },
        ),
    )
    const brokenStream = await test.client.messages.send(fixtures.ids.channel, { content: "broken stream" })
    expect(brokenStream.isErr() && brokenStream.error).toMatchObject({ reason: "rejected", status: 502 })
    expect(newer.requests()).toHaveLength(1)

    for (const invalid of ["GET", "GET users", "GET /a /b", 42, { path: 1 }, { method: "G T", path: "/a" }])
        expect(() => rest.respond(invalid as never, {})).toThrow(ConfigurationError)
    for (const invalid of [null, { status: 99 }, { status: 204, body: {} }, { headers: { a: 1 } }])
        expect(() => rest.respond("/a", invalid as never)).toThrow(ConfigurationError)
})

test("a throwing response handler fails the request as a network error and logs the application failure", async () => {
    const test = createDefaultTestClient()
    onTestFinished(() => test.shutdown())
    test.rest.respond("POST /channels/:id/typing", () => {
        throw new Error("fixture handler failure")
    })
    const result = await test.client.messages.typing(test.fixtures.ids.channel)
    expect(result.isErr() && result.error).toMatchObject({ reason: "network" })
    expect(test.logs()).toContainEqual(
        expect.objectContaining({
            level: "error",
            code: "testing.responderFailed",
            error: expect.objectContaining({ message: "fixture handler failure" }),
        }),
    )
})

// Catches: The record kept only the name, message and stack, so a responder's AggregateError members and causes were lost
test("a response handler failure keeps its AggregateError members and their causes in the record", async () => {
    const test = createDefaultTestClient()
    onTestFinished(() => test.shutdown())
    test.rest.respond("POST /channels/:id/typing", () => {
        throw new AggregateError(
            [new Error("first fixture failure", { cause: new Error("fixture root cause") }), new Error("second")],
            "fixture attempts failed",
        )
    })
    await test.client.messages.typing(test.fixtures.ids.channel)
    const record = test.logs().find(({ code }) => code === "testing.responderFailed")
    expect(record?.error?.errors).toEqual([
        expect.objectContaining({
            message: "first fixture failure",
            cause: expect.objectContaining({ message: "fixture root cause" }),
        }),
        expect.objectContaining({ message: "second" }),
    ])
})

describe.each(modes)("test transport records (%s)", (mode) => {
    const token = "synthetic-test-token-abcdef-123456"

    /** A driver for a client with a known token and a sink, plus the rest call each API returns as a promise */
    async function driverWithSink() {
        const sunk: LogRecord[] = []
        const driver = await open(mode, { token, logging: { sink: (record: LogRecord) => void sunk.push(record) } })
        return {
            driver,
            sunk,
            typing: () =>
                mode === "default"
                    ? (driver.test as DefaultTestClient).client.messages.typing(driver.test.fixtures.ids.channel)
                    : Effect.runPromise(
                          Effect.exit(
                              (driver.test as NativeTestClient).client.messages.typing(
                                  driver.test.fixtures.ids.channel,
                              ),
                          ),
                      ),
        }
    }

    test("hide the client's token when a response handler throws text holding it", async () => {
        const { driver, sunk, typing } = await driverWithSink()
        driver.test.rest.respond("POST /channels/:id/typing", () => {
            throw new Error(`rejected ${token}`)
        })
        await typing()
        for (const records of [driver.test.logs(), sunk]) {
            const record = records.find(({ code }) => code === "testing.responderFailed")
            expect(record?.error?.message).toBe("rejected [redacted]")
            expect(JSON.stringify(record)).not.toContain(token)
        }
    })

    test("hide the client's token in the path of an unmatched request", async () => {
        const { driver, sunk } = await driverWithSink()
        const request = { method: "GET", path: `/lookup/${token}` } as const
        if (mode === "default") await (driver.test as DefaultTestClient).client.rest.request(request)
        else await Effect.runPromise(Effect.exit((driver.test as NativeTestClient).client.rest.request(request)))
        for (const records of [driver.test.logs(), sunk]) {
            const record = records.find(({ code }) => code === "testing.unmatchedRequest")
            expect(record).toBeDefined()
            expect(JSON.stringify(record)).not.toContain(token)
        }
    })

    /** Send one request that no test response matches, through either API */
    async function unmatched(driver: Driver) {
        const request = { method: "GET", path: "/lookup/unmatched" } as const
        if (mode === "default") await (driver.test as DefaultTestClient).client.rest.request(request)
        else await Effect.runPromise(Effect.exit((driver.test as NativeTestClient).client.rest.request(request)))
    }

    test("count a caller sink that throws or rejects on a transport record, without exposing the token", async () => {
        const unmatchedOnly = (record: LogRecord) => record.code === "testing.unmatchedRequest"
        const driver = await open(mode, {
            token,
            logging: {
                sink: [
                    (record: LogRecord) => {
                        if (unmatchedOnly(record)) throw new Error(`sink rejected ${token}`)
                    },
                    (record: LogRecord) =>
                        unmatchedOnly(record) ? Promise.reject(new Error(`sink rejected ${token}`)) : undefined,
                ],
            },
        })
        const unhandled: unknown[] = []
        const onUnhandled = (reason: unknown) => void unhandled.push(reason)
        process.on("unhandledRejection", onUnhandled)
        onTestFinished(() => void process.off("unhandledRejection", onUnhandled))
        const output = [
            vi.spyOn(process.stderr, "write").mockReturnValue(true),
            vi.spyOn(console, "error").mockReturnValue(undefined),
        ]
        await unmatched(driver)
        // A rejected sink promise is observed once its rejection runs, which is done after one event loop turn
        await turn()
        expect(driver.test.counters().sinkFailures).toBe(2)
        expect(unhandled).toEqual([])
        expect(JSON.stringify(output.flatMap((spy) => spy.mock.calls))).not.toContain(token)
    })

    test("follow log levels changed while the client runs, and Debug categories from creation", async () => {
        const driver = await open(mode, { logging: { level: "error", debug: ["rest"] } })
        const recorded = () => driver.test.logs().filter((record) => record.code === "testing.unmatchedRequest").length
        await unmatched(driver)
        expect(recorded()).toBe(1)
        driver.test.client.logging.configure({ level: "silent", debug: false })
        await unmatched(driver)
        expect(recorded()).toBe(1)
        driver.test.client.logging.configure({ level: "warn" })
        await unmatched(driver)
        expect(recorded()).toBe(2)
    })

    test("name a request matcher that throws, and the request fails without treating it as a non-match", async () => {
        const { driver, typing } = await driverWithSink()
        driver.test.rest.respond((request) => (request.body as { readonly content: string }).content === "x", {
            body: {},
        })
        await typing()
        expect(driver.test.logs()).toContainEqual(
            expect.objectContaining({
                level: "error",
                code: "testing.responderFailed",
                message: expect.stringContaining("matcher"),
                error: expect.objectContaining({ name: "TypeError" }),
            }),
        )
        expect(driver.test.logs()).not.toContainEqual(expect.objectContaining({ code: "testing.unmatchedRequest" }))
    })
})

test("a throwing response handler simulates a network failure, so shutdown still resolves after it", async () => {
    const test = createDefaultTestClient()
    test.rest.respond("POST /channels/:id/typing", () => {
        throw new Error("simulated network failure")
    })
    expect((await test.client.messages.typing(test.fixtures.ids.channel)).isErr()).toBe(true)
    await expect(test.shutdown()).resolves.toBeUndefined()
    expect(test.failures()).toEqual([])
})

test("test clients reject caller transport and instance options before creating a client", () => {
    for (const option of [{ transport: {} }, { instance: { url: "https://fluxer.example" } }, null])
        expect(() => createDefaultTestClient(option as never)).toThrow(ConfigurationError)
    expect(() => createDefaultTestClient({ heartbeatIntervalMs: 0 })).toThrow(ConfigurationError)
})

// The test client adds its log capture to the caller's logging settings, so a malformed value must reach the same
// validation as createClient instead of being copied into a valid object
test.each([[[]], [["silent"]], [1], ["debug"]])(
    "test clients reject logging %j as createClient does",
    async (logging) => {
        expect(() => createClient({ token: fixtureToken, logging } as never)).toThrow(ConfigurationError)
        expect(() => createDefaultTestClient({ logging } as never)).toThrow(ConfigurationError)
        const native = await Effect.runPromiseExit(Effect.scoped(createNativeTestClient({ logging } as never)))
        expect(native._tag).toBe("Failure")
        expect(Cause.squash((native as Exit.Failure<unknown, unknown>).cause)).toBeInstanceOf(ConfigurationError)
    },
)

test("a native program can emit in the same fiber that became ready, while READY is still being delivered", async () => {
    const content = await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const test = yield* createNativeTestClient()
                const received = yield* Effect.forkScoped(test.client.waitFor("messageCreate"))
                yield* Effect.yieldNow
                // Connect completes synchronously inside the READY delivery, so emit must already see the shard as ready
                yield* test.ready()
                yield* test.emit("MESSAGE_CREATE", test.fixtures.message({ content: "same fiber" }))
                const message = yield* Fiber.join(received)
                return message.content
            }),
        ),
    )
    expect(content).toBe("same fiber")
})

test("native test client scopes shut the client down and close the transport", async () => {
    let captured: NativeTestClient | undefined
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const test = yield* createNativeTestClient()
                captured = test
                yield* test.ready()
            }),
        ),
    )
    expect(captured?.client.state).toBe("Closed")
    const exit = await Effect.runPromiseExit(captured!.emit("MESSAGE_CREATE", captured!.fixtures.message()))
    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBeInstanceOf(ClientClosedError)
})

test("shutdown releases every handle the test client opened", async () => {
    const resources = ownedResources()
    await resources.run(async () => {
        const test = createDefaultTestClient({ heartbeatIntervalMs: 1_000 })
        test.rest.respond("POST /channels/:id/typing", {})
        await test.ready()
        await settle(test.client.messages.typing(test.fixtures.ids.channel))
        expect(resources.remaining()).not.toEqual([])
        await test.shutdown()
    })
    // Only this client's referenced timers and sockets count, not runner timers or in-flight pipe writes
    await resources.released()
    expect(resources.remaining()).toEqual([])
})
