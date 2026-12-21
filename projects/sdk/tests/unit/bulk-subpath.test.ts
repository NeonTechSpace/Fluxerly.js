import { setImmediate } from "node:timers/promises"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Stream from "effect/Stream"
import * as TestClock from "effect/testing/TestClock"
import { err, errAsync, ok, okAsync, ResultAsync } from "neverthrow"
import { describe, expect, expectTypeOf, test } from "vitest"
import { createTestClient, createTestWorld } from "../../src/testing.js"
import { createTestClient as createEffectTestClient } from "../../src/effect-testing.js"
import { expectErr, settle } from "../support/settle.js"
import type { Client as DefaultClient } from "../../src/index.js"
import type { Client as EffectClient } from "../../src/effect.js"
import { apiErrorDetail } from "../../src/api-errors.js"
import {
    fetchChannelsBatch,
    fetchChannelsBatchEffect,
    fetchMembersBatch,
    fetchMembersBatchEffect,
    restoreChannelPermissions,
    safeDenyChannelPermissions,
    type ChannelsBatchClient,
    type ChannelsBatchEffectClient,
    type ChannelPermissionSnapshot,
    type MembersBatchClient,
    type MembersBatchEffectClient,
    type SafeOverwriteClient,
} from "../../src/bulk.js"
import { ChannelOperationError, ChannelType, type GuildChannel, type PermissionOverwrite } from "../../src/channels.js"
import { CancelledError, ClientClosedError, ConfigurationError, SdkDefect } from "../../src/errors.js"
import { GuildOperationError, Permissions, type GuildMember } from "../../src/guilds.js"
import { MemberChunkError, type MemberChunk } from "../../src/member-chunks.js"

const guildId = "100"
const botUserId = "200"
const channelId = "300"

function makeMember(userId: string): GuildMember {
    return Object.freeze({
        guildId,
        userId,
        username: `user-${userId}`,
        isBot: false,
        roleIds: Object.freeze([]),
        joinedAt: "2026-01-01T00:00:00.000Z",
    })
}

function chunk(...userIds: string[]): MemberChunk {
    return { guildId, index: 0, count: 1, members: userIds.map(makeMember) }
}

function notFound(code: "UNKNOWN_MEMBER" | "UNKNOWN_GUILD") {
    return new GuildOperationError({
        operation: "members.fetch",
        reason: "notFound",
        outcome: "rejected",
        status: 404,
        apiError: apiErrorDetail({ code }),
    })
}

function rateLimit(retryAfterMs: number | null) {
    return new MemberChunkError({ reason: "rateLimit", retryAfterMs })
}

function withTestClock<A, E>(program: Effect.Effect<A, E>) {
    return Effect.runPromise(program.pipe(Effect.provide(TestClock.layer())))
}

function makeTextChannel(id: string, permissionOverwrites: readonly PermissionOverwrite[] = []): GuildChannel {
    return Object.freeze({
        id,
        guildId,
        type: ChannelType.Text,
        name: `ch-${id}`,
        permissionOverwrites: Object.freeze([...permissionOverwrites]),
    })
}

function makeThreadChannel(id: string, parentId: string): GuildChannel {
    return Object.freeze({
        id,
        guildId,
        type: ChannelType.PublicThread,
        name: `thread-${id}`,
        parentId,
        ownerId: botUserId,
        archived: false,
        locked: false,
        autoArchiveMinutes: 1440,
        archiveTimestamp: "2026-01-01T00:00:00.000Z",
        createdAt: "2026-01-01T00:00:00.000Z",
    })
}

describe("bulk subpath", () => {
    test("default member batches deduplicate and keep the queue ordered through cancellation and expiry", async () => {
        const started = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const groups: (readonly string[])[] = []
        const client: MembersBatchClient = {
            members: {
                async *iterateChunks(_guildId, { userIds = [] }) {
                    groups.push(userIds)
                    if (groups.length === 1) {
                        started.resolve()
                        await release.promise
                    }
                    yield ok(chunk(...userIds))
                },
            },
        }
        const ids = Array.from({ length: 120 }, (_, i) => String(i + 1))
        const first = fetchMembersBatch(client, guildId, [...ids, "1"])
        await started.promise
        const controller = new AbortController()
        const cancelled = fetchMembersBatch(client, guildId, ["201"], { signal: controller.signal })
        controller.abort()
        const error = await cancelled
        expect(error.isErr() && error.error).toBeInstanceOf(CancelledError)

        const expired = await fetchMembersBatch(client, guildId, ["202"], { budgetMs: 1, now: () => 0 })
        expect(expired.isOk() && expired.value).toMatchObject({ timedOut: true, unknownIds: ["202"] })
        const last = fetchMembersBatch(client, guildId, ["203"])
        await setImmediate()
        expect(groups).toEqual([ids.slice(0, 100)])
        release.resolve()
        const [a, b] = await Promise.all([first, last])
        expect(a.isOk() && a.value.members.size).toBe(120)
        expect(b.isOk() && b.value.members.has("203")).toBe(true)
        expect(groups).toEqual([ids.slice(0, 100), ids.slice(100), ["203"]])
    })

    test("default rate limits respect retryAfterMs and keep earlier REST work when the next group cannot retry", async () => {
        let now = 1000
        const sleeps: number[] = []
        let attempts = 0
        const client: MembersBatchClient = {
            members: {
                async *iterateChunks(_guildId, { userIds = [] }) {
                    attempts++
                    if (attempts === 1) yield err(rateLimit(300))
                    else if (attempts === 2) yield ok(chunk(...userIds.slice(2)))
                    else yield err(rateLimit(700))
                },
                fetch({ userId }) {
                    return userId === "1" ? okAsync(makeMember("1")) : errAsync(notFound("UNKNOWN_MEMBER"))
                },
            },
        }
        const ids = Array.from({ length: 105 }, (_, i) => String(i + 1))
        const result = await fetchMembersBatch(client, guildId, ids, {
            budgetMs: 1000,
            fallbackToRest: true,
            now: () => now,
            sleep: async (ms) => {
                sleeps.push(ms)
                now += ms
            },
        })
        expect(sleeps).toEqual([300])
        expect(result.isOk() && result.value).toMatchObject({
            timedOut: true,
            missingIds: ["2"],
            unknownIds: ids.slice(100),
        })
        expect(result.isOk() && result.value.members.size).toBe(99)
        expect(result.isOk() && result.value.observedAt.get("2")).toBe(1300)
    })

    test.each([
        { wait: null, elapsed: 0, retries: 0, timedOut: false },
        { wait: null, elapsed: 1000, retries: 0, timedOut: true },
        { wait: 1500, elapsed: 0, retries: 0, timedOut: true },
        { wait: 0, elapsed: 0, retries: 8, timedOut: false },
    ])(
        "rate limit with $wait ms delay after $elapsed ms retries $retries times",
        async ({ wait, elapsed, retries, timedOut }) => {
            let now = 0
            let attempts = 0
            const sleeps: number[] = []
            const result = await fetchMembersBatch(
                {
                    members: {
                        async *iterateChunks() {
                            attempts++
                            now += elapsed
                            yield err(rateLimit(wait))
                        },
                    },
                },
                guildId,
                ["1"],
                {
                    budgetMs: 1000,
                    now: () => now,
                    sleep: async (ms) => {
                        sleeps.push(ms)
                        now += ms
                    },
                },
            )
            expect(result.isOk() && result.value).toMatchObject({ timedOut, unknownIds: ["1"], missingIds: [] })
            expect(sleeps).toEqual(Array(retries).fill(50))
            expect(attempts).toBe(retries + 1)
        },
    )

    test("SDK clients resolve gateway omissions only with REST confirmation", async () => {
        const world = createTestWorld()
        const memberId = world.personas.member.user.id
        const absentId = "999999999999999999"
        const ids = [memberId, absentId]
        await using fixture = createTestClient({ world })
        await fixture.ready()
        const client: DefaultClient = fixture.client
        const unknown = await settle(fetchMembersBatch(client, world.guild.id, ids))
        const confirmed = await settle(fetchMembersBatch(client, world.guild.id, ids, { fallbackToRest: true }))

        const [nativeUnknown, nativeConfirmed] = await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const native = yield* createEffectTestClient({ world: createTestWorld() })
                    yield* native.ready()
                    const effectClient: EffectClient = native.client
                    const target = native.world!
                    const selected = [target.personas.member.user.id, absentId]
                    const batch = yield* fetchMembersBatchEffect(effectClient, target.guild.id, selected)
                    const verified = yield* fetchMembersBatchEffect(effectClient, target.guild.id, selected, {
                        fallbackToRest: true,
                    })
                    return [batch, verified] as const
                }),
            ),
        )
        for (const batch of [unknown, nativeUnknown]) {
            expect(batch.members.size).toBe(1)
            expect(batch.unknownIds).toEqual([absentId])
            expect(batch.missingIds).toEqual([])
            expect(batch.observedAt.has(absentId)).toBe(false)
        }
        for (const batch of [confirmed, nativeConfirmed]) {
            expect(batch.members.size).toBe(1)
            expect(batch.unknownIds).toEqual([])
            expect(batch.missingIds).toEqual([absentId])
            expect(batch.observedAt.get(absentId)).toBeTypeOf("number")
        }
    })

    test("a rejected member lookup stays a defect instead of a successful batch with an unknown ID", async () => {
        const defect = new SdkDefect("members.fetch")
        const client: MembersBatchClient = {
            members: {
                async *iterateChunks() {
                    yield ok(chunk())
                },
                fetch: () => new ResultAsync<GuildMember, GuildOperationError>(Promise.reject(defect)),
            },
        }
        await expect(fetchMembersBatch(client, guildId, ["2"], { fallbackToRest: true })).rejects.toBe(defect)
    })

    test("adapters without REST keep omitted IDs unknown when fallback is requested", async () => {
        const omitted = { ...chunk("1"), omittedUserIds: ["2"] }
        const ids = ["1", "2", "2"]
        const standard: MembersBatchClient = {
            members: {
                async *iterateChunks() {
                    yield ok(omitted)
                },
            },
        }
        const native: MembersBatchEffectClient = { members: { iterateChunks: () => Stream.make(omitted) } }
        const options = { fallbackToRest: true }
        const defaults = await settle(fetchMembersBatch(standard, guildId, ids, options))
        const effect = await settle(fetchMembersBatchEffect(native, guildId, ids, options))
        for (const batch of [defaults, effect]) {
            expect(batch.missingIds).toEqual([])
            expect(batch.unknownIds).toEqual(["2"])
            expect([...batch.observedAt.keys()]).toEqual(["1"])
            expect(batch.timedOut).toBe(false)
        }
    })

    test("both APIs retain partial chunks and timestamp only found members and confirmed REST absences", async () => {
        const ids = ["1", "2", "3", "4", "5"]
        const options = { budgetMs: 55, chunkTimeoutMs: 30, restTimeoutMs: 15, fallbackToRest: true, presences: true }
        const failure = new MemberChunkError({ reason: "connectionLost" })
        const first = { ...chunk("1"), count: 3 }
        const next = { ...chunk("2"), index: 1, count: 3 }
        const missing = notFound("UNKNOWN_MEMBER")
        const other = notFound("UNKNOWN_GUILD")
        const calls: [string, number | undefined][] = []
        const expected = [
            ["3", 15],
            ["4", 15],
            ["5", 15],
        ]
        let now = 0
        const standard: MembersBatchClient = {
            members: {
                async *iterateChunks(_guildId, query, input) {
                    expect(query).toEqual({ userIds: ids, presences: true })
                    expect(input?.timeoutMs).toBe(30)
                    now += 10
                    yield ok(first)
                    now += 10
                    yield ok(next)
                    yield err(failure)
                },
                fetch({ userId }, input) {
                    calls.push([userId, input?.timeoutMs])
                    now += 10
                    return userId === "3" ? ok(makeMember(userId)) : err(userId === "4" ? missing : other)
                },
            },
        }
        const result = await fetchMembersBatch(standard, guildId, ids, { ...options, now: () => now })
        if (result.isErr()) throw result.error
        expect(calls).toEqual(expected)
        calls.length = 0

        const native: MembersBatchEffectClient = {
            members: {
                iterateChunks(_guildId, query, input) {
                    expect(query).toEqual({ userIds: ids, presences: true })
                    expect(input?.timeoutMs).toBe(30)
                    return Stream.concat(
                        Stream.fromEffect(Effect.delay(Effect.succeed(first), 10)),
                        Stream.fromEffect(Effect.delay(Effect.succeed(next), 10)),
                    ).pipe(Stream.concat(Stream.fail(failure)))
                },
                fetch({ userId }, input) {
                    calls.push([userId, input?.timeoutMs])
                    const read =
                        userId === "3"
                            ? Effect.succeed(makeMember(userId))
                            : Effect.fail(userId === "4" ? missing : other)
                    return Effect.delay(read, 10)
                },
            },
        }
        const effect = await withTestClock(
            Effect.gen(function* () {
                const fiber = yield* Effect.forkChild(fetchMembersBatchEffect(native, guildId, ids, options))
                yield* TestClock.adjust(50)
                return yield* Fiber.join(fiber)
            }),
        )
        expect(calls).toEqual(expected)
        for (const batch of [result.value, effect]) {
            expect([...batch.members.keys()]).toEqual(["1", "2", "3"])
            expect(batch.missingIds).toEqual(["4"])
            expect(batch.unknownIds).toEqual(["5"])
            expect([...batch.observedAt]).toEqual([
                ["1", 10],
                ["2", 20],
                ["3", 30],
                ["4", 40],
            ])
            expect(batch.timedOut).toBe(false)
        }
    })

    test("Effect batches retry only unread IDs with the caller clock and preserve the original deadline", async () => {
        const ids = Array.from({ length: 101 }, (_, i) => String(i + 1))
        const calls: [readonly string[], number | undefined][] = []
        const client: MembersBatchEffectClient = {
            members: {
                iterateChunks(_guildId, { userIds = [] }, input) {
                    calls.push([userIds, input?.timeoutMs])
                    if (calls.length === 1) return Stream.concat(Stream.make(chunk("1")), Stream.fail(rateLimit(75)))
                    if (calls.length === 2) return Stream.make(chunk(...userIds))
                    return Stream.fail(rateLimit(25))
                },
            },
        }
        const read = fetchMembersBatchEffect(client, guildId, [...ids, "1"], { budgetMs: 100 })
        expect(calls).toEqual([])
        const result = await withTestClock(
            Effect.gen(function* () {
                const fiber = yield* Effect.forkChild(read)
                yield* TestClock.adjust(75)
                return yield* Fiber.join(fiber)
            }),
        )
        expect(calls).toEqual([
            [ids.slice(0, 100), 100],
            [ids.slice(1, 100), 25],
            [["101"], 25],
        ])
        expect(result.observedAt.get("1")).toBe(0)
        expect(result.observedAt.get("2")).toBe(75)
        expect(result.unknownIds).toEqual(["101"])
        expect(result.timedOut).toBe(true)
    })

    test("Effect queue time counts against each budget and interruption releases the stream before the next request", async () => {
        const events: string[] = []
        const client: MembersBatchEffectClient = {
            members: {
                iterateChunks(_guildId, { userIds = [] }, options) {
                    const id = userIds[0]!
                    events.push(`${id}:${options?.timeoutMs}`)
                    if (id === "1")
                        return Stream.never.pipe(
                            Stream.ensuring(
                                Effect.sync(() => {
                                    events.push("released")
                                }),
                            ),
                        )
                    return Stream.make(chunk(id))
                },
            },
        }
        await withTestClock(
            Effect.gen(function* () {
                const run = (id: string, budgetMs = 100) =>
                    Effect.forkChild(fetchMembersBatchEffect(client, guildId, [id], { budgetMs }))
                const first = yield* run("1")
                yield* TestClock.adjust(0)
                const cancelled = yield* run("2")
                const expired = yield* run("3", 15)
                const next = yield* run("4")
                yield* TestClock.adjust(10)
                yield* Fiber.interrupt(cancelled)
                yield* TestClock.adjust(5)
                expect(yield* Fiber.join(expired)).toMatchObject({ timedOut: true, unknownIds: ["3"] })
                expect(events).toEqual(["1:100"])
                yield* Fiber.interrupt(first)
                for (const fiber of [first, cancelled]) {
                    const exit = yield* Fiber.await(fiber)
                    expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true)
                }
                expect((yield* Fiber.join(next)).members.has("4")).toBe(true)
                expect(events).toEqual(["1:100", "released", "4:85"])
            }),
        )
    })

    test("Effect deadline interrupts stalled streams and REST calls, preserves evidence and frees the queue during REST", async () => {
        const events: string[] = []
        const client: MembersBatchEffectClient = {
            members: {
                iterateChunks(_guildId, { userIds = [] }) {
                    events.push(userIds[0]!)
                    if (userIds[0] === "1") return Stream.concat(Stream.make(chunk("1")), Stream.never)
                    if (userIds[0] === "3") return Stream.make(chunk("3"))
                    return Stream.make(chunk(...userIds))
                },
                fetch({ userId }, options) {
                    events.push(`fetch ${userId}:${options?.timeoutMs}`)
                    return Effect.never.pipe(
                        Effect.onInterrupt(() =>
                            Effect.sync(() => {
                                events.push("cancelled")
                            }),
                        ),
                    )
                },
            },
        }
        await withTestClock(
            Effect.gen(function* () {
                const run = (ids: string[]) =>
                    Effect.forkChild(
                        fetchMembersBatchEffect(client, guildId, ids, { budgetMs: 30, fallbackToRest: true }),
                    )
                const stalled = yield* run(["1", "2"])
                yield* TestClock.adjust(10)
                const fallback = yield* run(["3", "4", "5"])
                yield* TestClock.adjust(20)
                const next = yield* run(["6"])
                yield* TestClock.adjust(10)
                const first = yield* Fiber.join(stalled)
                expect([...first.observedAt]).toEqual([["1", 0]])
                expect(first).toMatchObject({ timedOut: true, unknownIds: ["2"] })
                const second = yield* Fiber.join(fallback)
                expect([...second.observedAt]).toEqual([["3", 30]])
                expect(second).toMatchObject({ timedOut: true, unknownIds: ["4", "5"] })
                expect((yield* Fiber.join(next)).members.has("6")).toBe(true)
                expect(events).toEqual(["1", "3", "fetch 4:10", "6", "cancelled"])
            }),
        )
    })

    test("Effect interruptions, defects and closure stay terminal on gateway and REST reads", async () => {
        const closed = new ClientClosedError()
        const defect = new Error("adapter failed")
        for (const [failure, expected] of [
            [Effect.interrupt, undefined],
            [Effect.die(defect), defect],
            [Effect.fail(closed), closed],
        ] as const) {
            for (const rest of [false, true]) {
                const client: MembersBatchEffectClient = {
                    members: {
                        iterateChunks: () => (rest ? Stream.make(chunk()) : Stream.fromEffect(failure)),
                        fetch: () => (rest ? failure : Effect.succeed(makeMember("1"))),
                    },
                }
                const exit = await Effect.runPromiseExit(
                    fetchMembersBatchEffect(client, guildId, ["1"], { fallbackToRest: true }),
                )
                if (Exit.isSuccess(exit)) throw new Error("Expected terminal failure")
                if (expected === undefined) expect(Cause.hasInterrupts(exit.cause)).toBe(true)
                else {
                    expect(Cause.hasDies(exit.cause)).toBe(expected === defect)
                    expect(Cause.squash(exit.cause)).toBe(expected)
                }
            }
        }
    })

    test("both APIs reject replies for a different user or community", async () => {
        for (const reply of [
            { ...chunk("1"), guildId: "2" },
            chunk("2"),
            { ...chunk("1"), members: [{ ...makeMember("1"), guildId: "2" }] },
            chunk(),
        ]) {
            const standard: MembersBatchClient = {
                members: {
                    async *iterateChunks() {
                        yield ok(reply)
                    },
                    fetch: () => makeMember("2"),
                },
            }
            const native: MembersBatchEffectClient = {
                members: {
                    iterateChunks: () => Stream.make(reply),
                    fetch: () => Effect.succeed(makeMember("2")),
                },
            }
            const options = { fallbackToRest: true }
            expect(await expectErr(fetchMembersBatch(standard, guildId, ["1"], options))).toBeInstanceOf(
                ConfigurationError,
            )
            expect(await expectErr(fetchMembersBatchEffect(native, guildId, ["1"], options))).toBeInstanceOf(
                ConfigurationError,
            )
        }
    })

    test("fetchChannelsBatch rejects a readable channel from another community", async () => {
        const world = createTestWorld()
        await using fixture = createTestClient({ world })
        await fixture.ready()
        const ids = [world.channel.id]
        const found = await settle(fetchChannelsBatch(fixture.client, world.guild.id, ids))
        expect(found.channels.get(world.channel.id)?.guildId).toBe(world.guild.id)
        expect(await expectErr(fetchChannelsBatch(fixture.client, guildId, ids))).toBeInstanceOf(ConfigurationError)
    })

    test("fetchChannelsBatchEffect rejects a readable channel from another community", async () => {
        const failure = await expectErr(
            Effect.scoped(
                Effect.gen(function* () {
                    const world = createTestWorld()
                    const fixture = yield* createEffectTestClient({ world })
                    yield* fixture.ready()
                    const ids = [world.channel.id]
                    const found = yield* fetchChannelsBatchEffect(fixture.client, world.guild.id, ids)
                    expect(found.channels.get(world.channel.id)?.guildId).toBe(world.guild.id)
                    return yield* fetchChannelsBatchEffect(fixture.client, guildId, ids)
                }),
            ),
        )
        expect(failure).toBeInstanceOf(ConfigurationError)
    })

    test.each([
        {
            issue: "a snapshot hit from another community",
            snapshot: [makeTextChannel("301"), { ...makeTextChannel("302"), guildId: "101" }],
            fallback: makeTextChannel("302"),
        },
        {
            issue: "a thread without a community ID",
            snapshot: [makeTextChannel("301")],
            fallback: { ...makeThreadChannel("302", "301"), guildId: undefined as never },
        },
        {
            issue: "a fallback with the wrong channel ID",
            snapshot: [makeTextChannel("301")],
            fallback: makeTextChannel("303"),
        },
    ])("both channel batch APIs reject $issue from an adapter", async ({ snapshot, fallback }) => {
        const ids = ["301", "302"]
        const standard = { channels: { fetchAll: () => okAsync(snapshot), fetch: () => okAsync(fallback) } }
        const native = { channels: { fetchAll: () => Effect.succeed(snapshot), fetch: () => Effect.succeed(fallback) } }
        expect(await expectErr(fetchChannelsBatch(standard, guildId, ids))).toBeInstanceOf(ConfigurationError)
        expect(await expectErr(fetchChannelsBatchEffect(native, guildId, ids))).toBeInstanceOf(ConfigurationError)
    })

    test("fetchChannelsBatch uses fetchAll once for multi-ID reads and falls back per-ID for threads and missing IDs", async () => {
        let fetchAllCalls = 0
        const perIdFetches: string[] = []

        const client: ChannelsBatchClient<ChannelOperationError> = {
            channels: {
                fetchAll() {
                    fetchAllCalls++
                    return okAsync([makeTextChannel("301"), makeTextChannel("302")])
                },
                fetch(id) {
                    perIdFetches.push(id)
                    if (id === "303") return okAsync(makeThreadChannel("303", "301"))
                    if (id === "304") {
                        return errAsync(
                            new ChannelOperationError({
                                operation: "channels.fetch",
                                reason: "notFound",
                                outcome: "rejected",
                                status: 404,
                                apiError: apiErrorDetail({ code: "UNKNOWN_CHANNEL" }),
                            }),
                        )
                    }
                    return okAsync(makeTextChannel(id))
                },
            },
        }

        // Single ID skips fetchAll
        const single = await fetchChannelsBatch(client, guildId, ["305"])
        expect(fetchAllCalls).toBe(0)
        expect(single.isOk() && single.value.channels.has("305")).toBe(true)

        // Multiple IDs call fetchAll once and fall back only for thread "303" and missing "304"
        perIdFetches.length = 0
        const multi = await fetchChannelsBatch(client, guildId, ["301", "302", "303", "304"])
        expect(fetchAllCalls).toBe(1)
        expect(perIdFetches).toEqual(["303", "304"])
        expect(multi.isOk()).toBe(true)
        if (multi.isOk()) {
            expect([...multi.value.channels.keys()].sort()).toEqual(["301", "302", "303"])
            expect(multi.value.missingIds).toEqual(["304"])
            expect(multi.value.failed.size).toBe(0)
        }
    })

    test("fetchChannelsBatchEffect resolves guild channels and threads on an Effect client", async () => {
        const effectClient: ChannelsBatchEffectClient<ChannelOperationError> = {
            channels: {
                fetchAll: () => Effect.succeed([makeTextChannel("301")]),
                fetch: (id) => Effect.succeed(makeThreadChannel(id, "301")),
            },
        }
        const res = await Effect.runPromise(fetchChannelsBatchEffect(effectClient, guildId, ["301", "309"]))
        expect(res.channels.has("301")).toBe(true)
        expect(res.channels.has("309")).toBe(true)
        expect(res.missingIds).toEqual([])
    })

    test("safeDenyChannelPermissions pre-grants bot member allow BEFORE denying @everyone and restoreChannelPermissions reverses only added bits and removes empty 0n/0n overwrites", async () => {
        const liveOverwrites = new Map<string, PermissionOverwrite>()
        const writeLog: string[] = []

        const client: SafeOverwriteClient<ChannelOperationError> = {
            users: { getSelf: () => ({ id: botUserId }) },
            permissions: {
                // Non-Admin bot holding ViewChannel, SendMessages, ManageRoles and AddReactions
                fetch: () =>
                    okAsync(
                        Permissions.ViewChannel |
                            Permissions.SendMessages |
                            Permissions.ManageRoles |
                            Permissions.AddReactions,
                    ),
            },
            channels: {
                fetch: () => okAsync(makeTextChannel(channelId, [...liveOverwrites.values()])),
                setPermissionOverwrite(_ch, input) {
                    writeLog.push(`set:${input.type}:${input.id}:${input.allow.toString()}:${input.deny.toString()}`)
                    liveOverwrites.set(`${input.type}:${input.id}`, Object.freeze({ ...input }))
                    return okAsync(undefined)
                },
                removePermissionOverwrite(_ch, targetId) {
                    writeLog.push(`remove:${targetId}`)
                    for (const [key, value] of liveOverwrites) {
                        if (value.id === targetId) liveOverwrites.delete(key)
                    }
                    return okAsync(undefined)
                },
            },
        }

        // Pre-existing unrelated deny on @everyone (AttachFiles) must survive lock + restore!
        liveOverwrites.set(`role:${guildId}`, {
            id: guildId,
            type: "role",
            allow: 0n,
            deny: Permissions.AttachFiles,
        })

        const denyRes = await safeDenyChannelPermissions(client, channelId, guildId, ["SendMessages", "AddReactions"])
        expect(denyRes.isOk()).toBe(true)
        if (!denyRes.isOk()) return

        // Bot pre-grant MUST happen BEFORE @everyone deny
        expect(writeLog).toHaveLength(2)
        expect(writeLog[0]).toMatch(new RegExp(`^set:member:${botUserId}:`))
        expect(writeLog[1]).toMatch(new RegExp(`^set:role:${guildId}:`))

        const botOverwriteAfterLock = liveOverwrites.get(`member:${botUserId}`)
        expect(botOverwriteAfterLock?.allow).toBe(
            Permissions.ViewChannel | Permissions.SendMessages | Permissions.ManageRoles | Permissions.AddReactions,
        )
        const everyoneOverwriteAfterLock = liveOverwrites.get(`role:${guildId}`)
        expect(everyoneOverwriteAfterLock?.deny).toBe(
            Permissions.AttachFiles | Permissions.SendMessages | Permissions.AddReactions,
        )

        // Simulate a concurrent unrelated edit while channel is locked (EmbedLinks denied on @everyone)
        liveOverwrites.set(`role:${guildId}`, {
            id: guildId,
            type: "role",
            allow: 0n,
            deny: everyoneOverwriteAfterLock!.deny | Permissions.EmbedLinks,
        })

        writeLog.length = 0
        const restoreRes = await restoreChannelPermissions(client, channelId, denyRes.value)
        expect(restoreRes.isOk()).toBe(true)
        if (!restoreRes.isOk()) return

        // Restore MUST clear @everyone FIRST, then remove the now-empty 0n/0n bot overwrite SECOND
        expect(restoreRes.value).toEqual({ targetAction: "updated", botAction: "removed" })
        expect(writeLog[0]).toMatch(new RegExp(`^set:role:${guildId}:`))
        expect(writeLog[1]).toBe(`remove:${botUserId}`)

        // @everyone retains both its pre-existing AttachFiles deny AND the concurrent EmbedLinks deny
        expect(liveOverwrites.get(`role:${guildId}`)).toEqual({
            id: guildId,
            type: "role",
            allow: 0n,
            deny: Permissions.AttachFiles | Permissions.EmbedLinks,
        })
        // Empty 0n/0n bot overwrite was cleanly deleted
        expect(liveOverwrites.has(`member:${botUserId}`)).toBe(false)
    })

    test("safeDenyChannelPermissions removes empty 0n/0n @everyone overwrite on restore and skips pre-grant for Administrator", async () => {
        const liveOverwrites = new Map<string, PermissionOverwrite>()
        const writeLog: string[] = []

        const client: SafeOverwriteClient<ChannelOperationError> = {
            users: { getSelf: () => ({ id: botUserId }) },
            channels: {
                fetch: () => okAsync(makeTextChannel(channelId, [...liveOverwrites.values()])),
                setPermissionOverwrite(_ch, input) {
                    writeLog.push(`set:${input.type}:${input.id}`)
                    liveOverwrites.set(`${input.type}:${input.id}`, Object.freeze({ ...input }))
                    return okAsync(undefined)
                },
                removePermissionOverwrite(_ch, targetId) {
                    writeLog.push(`remove:${targetId}`)
                    for (const [key, value] of liveOverwrites) {
                        if (value.id === targetId) liveOverwrites.delete(key)
                    }
                    return okAsync(undefined)
                },
            },
        }

        const denyRes = await safeDenyChannelPermissions(client, channelId, guildId, ["SendMessages"], {
            botChannelPermissions: Permissions.Administrator,
        })
        expect(denyRes.isOk()).toBe(true)
        if (!denyRes.isOk()) return

        // Administrator skips pre-granting bot member overwrite
        expect(writeLog).toEqual([`set:role:${guildId}`])
        expect(denyRes.value.botUserId).toBeNull()

        writeLog.length = 0
        const restoreRes = await restoreChannelPermissions(client, channelId, denyRes.value)
        expect(restoreRes.isOk()).toBe(true)
        if (restoreRes.isOk()) {
            expect(restoreRes.value).toEqual({ targetAction: "removed", botAction: "unchanged" })
        }
        expect(writeLog).toEqual([`remove:${guildId}`])
        expect(liveOverwrites.size).toBe(0)
    })

    test("fetchChannelsBatchEffect returns ConfigurationError as a typed Effect failure instead of a defect", async () => {
        const effectClient: ChannelsBatchEffectClient<ChannelOperationError> = {
            channels: {
                fetchAll: () => Effect.succeed([]),
                fetch: (id) => Effect.succeed(makeTextChannel(id)),
            },
        }

        const badIdExit = await Effect.runPromiseExit(
            fetchChannelsBatchEffect(effectClient, guildId, ["not-a-snowflake"]),
        )
        expect(Exit.isFailure(badIdExit)).toBe(true)
        if (Exit.isFailure(badIdExit)) {
            expect(Cause.hasDies(badIdExit.cause)).toBe(false)
            expect(Cause.squash(badIdExit.cause)).toBeInstanceOf(ConfigurationError)
        }

        const badListExit = await Effect.runPromiseExit(
            fetchChannelsBatchEffect(effectClient, guildId, "301" as unknown as readonly string[]),
        )
        expect(Exit.isFailure(badListExit)).toBe(true)
        if (Exit.isFailure(badListExit)) {
            expect(Cause.hasDies(badListExit.cause)).toBe(false)
            expect(Cause.squash(badListExit.cause)).toBeInstanceOf(ConfigurationError)
        }
    })

    test("safeDenyChannelPermissions rolls back bot pre-grant on confirmed target failure or cancellation, but not on unknown outcome", async () => {
        const liveOverwrites = new Map<string, PermissionOverwrite>()
        let targetOutcome: "rejected" | "unknown" | "cancelBeforeTarget" = "rejected"
        let abortAfterPreGrant: AbortController | undefined

        const client: SafeOverwriteClient<ChannelOperationError> = {
            users: { getSelf: () => ({ id: botUserId }) },
            channels: {
                fetch: () => okAsync(makeTextChannel(channelId, [...liveOverwrites.values()])),
                setPermissionOverwrite(_ch, input) {
                    if (input.type === "member" && input.id === botUserId) {
                        liveOverwrites.set(`member:${botUserId}`, Object.freeze({ ...input }))
                        if (targetOutcome === "cancelBeforeTarget") abortAfterPreGrant?.abort()
                        return okAsync(undefined)
                    }
                    return errAsync(
                        new ChannelOperationError({
                            operation: "channels.setPermissionOverwrite",
                            reason: targetOutcome === "unknown" ? "network" : "rejected",
                            outcome: targetOutcome === "unknown" ? "unknown" : "rejected",
                            status: targetOutcome === "unknown" ? null : 403,
                        }),
                    )
                },
                removePermissionOverwrite(_ch, targetId) {
                    for (const [key, value] of liveOverwrites) {
                        if (value.id === targetId) liveOverwrites.delete(key)
                    }
                    return okAsync(undefined)
                },
            },
        }

        // Case 1: Confirmed rejection rolls back newly created bot overwrite via removal
        targetOutcome = "rejected"
        const rejectedRes = await safeDenyChannelPermissions(client, channelId, guildId, ["SendMessages"])
        expect(rejectedRes.isErr()).toBe(true)
        expect(liveOverwrites.has(`member:${botUserId}`)).toBe(false)

        // Case 2: Cancellation after pre-grant restores prior bot overwrite even though caller signal is aborted
        liveOverwrites.set(`member:${botUserId}`, {
            id: botUserId,
            type: "member",
            allow: Permissions.AttachFiles,
            deny: Permissions.SendMessages,
        })
        targetOutcome = "cancelBeforeTarget"
        abortAfterPreGrant = new AbortController()
        const cancelledRes = await safeDenyChannelPermissions(client, channelId, guildId, ["SendMessages"], {
            signal: abortAfterPreGrant.signal,
        })
        expect(cancelledRes.isErr() && cancelledRes.error instanceof CancelledError).toBe(true)
        expect(liveOverwrites.get(`member:${botUserId}`)).toEqual({
            id: botUserId,
            type: "member",
            allow: Permissions.AttachFiles,
            deny: Permissions.SendMessages,
        })

        // Case 3: Unknown outcome preserves bot safety overwrite to avoid self-lockout
        liveOverwrites.clear()
        targetOutcome = "unknown"
        const unknownRes = await safeDenyChannelPermissions(client, channelId, guildId, ["SendMessages"])
        expect(unknownRes.isErr()).toBe(true)
        expect(liveOverwrites.has(`member:${botUserId}`)).toBe(true)
    })

    test("restoreChannelPermissions validates snapshot fields up front and returns ConfigurationError instead of TypeError", async () => {
        let fetchCalls = 0
        const client: SafeOverwriteClient<ChannelOperationError> = {
            channels: {
                fetch: () => {
                    fetchCalls++
                    return okAsync(makeTextChannel(channelId))
                },
                setPermissionOverwrite: () => okAsync(undefined),
                removePermissionOverwrite: () => okAsync(undefined),
            },
        }

        const baseSnapshot: ChannelPermissionSnapshot = {
            channelId,
            targetId: guildId,
            targetType: "role",
            addedTargetDeny: Permissions.SendMessages,
            clearedTargetAllow: 0n,
            targetExisted: false,
            botUserId,
            addedBotAllow: Permissions.SendMessages,
            clearedBotDeny: 0n,
            botOverwriteExisted: false,
        }

        const badSnapshots: readonly ChannelPermissionSnapshot[] = [
            { ...baseSnapshot, targetId: "not-a-snowflake" },
            { ...baseSnapshot, targetType: "invalid" as unknown as "role" },
            { ...baseSnapshot, botUserId: "bad-bot-id" },
            { ...baseSnapshot, addedTargetDeny: "2048" as unknown as bigint },
            { ...baseSnapshot, clearedTargetAllow: -1n },
            { ...baseSnapshot, addedBotAllow: 42 as unknown as bigint },
            { ...baseSnapshot, clearedBotDeny: 1n << 63n },
        ]

        for (const bad of badSnapshots) {
            const res = await restoreChannelPermissions(client, channelId, bad)
            expect(res.isErr()).toBe(true)
            if (res.isErr()) expect(res.error).toBeInstanceOf(ConfigurationError)
        }
        expect(fetchCalls).toBe(0)
    })

    test("safeDenyChannelPermissions preserves bot safety overwrite on mid-flight CancelledError from target write", async () => {
        const liveOverwrites = new Map<string, PermissionOverwrite>()
        let removeCalls = 0

        const client: SafeOverwriteClient<ChannelOperationError | CancelledError> = {
            users: { getSelf: () => ({ id: botUserId }) },
            channels: {
                fetch: () => okAsync(makeTextChannel(channelId, [...liveOverwrites.values()])),
                setPermissionOverwrite(_ch, input) {
                    if (input.type === "member" && input.id === botUserId) {
                        liveOverwrites.set(`member:${botUserId}`, Object.freeze({ ...input }))
                        return okAsync(undefined)
                    }
                    // Simulate abort firing mid-flight after target request was dispatched (uncertain outcome)
                    return errAsync(new CancelledError())
                },
                removePermissionOverwrite(_ch, targetId) {
                    removeCalls++
                    for (const [key, value] of liveOverwrites) {
                        if (value.id === targetId) liveOverwrites.delete(key)
                    }
                    return okAsync(undefined)
                },
            },
        }

        const res = await safeDenyChannelPermissions(client, channelId, guildId, ["SendMessages"])
        expect(res.isErr() && res.error instanceof CancelledError).toBe(true)
        expect(removeCalls).toBe(0)
        expect(liveOverwrites.has(`member:${botUserId}`)).toBe(true)
    })

    test("member batch input errors are typed failures before either client starts a stream", async () => {
        const unexpected = () => {
            throw new Error("Unexpected gateway request")
        }
        const client = { members: { iterateChunks: unexpected } }
        for (const [guild, ids, options] of [
            ["bad-guild", ["1"], {}],
            [guildId, ["bad-user"], {}],
            [guildId, ["1"], null as never],
            [guildId, ["1"], { budgetMs: 0 }],
            [guildId, ["1"], { chunkTimeoutMs: -1 }],
            [guildId, ["1"], { restTimeoutMs: 1.5 }],
            [guildId, ["1"], { fallbackToRest: "yes" as never }],
        ] as const) {
            expect(await expectErr(fetchMembersBatch(client, guild, ids, options))).toBeInstanceOf(ConfigurationError)
            expect(await expectErr(fetchMembersBatchEffect(client, guild, ids, options))).toBeInstanceOf(
                ConfigurationError,
            )
        }
        for (const options of [{ now: "bad" as never }, { signal: {} as never }]) {
            expect(await expectErr(fetchMembersBatch(client, guildId, ["1"], options))).toBeInstanceOf(
                ConfigurationError,
            )
        }
    })

    test("fetchChannelsBatch and safeDenyChannelPermissions return ConfigurationError on invalid upfront inputs", async () => {
        const channelsClient: ChannelsBatchClient<ChannelOperationError> = {
            channels: {
                fetchAll: () => okAsync([]),
                fetch: (id) => okAsync(makeTextChannel(id)),
            },
        }
        const overwriteClient: SafeOverwriteClient<ChannelOperationError> = {
            channels: {
                fetch: () => okAsync(makeTextChannel(channelId)),
                setPermissionOverwrite: () => okAsync(undefined),
                removePermissionOverwrite: () => okAsync(undefined),
            },
        }

        const badChannelCalls = [
            () => fetchChannelsBatch(channelsClient, "bad-guild", ["301"]),
            () => fetchChannelsBatch(channelsClient, guildId, ["bad-channel"]),
            () => fetchChannelsBatch(channelsClient, guildId, ["301"], { concurrency: 0 }),
            () => fetchChannelsBatch(channelsClient, guildId, ["301"], null as never),
        ]
        for (const invoke of badChannelCalls) {
            const res = await invoke()
            expect(res.isErr() && res.error instanceof ConfigurationError).toBe(true)
        }

        const badDenyCalls = [
            () => safeDenyChannelPermissions(overwriteClient, "bad-channel", guildId, ["SendMessages"]),
            () => safeDenyChannelPermissions(overwriteClient, channelId, "bad-target", ["SendMessages"]),
            () => safeDenyChannelPermissions(overwriteClient, channelId, guildId, ["NotARealPermission" as never]),
            () =>
                safeDenyChannelPermissions(overwriteClient, channelId, guildId, ["SendMessages"], {
                    preserveBits: ["NotARealPermission" as never],
                }),
            () => safeDenyChannelPermissions(overwriteClient, channelId, guildId, 1n << 63n),
            () => safeDenyChannelPermissions(overwriteClient, channelId, guildId, ["SendMessages"], null as never),
        ]
        for (const invoke of badDenyCalls) {
            const res = await invoke()
            expect(res.isErr() && res.error instanceof ConfigurationError).toBe(true)
        }
    })

    test("default member batches release the queue after clock and signal errors", async () => {
        const client: MembersBatchClient = {
            members: {
                async *iterateChunks(_guildId, { userIds = [] }) {
                    yield ok(chunk(...userIds))
                },
            },
        }

        let nowCalls = 0
        await expect(
            fetchMembersBatch(client, guildId, ["701"], {
                budgetMs: 5_000,
                now: () => {
                    nowCalls++
                    if (nowCalls === 2) throw new Error("clock fault")
                    return 1_000
                },
            }),
        ).rejects.toThrow("clock fault")

        let removed = false
        const faultySignal = {
            aborted: false,
            addEventListener() {
                throw new Error("signal listener fault")
            },
            removeEventListener() {
                removed = true
            },
        }
        await expect(
            fetchMembersBatch(client, guildId, ["702"], {
                budgetMs: 5_000,
                signal: faultySignal,
            }),
        ).rejects.toThrow("signal listener fault")
        expect(removed).toBe(true)

        const recovered = await fetchMembersBatch(client, guildId, ["703"], { budgetMs: 5_000 })
        expect(recovered.isOk()).toBe(true)
        if (recovered.isOk()) {
            expect(recovered.value.members.has("703")).toBe(true)
            expect(recovered.value.timedOut).toBe(false)
        }
    })

    test("fetchChannelsBatch and fetchChannelsBatchEffect fall back to per-ID fetches on fetchAll 403 and short-circuit on UNKNOWN_GUILD, fallbackToIndividual false, cancellation and closure", async () => {
        const forbidden403 = new ChannelOperationError({
            operation: "channels.fetchAll",
            reason: "rejected",
            outcome: "rejected",
            status: 403,
            apiError: apiErrorDetail({ code: "MISSING_ACCESS" }),
        })
        const unknownGuild404 = new ChannelOperationError({
            operation: "channels.fetchAll",
            reason: "notFound",
            outcome: "rejected",
            status: 404,
            apiError: apiErrorDetail({ code: "UNKNOWN_GUILD" }),
        })
        const unknownChannel404 = new ChannelOperationError({
            operation: "channels.fetch",
            reason: "notFound",
            outcome: "rejected",
            status: 404,
            apiError: apiErrorDetail({ code: "UNKNOWN_CHANNEL" }),
        })
        const perId403 = new ChannelOperationError({
            operation: "channels.fetch",
            reason: "rejected",
            outcome: "rejected",
            status: 403,
        })

        const perIdCalls: string[] = []
        let fetchAllError: ChannelOperationError | CancelledError | ClientClosedError = forbidden403
        const client: ChannelsBatchClient<ChannelOperationError | CancelledError | ClientClosedError> = {
            channels: {
                fetchAll: () => errAsync(fetchAllError),
                fetch(id) {
                    perIdCalls.push(id)
                    if (id === "301") return okAsync(makeTextChannel("301"))
                    if (id === "302") return errAsync(unknownChannel404)
                    return errAsync(perId403)
                },
            },
        }

        // Default fallbackToIndividual: true recovers accessible channels on fetchAll 403
        const recovered = await fetchChannelsBatch(client, guildId, ["301", "302", "303"])
        expect(recovered.isOk()).toBe(true)
        if (recovered.isOk()) {
            expect([...recovered.value.channels.keys()]).toEqual(["301"])
            expect(recovered.value.missingIds).toEqual(["302"])
            expect(recovered.value.failed.get("303")).toBe(perId403)
        }
        expect(perIdCalls.sort()).toEqual(["301", "302", "303"])

        // fallbackToIndividual: false aborts with fetchAll error and sends zero per-ID calls
        perIdCalls.length = 0
        const disabled = await fetchChannelsBatch(client, guildId, ["301", "302"], { fallbackToIndividual: false })
        expect(disabled.isErr() && disabled.error === forbidden403).toBe(true)
        expect(perIdCalls).toEqual([])

        // UNKNOWN_GUILD 404 short-circuits immediately with zero per-ID calls
        fetchAllError = unknownGuild404
        const missingGuild = await fetchChannelsBatch(client, guildId, ["301", "302"])
        expect(missingGuild.isErr() && missingGuild.error === unknownGuild404).toBe(true)
        expect(perIdCalls).toEqual([])

        // CancelledError and ClientClosedError abort immediately with zero per-ID calls
        fetchAllError = new CancelledError()
        const cancelled = await fetchChannelsBatch(client, guildId, ["301", "302"])
        expect(cancelled.isErr() && cancelled.error instanceof CancelledError).toBe(true)
        expect(perIdCalls).toEqual([])

        fetchAllError = new ClientClosedError()
        const closed = await fetchChannelsBatch(client, guildId, ["301", "302"])
        expect(closed.isErr() && closed.error instanceof ClientClosedError).toBe(true)
        expect(perIdCalls).toEqual([])

        // Effect counterpart matches fallback and short-circuit behavior
        const effectPerIdCalls: string[] = []
        const effectRecovered = await Effect.runPromise(
            fetchChannelsBatchEffect(
                {
                    channels: {
                        fetchAll: () => Effect.fail(forbidden403),
                        fetch: (id) => {
                            effectPerIdCalls.push(id)
                            if (id === "301") return Effect.succeed(makeTextChannel("301"))
                            return Effect.fail(unknownChannel404)
                        },
                    },
                },
                guildId,
                ["301", "302"],
            ),
        )
        expect([...effectRecovered.channels.keys()]).toEqual(["301"])
        expect(effectRecovered.missingIds).toEqual(["302"])
        expect(effectPerIdCalls.sort()).toEqual(["301", "302"])

        effectPerIdCalls.length = 0
        const effectUnknownGuild = await Effect.runPromiseExit(
            fetchChannelsBatchEffect(
                {
                    channels: {
                        fetchAll: () => Effect.fail(unknownGuild404),
                        fetch: (id) => {
                            effectPerIdCalls.push(id)
                            return Effect.succeed(makeTextChannel(id))
                        },
                    },
                },
                guildId,
                ["301", "302"],
            ),
        )
        expect(Exit.isFailure(effectUnknownGuild)).toBe(true)
        expect(effectPerIdCalls).toEqual([])
    })

    test("SDK clients satisfy the structural channel and permission interfaces", () => {
        expectTypeOf<DefaultClient>().toExtend<ChannelsBatchClient & SafeOverwriteClient>()
        expectTypeOf<EffectClient>().toExtend<ChannelsBatchEffectClient>()
    })
})
